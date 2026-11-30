import { fmtBps, fmtUsd } from '@shared/format'
import { useQuote } from '@/lib/live'
import { cn } from '@/lib/util'

/** A price that follows the tape and flashes when it prints. */
export function LivePrice({
  ticker,
  fallback,
  className,
  flash = true,
}: {
  ticker: string
  fallback: number
  className?: string
  flash?: boolean
}) {
  const q = useQuote(ticker, fallback)
  return (
    <span
      key={flash ? q.at : 0}
      className={cn('num -mx-1 rounded-sm px-1', flash && q.at > 0 && (q.dir > 0 ? 'flash-up' : 'flash-down'), className)}
    >
      {fmtUsd(q.price)}
    </span>
  )
}

export function Delta({
  bps,
  className,
  arrow = true,
  decimals = 2,
}: {
  bps: number | null
  className?: string
  arrow?: boolean
  decimals?: number
}) {
  if (bps === null) return <span className={cn('num text-ink-3', className)}>—</span>
  const tone = bps > 0 ? 'text-up' : bps < 0 ? 'text-down' : 'text-ink-2'
  return (
    <span className={cn('num whitespace-nowrap', tone, className)}>
      {arrow ? <span className="mr-[3px] text-[0.72em]">{bps > 0 ? '▲' : bps < 0 ? '▼' : '◆'}</span> : bps > 0 ? '+' : bps < 0 ? '\u2212' : ''}
      {fmtBps(Math.abs(bps), { decimals })}
    </span>
  )
}

/** Change against a reference price (yesterday's close, the offer price…), live. */
export function LiveDelta({
  ticker,
  fallback,
  reference,
  className,
  withAmount = false,
}: {
  ticker: string
  fallback: number
  reference: number
  className?: string
  withAmount?: boolean
}) {
  const q = useQuote(ticker, fallback)
  const diff = q.price - reference
  const bps = reference > 0 ? Math.round((diff / reference) * 10_000) : 0
  return (
    <span className={cn('inline-flex items-baseline gap-2', className)}>
      {withAmount && (
        <span className={cn('num', diff > 0 ? 'text-up' : diff < 0 ? 'text-down' : 'text-ink-2')}>
          {fmtUsd(diff, { sign: true })}
        </span>
      )}
      <Delta bps={bps} />
    </span>
  )
}

export function Money({
  cents,
  className,
  signed = false,
  compact = false,
  tone = false,
}: {
  cents: number
  className?: string
  signed?: boolean
  compact?: boolean
  /** Colour by sign. */
  tone?: boolean
}) {
  return (
    <span className={cn('num', tone && (cents > 0 ? 'text-up' : cents < 0 ? 'text-down' : ''), className)}>
      {fmtUsd(cents, { sign: signed, compact })}
    </span>
  )
}
