import { ArrowRight } from 'lucide-react'
import { Link } from 'react-router'
import { fmtBps, fmtCompact, fmtInt, fmtUsd, plural } from '@shared/format'
import type { OfferingView } from '@shared/types'
import { Seal } from '@/components/Seal'
import { CreatorLine, Empty, ErrorNote, PageSkeleton, SectionHead, Stamp } from '@/components/ui'
import { useSimNow } from '@/lib/live'
import { useOfferings } from '@/lib/queries'
import { useSession } from '@/lib/session'
import { cn, daysUntil, shortDate } from '@/lib/util'

export function OfferingProgress({ o, className }: { o: OfferingView; className?: string }) {
  const pct = (o.sharesSubscribed / o.sharesOffered) * 100
  const min = (o.minShares / o.sharesOffered) * 100
  return (
    <div className={className}>
      <div className="progress" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
        <i style={{ width: `${Math.min(100, pct)}%` }} />
        {o.status === 'live' && pct < min && <b style={{ left: `${min}%` }} title={`Minimum to settle: ${Math.round(min)}%`} />}
      </div>
      <div className="mt-1.5 flex items-baseline justify-between gap-3 text-[12px] text-ink-2">
        <span>
          <span className="num font-semibold text-ink">{Math.round(pct)}%</span> subscribed · {plural(o.investors, 'investor')}
        </span>
        <span className="num">
          {fmtUsd(o.raisedCents, { compact: true })} of {fmtUsd(o.targetCents, { compact: true })}
        </span>
      </div>
    </div>
  )
}

/** How the offer price compares with the model, in words. */
export function priceVerdict(o: OfferingView): { label: string; tone: 'up' | 'ink' | 'down'; pct: number } | null {
  if (!o.fairValueCents) return null
  const ratio = o.priceCents / o.fairValueCents
  const pct = ratio - 1
  if (ratio <= 0.9) return { label: 'Priced below the model', tone: 'up', pct }
  if (ratio <= 1.07) return { label: 'Priced near the model', tone: 'ink', pct }
  return { label: 'Priced above the model', tone: 'down', pct }
}

function Poster({ o }: { o: OfferingView }) {
  const now = useSimNow(4000)
  const verdict = priceVerdict(o)
  const days = o.closesAt ? daysUntil(o.closesAt, now) : null
  return (
    <Link to={`/offerings/${o.id}`} className="card-ink group flex flex-col p-5 transition-transform duration-200 hover:-translate-x-0.5 hover:-translate-y-0.5">
      <div className="flex items-start justify-between gap-3">
        <div className="kicker flex items-center gap-1.5 text-up">
          <i className="blink size-1.5 rounded-full bg-up" />
          Open{days !== null ? ` · ${days === 0 ? 'closes today' : `${plural(days, 'day')} left`}` : ''}
        </div>
        <span className="num border border-ink px-1.5 text-[11.5px] leading-5 font-semibold" title="CreatorX score">
          {o.grade}
        </span>
      </div>
      <div className="mt-4 flex items-center gap-4">
        <Seal ticker={o.ticker} hue={o.creator.hue} size={76} />
        <div className="min-w-0">
          <div className="num text-[12px] font-semibold text-ink-2">{o.ticker}</div>
          <h3 className="display mt-0.5 text-[28px] leading-none">{o.creator.name}</h3>
          <div className="kicker mt-1.5">
            {o.subscribers > 0 && `${fmtCompact(o.subscribers)} subscribers · `}
            {o.creator.category}
          </div>
        </div>
      </div>
      <p className="serif mt-4 text-[15.5px] leading-snug text-ink-2 italic">{o.creator.tagline}</p>

      <div className="mt-4 grid grid-cols-3 gap-3 border-y border-rule-2 py-3">
        <div>
          <div className="kicker">Shares</div>
          <div className="num mt-0.5 text-[15px] font-medium">{fmtBps(o.revenueShareBps, { decimals: o.revenueShareBps % 100 ? 1 : 0 })}</div>
          <div className="text-[11px] text-ink-3">of revenue</div>
        </div>
        <div>
          <div className="kicker">For</div>
          <div className="num mt-0.5 text-[15px] font-medium">{o.termMonths} mo</div>
          <div className="text-[11px] text-ink-3">of payouts</div>
        </div>
        <div>
          <div className="kicker">At</div>
          <div className="num mt-0.5 text-[15px] font-medium">{fmtUsd(o.priceCents)}</div>
          <div className="text-[11px] text-ink-3">a share</div>
        </div>
      </div>

      <OfferingProgress o={o} className="mt-4" />

      <div className="mt-4 flex items-center justify-between gap-3 pt-1 text-[12.5px]">
        {verdict ? (
          <span className={cn(verdict.tone === 'up' ? 'text-up' : verdict.tone === 'down' ? 'text-down' : 'text-ink-2')}>
            {verdict.label}
            {o.irrBps !== null && <span className="text-ink-3"> · {fmtBps(o.irrBps, { decimals: 0, sign: true })}/yr implied</span>}
          </span>
        ) : (
          <span />
        )}
        <span className="inline-flex items-center gap-1 font-semibold">
          View <ArrowRight size={14} className="transition-transform group-hover:translate-x-0.5" />
        </span>
      </div>
    </Link>
  )
}

function Row({ o }: { o: OfferingView }) {
  const now = useSimNow(8000)
  const closed = o.status === 'funded' || o.status === 'failed'
  return (
    <Link to={o.status === 'funded' ? `/c/${o.ticker}` : `/offerings/${o.id}`} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-rule py-3.5 hover:bg-paper-2">
      <CreatorLine creator={o.creator} ticker={o.ticker} subscribers={o.subscribers} link={false} size={40} />
      <div className="flex items-center gap-6 text-[13px]">
        <span className="num hidden text-ink-2 sm:inline">
          {fmtBps(o.revenueShareBps, { decimals: 0 })} · {o.termMonths} mo · {fmtUsd(o.priceCents)}
        </span>
        <span className="num hidden text-ink-2 md:inline">{fmtUsd(o.targetCents, { compact: true })}</span>
        {o.status === 'upcoming' && (
          <span className="kicker w-40 text-right whitespace-nowrap">{o.opensAt ? `Opens in ${plural(daysUntil(o.opensAt, now), 'day')}` : 'Opening soon'}</span>
        )}
        {o.status === 'in_review' && <Stamp tone="muted">In review</Stamp>}
        {closed && (
          <span className="flex w-36 items-center justify-end gap-3">
            <span className="kicker">{o.closesAt ? shortDate(o.closesAt) : ''}</span>
            {o.status === 'funded' ? (
              <Stamp tone="up">Funded {Math.round((o.sharesSubscribed / o.sharesOffered) * 100)}%</Stamp>
            ) : (
              <Stamp tone="down">Unfunded</Stamp>
            )}
          </span>
        )}
      </div>
    </Link>
  )
}

export function Offerings() {
  const { data, error, refetch } = useOfferings()
  const { session } = useSession()
  if (error && !data) {
    return (
      <div className="py-10">
        <ErrorNote error={error} retry={() => void refetch()} />
      </div>
    )
  }
  if (!data) return <PageSkeleton />

  const live = data.filter((o) => o.status === 'live')
  const upcoming = data
    .filter((o) => o.status === 'upcoming' || o.status === 'in_review')
    .sort((a, b) => (a.opensAt ?? '').localeCompare(b.opensAt ?? ''))
  const closed = data.filter((o) => o.status === 'funded' || o.status === 'failed')

  return (
    <div className="py-6 md:py-10">
      <header className="enter max-w-3xl">
        <div className="kicker">The primary market</div>
        <h1 className="display mt-2 text-[44px] md:text-[64px]">New offerings</h1>
        <p className="serif mt-4 text-[18px] leading-snug text-ink-2">
          Before a creator trades, their revenue share is sold at one fixed price. Your money waits in escrow until the offering closes. If it misses its minimum, everyone is
          refunded in full and nothing lists.
        </p>
      </header>

      <section className="enter mt-10" style={{ animationDelay: '80ms' }}>
        <SectionHead kicker={`${fmtInt(live.length)} open`} title="Open now" />
        {live.length === 0 ? (
          <div className="pt-6">
            <Empty
              title="No offering is open this minute."
              action={
                <Link to="/studio" className="btn btn-ink">
                  List your own revenue
                </Link>
              }
            >
              {session.realTime
                ? 'Offerings open one at a time, once a creator has passed every check. Any creator can apply to list.'
                : 'New ones open on a schedule, and any creator can apply to list. In the meantime, everything already listed is trading.'}
            </Empty>
          </div>
        ) : (
          <div className="grid gap-6 pt-6 md:grid-cols-2 xl:grid-cols-3">
            {live.map((o) => (
              <Poster key={o.id} o={o} />
            ))}
          </div>
        )}
      </section>

      {upcoming.length > 0 && (
        <section className="enter mt-12" style={{ animationDelay: '140ms' }}>
          <SectionHead kicker="On the calendar" title="Opening soon" />
          {upcoming.map((o) => (
            <Row key={o.id} o={o} />
          ))}
        </section>
      )}

      {closed.length > 0 && (
        <section className="enter mt-12" style={{ animationDelay: '200ms' }}>
          <SectionHead kicker="Last two months" title="Recently closed" />
          {closed.map((o) => (
            <Row key={o.id} o={o} />
          ))}
        </section>
      )}
    </div>
  )
}
