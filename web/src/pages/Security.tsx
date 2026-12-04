import { Star } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link, useParams } from 'react-router'
import { fmtBps, fmtCompact, fmtInt, fmtPct, fmtUsd, plural } from '@shared/format'
import { dayLabel, periodLabel } from '@shared/time'
import type { Candle, Fundamentals, SecurityDetail } from '@shared/types'
import { SOURCE_LABEL, SOURCES } from '@shared/valuation'
import { Certificate, sourceList } from '@/components/Certificate'
import { Bars, Legend, LineChart, ScoreBars, type ChartSeries } from '@/components/charts'
import { OpenOrders, OrderBook, Prints } from '@/components/OrderBook'
import { OrderTicket } from '@/components/OrderTicket'
import { Delta, LiveDelta, LivePrice, Money } from '@/components/Price'
import { Seal } from '@/components/Seal'
import { Empty, ErrorNote, Line, PageSkeleton, RangeTabs, Sheet, Stamp, Stat, Tabs } from '@/components/ui'
import { ChecksPanel } from '@/components/Verification'
import { ApiFailure } from '@/lib/api'
import { useQuote, useSimNow } from '@/lib/live'
import { useCandles, useFundamentals, useNews, useSecurity, useToggleWatch } from '@/lib/queries'
import { useSession } from '@/lib/session'
import { cn, daysUntil } from '@/lib/util'
import { Wire } from './Markets'

const RANGES = ['1M', '3M', '6M', '1Y', 'ALL'] as const
type Range = (typeof RANGES)[number]

function PriceChart({ sec, fundamentals }: { sec: SecurityDetail; fundamentals?: Fundamentals }) {
  const [range, setRange] = useState<Range>('6M')
  const [mode, setMode] = useState<'price' | 'total'>('price')
  const { data: candles } = useCandles(sec.ticker, range)
  const quote = useQuote(sec.ticker, sec.priceCents)

  const series = useMemo<{ labels: string[]; series: ChartSeries[] }>(() => {
    const rows: Candle[] = candles ?? []
    const labels = rows.map((c) => c.day)
    const closes = rows.map((c, i) => (i === rows.length - 1 && sec.status === 'trading' ? quote.price : c.c))
    if (mode === 'price') {
      return {
        labels,
        series: [
          { key: 'price', label: 'Price', values: closes, area: true },
          { key: 'model', label: 'Model value', values: rows.map((c) => c.fv), color: 'var(--accent)', dashed: true },
        ],
      }
    }
    // Total return: what a share bought at the offering is worth, counting every payout received since.
    const payouts = (fundamentals?.distributions ?? []).map((d) => ({ day: d.paidAt.slice(0, 10), cents: d.perShareCents }))
    let k = 0
    let paid = 0
    const total = rows.map((c, i) => {
      while (k < payouts.length && payouts[k].day <= c.day) paid += payouts[k++].cents
      return closes[i] + paid
    })
    return {
      labels,
      series: [
        { key: 'total', label: 'Price + payouts', values: total, area: true },
        { key: 'price', label: 'Price alone', values: closes, color: 'var(--ink-3)', width: 1.2 },
        { key: 'offer', label: 'Offer price', values: rows.map(() => sec.offerPriceCents), color: 'var(--accent)', dashed: true },
      ],
    }
  }, [candles, mode, fundamentals, quote.price, sec.offerPriceCents, sec.status])

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="seg">
          <button aria-pressed={mode === 'price'} onClick={() => setMode('price')} className="!h-7 !px-3">
            Price
          </button>
          <button aria-pressed={mode === 'total'} onClick={() => setMode('total')} className="!h-7 !px-3" title="Price plus every payout since listing">
            Total return
          </button>
        </div>
        <RangeTabs ranges={RANGES} value={range} onChange={setRange} />
      </div>
      <LineChart
        className="mt-3"
        height={300}
        labels={series.labels}
        series={series.series}
        formatY={(v) => fmtUsd(v)}
        formatLabel={(d) => dayLabel(d, range === 'ALL' || range === '1Y')}
        pulse={sec.status === 'trading'}
      />
      <div className="mt-2">
        <Legend
          items={
            mode === 'price'
              ? [
                  { label: 'Market price', line: 'var(--ink)' },
                  { label: 'Model value (discounted future payouts)', line: 'var(--accent)', dashed: true },
                ]
              : [
                  { label: 'Price + payouts received', line: 'var(--ink)' },
                  { label: 'Price alone', line: 'var(--ink-3)' },
                  { label: 'Offer price', line: 'var(--accent)', dashed: true },
                ]
          }
        />
      </div>
    </div>
  )
}

function Overview({ sec }: { sec: SecurityDetail }) {
  const now = useSimNow(4000)
  const { data: news } = useNews(sec.ticker)
  const v = sec.valuation
  return (
    <div className="grid gap-8 md:grid-cols-[1.25fr_1fr]">
      <div className="min-w-0 space-y-7">
        {sec.awaitingStatement && (
          <p className="rounded-sm border border-rule-2 bg-paper-2 px-3 py-2.5 text-[13px] leading-relaxed text-ink-2">
            <strong className="font-semibold text-ink">{periodLabel(sec.awaitingStatement)} has not been paid yet.</strong> {sec.creator.name}’s statement for the month is
            still to be confirmed; holders are paid as soon as it is.
          </p>
        )}
        <section>
          <div className="kicker">About</div>
          <p className="serif mt-2 text-[18px] leading-snug">{sec.creator.tagline}</p>
          <p className="mt-2 text-[14px] leading-relaxed text-ink-2">{sec.bio}</p>
          <div className="mt-4 space-y-1.5">
            {sec.platforms.map((p) => (
              <div key={p.platform} className="flex items-center gap-3 text-[12.5px]">
                <span className="w-24 shrink-0 text-ink-2">{p.platform}</span>
                <div className="h-[7px] flex-1 border border-ink bg-paper">
                  <div className="h-full bg-ink" style={{ width: `${p.share * 100}%` }} />
                </div>
                <span className="num w-9 text-right">{Math.round(p.share * 100)}%</span>
              </div>
            ))}
            <p className="pt-1 text-[11.5px] text-ink-3">Share of audience by platform · {fmtCompact(sec.subscribers)} subscribers in total</p>
          </div>
        </section>
        {sec.useOfFunds && (
          <section>
            <div className="kicker">What the raise was for</div>
            <p className="mt-2 text-[14px] leading-relaxed text-ink-2">
              {sec.useOfFunds} <span className="text-ink-3">Raised {fmtUsd(sec.raisedCents, { compact: true })} at {fmtUsd(sec.offerPriceCents)} a share.</span>
            </p>
          </section>
        )}
        <section>
          <div className="kicker border-b-[1.5px] border-ink pb-2">On the wire</div>
          <div className="pt-3">
            <Wire items={news ?? []} limit={6} />
          </div>
        </section>
      </div>

      <div className="min-w-0 space-y-6">
        {sec.nextPayout && (
          <div className="card-ink p-4">
            <div className="kicker flex items-center justify-between">
              <span>Next payout</span>
              <span>{daysUntil(`${sec.nextPayout.payDay}T00:00:00Z`, now)} market days</span>
            </div>
            <div className="mt-2 flex items-baseline gap-2">
              <span className="figure text-[34px]">{fmtUsd(sec.nextPayout.estPerShareCents, { decimals: 4 })}</span>
              <span className="text-[12.5px] text-ink-2">per share, estimated</span>
            </div>
            <p className="mt-2 text-[12.5px] leading-snug text-ink-2">
              For {periodLabel(sec.nextPayout.period)} revenue, paid on {dayLabel(sec.nextPayout.payDay)}. Whoever holds the shares at the close of the month is paid.
            </p>
            {sec.position && sec.position.quantity > 0 && (
              <div className="mt-3 border-t border-rule pt-2.5">
                <Line label={`Your ${fmtInt(sec.position.quantity)} shares`} value={<span className="text-up">{fmtUsd(sec.nextPayout.estPerShareCents * sec.position.quantity)}</span>} strong />
              </div>
            )}
          </div>
        )}
        {v && (
          <div>
            <div className="flex items-end justify-between border-b-[1.5px] border-ink pb-2">
              <div>
                <div className="kicker">CreatorX score</div>
                <div className="mt-1 text-[12.5px] text-ink-2">How dependable this income looks</div>
              </div>
              <div className="flex items-baseline gap-2">
                <span className="figure text-[44px]">{v.scores.grade}</span>
                <span className="num text-[13px] text-ink-3">{v.scores.overall}/100</span>
              </div>
            </div>
            <div className="pt-4">
              <ScoreBars
                items={[
                  { label: 'Growth', value: v.scores.growth, hint: 'How fast revenue has been growing' },
                  { label: 'Stability', value: v.scores.stability, hint: 'How steady revenue is from month to month' },
                  { label: 'Diversification', value: v.scores.diversification, hint: 'How many independent income sources' },
                  { label: 'Audience quality', value: v.scores.authenticity, hint: 'Engagement relative to audience size' },
                  { label: 'Consistency', value: v.scores.consistency, hint: 'How regular the upload schedule is' },
                ]}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function Financials({ sec, f }: { sec: SecurityDetail; f?: Fundamentals }) {
  const v = sec.valuation
  if (!f) return <PageSkeleton />
  const revenue = f.revenue.slice(-24)
  const fills = { ads: 'ink', sponsors: 'hatch', merch: 'dots', memberships: 'lines' } as const
  const projected = v ? v.projectedPerShare.slice(0, 12) : []
  const paid = f.distributions.slice(-12)
  const lastPeriod = revenue[revenue.length - 1]?.period
  return (
    <div className="space-y-10">
      <section>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <div className="kicker">Monthly revenue by source</div>
            <p className="mt-1 text-[12.5px] text-ink-2">
              This contract shares {fmtBps(sec.revenueShareBps, { decimals: 0 })} of {sourceList(sec.eligibleSources)}.
            </p>
          </div>
          <Legend items={SOURCES.map((s) => ({ label: SOURCE_LABEL[s] + (sec.eligibleSources.includes(s) ? '' : ' (not shared)'), fill: fills[s] }))} />
        </div>
        <Bars
          className="mt-3"
          height={230}
          labels={revenue.map((r) => r.period)}
          series={SOURCES.map((s) => ({ key: s, label: SOURCE_LABEL[s], values: revenue.map((r) => r[s]), fill: fills[s] }))}
          formatY={(x) => fmtUsd(x, { compact: true, decimals: 0 })}
          formatLabel={(p) => periodLabel(p, false) + (p.endsWith('-01') ? ` ’${p.slice(2, 4)}` : '')}
        />
      </section>

      <section className="grid gap-10 md:grid-cols-2">
        <div>
          <div className="kicker">Payout per share · paid, then projected</div>
          <p className="mt-1 text-[12.5px] text-ink-2">Solid bars were paid. Lighter bars are the model’s projection for the next twelve months.</p>
          <Bars
            className="mt-3"
            height={200}
            labels={[...paid.map((d) => d.period), ...projected.map((_, i) => `+${i + 1}`)]}
            series={[{ key: 'p', label: 'Per share', values: [...paid.map((d) => d.perShareCents), ...projected], fill: 'accent' }]}
            ghostFrom={paid.length}
            formatY={(x) => fmtUsd(x, { decimals: 3 })}
            formatLabel={(p) => (p.startsWith('+') ? p : periodLabel(p, false))}
          />
        </div>
        <div>
          <div className="kicker">Audience</div>
          <p className="mt-1 text-[12.5px] text-ink-2">Subscribers across platforms, as reported each month.</p>
          <LineChart
            className="mt-3"
            height={200}
            labels={revenue.map((r) => r.period)}
            series={[{ key: 'subs', label: 'Subscribers', values: revenue.map((r) => r.subscribers), area: true }]}
            formatY={(x) => fmtCompact(x)}
            formatLabel={(p) => periodLabel(p, false)}
          />
        </div>
      </section>

      {v && (
        <section>
          <div className="kicker border-b-[1.5px] border-ink pb-2">How the model values a share</div>
          <div className="grid gap-x-10 gap-y-6 pt-4 md:grid-cols-2">
            <div className="space-y-2">
              <Line label="Revenue run-rate (seasonally adjusted)" value={`${fmtUsd(v.runRateCents, { compact: true, decimals: 0 })} / mo`} />
              <Line label="Growth assumed, fading over time" value={fmtPct(v.growthAnnual, { sign: true })} />
              <Line label="Return investors should demand" value={fmtPct(v.discountRate)} />
              <Line label="Payouts left to value" value={`${v.remainingMonths} months`} />
              <Line label="Sum of projected payouts" value={fmtUsd(v.projectedPerShare.reduce((a, b) => a + b, 0))} />
              <Line label="Worth today (discounted)" value={fmtUsd(sec.fairValueCents ?? 0)} strong />
            </div>
            <div>
              <div className="text-[12.5px] text-ink-2">If things go worse or better than expected</div>
              <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                {(
                  [
                    ['Bear', v.scenarios.bear],
                    ['Base', v.scenarios.base],
                    ['Bull', v.scenarios.bull],
                  ] as const
                ).map(([label, cents], i) => (
                  <div key={label} className={cn('border px-2 py-3', i === 1 ? 'border-[1.5px] border-ink bg-card' : 'border-rule-2')}>
                    <div className="kicker">{label}</div>
                    <div className="num mt-1 text-[17px] font-medium">{fmtUsd(cents)}</div>
                  </div>
                ))}
              </div>
              <p className="mt-3 text-[12px] leading-relaxed text-ink-3">
                The model is a discounted cash-flow of the payouts a share is entitled to, as of {lastPeriod ? periodLabel(lastPeriod) : 'the last report'}. It is an
                estimate, it is often wrong, and it is not advice.
              </p>
            </div>
          </div>
        </section>
      )}
    </div>
  )
}

function Contract({ sec }: { sec: SecurityDetail }) {
  return (
    <div className="grid gap-10 lg:grid-cols-[1.1fr_1fr]">
      <Certificate
        terms={{
          ticker: sec.ticker,
          creator: sec.creator,
          revenueShareBps: sec.revenueShareBps,
          totalShares: sec.totalShares,
          termMonths: sec.termMonths,
          remainingMonths: sec.remainingMonths,
          endPeriod: sec.endPeriod,
          eligibleSources: sec.eligibleSources,
          paidPerShareCents: sec.paidPerShareCents,
        }}
      />
      <div className="space-y-6 text-[14px] leading-relaxed">
        <ChecksPanel v={sec.verification} offeringId={sec.offeringId} creatorName={sec.creator.name} />
        <div>
          <div className="kicker border-b-[1.5px] border-ink pb-2">What a share is</div>
          <ul className="mt-3 space-y-2.5 text-ink-2">
            <li>
              <strong className="font-semibold text-ink">A claim on revenue.</strong> {fmtBps(sec.revenueShareBps, { decimals: 0 })} of {sourceList(sec.eligibleSources)} is split
              across {fmtInt(sec.totalShares)} authorised shares ({fmtInt(sec.issuedShares)} issued) every month.
            </li>
            <li>
              <strong className="font-semibold text-ink">For a fixed term.</strong> {sec.termMonths} months from listing
              {sec.endPeriod ? `, ending with ${periodLabel(sec.endPeriod)} revenue` : ''}. After the last payout the share is worth nothing more.
            </li>
            <li>
              <strong className="font-semibold text-ink">Paid to whoever holds it.</strong> Shares held at the close of a month receive that month’s payout, even if they are
              listed for sale.
            </li>
          </ul>
        </div>
        <div>
          <div className="kicker border-b-[1.5px] border-ink pb-2">What it is not</div>
          <ul className="mt-3 space-y-2.5 text-ink-2">
            <li>Not ownership of the creator, their company, their channel or their content.</li>
            <li>Not a vote, and not a say in what they make.</li>
            <li>Not a promise of any return: if revenue falls, so do payouts.</li>
          </ul>
        </div>
        <div>
          <div className="kicker border-b-[1.5px] border-ink pb-2">What can go wrong</div>
          <ul className="mt-3 space-y-2.5 text-ink-2">
            <li>The creator burns out, is banned, or the audience moves on.</li>
            <li>A platform changes its rules or its rates overnight.</li>
            <li>There may be few buyers when you want to sell; the spread can be wide.</li>
            <li>The price normally declines toward zero as the remaining term shrinks.</li>
          </ul>
        </div>
      </div>
    </div>
  )
}

function PositionCard({ sec }: { sec: SecurityDetail }) {
  const p = sec.position
  const quote = useQuote(sec.ticker, sec.priceCents)
  if (!p || (p.quantity === 0 && p.incomeCents === 0)) return null
  const value = p.quantity * (sec.status === 'trading' ? quote.price : 0)
  const unrealized = value - p.costBasisCents
  return (
    <div>
      <div className="kicker border-b-[1.5px] border-ink pb-1.5">Your position</div>
      <div className="space-y-1.5 pt-2.5">
        <Line label="Shares" value={fmtInt(p.quantity) + (p.reserved > 0 ? ` (${fmtInt(p.reserved)} for sale)` : '')} />
        <Line label="Average cost" value={fmtUsd(p.avgCostCents)} />
        <Line label="Value" value={fmtUsd(value)} />
        <Line label="Unrealised" value={<Money cents={unrealized} signed tone />} />
        <Line label="Payouts received" value={<Money cents={p.incomeCents} tone />} />
        <Line label="Total return" value={<Money cents={unrealized + p.realizedCents + p.incomeCents} signed tone />} strong />
      </div>
    </div>
  )
}

export function Security() {
  const { ticker = '' } = useParams()
  const t = ticker.toUpperCase()
  const { user, session, openSignIn } = useSession()
  const { data: sec, error, refetch } = useSecurity(t)
  const { data: f } = useFundamentals(t)
  const watch = useToggleWatch(t)
  const [tab, setTab] = useState<'overview' | 'financials' | 'contract'>('overview')
  const [picked, setPicked] = useState<{ cents: number; n: number } | null>(null)
  const [tradeOpen, setTradeOpen] = useState(false)

  if (error && !sec) {
    const failure = error instanceof ApiFailure ? error : null
    if (failure?.code === 'NOT_LISTED') {
      return (
        <div className="py-16">
          <Empty
            title={`${t} is not trading yet.`}
            action={
              <Link className="btn btn-ink" to={`/offerings/${t}`}>
                See the offering
              </Link>
            }
          >
            Its offering is still open or in review. Shares start trading once it settles.
          </Empty>
        </div>
      )
    }
    if (failure?.status === 404) {
      return (
        <div className="py-16">
          <Empty
            title={`Nothing is listed as ${t}.`}
            action={
              <Link className="btn btn-ink" to="/markets">
                Browse the listings
              </Link>
            }
          />
        </div>
      )
    }
    return (
      <div className="py-10">
        <ErrorNote error={error} retry={() => void refetch()} />
      </div>
    )
  }
  if (!sec) return <PageSkeleton />

  const pick = (cents: number) => {
    setPicked({ cents, n: (picked?.n ?? 0) + 1 })
    if (window.matchMedia('(max-width: 1023px)').matches) setTradeOpen(true)
  }
  const trading = sec.status === 'trading'
  const vsModel = sec.fairValueCents ? sec.priceCents / sec.fairValueCents - 1 : null

  return (
    <div className="py-6 md:py-8">
      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0">
          {/* ------------------------------------------------------ header */}
          <header className="enter flex items-start gap-4">
            <Seal ticker={sec.ticker} hue={sec.creator.hue} size={72} className="hidden sm:block" />
            <div className="min-w-0 flex-1">
              <div className="kicker flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="num font-semibold text-ink">{sec.ticker}</span>
                <span>·</span>
                <span>{sec.creator.category}</span>
                <span>·</span>
                <span>{sec.creator.handle}</span>
              </div>
              <h1 className="display mt-1.5 text-[38px] md:text-[52px]">{sec.creator.name}</h1>
              {sec.subscribers > 0 && (
                <p className="mt-1.5 text-[14px] text-ink-2">
                  <span className="num font-semibold text-ink">{fmtCompact(sec.subscribers)}</span> subscribers across platforms
                </p>
              )}
            </div>
            <div className="flex shrink-0 flex-col items-end gap-2 pt-1">
              {sec.verification.simulated ? (
                <Stamp tone="muted">Demo creator</Stamp>
              ) : sec.verification.verified ? (
                <Stamp tone="accent">Verified</Stamp>
              ) : (
                <Stamp tone="muted">Unverified</Stamp>
              )}
              <button
                className="btn btn-ghost btn-sm gap-1.5 px-2"
                onClick={() => (user ? watch.mutate(!sec.watching) : openSignIn(session.demoMode ? 'Play money to keep a watchlist' : 'Sign in to keep a watchlist'))}
                aria-pressed={sec.watching}
              >
                <Star size={15} className={sec.watching ? 'fill-mark text-ink' : ''} />
                {sec.watching ? 'Watching' : 'Watch'}
              </button>
            </div>
          </header>

          <div className="enter mt-5 flex flex-wrap items-end gap-x-6 gap-y-2" style={{ animationDelay: '60ms' }}>
            <LivePrice ticker={sec.ticker} fallback={sec.priceCents} className="figure text-[60px] md:text-[72px]" flash={false} />
            <div className="pb-2 text-[14px] leading-tight">
              {trading ? (
                <LiveDelta ticker={sec.ticker} fallback={sec.priceCents} reference={sec.prevCloseCents} withAmount />
              ) : (
                <Stamp tone="muted">Matured</Stamp>
              )}
              <div className="kicker mt-1">{trading ? 'Today' : 'Final price'}</div>
            </div>
            <div className="pb-2 text-[14px] leading-tight">
              <Delta bps={sec.totalReturnBps} arrow={false} className="font-medium" />
              <div className="kicker mt-1" title="Price today plus all payouts so far, against the offer price">
                Total return since listing
              </div>
            </div>
          </div>

          {/* ------------------------------------------------------- chart */}
          <div className="enter mt-6" style={{ animationDelay: '120ms' }}>
            <PriceChart sec={sec} fundamentals={f} />
          </div>

          {/* ------------------------------------------------------- stats */}
          <div className="enter mt-7 grid grid-cols-2 gap-x-6 gap-y-5 border-y border-rule-2 py-5 md:grid-cols-4" style={{ animationDelay: '160ms' }}>
            <Stat label="Market value" value={fmtUsd(sec.marketCapCents, { compact: true })} sub={`${fmtInt(sec.issuedShares)} shares · ${plural(sec.holders, 'holder')}`} />
            <Stat
              label="Revenue shared"
              value={fmtBps(sec.revenueShareBps, { decimals: sec.revenueShareBps % 100 ? 1 : 0 })}
              sub={sec.eligibleSources.length === 4 ? 'of all revenue' : `of ${sec.eligibleSources.length} sources`}
              hint="The slice of the creator's revenue split across all shares each month"
            />
            <Stat label="Term left" value={`${sec.remainingMonths} mo`} sub={`of ${sec.termMonths} · ${sec.periodsPaid} paid`} hint="Monthly payouts remaining before the contract ends" />
            <Stat label="Paid so far" value={fmtUsd(sec.paidPerShareCents)} sub="per share, since listing" />
            <Stat
              label="Yield, last 12 mo"
              value={sec.yieldTtmBps !== null ? fmtBps(sec.yieldTtmBps, { decimals: 1 }) : '—'}
              sub="payouts ÷ price"
              hint="Payouts over the last twelve months as a share of today's price. Part of every payout is your own capital coming back."
            />
            <Stat
              label="Implied return"
              value={sec.irrBps !== null ? fmtBps(sec.irrBps, { decimals: 1, sign: true }) : '—'}
              sub="a year, if the model holds"
              hint="The annualised return of buying at today's price and collecting the projected payouts to the end of the term"
            />
            <Stat
              label="Model value"
              value={sec.fairValueCents ? fmtUsd(sec.fairValueCents) : '—'}
              sub={
                vsModel !== null ? (
                  <span className={vsModel < 0 ? 'text-up' : 'text-down'}>
                    price is {fmtPct(Math.abs(vsModel))} {vsModel < 0 ? 'below' : 'above'}
                  </span>
                ) : undefined
              }
              hint="Projected payouts for the rest of the term, discounted for time and risk"
            />
            <Stat
              label="Revenue last month"
              value={fmtUsd(sec.monthlyRevenueCents, { compact: true, decimals: 0 })}
              sub={`model growth ${fmtBps(sec.growthAnnualBps, { sign: true, decimals: 0 })} a year`}
            />
          </div>

          {/* -------------------------------------------------------- tabs */}
          <Tabs
            className="mt-8"
            value={tab}
            onChange={setTab}
            tabs={[
              { id: 'overview', label: 'Overview' },
              { id: 'financials', label: 'Financials' },
              { id: 'contract', label: 'What you own' },
            ]}
          />
          <div className="pt-6">
            {tab === 'overview' && <Overview sec={sec} />}
            {tab === 'financials' && <Financials sec={sec} f={f} />}
            {tab === 'contract' && <Contract sec={sec} />}
          </div>
        </div>

        {/* --------------------------------------------------------- rail */}
        <aside className="hidden min-w-0 lg:block">
          <div className="sticky top-[68px] space-y-7">
            <OrderTicket sec={sec} pickedPrice={picked} />
            <OpenOrders ticker={sec.ticker} />
            <PositionCard sec={sec} />
            {trading && (
              <>
                <OrderBook ticker={sec.ticker} onPick={pick} />
                <Prints ticker={sec.ticker} />
              </>
            )}
          </div>
        </aside>
      </div>

      {/* On a phone the book sits under the page and the ticket opens as a sheet. */}
      <div className="mt-10 space-y-8 lg:hidden">
        <OpenOrders ticker={sec.ticker} />
        <PositionCard sec={sec} />
        {trading && (
          <div className="grid gap-8 sm:grid-cols-2">
            <OrderBook ticker={sec.ticker} onPick={pick} />
            <Prints ticker={sec.ticker} />
          </div>
        )}
      </div>
      {trading && (
        <div className="fixed inset-x-0 bottom-14 z-30 border-t-[1.5px] border-ink bg-paper px-4 py-2.5 md:bottom-0 lg:hidden">
          <div className="mx-auto flex max-w-[1240px] items-center justify-between gap-3">
            <div className="min-w-0 leading-tight">
              <div className="num text-[12px] font-semibold">{sec.ticker}</div>
              <LivePrice ticker={sec.ticker} fallback={sec.priceCents} className="text-[16px] font-medium" />
            </div>
            <button className="btn btn-ink flex-1 sm:max-w-xs" onClick={() => setTradeOpen(true)}>
              Trade
            </button>
          </div>
        </div>
      )}
      <Sheet open={tradeOpen} onClose={() => setTradeOpen(false)} kicker={sec.creator.name} title={`Trade ${sec.ticker}`}>
        <div className="px-1 pb-2">
          <OrderTicket sec={sec} pickedPrice={picked} />
        </div>
      </Sheet>
    </div>
  )
}
