/** Read models for one person's account: portfolio, history, orders, wallet, notifications. */
import { addDays, addMonths, dayKey, periodKey, periodStart } from '../../shared/time'
import type {
  ActivityItem,
  EquityPoint,
  IncomePoint,
  NotificationView,
  OrderView,
  Portfolio,
  WalletView,
} from '../../shared/types'
import { one, type Queryable, type Row } from '../db'
import { ACCT, getBalance, statement } from '../domain/ledger'
import { loadPositions, rangeDays } from './market'

/** Paper money a single account may add in total. */
export const DEPOSIT_LIMIT_CENTS = 25_000_000
export const MAX_DEPOSIT_CENTS = 2_500_000

async function depositsOf(q: Queryable, userId: string): Promise<number> {
  const row = await one<{ total: number }>(
    q,
    `SELECT COALESCE(SUM(l.amount_cents), 0)::bigint AS total
     FROM journal_lines l JOIN journal_entries e ON e.seq = l.entry_seq
     WHERE l.account_id = $1 AND e.kind = 'deposit'`,
    [ACCT.cash(userId)],
  )
  return row.total
}

async function pendingOf(q: Queryable, userId: string) {
  const rows = await q.query(
    `SELECT o.id AS offering_id, s.ticker, c.name AS creator_name, o.closes_at,
            SUM(x.shares)::bigint AS shares, SUM(x.amount_cents)::bigint AS amount
     FROM subscriptions x
     JOIN offerings o ON o.id = x.offering_id
     JOIN securities s ON s.id = o.security_id
     JOIN creators c ON c.id = s.creator_id
     WHERE x.user_id = $1 AND x.status = 'committed'
     GROUP BY o.id, s.ticker, c.name, o.closes_at ORDER BY o.closes_at`,
    [userId],
  )
  return rows.map((r) => ({
    offeringId: r.offering_id as string,
    ticker: r.ticker as string,
    creatorName: r.creator_name as string,
    shares: r.shares as number,
    amountCents: r.amount as number,
    closesAt: r.closes_at ? (r.closes_at as Date).toISOString() : null,
  }))
}

export async function loadPortfolio(q: Queryable, now: Date, userId: string): Promise<Portfolio> {
  const all = await loadPositions(q, userId)
  const positions = all.filter((p) => p.status === 'trading' && p.quantity > 0)
  const matured = all.filter((p) => !(p.status === 'trading' && p.quantity > 0))
  const bal = await getBalance(q, ACCT.cash(userId))
  const pending = await pendingOf(q, userId)
  const deposits = await depositsOf(q, userId)

  const invested = positions.reduce((a, p) => a + p.valueCents, 0)
  const escrow = pending.reduce((a, p) => a + p.amountCents, 0)
  const equity = bal.balanceCents + invested + escrow
  const est = positions.reduce((a, p) => a + (p.estNextPayoutCents ?? 0), 0)
  const totalReturn = equity - deposits
  return {
    cashCents: bal.balanceCents,
    heldCents: bal.heldCents,
    buyingPowerCents: bal.availableCents,
    escrowCents: escrow,
    investedCents: invested,
    equityCents: equity,
    dayChangeCents: positions.reduce((a, p) => a + p.quantity * (p.priceCents - p.prevCloseCents), 0),
    costBasisCents: positions.reduce((a, p) => a + p.costBasisCents, 0),
    unrealizedCents: positions.reduce((a, p) => a + p.unrealizedCents, 0),
    realizedCents: all.reduce((a, p) => a + p.realizedCents, 0),
    incomeCents: all.reduce((a, p) => a + p.incomeCents, 0),
    depositsCents: deposits,
    totalReturnCents: totalReturn,
    totalReturnBps: deposits > 0 ? Math.round((totalReturn / deposits) * 10_000) : null,
    positions,
    matured,
    pending,
    nextPayout:
      est > 0 ? { payDay: dayKey(periodStart(addMonths(periodKey(now), 1))), estCents: est } : null,
  }
}

/**
 * End-of-day account value, one point per market day.
 *
 * Snapshots are only stored on days the value changed, so the gaps are filled
 * here by carrying the last known value forward, up to the last day the
 * market calendar has closed.
 */
export async function loadEquityHistory(q: Queryable, now: Date, userId: string, range: string): Promise<EquityPoint[]> {
  const start = addDays(dayKey(now), -rangeDays(range))
  const rows = await q.query<{ day: string; equity_cents: number }>(
    `SELECT day, equity_cents FROM portfolio_snapshots WHERE user_id = $1 AND day >= $2 ORDER BY day`,
    [userId, start],
  )
  const before = (
    await q.query<{ equity_cents: number }>(
      `SELECT equity_cents FROM portfolio_snapshots WHERE user_id = $1 AND day < $2 ORDER BY day DESC LIMIT 1`,
      [userId, start],
    )
  )[0]
  if (rows.length === 0 && !before) return []

  const calendar = (await q.query<{ last: string | null }>(`SELECT value->>'lastDay' AS last FROM platform_state WHERE key = 'calendar'`))[0]
  const lastStored = rows.at(-1)?.day ?? start
  const lastClosed = calendar?.last ? addDays(calendar.last, -1) : lastStored
  const through = lastClosed > lastStored ? lastClosed : lastStored

  const stored = new Map(rows.map((r) => [r.day, r.equity_cents]))
  const out: EquityPoint[] = []
  let value: number | undefined = before?.equity_cents
  for (let day = before ? start : rows[0].day; day <= through; day = addDays(day, 1)) {
    value = stored.get(day) ?? value
    if (value !== undefined) out.push({ day, equityCents: value })
  }
  return out
}

export async function loadIncome(q: Queryable, userId: string): Promise<IncomePoint[]> {
  const rows = await q.query(
    `SELECT d.period, SUM(p.amount_cents)::bigint AS amount
     FROM distribution_payouts p JOIN distributions d ON d.id = p.distribution_id
     WHERE p.user_id = $1 GROUP BY d.period ORDER BY d.period`,
    [userId],
  )
  return rows.map((r) => ({ period: r.period, amountCents: r.amount }))
}

const ACTIVITY_TITLE: Record<string, (amount: number, memo: string) => string> = {
  trade: (amount, memo) => `${amount < 0 ? 'Bought' : 'Sold'} ${memo}`,
  distribution: () => 'Revenue share payout',
  deposit: () => 'Paper money added',
  subscription: () => 'Offering subscription',
  offering_refund: () => 'Offering refunded',
}

export async function loadActivity(q: Queryable, userId: string, limit = 60): Promise<ActivityItem[]> {
  const rows = await q.query(
    `SELECT l.id, e.kind, e.memo, l.amount_cents, e.sim_time, COALESCE(s1.ticker, s2.ticker) AS ticker
     FROM journal_lines l
     JOIN journal_entries e ON e.seq = l.entry_seq
     LEFT JOIN securities s1 ON e.ref_type = 'security' AND s1.id = e.ref_id
     LEFT JOIN offerings o ON e.ref_type = 'offering' AND o.id = e.ref_id
     LEFT JOIN securities s2 ON s2.id = o.security_id
     WHERE l.account_id = $1 ORDER BY l.id DESC LIMIT $2`,
    [ACCT.cash(userId), limit],
  )
  return rows.map((r) => ({
    id: String(r.id),
    kind: r.kind,
    title: (ACTIVITY_TITLE[r.kind] ?? (() => r.kind as string))(r.amount_cents, r.memo),
    detail: r.kind === 'trade' ? '' : r.memo,
    amountCents: r.amount_cents,
    ticker: r.ticker,
    simTime: (r.sim_time as Date).toISOString(),
  }))
}

export const toOrderView = (r: Row): OrderView => ({
  id: r.id,
  ticker: r.ticker,
  creatorName: r.creator_name,
  side: r.side,
  type: r.type,
  status: r.status,
  quantity: r.quantity,
  filledQuantity: r.filled_quantity,
  limitPriceCents: r.limit_price_cents,
  avgPriceCents: r.filled_quantity > 0 ? Math.round(r.filled_notional_cents / r.filled_quantity) : null,
  feeCents: r.fee_cents,
  simTime: (r.sim_time as Date).toISOString(),
})

export async function loadOrders(q: Queryable, userId: string, scope: 'open' | 'all', limit = 50): Promise<OrderView[]> {
  const rows = await q.query(
    `SELECT o.*, s.ticker, c.name AS creator_name
     FROM orders o JOIN securities s ON s.id = o.security_id JOIN creators c ON c.id = s.creator_id
     WHERE o.user_id = $1 AND ($2::text = 'all' OR o.status IN ('open', 'partial'))
     ORDER BY o.seq DESC LIMIT $3`,
    [userId, scope, limit],
  )
  return rows.map(toOrderView)
}

export async function loadOrder(q: Queryable, orderId: string): Promise<OrderView> {
  const row = await one(
    q,
    `SELECT o.*, s.ticker, c.name AS creator_name
     FROM orders o JOIN securities s ON s.id = o.security_id JOIN creators c ON c.id = s.creator_id
     WHERE o.id = $1`,
    [orderId],
  )
  return toOrderView(row)
}

export async function loadWallet(q: Queryable, userId: string): Promise<WalletView> {
  const bal = await getBalance(q, ACCT.cash(userId))
  const pending = await pendingOf(q, userId)
  const lines = await statement(q, ACCT.cash(userId), 80)
  return {
    cashCents: bal.balanceCents,
    heldCents: bal.heldCents,
    buyingPowerCents: bal.availableCents,
    escrowCents: pending.reduce((a, p) => a + p.amountCents, 0),
    depositedCents: await depositsOf(q, userId),
    depositLimitCents: DEPOSIT_LIMIT_CENTS,
    statement: lines.map((l) => ({
      id: l.lineId,
      kind: l.kind,
      memo: l.memo,
      amountCents: l.amountCents,
      balanceAfterCents: l.balanceAfterCents,
      simTime: l.simTime.toISOString(),
    })),
  }
}

export async function totalDeposits(q: Queryable, userId: string): Promise<number> {
  return depositsOf(q, userId)
}

export async function loadNotifications(q: Queryable, userId: string, limit = 40): Promise<NotificationView[]> {
  const rows = await q.query(
    `SELECT seq, type, title, body, data->>'ticker' AS ticker, sim_time, read_at
     FROM notifications WHERE user_id = $1 ORDER BY seq DESC LIMIT $2`,
    [userId, limit],
  )
  return rows.map((r) => ({
    seq: r.seq,
    type: r.type,
    title: r.title,
    body: r.body,
    ticker: r.ticker,
    simTime: (r.sim_time as Date).toISOString(),
    read: r.read_at !== null,
  }))
}

export async function unreadCount(q: Queryable, userId: string): Promise<number> {
  return (await one<{ n: number }>(q, 'SELECT COUNT(*) AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL', [userId])).n
}
