import { useRef, useState } from 'react'
import { Link, useParams } from 'react-router'
import { fmtBps, fmtCompact, fmtInt, fmtPct, fmtUsd, plural } from '@shared/format'
import { periodLabel } from '@shared/time'
import type { OfferingView } from '@shared/types'
import { SOURCE_LABEL, SOURCES } from '@shared/valuation'
import { Certificate, sourceList } from '@/components/Certificate'
import { Bars, Legend, ScoreBars } from '@/components/charts'
import { Seal } from '@/components/Seal'
import { Empty, ErrorNote, Line, PageSkeleton, Stamp, Stat } from '@/components/ui'
import { ChecksPanel } from '@/components/Verification'
import { ApiFailure, newKey } from '@/lib/api'
import { useSimNow } from '@/lib/live'
import { useFundamentals, useOffering, usePortfolio, useSubscribe } from '@/lib/queries'
import { useSession } from '@/lib/session'
import { useToast } from '@/lib/toast'
import { daysUntil, shortDateYear } from '@/lib/util'
import { OfferingProgress, priceVerdict } from './Offerings'

function SubscribeTicket({ o }: { o: OfferingView }) {
  const { user, session, openSignIn } = useSession()
  const { data: pf } = usePortfolio()
  const subscribe = useSubscribe(o.id)
  const toast = useToast()
  const now = useSimNow(4000)
  const [qty, setQty] = useState('25')
  const [error, setError] = useState<string | null>(null)
  const attempt = useRef<{ shares: number; key: string } | null>(null)

  const shares = Number(qty) || 0
  const cost = shares * o.priceCents
  const left = o.sharesOffered - o.sharesSubscribed
  const room = Math.max(0, Math.min(left, o.maxSharesPerInvestor - o.mySubscribedShares))
  const buyingPower = pf?.buyingPowerCents ?? 0
  const perShare = o.valuation?.projectedPerShare ?? []
  const firstYear = perShare.slice(0, 12).reduce((a, b) => a + b, 0)

  if (o.status !== 'live') {
    return (
      <div className="card-ink p-5">
        {o.status === 'upcoming' && (
          <>
            <div className="kicker">Not open yet</div>
            <p className="serif mt-2 text-[20px] leading-snug">
              Opens {o.opensAt ? `in ${plural(daysUntil(o.opensAt, now), 'market day')}` : 'soon'} at {fmtUsd(o.priceCents)} a share.
            </p>
          </>
        )}
        {o.status === 'in_review' && (
          <>
            <Stamp tone="muted">In review</Stamp>
            <p className="serif mt-3 text-[19px] leading-snug">This application is being reviewed. The offering opens once it is approved.</p>
          </>
        )}
        {o.status === 'funded' && (
          <>
            <Stamp tone="up">Funded</Stamp>
            <p className="serif mt-3 text-[19px] leading-snug">
              Raised {fmtUsd(o.raisedCents, { compact: true })} from {plural(o.investors, 'investor')}. The shares are now trading.
            </p>
            <Link to={`/c/${o.ticker}`} className="btn btn-ink mt-4 w-full">
              Trade {o.ticker}
            </Link>
          </>
        )}
        {o.status === 'failed' && (
          <>
            <Stamp tone="down">Unfunded</Stamp>
            <p className="serif mt-3 text-[19px] leading-snug">
              This offering closed at {Math.round((o.sharesSubscribed / o.sharesOffered) * 100)}% of its target, below its minimum. Every subscriber was refunded in full.
            </p>
          </>
        )}
        {o.status === 'rejected' && (
          <>
            <Stamp tone="down">Not approved</Stamp>
            <p className="mt-3 text-[14px] text-ink-2">{o.reviewNote ?? 'This application was not approved.'}</p>
          </>
        )}
      </div>
    )
  }

  const problem = !user
    ? null
    : shares < 1
      ? 'Enter how many shares.'
      : shares > left
        ? `Only ${plural(left, 'share')} left.`
        : shares > room
          ? `One investor can hold up to ${fmtInt(o.maxSharesPerInvestor)} shares of this offering.`
          : cost > buyingPower
            ? `That costs more than your ${fmtUsd(buyingPower)} of buying power.`
            : null

  const submit = () => {
    if (!user) return openSignIn(`Paper money to back ${o.creator.name}`)
    if (problem) return
    setError(null)
    if (attempt.current?.shares !== shares) attempt.current = { shares, key: newKey() }
    subscribe.mutate(
      { shares, key: attempt.current.key },
      {
        onSuccess: () => {
          attempt.current = null
          toast({ title: `Subscribed for ${fmtInt(shares)} ${o.ticker}`, body: `${fmtUsd(cost)} is in escrow until the offering closes.`, tone: 'ok' })
        },
        onError: (err) => setError(err instanceof Error ? err.message : 'The subscription did not go through.'),
      },
    )
  }

  return (
    <div className="ticket-wrap">
      <div className="ticket">
        <div className="flex items-center justify-between">
          <div className="kicker">Subscription</div>
          <div className="num text-[12px] font-semibold">{o.ticker}</div>
        </div>
        <div className="mt-2 flex items-baseline gap-2">
          <span className="figure text-[40px]">{fmtUsd(o.priceCents)}</span>
          <span className="text-[13px] text-ink-2">a share · fixed</span>
        </div>

        <label className="mt-4 block">
          <span className="kicker">Shares</span>
          <input className="field num mt-1 text-[17px]" inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value.replace(/[^\d]/g, '').slice(0, 7))} aria-label="Shares" />
        </label>
        <div className="mt-2 flex flex-wrap gap-1">
          {[10, 50, 100].map((n) => (
            <button key={n} className="chip h-6 px-2 text-[11px]" onClick={() => setQty(String(n))}>
              {n}
            </button>
          ))}
          {user && (
            <button className="chip h-6 px-2 text-[11px]" onClick={() => setQty(String(Math.max(0, Math.min(room, Math.floor(buyingPower / o.priceCents)))))}>
              Max
            </button>
          )}
        </div>

        <div className="tear" />
        <div className="space-y-1.5">
          <Line label="Cost" value={fmtUsd(cost)} strong />
          <Line label="Your slice of the offering" value={fmtPct(shares / o.sharesOffered, { decimals: 2 })} />
          {perShare.length > 0 && <Line label="Est. first payout" value={<span className="text-up">{fmtUsd(perShare[0] * shares)}</span>} />}
          {perShare.length > 0 && <Line label="Est. first-year payouts" value={<span className="text-up">{fmtUsd(firstYear * shares)}</span>} />}
        </div>
        {(error ?? problem) && <p className="mt-2.5 text-[12.5px] leading-snug text-down">{error ?? problem}</p>}

        <button className="btn btn-ink btn-lg mt-3.5 w-full" disabled={subscribe.isPending || (user !== null && problem !== null)} onClick={submit}>
          {!user ? (session.demoMode ? 'Get play money to subscribe' : 'Sign in to subscribe') : subscribe.isPending ? 'Sending…' : `Subscribe · ${fmtUsd(cost)}`}
        </button>
        {o.mySubscribedShares > 0 && (
          <p className="mt-3 rounded-sm bg-up-soft px-2.5 py-2 text-[12px] leading-snug">
            You have subscribed for <strong className="num font-semibold">{fmtInt(o.mySubscribedShares)}</strong> shares ·{' '}
            <span className="num">{fmtUsd(o.mySubscribedShares * o.priceCents)}</span> in escrow.
          </p>
        )}
        <p className="mt-3 text-[11.5px] leading-relaxed text-ink-3">
          Held in escrow until the close{o.closesAt ? ` on ${shortDateYear(o.closesAt)}` : ''} or until it sells out. If fewer than{' '}
          {Math.round((o.minShares / o.sharesOffered) * 100)}% of the shares are taken, you are refunded in full.
        </p>
      </div>
    </div>
  )
}

export function OfferingDetail() {
  const { id = '' } = useParams()
  const { data: o, error, refetch } = useOffering(id)
  const { data: f } = useFundamentals(o?.ticker ?? '')
  const now = useSimNow(4000)

  if (error && !o) {
    if (error instanceof ApiFailure && error.status === 404) {
      return (
        <div className="py-16">
          <Empty
            title="No such offering."
            action={
              <Link className="btn btn-ink" to="/offerings">
                See what is open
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
  if (!o) return <PageSkeleton />

  const verdict = priceVerdict(o)
  const v = o.valuation
  const revenue = (f?.revenue ?? []).slice(-18)
  const fills = { ads: 'ink', sponsors: 'hatch', merch: 'dots', memberships: 'lines' } as const
  const net = o.targetCents - Math.round((o.targetCents * o.placementFeeBps) / 10_000)

  return (
    <div className="py-6 md:py-10">
      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_350px]">
        <div className="min-w-0">
          <header className="enter">
            <div className="kicker flex flex-wrap items-center gap-2">
              <Link to="/offerings" className="hover:underline">
                Offerings
              </Link>
              <span>/</span>
              <span className="num font-semibold text-ink">{o.ticker}</span>
              {o.status === 'live' && o.closesAt && (
                <span className="ml-2 inline-flex items-center gap-1.5 text-up">
                  <i className="blink size-1.5 rounded-full bg-up" />
                  Open · {plural(daysUntil(o.closesAt, now), 'market day')} left
                </span>
              )}
            </div>
            <div className="mt-4 flex items-center gap-5">
              <Seal ticker={o.ticker} hue={o.creator.hue} size={104} spin />
              <div className="min-w-0">
                <h1 className="display text-[40px] md:text-[60px]">{o.creator.name}</h1>
                <p className="serif mt-2 text-[18px] leading-snug text-ink-2 italic">{o.creator.tagline}</p>
              </div>
            </div>
            <p className="serif mt-6 max-w-2xl text-[19px] leading-snug">
              {o.creator.name} is offering <span className="mark">{fmtBps(o.revenueShareBps, { decimals: o.revenueShareBps % 100 ? 1 : 0 })} of its revenue</span> for{' '}
              {o.termMonths} months, in {fmtInt(o.sharesOffered)} shares at {fmtUsd(o.priceCents)} each, to raise {fmtUsd(o.targetCents, { compact: true })}.
            </p>
          </header>

          <div className="enter mt-7" style={{ animationDelay: '80ms' }}>
            <OfferingProgress o={o} />
          </div>

          <div className="enter mt-7 grid grid-cols-2 gap-x-6 gap-y-5 border-y border-rule-2 py-5 md:grid-cols-4" style={{ animationDelay: '120ms' }}>
            <Stat label="Revenue last month" value={fmtUsd(o.monthlyRevenueCents, { compact: true, decimals: 0 })} sub={`${fmtCompact(o.subscribers)} subscribers`} />
            <Stat label="Model value" value={o.fairValueCents ? fmtUsd(o.fairValueCents) : '—'} sub={verdict ? <span className={verdict.tone === 'up' ? 'text-up' : verdict.tone === 'down' ? 'text-down' : ''}>offer is {fmtPct(Math.abs(verdict.pct))} {verdict.pct < 0 ? 'below' : 'above'}</span> : undefined} hint="Projected payouts over the whole term, discounted for time and risk" />
            <Stat label="Implied return" value={o.irrBps !== null ? fmtBps(o.irrBps, { decimals: 1, sign: true }) : '—'} sub="a year, if the model holds" hint="Annualised return of buying at the offer price and holding to the end" />
            <Stat label="CreatorX score" value={`${o.grade}`} sub={`${o.score}/100`} />
          </div>

          <div className="enter mt-9 grid gap-10 md:grid-cols-2" style={{ animationDelay: '160ms' }}>
            <section>
              <div className="kicker border-b-[1.5px] border-ink pb-2">The creator</div>
              <p className="mt-3 text-[14px] leading-relaxed text-ink-2">{o.creator.bio}</p>
              <div className="kicker mt-4">
                {o.creator.category} · {o.creator.handle}
                {o.subscribers > 0 && ` · ${fmtCompact(o.subscribers)} subscribers`}
              </div>
            </section>
            <section>
              <div className="kicker border-b-[1.5px] border-ink pb-2">What the money is for</div>
              <p className="serif mt-3 text-[17px] leading-snug">{o.useOfFunds}</p>
              <div className="mt-4 space-y-1.5">
                <Line label="Target raise" value={fmtUsd(o.targetCents)} />
                <Line label={`Placement fee · ${fmtBps(o.placementFeeBps, { decimals: 0 })}`} value={fmtUsd(o.targetCents - net)} />
                <Line label="To the creator if fully subscribed" value={fmtUsd(net)} strong />
              </div>
            </section>
          </div>

          <div className="enter mt-10" style={{ animationDelay: '180ms' }}>
            <ChecksPanel v={o.verification} offeringId={o.id} creatorName={o.creator.name} />
          </div>

          <section className="enter mt-10" style={{ animationDelay: '200ms' }}>
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <div className="kicker">Track record · monthly revenue by source</div>
                <p className="mt-1 text-[12.5px] text-ink-2">The offering shares {sourceList(o.eligibleSources)}.</p>
              </div>
              <Legend items={SOURCES.map((s) => ({ label: SOURCE_LABEL[s], fill: fills[s] }))} />
            </div>
            {revenue.length > 0 ? (
              <Bars
                className="mt-3"
                height={220}
                labels={revenue.map((r) => r.period)}
                series={SOURCES.map((s) => ({ key: s, label: SOURCE_LABEL[s], values: revenue.map((r) => r[s]), fill: fills[s] }))}
                formatY={(x) => fmtUsd(x, { compact: true, decimals: 0 })}
                formatLabel={(p) => periodLabel(p, false)}
              />
            ) : (
              <div className="skeleton mt-3 h-[220px]" />
            )}
          </section>

          {v && (
            <section className="mt-10 grid gap-10 md:grid-cols-2">
              <div>
                <div className="kicker border-b-[1.5px] border-ink pb-2">How the model sees it</div>
                <div className="mt-3 space-y-2">
                  <Line label="Revenue run-rate" value={`${fmtUsd(v.runRateCents, { compact: true, decimals: 0 })} / mo`} />
                  <Line label="Growth assumed, fading" value={fmtPct(v.growthAnnual, { sign: true })} />
                  <Line label="Return investors should demand" value={fmtPct(v.discountRate)} />
                  <Line label="Projected payouts per share, whole term" value={fmtUsd(v.projectedPerShare.reduce((a, b) => a + b, 0))} />
                  <Line label="Worth today, per share" value={fmtUsd(o.fairValueCents ?? 0)} strong />
                </div>
                <p className="mt-3 text-[12px] leading-relaxed text-ink-3">
                  Bear {fmtUsd(v.scenarios.bear)} · base {fmtUsd(v.scenarios.base)} · bull {fmtUsd(v.scenarios.bull)}. An estimate, not advice.
                </p>
              </div>
              <div>
                <div className="kicker border-b-[1.5px] border-ink pb-2">Quality of the income</div>
                <div className="pt-4">
                  <ScoreBars
                    items={[
                      { label: 'Growth', value: v.scores.growth },
                      { label: 'Stability', value: v.scores.stability },
                      { label: 'Diversification', value: v.scores.diversification },
                      { label: 'Audience quality', value: v.scores.authenticity },
                      { label: 'Consistency', value: v.scores.consistency },
                    ]}
                  />
                </div>
              </div>
            </section>
          )}

          <section className="mt-12">
            <div className="kicker mb-4">What a share of this offering is</div>
            <Certificate
              terms={{
                ticker: o.ticker,
                creator: o.creator,
                revenueShareBps: o.revenueShareBps,
                totalShares: o.sharesOffered,
                termMonths: o.termMonths,
                remainingMonths: o.termMonths,
                endPeriod: null,
                eligibleSources: o.eligibleSources,
                paidPerShareCents: 0,
              }}
            />
          </section>
        </div>

        <aside className="min-w-0">
          <div className="space-y-6 lg:sticky lg:top-[68px]">
            <SubscribeTicket o={o} />
            <div className="text-[12.5px] leading-relaxed text-ink-2">
              <div className="kicker border-b-[1.5px] border-ink pb-1.5">How an offering settles</div>
              <ol className="mt-2.5 list-decimal space-y-1.5 pl-4">
                <li>Subscriptions are held in a dedicated escrow account.</li>
                <li>At the close, if the minimum is met, shares are issued and the creator is paid.</li>
                <li>Trading opens straight away at the offer price.</li>
                <li>If the minimum is missed, escrow is returned to every subscriber.</li>
              </ol>
            </div>
          </div>
        </aside>
      </div>
    </div>
  )
}
