import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { testConfig } from '../server/config'
import { openDb } from '../server/db'
import { Effects } from '../server/domain/context'
import { ACCT, getBalance } from '../server/domain/ledger'
import { fail } from '../server/errors'
import type { Exchange } from '../server/exchange'
import { approveOffering, settleOffering } from '../server/domain/offerings'
import { applyToList } from '../server/domain/studio'
import { createUser } from '../server/domain/users'
import { startPlatform, type Platform } from '../server/platform'
import { loadEquityHistory } from '../server/queries/portfolio'
import { Scheduler } from '../server/sim/scheduler'
import { closeMonth, dueOfferings, getState, openDay, setState, snapshotPortfolios } from '../server/sim/calendar'
import { MarketSim } from '../server/sim/market'
import { SimClock } from '../server/lib/clock'
import { addDays, dayKey, dayStart } from '../shared/time'
import { passSimulatedChecks } from './helpers'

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

  it('stores a snapshot only when the value changed, and fills the gaps when read', async () => {
    // Two more days close with nothing happening: no account gets a new row.
    await snapshotPortfolios(p.db, '2026-12-02')
    await snapshotPortfolios(p.db, '2026-12-03')
    const quiet = await p.db.query(`SELECT COUNT(*) AS n FROM portfolio_snapshots WHERE day IN ('2026-12-02', '2026-12-03')`)
    expect(quiet[0].n).toBe(0)

    // The chart still has a point for every day the calendar has closed.
    const calendar = await getState(p.db, 'calendar')
    await setState(p.db, 'calendar', { lastDay: '2026-12-04' })
    try {
      const history = await loadEquityHistory(p.db, new Date('2026-12-04T10:00:00Z'), p.house.demo, '1M')
      const tail = history.slice(-4)
      expect(tail.map((h) => h.day)).toEqual(['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'])
      expect(tail[2].equityCents).toBe(tail[1].equityCents)
      expect(tail[3].equityCents).toBe(tail[1].equityCents)
      // Thirty days back from the 4th, up to the last closed day: every day present exactly once.
      expect(history).toHaveLength(30)
      expect(history[0].day).toBe('2026-11-04')
      history.forEach((h, i) => expect(h.day).toBe(addDays('2026-11-04', i)))
    } finally {
      await setState(p.db, 'calendar', calendar)
    }

    // A day on which something did change is stored again.
    await p.ex.exec(async (tx) => (await import('../server/domain/users')).depositPaper(tx, p.house.demo, 12_345, new Date()))
    await snapshotPortfolios(p.db, '2026-12-04')
    const changed = await p.db.query(`SELECT user_id FROM portfolio_snapshots WHERE day = '2026-12-04'`)
    expect(changed.map((r) => r.user_id)).toEqual([p.house.demo])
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

      // 4. A scheduler that believes the calendar is further on than the database says goes back
      //    to the database's position: the days in between are processed, not skipped.
      const hasty = new Scheduler(s.ex, s.clock, null, s.config, addDays(rolled, 5))
      s.clock.jumpTo(new Date(dayStart(addDays(rolled, 6)).getTime() + 60_000))
      await hasty.tick()
      expect(hasty.calendarDay).toBe(addDays(rolled, 2)) // one step to adopt the stored day, then two real rolls
      expect(hasty.daysRolled).toBe(2)
      const opened = await s.db.query(`SELECT day, COUNT(*) AS n FROM candles WHERE day > $1 GROUP BY day ORDER BY day`, [rolled])
      expect(opened).toEqual([
        { day: addDays(rolled, 1), n: 12 },
        { day: addDays(rolled, 2), n: 12 },
      ])

      const books = await s.scheduler.reconcileNow()
      expect(books.checks.filter((c) => !c.ok)).toEqual([])
    } finally {
      vi.useRealTimers()
      await s.stop()
    }
  })

  it('after a crash, resumes the clock from the last thing that happened rather than the last save', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'creatorx-test-'))
    const config = testConfig({ dataDir: dir, sim: { enabled: true, secondsPerDay: 8, autoPause: false, seed: SEED } })
    try {
      const first = await startPlatform(config, { now: NOW, start: false })
      // Six market hours on, money moves. Then the process dies: no clean stop, so the clock is never saved.
      const later = new Date(NOW.getTime() + 6 * 3_600_000)
      first.clock.jumpTo(later)
      const { depositPaper } = await import('../server/domain/users')
      await first.ex.exec((tx) => depositPaper(tx, first.house.demo, 5_000, first.clock.now()))
      const stamped = (await first.db.query(`SELECT sim_time FROM journal_entries ORDER BY seq DESC LIMIT 1`))[0].sim_time as Date
      expect(stamped.getTime()).toBeGreaterThanOrEqual(later.getTime())
      first.scheduler.stop()
      first.bus.close()
      await first.db.close()

      const second = await startPlatform(config, { start: false })
      try {
        // Not 15:00, where the clock was last saved: no new entry may be stamped earlier than an existing one.
        expect(second.clock.now().getTime()).toBeGreaterThanOrEqual(stamped.getTime())
        expect(second.scheduler.calendarDay).toBe('2026-11-30')
      } finally {
        await second.stop()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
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
                  (SELECT COUNT(*) FROM distributions WHERE period = '2027-01') AS payouts`,
        )
        expect(january[0].reports).toBe(18)
        expect(january[0].payouts).toBeGreaterThanOrEqual(12)
        // The last day of January was closed too: the equity history runs right up to it.
        const history = await loadEquityHistory(second.db, second.clock.now(), second.house.demo, '1M')
        expect(history.at(-1)?.day).toBe('2027-01-31')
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
        { worldSeed: SEED, simulated: true },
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
    await p.ex.exec(async (tx, fx) => {
      await passSimulatedChecks(tx, p.ex.ctx, { offeringId: applied.offeringId, owner: owner.id })
      await approveOffering(tx, p.ex.ctx, applied.offeringId, fx)
    })
    await justUnder(249_000)
    const january = new Effects()
    await p.db.tx((tx) => closeMonth(tx, p.ex.ctx, '2027-01', SEED, january))
    expect(about(january)).toContain('milestone')
    expect(await stored()).toBeGreaterThan(0)
  })
})

describe('market bots', () => {
  it('carry on when one of the market maker’s requotes is refused', async () => {
    // An exchange that turns down the next `refuse` commands, the way it would if the maker ran short of cash.
    let refuse = 0
    const flaky: Exchange = Object.create(p.ex)
    flaky.exec = ((command: Parameters<Exchange['exec']>[0]) =>
      refuse-- > 0 ? Promise.reject(fail.insufficientFunds()) : p.ex.exec(command)) as Exchange['exec']
    const sim = new MarketSim(flaky, p.house, SEED)
    await sim.start()
    await new Promise((r) => setTimeout(r, 25)) // a little market time has to pass for the bots to act

    // Four requotes are due on the first tick. The first is refused; the tick must still finish,
    // and the refused one is not counted as done.
    refuse = 1
    await sim.tick()
    expect(sim.stats.requotes).toBe(3)

    await new Promise((r) => setTimeout(r, 25))
    await sim.tick()
    expect(sim.stats.requotes).toBe(7)
  })
})
