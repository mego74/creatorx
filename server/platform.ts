/** Boots everything except the HTTP layer: database, market clock, exchange, bots and scheduler. */
import { Bus } from './bus'
import type { Config } from './config'
import { openDb, type Db } from './db'
import { migrate } from './db/schema'
import { Exchange } from './exchange'
import { SimClock } from './lib/clock'
import { log } from './logger'
import { getState, setState } from './sim/calendar'
import { MarketSim } from './sim/market'
import { Scheduler } from './sim/scheduler'
import { seedWorld, type House } from './sim/seed'

const IDLE_PAUSE_MS = 45_000
const REAL_TIME = 86_400

export interface Platform {
  config: Config
  db: Db
  clock: SimClock
  bus: Bus
  ex: Exchange
  sim: MarketSim | null
  scheduler: Scheduler
  house: House
  /** Pause or resume the market by hand (overrides the idle auto-pause). */
  setPaused(paused: boolean): void
  setSecondsPerDay(seconds: number): void
  stop(): Promise<void>
}

export async function startPlatform(config: Config, opts: { now?: Date; start?: boolean } = {}): Promise<Platform> {
  const db = await openDb(config)
  if (config.env === 'production' && db.kind === 'embedded') {
    log.warn('running on the embedded database: fine for a demo, but it is not safe against power loss. Set DATABASE_URL for anything that matters.')
  }
  const applied = await migrate(db)
  if (applied.length > 0) log.info('database migrated', { applied })

  let house = await getState<House>(db, 'house')
  let simStart: Date
  if (!house) {
    simStart = opts.now ?? new Date()
    log.info('first boot: building the demo market (a few seconds)…')
    house = await seedWorld(db, config, simStart)
  } else {
    const saved = await getState<{ simTime: string }>(db, 'clock')
    simStart = saved ? new Date(saved.simTime) : new Date()
    // The clock is saved at every day roll and on a clean stop. After a crash that can be a
    // little behind the last thing that happened, and time must not start again before it.
    const latest = (
      await db.query<{ t: Date | null }>(
        `SELECT MAX(sim_time) AS t FROM (SELECT sim_time FROM journal_entries ORDER BY seq DESC LIMIT 200) recent`,
      )
    )[0]?.t
    if (latest && latest > simStart) {
      log.warn('the saved market clock was behind the ledger; resuming from the last entry', {
        saved: simStart.toISOString(),
        resumed: latest.toISOString(),
      })
      simStart = latest
    }
  }
  // In real time the market clock is the wall clock: after an outage it must not resume in the past.
  // (The scheduler then catches the calendar up day by day.)
  if (!config.sim.enabled && !opts.now) simStart = new Date(Math.max(simStart.getTime(), Date.now()))
  // Where the calendar got to is stored with each day roll; the clock alone cannot say whether
  // the last midnight it crossed was actually processed.
  const calendar = await getState<{ lastDay: string }>(db, 'calendar')

  const clock = new SimClock(simStart, config.sim.enabled ? config.sim.secondsPerDay : REAL_TIME)
  const bus = new Bus()
  const ex = new Exchange(db, clock, config, bus)
  const sim = config.sim.enabled ? new MarketSim(ex, house, config.sim.seed) : null
  if (sim) await sim.start()
  const scheduler = new Scheduler(ex, clock, sim, config, calendar?.lastDay)

  const saveClock = () =>
    setState(db, 'clock', { simTime: clock.now().toISOString() }).catch((err) =>
      log.warn('could not save the market clock', { error: String(err) }),
    )

  let manualPause = false
  let idleTimer: NodeJS.Timeout | null = null
  const autoPause = config.sim.enabled && config.sim.autoPause
  const announce = () => bus.clock(clock.state())

  if (autoPause) {
    // Nobody watching: stop the clock and the bots so an idle laptop stays idle and the market does not run away.
    bus.onPresence = (clients) => {
      if (clients > 0) {
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = null
        if (clock.isPaused && !manualPause) {
          clock.resume()
          announce()
          log.info('market resumed', { clients })
        }
      } else if (!idleTimer) {
        idleTimer = setTimeout(() => {
          idleTimer = null
          if (bus.size === 0 && !clock.isPaused) {
            clock.pause()
            void saveClock()
            log.info('market paused: nobody is connected')
          }
        }, IDLE_PAUSE_MS)
        idleTimer.unref()
      }
    }
  } else {
    clock.resume()
  }

  if (opts.start !== false) scheduler.start()

  return {
    config,
    db,
    clock,
    bus,
    ex,
    sim,
    scheduler,
    house,
    setPaused(paused: boolean) {
      manualPause = paused
      if (paused) clock.pause()
      else if (!autoPause || bus.size > 0) clock.resume()
      void saveClock()
      announce()
    },
    setSecondsPerDay(seconds: number) {
      clock.setSecondsPerDay(seconds)
      announce()
    },
    async stop() {
      scheduler.stop()
      if (idleTimer) clearTimeout(idleTimer)
      for (let i = 0; i < 100 && scheduler.running; i++) await new Promise((r) => setTimeout(r, 50))
      clock.pause()
      await saveClock()
      bus.close()
      await db.close()
    },
  }
}
