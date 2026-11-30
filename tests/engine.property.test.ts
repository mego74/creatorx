import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../server/db'
import { cancelOrder, placeOrder } from '../server/domain/orders'
import { DomainError } from '../server/errors'
import { bookViolations, freshDb, fx, makeSecurity, makeUser, testCtx } from './helpers'

/**
 * Throw random order flow at the engine and check that the books are still
 * exactly right afterwards: no money or shares created or destroyed, every
 * reservation backed by a live order, no crossed book, fills equal the tape.
 */

let db: Db
const ctx = testCtx()
beforeAll(async () => {
  db = await freshDb()
})
afterAll(async () => {
  await db.close()
})

type Cmd =
  | { kind: 'limit'; user: number; sec: number; side: 'buy' | 'sell'; quantity: number; price: number }
  | { kind: 'market'; user: number; sec: number; side: 'buy' | 'sell'; quantity: number }
  | { kind: 'cancel'; user: number; pick: number }

const side = fc.constantFrom<'buy' | 'sell'>('buy', 'sell')
const cmd: fc.Arbitrary<Cmd> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant<'limit'>('limit'),
      user: fc.nat(3),
      sec: fc.nat(1),
      side,
      quantity: fc.integer({ min: 1, max: 80 }),
      price: fc.integer({ min: 940, max: 1060 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant<'market'>('market'),
      user: fc.nat(3),
      sec: fc.nat(1),
      side,
      quantity: fc.integer({ min: 1, max: 120 }),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant<'cancel'>('cancel'), user: fc.nat(3), pick: fc.nat(1000) }) },
)

describe('engine invariants under random order flow', () => {
  it('conserves cash and shares and keeps every reservation backed', async () => {
    let traded = 0
    await fc.assert(
      fc.asyncProperty(fc.array(cmd, { minLength: 5, maxLength: 45 }), async (cmds) => {
        const users = await Promise.all([0, 1, 2, 3].map((i) => makeUser(db, `P${i}`, 300_000)))
        const holders = Object.fromEntries(users.map((u) => [u, 200]))
        const secs = [await makeSecurity(db, { holders }), await makeSecurity(db, { holders })]
        const feesBefore = (await db.query(`SELECT balance_cents AS b FROM accounts WHERE id = 'platform:fees'`))[0].b

        for (const c of cmds) {
          try {
            if (c.kind === 'cancel') {
              const live = await db.query<{ id: string }>(
                `SELECT id FROM orders WHERE user_id = $1 AND status IN ('open', 'partial') ORDER BY seq`,
                [users[c.user]],
              )
              if (live.length === 0) continue
              await db.tx((tx) => cancelOrder(tx, { orderId: live[c.pick % live.length].id, userId: users[c.user] }, fx()))
            } else {
              await db.tx((tx) =>
                placeOrder(
                  tx,
                  ctx,
                  {
                    userId: users[c.user],
                    securityId: secs[c.sec].id,
                    side: c.side,
                    type: c.kind,
                    quantity: c.quantity,
                    limitPriceCents: c.kind === 'limit' ? c.price : undefined,
                  },
                  fx(),
                ),
              )
            }
          } catch (err) {
            // Refusals (no funds, no shares, self-cross, empty book) are expected; anything else is a bug.
            if (!(err instanceof DomainError)) throw err
          }
        }

        expect(await bookViolations(db)).toEqual([])

        const cash = (
          await db.query(
            `SELECT COALESCE(SUM(balance_cents), 0)::bigint AS s FROM accounts WHERE owner_user_id = ANY($1::text[])`,
            [users],
          )
        )[0].s
        const fees = (await db.query(`SELECT balance_cents AS b FROM accounts WHERE id = 'platform:fees'`))[0].b - feesBefore
        expect(cash + fees).toBe(4 * 300_000)

        for (const s of secs) {
          const held = (
            await db.query(`SELECT COALESCE(SUM(quantity), 0)::bigint AS q FROM positions WHERE security_id = $1`, [s.id])
          )[0].q
          expect(held).toBe(800)
        }
        traded += (
          await db.query(`SELECT COUNT(*) AS n FROM trades WHERE security_id = ANY($1::text[])`, [secs.map((s) => s.id)])
        )[0].n
      }),
      // Raise CX_PROPERTY_RUNS for a longer soak (e.g. 500 before a release).
      { numRuns: Number(process.env.CX_PROPERTY_RUNS ?? 60) },
    )
    // The random flow has to actually trade for the check to mean anything.
    expect(traded).toBeGreaterThan(50)
  })
})
