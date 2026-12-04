/** Boots everything except the HTTP layer: database, market clock, exchange, bots and scheduler. */
import { Bus } from './bus'
import type { Config } from './config'
import { openDb, type Db } from './db'
import { migrate } from './db/schema'
import { Exchange } from './exchange'
import { newId } from './ids'
import { SimClock } from './lib/clock'
import { log } from './logger'
import { getState, setState } from './sim/calendar'
import { MarketSim } from './sim/market'
import { Scheduler } from './sim/scheduler'
import { seedEmpty, seedWorld, type House } from './sim/seed'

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
  /** This market's identity. A demo that has been rebuilt is a new world. */
  world: World
  /** How long the market has had nobody connected, in milliseconds; 0 while somebody is. */
  emptyFor(realNow?: number): number
  /** Pause or resume the market by hand (overrides the idle auto-pause). */
  setPaused(paused: boolean): void
  setSecondsPerDay(seconds: number): void
  /** `keepDb` leaves the database open, for a market that is about to be rebuilt on it. */
  stop(opts?: { keepDb?: boolean }): Promise<void>
}

export interface World {
  id: string
  /** Market time at which this world began. */
  startedAt: string
}

export interface StartOptions {
  now?: Date
  start?: boolean
  /** Use this open database instead of opening the configured one. */
  db?: Db
  /** Erase everything in the database first. Only ever for the demo, which is rebuilt as it ages. */
  fresh?: boolean
}

export async function startPlatform(config: Config, opts: StartOptions = {}): Promise<Platform> {
  if (opts.fresh && config.venue !== 'demo') {
    throw new Error('refusing to erase a market that is not the demo')
  }
  const db = opts.db ?? (await openDb(config))
  if (opts.fresh) await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
  // The demo is rebuilt as it ages, so the embedded database is all it needs. Real accounts deserve better.
  if (config.env === 'production' && db.kind === 'embedded' && config.venue !== 'demo') {
    log.warn('the real market is running on the embedded database, which is not safe against power loss. Set DATABASE_URL for anything that matters.')
  }
  const applied = await migrate(db)
  if (applied.length > 0) log.info('database migrated', { applied })

  let house = await getState<House>(db, 'house')
  let simStart: Date
  if (!house) {
    simStart = opts.now ?? new Date()
    if (config.invented) {
      log.info('building the demo market (a few seconds)…')
      house = await seedWorld(db, config, simStart)
    } else {
      // The real market starts empty: no invented creators, no simulated traders.
      house = await seedEmpty(db, simStart)
    }
    await setState(db, 'world', { id: newId('wld'), startedAt: simStart.toISOString() } satisfies World)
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
      // In real time this is the normal case, not a symptom: the clock is the wall clock, set just below.
      if (config.sim.enabled) {
        log.warn('the saved market clock was behind the ledger; resuming from the last entry', {
          saved: simStart.toISOString(),
          resumed: latest.toISOString(),
        })
      }
      simStart = latest
    }
  }
  // In real time the market clock is the wall clock: after an outage it must not resume in the past.
  // (The scheduler then catches the calendar up day by day.)
  if (!config.sim.enabled && !opts.now) simStart = new Date(Math.max(simStart.getTime(), Date.now()))
  // Where the calendar got to is stored with each day roll; the clock alone cannot say whether
  // the last midnight it crossed was actually processed.
  const calendar = await getState<{ lastDay: string }>(db, 'calendar')

  let world = await getState<World>(db, 'world')
  if (!world) {
    // A database from before worlds had names: date it from when it was first built.
    const seeded = await getState<{ today?: string }>(db, 'seeded')
    world = { id: newId('wld'), startedAt: seeded?.today ? `${seeded.today}T00:00:00.000Z` : simStart.toISOString() }
    await setState(db, 'world', world)
  }

  const clock = new SimClock(simStart, config.sim.enabled ? config.sim.secondsPerDay : REAL_TIME)
  const bus = new Bus()
  const ex = new Exchange(db, clock, config, bus)
  // Simulated traders need the invented house accounts; a market without them has none.
  const sim = config.sim.enabled && config.invented ? new MarketSim(ex, house, config.sim.seed) : null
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

  // When the last person left. Nobody is connected at start.
  let emptySince: number | null = Date.now()
  bus.onPresence = (clients) => {
    emptySince = clients > 0 ? null : (emptySince ?? Date.now())
  }

  if (autoPause) {
    // Nobody watching: stop the clock and the bots so an idle laptop stays idle and the market does not run away.
    bus.onPresence = (clients) => {
      emptySince = clients > 0 ? null : (emptySince ?? Date.now())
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
    world,
    emptyFor(realNow: number = Date.now()) {
      return emptySince === null ? 0 : Math.max(0, realNow - emptySince)
    },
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
    async stop(stopOpts: { keepDb?: boolean } = {}) {
      scheduler.stop()
      if (idleTimer) clearTimeout(idleTimer)
      for (let i = 0; i < 100 && scheduler.running; i++) await new Promise((r) => setTimeout(r, 50))
      clock.pause()
      await saveClock()
      bus.close()
      if (!stopOpts.keepDb) await db.close()
    },
  }
}
