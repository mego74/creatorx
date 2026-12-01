/** Read models for the public market: lists, a security's page, charts, the book, the news feed. */
import { addDays, addMonths, dayKey, periodKey, periodStart } from '../../shared/time'
import type {
  BookView,
  Candle,
  CreatorCard,
  Fundamentals,
  IndexPoint,
  MarketOverview,
  NewsItem,
  PositionView,
  SecurityDetail,
  SecuritySummary,
  StoredValuationView,
} from '../../shared/types'
import { irr, type Source } from '../../shared/valuation'
import { maybeOne, one, type Queryable, type Row } from '../db'
import { getBook } from '../domain/orders'
import { statementsDue } from '../domain/statements'
import { summarize, SUMMARY_COLUMNS } from '../domain/verification'
import { fail } from '../errors'
import type { ClockState } from '../lib/clock'

export const creatorCard = (r: Row): CreatorCard => ({
  slug: r.slug,
  name: r.creator_name,
  handle: r.handle,
  category: r.category,
  tagline: r.tagline,
  hue: r.hue,
  verified: r.verified,
})

const CREATOR_COLS = `c.id AS creator_id, c.slug, c.name AS creator_name, c.handle, c.category, c.tagline, c.hue, c.verified`

const eligibleOf = (report: Row | undefined, sources: Source[]): number =>
  report ? sources.reduce((a, s) => a + (report[`${s}_cents`] as number), 0) : 0

const bps = (fraction: number | null): number | null =>
  fraction === null || !Number.isFinite(fraction) ? null : Math.round(fraction * 10_000)

async function latestReports(q: Queryable): Promise<Map<string, Row>> {
  const rows = await q.query(
    `SELECT DISTINCT ON (creator_id) * FROM revenue_reports ORDER BY creator_id, period DESC`,
  )
  return new Map(rows.map((r) => [r.creator_id as string, r]))
}

function toSummary(r: Row, report: Row | undefined, spark: number[]): SecuritySummary {
  const v = r.valuation as StoredValuationView | null
  const trading = r.status === 'trading'
  const price = (r.last_price_cents ?? r.offer_price_cents) as number
  const issued = r.issued_shares as number
  const paidPerShare = issued > 0 ? (r.total_distributed_cents as number) / issued : 0
  const ttmPerShare = issued > 0 ? (r.ttm_pool as number) / issued : 0
  return {
    ticker: r.ticker,
    creator: creatorCard(r),
    status: r.status,
    priceCents: price,
    prevCloseCents: (r.prev_close_cents ?? price) as number,
    fairValueCents: trading ? r.fair_value_cents : null,
    marketCapCents: trading ? price * issued : 0,
    issuedShares: issued,
    revenueShareBps: r.revenue_share_bps,
    termMonths: r.term_months,
    remainingMonths: trading ? (v?.remainingMonths ?? r.term_months) : 0,
    offerPriceCents: r.offer_price_cents,
    listedDay: r.listed_at ? dayKey(r.listed_at) : null,
    yieldTtmBps: trading && price > 0 ? bps(ttmPerShare / price) : null,
    irrBps: trading && v ? bps(irr(v.projectedPerShare, price)) : null,
    totalReturnBps: bps((price * (trading ? 1 : 0) + paidPerShare - r.offer_price_cents) / r.offer_price_cents),
    change30dBps: trading && r.close_30d ? bps(price / r.close_30d - 1) : null,
    paidPerShareCents: paidPerShare,
    volumeToday: r.volume_today ?? 0,
    monthlyRevenueCents: eligibleOf(report, r.eligible_sources as Source[]),
    growthAnnualBps: v ? Math.round(v.growthAnnual * 10_000) : 0,
    subscribers: report?.subscribers ?? 0,
    score: v?.scores.overall ?? 0,
    grade: v?.scores.grade ?? '—',
    spark,
  }
}

export async function loadSummaries(q: Queryable, now: Date, ticker?: string): Promise<SecuritySummary[]> {
  const today = dayKey(now)
  const rows = await q.query(
    `SELECT s.*, ${CREATOR_COLS},
            COALESCE((SELECT SUM(d.pool_cents) FROM distributions d
                      WHERE d.security_id = s.id AND d.period > $1), 0)::bigint AS ttm_pool,
            COALESCE((SELECT k.volume FROM candles k WHERE k.security_id = s.id AND k.day = $2), 0) AS volume_today,
            (SELECT k.close_cents FROM candles k WHERE k.security_id = s.id AND k.day <= $3
             ORDER BY k.day DESC LIMIT 1) AS close_30d
     FROM securities s JOIN creators c ON c.id = s.creator_id
     WHERE s.status IN ('trading', 'matured') AND ($4::text IS NULL OR s.ticker = $4)
     ORDER BY s.ticker`,
    [addMonths(periodKey(now), -13), today, addDays(today, -30), ticker ?? null],
  )
  if (rows.length === 0) return []
  const reports = await latestReports(q)
  const closes = await q.query(
    `SELECT security_id, close_cents FROM candles WHERE day > $1 AND security_id = ANY($2::text[])
     ORDER BY security_id, day`,
    [addDays(today, -30), rows.map((r) => r.id)],
  )
  const sparks = new Map<string, number[]>()
  for (const c of closes) {
    const list = sparks.get(c.security_id) ?? []
    list.push(c.close_cents)
    sparks.set(c.security_id, list)
  }
  return rows.map((r) => toSummary(r, reports.get(r.creator_id), sparks.get(r.id) ?? []))
}

/** An equal-weighted index of every listed security, chained from daily returns. Base 1,000. */
export async function loadIndex(q: Queryable, now: Date, days = 365): Promise<IndexPoint[]> {
  const rows = await q.query<{ security_id: string; day: string; close_cents: number }>(
    `SELECT security_id, day, close_cents FROM candles WHERE day >= $1 ORDER BY day, security_id`,
    [addDays(dayKey(now), -days - 1)],
  )
  const last = new Map<string, number>()
  const byDay = new Map<string, { sum: number; n: number }>()
  for (const r of rows) {
    const prev = last.get(r.security_id)
    if (prev) {
      const d = byDay.get(r.day) ?? { sum: 0, n: 0 }
      d.sum += r.close_cents / prev - 1
      d.n++
      byDay.set(r.day, d)
    } else if (!byDay.has(r.day)) {
      byDay.set(r.day, { sum: 0, n: 0 })
    }
    last.set(r.security_id, r.close_cents)
  }
  const out: IndexPoint[] = []
  let value = 1000
  for (const [day, d] of [...byDay].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (d.n > 0) value *= 1 + d.sum / d.n
    out.push({ day, value: Math.round(value * 100) / 100 })
  }
  return out
}

export async function loadNews(q: Queryable, limit = 30, ticker?: string): Promise<NewsItem[]> {
  // Nothing is said about a creator whose application is in review or was turned down.
  const rows = await q.query(
    `SELECT e.type, e.title, e.body, e.sim_time, s.ticker
     FROM market_events e LEFT JOIN securities s ON s.id = e.security_id
     WHERE ($2::text IS NULL OR s.ticker = $2)
       AND NOT EXISTS (
         SELECT 1 FROM securities hs JOIN offerings ho ON ho.security_id = hs.id
         WHERE ho.status IN ('in_review', 'rejected')
           AND (hs.id = e.security_id OR (e.security_id IS NULL AND hs.creator_id = e.creator_id)))
     ORDER BY e.seq DESC LIMIT $1`,
    [limit, ticker ?? null],
  )
  return rows.map((r) => ({
    type: r.type,
    ticker: r.ticker,
    title: r.title,
    body: r.body,
    simTime: (r.sim_time as Date).toISOString(),
  }))
}

export async function loadOverview(q: Queryable, now: Date, clock: ClockState): Promise<MarketOverview> {
  const securities = await loadSummaries(q, now)
  const trading = securities.filter((s) => s.status === 'trading')
  const totals = await one(
    q,
    `SELECT (SELECT COALESCE(SUM(pool_cents), 0)::bigint FROM distributions) AS paid,
            (SELECT COALESCE(SUM(o.shares_subscribed * o.price_cents), 0)::bigint FROM offerings o
             WHERE o.status = 'funded') AS raised,
            (SELECT COUNT(DISTINCT user_id) FROM positions WHERE quantity > 0) AS investors,
            (SELECT COALESCE(SUM(t.price_cents * t.quantity), 0)::bigint FROM trades t
             WHERE t.sim_time >= $1) AS volume`,
    [new Date(`${dayKey(now)}T00:00:00.000Z`)],
  )
  return {
    clock,
    period: periodKey(now),
    securities,
    index: await loadIndex(q, now),
    stats: {
      listed: trading.length,
      marketCapCents: trading.reduce((a, s) => a + s.marketCapCents, 0),
      volumeTodayCents: totals.volume,
      paidAllTimeCents: totals.paid,
      raisedAllTimeCents: totals.raised,
      investors: totals.investors,
    },
    news: await loadNews(q, 24),
  }
}

/** Who is looking: nobody in particular, or a signed-in person. */
export type Viewer = { id: string; role: string } | null

/**
 * The security behind a ticker, as far as this viewer may know of it.
 *
 * An application that is still in review, or was turned down, is the
 * applicant's business: to everyone but its owner and staff the ticker does
 * not exist. Every read by ticker goes through here, so the rule cannot be
 * forgotten on one endpoint.
 */
export async function securityByTicker(q: Queryable, ticker: string, viewer: Viewer): Promise<Row> {
  const symbol = ticker.toUpperCase()
  const row = await maybeOne(
    q,
    `SELECT s.*, o.status AS offering_status, c.owner_user_id
     FROM securities s JOIN creators c ON c.id = s.creator_id LEFT JOIN offerings o ON o.security_id = s.id
     WHERE s.ticker = $1`,
    [symbol],
  )
  if (!row) throw fail.notFound(symbol)
  const unlisted = row.offering_status === 'in_review' || row.offering_status === 'rejected'
  if (unlisted && !(viewer && (viewer.role === 'admin' || viewer.id === row.owner_user_id))) throw fail.notFound(symbol)
  return row
}

export function toPosition(r: Row): PositionView {
  const v = r.valuation as StoredValuationView | null
  const trading = r.status === 'trading'
  const price = trading ? ((r.last_price_cents ?? r.offer_price_cents) as number) : 0
  const quantity = r.quantity as number
  const value = quantity * price
  return {
    ticker: r.ticker,
    creator: creatorCard(r),
    status: r.status,
    quantity,
    reserved: r.reserved,
    costBasisCents: r.cost_basis_cents,
    avgCostCents: quantity > 0 ? Math.round(r.cost_basis_cents / quantity) : 0,
    priceCents: price,
    prevCloseCents: trading ? ((r.prev_close_cents ?? price) as number) : 0,
    valueCents: value,
    unrealizedCents: value - r.cost_basis_cents,
    realizedCents: r.realized_pnl_cents,
    incomeCents: r.income_cents,
    estNextPayoutCents: trading && v?.projectedPerShare.length ? Math.round(v.projectedPerShare[0] * quantity) : null,
  }
}

export async function loadPositions(q: Queryable, userId: string, ticker?: string): Promise<PositionView[]> {
  const rows = await q.query(
    `SELECT p.*, s.ticker, s.status, s.last_price_cents, s.prev_close_cents, s.offer_price_cents, s.valuation,
            ${CREATOR_COLS}
     FROM positions p JOIN securities s ON s.id = p.security_id JOIN creators c ON c.id = s.creator_id
     WHERE p.user_id = $1 AND (p.quantity > 0 OR p.income_cents > 0 OR p.realized_pnl_cents <> 0)
       AND ($2::text IS NULL OR s.ticker = $2)
     ORDER BY p.quantity * COALESCE(s.last_price_cents, 0) DESC`,
    [userId, ticker ?? null],
  )
  return rows.map(toPosition)
}

export async function loadDetail(q: Queryable, now: Date, ticker: string, viewer: Viewer): Promise<SecurityDetail> {
  const userId = viewer?.id
  const sec = await securityByTicker(q, ticker, viewer)
  if (sec.status === 'offering' || sec.status === 'cancelled') {
    throw fail.conflict('NOT_LISTED', `${sec.ticker} is not trading yet.`)
  }
  const [summary] = await loadSummaries(q, now, sec.ticker)
  const extra = await one(
    q,
    `SELECT c.bio, c.platforms, o.id AS offering_id, o.use_of_funds, o.shares_subscribed * o.price_cents AS raised,
            (SELECT COUNT(*) FROM positions p WHERE p.security_id = $1 AND p.quantity > 0) AS holders,
            ${SUMMARY_COLUMNS}
     FROM creators c LEFT JOIN offerings o ON o.security_id = $1 LEFT JOIN verifications v ON v.offering_id = o.id
     WHERE c.id = $2`,
    [sec.id, sec.creator_id],
  )
  const v = sec.valuation as StoredValuationView | null
  const period = periodKey(now)
  const trading = sec.status === 'trading'
  return {
    ...summary,
    bio: extra.bio,
    platforms: extra.platforms,
    eligibleSources: sec.eligible_sources,
    totalShares: sec.total_shares,
    startPeriod: sec.start_period,
    endPeriod: sec.end_period,
    periodsPaid: sec.periods_paid,
    totalDistributedCents: sec.total_distributed_cents,
    raisedCents: extra.raised ?? 0,
    holders: extra.holders,
    useOfFunds: extra.use_of_funds ?? '',
    valuation: v,
    nextPayout:
      trading && v && v.projectedPerShare.length > 0 && period <= sec.end_period
        ? {
            period,
            payDay: dayKey(periodStart(addMonths(period, 1))),
            estPerShareCents: v.projectedPerShare[0],
          }
        : null,
    watching: userId
      ? (await q.query('SELECT 1 FROM watchlist WHERE user_id = $1 AND security_id = $2', [userId, sec.id])).length > 0
      : false,
    position: userId ? ((await loadPositions(q, userId, sec.ticker))[0] ?? null) : null,
    offeringId: extra.offering_id,
    verification: summarize(extra),
    awaitingStatement: trading ? ((await statementsDue(q, now, sec.creator_id)).find((d) => d.ticker === sec.ticker)?.period ?? null) : null,
  }
}

const RANGE_DAYS = new Map([
  ['1W', 7],
  ['1M', 30],
  ['3M', 91],
  ['6M', 182],
  ['1Y', 365],
  ['ALL', 10_000],
])

/** Days of history behind a chart range. Anything unrecognised gets the default three months. */
export const rangeDays = (range: string): number => RANGE_DAYS.get(range) ?? 91

export async function loadCandles(q: Queryable, now: Date, ticker: string, range: string, viewer: Viewer): Promise<Candle[]> {
  const sec = await securityByTicker(q, ticker, viewer)
  const days = rangeDays(range)
  const rows = await q.query(
    `SELECT day, open_cents, high_cents, low_cents, close_cents, volume, fair_value_cents
     FROM candles WHERE security_id = $1 AND day >= $2 ORDER BY day`,
    [sec.id, addDays(dayKey(now), -days)],
  )
  return rows.map((r) => ({
    day: r.day,
    o: r.open_cents,
    h: r.high_cents,
    l: r.low_cents,
    c: r.close_cents,
    v: r.volume,
    fv: r.fair_value_cents,
  }))
}

export async function loadFundamentals(q: Queryable, ticker: string, viewer: Viewer): Promise<Fundamentals> {
  const sec = await securityByTicker(q, ticker, viewer)
  const sources = sec.eligible_sources as Source[]
  const reports = await q.query(
    `SELECT * FROM revenue_reports WHERE creator_id = $1 ORDER BY period DESC LIMIT 36`,
    [sec.creator_id],
  )
  const dists = await q.query('SELECT * FROM distributions WHERE security_id = $1 ORDER BY period', [sec.id])
  return {
    revenue: reports.reverse().map((r) => ({
      period: r.period,
      ads: r.ads_cents,
      sponsors: r.sponsors_cents,
      merch: r.merch_cents,
      memberships: r.memberships_cents,
      total: r.total_cents,
      eligible: eligibleOf(r, sources),
      subscribers: r.subscribers,
      views: r.views,
      engagementBps: r.engagement_bps,
      uploads: r.uploads,
    })),
    distributions: dists.map((d) => ({
      period: d.period,
      poolCents: d.pool_cents,
      eligibleCents: d.eligible_revenue_cents,
      perShareCents: d.shares_outstanding > 0 ? d.pool_cents / d.shares_outstanding : 0,
      holders: d.holders,
      paidAt: (d.paid_at as Date).toISOString(),
    })),
  }
}

export async function loadBook(q: Queryable, ticker: string, viewer: Viewer): Promise<BookView> {
  const sec = await securityByTicker(q, ticker, viewer)
  const book = await getBook(q, sec.id, 8)
  const trades = await q.query(
    `SELECT id, price_cents, quantity, taker_side, sim_time FROM trades WHERE security_id = $1
     ORDER BY seq DESC LIMIT 30`,
    [sec.id],
  )
  return {
    ...book,
    lastPriceCents: (sec.last_price_cents ?? sec.offer_price_cents) as number,
    trades: trades.map((t) => ({
      id: t.id,
      priceCents: t.price_cents,
      quantity: t.quantity,
      side: t.taker_side,
      simTime: (t.sim_time as Date).toISOString(),
    })),
  }
}
