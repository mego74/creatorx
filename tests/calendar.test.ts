import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { testConfig } from '../server/config'
import { openDb } from '../server/db'
import { Effects } from '../server/domain/context'
import { ACCT, getBalance } from '../server/domain/ledger'
import { approveOffering, settleOffering } from '../server/domain/offerings'
import { applyToList } from '../server/domain/studio'
import { createUser } from '../server/domain/users'
import { startPlatform, type Platform } from '../server/platform'
import { Scheduler } from '../server/sim/scheduler'
import { closeMonth, dueOfferings, openDay, snapshotPortfolios } from '../server/sim/calendar'
import { SimClock } from '../server/lib/clock'
import { addDays, dayKey, dayStart } from '../shared/time'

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

describe('scheduler', () => {
  const NOW = new Date('2026-11-30T15:00:00Z')
  const offeringStates = async (pl: Platform) =>
    Object.fromEntries(
      (
        await pl.db.query(
          `SELECT s.ticker, o.status FROM offerings o JOIN securities s ON s.id = o.security_id
           WHERE o.status <> 'funded' ORDER BY s.ticker`,
        )
      ).map((r) => [r.ticker as string, r.status as string]),
    )

  it('the clock can be told to forget time the process was not running', async () => {
    const start = new Date('2026-01-01T00:00:00Z')
    const clock = new SimClock(start, 8)
    clock.skip(10_000) // paused: nothing to forget
    expect(clock.now().getTime()).toBe(start.getTime())
    clock.resume()
    await new Promise((r) => setTimeout(r, 40))
    expect(clock.now().getTime() - start.getTime()).toBeGreaterThan(200_000) // 40 ms of real time is minutes of market time
    clock.skip(10_000) // never forgets more than actually elapsed
    expect(clock.now().getTime() - start.getTime()).toBeLessThan(120_000)
  })

  it('holds market time through a stall and never lets the clock run away from the calendar', async () => {
    const s = await startPlatform(testConfig({ sim: { enabled: true, secondsPerDay: 8, autoPause: false, seed: SEED } }), { now: NOW, start: false })
    try {
      const before = await offeringStates(s)
      expect(s.scheduler.calendarDay).toBe('2026-11-30')

      // 1. The clock is suddenly 75 days ahead (whatever the cause). It is pulled back, and only a few days roll.
      s.clock.jumpTo(new Date(NOW.getTime() + 75 * 86_400_000))
      await s.scheduler.tick()
      expect(s.scheduler.calendarDay).toBe('2026-12-03')
      // The clock keeps running during the tick, so it may already be into the next day, but no further.
      expect(dayKey(s.clock.now()) <= addDays(s.scheduler.calendarDay, 1)).toBe(true)
      // Nothing was settled or opened as of a date the calendar never reached.
      expect(await offeringStates(s)).toEqual(before)
      expect((await s.db.query(`SELECT COUNT(*) AS n FROM revenue_reports WHERE period = '2026-11'`))[0].n).toBe(18)
      expect((await s.db.query(`SELECT COUNT(*) AS n FROM revenue_reports WHERE period > '2026-11'`))[0].n).toBe(0)

      // 2. The process is suspended for ten minutes of wall-clock time: 75 market days at this speed.
      const day = s.scheduler.calendarDay
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date(Date.now() + 600_000))
      await s.scheduler.tick()
      vi.useRealTimers()
      expect(s.scheduler.calendarDay <= addDays(day, 1)).toBe(true)
      expect(await offeringStates(s)).toEqual(before)

      // 3. A second scheduler on the same database (another instance) is a day behind.
      //    It finds that day already rolled and adopts it instead of rolling it again.
      const rolled = s.scheduler.calendarDay
      s.clock.jumpTo(new Date(dayStart(rolled).getTime() + 60_000))
      const twin = new Scheduler(s.ex, s.clock, null, s.config, addDays(rolled, -1))
      await twin.tick()
      expect(twin.calendarDay).toBe(rolled)
      expect(twin.daysRolled).toBe(0)

      const books = await s.scheduler.reconcileNow()
      expect(books.checks.filter((c) => !c.ok)).toEqual([])
    } finally {
      vi.useRealTimers()
      await s.stop()
    }
  })

  it('resumes from the stored calendar position, so a midnight crossed just before a stop is not lost', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'creatorx-test-'))
    const config = testConfig({ dataDir: dir, sim: { enabled: false, secondsPerDay: 8, autoPause: false, seed: SEED } })
    try {
      const first = await startPlatform(config, { now: NOW, start: false })
      // While it is running, nothing else may open the same data directory.
      await expect(openDb({ dataDir: dir })).rejects.toThrow(/already using the database/)
      first.clock.jumpTo(new Date('2027-01-31T12:00:00Z'))
      await first.scheduler.tick() // in real time an outage is caught up a month per tick
      await first.scheduler.tick()
      expect(first.scheduler.calendarDay).toBe('2027-01-31')
      // The clock crosses midnight after the last tick, and the process stops before the next one.
      first.clock.jumpTo(new Date('2027-02-01T01:00:00Z'))
      await first.stop()

      const second = await startPlatform(config, { start: false })
      try {
        expect(dayKey(second.clock.now())).toBe('2027-02-01')
        expect(second.scheduler.calendarDay).toBe('2027-01-31') // not the clock's day
        await second.scheduler.tick()
        expect(second.scheduler.calendarDay).toBe('2027-02-01')
        const january = await second.db.query(
          `SELECT (SELECT COUNT(*) FROM revenue_reports WHERE period = '2027-01') AS reports,
                  (SELECT COUNT(*) FROM distributions WHERE period = '2027-01') AS payouts,
                  (SELECT COUNT(*) FROM portfolio_snapshots WHERE day = '2027-01-31') AS snapshots`,
        )
        expect(january[0].reports).toBe(18)
        expect(january[0].payouts).toBeGreaterThanOrEqual(12)
        expect(january[0].snapshots).toBeGreaterThan(0)
        const books = await second.scheduler.reconcileNow()
        expect(books.checks.filter((c) => !c.ok)).toEqual([])
      } finally {
        await second.stop()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('news', () => {
  it('says nothing about a creator whose application is still in review', async () => {
    const owner = await p.ex.exec((tx) => createUser(tx, { displayName: 'Applicant' }))
    const applied = await p.ex.exec((tx, fx) =>
      applyToList(
        tx,
        p.ex.ctx,
        owner.id,
        {
          name: 'Quiet Workshop',
          handle: 'quietworkshop',
          category: 'Art & Design',
          tagline: 'Hand tools only.',
          bio: 'A woodworker filming long, quiet builds from rough board to finished piece.',
          subscribers: 90_000,
          monthlyRevenueCents: 1_500_000,
          growthAnnualBps: 2500,
          mix: { ads: 50, sponsors: 30, merch: 10, memberships: 10 },
          eligibleSources: ['ads', 'sponsors'],
          ticker: 'QUIT',
          revenueShareBps: 1000,
          termMonths: 36,
          raiseCents: 5_000_000,
          useOfFunds: 'A second camera and a year of workshop rent.',
        },
        SEED,
        fx,
      ),
    )
    const creator = (await p.db.query(`SELECT id FROM creators WHERE owner_user_id = $1`, [owner.id]))[0].id as string
    // Arrange for the coming month to be newsworthy: the audience is about to pass a round number.
    const justUnder = (subscribers: number) =>
      p.db.query(
        `UPDATE creators SET sim_state = jsonb_set(sim_state, '{subscribers}', $2::jsonb),
                             sim_params = sim_params || '{"growthAnnual": 3, "viralProb": 0, "slumpProb": 0}'::jsonb
         WHERE id = $1`,
        [creator, String(subscribers)],
      )
    const about = (fx: Effects) => fx.events.filter((e) => e.creatorId === creator).map((e) => e.type)
    const stored = async () => (await p.db.query(`SELECT COUNT(*) AS n FROM market_events WHERE creator_id = $1`, [creator]))[0].n

    await justUnder(99_500)
    const december = new Effects()
    await p.db.tx((tx) => closeMonth(tx, p.ex.ctx, '2026-12', SEED, december))
    // The month is on its record…
    const report = await p.db.query(`SELECT subscribers FROM revenue_reports WHERE creator_id = $1 AND period = '2026-12'`, [creator])
    expect(report[0].subscribers).toBeGreaterThan(100_000)
    // …but nothing was published or stored about it.
    expect(about(december)).toEqual([])
    expect(await stored()).toBe(0)

    // Once the offering is approved the creator is public, and the same kind of month makes the news.
    await p.ex.exec((tx, fx) => approveOffering(tx, p.ex.ctx, applied.offeringId, fx))
    await justUnder(249_000)
    const january = new Effects()
    await p.db.tx((tx) => closeMonth(tx, p.ex.ctx, '2027-01', SEED, january))
    expect(about(january)).toContain('milestone')
    expect(await stored()).toBeGreaterThan(0)
  })
})
