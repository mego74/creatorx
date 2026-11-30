/**
 * Payouts. Each month a creator's verified revenue lands in their collection
 * account; every revenue-share contract then pays its investors their slice,
 * split across holders of record in whole cents that add up exactly.
 *
 *   pool          = ⌊ eligible revenue × share% × issued ÷ authorised ⌋
 *   holder payout = pool × holder's shares ÷ shares outstanding   (largest-remainder rounding)
 */
import { fmtUsd, plural } from '../../shared/format'
import { allocateProRata, investorPool } from '../../shared/money'
import { periodLabel } from '../../shared/time'
import type { Source } from '../../shared/valuation'
import { insertMany, maybeOne, type Tx } from '../db'
import { newId } from '../ids'
import { type Effects, type EngineCtx, notify, recordEvent } from './context'
import { ACCT, ensureAccount, postEntry } from './ledger'
import { cancelLiveOrders } from './orders'

export interface RevenueReport {
  creatorId: string
  period: string
  adsCents: number
  sponsorsCents: number
  merchCents: number
  membershipsCents: number
  subscribers: number
  views: number
  engagementBps: number
  uploads: number
}

/**
 * Record a creator's verified revenue for a period. Returns false if the
 * period was already recorded.
 *
 * With `collect` (the default) the revenue also lands in the creator's
 * collection account, which is what investor payouts are drawn from. Pass
 * `collect: false` for history from before a creator had a contract: it is
 * verified track record, not money that flowed through the platform.
 */
export async function recordRevenueReport(
  tx: Tx,
  ctx: EngineCtx,
  r: RevenueReport,
  opts: { collect?: boolean } = {},
): Promise<boolean> {
  const total = r.adsCents + r.sponsorsCents + r.merchCents + r.membershipsCents
  const inserted = await tx.query(
    `INSERT INTO revenue_reports (creator_id, period, ads_cents, sponsors_cents, merch_cents, memberships_cents,
                                  total_cents, subscribers, views, engagement_bps, uploads, reported_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (creator_id, period) DO NOTHING RETURNING period`,
    [
      r.creatorId,
      r.period,
      r.adsCents,
      r.sponsorsCents,
      r.merchCents,
      r.membershipsCents,
      total,
      r.subscribers,
      r.views,
      r.engagementBps,
      r.uploads,
      ctx.clock.now(),
    ],
  )
  if (inserted.length === 0) return false
  if (total > 0 && opts.collect !== false) {
    await ensureAccount(tx, ACCT.earnings(r.creatorId), 'creator_earnings')
    await postEntry(tx, {
      kind: 'revenue',
      memo: `${periodLabel(r.period)} revenue collected`,
      refType: 'creator',
      refId: r.creatorId,
      idempotencyKey: `revenue:${r.creatorId}:${r.period}`,
      simTime: ctx.clock.now(),
      lines: [
        { accountId: ACCT.creatorRevenue, amountCents: -total },
        { accountId: ACCT.earnings(r.creatorId), amountCents: total },
      ],
    })
  }
  return true
}

export interface DistributionResult {
  id: string
  securityId: string
  ticker: string
  period: string
  eligibleCents: number
  poolCents: number
  holders: number
  matured: boolean
}

/**
 * Pay one security's investors for one period. Returns null when there is
 * nothing to do (not trading, outside the contract's term, or already paid).
 */
export async function payDistribution(
  tx: Tx,
  ctx: EngineCtx,
  securityId: string,
  period: string,
  fx: Effects,
): Promise<DistributionResult | null> {
  const sec = await maybeOne(
    tx,
    `SELECT s.*, c.name AS creator_name FROM securities s JOIN creators c ON c.id = s.creator_id
     WHERE s.id = $1 FOR UPDATE OF s`,
    [securityId],
  )
  if (!sec || sec.status !== 'trading') return null
  if (period < sec.start_period || period > sec.end_period) return null
  if (await maybeOne(tx, 'SELECT 1 FROM distributions WHERE security_id = $1 AND period = $2', [sec.id, period])) return null

  const report = await maybeOne(tx, 'SELECT * FROM revenue_reports WHERE creator_id = $1 AND period = $2', [
    sec.creator_id,
    period,
  ])
  if (!report) throw new Error(`no revenue report for ${sec.ticker} in ${period}`)

  const sources = sec.eligible_sources as Source[]
  const eligible = sources.reduce((a, s) => a + (report[`${s}_cents`] as number), 0)
  const pool = investorPool(eligible, sec.revenue_share_bps, sec.issued_shares, sec.total_shares)

  const holders = await tx.query<{ user_id: string; quantity: number }>(
    `SELECT user_id, quantity FROM positions WHERE security_id = $1 AND quantity > 0 ORDER BY user_id FOR UPDATE`,
    [sec.id],
  )
  const outstanding = holders.reduce((a, h) => a + h.quantity, 0)
  if (outstanding !== sec.issued_shares) {
    throw new Error(`${sec.ticker}: holdings (${outstanding}) do not match shares issued (${sec.issued_shares})`)
  }
  const amounts = allocateProRata(pool, holders.map((h) => h.quantity))
  const paid = holders.map((h, i) => ({ ...h, amount: amounts[i] })).filter((h) => h.amount > 0)
  const now = ctx.clock.now()
  const label = periodLabel(period)

  let entrySeq: number | null = null
  if (pool > 0) {
    const entry = await postEntry(tx, {
      kind: 'distribution',
      memo: `${sec.ticker} ${label} revenue share`,
      refType: 'security',
      refId: sec.id,
      idempotencyKey: `distribution:${sec.id}:${period}`,
      simTime: now,
      lines: [
        { accountId: ACCT.earnings(sec.creator_id), amountCents: -pool },
        ...paid.map((h) => ({ accountId: ACCT.cash(h.user_id), amountCents: h.amount })),
      ],
    })
    entrySeq = entry.seq
  }

  const id = newId('dst')
  await tx.query(
    `INSERT INTO distributions (id, security_id, period, eligible_revenue_cents, pool_cents, shares_outstanding,
                                holders, entry_seq, paid_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, sec.id, period, eligible, pool, outstanding, holders.length, entrySeq, now],
  )
  if (paid.length > 0) {
    await insertMany(
      tx,
      'distribution_payouts',
      ['distribution_id', 'user_id', 'shares', 'amount_cents'],
      paid.map((h) => [id, h.user_id, h.quantity, h.amount]),
    )
    const params: unknown[] = [sec.id]
    const values = paid.map((h) => `($${params.push(h.user_id)}::text, $${params.push(h.amount)}::bigint)`)
    await tx.query(
      `UPDATE positions p SET income_cents = p.income_cents + v.amount, updated_at = now()
       FROM (VALUES ${values.join(', ')}) AS v(user_id, amount)
       WHERE p.security_id = $1 AND p.user_id = v.user_id`,
      params,
    )
  }

  const matured = period === sec.end_period
  await tx.query(
    `UPDATE securities SET total_distributed_cents = total_distributed_cents + $2, periods_paid = periods_paid + 1
     WHERE id = $1`,
    [sec.id, pool],
  )

  const perShare = outstanding > 0 ? pool / outstanding : 0
  for (const h of paid) {
    await notify(tx, fx, {
      userId: h.user_id,
      type: 'payout',
      title: `${sec.ticker} paid you ${fmtUsd(h.amount)}`,
      body: `${label} revenue share · ${plural(h.quantity, 'share')} × ${fmtUsd(perShare, { decimals: 4 })}`,
      data: { ticker: sec.ticker, period, amountCents: h.amount, shares: h.quantity },
      simTime: now,
    })
  }
  await recordEvent(tx, fx, {
    type: 'distribution',
    creatorId: sec.creator_id,
    securityId: sec.id,
    ticker: sec.ticker,
    title: `${sec.ticker} pays ${fmtUsd(perShare, { decimals: 4 })} a share for ${label}`,
    body: `${fmtUsd(pool, { compact: true })} to ${plural(holders.length, 'holder')} from ${fmtUsd(eligible, { compact: true })} of eligible revenue.`,
    data: { period, poolCents: pool, eligibleCents: eligible, perShareCents: perShare },
    simTime: now,
  })

  if (matured) {
    await cancelLiveOrders(tx, { securityId: sec.id }, fx)
    await tx.query(`UPDATE securities SET status = 'matured', fair_value_cents = 0 WHERE id = $1`, [sec.id])
    const lifetime = sec.total_distributed_cents + pool
    for (const h of holders) {
      await notify(tx, fx, {
        userId: h.user_id,
        type: 'matured',
        title: `${sec.ticker} has matured`,
        body: `The contract has paid its final month. It paid ${fmtUsd(lifetime, { compact: true })} to investors over its life.`,
        data: { ticker: sec.ticker },
        simTime: now,
      })
    }
    await recordEvent(tx, fx, {
      type: 'matured',
      creatorId: sec.creator_id,
      securityId: sec.id,
      ticker: sec.ticker,
      title: `${sec.ticker} matures`,
      body: `${sec.creator_name}'s ${sec.term_months}-month revenue share has run its course, paying investors ${fmtUsd(lifetime, { compact: true })} in total.`,
      simTime: now,
    })
    fx.marketChanged = true
  }

  fx.books.add(sec.id)
  return {
    id,
    securityId: sec.id,
    ticker: sec.ticker,
    period,
    eligibleCents: eligible,
    poolCents: pool,
    holders: holders.length,
    matured,
  }
}
