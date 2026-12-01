/**
 * The primary market. A creator lists a revenue-share contract as a fixed-price
 * offering; investors subscribe and their cash sits in a per-offering escrow
 * account. When the offering closes it either settles (shares are issued, the
 * creator is paid, the security starts trading) or fails (everyone is refunded).
 */
import { fmtUsd, plural } from '../../shared/format'
import { mulBps } from '../../shared/money'
import { addMonths, DAY_MS, dayKey, periodKey } from '../../shared/time'
import type { Source } from '../../shared/valuation'
import { maybeOne, one, type Tx } from '../db'
import { fail } from '../errors'
import { newId } from '../ids'
import { type Effects, type EngineCtx, isBot, notify, recordEvent } from './context'
import { ACCT, ensureAccount, getBalance, postEntry } from './ledger'
import { assertVerified } from './verification'

export type OfferingStatus = 'in_review' | 'upcoming' | 'live' | 'funded' | 'failed' | 'rejected'

export interface OfferingRow {
  id: string
  security_id: string
  price_cents: number
  shares_offered: number
  min_shares: number
  shares_subscribed: number
  status: OfferingStatus
  opens_at: Date | null
  closes_at: Date | null
  use_of_funds: string
  placement_fee_bps: number
  review_note: string | null
  settled_at: Date | null
}

/** One person may take at most this fraction of an offering (bots are exempt). */
export const MAX_INVESTOR_SHARE_BPS = 1000
/** A live offering stays open this many market days. */
export const OFFERING_DAYS = 21
/** An offering settles only if at least this share of it is subscribed. */
export const MIN_FILL_BPS = 6000

export interface ListingInput {
  creatorId: string
  ticker: string
  revenueShareBps: number
  termMonths: number
  eligibleSources: Source[]
  /** Shares offered; this is also the authorised share count. */
  shares: number
  priceCents: number
  /** The offering only settles if at least this many shares are subscribed. */
  minShares: number
  opensAt: Date
  closesAt: Date
  useOfFunds: string
  status: 'in_review' | 'upcoming' | 'live'
}

export async function createListing(
  tx: Tx,
  ctx: EngineCtx,
  input: ListingInput,
): Promise<{ securityId: string; offeringId: string }> {
  if (!/^[A-Z]{2,5}$/.test(input.ticker)) throw fail.invalid('Ticker must be 2–5 capital letters.')
  if (input.eligibleSources.length === 0) throw fail.invalid('At least one revenue source must be shared.')
  if (input.minShares > input.shares) throw fail.invalid('The minimum cannot exceed the shares offered.')
  if (input.closesAt <= input.opensAt) throw fail.invalid('The offering must close after it opens.')
  const taken = await maybeOne(tx, 'SELECT 1 FROM securities WHERE ticker = $1', [input.ticker])
  if (taken) throw fail.conflict('TICKER_TAKEN', `The ticker ${input.ticker} is already in use.`)

  const securityId = newId('sec')
  const offeringId = newId('off')
  await tx.query(
    `INSERT INTO securities (id, creator_id, ticker, revenue_share_bps, term_months, eligible_sources,
                             total_shares, status, offer_price_cents)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'offering', $8)`,
    [
      securityId,
      input.creatorId,
      input.ticker,
      input.revenueShareBps,
      input.termMonths,
      JSON.stringify(input.eligibleSources),
      input.shares,
      input.priceCents,
    ],
  )
  await tx.query(
    `INSERT INTO offerings (id, security_id, price_cents, shares_offered, min_shares, status, opens_at, closes_at,
                            use_of_funds, placement_fee_bps)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      offeringId,
      securityId,
      input.priceCents,
      input.shares,
      input.minShares,
      input.status,
      input.opensAt,
      input.closesAt,
      input.useOfFunds,
      ctx.config.placementFeeBps,
    ],
  )
  await ensureAccount(tx, ACCT.escrow(offeringId), 'escrow')
  await ensureAccount(tx, ACCT.proceeds(input.creatorId), 'creator_proceeds')
  await ensureAccount(tx, ACCT.earnings(input.creatorId), 'creator_earnings')
  return { securityId, offeringId }
}

async function lockOffering(tx: Tx, offeringId: string) {
  const row = await maybeOne<OfferingRow & { ticker: string; creator_id: string; creator_name: string }>(
    tx,
    `SELECT o.*, s.ticker, s.creator_id, c.name AS creator_name
     FROM offerings o JOIN securities s ON s.id = o.security_id JOIN creators c ON c.id = s.creator_id
     WHERE o.id = $1 FOR UPDATE OF o`,
    [offeringId],
  )
  if (!row) throw fail.notFound('That offering')
  return row
}

export interface SubscribeInput {
  userId: string
  offeringId: string
  shares: number
  idempotencyKey?: string
}

export interface SubscriptionRow {
  id: string
  offering_id: string
  user_id: string
  shares: number
  amount_cents: number
  status: 'committed' | 'allocated' | 'refunded'
}

export async function subscribe(tx: Tx, ctx: EngineCtx, input: SubscribeInput, fx: Effects): Promise<SubscriptionRow> {
  const { userId, shares } = input
  if (!Number.isSafeInteger(shares) || shares < 1) throw fail.invalid('Subscribe for a whole number of shares.')

  if (input.idempotencyKey) {
    const prior = await maybeOne<SubscriptionRow>(
      tx,
      'SELECT * FROM subscriptions WHERE user_id = $1 AND idempotency_key = $2',
      [userId, input.idempotencyKey],
    )
    if (prior) return prior
  }

  const off = await lockOffering(tx, input.offeringId)
  const now = ctx.clock.now()
  if (off.status !== 'live' || (off.closes_at && now >= off.closes_at)) {
    throw fail.conflict('OFFERING_CLOSED', `The ${off.ticker} offering is not open.`)
  }
  const left = off.shares_offered - off.shares_subscribed
  if (shares > left) {
    throw fail.conflict('OVERSUBSCRIBED', left === 0 ? 'This offering is fully subscribed.' : `Only ${plural(left, 'share')} left.`)
  }
  if (!(await isBot(tx, userId))) {
    const cap = Math.max(1, Math.floor((off.shares_offered * MAX_INVESTOR_SHARE_BPS) / 10_000))
    const mine = await one<{ n: number }>(
      tx,
      `SELECT COALESCE(SUM(shares), 0)::bigint AS n FROM subscriptions
       WHERE offering_id = $1 AND user_id = $2 AND status = 'committed'`,
      [off.id, userId],
    )
    if (mine.n + shares > cap) {
      throw fail.conflict(
        'INVESTOR_CAP',
        `One investor can take at most ${MAX_INVESTOR_SHARE_BPS / 100}% of an offering — ${plural(cap, 'share')} here` +
          (mine.n > 0 ? `, and you already hold ${mine.n}.` : '.'),
      )
    }
  }

  const amount = shares * off.price_cents
  const bal = await getBalance(tx, ACCT.cash(userId))
  if (bal.availableCents < amount) {
    throw fail.insufficientFunds(`That costs ${fmtUsd(amount)}; you have ${fmtUsd(bal.availableCents)} of buying power.`)
  }
  await postEntry(tx, {
    kind: 'subscription',
    memo: `Subscribed ${shares} ${off.ticker} @ ${fmtUsd(off.price_cents)}`,
    refType: 'offering',
    refId: off.id,
    simTime: now,
    lines: [
      { accountId: ACCT.cash(userId), amountCents: -amount },
      { accountId: ACCT.escrow(off.id), amountCents: amount },
    ],
  })
  const sub = await one<SubscriptionRow>(
    tx,
    `INSERT INTO subscriptions (id, offering_id, user_id, shares, amount_cents, status, idempotency_key, sim_time)
     VALUES ($1, $2, $3, $4, $5, 'committed', $6, $7) RETURNING *`,
    [newId('sub'), off.id, userId, shares, amount, input.idempotencyKey ?? null, now],
  )
  await tx.query('UPDATE offerings SET shares_subscribed = shares_subscribed + $2 WHERE id = $1', [off.id, shares])
  await notify(tx, fx, {
    userId,
    type: 'subscription',
    title: `Subscribed to ${off.ticker}`,
    body: `${plural(shares, 'share')} at ${fmtUsd(off.price_cents)} · ${fmtUsd(amount)} held in escrow until the offering closes`,
    data: { ticker: off.ticker, offeringId: off.id, shares },
    simTime: now,
  })
  fx.offerings.add(off.id)
  fx.users.add(userId)
  return sub
}

/**
 * Close a live offering. Funded → issue shares, pay the creator, start
 * trading. Under the minimum → refund every subscriber. Safe to call again.
 */
export async function settleOffering(
  tx: Tx,
  ctx: EngineCtx,
  offeringId: string,
  fx: Effects,
): Promise<'funded' | 'failed' | 'noop'> {
  const off = await lockOffering(tx, offeringId)
  if (off.status !== 'live') return 'noop'
  const now = ctx.clock.now()
  const subs = await tx.query<{ user_id: string; shares: number; amount_cents: number }>(
    `SELECT user_id, SUM(shares)::bigint AS shares, SUM(amount_cents)::bigint AS amount_cents
     FROM subscriptions WHERE offering_id = $1 AND status = 'committed' GROUP BY user_id ORDER BY user_id`,
    [off.id],
  )
  const total = subs.reduce((a, s) => a + s.amount_cents, 0)
  const sold = subs.reduce((a, s) => a + s.shares, 0)
  if (sold !== off.shares_subscribed) throw new Error(`offering ${off.id}: subscriptions do not match the running total`)
  const funded = sold > 0 && sold >= off.min_shares

  if (!funded) {
    if (total > 0) {
      await postEntry(tx, {
        kind: 'offering_refund',
        memo: `${off.ticker} offering did not reach its minimum`,
        refType: 'offering',
        refId: off.id,
        simTime: now,
        lines: [
          { accountId: ACCT.escrow(off.id), amountCents: -total },
          ...subs.map((s) => ({ accountId: ACCT.cash(s.user_id), amountCents: s.amount_cents })),
        ],
      })
    }
    await tx.query(`UPDATE subscriptions SET status = 'refunded' WHERE offering_id = $1 AND status = 'committed'`, [off.id])
    await tx.query(`UPDATE offerings SET status = 'failed', settled_at = $2 WHERE id = $1`, [off.id, now])
    await tx.query(`UPDATE securities SET status = 'cancelled' WHERE id = $1`, [off.security_id])
    for (const s of subs) {
      await notify(tx, fx, {
        userId: s.user_id,
        type: 'refund',
        title: `${off.ticker} offering refunded`,
        body: `It closed below its minimum. ${fmtUsd(s.amount_cents)} is back in your cash.`,
        data: { ticker: off.ticker, offeringId: off.id },
        simTime: now,
      })
    }
    await recordEvent(tx, fx, {
      type: 'offering_failed',
      creatorId: off.creator_id,
      securityId: off.security_id,
      ticker: off.ticker,
      title: `${off.creator_name} offering closes unfunded`,
      body: `${off.ticker} reached ${Math.round((sold / off.shares_offered) * 100)}% of its target; subscribers were refunded in full.`,
      simTime: now,
    })
    fx.offerings.add(off.id)
    fx.marketChanged = true
    return 'failed'
  }

  const fee = mulBps(total, off.placement_fee_bps)
  await postEntry(tx, {
    kind: 'offering_settlement',
    memo: `${off.ticker} offering settled: ${sold} shares @ ${fmtUsd(off.price_cents)}`,
    refType: 'offering',
    refId: off.id,
    simTime: now,
    lines: [
      { accountId: ACCT.escrow(off.id), amountCents: -total },
      { accountId: ACCT.proceeds(off.creator_id), amountCents: total - fee },
      { accountId: ACCT.fees, amountCents: fee },
    ],
  })
  for (const s of subs) {
    await tx.query(
      `INSERT INTO positions (user_id, security_id, quantity, cost_basis_cents) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, security_id) DO UPDATE SET
         quantity = positions.quantity + EXCLUDED.quantity,
         cost_basis_cents = positions.cost_basis_cents + EXCLUDED.cost_basis_cents,
         updated_at = now()`,
      [s.user_id, off.security_id, s.shares, s.amount_cents],
    )
  }
  await tx.query(`UPDATE subscriptions SET status = 'allocated' WHERE offering_id = $1 AND status = 'committed'`, [off.id])
  await tx.query(`UPDATE offerings SET status = 'funded', settled_at = $2 WHERE id = $1`, [off.id, now])

  // The contract pays on revenue from the listing month onward.
  const term = (await one<{ term_months: number }>(tx, 'SELECT term_months FROM securities WHERE id = $1', [off.security_id]))
    .term_months
  const startPeriod = periodKey(now)
  await tx.query(
    `UPDATE securities SET status = 'trading', issued_shares = $2, last_price_cents = $3, prev_close_cents = $3,
                           start_period = $4, end_period = $5, listed_at = $6 WHERE id = $1`,
    [off.security_id, sold, off.price_cents, startPeriod, addMonths(startPeriod, term - 1), now],
  )
  await tx.query(
    `INSERT INTO candles (security_id, day, open_cents, high_cents, low_cents, close_cents, volume, fair_value_cents)
     VALUES ($1, $2, $3, $3, $3, $3, 0, (SELECT fair_value_cents FROM securities WHERE id = $1))
     ON CONFLICT (security_id, day) DO NOTHING`,
    [off.security_id, dayKey(now), off.price_cents],
  )

  for (const s of subs) {
    await notify(tx, fx, {
      userId: s.user_id,
      type: 'allocation',
      title: `${off.ticker} is yours`,
      body: `${plural(s.shares, 'share')} issued at ${fmtUsd(off.price_cents)}. ${off.ticker} is now trading.`,
      data: { ticker: off.ticker, offeringId: off.id, shares: s.shares },
      simTime: now,
    })
  }
  await recordEvent(tx, fx, {
    type: 'listing',
    creatorId: off.creator_id,
    securityId: off.security_id,
    ticker: off.ticker,
    title: `${off.creator_name} lists as ${off.ticker}`,
    body: `Raised ${fmtUsd(total, { compact: true })} from ${plural(subs.length, 'investor')} at ${fmtUsd(off.price_cents)} a share. Trading is open.`,
    data: { raisedCents: total, investors: subs.length },
    simTime: now,
  })
  fx.offerings.add(off.id)
  fx.books.add(off.security_id)
  fx.prices.set(off.ticker, off.price_cents)
  fx.marketChanged = true
  return 'funded'
}

/** Move an offering between pre-launch states: review decisions and scheduled openings. */
export async function setOfferingStatus(
  tx: Tx,
  ctx: EngineCtx,
  offeringId: string,
  to: 'upcoming' | 'live' | 'rejected',
  fx: Effects,
  note?: string,
): Promise<void> {
  const off = await lockOffering(tx, offeringId)
  const allowed: Record<string, OfferingStatus[]> = {
    upcoming: ['in_review'],
    live: ['in_review', 'upcoming'],
    rejected: ['in_review'],
  }
  if (!allowed[to].includes(off.status)) {
    throw fail.conflict('BAD_TRANSITION', `An offering that is ${off.status.replace('_', ' ')} cannot become ${to}.`)
  }
  await tx.query('UPDATE offerings SET status = $2, review_note = COALESCE($3, review_note) WHERE id = $1', [
    off.id,
    to,
    note ?? null,
  ])
  if (to === 'rejected') await tx.query(`UPDATE securities SET status = 'cancelled' WHERE id = $1`, [off.security_id])
  if (to === 'live') {
    await recordEvent(tx, fx, {
      type: 'offering_open',
      creatorId: off.creator_id,
      securityId: off.security_id,
      ticker: off.ticker,
      title: `${off.creator_name} opens its offering`,
      body: `${off.ticker}: ${plural(off.shares_offered, 'share')} at ${fmtUsd(off.price_cents)}.`,
      simTime: ctx.clock.now(),
    })
  }
  fx.offerings.add(off.id)
  fx.marketChanged = true
}

/**
 * Approve an application: the offering window starts now and the creator is
 * marked verified. Refused unless every check on the application has passed.
 */
export async function approveOffering(
  tx: Tx,
  ctx: EngineCtx,
  offeringId: string,
  fx: Effects,
  note?: string,
): Promise<void> {
  await assertVerified(tx, offeringId)
  const now = ctx.clock.now()
  await tx.query(`UPDATE offerings SET opens_at = $2, closes_at = $3 WHERE id = $1 AND status = 'in_review'`, [
    offeringId,
    now,
    new Date(now.getTime() + OFFERING_DAYS * DAY_MS),
  ])
  await setOfferingStatus(tx, ctx, offeringId, 'live', fx, note)
  await tx.query(
    `UPDATE creators SET verified = TRUE
     WHERE id = (SELECT s.creator_id FROM offerings o JOIN securities s ON s.id = o.security_id WHERE o.id = $1)`,
    [offeringId],
  )
}
