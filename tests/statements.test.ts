import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../server/db'
import { decideMonthlyStatement, statementsDue, submitMonthlyStatement } from '../server/domain/statements'
import { closeMonth } from '../server/sim/calendar'
import { bookViolations, cashOf, freshDb, fx, makeSecurity, makeUser, testCtx } from './helpers'

/**
 * After listing, a real creator's revenue is whatever they state and staff
 * confirm, month by month. Nothing is invented, and nothing is paid on a
 * figure nobody has confirmed.
 */

let db: Db
const february = testCtx(new Date('2026-02-03T12:00:00Z'))
const march = testCtx(new Date('2026-03-05T12:00:00Z'))

beforeAll(async () => {
  db = await freshDb()
})
afterAll(async () => {
  expect(await bookViolations(db)).toEqual([])
  await db.close()
})

/** A real creator with a contract already trading: 10% of all revenue, 1,000 shares, held 600 / 400. */
async function listed() {
  const owner = await makeUser(db, 'Creator')
  const staff = await makeUser(db, 'Reviewer', 0, 'admin')
  const [a, b] = [await makeUser(db, 'A'), await makeUser(db, 'B')]
  const sec = await makeSecurity(db, { holders: { [a]: 600, [b]: 400 }, startPeriod: '2026-01', endPeriod: '2026-12' })
  await db.query(`UPDATE creators SET revenue_source = 'statements', owner_user_id = $2 WHERE id = $1`, [sec.creatorId, owner])
  return { owner, staff, a, b, sec }
}
const figures = (period: string, over: Partial<{ ads: number; sponsors: number; merch: number; memberships: number }> = {}) => ({
  period,
  ads: 1_000_000,
  sponsors: 500_000,
  merch: 0,
  memberships: 0,
  evidence: 'Viewer access to YouTube Studio; January bank statement in the shared folder.',
  ...over,
})
const count = async (sql: string, params: unknown[]) => (await db.query(sql, params))[0].n as number

describe('a month end, for a real creator', () => {
  it('invents no revenue for them and does not fail because they have stated none yet', async () => {
    const { sec, owner } = await listed()
    const effects = fx()
    const closed = await db.tx((tx) => closeMonth(tx, february, '2026-01', 7, effects))
    // The creator is told, once, that the month is theirs to state.
    expect(effects.notifications.filter((n) => n.userId === owner).map((n) => n.type)).toEqual(['statement_due'])
    expect(closed.distributions.filter((d) => d.securityId === sec.id)).toEqual([])
    expect(await count('SELECT COUNT(*) AS n FROM revenue_reports WHERE creator_id = $1', [sec.creatorId])).toBe(0)
    expect(await count('SELECT COUNT(*) AS n FROM distributions WHERE security_id = $1', [sec.id])).toBe(0)
    // The month is now owed a statement.
    expect((await statementsDue(db, february.clock.now())).filter((d) => d.creatorId === sec.creatorId)).toEqual([
      { creatorId: sec.creatorId, ticker: sec.ticker, period: '2026-01', status: 'due', note: null },
    ])
  })
})

describe('a monthly statement', () => {
  it('pays nobody until staff confirm it, then records, collects and pays in one go', async () => {
    const { owner, staff, a, b, sec } = await listed()
    const stranger = await makeUser(db, 'Stranger')

    // Not by somebody else, and not for a month that is still running.
    await expect(db.tx((tx) => submitMonthlyStatement(tx, february, sec.creatorId, stranger, figures('2026-01')))).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(db.tx((tx) => submitMonthlyStatement(tx, february, sec.creatorId, owner, figures('2026-02')))).rejects.toMatchObject({ code: 'MONTH_NOT_OVER' })

    await db.tx((tx) => submitMonthlyStatement(tx, february, sec.creatorId, owner, figures('2026-01')))
    expect((await statementsDue(db, february.clock.now())).find((d) => d.creatorId === sec.creatorId)).toMatchObject({ period: '2026-01', status: 'submitted' })
    expect(await count('SELECT COUNT(*) AS n FROM revenue_reports WHERE creator_id = $1', [sec.creatorId])).toBe(0)
    expect((await cashOf(db, a)).balance).toBe(0)

    const paid = await db.tx((tx) =>
      decideMonthlyStatement(tx, february, sec.creatorId, '2026-01', staff, { verified: true, method: 'documents', note: 'Matches the bank statement.' }, fx()),
    )
    // 10% of $15,000 = $1,500, split 600 / 400.
    expect(paid.map((d) => d.poolCents)).toEqual([150_000])
    expect([(await cashOf(db, a)).balance, (await cashOf(db, b)).balance]).toEqual([90_000, 60_000])
    const report = (await db.query('SELECT total_cents FROM revenue_reports WHERE creator_id = $1 AND period = $2', [sec.creatorId, '2026-01']))[0]
    expect(report.total_cents).toBe(1_500_000)
    // The revenue came in through the collection account, and the pool went out of it.
    expect((await db.query(`SELECT balance_cents FROM accounts WHERE id = $1`, [`creator:${sec.creatorId}:earnings`]))[0].balance_cents).toBe(1_500_000 - 150_000)
    expect((await statementsDue(db, february.clock.now())).filter((d) => d.creatorId === sec.creatorId)).toEqual([])

    await expect(
      db.tx((tx) => decideMonthlyStatement(tx, february, sec.creatorId, '2026-01', staff, { verified: true, method: 'documents' }, fx())),
    ).rejects.toMatchObject({ code: 'NOTHING_TO_CONFIRM' })
  })

  it('is confirmed in order: a later month waits for the earlier one', async () => {
    const { owner, staff, a, sec } = await listed()
    await db.tx((tx) => submitMonthlyStatement(tx, march, sec.creatorId, owner, figures('2026-01')))
    await db.tx((tx) => submitMonthlyStatement(tx, march, sec.creatorId, owner, figures('2026-02', { ads: 2_000_000 })))
    const confirm = (period: string) =>
      db.tx((tx) => decideMonthlyStatement(tx, march, sec.creatorId, period, staff, { verified: true, method: 'platform_access' }, fx()))

    await expect(confirm('2026-02')).rejects.toMatchObject({ code: 'OUT_OF_ORDER' })
    expect((await cashOf(db, a)).balance).toBe(0)
    await confirm('2026-01')
    await confirm('2026-02')
    // January: 600/1000 of $1,500. February: 600/1000 of 10% of $25,000.
    expect((await cashOf(db, a)).balance).toBe(90_000 + 150_000)
  })

  it('can be sent back with a reason and corrected', async () => {
    const { owner, staff, a, sec } = await listed()
    await db.tx((tx) => submitMonthlyStatement(tx, february, sec.creatorId, owner, figures('2026-01')))
    await db.tx((tx) =>
      decideMonthlyStatement(tx, february, sec.creatorId, '2026-01', staff, { verified: false, method: 'documents', note: 'Sponsorship income is missing.' }, fx()),
    )
    expect((await statementsDue(db, february.clock.now())).find((d) => d.creatorId === sec.creatorId)).toMatchObject({
      status: 'rejected',
      note: 'Sponsorship income is missing.',
    })
    expect((await cashOf(db, a)).balance).toBe(0)

    await db.tx((tx) => submitMonthlyStatement(tx, february, sec.creatorId, owner, figures('2026-01', { sponsors: 900_000 })))
    await db.tx((tx) => decideMonthlyStatement(tx, february, sec.creatorId, '2026-01', staff, { verified: true, method: 'documents' }, fx()))
    expect((await cashOf(db, a)).balance).toBe(114_000) // 600/1000 of 10% of $19,000
  })

  it('is not something an invented creator files: their revenue is generated', async () => {
    const owner = await makeUser(db, 'Demo creator')
    const holder = await makeUser(db, 'Holder')
    const sec = await makeSecurity(db, { holders: { [holder]: 100 } })
    await db.query(`UPDATE creators SET owner_user_id = $2 WHERE id = $1`, [sec.creatorId, owner])
    await expect(db.tx((tx) => submitMonthlyStatement(tx, february, sec.creatorId, owner, figures('2026-01')))).rejects.toMatchObject({
      code: 'SIMULATED_CREATOR',
    })
  })
})
