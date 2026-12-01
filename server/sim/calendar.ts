/**
 * What happens when the market calendar turns: the daily roll and the
 * month-end close. Used live by the scheduler and, with a manual clock, by the
 * seeder to build the market's history through the same code paths.
 */
import { type Tx, type Queryable } from '../db'
import { type Effects, type EngineCtx, recordEvent } from '../domain/context'
import { payDistribution, recordRevenueReport, type DistributionResult } from '../domain/distributions'
import { announceStatementsDue } from '../domain/statements'
import { refreshValuation } from '../domain/valuations'
import { initialState, simulateMonth, type SimParams, type SimState } from './fundamentals'

export interface MonthClose {
  period: string
  reports: number
  distributions: DistributionResult[]
  /** Sentiment shocks from the month's news, by security id. */
  shocks: Map<string, number>
}

/**
 * Close a month: every creator reports revenue, every trading contract pays
 * its holders, and every security is revalued. One transaction, all or nothing.
 */
export async function closeMonth(
  tx: Tx,
  ctx: EngineCtx,
  period: string,
  worldSeed: number,
  fx: Effects,
): Promise<MonthClose> {
  const creators = await tx.query<{
    id: string
    slug: string
    name: string
    sim_params: SimParams
    sim_state: SimState | Record<string, never>
  }>(`SELECT id, slug, name, sim_params, sim_state FROM creators WHERE sim_params <> '{}'::jsonb ORDER BY slug`)

  const securities = await tx.query<{ id: string; creator_id: string; ticker: string; status: string; offering_status: string | null }>(
    `SELECT s.id, s.creator_id, s.ticker, s.status, o.status AS offering_status
     FROM securities s LEFT JOIN offerings o ON o.security_id = s.id
     WHERE s.status IN ('trading', 'offering') ORDER BY s.ticker`,
  )
  // News is only published about creators the public can already see: an application
  // still in review keeps building its track record, but nothing is said about it.
  const byCreator = new Map(
    securities.filter((s) => s.status === 'trading' || s.offering_status !== 'in_review').map((s) => [s.creator_id, s]),
  )
  // Revenue is only routed through the platform for creators with a contract in force this period.
  const collecting = new Set(
    (
      await tx.query<{ creator_id: string }>(
        `SELECT DISTINCT creator_id FROM securities
         WHERE status = 'trading' AND start_period <= $1 AND end_period >= $1`,
        [period],
      )
    ).map((r) => r.creator_id),
  )
  const shocks = new Map<string, number>()
  let reports = 0

  for (const c of creators) {
    const state = 'level' in c.sim_state ? (c.sim_state as SimState) : initialState(c.sim_params)
    const month = simulateMonth(c.sim_params, state, period, `${worldSeed}:${c.slug}`, c.name)
    const fresh = await recordRevenueReport(
      tx,
      ctx,
      {
        creatorId: c.id,
        period,
        adsCents: month.adsCents,
        sponsorsCents: month.sponsorsCents,
        merchCents: month.merchCents,
        membershipsCents: month.membershipsCents,
        subscribers: month.subscribers,
        views: month.views,
        engagementBps: month.engagementBps,
        uploads: month.uploads,
      },
      { collect: collecting.has(c.id) },
    )
    if (!fresh) continue
    reports++
    await tx.query('UPDATE creators SET sim_state = $2::jsonb WHERE id = $1', [c.id, JSON.stringify(month.state)])
    const sec = byCreator.get(c.id)
    if (!sec) continue
    for (const e of month.events) {
      await recordEvent(tx, fx, {
        type: e.type,
        creatorId: c.id,
        securityId: sec.id,
        ticker: sec.ticker,
        title: e.title,
        body: e.body,
        data: { period },
        simTime: ctx.clock.now(),
      })
      shocks.set(sec.id, (shocks.get(sec.id) ?? 0) + e.sentiment)
    }
  }

  // A contract pays on a month once that month is on the record. An invented creator's month has
  // just been generated; a real creator's arrives when their statement is confirmed, and pays then.
  const onRecord = new Set(
    (await tx.query<{ creator_id: string }>('SELECT creator_id FROM revenue_reports WHERE period = $1', [period])).map((r) => r.creator_id),
  )
  const distributions: DistributionResult[] = []
  for (const s of securities) {
    if (s.status !== 'trading' || !onRecord.has(s.creator_id)) continue
    const d = await payDistribution(tx, ctx, s.id, period, fx)
    if (d) distributions.push(d)
  }
  await announceStatementsDue(tx, ctx, period, fx)
  for (const s of securities) await refreshValuation(tx, s.id)

  fx.marketChanged = true
  return { period, reports, distributions, shocks }
}

/** Start a new market day: yesterday's last price becomes the previous close and a fresh candle opens. */
export async function openDay(tx: Tx, day: string): Promise<void> {
  await tx.query(`UPDATE securities SET prev_close_cents = last_price_cents WHERE status = 'trading'`)
  await tx.query(
    `INSERT INTO candles (security_id, day, open_cents, high_cents, low_cents, close_cents, volume, fair_value_cents)
     SELECT id, $1, last_price_cents, last_price_cents, last_price_cents, last_price_cents, 0, fair_value_cents
     FROM securities WHERE status = 'trading' AND last_price_cents IS NOT NULL
     ON CONFLICT (security_id, day) DO NOTHING`,
    [day],
  )
}

/**
 * Record end-of-day account value for every person (cash + holdings at last price + cash in escrow).
 *
 * Only changes are stored: an account whose value is what it was at its last
 * snapshot gets no new row, and the read side carries the last value forward.
 * Otherwise every account ever opened would cost a row per market day forever.
 */
export async function snapshotPortfolios(q: Queryable, day: string): Promise<void> {
  await q.query(
    `INSERT INTO portfolio_snapshots (user_id, day, equity_cents, cash_cents)
     SELECT v.user_id, $1, v.equity, v.cash
     FROM (SELECT u.id AS user_id,
                  a.balance_cents + COALESCE(h.value, 0) + COALESCE(e.amount, 0) AS equity,
                  a.balance_cents AS cash
           FROM users u
           JOIN accounts a ON a.id = 'user:' || u.id || ':cash'
           LEFT JOIN (SELECT p.user_id, SUM(p.quantity * s.last_price_cents)::bigint AS value
                      FROM positions p JOIN securities s ON s.id = p.security_id
                      WHERE s.status = 'trading' AND p.quantity > 0 GROUP BY p.user_id) h ON h.user_id = u.id
           LEFT JOIN (SELECT user_id, SUM(amount_cents)::bigint AS amount FROM subscriptions
                      WHERE status = 'committed' GROUP BY user_id) e ON e.user_id = u.id
           WHERE u.role <> 'bot') v
     LEFT JOIN LATERAL (SELECT ps.equity_cents, ps.cash_cents FROM portfolio_snapshots ps
                        WHERE ps.user_id = v.user_id AND ps.day < $1 ORDER BY ps.day DESC LIMIT 1) last ON TRUE
     WHERE last.equity_cents IS NULL OR last.equity_cents <> v.equity OR last.cash_cents <> v.cash
     ON CONFLICT (user_id, day) DO UPDATE SET equity_cents = EXCLUDED.equity_cents, cash_cents = EXCLUDED.cash_cents`,
    [day],
  )
}

/** Offerings whose scheduled moment has arrived. */
export async function dueOfferings(q: Queryable, now: Date): Promise<{ open: string[]; settle: string[] }> {
  const open = await q.query<{ id: string }>(
    `SELECT id FROM offerings WHERE status = 'upcoming' AND opens_at <= $1 ORDER BY opens_at`,
    [now],
  )
  const settle = await q.query<{ id: string }>(
    `SELECT id FROM offerings WHERE status = 'live' AND (closes_at <= $1 OR shares_subscribed >= shares_offered)
     ORDER BY closes_at`,
    [now],
  )
  return { open: open.map((r) => r.id), settle: settle.map((r) => r.id) }
}

export async function getState<T>(q: Queryable, key: string): Promise<T | null> {
  const rows = await q.query<{ value: T }>('SELECT value FROM platform_state WHERE key = $1', [key])
  return rows[0]?.value ?? null
}

export async function setState(q: Queryable, key: string, value: unknown): Promise<void> {
  await q.query(
    `INSERT INTO platform_state (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, JSON.stringify(value)],
  )
}
