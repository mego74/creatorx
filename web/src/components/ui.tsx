import { X } from 'lucide-react'
import { useEffect, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router'
import { fmtCompact } from '@shared/format'
import type { CreatorCard } from '@shared/types'
import { ApiFailure } from '@/lib/api'
import { cn } from '@/lib/util'
import { Seal } from './Seal'

const STAMP_TONE = { ink: 'text-ink', accent: 'text-accent', up: 'text-up', down: 'text-down', muted: 'text-ink-3' }

export function Stamp({
  children,
  tone = 'ink',
  tilt = -3,
  className,
}: {
  children: ReactNode
  tone?: keyof typeof STAMP_TONE
  tilt?: number
  className?: string
}) {
  return (
    <span className={cn('stamp', STAMP_TONE[tone], className)} style={{ transform: `rotate(${tilt}deg)` }}>
      {children}
    </span>
  )
}

export function Stat({
  label,
  value,
  sub,
  hint,
  className,
}: {
  label: ReactNode
  value: ReactNode
  sub?: ReactNode
  hint?: string
  className?: string
}) {
  return (
    <div className={cn('min-w-0', className)} title={hint}>
      <div className={cn('kicker', hint && 'cursor-help underline decoration-dotted decoration-rule-2 underline-offset-[3px]')}>{label}</div>
      <div className="num mt-1 truncate text-[17px] leading-tight font-medium">{value}</div>
      {sub && <div className="mt-0.5 truncate text-[12px] text-ink-3">{sub}</div>}
    </div>
  )
}

export function SectionHead({
  kicker,
  title,
  children,
  className,
}: {
  kicker?: ReactNode
  title: ReactNode
  children?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex flex-wrap items-end justify-between gap-x-4 gap-y-2 border-b-[1.5px] border-ink pb-2', className)}>
      <div className="min-w-0">
        {kicker && <div className="kicker mb-1">{kicker}</div>}
        <h2 className="text-[22px] md:text-[26px]">{title}</h2>
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  )
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="rounded border border-dashed border-rule-2 px-6 py-10 text-center">
      <div className="serif text-xl italic">{title}</div>
      {children && <p className="mx-auto mt-2 max-w-md text-[13.5px] text-ink-2">{children}</p>}
      {action && <div className="mt-5 flex justify-center gap-2">{action}</div>}
    </div>
  )
}

export function ErrorNote({ error, retry }: { error: unknown; retry?: () => void }) {
  const message = error instanceof ApiFailure ? error.message : 'Something went wrong loading this.'
  return (
    <div className="rounded border-[1.5px] border-down bg-down-soft px-4 py-3 text-[13.5px]">
      <span className="font-semibold text-down">Could not load.</span> <span className="text-ink-2">{message}</span>
      {retry && (
        <button className="ml-2 font-semibold underline underline-offset-2" onClick={retry}>
          Try again
        </button>
      )}
    </div>
  )
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn('skeleton', className)} />
}

export function PageSkeleton() {
  return (
    <div className="space-y-5 py-8">
      <Skeleton className="h-10 w-2/3 max-w-md" />
      <Skeleton className="h-64 w-full" />
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-16" />
        ))}
      </div>
      <Skeleton className="h-40 w-full" />
    </div>
  )
}

/** Seal, name, ticker and audience: how a creator is shown in every list. */
export function CreatorLine({
  creator,
  ticker,
  size = 36,
  sub,
  subscribers,
  link = true,
}: {
  creator: CreatorCard
  ticker: string
  size?: number
  sub?: ReactNode
  /** How many people follow the creator, across platforms. Shown ahead of the category, which is what gets cut short in a narrow list. */
  subscribers?: number
  link?: boolean
}) {
  const body = (
    <span className="flex min-w-0 items-center gap-3">
      <Seal ticker={ticker} hue={creator.hue} size={size} />
      <span className="min-w-0">
        <span className="block truncate text-[14px] leading-tight font-semibold">{creator.name}</span>
        <span className="mt-0.5 block truncate text-[11.5px] leading-tight text-ink-3">
          <span className="num font-medium text-ink-2">{ticker}</span>
          <span className="mx-1.5">·</span>
          {sub ?? (
            <>
              {subscribers ? (
                <>
                  <span className="num font-medium text-ink-2">{fmtCompact(subscribers)}</span> subscribers
                  <span className="mx-1.5">·</span>
                </>
              ) : null}
              {creator.category}
            </>
          )}
        </span>
      </span>
    </span>
  )
  return link ? (
    <Link to={`/c/${ticker}`} className="block min-w-0 hover:[&_.truncate:first-child]:underline">
      {body}
    </Link>
  ) : (
    body
  )
}

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  className,
}: {
  tabs: { id: T; label: ReactNode }[]
  value: T
  onChange: (id: T) => void
  className?: string
}) {
  return (
    <div className={cn('scroll-x flex gap-6 border-b border-rule-2', className)} role="tablist">
      {tabs.map((t) => (
        <button
          key={t.id}
          role="tab"
          aria-selected={value === t.id}
          onClick={() => onChange(t.id)}
          className={cn(
            '-mb-px border-b-2 pb-2.5 text-[14px] font-semibold whitespace-nowrap transition-colors',
            value === t.id ? 'border-ink text-ink' : 'border-transparent text-ink-3 hover:text-ink',
          )}
        >
          {t.label}
        </button>
      ))}
    </div>
  )
}

export function RangeTabs<T extends string>({
  ranges,
  value,
  onChange,
}: {
  ranges: readonly T[]
  value: T
  onChange: (r: T) => void
}) {
  return (
    <div className="flex items-center gap-0.5">
      {ranges.map((r) => (
        <button
          key={r}
          aria-pressed={value === r}
          onClick={() => onChange(r)}
          className={cn(
            'num h-7 rounded-sm px-2 text-[11.5px] font-medium transition-colors',
            value === r ? 'bg-ink text-paper' : 'text-ink-3 hover:bg-paper-2 hover:text-ink',
          )}
        >
          {r}
        </button>
      ))}
    </div>
  )
}

/** A modal: a centred card on desktop, a bottom sheet on a phone. */
export function Sheet({
  open,
  onClose,
  kicker,
  title,
  children,
  wide = false,
}: {
  open: boolean
  onClose: () => void
  kicker?: string
  title: string
  children: ReactNode
  wide?: boolean
}) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    document.addEventListener('keydown', onKey)
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = overflow
    }
  }, [open, onClose])

  if (!open) return null
  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-end justify-center md:items-center md:p-6" role="dialog" aria-modal="true" aria-label={title}>
      <div className="absolute inset-0 bg-black/55" onClick={onClose} />
      <div
        className={cn(
          'pop relative max-h-[92dvh] w-full overflow-y-auto border-t-[1.5px] border-ink bg-paper md:rounded md:border-[1.5px] md:shadow-[6px_6px_0_var(--shadow)]',
          wide ? 'md:max-w-2xl' : 'md:max-w-[440px]',
        )}
      >
        <div className="flex items-start justify-between gap-4 px-5 pt-5">
          <div>
            {kicker && <div className="kicker mb-1.5">{kicker}</div>}
            <h2 className="text-[26px]">{title}</h2>
          </div>
          <button className="btn btn-ghost btn-sm -mt-1 -mr-2 px-2" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="px-5 pt-4 pb-6">{children}</div>
      </div>
    </div>,
    document.body,
  )
}

/** Small-print row used on tickets and receipts: a label, dots, a value. */
export function Line({ label, value, strong = false, className }: { label: ReactNode; value: ReactNode; strong?: boolean; className?: string }) {
  return (
    <div className={cn('flex items-baseline gap-2 text-[13px]', strong && 'text-[14px] font-semibold', className)}>
      <span className={strong ? '' : 'text-ink-2'}>{label}</span>
      <span className="mb-[3px] flex-1 border-b border-dotted border-rule-2" />
      <span className="num">{value}</span>
    </div>
  )
}
