import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../server/db'
import {
  cancelLiveOrders,
  cancelOrder,
  getBook,
  ORDER_LIMITS,
  placeOrder,
  previewOrder,
  replaceQuotes,
  type PlaceOrderInput,
} from '../server/domain/orders'
import { bookViolations, cashOf, freshDb, fx, makeSecurity, makeUser, positionOf, testCtx } from './helpers'

let db: Db
const ctx = testCtx()

beforeAll(async () => {
  db = await freshDb()
})
afterAll(async () => {
  expect(await bookViolations(db)).toEqual([])
  await db.close()
})

const place = (input: PlaceOrderInput) => db.tx((tx) => placeOrder(tx, ctx, input, fx()))
const cancel = (orderId: string, userId: string) => db.tx((tx) => cancelOrder(tx, { orderId, userId }, fx()))
const feesCollected = async () =>
  (await db.query(`SELECT balance_cents FROM accounts WHERE id = 'platform:fees'`))[0].balance_cents as number

/** A seller holding 1,000 shares and a buyer holding $10,000. */
async function market() {
  const seller = await makeUser(db, 'Seller', 0)
  const buyer = await makeUser(db, 'Buyer', 1_000_000)
  const sec = await makeSecurity(db, { holders: { [seller]: 1000 } })
  return { seller, buyer, sec }
}

describe('matching', () => {
  it('trades at the resting price and charges the taker the fee', async () => {
    const { seller, buyer, sec } = await market()
    const feesBefore = await feesCollected()
    const ask = await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 100, limitPriceCents: 1000 })
    expect(ask.order.status).toBe('open')
    expect((await positionOf(db, seller, sec.id)).reserved).toBe(100)

    // The buyer is willing to pay $10.50 but gets the resting $10.00.
    const bid = await place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'limit', quantity: 100, limitPriceCents: 1050 })
    expect(bid.order.status).toBe('filled')
    expect(bid.fills).toHaveLength(1)
    expect(bid.fills[0]).toMatchObject({ priceCents: 1000, quantity: 100, feeCents: 500 })

    expect(await cashOf(db, buyer)).toEqual({ balance: 1_000_000 - 100_000 - 500, held: 0 })
    expect(await cashOf(db, seller)).toEqual({ balance: 100_000, held: 0 })
    expect((await feesCollected()) - feesBefore).toBe(500)
    expect(await positionOf(db, buyer, sec.id)).toMatchObject({ quantity: 100, cost: 100_500 })
    expect(await positionOf(db, seller, sec.id)).toMatchObject({ quantity: 900, reserved: 0 })
    const s = (await db.query('SELECT last_price_cents FROM securities WHERE id = $1', [sec.id]))[0]
    expect(s.last_price_cents).toBe(1000)
  })

  it('fills the best price first, then the earliest order at that price', async () => {
    const { seller, buyer, sec } = await market()
    const other = await makeUser(db, 'Other seller')
    await db.query(
      `INSERT INTO positions (user_id, security_id, quantity, cost_basis_cents) VALUES ($1, $2, 500, 500000)`,
      [other, sec.id],
    )
    await db.query('UPDATE securities SET issued_shares = issued_shares + 500, total_shares = total_shares + 500 WHERE id = $1', [sec.id])

    const worse = await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 10, limitPriceCents: 1010 })
    const first = await place({ userId: other, securityId: sec.id, side: 'sell', type: 'limit', quantity: 10, limitPriceCents: 1000 })
    const second = await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 10, limitPriceCents: 1000 })

    const bid = await place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'limit', quantity: 25, limitPriceCents: 1010 })
    expect(bid.fills.map((f) => [f.priceCents, f.quantity])).toEqual([
      [1000, 10],
      [1000, 10],
      [1010, 5],
    ])
    const status = async (id: string) => (await db.query('SELECT status, filled_quantity FROM orders WHERE id = $1', [id]))[0]
    expect(await status(first.order.id)).toEqual({ status: 'filled', filled_quantity: 10 })
    expect(await status(second.order.id)).toEqual({ status: 'filled', filled_quantity: 10 })
    expect(await status(worse.order.id)).toEqual({ status: 'partial', filled_quantity: 5 })
  })

  it('rests the unfilled part of a limit order and cancels the unfilled part of a market order', async () => {
    const { seller, buyer, sec } = await market()
    await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 30, limitPriceCents: 1000 })

    const limit = await place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'limit', quantity: 50, limitPriceCents: 1000 })
    expect(limit.order).toMatchObject({ status: 'partial', filled_quantity: 30 })
    // 20 shares still wanted at $10.00, plus the fee reserve on them.
    expect((await cashOf(db, buyer)).held).toBe(20 * 1000 + 100)
    expect((await getBook(db, sec.id)).bids).toEqual([{ priceCents: 1000, shares: 20, orders: 1 }])

    await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 5, limitPriceCents: 1100 })
    await cancel(limit.order.id, buyer)
    const mkt = await place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'market', quantity: 40 })
    expect(mkt.order).toMatchObject({ status: 'cancelled', filled_quantity: 5 })
    expect((await cashOf(db, buyer)).held).toBe(0)
  })

  it('collars market orders so a thin book cannot fill them at a silly price', async () => {
    const { seller, buyer, sec } = await market()
    await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 10, limitPriceCents: 1000 })
    await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 10, limitPriceCents: 1050 })
    await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 10, limitPriceCents: 2500 })
    const mkt = await place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'market', quantity: 30 })
    // 5% collar above the best ask: the $25.00 offer is out of reach.
    expect(mkt.fills.map((f) => f.priceCents)).toEqual([1000, 1050])
    expect(mkt.order).toMatchObject({ status: 'cancelled', filled_quantity: 20 })
  })

  it('refuses a market order when nobody is on the other side', async () => {
    const { buyer, sec } = await market()
    await expect(place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'market', quantity: 1 })).rejects.toMatchObject({
      code: 'NO_LIQUIDITY',
    })
  })

  it('gives back the price improvement on a buy', async () => {
    const { seller, buyer, sec } = await market()
    await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 10, limitPriceCents: 900 })
    await place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'limit', quantity: 10, limitPriceCents: 2000 })
    // Paid 10 × $9.00 + 0.5% fee, not the $20.00 it was prepared to pay; nothing left on hold.
    expect(await cashOf(db, buyer)).toEqual({ balance: 1_000_000 - 9_000 - 45, held: 0 })
  })
})

describe('guards', () => {
  it('rejects orders the account cannot cover, with no side effects', async () => {
    const { seller, buyer, sec } = await market()
    await expect(
      place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'limit', quantity: 1001, limitPriceCents: 1000 }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
    await expect(
      place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 1001, limitPriceCents: 1000 }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_SHARES' })
    await expect(
      place({ userId: buyer, securityId: sec.id, side: 'sell', type: 'limit', quantity: 1, limitPriceCents: 1000 }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_SHARES' })
    expect(await cashOf(db, buyer)).toEqual({ balance: 1_000_000, held: 0 })
    expect((await positionOf(db, seller, sec.id)).reserved).toBe(0)
    expect((await db.query('SELECT COUNT(*) AS n FROM orders WHERE security_id = $1', [sec.id]))[0].n).toBe(0)
  })

  it('cannot sell the same shares twice or spend the same cash twice', async () => {
    const { seller, buyer, sec } = await market()
    await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 700, limitPriceCents: 2000 })
    await expect(
      place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 301, limitPriceCents: 2000 }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_SHARES' })
    await place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'limit', quantity: 900, limitPriceCents: 1000 })
    await expect(
      place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'limit', quantity: 100, limitPriceCents: 1000 }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
  })

  it('validates quantity and price', async () => {
    const { buyer, sec } = await market()
    const base = { userId: buyer, securityId: sec.id, side: 'buy', type: 'limit' } as const
    await expect(place({ ...base, quantity: 0, limitPriceCents: 1000 })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(place({ ...base, quantity: 1.5, limitPriceCents: 1000 })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(place({ ...base, quantity: 1, limitPriceCents: 0 })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(place({ ...base, quantity: 1 })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  })

  it('will not let someone trade with themselves', async () => {
    const { seller, sec } = await market()
    await db.tx(async (tx) => (await import('../server/domain/users')).depositPaper(tx, seller, 100_000, new Date()))
    await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 10, limitPriceCents: 1000 })
    await expect(
      place({ userId: seller, securityId: sec.id, side: 'buy', type: 'limit', quantity: 10, limitPriceCents: 1000 }),
    ).rejects.toMatchObject({ code: 'SELF_CROSS' })
    // A bid below their own offer is fine and simply rests.
    const bid = await place({ userId: seller, securityId: sec.id, side: 'buy', type: 'limit', quantity: 10, limitPriceCents: 990 })
    expect(bid.order.status).toBe('open')
  })

  it('only trades securities that are open for trading', async () => {
    const { buyer, sec } = await market()
    await db.query(`UPDATE securities SET status = 'matured' WHERE id = $1`, [sec.id])
    await expect(
      place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'limit', quantity: 1, limitPriceCents: 1000 }),
    ).rejects.toMatchObject({ code: 'NOT_TRADING' })
  })

  it('places a retried request only once', async () => {
    const { seller, buyer, sec } = await market()
    await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 100, limitPriceCents: 1000 })
    const req = { userId: buyer, securityId: sec.id, side: 'buy', type: 'market', quantity: 10, idempotencyKey: 'retry-1' } as const
    const first = await place(req)
    const again = await place(req)
    expect(again.replayed).toBe(true)
    expect(again.order.id).toBe(first.order.id)
    expect(again.fills).toEqual(first.fills)
    expect((await positionOf(db, buyer, sec.id)).quantity).toBe(10)
  })
})

describe('cancelling', () => {
  it('releases reserved cash and shares', async () => {
    const { seller, buyer, sec } = await market()
    const ask = await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 100, limitPriceCents: 1200 })
    const bid = await place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'limit', quantity: 100, limitPriceCents: 800 })
    expect((await cashOf(db, buyer)).held).toBe(80_000 + 400)
    await cancel(ask.order.id, seller)
    await cancel(bid.order.id, buyer)
    expect((await cashOf(db, buyer)).held).toBe(0)
    expect((await positionOf(db, seller, sec.id)).reserved).toBe(0)
    // Cancelling twice is harmless; cancelling someone else's order is not possible.
    expect((await cancel(bid.order.id, buyer)).status).toBe('cancelled')
    const other = await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 1, limitPriceCents: 1200 })
    await expect(cancel(other.order.id, buyer)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('cannot cancel an order that already filled', async () => {
    const { seller, buyer, sec } = await market()
    await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 5, limitPriceCents: 1000 })
    const bid = await place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'market', quantity: 5 })
    await expect(cancel(bid.order.id, buyer)).rejects.toMatchObject({ code: 'ALREADY_FILLED' })
  })

  it('replaces a participant’s quotes atomically and clears a book', async () => {
    const { seller, buyer, sec } = await market()
    await db.tx((tx) => (async () => (await import('../server/domain/users')).depositPaper(tx, seller, 500_000, new Date()))())
    const quotes = (mid: number) => [
      { side: 'buy' as const, priceCents: mid - 10, quantity: 50 },
      { side: 'buy' as const, priceCents: mid - 20, quantity: 80 },
      { side: 'sell' as const, priceCents: mid + 10, quantity: 50 },
      { side: 'sell' as const, priceCents: mid + 20, quantity: 80 },
    ]
    await db.tx((tx) => replaceQuotes(tx, ctx, seller, sec.id, quotes(1000), fx()))
    await db.tx((tx) => replaceQuotes(tx, ctx, seller, sec.id, quotes(1100), fx()))
    const book = await getBook(db, sec.id)
    expect(book.bids.map((l) => l.priceCents)).toEqual([1090, 1080])
    expect(book.asks.map((l) => l.priceCents)).toEqual([1110, 1120])
    expect((await positionOf(db, seller, sec.id)).reserved).toBe(130)

    const preview = await previewOrder(db, ctx, { userId: buyer, securityId: sec.id, side: 'buy', type: 'market', quantity: 100 })
    expect(preview).toMatchObject({ fillable: 100, unfilled: 0, bestPriceCents: 1110, worstPriceCents: 1120 })
    expect(preview.notionalCents).toBe(50 * 1110 + 50 * 1120)
    // A market buy reserves at its collar (5% over the best offer, rounded up) plus the fee on that.
    expect(preview.holdCents).toBe(100 * 1166 + 583)

    expect(await db.tx((tx) => cancelLiveOrders(tx, { securityId: sec.id }, fx()))).toBe(4)
    expect(await getBook(db, sec.id)).toEqual({ bids: [], asks: [] })
    expect((await cashOf(db, seller)).held).toBe(0)
  })
})

describe('limits', () => {
  it('caps how many orders one account can leave resting', async () => {
    const { seller, buyer, sec } = await market()
    const bid = (userId: string, priceCents: number): PlaceOrderInput => ({
      userId,
      securityId: sec.id,
      side: 'buy',
      type: 'limit',
      quantity: 1,
      limitPriceCents: priceCents,
    })
    await db.tx(async (tx) => {
      for (let i = 0; i < ORDER_LIMITS.maxOpenOrders; i++) await placeOrder(tx, ctx, bid(buyer, 100 + i), fx())
    })
    await expect(place(bid(buyer, 50))).rejects.toMatchObject({ code: 'TOO_MANY_ORDERS', status: 409 })

    // A market order never rests, so it is still welcome.
    await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 5, limitPriceCents: 1000 })
    expect((await place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'market', quantity: 5 })).order.status).toBe('filled')

    // Cancelling one makes room for one more.
    const resting = (await db.query(`SELECT id FROM orders WHERE user_id = $1 AND status = 'open' LIMIT 1`, [buyer]))[0].id
    await cancel(resting, buyer)
    expect((await place(bid(buyer, 50))).order.status).toBe('open')
    await expect(place(bid(buyer, 51))).rejects.toMatchObject({ code: 'TOO_MANY_ORDERS' })

    // The bots that make the market are not capped.
    const maker = await makeUser(db, 'Maker', 1_000_000, 'bot')
    await db.tx(async (tx) => {
      for (let i = 0; i <= ORDER_LIMITS.maxOpenOrders; i++) await placeOrder(tx, ctx, bid(maker, 10 + i), fx())
    })
    const open = await db.query(`SELECT COUNT(*) AS n FROM orders WHERE user_id = $1 AND status = 'open'`, [maker])
    expect(open[0].n).toBe(ORDER_LIMITS.maxOpenOrders + 1)
  })
})

describe('accounting', () => {
  it('charges the fee on the whole order, however many fills it takes', async () => {
    const { seller, buyer, sec } = await market()
    // 40 one-share offers at $1.50: each fill alone would round 0.75c up to 1c.
    for (let i = 0; i < 40; i++) {
      await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 1, limitPriceCents: 150 })
    }
    const bid = await place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'limit', quantity: 40, limitPriceCents: 150 })
    expect(bid.fills).toHaveLength(40)
    expect(bid.order.fee_cents).toBe(30) // 0.5% of $60.00, not 40 × 1c
    expect(await cashOf(db, buyer)).toEqual({ balance: 1_000_000 - 6_000 - 30, held: 0 })
  })

  it('tracks average cost and realised gain', async () => {
    const { seller, buyer, sec } = await market()
    await place({ userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 100, limitPriceCents: 1000 })
    await place({ userId: buyer, securityId: sec.id, side: 'buy', type: 'market', quantity: 100 })
    // Cost: $1,000 + $5 fee. Sell 40 at $12.00 into a resting bid.
    await db.tx(async (tx) => (await import('../server/domain/users')).depositPaper(tx, seller, 500_000, new Date()))
    await place({ userId: seller, securityId: sec.id, side: 'buy', type: 'limit', quantity: 40, limitPriceCents: 1200 })
    await place({ userId: buyer, securityId: sec.id, side: 'sell', type: 'market', quantity: 40 })
    const pos = await positionOf(db, buyer, sec.id)
    // 40% of the 100,500c basis leaves; proceeds are 48,000c less a 240c fee.
    expect(pos).toMatchObject({ quantity: 60, cost: 100_500 - 40_200, realized: 48_000 - 240 - 40_200 })
  })
})
