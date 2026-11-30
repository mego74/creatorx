/**
 * Drives the market calendar. Once a second it checks the market clock, rolls
 * the day (and closes the month) when the date has changed, and lets the bots
 * act. All real work goes through the exchange, so it is serialised with
 * everything users do.
 */
import { addDays, dayKey, dayStart, periodOfDay } from '../../shared/time'
import type { Config } from '../config'
import { approveOffering, setOfferingStatus, settleOffering } from '../domain/offerings'
import { reconcileAndRecord, type ReconcileResult } from '../domain/reconcile'
import type { Exchange } from '../exchange'
import type { SimClock } from '../lib/clock'
import { log } from '../logger'
import { closeMonth, dueOfferings, openDay, setState, snapshotPortfolios } from './calendar'
import type { MarketSim } from './market'

const TICK_MS = 1000
const MAX_CATCHUP_DAYS = 45
const RECONCILE_EVERY_DAYS = 5
const PRUNE_EVERY_DAYS = 15

export class Scheduler {
  private timer: NodeJS.Timeout | null = null
  private busy = false
  private lastDay: string
  private days = 0
  lastReconcile: (ReconcileResult & { ranAt: string }) | null = null

  constructor(
    private readonly ex: Exchange,
    private readonly clock: SimClock,
    private readonly sim: MarketSim | null,
    private readonly config: Config,
  ) {
    this.lastDay = dayKey(clock.now())
  }

  start(): void {
    this.lastDay = dayKey(this.clock.now())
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

  async tick(): Promise<void> {
    if (this.busy || this.clock.isPaused) return
    this.busy = true
    try {
      let rolled = 0
      while (this.lastDay < dayKey(this.clock.now()) && rolled < MAX_CATCHUP_DAYS) {
        await this.rollDay(addDays(this.lastDay, 1))
        rolled++
      }
      if (this.lastDay < dayKey(this.clock.now())) {
        // The clock is set faster than the calendar can be processed: hold it at the calendar.
        log.warn('market clock is outrunning the calendar; holding it back', { day: this.lastDay })
        this.clock.jumpTo(new Date(dayStart(this.lastDay).getTime() + 86_399_000))
      }
      if (this.sim) await this.sim.tick()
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

  private async rollDay(day: string): Promise<void> {
    const prev = this.lastDay
    const seed = this.config.sim.seed

    if (periodOfDay(day) !== periodOfDay(prev)) {
      const closed = await this.ex.exec((tx, fx) => closeMonth(tx, this.ex.ctx, periodOfDay(prev), seed, fx))
      this.sim?.applyShocks(closed.shocks)
      const paid = closed.distributions.reduce((a, d) => a + d.poolCents, 0)
      log.info('month closed', {
        period: closed.period,
        reports: closed.reports,
        payouts: closed.distributions.length,
        paid: `$${(paid / 100).toFixed(2)}`,
      })
    }

    await this.ex.exec(async (tx, fx) => {
      await snapshotPortfolios(tx, prev)
      await openDay(tx, day)
      const now = this.clock.now()
      const due = await dueOfferings(tx, now)
      for (const id of due.open) await setOfferingStatus(tx, this.ex.ctx, id, 'live', fx)
      for (const id of due.settle) {
        const outcome = await settleOffering(tx, this.ex.ctx, id, fx)
        log.info('offering settled', { id, outcome })
      }
      if (this.config.demoMode) {
        // In the demo a new application is reviewed automatically after a market day.
        const pending = await tx.query<{ id: string }>(
          `SELECT id FROM offerings WHERE status = 'in_review' AND opens_at <= $1`,
          [now],
        )
        for (const { id } of pending) {
          await approveOffering(tx, this.ex.ctx, id, fx, 'Approved by automated demo review.')
        }
      }
      if (this.sim) await this.sim.persist(tx)
      await setState(tx, 'clock', { simTime: now.toISOString() })
    })

    this.lastDay = day
    this.days++
    this.ex.bus.clock(this.clock.state())
    if (this.days % RECONCILE_EVERY_DAYS === 0) await this.reconcileNow()
    if (this.sim && this.days % PRUNE_EVERY_DAYS === 0) await this.sim.prune()
  }
}
