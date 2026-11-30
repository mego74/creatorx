import { useMemo, type CSSProperties } from 'react'
import { sealGeometry } from '@/lib/guilloche'
import { cn } from '@/lib/util'

/** A creator's engraved seal — their face on the exchange. */
export function Seal({
  ticker,
  hue,
  size = 40,
  spin = false,
  className,
}: {
  ticker: string
  hue: number
  size?: number
  /** Slowly turn the engraving (large seals only). */
  spin?: boolean
  className?: string
}) {
  const large = size >= 72
  const g = useMemo(() => sealGeometry(ticker, large ? 'high' : 'low'), [ticker, large])
  const label = large ? ticker : ticker.slice(0, 2)
  return (
    <svg
      className={cn('seal shrink-0', className)}
      style={{ '--h': hue } as CSSProperties}
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden="true"
    >
      <path d={g.edge} fill="var(--seal-wash)" stroke="currentColor" strokeWidth={large ? 0.8 : 2} strokeLinejoin="round" />
      <g className={spin ? 'spin-slow' : undefined} fill="none" stroke="currentColor" strokeLinejoin="round">
        {g.curves.map((d, i) => (
          <path key={i} d={d} strokeWidth={large ? 0.42 : 1.1} opacity={large ? 0.9 - i * 0.1 : 0.75} />
        ))}
      </g>
      <circle cx="50" cy="50" r={large ? 17 : 21} fill="var(--card)" stroke="currentColor" strokeWidth={large ? 0.8 : 2} />
      {large && <circle cx="50" cy="50" r="14.5" fill="none" stroke="currentColor" strokeWidth="0.4" />}
      <text
        x="50"
        y="50.5"
        textAnchor="middle"
        dominantBaseline="central"
        fill="currentColor"
        style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: large ? 8.5 : 21, letterSpacing: large ? '0.04em' : '-0.02em' }}
      >
        {label}
      </text>
    </svg>
  )
}
