import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { testConfig } from '../server/config'
import { Effects } from '../server/domain/context'
import { ACCT, getBalance } from '../server/domain/ledger'
import { settleOffering } from '../server/domain/offerings'
import { startPlatform, type Platform } from '../server/platform'
import { closeMonth, dueOfferings, openDay, snapshotPortfolios } from '../server/sim/calendar'

/**
 * The market calendar against a freshly seeded world: what a month-end close
 * and a day roll actually do, and that doing them twice changes nothing.
 */

const SEED = 23
let p: Platform

beforeAll(async () => {
  p = await startPlatform(testConfig({ sim: { enabled: true, secondsPerDay: 8, autoPause: false, seed: SEED } }), {
    now: new Date('2026-11-30T15:00:00Z'),
    start: false,
  })
})
afterAll(async () => {
  const books = await p.scheduler.reconcileNow()
  expect(books.checks.filter((c) => !c.ok)).toEqual([])
  await p.stop()
})

describe('month-end close', () => {
  it('reports revenue, pays every trading contract, and is idempotent', async () => {
    const demoCash = async () => (await getBalance(p.db, ACCT.cash(p.house.demo))).balanceCents
    const before = await demoCash()
    const holdings = (
      await p.db.query(
        `SELECT COUNT(*) AS n FROM positions po JOIN securities s ON s.id = po.security_id
         WHERE po.user_id = $1 AND po.quantity > 0 AND s.status = 'trading'`,
        [p.house.demo],
      )
    )[0].n as number

    const fx = new Effects()
    const closed = await p.db.tx((tx) => closeMonth(tx, p.ex.ctx, '2026-11', SEED, fx))
    expect(closed.reports).toBe(18)
    expect(closed.distributions).toHaveLength(12)
    for (const d of closed.distributions) {
      expect(d.poolCents).toBeGreaterThan(0)
      expect(d.poolCents).toBeLessThan(d.eligibleCents)
      expect(d.matured).toBe(false)
    }
    expect(fx.marketChanged).toBe(true)

    // The demo investor is paid on every holding, and told about each.
    const received = (await demoCash()) - before
    expect(received).toBeGreaterThan(10_000)
    expect(fx.notifications.filter((n) => n.userId === p.house.demo && n.type === 'payout')).toHaveLength(holdings)
    const recorded = (
      await p.db.query(
        `SELECT COALESCE(SUM(dp.amount_cents), 0)::bigint AS s FROM distribution_payouts dp
         JOIN distributions d ON d.id = dp.distribution_id WHERE dp.user_id = $1 AND d.period = '2026-11'`,
        [p.house.demo],
      )
    )[0].s
    expect(recorded).toBe(received)

    // Revenue is only routed through the platform for creators with a contract in force.
    const unlisted = await p.db.query(
      `SELECT a.balance_cents FROM accounts a
       JOIN creators c ON a.id = 'creator:' || c.id || ':earnings'
       WHERE NOT EXISTS (SELECT 1 FROM securities s WHERE s.creator_id = c.id AND s.status = 'trading')`,
    )
    expect(unlisted.length).toBe(6)
    for (const row of unlisted) expect(row.balance_cents).toBe(0)

    // Every security was revalued from the new report.
    const stale = await p.db.query(
      `SELECT ticker FROM securities WHERE status IN ('trading', 'offering') AND valuation->>'asOf' <> '2026-11'`,
    )
    expect(stale).toEqual([])

    // Closing the same month again does nothing.
    const again = await p.db.tx((tx) => closeMonth(tx, p.ex.ctx, '2026-11', SEED, new Effects()))
    expect(again.reports).toBe(0)
    expect(again.distributions).toEqual([])
    expect(await demoCash()).toBe(before + received)
  })

  it('is deterministic: the same world seed reports the same revenue', async () => {
    const other = await startPlatform(testConfig({ sim: { enabled: true, secondsPerDay: 8, autoPause: false, seed: SEED } }), {
      now: new Date('2026-11-30T15:00:00Z'),
      start: false,
    })
    try {
      await other.db.tx((tx) => closeMonth(tx, other.ex.ctx, '2026-11', SEED, new Effects()))
      const totals = (db: Platform['db']) =>
        db.query(
          `SELECT c.slug, r.total_cents FROM revenue_reports r JOIN creators c ON c.id = r.creator_id
           WHERE r.period = '2026-11' ORDER BY c.slug`,
        )
      expect(await totals(other.db)).toEqual(await totals(p.db))
    } finally {
      await other.stop()
    }
  })
})

describe('day roll', () => {
  it('opens a candle for every trading security and carries the close forward', async () => {
    await p.db.tx((tx) => openDay(tx, '2026-12-01'))
    await p.db.tx((tx) => openDay(tx, '2026-12-01')) // a repeat is harmless
    const rows = await p.db.query(
      `SELECT s.last_price_cents, s.prev_close_cents, k.open_cents, k.close_cents, k.volume
       FROM securities s JOIN candles k ON k.security_id = s.id AND k.day = '2026-12-01' WHERE s.status = 'trading'`,
    )
    expect(rows).toHaveLength(12)
    for (const r of rows) {
      expect(r.prev_close_cents).toBe(r.last_price_cents)
      expect(r.open_cents).toBe(r.last_price_cents)
      expect(r.volume).toBe(0)
    }
  })

  it('snapshots people, not bots', async () => {
    await snapshotPortfolios(p.db, '2026-12-01')
    const rows = await p.db.query(
      `SELECT u.role, ps.equity_cents, ps.cash_cents FROM portfolio_snapshots ps JOIN users u ON u.id = ps.user_id
       WHERE ps.day = '2026-12-01'`,
    )
    expect(rows.length).toBeGreaterThanOrEqual(2)
    expect(rows.every((r) => r.role !== 'bot')).toBe(true)
    const demo = (await p.db.query(`SELECT equity_cents, cash_cents FROM portfolio_snapshots WHERE user_id = $1 AND day = '2026-12-01'`, [p.house.demo]))[0]
    expect(demo.equity_cents).toBeGreaterThan(demo.cash_cents)
  })

  it('finds offerings that are due and settles them: under the minimum means a full refund', async () => {
    expect((await dueOfferings(p.db, new Date('2026-11-30T15:00:00Z'))).settle).toEqual([])
    const due = await dueOfferings(p.db, new Date('2026-12-09T00:00:00Z'))
    expect(due.settle).toHaveLength(1) // only the overpriced one has reached its close
    const id = due.settle[0]
    const subscribers = await p.db.query<{ user_id: string; amount: number }>(
      `SELECT user_id, SUM(amount_cents)::bigint AS amount FROM subscriptions WHERE offering_id = $1 GROUP BY user_id`,
      [id],
    )
    const balances = async () => Promise.all(subscribers.map(async (s) => (await getBalance(p.db, ACCT.cash(s.user_id))).balanceCents))
    const before = await balances()

    expect(await p.ex.exec((tx, fx) => settleOffering(tx, p.ex.ctx, id, fx))).toBe('failed')
    const after = await balances()
    subscribers.forEach((s, i) => expect(after[i] - before[i]).toBe(s.amount))
    expect((await getBalance(p.db, ACCT.escrow(id))).balanceCents).toBe(0)
    expect((await p.db.query(`SELECT s.status FROM offerings o JOIN securities s ON s.id = o.security_id WHERE o.id = $1`, [id]))[0].status).toBe('cancelled')

    const upcoming = await dueOfferings(p.db, new Date('2027-02-01T00:00:00Z'))
    expect(upcoming.open).toHaveLength(3)
  })
})
