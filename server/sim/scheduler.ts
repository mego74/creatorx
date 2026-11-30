/**
 * Drives the market calendar. Once a second it checks the market clock, rolls
 * the day (and closes the month) when the date has changed, and lets the bots
 * act. All real work goes through the exchange, so it is serialised with
 * everything users do.
 *
 * Two things are kept separate on purpose:
 *   - the clock: what time it is, derived from the wall clock;
 *   - the calendar: the last market day that has actually been processed,
 *     stored in the database in the same transaction as the roll itself.
 * The calendar is the source of truth. A restart resumes from it, and the
 * clock is never allowed to run far ahead of it.
 */
import { addDays, DAY_MS, dayKey, dayStart, periodOfDay } from '../../shared/time'
import type { Config } from '../config'
import type { EngineCtx } from '../domain/context'
import { approveOffering, setOfferingStatus, settleOffering } from '../domain/offerings'
import { reconcileAndRecord, type ReconcileResult } from '../domain/reconcile'
import type { Exchange } from '../exchange'
import type { SimClock } from '../lib/clock'
import { log } from '../logger'
import { closeMonth, dueOfferings, getState, type MonthClose, openDay, setState, snapshotPortfolios } from './calendar'
import type { MarketSim } from './market'

const TICK_MS = 1000
/** A gap this long between ticks means the process was not running (suspended laptop, frozen VM). */
const STALL_MS = 5000
/** On the accelerated clock the calendar may trail the clock by at most this many days. */
const MAX_LEAD_DAYS = 3
/** In real time a long outage is caught up a month per tick, each day judged as of that day. */
const REALTIME_ROLLS_PER_TICK = 31
const RECONCILE_EVERY_DAYS = 5
const PRUNE_EVERY_DAYS = 15

export class Scheduler {
  private timer: NodeJS.Timeout | null = null
  private busy = false
  private lastDay: string
  private lastTickAt = Date.now()
  private days = 0
  lastReconcile: (ReconcileResult & { ranAt: string }) | null = null

  /**
   * @param startDay the last market day already processed (from the database);
   *   on a first boot, the clock's own day.
   */
  constructor(
    private readonly ex: Exchange,
    private readonly clock: SimClock,
    private readonly sim: MarketSim | null,
    private readonly config: Config,
    startDay?: string,
  ) {
    this.lastDay = startDay ?? dayKey(clock.now())
  }

  /** The last market day that has been fully processed. */
  get calendarDay(): string {
    return this.lastDay
  }

  /** How many days this scheduler has rolled itself since it started. */
  get daysRolled(): number {
    return this.days
  }

  start(): void {
    this.lastTickAt = Date.now()
    this.timer = setInterval(() => void this.tick(), TICK_MS)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** True while a tick is running (used to drain cleanly on shutdown). */
  get running(): boolean {
    return this.busy
  }

  async tick(realNow: number = Date.now()): Promise<void> {
    if (this.busy) return
    if (this.clock.isPaused) {
      this.lastTickAt = realNow
      return
    }
    this.busy = true
    try {
      const accelerated = this.config.sim.enabled
      if (accelerated) {
        // If the process was suspended, the wall clock moved but nobody could trade:
        // on an accelerated clock that would otherwise be weeks of market time.
        const gap = realNow - this.lastTickAt
        if (gap > STALL_MS) {
          this.clock.skip(gap - TICK_MS)
          log.warn('the process was stalled; market time was held', { stalledMs: gap })
        }
        // Whatever the cause, never let the clock run away from the calendar.
        const limit = dayStart(addDays(this.lastDay, MAX_LEAD_DAYS + 1)).getTime()
        if (this.clock.now().getTime() >= limit) {
          this.clock.jumpTo(new Date(limit - 1000))
          log.warn('market clock was ahead of the calendar; held back', { calendar: this.lastDay })
        }
      }
      this.lastTickAt = realNow

      const today = dayKey(this.clock.now())
      const cap = accelerated ? MAX_LEAD_DAYS : REALTIME_ROLLS_PER_TICK
      for (let rolled = 0; this.lastDay < today && rolled < cap; rolled++) {
        await this.rollDay(addDays(this.lastDay, 1))
      }
      // The bots trade the present; they wait while the calendar is catching up.
      if (this.sim && this.lastDay >= today) await this.sim.tick()
    } catch (err) {
      log.error('scheduler tick failed', { error: err instanceof Error ? (err.stack ?? err.message) : String(err) })
    } finally {
      this.busy = false
    }
  }

  async reconcileNow(): Promise<ReconcileResult & { ranAt: string }> {
    const result = await this.ex.exec((tx) => reconcileAndRecord(tx, this.clock.now()))
    this.lastReconcile = { ...result, ranAt: new Date().toISOString() }
    if (!result.ok) {
      log.error('RECONCILIATION FAILED', { failed: result.checks.filter((c) => !c.ok) })
    }
    return this.lastReconcile
  }

  /**
   * Process the start of `day`. One transaction: either the whole roll
   * happens — yesterday's snapshot, the month-end close if the month changed,
   * the new day's candles, due offerings, and the calendar position itself —
   * or none of it does and the next tick tries again.
   */
  private async rollDay(day: string): Promise<void> {
    const prev = this.lastDay
    const newMonth = periodOfDay(day) !== periodOfDay(prev)

    // Everything decided in this roll is judged as of the day being opened,
    // not as of a clock that may be a little (or, after an outage, a lot) ahead.
    const open = dayStart(day).getTime()
    const asOf = new Date(Math.min(Math.max(this.clock.now().getTime(), open), open + DAY_MS - 1))
    const ctx: EngineCtx = { config: this.config, clock: { now: () => asOf } }

    let closed: MonthClose | null = null
    let truth: string | null = null
    await this.ex.exec(async (tx, fx) => {
      // The calendar in the database is the truth; what this object remembers is a copy of it.
      // If they differ, nothing is rolled: the stored position is adopted and the next roll starts
      // from there. That covers a second instance having rolled this day already (only one of
      // them does it), and a scheduler that somehow believes it is further on than it is (the
      // days in between are processed, not skipped). The check is safe because every command
      // holds the database's command lock.
      const stored = await getState<{ lastDay: string }>(tx, 'calendar')
      if (stored && stored.lastDay !== prev) {
        truth = stored.lastDay
        return
      }
      await snapshotPortfolios(tx, prev)
      if (newMonth) closed = await closeMonth(tx, ctx, periodOfDay(prev), this.config.sim.seed, fx)
      await openDay(tx, day)

      const due = await dueOfferings(tx, asOf)
      for (const id of due.open) await setOfferingStatus(tx, ctx, id, 'live', fx)
      for (const id of due.settle) {
        const outcome = await settleOffering(tx, ctx, id, fx)
        log.info('offering settled', { id, outcome, day })
      }
      if (this.config.demoMode) {
        // In the demo a new application is reviewed automatically after a market day.
        const pending = await tx.query<{ id: string }>(
          `SELECT id FROM offerings WHERE status = 'in_review' AND opens_at <= $1`,
          [asOf],
        )
        for (const { id } of pending) {
          await approveOffering(tx, ctx, id, fx, 'Approved by automated demo review.')
        }
      }
      if (this.sim) await this.sim.persist(tx)
      await setState(tx, 'calendar', { lastDay: day })
      await setState(tx, 'clock', { simTime: this.clock.now().toISOString() })
    })

    const adopted = truth as string | null
    if (adopted) {
      log.warn('the scheduler and the stored calendar disagreed; the stored calendar wins', { had: prev, stored: adopted })
      this.lastDay = adopted
      return
    }
    this.lastDay = day
    this.days++
    const month = closed as MonthClose | null
    if (month) {
      this.sim?.applyShocks(month.shocks)
      const paid = month.distributions.reduce((a, d) => a + d.poolCents, 0)
      log.info('month closed', {
        period: month.period,
        reports: month.reports,
        payouts: month.distributions.length,
        paid: `$${(paid / 100).toFixed(2)}`,
      })
    }
    this.ex.bus.clock(this.clock.state())
    if (this.days % RECONCILE_EVERY_DAYS === 0) await this.reconcileNow()
    if (this.sim && this.days % PRUNE_EVERY_DAYS === 0) await this.sim.prune()
  }
}
