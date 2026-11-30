/**
 * Charts, drawn by hand in SVG so they look like the rest of the paper: ink
 * lines, hatched fills, hairline grids. No chart library.
 */
import { useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { clamp, cn, useWidth } from '@/lib/util'

export type Fill = 'ink' | 'hatch' | 'dots' | 'lines' | 'accent' | 'mark' | 'up' | 'paper'

const FILL: Record<Fill, string> = {
  ink: 'var(--ink)',
  hatch: 'url(#cx-hatch)',
  dots: 'url(#cx-dots)',
  lines: 'url(#cx-lines)',
  accent: 'var(--accent)',
  mark: 'var(--mark)',
  up: 'var(--up)',
  paper: 'var(--card)',
}

/** Shared SVG patterns. Rendered once, near the top of the page. */
export function PatternDefs() {
  const ink: CSSProperties = { stroke: 'var(--ink)' }
  return (
    <svg width="0" height="0" className="absolute" aria-hidden="true">
      <defs>
        <pattern id="cx-hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="5" strokeWidth="2" style={ink} />
        </pattern>
        <pattern id="cx-lines" width="4" height="4" patternUnits="userSpaceOnUse">
          <line x1="0" y1="1" x2="4" y2="1" strokeWidth="1.1" style={ink} />
        </pattern>
        <pattern id="cx-dots" width="5" height="5" patternUnits="userSpaceOnUse">
          <circle cx="1.6" cy="1.6" r="1.05" style={{ fill: 'var(--ink)' }} />
        </pattern>
        <pattern id="cx-wash" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="6" strokeWidth="1.1" style={{ stroke: 'var(--ink)', opacity: 0.2 }} />
        </pattern>
        <pattern id="cx-wash-accent" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="6" strokeWidth="1.1" style={{ stroke: 'var(--accent)', opacity: 0.3 }} />
        </pattern>
      </defs>
    </svg>
  )
}

export function Swatch({ fill, className }: { fill: Fill; className?: string }) {
  return (
    <svg width="12" height="12" className={cn('shrink-0', className)} aria-hidden="true">
      <rect x="0.5" y="0.5" width="11" height="11" style={{ fill: FILL[fill], stroke: 'var(--ink)' }} strokeWidth="1" />
    </svg>
  )
}

export function Legend({ items }: { items: { label: string; fill?: Fill; line?: string; dashed?: boolean }[] }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-ink-2">
      {items.map((it) => (
        <span key={it.label} className="inline-flex items-center gap-1.5">
          {it.fill ? (
            <Swatch fill={it.fill} />
          ) : (
            <svg width="18" height="8" aria-hidden="true">
              <line x1="0" y1="4" x2="18" y2="4" strokeWidth="2" strokeDasharray={it.dashed ? '4 3' : undefined} style={{ stroke: it.line }} />
            </svg>
          )}
          {it.label}
        </span>
      ))}
    </div>
  )
}

function niceTicks(min: number, max: number, count: number): number[] {
  const span = max - min
  if (!(span > 0)) return [min]
  const raw = span / count
  const mag = Math.pow(10, Math.floor(Math.log10(raw)))
  const norm = raw / mag
  const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag
  const out: number[] = []
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-6; v += step) out.push(Math.abs(v) < step * 1e-6 ? 0 : v)
  return out
}

function Tooltip({ x, width, children }: { x: number; width: number; children: ReactNode }) {
  const w = 168
  return (
    <div
      className="card-ink pointer-events-none absolute top-0 z-10 px-2.5 py-2 text-[11.5px] leading-snug"
      style={{ left: clamp(x - w / 2, 0, Math.max(0, width - w)), width: w, boxShadow: '3px 3px 0 var(--shadow)' }}
    >
      {children}
    </div>
  )
}

// ------------------------------------------------------------------ lines ----

export interface ChartSeries {
  key: string
  label: string
  values: (number | null)[]
  color?: string
  dashed?: boolean
  /** Hatch the area under the line. */
  area?: boolean
  width?: number
}

export function LineChart({
  labels,
  series,
  height = 260,
  formatY,
  formatLabel = (l) => l,
  zeroBased = false,
  pulse = false,
  className,
}: {
  labels: string[]
  series: ChartSeries[]
  height?: number
  formatY: (v: number) => string
  formatLabel?: (label: string) => string
  zeroBased?: boolean
  /** Mark the end of the first series as live. */
  pulse?: boolean
  className?: string
}) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const n = labels.length
  const pad = { top: 12, right: 58, bottom: 22, left: 2 }

  const g = useMemo(() => {
    let lo = Infinity
    let hi = -Infinity
    for (const s of series) {
      for (const v of s.values) {
        if (v !== null && Number.isFinite(v)) {
          lo = Math.min(lo, v)
          hi = Math.max(hi, v)
        }
      }
    }
    if (!Number.isFinite(lo)) {
      lo = 0
      hi = 1
    }
    const span = hi - lo || Math.abs(hi) * 0.1 || 1
    lo = zeroBased ? Math.min(0, lo) : lo - span * 0.1
    hi += span * 0.1
    const innerW = Math.max(10, width - pad.left - pad.right)
    const innerH = height - pad.top - pad.bottom
    const x = (i: number) => pad.left + (n <= 1 ? innerW / 2 : (i / (n - 1)) * innerW)
    const y = (v: number) => pad.top + (1 - (v - lo) / (hi - lo)) * innerH
    return { x, y, innerW, innerH, ticks: niceTicks(lo, hi, 4).filter((t) => t >= lo && t <= hi) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [series, width, height, n, zeroBased])

  const line = (values: (number | null)[]) => {
    let d = ''
    let pen = false
    values.forEach((v, i) => {
      if (v === null || !Number.isFinite(v)) {
        pen = false
        return
      }
      d += `${pen ? 'L' : 'M'}${g.x(i).toFixed(1)},${g.y(v).toFixed(1)}`
      pen = true
    })
    return d
  }
  const area = (values: (number | null)[]) => {
    const first = values.findIndex((v) => v !== null)
    let last = -1
    values.forEach((v, i) => {
      if (v !== null) last = i
    })
    if (first < 0 || last <= first) return ''
    const bottom = height - pad.bottom
    return `${line(values)}L${g.x(last).toFixed(1)},${bottom}L${g.x(first).toFixed(1)},${bottom}Z`
  }

  const marks = n <= 1 ? [0] : [...new Set((width < 440 ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1]).map((f) => Math.round(f * (n - 1))))]
  const lead = series[0]
  const lastIndex = lead ? lead.values.reduce<number>((acc, v, i) => (v !== null ? i : acc), -1) : -1

  return (
    <div ref={ref} className={cn('relative select-none', className)} style={{ height }}>
      {width > 0 && n > 0 && (
        <svg
          width={width}
          height={height}
          className="block touch-pan-y"
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect()
            const i = Math.round(((e.clientX - rect.left - pad.left) / g.innerW) * (n - 1))
            setHover(clamp(i, 0, n - 1))
          }}
          onPointerLeave={() => setHover(null)}
          role="img"
          aria-label={series.map((s) => s.label).join(', ')}
        >
          {g.ticks.map((t) => (
            <g key={t}>
              <line x1={pad.left} x2={width - pad.right} y1={g.y(t)} y2={g.y(t)} strokeDasharray="1 4" style={{ stroke: 'var(--rule-2)' }} />
              <text x={width - pad.right + 8} y={g.y(t)} dominantBaseline="central" style={{ fill: 'var(--ink-3)', fontFamily: 'var(--font-mono)', fontSize: 10 }}>
                {formatY(t)}
              </text>
            </g>
          ))}
          <line x1={pad.left} x2={width - pad.right} y1={height - pad.bottom} y2={height - pad.bottom} style={{ stroke: 'var(--ink)' }} />
          {marks.map((i, k) => (
            <text
              key={i}
              x={g.x(i)}
              y={height - 6}
              textAnchor={k === 0 ? 'start' : k === marks.length - 1 ? 'end' : 'middle'}
              style={{ fill: 'var(--ink-3)', fontFamily: 'var(--font-mono)', fontSize: 10 }}
            >
              {formatLabel(labels[i])}
            </text>
          ))}

          {series.map((s) =>
            s.area ? (
              <path key={`${s.key}-a`} d={area(s.values)} fill={s.color === 'var(--accent)' ? 'url(#cx-wash-accent)' : 'url(#cx-wash)'} />
            ) : null,
          )}
          {series.map((s, i) => (
            <path
              key={s.key}
              d={line(s.values)}
              fill="none"
              pathLength={s.dashed ? undefined : 1}
              className={s.dashed ? undefined : 'draw'}
              strokeWidth={s.width ?? (i === 0 ? 1.9 : 1.4)}
              strokeDasharray={s.dashed ? '5 4' : undefined}
              strokeLinejoin="round"
              strokeLinecap="round"
              style={{ stroke: s.color ?? 'var(--ink)' }}
            />
          ))}

          {pulse && hover === null && lead && lastIndex >= 0 && (
            <g>
              <circle cx={g.x(lastIndex)} cy={g.y(lead.values[lastIndex]!)} r="7" className="blink" style={{ fill: lead.color ?? 'var(--ink)', opacity: 0.22 }} />
              <circle cx={g.x(lastIndex)} cy={g.y(lead.values[lastIndex]!)} r="3" style={{ fill: lead.color ?? 'var(--ink)' }} />
            </g>
          )}

          {hover !== null && (
            <g>
              <line x1={g.x(hover)} x2={g.x(hover)} y1={pad.top} y2={height - pad.bottom} style={{ stroke: 'var(--ink)' }} strokeWidth="1" />
              {series.map((s) => {
                const v = s.values[hover]
                return v === null || v === undefined ? null : (
                  <circle key={s.key} cx={g.x(hover)} cy={g.y(v)} r="3.5" strokeWidth="1.5" style={{ fill: 'var(--card)', stroke: s.color ?? 'var(--ink)' }} />
                )
              })}
            </g>
          )}
        </svg>
      )}
      {hover !== null && width > 0 && (
        <Tooltip x={g.x(hover)} width={width}>
          <div className="kicker mb-1">{formatLabel(labels[hover])}</div>
          {series.map((s) => {
            const v = s.values[hover]
            return v === null || v === undefined ? null : (
              <div key={s.key} className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-1.5 text-ink-2">
                  <i className="inline-block h-[2px] w-3" style={{ background: s.color ?? 'var(--ink)' }} />
                  {s.label}
                </span>
                <span className="num font-medium">{formatY(v)}</span>
              </div>
            )
          })}
        </Tooltip>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ spark ----

export function Spark({
  values,
  width = 84,
  height = 26,
  className,
}: {
  values: number[]
  width?: number
  height?: number
  className?: string
}) {
  if (values.length < 2) return <svg width={width} height={height} className={className} aria-hidden="true" />
  const lo = Math.min(...values)
  const hi = Math.max(...values)
  const span = hi - lo || 1
  const pts = values.map((v, i) => [2 + (i / (values.length - 1)) * (width - 6), 3 + (1 - (v - lo) / span) * (height - 6)] as const)
  const up = values[values.length - 1] >= values[0]
  const color = up ? 'var(--up)' : 'var(--down)'
  const [lx, ly] = pts[pts.length - 1]
  return (
    <svg width={width} height={height} className={cn('block', className)} aria-hidden="true">
      <polyline fill="none" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" style={{ stroke: color }} points={pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')} />
      <circle cx={lx} cy={ly} r="2" style={{ fill: color }} />
    </svg>
  )
}

// ------------------------------------------------------------------- bars ----

export interface BarSeries {
  key: string
  label: string
  values: number[]
  fill: Fill
}

export function Bars({
  labels,
  series,
  height = 200,
  formatY,
  formatLabel = (l) => l,
  ghostFrom,
  className,
}: {
  labels: string[]
  series: BarSeries[]
  height?: number
  formatY: (v: number) => string
  formatLabel?: (label: string) => string
  /** Bars from this index on are projections: drawn lighter. */
  ghostFrom?: number
  className?: string
}) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const n = labels.length
  const pad = { top: 10, right: 54, bottom: 22, left: 2 }
  const totals = labels.map((_, i) => series.reduce((a, s) => a + (s.values[i] ?? 0), 0))
  const hi = Math.max(1, ...totals) * 1.1
  const innerW = Math.max(10, width - pad.left - pad.right)
  const innerH = height - pad.top - pad.bottom
  const band = n > 0 ? innerW / n : innerW
  const barW = clamp(band * 0.7, 2, 30)
  const y = (v: number) => pad.top + (1 - v / hi) * innerH
  const cx = (i: number) => pad.left + band * (i + 0.5)
  const ticks = niceTicks(0, hi, 3).filter((t) => t <= hi)
  const every = Math.max(1, Math.ceil(n / (width < 440 ? 4 : 7)))

  return (
    <div ref={ref} className={cn('relative select-none', className)} style={{ height }}>
      {width > 0 && n > 0 && (
        <svg
          width={width}
          height={height}
          className="block touch-pan-y"
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect()
            setHover(clamp(Math.floor((e.clientX - rect.left - pad.left) / band), 0, n - 1))
          }}
          onPointerLeave={() => setHover(null)}
          role="img"
          aria-label={series.map((s) => s.label).join(', ')}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} strokeDasharray="1 4" style={{ stroke: 'var(--rule-2)' }} />
              <text x={width - pad.right + 8} y={y(t)} dominantBaseline="central" style={{ fill: 'var(--ink-3)', fontFamily: 'var(--font-mono)', fontSize: 10 }}>
                {formatY(t)}
              </text>
            </g>
          ))}
          {labels.map((label, i) => {
            let acc = 0
            const ghost = ghostFrom !== undefined && i >= ghostFrom
            return (
              <g key={label} opacity={hover === null || hover === i ? (ghost ? 0.45 : 1) : ghost ? 0.3 : 0.55}>
                {series.map((s) => {
                  const v = s.values[i] ?? 0
                  if (v <= 0) return null
                  const top = y(acc + v)
                  const h = Math.max(0.5, y(acc) - top)
                  acc += v
                  return (
                    <rect key={s.key} x={cx(i) - barW / 2} y={top} width={barW} height={h} strokeWidth="1" style={{ fill: FILL[s.fill], stroke: 'var(--ink)' }} />
                  )
                })}
                {(i % every === 0 || i === n - 1) && (i === n - 1 || n - 1 - i >= every * 0.6) && (
                  <text x={cx(i)} y={height - 6} textAnchor="middle" style={{ fill: 'var(--ink-3)', fontFamily: 'var(--font-mono)', fontSize: 10 }}>
                    {formatLabel(label)}
                  </text>
                )}
              </g>
            )
          })}
          <line x1={pad.left} x2={width - pad.right} y1={height - pad.bottom} y2={height - pad.bottom} style={{ stroke: 'var(--ink)' }} />
        </svg>
      )}
      {hover !== null && width > 0 && (
        <Tooltip x={cx(hover)} width={width}>
          <div className="kicker mb-1">
            {formatLabel(labels[hover])}
            {ghostFrom !== undefined && hover >= ghostFrom ? ' · projected' : ''}
          </div>
          {series.map((s) =>
            (s.values[hover] ?? 0) > 0 ? (
              <div key={s.key} className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-1.5 text-ink-2">
                  <Swatch fill={s.fill} />
                  {s.label}
                </span>
                <span className="num font-medium">{formatY(s.values[hover])}</span>
              </div>
            ) : null,
          )}
          {series.length > 1 && (
            <div className="mt-1 flex justify-between border-t border-rule pt-1">
              <span className="text-ink-2">Total</span>
              <span className="num font-semibold">{formatY(totals[hover])}</span>
            </div>
          )}
        </Tooltip>
      )}
    </div>
  )
}

/** A row of thin score bars, 0–100. */
export function ScoreBars({ items }: { items: { label: string; value: number; hint?: string }[] }) {
  return (
    <div className="space-y-2.5">
      {items.map((it) => (
        <div key={it.label} title={it.hint}>
          <div className="mb-1 flex items-baseline justify-between text-[12.5px]">
            <span className="text-ink-2">{it.label}</span>
            <span className="num font-medium">{it.value}</span>
          </div>
          <div className="h-[7px] border border-ink bg-paper">
            <div
              className="h-full bg-ink"
              style={{
                width: `${clamp(it.value, 0, 100)}%`,
                backgroundImage: 'repeating-linear-gradient(135deg, var(--paper) 0 1px, transparent 1px 4px)',
              }}
            />
          </div>
        </div>
      ))}
    </div>
  )
}
