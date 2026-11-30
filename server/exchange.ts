import type { Bus } from './bus'
import type { Config } from './config'
import type { Db, Tx } from './db'
import { Effects, type EngineCtx } from './domain/context'
import type { Clock } from './lib/clock'
import { Mutex } from './lib/mutex'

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
      const result = await this.db.tx((tx) => command(tx, fx))
      this.commands++
      this.bus.publish(fx)
      return result
    })
  }
}
