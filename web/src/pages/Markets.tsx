import { ArrowDown, ArrowUp, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { fmtBps, fmtCompact, fmtUsd, plural } from '@shared/format'
import { dayLabel } from '@shared/time'
import type { NewsItem, SecuritySummary } from '@shared/types'
import { LineChart, Spark } from '@/components/charts'
import { Delta, LiveDelta, LivePrice } from '@/components/Price'
import { CreatorLine, Empty, ErrorNote, PageSkeleton, RangeTabs, SectionHead, Stat } from '@/components/ui'
import { useLiveNews, useSimNow } from '@/lib/live'
import { useMarket, useOfferings } from '@/lib/queries'
import { useSession } from '@/lib/session'
import { cn, daysUntil, relativeDay } from '@/lib/util'
import { venueHref, WAITLIST_HREF } from '@/lib/venue'

const NEWS_LABEL: Record<string, string> = {
  distribution: 'Payout',
  viral: 'Breakout',
  slump: 'Slowdown',
  sponsor: 'Sponsor',
  milestone: 'Milestone',
  listing: 'New listing',
  offering_open: 'Offering',
  offering_failed: 'Unfunded',
  matured: 'Matured',
}

export function Wire({ items, limit = 8, hidePayouts = false }: { items: NewsItem[]; limit?: number; hidePayouts?: boolean }) {
  const now = useSimNow(10_000)
  const live = useLiveNews()
  const merged = useMemo(() => {
    const seen = new Set<string>()
    const out: NewsItem[] = []
    for (const n of [...live, ...items]) {
      const key = `${n.title}|${n.simTime.slice(0, 10)}`
      if (seen.has(key) || (hidePayouts && n.type === 'distribution')) continue
      seen.add(key)
      out.push(n)
    }
    return out.slice(0, limit)
  }, [live, items, limit, hidePayouts])

  if (merged.length === 0) return <p className="py-6 text-[13px] text-ink-3">Quiet on the wire.</p>
  return (
    <ol>
      {merged.map((n, i) => (
        <li key={`${n.title}-${n.simTime}-${i}`} className="border-b border-rule py-3 first:pt-0 last:border-0">
          <div className="kicker flex items-center gap-2">
            <span className={cn(n.type === 'slump' || n.type === 'offering_failed' ? 'text-down' : n.type === 'viral' || n.type === 'listing' ? 'text-up' : '')}>
              {NEWS_LABEL[n.type] ?? n.type}
            </span>
            {n.ticker && (
              <Link to={`/c/${n.ticker}`} className="text-ink-2 hover:underline">
                {n.ticker}
              </Link>
            )}
            <span className="ml-auto">{relativeDay(n.simTime, now)}</span>
          </div>
          <div className="serif mt-1 text-[16px] leading-snug">{n.title}</div>
          <p className="mt-0.5 text-[12.5px] leading-snug text-ink-2">{n.body}</p>
        </li>
      ))}
    </ol>
  )
}

type SortKey = 'cap' | 'price' | 'day' | 'yield' | 'irr' | 'model' | 'term' | 'score' | 'name'
const discount = (s: SecuritySummary) => (s.fairValueCents ? s.priceCents / s.fairValueCents - 1 : 0)
const dayBps = (s: SecuritySummary) => (s.prevCloseCents > 0 ? (s.priceCents / s.prevCloseCents - 1) * 10_000 : 0)
const SORT: Record<SortKey, (s: SecuritySummary) => number | string> = {
  cap: (s) => s.marketCapCents,
  price: (s) => s.priceCents,
  day: dayBps,
  yield: (s) => s.yieldTtmBps ?? -1,
  irr: (s) => s.irrBps ?? -99999,
  model: discount,
  term: (s) => s.remainingMonths,
  score: (s) => s.score,
  name: (s) => s.creator.name.toLowerCase(),
}

function Mover({ title, hint, items, value }: { title: string; hint: string; items: SecuritySummary[]; value: (s: SecuritySummary) => React.ReactNode }) {
  return (
    <div>
      <div className="kicker border-b border-ink pb-1.5" title={hint}>
        {title}
      </div>
      {items.map((s) => (
        <Link key={s.ticker} to={`/c/${s.ticker}`} className="flex items-center justify-between gap-3 border-b border-rule py-2 last:border-0 hover:bg-paper-2">
          <CreatorLine creator={s.creator} ticker={s.ticker} subscribers={s.subscribers} size={30} link={false} />
          <span className="text-right text-[13px]">{value(s)}</span>
        </Link>
      ))}
    </div>
  )
}

function Grade({ grade }: { grade: string }) {
  return <span className="num inline-grid h-6 min-w-7 place-items-center border border-ink px-1 text-[11.5px] font-semibold">{grade}</span>
}

/** A market nobody has listed on yet: the real one, until its first creator has been checked and funded. */
function NothingListed({ offeringsOpen }: { offeringsOpen: number }) {
  return (
    <div className="py-10 md:py-16">
      <div className="mx-auto max-w-2xl">
        <div className="kicker">The real market</div>
        <h1 className="mt-2 text-[38px] leading-[1.05] md:text-[54px]">No creators are listed yet.</h1>
        <p className="serif mt-5 text-[19px] leading-snug text-ink-2">
          Nothing here is invented. A creator is listed only after their channel, their revenue, a signed agreement and the way their share is collected have all
          been checked, and after their offering has been funded.
        </p>
        <div className="mt-7 border-t-[1.5px] border-ink text-[14.5px]">
          {[
            ['Want to invest', offeringsOpen > 0 ? 'An offering is open now: back it before it lists' : 'Join the waiting list and hear when the first creator lists'],
            ['A creator', 'Apply in the Studio. It shows what the money will cost you before you commit'],
            ['Just looking', 'The demo has eighteen invented creators, play money and a fast clock'],
          ].map(([k, v]) => (
            <div key={k} className="flex items-baseline justify-between gap-6 border-b border-rule py-3">
              <span className="kicker shrink-0">{k}</span>
              <span className="text-right">{v}</span>
            </div>
          ))}
        </div>
        <div className="mt-7 flex flex-wrap gap-3">
          {offeringsOpen > 0 ? (
            <Link className="btn btn-ink btn-lg" to="/offerings">
              See the open offering
            </Link>
          ) : (
            <a className="btn btn-ink btn-lg" href={WAITLIST_HREF}>
              Join the waiting list
            </a>
          )}
          <Link className="btn btn-lg" to="/studio">
            Apply as a creator
          </Link>
          <a className="btn btn-lg" href={venueHref('demo')}>
            Try the demo
          </a>
        </div>
      </div>
    </div>
  )
}

export function Markets() {
  const { data, error, refetch } = useMarket()
  const { data: offerings } = useOfferings()
  const { session } = useSession()
  const navigate = useNavigate()
  const now = useSimNow(10_000)
  const [range, setRange] = useState<'3M' | '6M' | '1Y'>('6M')
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'cap', dir: -1 })
  const [category, setCategory] = useState('All')
  const [query, setQuery] = useState('')

  const trading = useMemo(() => (data?.securities ?? []).filter((s) => s.status === 'trading'), [data])
  const matured = useMemo(() => (data?.securities ?? []).filter((s) => s.status === 'matured'), [data])
  const categories = useMemo(() => ['All', ...[...new Set(trading.map((s) => s.creator.category))].sort()], [trading])
  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const f = SORT[sort.key]
    return trading
      .filter((s) => category === 'All' || s.creator.category === category)
      .filter((s) => !needle || s.ticker.toLowerCase().includes(needle) || s.creator.name.toLowerCase().includes(needle))
      .sort((a, b) => {
        const x = f(a)
        const y = f(b)
        return (x < y ? -1 : x > y ? 1 : 0) * sort.dir
      })
  }, [trading, category, query, sort])

  if (error && !data) return <div className="py-10"><ErrorNote error={error} retry={() => void refetch()} /></div>
  if (!data) return <PageSkeleton />

  const days = range === '3M' ? 91 : range === '6M' ? 182 : 365
  const index = data.index.slice(-days)
  const last = index[index.length - 1]?.value ?? 1000
  const first = index[0]?.value ?? last
  const month = data.index[Math.max(0, data.index.length - 31)]?.value ?? last
  const live = (offerings ?? []).filter((o) => o.status === 'live')

  // A market with nothing on it has no index, no movers and no table worth drawing.
  if (data.securities.length === 0) {
    return session.venue === 'demo' ? (
      <div className="py-16">
        <Empty title="The demo market is being set up.">It will be back in a moment.</Empty>
      </div>
    ) : (
      <NothingListed offeringsOpen={live.length} />
    )
  }

  const th = (key: SortKey, label: string, className = '', hint?: string) => (
    <th className={cn('r', className)} aria-sort={sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined} title={hint}>
      <button className="inline-flex items-center gap-1 hover:text-ink" onClick={() => setSort({ key, dir: sort.key === key ? (sort.dir === 1 ? -1 : 1) : -1 })}>
        {label}
        {sort.key === key && (sort.dir === 1 ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
      </button>
    </th>
  )

  return (
    <div className="py-6 md:py-8">
      <div className="grid gap-8 lg:grid-cols-[1.9fr_1fr]">
        <section className="enter min-w-0">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <div className="kicker">CX Composite · every listing, equally weighted</div>
              <div className="mt-1.5 flex items-baseline gap-3">
                <span className="figure text-[52px] md:text-[64px]">{last.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                <span className="flex flex-col text-[13px] leading-tight">
                  <Delta bps={Math.round((last / month - 1) * 10_000)} />
                  <span className="kicker mt-0.5">30 days</span>
                </span>
              </div>
            </div>
            <RangeTabs ranges={['3M', '6M', '1Y'] as const} value={range} onChange={setRange} />
          </div>
          <LineChart
            className="mt-3"
            height={230}
            labels={index.map((p) => p.day)}
            series={[{ key: 'index', label: 'CX Composite', values: index.map((p) => p.value), area: true, color: last >= first ? 'var(--ink)' : 'var(--ink)' }]}
            formatY={(v) => v.toFixed(0)}
            formatLabel={(d) => dayLabel(d)}
            pulse
          />
          <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-4 border-t border-rule pt-4 md:grid-cols-4">
            <Stat label="Market value" value={fmtUsd(data.stats.marketCapCents, { compact: true })} sub={plural(data.stats.listed, 'listing')} />
            <Stat label="Paid to investors" value={fmtUsd(data.stats.paidAllTimeCents, { compact: true })} sub="all time, in monthly payouts" />
            <Stat label="Raised by creators" value={fmtUsd(data.stats.raisedAllTimeCents, { compact: true })} sub="through offerings" />
            <Stat label="Traded today" value={fmtUsd(data.stats.volumeTodayCents, { compact: true })} sub={`${fmtCompact(data.stats.investors)} holders`} />
          </div>
        </section>

        <aside className="enter min-w-0" style={{ animationDelay: '80ms' }}>
          <div className="kicker border-b-[1.5px] border-ink pb-2">The wire</div>
          <div className="pt-3">
            <Wire items={data.news} limit={5} hidePayouts />
          </div>
          {live.length > 0 && (
            <Link to="/offerings" className="card-ink mt-4 block p-3.5 transition-transform hover:-translate-y-0.5">
              <div className="kicker flex items-center gap-1.5 text-up">
                <i className="blink size-1.5 rounded-full bg-up" />
                {plural(live.length, 'offering')} open now
              </div>
              <div className="mt-2 space-y-1.5">
                {live.slice(0, 3).map((o) => (
                  <div key={o.id} className="flex items-center justify-between gap-3 text-[13px]">
                    <span className="truncate">
                      <span className="num font-semibold">{o.ticker}</span> <span className="text-ink-2">{o.creator.name}</span>
                    </span>
                    <span className="num shrink-0 text-ink-2">
                      {Math.round((o.sharesSubscribed / o.sharesOffered) * 100)}% · {o.closesAt ? `${daysUntil(o.closesAt, now)}d left` : ''}
                    </span>
                  </div>
                ))}
              </div>
            </Link>
          )}
        </aside>
      </div>

      <section className="enter mt-10 grid gap-6 md:grid-cols-3" style={{ animationDelay: '120ms' }}>
        <Mover
          title="Moving today"
          hint="Largest price moves since yesterday's close"
          items={[...trading].sort((a, b) => Math.abs(dayBps(b)) - Math.abs(dayBps(a))).slice(0, 3)}
          value={(s) => <LiveDelta ticker={s.ticker} fallback={s.priceCents} reference={s.prevCloseCents} />}
        />
        <Mover
          title="Furthest below the model"
          hint="Price compared with the valuation model's estimate of fair value"
          items={[...trading].sort((a, b) => discount(a) - discount(b)).slice(0, 3)}
          value={(s) => <span className={cn('num', discount(s) < 0 ? 'text-up' : 'text-down')}>{fmtBps(Math.round(discount(s) * 10_000), { sign: true, decimals: 1 })}</span>}
        />
        <Mover
          title="Paying the most"
          hint="Payouts over the last 12 months as a share of today's price"
          items={[...trading].sort((a, b) => (b.yieldTtmBps ?? 0) - (a.yieldTtmBps ?? 0)).slice(0, 3)}
          value={(s) => <span className="num">{s.yieldTtmBps !== null ? fmtBps(s.yieldTtmBps, { decimals: 1 }) : '—'}</span>}
        />
      </section>

      <section className="enter mt-10" style={{ animationDelay: '160ms' }}>
        <SectionHead kicker={`${plural(rows.length, 'creator')} trading`} title="The listings">
          <div className="relative">
            <Search size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-3" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter"
              aria-label="Filter listings"
              className="h-8 w-36 rounded-sm border border-rule-2 bg-transparent pr-2 pl-8 text-[13px] placeholder:text-ink-3 focus:border-ink focus:outline-none"
            />
          </div>
        </SectionHead>
        <div className="scroll-x -mx-4 flex gap-1.5 px-4 py-3 md:mx-0 md:flex-wrap md:px-0">
          {categories.map((c) => (
            <button key={c} className="chip" aria-pressed={category === c} onClick={() => setCategory(c)}>
              {c}
            </button>
          ))}
        </div>

        <div className="scroll-x -mx-4 md:mx-0">
          <table className="sheet min-w-[560px] md:min-w-0">
            <thead>
              <tr>
                <th className="pl-4 md:pl-2.5">
                  <button className="hover:text-ink" onClick={() => setSort({ key: 'name', dir: sort.key === 'name' && sort.dir === 1 ? -1 : 1 })}>
                    Creator
                  </button>
                </th>
                {th('price', 'Price')}
                {th('day', 'Today')}
                <th className="r hidden sm:table-cell">30 days</th>
                {th('cap', 'Value', 'hidden lg:table-cell', 'Price × shares outstanding')}
                {th('yield', 'Yield', '', 'Payouts over the last 12 months ÷ price')}
                {th('irr', 'Implied return', 'hidden md:table-cell', 'Annualised return at this price if the model projection holds')}
                {th('model', 'vs model', 'hidden md:table-cell', 'Price relative to the model’s fair value')}
                {th('term', 'Term left', 'hidden lg:table-cell', 'Months of payouts remaining on the contract')}
                {th('score', 'Grade', 'pr-4 md:pr-2.5', 'CreatorX score: growth, stability, diversification, audience')}
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s.ticker} className="link" onClick={() => navigate(`/c/${s.ticker}`)}>
                  <td className="max-w-[230px] pl-4 md:max-w-[290px] md:pl-2.5">
                    <CreatorLine creator={s.creator} ticker={s.ticker} subscribers={s.subscribers} />
                  </td>
                  <td className="r font-medium">
                    <LivePrice ticker={s.ticker} fallback={s.priceCents} />
                  </td>
                  <td className="r">
                    <LiveDelta ticker={s.ticker} fallback={s.priceCents} reference={s.prevCloseCents} />
                  </td>
                  <td className="hidden sm:table-cell">
                    <Spark values={s.spark} className="ml-auto" />
                  </td>
                  <td className="r num hidden lg:table-cell">{fmtUsd(s.marketCapCents, { compact: true })}</td>
                  <td className="r num">{s.yieldTtmBps !== null ? fmtBps(s.yieldTtmBps, { decimals: 1 }) : '—'}</td>
                  <td className="r num hidden md:table-cell">{s.irrBps !== null ? fmtBps(s.irrBps, { decimals: 1, sign: true }) : '—'}</td>
                  <td className={cn('r num hidden md:table-cell', discount(s) < 0 ? 'text-up' : 'text-down')}>
                    {s.fairValueCents ? fmtBps(Math.round(discount(s) * 10_000), { sign: true, decimals: 1 }) : '—'}
                  </td>
                  <td className="r num hidden lg:table-cell">{s.remainingMonths} mo</td>
                  <td className="r pr-4 md:pr-2.5">
                    <Grade grade={s.grade} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && <p className="py-8 text-center text-[13.5px] text-ink-3">No listings match that filter.</p>}
        </div>

        {matured.length > 0 && (
          <p className="mt-4 text-[12.5px] text-ink-3">
            Matured contracts:{' '}
            {matured.map((s, i) => (
              <span key={s.ticker}>
                {i > 0 && ', '}
                <Link to={`/c/${s.ticker}`} className="num underline underline-offset-2">
                  {s.ticker}
                </Link>
              </span>
            ))}
          </p>
        )}
        <p className="mt-5 max-w-3xl text-[12px] leading-relaxed text-ink-3">
          A revenue share pays out and then ends, so its price tends to fall as the contract runs down. <strong className="font-semibold text-ink-2">Implied return</strong> accounts
          for that; price change alone does not.{' '}
          {session.realTime ? 'Revenue figures are stated by each creator and confirmed by staff.' : 'All figures are simulated.'} None of this is investment advice.
        </p>
      </section>
    </div>
  )
}
