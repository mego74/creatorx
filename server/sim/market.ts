/**
 * The other side of every trade in the demo. A market maker quotes each
 * security around its model value, and a crowd of simulated investors trades
 * against those quotes and subscribes to offerings.
 *
 * The bots have no privileges: they are ordinary accounts that place ordinary
 * orders through the same exchange as everyone else, so every print on the
 * tape is a real match and the books reconcile with them included.
 */
import { DAY_MS } from '../../shared/time'
import { Rng } from '../../shared/prng'
import type { Tx } from '../db'
import { subscribe } from '../domain/offerings'
import { cancelLiveOrders, cancelOrder, placeOrder, replaceQuotes } from '../domain/orders'
import { DomainError } from '../errors'
import type { Exchange } from '../exchange'
import { log } from '../logger'
import { ladder, referencePrice, TARGET_INVENTORY } from './quoting'
import type { House } from './seed'

const LEVELS = 4
const MAX_REQUOTES_PER_TICK = 4
const REQUOTE_THRESHOLD = 0.003
/** After a refused requote, leave that security alone for this long (real time) before trying again. */
const REQUOTE_COOLDOWN_MS = 15_000
/** Crowd orders per security per market day. */
const FLOW_RATE = 1.1
const ANCHOR_SHARE = 0.15

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))

interface SecRow {
  id: string
  ticker: string
  fair_value_cents: number | null
  last_price_cents: number
  issued_shares: number
}

export class MarketSim {
  private readonly rng: Rng
  private sentiment = new Map<string, number>()
  private lastQuote = new Map<string, number>()
  private requoteAfter = new Map<string, number>()
  private resting: { orderId: string; userId: string; expires: number }[] = []
  private anchored = new Set<string>()
  private lastSim = 0
  stats = { requotes: 0, orders: 0, subscriptions: 0 }

  constructor(
    private readonly ex: Exchange,
    private readonly house: House,
    seed: number,
  ) {
    this.rng = new Rng(seed ^ 0x51ed270b)
  }

  /**
   * Clear the crowd's patient orders left over from before a restart (their
   * expiry timers lived in memory) and load market sentiment. The market
   * maker's quotes stay, so the book is never empty; it refreshes them on its first tick.
   */
  async start(): Promise<void> {
    const withOrders = await this.ex.db.query<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM orders WHERE status IN ('open', 'partial') AND user_id = ANY($1::text[])`,
      [this.house.crowd],
    )
    for (const { user_id } of withOrders) {
      await this.ex.exec((tx, fx) => cancelLiveOrders(tx, { userId: user_id }, fx))
    }
    const rows = await this.ex.db.query<{ id: string; sentiment: number }>(
      `SELECT id, sentiment FROM securities WHERE status = 'trading'`,
    )
    for (const r of rows) this.sentiment.set(r.id, r.sentiment)
    this.lastSim = this.ex.clock.now().getTime()
  }

  applyShocks(shocks: Map<string, number>): void {
    for (const [id, shock] of shocks) this.sentiment.set(id, clamp((this.sentiment.get(id) ?? 0) + shock, -0.4, 0.4))
  }

  async persist(tx: Tx): Promise<void> {
    if (this.sentiment.size === 0) return
    const params: unknown[] = []
    const values = [...this.sentiment].map(([id, s]) => `($${params.push(id)}::text, $${params.push(s)}::float8)`)
    await tx.query(
      `UPDATE securities s SET sentiment = v.sentiment FROM (VALUES ${values.join(', ')}) AS v(id, sentiment)
       WHERE s.id = v.id`,
      params,
    )
  }

  private poisson(mean: number, cap: number): number {
    if (mean <= 0) return 0
    const limit = Math.exp(-Math.min(mean, 20))
    let k = 0
    let p = this.rng.next()
    while (p > limit && k < cap) {
      k++
      p *= this.rng.next()
    }
    return k
  }

  /** Run a bot command; a refusal (no funds, empty book, …) is normal market friction, not an error. */
  private async attempt(fn: () => Promise<unknown>): Promise<boolean> {
    try {
      await fn()
      return true
    } catch (err) {
      if (err instanceof DomainError) return false
      throw err
    }
  }

  async tick(): Promise<void> {
    const db = this.ex.db
    const now = this.ex.clock.now().getTime()
    const dtDays = clamp((now - this.lastSim) / DAY_MS, 0, 2)
    this.lastSim = now
    if (dtDays === 0) return

    const secs = await db.query<SecRow>(
      `SELECT id, ticker, fair_value_cents, last_price_cents, issued_shares FROM securities WHERE status = 'trading'`,
    )
    const inventory = new Map(
      (
        await db.query<{ security_id: string; quantity: number }>(
          'SELECT security_id, quantity FROM positions WHERE user_id = $1',
          [this.house.mm],
        )
      ).map((r) => [r.security_id, r.quantity]),
    )
    const quoted = new Map<string, { buy: number; sell: number }>()
    for (const r of await db.query<{ security_id: string; side: 'buy' | 'sell'; n: number }>(
      `SELECT security_id, side, COUNT(*) AS n FROM orders
       WHERE user_id = $1 AND status IN ('open', 'partial') GROUP BY security_id, side`,
      [this.house.mm],
    )) {
      const q = quoted.get(r.security_id) ?? { buy: 0, sell: 0 }
      q[r.side] = r.n
      quoted.set(r.security_id, q)
    }

    // Sentiment drifts as a slow mean-reverting walk; the market maker requotes when its reference moves.
    const wants: { sec: SecRow; ref: number; inv: number; urgency: number }[] = []
    for (const sec of secs) {
      let s = this.sentiment.get(sec.id) ?? 0
      s += -0.05 * s * dtDays + 0.016 * Math.sqrt(dtDays) * this.rng.normal()
      s = clamp(s, -0.4, 0.4)
      this.sentiment.set(sec.id, s)

      const inv = inventory.get(sec.id) ?? 0
      const ref = referencePrice({
        fairValueCents: sec.fair_value_cents ?? 0,
        lastPriceCents: sec.last_price_cents,
        sentiment: s,
        inventory: inv,
        issued: sec.issued_shares,
      })
      if ((this.requoteAfter.get(sec.id) ?? 0) > Date.now()) continue
      const last = this.lastQuote.get(sec.id)
      const q = quoted.get(sec.id) ?? { buy: 0, sell: 0 }
      const moved = last ? Math.abs(ref / last - 1) : 1
      const thin = q.buy < LEVELS || (q.sell < LEVELS && inv > 0 && q.sell < Math.min(LEVELS, inv))
      if (moved > REQUOTE_THRESHOLD || thin) wants.push({ sec, ref, inv, urgency: moved + (thin ? 0.002 : 0) })
    }
    wants.sort((a, b) => b.urgency - a.urgency)
    for (const w of wants.slice(0, MAX_REQUOTES_PER_TICK)) {
      const quotes = ladder({ refCents: w.ref, inventory: w.inv, issued: w.sec.issued_shares, levels: LEVELS })
      try {
        await this.ex.exec((tx, fx) => replaceQuotes(tx, this.ex.ctx, this.house.mm, w.sec.id, quotes, fx))
      } catch (err) {
        if (!(err instanceof DomainError)) throw err
        // A refusal (the maker is short of cash, the security just stopped trading) rolls that
        // requote back and leaves its old quotes standing. It must not stop the rest of the
        // market, and it is not recorded as quoted, so it is tried again after a pause.
        this.requoteAfter.set(w.sec.id, Date.now() + REQUOTE_COOLDOWN_MS)
        log.warn('market maker could not requote', { ticker: w.sec.ticker, code: err.code, reason: err.message })
        continue
      }
      this.lastQuote.set(w.sec.id, w.ref)
      this.stats.requotes++
    }

    await this.crowdFlow(secs, inventory, dtDays)
    await this.crowdSubscribe(dtDays)
    await this.expireResting()
  }

  private async crowdFlow(secs: SecRow[], inventory: Map<string, number>, dtDays: number): Promise<void> {
    if (secs.length === 0) return
    const n = this.poisson(secs.length * FLOW_RATE * dtDays, 6)
    for (let i = 0; i < n; i++) {
      const sec = this.rng.pick(secs)
      const bot = this.rng.pick(this.house.crowd)
      // Lean against the market maker's inventory so it mean-reverts: if buyers have
      // drained it (and pushed quotes up), the crowd is more inclined to sell.
      const target = Math.max(1, sec.issued_shares * TARGET_INVENTORY)
      const lean = clamp((target - (inventory.get(sec.id) ?? 0)) / target, -1, 1)
      const side = this.rng.next() < 0.5 - 0.22 * lean ? 'buy' : 'sell'
      const notional = clamp(8_000 * Math.exp(0.9 + 0.8 * this.rng.normal()), 3_000, 150_000)
      const quantity = Math.max(1, Math.round(notional / sec.last_price_cents))

      if (this.rng.chance(0.72)) {
        const ok = await this.attempt(() =>
          this.ex.exec((tx, fx) =>
            placeOrder(tx, this.ex.ctx, { userId: bot, securityId: sec.id, side, type: 'market', quantity }, fx),
          ),
        )
        if (ok) this.stats.orders++
      } else {
        // A patient order just inside the spread, pulled again after a little while.
        const edge = this.rng.range(0.0005, 0.0035)
        const price = Math.max(1, Math.round(sec.last_price_cents * (side === 'buy' ? 1 - edge : 1 + edge)))
        await this.attempt(async () => {
          const placed = await this.ex.exec((tx, fx) =>
            placeOrder(
              tx,
              this.ex.ctx,
              { userId: bot, securityId: sec.id, side, type: 'limit', quantity, limitPriceCents: price },
              fx,
            ),
          )
          this.stats.orders++
          if (placed.order.status === 'open' || placed.order.status === 'partial') {
            this.resting.push({ orderId: placed.order.id, userId: bot, expires: Date.now() + this.rng.range(12_000, 45_000) })
          }
        })
      }
    }
  }

  private async expireResting(): Promise<void> {
    const now = Date.now()
    const due = this.resting.filter((r) => r.expires <= now)
    if (due.length === 0) return
    this.resting = this.resting.filter((r) => r.expires > now)
    for (const r of due.slice(0, 4)) {
      await this.attempt(() => this.ex.exec((tx, fx) => cancelOrder(tx, { orderId: r.orderId, userId: r.userId }, fx)))
    }
    this.resting.push(...due.slice(4))
  }

  /** The crowd subscribes to open offerings at a pace set by how the price compares with the model. */
  private async crowdSubscribe(dtDays: number): Promise<void> {
    const live = await this.ex.db.query<{
      id: string
      price_cents: number
      shares_offered: number
      shares_subscribed: number
      fair_value_cents: number | null
    }>(
      `SELECT o.id, o.price_cents, o.shares_offered, o.shares_subscribed, s.fair_value_cents
       FROM offerings o JOIN securities s ON s.id = o.security_id WHERE o.status = 'live'`,
    )
    for (const o of live) {
      let left = o.shares_offered - o.shares_subscribed
      if (left <= 0) continue

      // The market maker takes an anchor allocation once, so it has stock to quote after listing.
      if (!this.anchored.has(o.id)) {
        this.anchored.add(o.id)
        const has = await this.ex.db.query(
          `SELECT 1 FROM subscriptions WHERE offering_id = $1 AND user_id = $2 LIMIT 1`,
          [o.id, this.house.mm],
        )
        if (has.length === 0) {
          const shares = Math.min(left, Math.max(1, Math.floor(o.shares_offered * ANCHOR_SHARE)))
          const ok = await this.attempt(() =>
            this.ex.exec((tx, fx) => subscribe(tx, this.ex.ctx, { userId: this.house.mm, offeringId: o.id, shares }, fx)),
          )
          if (ok) {
            left -= shares
            this.stats.subscriptions++
          }
        }
      }

      // Fairly priced offerings fill in a couple of weeks; rich ones stall and fail.
      const appeal = (o.fair_value_cents ?? o.price_cents) / o.price_cents
      const perDay = clamp(0.08 * Math.pow(appeal, 5), 0.003, 0.25)
      const lotMean = Math.max(1, o.shares_offered * 0.025)
      const lots = this.poisson((o.shares_offered * perDay * dtDays) / lotMean, 3)
      for (let i = 0; i < lots && left > 0; i++) {
        const shares = clamp(Math.round(lotMean * Math.exp(0.5 * this.rng.normal())), 1, left)
        const bot = this.rng.pick(this.house.crowd)
        const ok = await this.attempt(() =>
          this.ex.exec((tx, fx) => subscribe(tx, this.ex.ctx, { userId: bot, offeringId: o.id, shares }, fx)),
        )
        if (ok) {
          left -= shares
          this.stats.subscriptions++
        }
      }
    }
  }

  /** Housekeeping: quotes the bots cancelled without a fill carry no information — drop old ones. */
  async prune(): Promise<number> {
    const bots = [this.house.mm, ...this.house.crowd]
    const rows = await this.ex.db.query(
      `DELETE FROM orders WHERE status = 'cancelled' AND filled_quantity = 0 AND user_id = ANY($1::text[])
         AND updated_at < now() - interval '5 minutes' RETURNING seq`,
      [bots],
    )
    if (rows.length > 0) log.debug('pruned dead bot quotes', { rows: rows.length })
    return rows.length
  }
}
