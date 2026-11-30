/** How the market maker turns a reference price into a ladder of quotes. Pure functions. */
import type { Quote } from '../domain/orders'

/** The market maker tries to keep about this fraction of a security's shares on hand. */
export const TARGET_INVENTORY = 0.12

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))

/**
 * Reference price: model fair value, moved by market sentiment and nudged by
 * inventory — when buyers have drained the market maker's shares it quotes
 * higher, when it is long it quotes lower. That nudge is the price impact of
 * real order flow.
 */
export function referencePrice(args: {
  fairValueCents: number
  lastPriceCents: number
  sentiment: number
  inventory: number
  issued: number
}): number {
  const base = args.fairValueCents > 0 ? args.fairValueCents * Math.exp(args.sentiment) : args.lastPriceCents
  const target = Math.max(1, args.issued * TARGET_INVENTORY)
  const skew = clamp((target - args.inventory) / target, -1, 1) * 0.025
  return Math.max(2, Math.round(base * (1 + skew)))
}

export function ladder(args: {
  refCents: number
  /** Shares the market maker can offer. */
  inventory: number
  issued: number
  levels?: number
  /** Multiplier on quote size. */
  depth?: number
}): Quote[] {
  const { refCents: ref, issued } = args
  const levels = args.levels ?? 4
  const half = Math.max(1, Math.round(ref * 0.003))
  const step = Math.max(1, Math.round(ref * 0.0045))
  const marketCap = ref * issued
  const baseNotional = clamp(marketCap * 0.0012, 30_000, 150_000) * (args.depth ?? 1)
  const quotes: Quote[] = []
  let left = Math.max(0, Math.floor(args.inventory))
  for (let k = 0; k < levels; k++) {
    const size = Math.max(1, Math.round((baseNotional * (1 + 0.7 * k)) / ref))
    const bid = ref - half - k * step
    if (bid >= 1) quotes.push({ side: 'buy', priceCents: bid, quantity: size })
    const offer = Math.min(size, left)
    if (offer > 0) {
      quotes.push({ side: 'sell', priceCents: ref + half + k * step, quantity: offer })
      left -= offer
    }
  }
  return quotes
}
