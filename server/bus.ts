/**
 * In-process fan-out from committed commands to connected clients. Price
 * prints are batched a few times a second; everything else is passed straight
 * through. Messages are hints to refetch, never the source of truth.
 */
import type { StreamMessage } from '../shared/types'
import type { Effects } from './domain/context'
import type { ClockState } from './lib/clock'

type Send = (msg: StreamMessage) => void

interface Client {
  userId: string | null
  send: Send
}

const FLUSH_MS = 250
const MAX_TRADES_PER_TICK = 24

export class Bus {
  private clients = new Set<Client>()
  private prices: Record<string, number> = {}
  private trades: { t: string; p: number; q: number; s: 'buy' | 'sell' }[] = []
  private marketChanged = false
  private offerings = new Set<string>()
  private timer: NodeJS.Timeout
  /** Called whenever the number of connected clients changes. */
  onPresence: (clients: number) => void = () => undefined

  constructor() {
    this.timer = setInterval(() => this.flush(), FLUSH_MS)
    this.timer.unref()
  }

  get size(): number {
    return this.clients.size
  }

  subscribe(userId: string | null, send: Send): () => void {
    const client: Client = { userId, send }
    this.clients.add(client)
    this.onPresence(this.clients.size)
    return () => {
      if (this.clients.delete(client)) this.onPresence(this.clients.size)
    }
  }

  private broadcast(msg: StreamMessage): void {
    for (const c of this.clients) c.send(msg)
  }

  /** Broadcast the effects of a command that has committed. */
  publish(fx: Effects): void {
    for (const [ticker, price] of fx.prices) this.prices[ticker] = price
    for (const t of fx.trades) this.trades.push({ t: t.ticker, p: t.priceCents, q: t.quantity, s: t.takerSide })
    if (fx.marketChanged) this.marketChanged = true
    for (const id of fx.offerings) this.offerings.add(id)

    for (const e of fx.events) {
      this.broadcast({
        type: 'news',
        item: {
          type: e.type,
          ticker: e.ticker ?? null,
          title: e.title,
          body: e.body,
          simTime: e.simTime.toISOString(),
        },
      })
    }

    if (fx.users.size > 0) {
      for (const c of this.clients) {
        if (!c.userId || !fx.users.has(c.userId)) continue
        c.send({
          type: 'account',
          notifications: fx.notifications
            .filter((n) => n.userId === c.userId)
            .map((n) => ({ type: n.type, title: n.title, body: n.body })),
        })
      }
    }
  }

  clock(state: ClockState): void {
    this.broadcast({ type: 'clock', clock: state })
  }

  private flush(): void {
    if (this.clients.size === 0) {
      this.prices = {}
      this.trades = []
      this.marketChanged = false
      this.offerings.clear()
      return
    }
    if (Object.keys(this.prices).length > 0 || this.trades.length > 0) {
      this.broadcast({ type: 'tick', prices: this.prices, trades: this.trades.slice(-MAX_TRADES_PER_TICK) })
      this.prices = {}
      this.trades = []
    }
    if (this.offerings.size > 0) {
      this.broadcast({ type: 'offering', ids: [...this.offerings] })
      this.offerings.clear()
    }
    if (this.marketChanged) {
      this.broadcast({ type: 'market' })
      this.marketChanged = false
    }
  }

  close(): void {
    clearInterval(this.timer)
    this.clients.clear()
  }
}
