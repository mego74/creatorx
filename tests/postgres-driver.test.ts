import { createServer } from 'node:net'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openDb, type Db } from '../server/db'
import { migrate } from '../server/db/schema'
import { payDistribution, recordRevenueReport } from '../server/domain/distributions'
import { ACCT, ensureSystemAccounts, getBalance, postEntry } from '../server/domain/ledger'
import { createListing, settleOffering, subscribe } from '../server/domain/offerings'
import { cancelOrder, getBook, placeOrder } from '../server/domain/orders'
import { bookViolations, cashOf, fx, makeCreator, makeSecurity, makeUser, nextTicker, positionOf, T0, testCtx } from './helpers'

/**
 * The production database driver (node-postgres over the Postgres wire
 * protocol), exercised end to end. The server on the other end of the socket
 * is an embedded Postgres, so this runs anywhere without installing one.
 */

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port'))))
    })
  })

let backend: PGlite
let server: PGLiteSocketServer
let db: Db
const ctx = testCtx()

beforeAll(async () => {
  backend = new PGlite()
  await backend.waitReady
  const port = await freePort()
  server = new PGLiteSocketServer({ db: backend, port, host: '127.0.0.1', maxConnections: 1 })
  await server.start()
  // One connection: the embedded server has a single session, like a pool of one.
  db = await openDb({ databaseUrl: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`, dataDir: ':memory:', dbPoolMax: 1 })
  await migrate(db)
  await ensureSystemAccounts(db)
})
afterAll(async () => {
  expect(await bookViolations(db)).toEqual([])
  await db.close()
  await server.stop()
  await backend.close()
})

describe('node-postgres driver', () => {
  it('is the driver under test and maps types like the embedded one', async () => {
    expect(db.kind).toBe('postgres')
    const row = (
      await db.query(
        `SELECT 9007199254740991::bigint AS big, COUNT(*) AS n, COALESCE(SUM(balance_cents), 0)::bigint AS s, now() AS t,
                '{"a":[1]}'::jsonb AS j, TRUE AS b, 1.5::float8 AS f, $1::timestamptz AS d, $2::jsonb AS p
         FROM accounts WHERE id = ANY($3::text[])`,
        [T0, JSON.stringify({ k: ['v'] }), [ACCT.fees, ACCT.paperDeposits]],
      )
    )[0]
    expect(row.big).toBe(Number.MAX_SAFE_INTEGER)
    expect(row.n).toBe(2)
    expect(typeof row.s).toBe('number')
    expect(row.t).toBeInstanceOf(Date)
    expect(row.j).toEqual({ a: [1] })
    expect(row.b).toBe(true)
    expect(row.f).toBe(1.5)
    expect((row.d as Date).toISOString()).toBe(T0.toISOString())
    expect(row.p).toEqual({ k: ['v'] })
  })

  it('commits, rolls back, and lets the database reject bad books', async () => {
    const a = await makeUser(db, 'A', 10_000)
    const b = await makeUser(db, 'B')
    const move = (cents: number, fail = false) =>
      db.tx(async (tx) => {
        await postEntry(tx, {
          kind: 'test_transfer',
          simTime: T0,
          lines: [
            { accountId: ACCT.cash(a), amountCents: -cents },
            { accountId: ACCT.cash(b), amountCents: cents },
          ],
        })
        if (fail) throw new Error('later step failed')
      })
    await move(2_500)
    await expect(move(1_000, true)).rejects.toThrow('later step failed')
    await expect(move(7_501)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
    expect((await getBalance(db, ACCT.cash(a))).balanceCents).toBe(7_500)
    expect((await getBalance(db, ACCT.cash(b))).balanceCents).toBe(2_500)

    // The deferred trigger fires at COMMIT, through the driver's own transaction handling.
    await expect(
      db.tx(async (tx) => {
        const e = await tx.query<{ seq: number }>(`INSERT INTO journal_entries (id, kind, sim_time) VALUES ('je_pg_raw', 'raw', now()) RETURNING seq`)
        await tx.query(`INSERT INTO journal_lines (entry_seq, account_id, amount_cents, balance_after_cents) VALUES ($1, $2, 500, 8000)`, [e[0].seq, ACCT.cash(a)])
      }),
    ).rejects.toThrow(/does not balance/)
    await expect(db.query('UPDATE journal_lines SET amount_cents = 1')).rejects.toThrow(/append-only/)
    // The connection is healthy after those failures.
    expect((await db.query('SELECT 1 AS ok'))[0].ok).toBe(1)
  })

  it('runs the exchange: an offering, trading, a cancel and a payout', async () => {
    const creatorId = await makeCreator(db)
    const ticker = nextTicker()
    const listing = await db.tx((tx) =>
      createListing(tx, ctx, {
        creatorId,
        ticker,
        revenueShareBps: 1000,
        termMonths: 24,
        eligibleSources: ['ads', 'sponsors'],
        shares: 1_000,
        priceCents: 1000,
        minShares: 600,
        opensAt: new Date(T0.getTime() - 86_400_000),
        closesAt: new Date(T0.getTime() + 86_400_000),
        useOfFunds: 'A test.',
        status: 'live',
      }),
    )
    const fund = await makeUser(db, 'Fund', 5_000_000, 'bot')
    const fan = await makeUser(db, 'Fan', 1_000_000)
    await db.tx((tx) => subscribe(tx, ctx, { userId: fund, offeringId: listing.offeringId, shares: 900 }, fx()))
    await db.tx((tx) => subscribe(tx, ctx, { userId: fan, offeringId: listing.offeringId, shares: 100, idempotencyKey: 'pg-sub-1' }, fx()))
    await db.tx((tx) => subscribe(tx, ctx, { userId: fan, offeringId: listing.offeringId, shares: 100, idempotencyKey: 'pg-sub-1' }, fx()))
    expect(await db.tx((tx) => settleOffering(tx, ctx, listing.offeringId, fx()))).toBe('funded')
    expect((await positionOf(db, fan, listing.securityId)).quantity).toBe(100)

    await db.tx((tx) => placeOrder(tx, ctx, { userId: fund, securityId: listing.securityId, side: 'sell', type: 'limit', quantity: 200, limitPriceCents: 1100 }, fx()))
    const buy = await db.tx((tx) => placeOrder(tx, ctx, { userId: fan, securityId: listing.securityId, side: 'buy', type: 'market', quantity: 50, idempotencyKey: 'pg-ord-1' }, fx()))
    expect(buy.order.status).toBe('filled')
    expect(buy.fills).toEqual([expect.objectContaining({ priceCents: 1100, quantity: 50, feeCents: 275 })])
    const bid = await db.tx((tx) => placeOrder(tx, ctx, { userId: fan, securityId: listing.securityId, side: 'buy', type: 'limit', quantity: 10, limitPriceCents: 900 }, fx()))
    expect((await cashOf(db, fan)).held).toBe(9_000 + 45)
    expect((await getBook(db, listing.securityId)).bids).toEqual([{ priceCents: 900, shares: 10, orders: 1 }])
    await db.tx((tx) => cancelOrder(tx, { orderId: bid.order.id, userId: fan }, fx()))
    expect(await cashOf(db, fan)).toEqual({ balance: 1_000_000 - 100_000 - 55_000 - 275, held: 0 })

    await db.tx((tx) =>
      recordRevenueReport(tx, ctx, {
        creatorId,
        period: '2026-01',
        adsCents: 2_000_000,
        sponsorsCents: 1_000_000,
        merchCents: 500_000,
        membershipsCents: 0,
        subscribers: 1,
        views: 1,
        engagementBps: 400,
        uploads: 4,
      }),
    )
    const paid = await db.tx((tx) => payDistribution(tx, ctx, listing.securityId, '2026-01', fx()))
    expect(paid?.poolCents).toBe(300_000) // 10% of $30,000 eligible
    expect((await positionOf(db, fan, listing.securityId)).income).toBe(45_000) // 150 of 1,000 shares
  })

  it('handles the same book through a second security created directly', async () => {
    const seller = await makeUser(db, 'Seller')
    const buyer = await makeUser(db, 'Buyer', 500_000)
    const sec = await makeSecurity(db, { holders: { [seller]: 100 } })
    await db.tx((tx) => placeOrder(tx, ctx, { userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 40, limitPriceCents: 1000 }, fx()))
    const order = await db.tx((tx) => placeOrder(tx, ctx, { userId: buyer, securityId: sec.id, side: 'buy', type: 'limit', quantity: 60, limitPriceCents: 1000 }, fx()))
    expect(order.order).toMatchObject({ status: 'partial', filled_quantity: 40 })
    expect((await positionOf(db, buyer, sec.id)).quantity).toBe(40)
  })
})
