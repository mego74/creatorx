import type { Bus } from './bus'
import type { Config } from './config'
import type { Db, Tx } from './db'
import { Effects, type EngineCtx } from './domain/context'
import type { Clock } from './lib/clock'
import { Mutex } from './lib/mutex'

/**
 * Every command takes this database lock for the length of its transaction.
 * Inside one process the sequencer below already runs commands one at a time;
 * the lock makes the same promise hold if a second process is ever pointed at
 * the same database, instead of relying on nobody doing that.
 */
const COMMAND_LOCK = 7_214_001

/**
 * The single doorway for anything that changes money, shares or orders.
 *
 * Every command runs (1) one at a time, in arrival order, (2) inside one
 * database transaction, and (3) only tells the outside world what happened
 * after that transaction has committed. Sequencing commands like this is how
 * real exchanges avoid races: there is never a second writer to race with.
 */
export class Exchange {
  private readonly sequencer = new Mutex()
  private commands = 0

  constructor(
    readonly db: Db,
    readonly clock: Clock,
    readonly config: Config,
    readonly bus: Bus,
  ) {}

  get ctx(): EngineCtx {
    return { clock: this.clock, config: this.config }
  }

  get stats(): { commands: number; queued: number } {
    return { commands: this.commands, queued: this.sequencer.depth }
  }

  exec<T>(command: (tx: Tx, fx: Effects) => Promise<T>): Promise<T> {
    return this.sequencer.run(async () => {
      const fx = new Effects()
      const result = await this.db.tx(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [COMMAND_LOCK])
        return command(tx, fx)
      })
      this.commands++
      this.bus.publish(fx)
      return result
    })
  }
}
