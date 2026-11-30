import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../server/db'
import { payDistribution, recordRevenueReport, type RevenueReport } from '../server/domain/distributions'
import { ACCT, getBalance } from '../server/domain/ledger'
import { placeOrder } from '../server/domain/orders'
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

const report = (creatorId: string, period: string, cents: Partial<Record<'ads' | 'sponsors' | 'merch' | 'memberships', number>>) =>
  db.tx((tx) =>
    recordRevenueReport(tx, ctx, {
      creatorId,
      period,
      adsCents: cents.ads ?? 0,
      sponsorsCents: cents.sponsors ?? 0,
      merchCents: cents.merch ?? 0,
      membershipsCents: cents.memberships ?? 0,
      subscribers: 100_000,
      views: 1_000_000,
      engagementBps: 400,
      uploads: 8,
    } satisfies RevenueReport),
  )
const pay = (securityId: string, period: string) => db.tx((tx) => payDistribution(tx, ctx, securityId, period, fx()))

describe('distributions', () => {
  it('pays each holder their exact slice of eligible revenue', async () => {
    const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => makeUser(db, n)))
    // 10% of ads + sponsorships; 10,000 shares authorised, 8,000 issued.
    const sec = await makeSecurity(db, {
      holders: { [a]: 5_000, [b]: 2_000, [c]: 1_000 },
      totalShares: 10_000,
      revenueShareBps: 1000,
      eligible: ['ads', 'sponsors'],
    })
    await report(sec.creatorId, '2026-01', { ads: 3_000_000, sponsors: 1_234_567, merch: 9_999_999 })

    const d = await pay(sec.id, '2026-01')
    // Eligible $42,345.67 (merch is not shared) × 10% × 8,000/10,000 = $3,387.65 (.36 of a cent stays with the creator).
    expect(d).toMatchObject({ eligibleCents: 4_234_567, poolCents: 338_765, holders: 3, matured: false })
    const paid = [a, b, c].map(async (u) => (await cashOf(db, u)).balance)
    expect(await Promise.all(paid)).toEqual([211_728, 84_691, 42_346])
    expect(211_728 + 84_691 + 42_346).toBe(338_765)
    expect((await positionOf(db, a, sec.id)).income).toBe(211_728)

    // The creator's collection account received everything and paid out only the pool.
    const total = 3_000_000 + 1_234_567 + 9_999_999
    expect((await getBalance(db, ACCT.earnings(sec.creatorId))).balanceCents).toBe(total - 338_765)
  })

  it('never pays a period twice', async () => {
    const a = await makeUser(db, 'A')
    const sec = await makeSecurity(db, { holders: { [a]: 1_000 } })
    expect(await report(sec.creatorId, '2026-02', { ads: 1_000_000 })).toBe(true)
    expect(await report(sec.creatorId, '2026-02', { ads: 5_000_000 })).toBe(false)
    expect((await pay(sec.id, '2026-02'))?.poolCents).toBe(100_000)
    expect(await pay(sec.id, '2026-02')).toBeNull()
    expect((await cashOf(db, a)).balance).toBe(100_000)
  })

  it('pays whoever holds the shares at the close, including shares resting in a sell order', async () => {
    const seller = await makeUser(db, 'Seller')
    const buyer = await makeUser(db, 'Buyer', 1_000_000)
    const sec = await makeSecurity(db, { holders: { [seller]: 1_000 } })
    await db.tx((tx) =>
      placeOrder(tx, ctx, { userId: seller, securityId: sec.id, side: 'sell', type: 'limit', quantity: 400, limitPriceCents: 1000 }, fx()),
    )
    await db.tx((tx) => placeOrder(tx, ctx, { userId: buyer, securityId: sec.id, side: 'buy', type: 'market', quantity: 250 }, fx()))
    await report(sec.creatorId, '2026-03', { ads: 2_000_000 })
    const d = await pay(sec.id, '2026-03')
    expect(d?.poolCents).toBe(200_000)
    expect((await positionOf(db, seller, sec.id)).income).toBe(150_000) // 750 shares, 150 of them still on offer
    expect((await positionOf(db, buyer, sec.id)).income).toBe(50_000)
  })

  it('pays nothing outside the contract term and matures after the final period', async () => {
    const a = await makeUser(db, 'A', 500_000)
    const b = await makeUser(db, 'B')
    const sec = await makeSecurity(db, { holders: { [a]: 600, [b]: 400 }, startPeriod: '2026-05', endPeriod: '2026-06' })
    for (const p of ['2026-04', '2026-05', '2026-06', '2026-07']) await report(sec.creatorId, p, { ads: 1_000_000 })

    expect(await pay(sec.id, '2026-04')).toBeNull()
    expect((await pay(sec.id, '2026-05'))?.matured).toBe(false)

    // Leave orders on the book; maturity has to clear them and release what they reserve.
    await db.tx((tx) => placeOrder(tx, ctx, { userId: b, securityId: sec.id, side: 'sell', type: 'limit', quantity: 100, limitPriceCents: 500 }, fx()))
    await db.tx((tx) => placeOrder(tx, ctx, { userId: a, securityId: sec.id, side: 'buy', type: 'limit', quantity: 100, limitPriceCents: 300 }, fx()))

    expect((await pay(sec.id, '2026-06'))?.matured).toBe(true)
    const s = (await db.query('SELECT status, periods_paid, total_distributed_cents FROM securities WHERE id = $1', [sec.id]))[0]
    expect(s).toEqual({ status: 'matured', periods_paid: 2, total_distributed_cents: 200_000 })
    expect((await cashOf(db, a)).held).toBe(0)
    expect((await positionOf(db, b, sec.id)).reserved).toBe(0)
    expect(await pay(sec.id, '2026-07')).toBeNull()
  })

  it('records a month with no eligible revenue without moving money', async () => {
    const a = await makeUser(db, 'A')
    const sec = await makeSecurity(db, { holders: { [a]: 1_000 }, eligible: ['ads'] })
    await report(sec.creatorId, '2026-08', { merch: 700_000 })
    const d = await pay(sec.id, '2026-08')
    expect(d).toMatchObject({ eligibleCents: 0, poolCents: 0 })
    expect((await cashOf(db, a)).balance).toBe(0)
  })

  it('pays a large holder list in bounded batches that still add up exactly', async () => {
    const users = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((i) => makeUser(db, `Batch ${i}`)))
    const sec = await makeSecurity(db, { holders: Object.fromEntries(users.map((u, i) => [u, 100 + i * 37])) })
    await report(sec.creatorId, '2026-10', { ads: 1_234_567 })
    const d = await db.tx((tx) => payDistribution(tx, ctx, sec.id, '2026-10', fx(), { batch: 3 }))
    expect(d?.poolCents).toBe(123_456)
    // Seven holders, three per entry: three balanced journal entries instead of one.
    const entries = await db.query(
      `SELECT e.memo, (SELECT COUNT(*) FROM journal_lines l WHERE l.entry_seq = e.seq) AS lines
       FROM journal_entries e WHERE e.kind = 'distribution' AND e.ref_id = $1 ORDER BY e.seq`,
      [sec.id],
    )
    expect(entries.map((e) => e.lines)).toEqual([4, 4, 2])
    expect(entries[0].memo).toMatch(/part 1 of 3/)
    const balances = await Promise.all(users.map(async (u) => (await cashOf(db, u)).balance))
    expect(balances.reduce((a, b) => a + b, 0)).toBe(123_456)
  })

  it('collects the revenue itself if nobody did, rather than failing the payout', async () => {
    const a = await makeUser(db, 'A')
    const sec = await makeSecurity(db, { holders: { [a]: 1_000 } })
    // Recorded as track record only: nothing was moved into the creator's collection account.
    await db.tx((tx) =>
      recordRevenueReport(
        tx,
        ctx,
        { creatorId: sec.creatorId, period: '2026-11', adsCents: 900_000, sponsorsCents: 0, merchCents: 0, membershipsCents: 0, subscribers: 1, views: 1, engagementBps: 400, uploads: 4 },
        { collect: false },
      ),
    )
    expect((await pay(sec.id, '2026-11'))?.poolCents).toBe(90_000)
    expect((await cashOf(db, a)).balance).toBe(90_000)
    expect((await getBalance(db, ACCT.earnings(sec.creatorId))).balanceCents).toBe(900_000 - 90_000)
  })

  it('retires a contract whose final period was somehow never processed', async () => {
    const a = await makeUser(db, 'A', 100_000)
    const sec = await makeSecurity(db, { holders: { [a]: 500 }, startPeriod: '2026-01', endPeriod: '2026-03' })
    await db.tx((tx) => placeOrder(tx, ctx, { userId: a, securityId: sec.id, side: 'sell', type: 'limit', quantity: 100, limitPriceCents: 900 }, fx()))
    await report(sec.creatorId, '2026-05', { ads: 500_000 })
    // March was never paid; May arrives. Nothing is paid for it, but the expired contract stops trading.
    expect(await pay(sec.id, '2026-05')).toBeNull()
    expect((await db.query('SELECT status FROM securities WHERE id = $1', [sec.id]))[0].status).toBe('matured')
    expect((await positionOf(db, a, sec.id)).reserved).toBe(0)
    expect((await cashOf(db, a)).balance).toBe(100_000)
  })

  it('splits any pool across any cap table without creating or losing a cent', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 50_000 }), { minLength: 1, maxLength: 12 }),
        fc.integer({ min: 0, max: 500_000_000 }),
        fc.integer({ min: 1, max: 5000 }),
        fc.integer({ min: 0, max: 60_000 }),
        async (holdings, revenue, bps, unissued) => {
          const users = await Promise.all(holdings.map((_, i) => makeUser(db, `H${i}`)))
          const issued = holdings.reduce((x, y) => x + y, 0)
          const sec = await makeSecurity(db, {
            holders: Object.fromEntries(users.map((u, i) => [u, holdings[i]])),
            totalShares: issued + unissued,
            revenueShareBps: bps,
          })
          await report(sec.creatorId, '2026-09', { sponsors: revenue })
          const d = await pay(sec.id, '2026-09')
          const expected = Number((BigInt(revenue) * BigInt(bps) * BigInt(issued)) / (10000n * BigInt(issued + unissued)))
          expect(d?.poolCents).toBe(expected)
          const balances = await Promise.all(users.map(async (u) => (await cashOf(db, u)).balance))
          expect(balances.reduce((x, y) => x + y, 0)).toBe(expected)
          balances.forEach((bal, i) => expect(Math.abs(bal - (expected * holdings[i]) / issued)).toBeLessThanOrEqual(1.01))
        },
      ),
      { numRuns: 30 },
    )
  })
})
