/**
 * Monthly statements. Once a real creator is listed, each month's revenue is
 * what they state and staff confirm. Confirming a month does three things at
 * once: it goes on the record, the revenue is collected, and every contract
 * that covers the month pays its holders. Until then nobody is paid on it.
 *
 * (The demo's invented creators have no statements: a model generates their
 * months at each month end.)
 */
import { addMonths, monthsBetween, periodKey, periodLabel } from '../../shared/time'
import type { RevenueMethod } from '../../shared/types'
import { maybeOne, type Queryable, type Row, type Tx } from '../db'
import { fail } from '../errors'
import { type Effects, type EngineCtx, notify } from './context'
import { type DistributionResult, payDistribution, recordRevenueReport } from './distributions'
import { refreshValuation } from './valuations'

export interface MonthlyStatement {
  period: string
  ads: number
  sponsors: number
  merch: number
  memberships: number
  /** Where the proof of the figures can be seen. */
  evidence: string
}

export interface StatementDue {
  creatorId: string
  ticker: string
  period: string
  /** `due`: nothing stated yet. `submitted`: waiting on staff. `rejected`: sent back to the creator. */
  status: 'due' | 'submitted' | 'rejected'
  note: string | null
}

/** Engagement is not something a statement carries; the audience-quality score is held at neutral. */
const UNMEASURED_ENGAGEMENT_BPS = 450
const MAX_MONTHLY_CENTS = 100_000_000_00

/** A real creator's trading contracts that cover `period`. */
const covering = (q: Queryable, creatorId: string, period: string): Promise<Row[]> =>
  q.query(
    `SELECT id, ticker, start_period, end_period FROM securities
     WHERE creator_id = $1 AND status = 'trading' AND start_period <= $2 AND end_period >= $2 ORDER BY ticker`,
    [creatorId, period],
  )

/** The creator states a month that has ended. It replaces an earlier version that has not been confirmed. */
export async function submitMonthlyStatement(
  tx: Tx,
  ctx: EngineCtx,
  creatorId: string,
  userId: string,
  s: MonthlyStatement,
): Promise<void> {
  const creator = await maybeOne(tx, 'SELECT id, owner_user_id, revenue_source FROM creators WHERE id = $1 FOR UPDATE', [creatorId])
  if (!creator || creator.owner_user_id !== userId) throw fail.notFound('That creator')
  if (creator.revenue_source !== 'statements') {
    throw fail.conflict('SIMULATED_CREATOR', 'This creator is part of the demo: its revenue is generated, so there is nothing to state.')
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s.period)) throw fail.invalid('Give the month as YYYY-MM.')
  if (s.period >= periodKey(ctx.clock.now())) {
    throw fail.conflict('MONTH_NOT_OVER', `${periodLabel(s.period)} can be stated once the month has ended.`)
  }
  for (const cents of [s.ads, s.sponsors, s.merch, s.memberships]) {
    if (!Number.isSafeInteger(cents) || cents < 0 || cents > MAX_MONTHLY_CENTS) {
      throw fail.invalid('Every amount must be a whole number of cents, zero or more.')
    }
  }
  const evidence = s.evidence.trim()
  if (evidence.length < 10) throw fail.invalid('Say where the proof of these figures can be seen.')
  if ((await covering(tx, creatorId, s.period)).length === 0) throw fail.invalid(`No contract of yours covers ${periodLabel(s.period)}.`)

  const existing = await maybeOne(tx, 'SELECT status FROM revenue_statements WHERE creator_id = $1 AND period = $2', [creatorId, s.period])
  if (existing?.status === 'confirmed') throw fail.conflict('ALREADY_CONFIRMED', `${periodLabel(s.period)} has already been confirmed.`)

  // Audience figures are not on a statement; carry the last known ones forward.
  const last = await maybeOne(tx, 'SELECT subscribers, views, uploads FROM revenue_reports WHERE creator_id = $1 ORDER BY period DESC LIMIT 1', [creatorId])
  await tx.query(
    `INSERT INTO revenue_statements (creator_id, period, ads_cents, sponsors_cents, merch_cents, memberships_cents,
                                     subscribers, views, uploads, evidence, submitted_by, submitted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (creator_id, period) DO UPDATE SET
       ads_cents = EXCLUDED.ads_cents, sponsors_cents = EXCLUDED.sponsors_cents, merch_cents = EXCLUDED.merch_cents,
       memberships_cents = EXCLUDED.memberships_cents, evidence = EXCLUDED.evidence, submitted_by = EXCLUDED.submitted_by,
       submitted_at = EXCLUDED.submitted_at, status = 'submitted', method = NULL, note = NULL, confirmed_by = NULL, confirmed_at = NULL`,
    [creatorId, s.period, s.ads, s.sponsors, s.merch, s.memberships, last?.subscribers ?? 0, last?.views ?? 0, last?.uploads ?? 0, evidence, userId, ctx.clock.now()],
  )
}

/**
 * Staff decide on a stated month. Confirming it records the revenue, collects
 * it, and pays every contract that covers the month. Months are confirmed in
 * order, so a later one can never be paid while an earlier one is open.
 */
export async function decideMonthlyStatement(
  tx: Tx,
  ctx: EngineCtx,
  creatorId: string,
  period: string,
  by: string | null,
  decision: { verified: boolean; method: RevenueMethod; note?: string },
  fx: Effects,
): Promise<DistributionResult[]> {
  const m = await maybeOne(tx, 'SELECT * FROM revenue_statements WHERE creator_id = $1 AND period = $2 FOR UPDATE', [creatorId, period])
  if (!m || m.status !== 'submitted') throw fail.conflict('NOTHING_TO_CONFIRM', 'There is no submitted statement for that month.')
  const now = ctx.clock.now()
  const note = decision.note?.trim() || null
  const close = (status: 'confirmed' | 'rejected') =>
    tx.query(
      `UPDATE revenue_statements SET status = $3, method = $4, note = $5, confirmed_by = $6, confirmed_at = $7
       WHERE creator_id = $1 AND period = $2`,
      [creatorId, period, status, decision.method, note, by, now],
    )
  if (!decision.verified) {
    await close('rejected')
    return []
  }

  const contracts = await covering(tx, creatorId, period)
  for (const c of contracts) {
    const paidBefore = (
      await tx.query<{ n: number }>('SELECT COUNT(*) AS n FROM distributions WHERE security_id = $1 AND period < $2', [c.id, period])
    )[0].n
    const owed = monthsBetween(c.start_period, period)
    if (paidBefore < owed) {
      const first = (await tx.query<{ period: string }>('SELECT period FROM distributions WHERE security_id = $1 ORDER BY period', [c.id])).map((d) => d.period)
      let earliest = c.start_period as string
      while (first.includes(earliest)) earliest = addMonths(earliest, 1)
      throw fail.conflict('OUT_OF_ORDER', `Confirm ${periodLabel(earliest)} first: ${c.ticker} is paid month by month, in order.`)
    }
  }

  const fresh = await recordRevenueReport(
    tx,
    ctx,
    {
      creatorId,
      period,
      adsCents: m.ads_cents,
      sponsorsCents: m.sponsors_cents,
      merchCents: m.merch_cents,
      membershipsCents: m.memberships_cents,
      subscribers: m.subscribers,
      views: m.views,
      engagementBps: UNMEASURED_ENGAGEMENT_BPS,
      uploads: m.uploads,
    },
    { collect: contracts.length > 0 },
  )
  if (!fresh) throw fail.conflict('ALREADY_CONFIRMED', `${periodLabel(period)} is already on the record.`)

  const paid: DistributionResult[] = []
  for (const c of contracts) {
    const d = await payDistribution(tx, ctx, c.id, period, fx)
    if (d) paid.push(d)
  }
  for (const s of await tx.query<{ id: string }>(`SELECT id FROM securities WHERE creator_id = $1 AND status IN ('trading', 'offering')`, [creatorId])) {
    await refreshValuation(tx, s.id)
  }
  await close('confirmed')
  fx.marketChanged = true
  return paid
}

/**
 * For every real creator's trading contract, the earliest month that has ended
 * and has not been paid, and where its statement stands.
 */
export async function statementsDue(q: Queryable, now: Date, creatorId?: string): Promise<StatementDue[]> {
  const current = periodKey(now)
  const rows = await q.query(
    `SELECT s.creator_id, s.ticker, s.start_period, s.end_period,
            (SELECT MAX(d.period) FROM distributions d WHERE d.security_id = s.id) AS last_paid
     FROM securities s JOIN creators c ON c.id = s.creator_id
     WHERE s.status = 'trading' AND c.revenue_source = 'statements' AND ($1::text IS NULL OR s.creator_id = $1)
     ORDER BY s.ticker`,
    [creatorId ?? null],
  )
  const out: StatementDue[] = []
  for (const r of rows) {
    const period = r.last_paid ? addMonths(r.last_paid, 1) : (r.start_period as string)
    if (period >= current || period > r.end_period) continue
    const m = await maybeOne(q, 'SELECT status, note FROM revenue_statements WHERE creator_id = $1 AND period = $2', [r.creator_id, period])
    out.push({
      creatorId: r.creator_id,
      ticker: r.ticker,
      period,
      status: m?.status === 'submitted' ? 'submitted' : m?.status === 'rejected' ? 'rejected' : 'due',
      note: m?.status === 'rejected' ? (m.note ?? null) : null,
    })
  }
  return out
}

/** At a month end, tell each real creator whose contract covers the month that its statement is now theirs to make. */
export async function announceStatementsDue(tx: Tx, ctx: EngineCtx, period: string, fx: Effects): Promise<void> {
  const owners = await tx.query<{ owner_user_id: string; ticker: string }>(
    `SELECT DISTINCT ON (c.id) c.owner_user_id, s.ticker FROM securities s JOIN creators c ON c.id = s.creator_id
     WHERE s.status = 'trading' AND c.revenue_source = 'statements' AND c.owner_user_id IS NOT NULL
       AND s.start_period <= $1 AND s.end_period >= $1
     ORDER BY c.id, s.ticker`,
    [period],
  )
  for (const o of owners) {
    await notify(tx, fx, {
      userId: o.owner_user_id,
      type: 'statement_due',
      title: `${o.ticker}: your ${periodLabel(period)} statement is due`,
      body: 'State the month in the Studio. Your investors are paid as soon as it is confirmed.',
      data: { ticker: o.ticker, period },
      simTime: ctx.clock.now(),
    })
  }
}
