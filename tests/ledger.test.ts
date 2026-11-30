import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../server/db'
import { ACCT, getBalance, placeHold, postEntry, releaseHold, statement } from '../server/domain/ledger'
import { depositPaper } from '../server/domain/users'
import { bookViolations, freshDb, makeUser, T0 } from './helpers'

let db: Db
beforeAll(async () => {
  db = await freshDb()
})
afterAll(async () => {
  expect(await bookViolations(db)).toEqual([])
  await db.close()
})

const transfer = (from: string, to: string, cents: number, key?: string) =>
  db.tx((tx) =>
    postEntry(tx, {
      kind: 'test_transfer',
      simTime: T0,
      idempotencyKey: key,
      lines: [
        { accountId: ACCT.cash(from), amountCents: -cents },
        { accountId: ACCT.cash(to), amountCents: cents },
      ],
    }),
  )

describe('ledger', () => {
  it('maps database types the way the code expects', async () => {
    const row = (
      await db.query(
        `SELECT 9007199254740991::bigint AS big, COUNT(*) AS n, COALESCE(SUM(balance_cents), 0)::bigint AS s,
                now() AS t, '{"a":[1]}'::jsonb AS j, TRUE AS b FROM accounts`,
      )
    )[0]
    expect(row.big).toBe(Number.MAX_SAFE_INTEGER)
    expect(typeof row.n).toBe('number')
    expect(typeof row.s).toBe('number')
    expect(row.t).toBeInstanceOf(Date)
    expect(row.j).toEqual({ a: [1] })
    expect(row.b).toBe(true)
  })

  it('moves money between accounts and keeps a running balance', async () => {
    const a = await makeUser(db, 'A', 10_000)
    const b = await makeUser(db, 'B')
    await transfer(a, b, 2_500)
    expect((await getBalance(db, ACCT.cash(a))).balanceCents).toBe(7_500)
    expect((await getBalance(db, ACCT.cash(b))).balanceCents).toBe(2_500)
    const lines = await statement(db, ACCT.cash(a))
    expect(lines.map((l) => [l.amountCents, l.balanceAfterCents])).toEqual([
      [-2_500, 7_500],
      [10_000, 10_000],
    ])
  })

  it('refuses an entry that does not sum to zero', async () => {
    const a = await makeUser(db, 'A', 1_000)
    const b = await makeUser(db, 'B')
    await expect(
      db.tx((tx) =>
        postEntry(tx, {
          kind: 'bad',
          simTime: T0,
          lines: [
            { accountId: ACCT.cash(a), amountCents: -100 },
            { accountId: ACCT.cash(b), amountCents: 99 },
          ],
        }),
      ),
    ).rejects.toThrow(/unbalanced/)
  })

  it('is protected by the database even if application code is bypassed', async () => {
    const a = await makeUser(db, 'A', 1_000)
    // An unbalanced entry written with raw SQL is rejected at commit.
    await expect(
      db.tx(async (tx) => {
        const e = await tx.query<{ seq: number }>(
          `INSERT INTO journal_entries (id, kind, sim_time) VALUES ('je_raw', 'raw', now()) RETURNING seq`,
        )
        await tx.query(
          `INSERT INTO journal_lines (entry_seq, account_id, amount_cents, balance_after_cents) VALUES ($1, $2, 500, 1500)`,
          [e[0].seq, ACCT.cash(a)],
        )
      }),
    ).rejects.toThrow(/does not balance/)
    // History cannot be edited or deleted.
    await expect(db.query('UPDATE journal_lines SET amount_cents = 1')).rejects.toThrow(/append-only/)
    await expect(db.query('DELETE FROM journal_entries')).rejects.toThrow(/append-only/)
    // And an overdraft cannot be forced into the cached balance.
    await expect(db.query('UPDATE accounts SET balance_cents = -1 WHERE id = $1', [ACCT.cash(a)])).rejects.toThrow()
  })

  it('rejects overdrafts and leaves nothing behind', async () => {
    const a = await makeUser(db, 'A', 1_000)
    const b = await makeUser(db, 'B')
    await expect(transfer(a, b, 1_001)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
    expect((await getBalance(db, ACCT.cash(a))).balanceCents).toBe(1_000)
    expect((await getBalance(db, ACCT.cash(b))).balanceCents).toBe(0)
  })

  it('treats reserved cash as unspendable', async () => {
    const a = await makeUser(db, 'A', 1_000)
    const b = await makeUser(db, 'B')
    await db.tx((tx) => placeHold(tx, ACCT.cash(a), 700))
    expect(await getBalance(db, ACCT.cash(a))).toEqual({ balanceCents: 1_000, heldCents: 700, availableCents: 300 })
    await expect(transfer(a, b, 301)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
    await expect(db.tx((tx) => placeHold(tx, ACCT.cash(a), 301))).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
    await transfer(a, b, 300)
    await db.tx((tx) => releaseHold(tx, ACCT.cash(a), 700))
    expect((await getBalance(db, ACCT.cash(a))).availableCents).toBe(700)
  })

  it('posts an idempotent request only once', async () => {
    const a = await makeUser(db, 'A', 1_000)
    const b = await makeUser(db, 'B')
    const first = await transfer(a, b, 400, 'key-1')
    const again = await transfer(a, b, 400, 'key-1')
    expect(again).toMatchObject({ id: first.id, replayed: true })
    expect((await getBalance(db, ACCT.cash(b))).balanceCents).toBe(400)

    await db.tx((tx) => depositPaper(tx, a, 500, T0, { idempotencyKey: 'dep-1' }))
    await db.tx((tx) => depositPaper(tx, a, 500, T0, { idempotencyKey: 'dep-1' }))
    expect((await getBalance(db, ACCT.cash(a))).balanceCents).toBe(1_100)
  })

  it('rolls the whole transaction back when a later step fails', async () => {
    const a = await makeUser(db, 'A', 1_000)
    const b = await makeUser(db, 'B')
    await expect(
      db.tx(async (tx) => {
        await postEntry(tx, {
          kind: 'test_transfer',
          simTime: T0,
          lines: [
            { accountId: ACCT.cash(a), amountCents: -600 },
            { accountId: ACCT.cash(b), amountCents: 600 },
          ],
        })
        throw new Error('later step failed')
      }),
    ).rejects.toThrow('later step failed')
    expect((await getBalance(db, ACCT.cash(a))).balanceCents).toBe(1_000)
    expect((await getBalance(db, ACCT.cash(b))).balanceCents).toBe(0)
  })
})
