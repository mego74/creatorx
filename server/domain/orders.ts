/**
 * The matching engine. Orders match by price, then by arrival time. One
 * command (place, cancel, requote) is one database transaction: it either
 * settles completely — cash, shares, fees, order states, the tape — or leaves
 * no trace.
 *
 * Reservations:
 *   buy  → cash is held for the worst case (quantity × limit, plus the fee on it)
 *   sell → the shares are reserved on the position
 * Each fill releases exactly what it spends; whatever is left is released when
 * the order finishes. The database CHECK constraints make an overdraft or an
 * oversold position impossible even if this code were wrong.
 */
import { fmtUsd } from '../../shared/format'
import { mulBps, mulBpsCeil } from '../../shared/money'
import { dayKey } from '../../shared/time'
import { maybeOne, one, type Queryable, type Tx } from '../db'
import { fail } from '../errors'
import { newId } from '../ids'
import { type Effects, type EngineCtx, isBot, notify } from './context'
import { ACCT, getBalance, placeHold, postEntry, releaseHold } from './ledger'

export type Side = 'buy' | 'sell'
export type OrderType = 'limit' | 'market'
export type OrderStatus = 'open' | 'partial' | 'filled' | 'cancelled'

export interface OrderRow {
  seq: number
  id: string
  user_id: string
  security_id: string
  side: Side
  type: OrderType
  limit_price_cents: number
  quantity: number
  filled_quantity: number
  filled_notional_cents: number
  fee_cents: number
  held_cents: number
  status: OrderStatus
  idempotency_key: string | null
  sim_time: Date
  created_at: Date
  updated_at: Date
}

export interface Fill {
  tradeId: string
  priceCents: number
  quantity: number
  feeCents: number
}

export interface PlaceOrderInput {
  userId: string
  securityId: string
  side: Side
  type: OrderType
  quantity: number
  limitPriceCents?: number
  idempotencyKey?: string
}

export interface PlaceOrderResult {
  order: OrderRow
  fills: Fill[]
  replayed: boolean
}

export const ORDER_LIMITS = { maxQuantity: 1_000_000, maxPriceCents: 10_000_000, maxOpenOrders: 100 } as const

const LIVE = `status IN ('open', 'partial')`
const MATCH_BATCH = 20

async function fillsOf(q: Queryable, order: OrderRow): Promise<Fill[]> {
  const col = order.side === 'buy' ? 'buy_order_id' : 'sell_order_id'
  const rows = await q.query(
    `SELECT id, price_cents, quantity, fee_cents, taker_side FROM trades WHERE ${col} = $1 ORDER BY seq`,
    [order.id],
  )
  return rows.map((r) => ({
    tradeId: r.id,
    priceCents: r.price_cents,
    quantity: r.quantity,
    feeCents: r.taker_side === order.side ? r.fee_cents : 0,
  }))
}

/** Fold a set of prints into the security's last price and today's candle. */
export async function recordPrices(
  tx: Tx,
  securityId: string,
  day: string,
  p: { open: number; high: number; low: number; close: number; volume: number },
): Promise<void> {
  await tx.query('UPDATE securities SET last_price_cents = $2 WHERE id = $1', [securityId, p.close])
  await tx.query(
    `INSERT INTO candles (security_id, day, open_cents, high_cents, low_cents, close_cents, volume, fair_value_cents)
     VALUES ($1, $2, $3, $4, $5, $6, $7, (SELECT fair_value_cents FROM securities WHERE id = $1))
     ON CONFLICT (security_id, day) DO UPDATE SET
       high_cents  = GREATEST(candles.high_cents, EXCLUDED.high_cents),
       low_cents   = LEAST(candles.low_cents, EXCLUDED.low_cents),
       close_cents = EXCLUDED.close_cents,
       volume      = candles.volume + EXCLUDED.volume`,
    [securityId, day, p.open, p.high, p.low, p.close, p.volume],
  )
}

export async function placeOrder(
  tx: Tx,
  ctx: EngineCtx,
  input: PlaceOrderInput,
  fx: Effects,
): Promise<PlaceOrderResult> {
  const { userId, side, type } = input
  const qty = input.quantity
  if (side !== 'buy' && side !== 'sell') throw fail.invalid('Side must be buy or sell.')
  if (type !== 'limit' && type !== 'market') throw fail.invalid('Order type must be limit or market.')
  if (!Number.isSafeInteger(qty) || qty < 1 || qty > ORDER_LIMITS.maxQuantity) {
    throw fail.invalid('Quantity must be a whole number of shares between 1 and 1,000,000.')
  }
  if (type === 'limit') {
    const p = input.limitPriceCents
    if (p === undefined || !Number.isSafeInteger(p) || p < 1 || p > ORDER_LIMITS.maxPriceCents) {
      throw fail.invalid('Limit price must be between $0.01 and $100,000.00.')
    }
  }

  if (input.idempotencyKey) {
    const prior = await maybeOne<OrderRow>(
      tx,
      'SELECT * FROM orders WHERE user_id = $1 AND idempotency_key = $2',
      [userId, input.idempotencyKey],
    )
    if (prior) return { order: prior, fills: await fillsOf(tx, prior), replayed: true }
  }

  // Locking the security row serialises every command against this book.
  const sec = await maybeOne<{ id: string; ticker: string; status: string }>(
    tx,
    'SELECT id, ticker, status FROM securities WHERE id = $1 FOR UPDATE',
    [input.securityId],
  )
  if (!sec) throw fail.notFound('That security')
  if (sec.status !== 'trading') throw fail.conflict('NOT_TRADING', `${sec.ticker} is not open for trading.`)

  // A resting order can cost as little as a cent to place, so without a ceiling one account
  // could fill the books with them. Market orders never rest; the bots that make the market are exempt.
  if (type === 'limit' && !(await isBot(tx, userId))) {
    const open = await one<{ n: number }>(tx, `SELECT COUNT(*) AS n FROM orders WHERE user_id = $1 AND ${LIVE}`, [userId])
    if (open.n >= ORDER_LIMITS.maxOpenOrders) {
      throw fail.conflict(
        'TOO_MANY_ORDERS',
        `You have ${ORDER_LIMITS.maxOpenOrders} open orders, the most one account can have. Cancel some first.`,
      )
    }
  }

  const buy = side === 'buy'
  const opposite: Side = buy ? 'sell' : 'buy'
  const bestFirst = buy ? 'ASC' : 'DESC'
  const crosses = buy ? '<=' : '>='

  let limit: number
  if (type === 'limit') {
    limit = input.limitPriceCents!
    const own = await maybeOne(
      tx,
      `SELECT 1 FROM orders WHERE security_id = $1 AND user_id = $2 AND side = $3 AND ${LIVE}
         AND limit_price_cents ${crosses} $4 LIMIT 1`,
      [sec.id, userId, opposite, limit],
    )
    if (own) {
      throw fail.conflict(
        'SELF_CROSS',
        `That price would trade against your own open ${opposite} order. Cancel it first.`,
      )
    }
  } else {
    // A market order is an immediate-or-cancel order with a price collar, so a
    // thin book can never fill it at an absurd price.
    const best = await maybeOne<{ p: number }>(
      tx,
      `SELECT limit_price_cents AS p FROM orders WHERE security_id = $1 AND side = $2 AND ${LIVE}
         AND user_id <> $3 ORDER BY limit_price_cents ${bestFirst}, seq ASC LIMIT 1`,
      [sec.id, opposite, userId],
    )
    if (!best) {
      throw fail.conflict(
        'NO_LIQUIDITY',
        `Nobody is ${buy ? 'selling' : 'buying'} ${sec.ticker} right now. Place a limit order instead.`,
      )
    }
    const collar = ctx.config.marketCollarBps
    limit = buy
      ? Math.ceil((best.p * (10_000 + collar)) / 10_000)
      : Math.max(1, Math.floor((best.p * (10_000 - collar)) / 10_000))
  }

  const feeBps = (await isBot(tx, userId)) ? 0 : ctx.config.takerFeeBps
  const cash = ACCT.cash(userId)
  let held = 0
  if (buy) {
    const worst = qty * limit
    held = worst + mulBpsCeil(worst, feeBps)
    const bal = await getBalance(tx, cash)
    if (bal.availableCents < held) {
      throw fail.insufficientFunds(
        `This order can cost up to ${fmtUsd(held)}; you have ${fmtUsd(bal.availableCents)} of buying power.`,
      )
    }
    await placeHold(tx, cash, held)
  } else {
    const ok = await tx.query(
      `UPDATE positions SET reserved = reserved + $3, updated_at = now()
       WHERE user_id = $1 AND security_id = $2 AND quantity - reserved >= $3 RETURNING quantity`,
      [userId, sec.id, qty],
    )
    if (ok.length === 0) throw fail.insufficientShares()
  }

  const now = ctx.clock.now()
  const order = await one<OrderRow>(
    tx,
    `INSERT INTO orders (id, user_id, security_id, side, type, limit_price_cents, quantity, held_cents,
                         status, idempotency_key, sim_time)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'open', $9, $10) RETURNING *`,
    [newId('ord'), userId, sec.id, side, type, limit, qty, held, input.idempotencyKey ?? null, now],
  )

  // ------------------------------------------------------------- match ----
  let remaining = qty
  let notionalSum = 0
  let feeSum = 0
  let heldLeft = held
  const fills: Fill[] = []
  const makerFills = new Map<string, { order: OrderRow; quantity: number; notional: number; done: boolean }>()

  while (remaining > 0) {
    const makers = await tx.query<OrderRow>(
      `SELECT * FROM orders WHERE security_id = $1 AND side = $2 AND ${LIVE}
         AND limit_price_cents ${crosses} $3 AND user_id <> $4
       ORDER BY limit_price_cents ${bestFirst}, seq ASC LIMIT ${MATCH_BATCH} FOR UPDATE`,
      [sec.id, opposite, limit, userId],
    )
    for (const m of makers) {
      if (remaining === 0) break
      const q = Math.min(remaining, m.quantity - m.filled_quantity)
      const price = m.limit_price_cents // the resting order sets the price
      const notional = q * price
      // The taker's fee is charged on the running total, so per-fill rounding
      // can never add up to more than the fee on the whole order.
      const fee = mulBps(notionalSum + notional, feeBps) - feeSum
      const buyerId = buy ? userId : m.user_id
      const sellerId = buy ? m.user_id : userId
      const buyerCost = notional + (buy ? fee : 0)
      const sellerProceeds = notional - (buy ? 0 : fee)

      const buyHold = buy ? heldLeft : m.held_cents
      if (buyHold < buyerCost) throw new Error(`hold underflow on order ${buy ? order.id : m.id}`)
      await releaseHold(tx, ACCT.cash(buyerId), buyerCost)

      const entry = await postEntry(tx, {
        kind: 'trade',
        memo: `${q} ${sec.ticker} @ ${fmtUsd(price)}`,
        refType: 'security',
        refId: sec.id,
        simTime: now,
        lines: [
          { accountId: ACCT.cash(buyerId), amountCents: -buyerCost },
          { accountId: ACCT.cash(sellerId), amountCents: sellerProceeds },
          { accountId: ACCT.fees, amountCents: fee },
        ],
      })

      // Seller: shares leave, cost basis leaves pro rata (average cost), gain is realised.
      await tx.query(
        `UPDATE positions SET
           realized_pnl_cents = realized_pnl_cents + $4
             - (CASE WHEN quantity = $3 THEN cost_basis_cents ELSE cost_basis_cents * $3 / quantity END),
           cost_basis_cents = cost_basis_cents
             - (CASE WHEN quantity = $3 THEN cost_basis_cents ELSE cost_basis_cents * $3 / quantity END),
           quantity = quantity - $3,
           reserved = reserved - $3,
           updated_at = now()
         WHERE user_id = $1 AND security_id = $2`,
        [sellerId, sec.id, q, sellerProceeds],
      )
      await tx.query(
        `INSERT INTO positions (user_id, security_id, quantity, cost_basis_cents) VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, security_id) DO UPDATE SET
           quantity = positions.quantity + EXCLUDED.quantity,
           cost_basis_cents = positions.cost_basis_cents + EXCLUDED.cost_basis_cents,
           updated_at = now()`,
        [buyerId, sec.id, q, buyerCost],
      )

      const tradeId = newId('trd')
      await tx.query(
        `INSERT INTO trades (id, security_id, price_cents, quantity, buy_order_id, sell_order_id,
                             buyer_id, seller_id, taker_side, fee_cents, entry_seq, sim_time)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          tradeId,
          sec.id,
          price,
          q,
          buy ? order.id : m.id,
          buy ? m.id : order.id,
          buyerId,
          sellerId,
          side,
          fee,
          entry.seq,
          now,
        ],
      )

      const mFilled = m.filled_quantity + q
      const mDone = mFilled === m.quantity
      let mHeld = m.held_cents
      if (m.side === 'buy') {
        mHeld -= buyerCost
        if (mDone && mHeld > 0) {
          await releaseHold(tx, ACCT.cash(m.user_id), mHeld)
          mHeld = 0
        }
      }
      await tx.query(
        `UPDATE orders SET filled_quantity = $2, filled_notional_cents = filled_notional_cents + $3,
                           held_cents = $4, status = $5, updated_at = now() WHERE id = $1`,
        [m.id, mFilled, notional, mHeld, mDone ? 'filled' : 'partial'],
      )

      remaining -= q
      notionalSum += notional
      feeSum += fee
      if (buy) heldLeft -= buyerCost
      fills.push({ tradeId, priceCents: price, quantity: q, feeCents: fee })
      fx.trades.push({ securityId: sec.id, ticker: sec.ticker, priceCents: price, quantity: q, takerSide: side, simTime: now })
      fx.users.add(m.user_id)
      const agg = makerFills.get(m.id) ?? { order: m, quantity: 0, notional: 0, done: false }
      agg.quantity += q
      agg.notional += notional
      agg.done = mDone
      makerFills.set(m.id, agg)
    }
    if (makers.length < MATCH_BATCH) break
  }

  // ---------------------------------------------------------- finalise ----
  const filled = qty - remaining
  let status: OrderStatus
  if (remaining === 0) status = 'filled'
  else if (type === 'market') status = 'cancelled' // the unfilled part of a market order never rests
  else status = filled > 0 ? 'partial' : 'open'

  if (status === 'filled' || status === 'cancelled') {
    if (buy) {
      await releaseHold(tx, cash, heldLeft)
      heldLeft = 0
    } else if (remaining > 0) {
      await tx.query(
        'UPDATE positions SET reserved = reserved - $3, updated_at = now() WHERE user_id = $1 AND security_id = $2',
        [userId, sec.id, remaining],
      )
    }
  }

  const final = await one<OrderRow>(
    tx,
    `UPDATE orders SET filled_quantity = $2, filled_notional_cents = $3, fee_cents = $4, held_cents = $5,
                       status = $6, updated_at = now() WHERE id = $1 RETURNING *`,
    [order.id, filled, notionalSum, feeSum, heldLeft, status],
  )

  if (fills.length > 0) {
    const prices = fills.map((f) => f.priceCents)
    const close = prices[prices.length - 1]
    await recordPrices(tx, sec.id, dayKey(now), {
      open: prices[0],
      high: Math.max(...prices),
      low: Math.min(...prices),
      close,
      volume: filled,
    })
    fx.prices.set(sec.ticker, close)

    const avg = Math.round(notionalSum / filled)
    await notify(tx, fx, {
      userId,
      type: 'fill',
      title: `${buy ? 'Bought' : 'Sold'} ${filled} ${sec.ticker}`,
      body:
        `Average ${fmtUsd(avg)} per share` +
        (feeSum > 0 ? ` · fee ${fmtUsd(feeSum)}` : '') +
        (remaining > 0 ? ` · ${remaining} not filled` : ''),
      data: { ticker: sec.ticker, orderId: final.id, side, quantity: filled, avgPriceCents: avg },
      simTime: now,
    })
    for (const { order: m, quantity, notional, done } of makerFills.values()) {
      await notify(tx, fx, {
        userId: m.user_id,
        type: 'fill',
        title: `${m.side === 'buy' ? 'Bought' : 'Sold'} ${quantity} ${sec.ticker}`,
        body: `Your limit order ${done ? 'filled' : 'partly filled'} at ${fmtUsd(Math.round(notional / quantity))}`,
        data: { ticker: sec.ticker, orderId: m.id, side: m.side, quantity },
        simTime: now,
      })
    }
  }

  fx.books.add(sec.id)
  fx.users.add(userId)
  return { order: final, fills, replayed: false }
}

/** Cancel live orders and give back what they reserved. Returns the cancelled rows. */
async function cancelRows(tx: Tx, rows: OrderRow[], fx: Effects): Promise<void> {
  if (rows.length === 0) return
  const cashByUser = new Map<string, number>()
  const sharesByPosition = new Map<string, { userId: string; securityId: string; shares: number }>()
  for (const o of rows) {
    if (o.side === 'buy') {
      cashByUser.set(o.user_id, (cashByUser.get(o.user_id) ?? 0) + o.held_cents)
    } else {
      const key = `${o.user_id}|${o.security_id}`
      const cur = sharesByPosition.get(key) ?? { userId: o.user_id, securityId: o.security_id, shares: 0 }
      cur.shares += o.quantity - o.filled_quantity
      sharesByPosition.set(key, cur)
    }
    fx.books.add(o.security_id)
    fx.users.add(o.user_id)
  }
  await tx.query(
    `UPDATE orders SET status = 'cancelled', held_cents = 0, updated_at = now() WHERE id = ANY($1::text[])`,
    [rows.map((o) => o.id)],
  )
  for (const [userId, cents] of cashByUser) await releaseHold(tx, ACCT.cash(userId), cents)
  for (const p of sharesByPosition.values()) {
    await tx.query(
      'UPDATE positions SET reserved = reserved - $3, updated_at = now() WHERE user_id = $1 AND security_id = $2',
      [p.userId, p.securityId, p.shares],
    )
  }
}

export async function cancelOrder(
  tx: Tx,
  input: { orderId: string; userId: string },
  fx: Effects,
): Promise<OrderRow> {
  const order = await maybeOne<OrderRow>(tx, 'SELECT * FROM orders WHERE id = $1 FOR UPDATE', [input.orderId])
  if (!order || order.user_id !== input.userId) throw fail.notFound('That order')
  if (order.status === 'cancelled') return order
  if (order.status === 'filled') throw fail.conflict('ALREADY_FILLED', 'That order has already filled.')
  await cancelRows(tx, [order], fx)
  return one<OrderRow>(tx, 'SELECT * FROM orders WHERE id = $1', [order.id])
}

/** Cancel every live order matching the filter (a market maker's quotes, a matured security's book). */
export async function cancelLiveOrders(
  tx: Tx,
  filter: { userId?: string; securityId?: string },
  fx: Effects,
): Promise<number> {
  if (!filter.userId && !filter.securityId) throw new Error('cancelLiveOrders needs a filter')
  const where: string[] = [LIVE]
  const params: unknown[] = []
  if (filter.userId) where.push(`user_id = $${params.push(filter.userId)}`)
  if (filter.securityId) where.push(`security_id = $${params.push(filter.securityId)}`)
  const rows = await tx.query<OrderRow>(
    `SELECT * FROM orders WHERE ${where.join(' AND ')} ORDER BY seq FOR UPDATE`,
    params,
  )
  await cancelRows(tx, rows, fx)
  return rows.length
}

export interface Quote {
  side: Side
  priceCents: number
  quantity: number
}

/** Replace one participant's quotes in one security, atomically. */
export async function replaceQuotes(
  tx: Tx,
  ctx: EngineCtx,
  userId: string,
  securityId: string,
  quotes: Quote[],
  fx: Effects,
): Promise<void> {
  await cancelLiveOrders(tx, { userId, securityId }, fx)
  // Bids first, best price first, then asks: the order they would be worked by hand.
  const ordered = [...quotes].sort((a, b) =>
    a.side !== b.side ? (a.side === 'buy' ? -1 : 1) : a.side === 'buy' ? b.priceCents - a.priceCents : a.priceCents - b.priceCents,
  )
  for (const q of ordered) {
    if (q.quantity < 1 || q.priceCents < 1) continue
    await placeOrder(
      tx,
      ctx,
      { userId, securityId, side: q.side, type: 'limit', quantity: q.quantity, limitPriceCents: q.priceCents },
      fx,
    )
  }
}

// ------------------------------------------------------------ read side ----

export interface BookLevel {
  priceCents: number
  shares: number
  orders: number
}

export interface Book {
  bids: BookLevel[]
  asks: BookLevel[]
}

export async function getBook(q: Queryable, securityId: string, depth = 10, excludeUserId?: string): Promise<Book> {
  const side = async (s: Side): Promise<BookLevel[]> => {
    const rows = await q.query(
      `SELECT limit_price_cents AS price, SUM(quantity - filled_quantity)::bigint AS shares, COUNT(*) AS orders
       FROM orders WHERE security_id = $1 AND side = $2 AND ${LIVE} AND ($4::text IS NULL OR user_id <> $4)
       GROUP BY limit_price_cents ORDER BY limit_price_cents ${s === 'buy' ? 'DESC' : 'ASC'} LIMIT $3`,
      [securityId, s, depth, excludeUserId ?? null],
    )
    return rows.map((r) => ({ priceCents: r.price, shares: r.shares, orders: r.orders }))
  }
  return { bids: await side('buy'), asks: await side('sell') }
}

export interface OrderPreview {
  /** Shares that would fill right now. */
  fillable: number
  /** Shares that would rest on the book (limit) or be cancelled (market). */
  unfilled: number
  avgPriceCents: number | null
  notionalCents: number
  feeCents: number
  /** What the order can cost at most (buy) or will bring in at least (sell), fees included. */
  totalCents: number
  bestPriceCents: number | null
  worstPriceCents: number | null
  /** Cash a buy reserves while it works: quantity × its limit (the collar price for a market order), plus the fee on that. */
  holdCents: number
}

/** Walk the book to estimate what an order would do. Read-only. */
export async function previewOrder(
  q: Queryable,
  ctx: EngineCtx,
  input: Omit<PlaceOrderInput, 'idempotencyKey'>,
): Promise<OrderPreview> {
  const buy = input.side === 'buy'
  const book = await getBook(q, input.securityId, 50, input.userId)
  const levels = buy ? book.asks : book.bids
  const feeBps = (await isBot(q, input.userId)) ? 0 : ctx.config.takerFeeBps
  let limit: number | null = input.type === 'limit' ? (input.limitPriceCents ?? null) : null
  if (input.type === 'market' && levels.length > 0) {
    const collar = ctx.config.marketCollarBps
    limit = buy
      ? Math.ceil((levels[0].priceCents * (10_000 + collar)) / 10_000)
      : Math.max(1, Math.floor((levels[0].priceCents * (10_000 - collar)) / 10_000))
  }
  let remaining = input.quantity
  let notional = 0
  let worst: number | null = null
  for (const level of levels) {
    if (remaining === 0 || limit === null) break
    if (buy ? level.priceCents > limit : level.priceCents < limit) break
    const take = Math.min(remaining, level.shares)
    notional += take * level.priceCents
    remaining -= take
    worst = level.priceCents
  }
  const fillable = input.quantity - remaining
  const feeCents = mulBps(notional, feeBps)
  const resting = input.type === 'limit' && limit !== null ? remaining * limit : 0
  const worstCase = buy && limit !== null ? input.quantity * limit : 0
  return {
    fillable,
    unfilled: remaining,
    avgPriceCents: fillable > 0 ? Math.round(notional / fillable) : null,
    notionalCents: notional,
    feeCents,
    totalCents: buy ? notional + feeCents + resting + mulBpsCeil(resting, feeBps) : notional - feeCents,
    bestPriceCents: levels[0]?.priceCents ?? null,
    worstPriceCents: worst,
    holdCents: worstCase + mulBpsCeil(worstCase, feeBps),
  }
}
