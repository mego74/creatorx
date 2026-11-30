/** Display formatting shared by server memos and the UI. */

const MINUS = '−'

const usd2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const int0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

function compactNumber(n: number, digits = 1): string {
  const a = Math.abs(n)
  if (a >= 1e9) return `${(n / 1e9).toFixed(a >= 1e10 ? digits : 2)}B`
  if (a >= 1e6) return `${(n / 1e6).toFixed(a >= 1e7 ? digits : 2)}M`
  if (a >= 1e4) return `${(n / 1e3).toFixed(a >= 1e5 ? 0 : digits)}K`
  return int0.format(n)
}

export function fmtUsd(cents: number, opts: { compact?: boolean; sign?: boolean; decimals?: number } = {}): string {
  const neg = cents < 0
  const abs = Math.abs(cents) / 100
  let body: string
  if (opts.compact && abs >= 10_000) body = compactNumber(abs)
  else if (opts.decimals !== undefined)
    body = abs.toLocaleString('en-US', { minimumFractionDigits: opts.decimals, maximumFractionDigits: opts.decimals })
  else body = usd2.format(abs)
  const prefix = neg ? MINUS : opts.sign && cents > 0 ? '+' : ''
  return `${prefix}$${body}`
}

/** Format a fraction held in basis points: 124 → "1.24%". */
export function fmtBps(bps: number, opts: { sign?: boolean; decimals?: number } = {}): string {
  const d = opts.decimals ?? 2
  const v = Math.abs(bps) / 100
  const prefix = bps < 0 ? MINUS : opts.sign && bps > 0 ? '+' : ''
  return `${prefix}${v.toFixed(d)}%`
}

/** Format a plain fraction: 0.124 → "12.4%". */
export function fmtPct(fraction: number, opts: { sign?: boolean; decimals?: number } = {}): string {
  const d = opts.decimals ?? 1
  const v = Math.abs(fraction) * 100
  const prefix = fraction < 0 ? MINUS : opts.sign && fraction > 0 ? '+' : ''
  return `${prefix}${v.toFixed(d)}%`
}

export function fmtInt(n: number): string {
  return (n < 0 ? MINUS : '') + int0.format(Math.abs(n))
}

export function fmtCompact(n: number): string {
  return (n < 0 ? MINUS : '') + compactNumber(Math.abs(n))
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${fmtInt(n)} ${n === 1 ? one : many}`
}
