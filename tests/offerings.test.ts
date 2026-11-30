import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../server/db'
import { ACCT, getBalance } from '../server/domain/ledger'
import { createListing, setOfferingStatus, settleOffering, subscribe } from '../server/domain/offerings'
import { bookViolations, cashOf, freshDb, fx, makeCreator, makeUser, nextTicker, positionOf, T0, testCtx } from './helpers'

let db: Db
const ctx = testCtx()

beforeAll(async () => {
  db = await freshDb()
})
afterAll(async () => {
  expect(await bookViolations(db)).toEqual([])
  await db.close()
})

/** 10,000 shares at $10.00; settles only if 6,000 are taken. */
async function listing(over: Partial<{ shares: number; minShares: number; status: 'live' | 'in_review' | 'upcoming' }> = {}) {
  const creatorId = await makeCreator(db)
  const ticker = nextTicker()
  const ids = await db.tx((tx) =>
    createListing(tx, ctx, {
      creatorId,
      ticker,
      revenueShareBps: 1000,
      termMonths: 36,
      eligibleSources: ['ads', 'sponsors'],
      shares: over.shares ?? 10_000,
      priceCents: 1000,
      minShares: over.minShares ?? 6_000,
      opensAt: new Date(T0.getTime() - 86_400_000),
      closesAt: new Date(T0.getTime() + 20 * 86_400_000),
      useOfFunds: 'A studio.',
      status: over.status ?? 'live',
    }),
  )
  return { creatorId, ticker, ...ids }
}
const sub = (userId: string, offeringId: string, shares: number, idempotencyKey?: string) =>
  db.tx((tx) => subscribe(tx, ctx, { userId, offeringId, shares, idempotencyKey }, fx()))
const settle = (offeringId: string) => db.tx((tx) => settleOffering(tx, ctx, offeringId, fx()))

describe('offerings', () => {
  it('holds subscriptions in escrow, then issues shares and pays the creator net of the fee', async () => {
    const l = await listing()
    const whales = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((i) => makeUser(db, `Fund ${i}`, 2_000_000, 'bot')))
    const fan = await makeUser(db, 'Fan', 1_000_000)
    for (const w of whales) await sub(w, l.offeringId, 1_000)
    await sub(fan, l.offeringId, 500)

    expect((await getBalance(db, ACCT.escrow(l.offeringId))).balanceCents).toBe(7_500 * 1000)
    expect((await cashOf(db, fan)).balance).toBe(1_000_000 - 500_000)
    expect((await positionOf(db, fan, l.securityId)).quantity).toBe(0) // nothing issued yet

    expect(await settle(l.offeringId)).toBe('funded')
    expect((await getBalance(db, ACCT.escrow(l.offeringId))).balanceCents).toBe(0)
    // $75,000 raised, 4% placement fee.
    expect((await getBalance(db, ACCT.proceeds(l.creatorId))).balanceCents).toBe(7_500_000 - 300_000)
    expect(await positionOf(db, fan, l.securityId)).toMatchObject({ quantity: 500, cost: 500_000 })

    const sec = (await db.query('SELECT * FROM securities WHERE id = $1', [l.securityId]))[0]
    expect(sec).toMatchObject({
      status: 'trading',
      issued_shares: 7_500,
      total_shares: 10_000,
      last_price_cents: 1000,
      start_period: '2026-01',
      end_period: '2028-12',
    })
    expect(await settle(l.offeringId)).toBe('noop')
  })

  it('refunds everyone in full when the minimum is not reached', async () => {
    const l = await listing()
    const a = await makeUser(db, 'A', 1_000_000)
    const b = await makeUser(db, 'B', 1_000_000)
    await sub(a, l.offeringId, 700)
    await sub(a, l.offeringId, 300)
    await sub(b, l.offeringId, 1_000)
    expect(await settle(l.offeringId)).toBe('failed')
    expect(await cashOf(db, a)).toEqual({ balance: 1_000_000, held: 0 })
    expect(await cashOf(db, b)).toEqual({ balance: 1_000_000, held: 0 })
    expect((await getBalance(db, ACCT.escrow(l.offeringId))).balanceCents).toBe(0)
    const sec = (await db.query('SELECT status, issued_shares FROM securities WHERE id = $1', [l.securityId]))[0]
    expect(sec).toEqual({ status: 'cancelled', issued_shares: 0 })
    await expect(sub(a, l.offeringId, 1)).rejects.toMatchObject({ code: 'OFFERING_CLOSED' })
  })

  it('caps one investor at 10% of an offering and never oversells', async () => {
    const l = await listing()
    const fan = await makeUser(db, 'Fan', 50_000_000)
    await sub(fan, l.offeringId, 600)
    await expect(sub(fan, l.offeringId, 401)).rejects.toMatchObject({ code: 'INVESTOR_CAP' })
    await sub(fan, l.offeringId, 400)

    const whale = await makeUser(db, 'Whale', 50_000_000, 'bot')
    await expect(sub(whale, l.offeringId, 9_001)).rejects.toMatchObject({ code: 'OVERSUBSCRIBED' })
    await sub(whale, l.offeringId, 9_000)
    await expect(sub(whale, l.offeringId, 1)).rejects.toMatchObject({ code: 'OVERSUBSCRIBED' })
    expect(await settle(l.offeringId)).toBe('funded')
    expect((await db.query('SELECT issued_shares FROM securities WHERE id = $1', [l.securityId]))[0].issued_shares).toBe(10_000)
  })

  it('charges a retried subscription once and rejects one the account cannot cover', async () => {
    const l = await listing()
    const fan = await makeUser(db, 'Fan', 300_000)
    const first = await sub(fan, l.offeringId, 100, 'sub-1')
    const again = await sub(fan, l.offeringId, 100, 'sub-1')
    expect(again.id).toBe(first.id)
    expect((await cashOf(db, fan)).balance).toBe(200_000)
    await expect(sub(fan, l.offeringId, 201)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
    expect(await settle(l.offeringId)).toBe('failed')
  })

  it('only takes money while live and before the close', async () => {
    const pending = await listing({ status: 'in_review' })
    const fan = await makeUser(db, 'Fan', 1_000_000)
    await expect(sub(fan, pending.offeringId, 10)).rejects.toMatchObject({ code: 'OFFERING_CLOSED' })
    await db.tx((tx) => setOfferingStatus(tx, ctx, pending.offeringId, 'live', fx()))
    await sub(fan, pending.offeringId, 10)
    await expect(db.tx((tx) => setOfferingStatus(tx, ctx, pending.offeringId, 'rejected', fx()))).rejects.toMatchObject({
      code: 'BAD_TRANSITION',
    })

    const late = testCtx(new Date(T0.getTime() + 30 * 86_400_000))
    await expect(
      db.tx((tx) => subscribe(tx, late, { userId: fan, offeringId: pending.offeringId, shares: 10 }, fx())),
    ).rejects.toMatchObject({ code: 'OFFERING_CLOSED' })
    expect(await settle(pending.offeringId)).toBe('failed')
  })

  it('rejects a bad listing', async () => {
    const creatorId = await makeCreator(db)
    const base = {
      creatorId,
      revenueShareBps: 1000,
      termMonths: 36,
      eligibleSources: ['ads' as const],
      shares: 1000,
      priceCents: 1000,
      minShares: 500,
      opensAt: T0,
      closesAt: new Date(T0.getTime() + 86_400_000),
      useOfFunds: '',
      status: 'live' as const,
    }
    await expect(db.tx((tx) => createListing(tx, ctx, { ...base, ticker: 'toolongticker' }))).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    })
    const ticker = nextTicker()
    await db.tx((tx) => createListing(tx, ctx, { ...base, ticker }))
    await expect(db.tx((tx) => createListing(tx, ctx, { ...base, ticker }))).rejects.toMatchObject({ code: 'TICKER_TAKEN' })
  })
})
