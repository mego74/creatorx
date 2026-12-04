import { useQuery } from '@tanstack/react-query'
import { ArrowRight } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { fmtBps, fmtInt, fmtUsd, plural } from '@shared/format'
import { investorPool } from '@shared/money'
import type { SecuritySummary } from '@shared/types'
import { Certificate, centsPerTenThousand, sharePercent } from '@/components/Certificate'
import { Spark } from '@/components/charts'
import { MarketLink } from '@/components/MarketLink'
import { LiveDelta, LivePrice } from '@/components/Price'
import { CreatorLine, Skeleton, Stamp } from '@/components/ui'
import { WaitlistForm } from '@/components/WaitlistForm'
import { api } from '@/lib/api'
import { useMarket, useSite } from '@/lib/queries'
import { useSession } from '@/lib/session'
import { venueHref, WAITLIST_HREF } from '@/lib/venue'

const STEPS = [
  {
    n: '1',
    title: 'A creator lists a slice of future revenue',
    body: 'Say 10% of everything they earn for the next five years, split into shares and offered at a fixed price. The cash funds an editor, a studio, a tour.',
  },
  {
    n: '2',
    title: 'You buy shares in it',
    body: 'In the offering, or later from other investors on the exchange. A share is a contract right to revenue — not a token, not a popularity score.',
  },
  {
    n: '3',
    title: 'Revenue pays out every month',
    body: 'When the creator is paid, the shared slice is split across shareholders to the cent. Sell your shares any time; the price is whatever the market thinks the remaining payouts are worth.',
  },
]

/** One of the ways in, as a boxed item on the page. */
function Door({
  stamp,
  tone,
  title,
  lede,
  points,
  children,
}: {
  stamp: string
  tone: 'down' | 'ink'
  title: string
  lede: string
  points: [string, string][]
  children: ReactNode
}) {
  return (
    <div className="card-ink flex flex-col p-6 md:p-8">
      <div className="flex items-start justify-between gap-4">
        <h3 className="text-[30px] leading-none md:text-[38px]">{title}</h3>
        <Stamp tone={tone} tilt={3} className="shrink-0 text-[10px]">
          {stamp}
        </Stamp>
      </div>
      <p className="serif mt-3 text-[17px] leading-snug text-ink-2">{lede}</p>
      <ul className="mt-5 flex-1 border-t border-ink text-[14px]">
        {points.map(([k, v]) => (
          <li key={k} className="flex items-baseline justify-between gap-4 border-b border-rule py-2.5">
            <span className="kicker shrink-0">{k}</span>
            <span className="text-right">{v}</span>
          </li>
        ))}
      </ul>
      <div className="mt-6 flex flex-wrap items-center gap-3">{children}</div>
    </div>
  )
}

export function Landing() {
  // The first page belongs to neither market. Its prices, and the session below, are the demo's.
  const { data } = useMarket()
  const { data: site } = useSite()
  const { user, session, guest } = useSession()
  const [starting, setStarting] = useState(false)

  const hasDemo = site?.venues.includes('demo') ?? true
  // Until the real market opens there is no door to it here: the waiting list stands in its place.
  const hasReal = site?.venues.includes('real') ?? false
  const waitlist = site?.waitlist ?? true
  const real = useQuery({ queryKey: ['real-market'], queryFn: api.realMarket, enabled: hasReal && hasDemo, staleTime: 60_000 })
  const realListed = real.data ? real.data.securities.filter((s) => s.status === 'trading').length : null

  const trading = useMemo(() => (data?.securities ?? []).filter((s) => s.status === 'trading'), [data])
  const featured = useMemo(() => [...trading].sort((a, b) => b.score - a.score)[0], [trading])
  const board = useMemo(() => [...trading].sort((a, b) => b.marketCapCents - a.marketCapCents).slice(0, 6), [trading])
  const cash = fmtUsd(session.startingCashCents, { decimals: 0 })
  // A site that runs only the real market has nothing to show off until its first creator lists.
  const nothingToShow = data !== undefined && trading.length === 0

  // Links from other pages arrive at #waiting-list before this page has drawn the form, so the browser finds nothing to scroll to.
  const drawn = site !== undefined && data !== undefined
  useEffect(() => {
    if (window.location.hash === '#waiting-list') document.getElementById('waiting-list')?.scrollIntoView()
  }, [drawn])

  /** One click: a play account if there is not one yet, then into the demo. */
  const startDemo = async () => {
    setStarting(true)
    try {
      if (!user && session.demoMode) await guest()
    } catch {
      // The demo offers the same one-click account once you are in it.
    }
    window.location.assign(venueHref('demo'))
  }

  const example = featured
    ? {
        pool: investorPool(featured.monthlyRevenueCents, featured.revenueShareBps, featured.issuedShares, featured.issuedShares),
        perShare: (featured.monthlyRevenueCents * featured.revenueShareBps) / 10_000 / featured.issuedShares,
      }
    : null

  return (
    <div>
      {/* ------------------------------------------------------------ hero */}
      <section className="grid items-center gap-10 py-10 md:py-16 lg:grid-cols-[1.25fr_1fr]">
        <div className="enter">
          <div className="kicker">The exchange for creator revenue shares</div>
          <h1 className="display mt-4 text-[52px] sm:text-[72px] lg:text-[92px]">
            Own a share of what creators <span className="mark italic">earn.</span>
          </h1>
          <p className="serif mt-6 max-w-xl text-[19px] leading-snug text-ink-2 md:text-[21px]">
            Creators sell a slice of their future revenue. You buy shares in it, collect a payout every month, and trade them whenever you like.
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-3">
            {hasDemo ? (
              <button className="btn btn-ink btn-lg" onClick={() => void startDemo()} disabled={starting}>
                {starting ? 'Opening the demo…' : user ? 'Back to the demo' : `Try the demo with ${cash}`}
                <ArrowRight size={17} />
              </button>
            ) : hasReal ? (
              <a className="btn btn-ink btn-lg" href={venueHref('real')}>
                Open the market <ArrowRight size={17} />
              </a>
            ) : null}
            {waitlist && (
              <a className={hasDemo || hasReal ? 'btn btn-lg' : 'btn btn-ink btn-lg'} href={WAITLIST_HREF}>
                Join the waiting list
              </a>
            )}
          </div>
          <p className="kicker mt-5 max-w-lg leading-relaxed">
            {hasDemo && hasReal
              ? 'Two ways in: a demo with play money and invented creators, and the real market with your own account. Paper money in both.'
              : hasDemo && waitlist
                ? 'The demo is open now: play money, invented creators, no sign-up. The real market is not open yet: join the waiting list to hear when it is.'
                : hasDemo
                  ? 'A demo: play money, invented creators, a fast clock. No sign-up needed.'
                  : hasReal
                    ? 'Paper money only. Creators are checked before they list.'
                    : 'Not open yet. Creators are checked before they list.'}
          </p>
        </div>

        <div className="enter relative mx-auto w-full max-w-[400px]" style={{ animationDelay: '120ms' }}>
          {nothingToShow ? null : featured ? (
            <>
              <div className="absolute inset-0 translate-x-3 translate-y-3 rotate-[4deg] rounded-[3px] border-[1.5px] border-ink bg-paper-2" aria-hidden="true" />
              <MarketLink to={`/c/${featured.ticker}`} className="relative block rotate-[-1.5deg] transition-transform duration-300 hover:rotate-0">
                <Certificate
                  compact
                  terms={{
                    ticker: featured.ticker,
                    creator: featured.creator,
                    revenueShareBps: featured.revenueShareBps,
                    totalShares: featured.issuedShares,
                    termMonths: featured.termMonths,
                    remainingMonths: featured.remainingMonths,
                    endPeriod: null,
                    eligibleSources: ['ads', 'sponsors', 'merch', 'memberships'],
                    paidPerShareCents: featured.paidPerShareCents,
                  }}
                />
                <div className="absolute inset-x-6 -bottom-5 flex items-center justify-between rounded-[3px] border-[1.5px] border-ink bg-ink px-4 py-2.5 text-paper">
                  <span className="kicker text-paper/60">One share, in the demo, right now</span>
                  <span className="flex items-baseline gap-3 text-[15px]">
                    <LivePrice ticker={featured.ticker} fallback={featured.priceCents} className="text-[19px] font-semibold" flash={false} />
                  </span>
                </div>
              </MarketLink>
            </>
          ) : (
            <Skeleton className="h-[420px]" />
          )}
        </div>
      </section>

      {/* ------------------------------------------------------- two doors */}
      <section className="mt-6 md:mt-10">
        <div className="double-rule" />
        <div className="py-3">
          <div className="kicker">{hasReal ? 'Two ways in' : 'What you can do today'}</div>
          <h2 className="mt-1 text-[26px] md:text-[32px]">
            {hasReal ? 'Play with it first, or step onto the real floor.' : 'Play with it now, and hear when it opens for real.'}
          </h2>
        </div>
        <div className="grid gap-6 border-t-[1.5px] border-ink pt-6 md:grid-cols-2">
          {hasDemo && (
            <Door
              stamp="Play money"
              tone="down"
              title="The demo"
              lede="Everything works and nothing is at stake. Buy, sell, back an offering and watch the monthly payouts land."
              points={[
                ['Your stake', `${cash}, the same for everyone, no top-ups`],
                ['Creators', `Eighteen invented ones, ${trading.length ? `${trading.length} trading now, ` : ''}each at its own price`],
                ['The clock', `A market day every ${session.clock.secondsPerDay} seconds`],
                ['To get in', 'One click. No sign-up.'],
              ]}
            >
              <button className="btn btn-ink btn-lg" onClick={() => void startDemo()} disabled={starting}>
                {starting ? 'Opening the demo…' : user ? 'Back to the demo' : 'Start the demo'} <ArrowRight size={17} />
              </button>
              <span className="text-[12px] text-ink-3">It starts over from time to time.</span>
            </Door>
          )}
          {hasReal && (
            <Door
              stamp="Real creators"
              tone="ink"
              title="The real market"
              lede="Your own account, and only creators who have been checked. Prices are whatever the people here agree."
              points={[
                ['Your account', `By email, with ${cash} of paper money`],
                [
                  'Creators',
                  realListed === null ? 'Checked before they list' : realListed === 0 ? 'None listed yet: the first are being checked' : `${plural(realListed, 'creator')} listed`,
                ],
                ['The clock', 'Real time. Nobody is simulated.'],
                ['Money', 'Paper, until a licensed partner is in place'],
              ]}
            >
              <a className="btn btn-ink btn-lg" href={venueHref('real')}>
                Open the real market <ArrowRight size={17} />
              </a>
              <a className="text-[13px] underline underline-offset-2 hover:text-ink" href={venueHref('real', '/studio')}>
                A creator? Apply to list
              </a>
            </Door>
          )}
          {!hasReal && waitlist && (
            <Door
              stamp="Not open yet"
              tone="ink"
              title="The real market"
              lede="Real creators, each one checked before they list, and nobody simulated. It is not open yet, so there is no account to open and nothing to sign in to."
              points={[
                ['Today', 'A waiting list, for investors and for creators'],
                ['Investors', 'Hear when the first creators are listed'],
                ['Creators', 'Hear when you can apply, and what you will need'],
                ['Money', 'Paper, until a licensed partner is in place'],
              ]}
            >
              <a className="btn btn-ink btn-lg" href={WAITLIST_HREF}>
                Join the waiting list <ArrowRight size={17} />
              </a>
              <span className="text-[12px] text-ink-3">An email address is all it takes.</span>
            </Door>
          )}
        </div>
      </section>

      {/* ---------------------------------------------------- waiting list */}
      {waitlist && (
        <section id="waiting-list" className="mt-16 scroll-mt-20 md:mt-24">
          <div className="grid gap-8 border-[1.5px] border-ink bg-paper-2 p-6 md:grid-cols-[1.1fr_1fr] md:gap-12 md:p-10">
            <div>
              <div className="kicker">The waiting list</div>
              <h2 className="mt-2 text-[32px] md:text-[44px]">Be told when it opens for real.</h2>
              <p className="serif mt-4 max-w-lg text-[18px] leading-snug text-ink-2">
                Creators are listed one at a time, after their channel and revenue have been checked. Leave your address and we will write when there is something to do.
              </p>
              <ul className="mt-6 max-w-lg border-t border-ink text-[14px]">
                {[
                  ['Investors', 'Hear when the first creators are listed'],
                  ['Creators', 'Hear when you can apply, and what you will need'],
                ].map(([k, v]) => (
                  <li key={k} className="flex items-baseline justify-between gap-4 border-b border-rule py-2.5">
                    <span className="kicker shrink-0">{k}</span>
                    <span className="text-right">{v}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="border-[1.5px] border-ink bg-paper p-5 md:p-6">
              <WaitlistForm />
            </div>
          </div>
        </section>
      )}

      {/* ----------------------------------------------------------- board */}
      {!nothingToShow && (
        <section className="mt-16 md:mt-24">
          <div className="double-rule" />
          <div className="flex items-end justify-between gap-4 py-3">
            <div>
              <div className="kicker">From the demo market · every creator here is invented</div>
              <h2 className="mt-1 text-[26px] md:text-[32px]">Today’s board</h2>
            </div>
            <MarketLink to="/markets" className="btn btn-sm">
              All {trading.length || ''} listings <ArrowRight size={14} />
            </MarketLink>
          </div>
          <div className="grid gap-x-10 border-t-[1.5px] border-ink md:grid-cols-2">
            {(board.length ? board : Array.from<SecuritySummary | null>({ length: 6 }).fill(null)).map((s: SecuritySummary | null, i) =>
              s ? (
                <MarketLink key={s.ticker} to={`/c/${s.ticker}`} className="flex items-center justify-between gap-4 border-b border-rule py-3 hover:bg-paper-2">
                  <CreatorLine creator={s.creator} ticker={s.ticker} subscribers={s.subscribers} link={false} />
                  <span className="flex items-center gap-4">
                    <Spark values={s.spark} className="hidden xs:block" />
                    <span className="w-[86px] text-right text-[13.5px]">
                      <LivePrice ticker={s.ticker} fallback={s.priceCents} className="block font-medium" />
                      <LiveDelta ticker={s.ticker} fallback={s.priceCents} reference={s.prevCloseCents} className="text-[12px]" />
                    </span>
                  </span>
                </MarketLink>
              ) : (
                <Skeleton key={i} className="my-2 h-11" />
              ),
            )}
          </div>
        </section>
      )}

      {/* ---------------------------------------------------- how it works */}
      <section className="mt-16 md:mt-24">
        <div className="kicker">How it works</div>
        <h2 className="mt-2 max-w-2xl text-[32px] md:text-[44px]">A stock market, except every company is a creator.</h2>
        <div className="mt-8 grid gap-8 border-t-[1.5px] border-ink pt-6 md:grid-cols-3 md:gap-10">
          {STEPS.map((s) => (
            <div key={s.n} className="relative">
              <div className="figure text-[84px] leading-[0.8] text-transparent" style={{ WebkitTextStroke: '1.5px var(--ink)' }} aria-hidden="true">
                {s.n}
              </div>
              <h3 className="mt-4 text-[22px]">{s.title}</h3>
              <p className="mt-2 text-[14.5px] leading-relaxed text-ink-2">{s.body}</p>
            </div>
          ))}
        </div>
      </section>

      {/* ------------------------------------------------ what a share is */}
      {featured && example && (
        <section className="mt-16 grid items-start gap-10 md:mt-24 lg:grid-cols-[1fr_1.1fr]">
          <div>
            <div className="kicker">The fine print, made large · an invented creator from the demo</div>
            <h2 className="mt-2 text-[32px] md:text-[44px]">So what is one share, exactly?</h2>
            <p className="serif mt-4 text-[18px] leading-snug text-ink-2">
              A fixed fraction of a creator’s revenue for a fixed number of months. Nothing more mysterious than that — and nothing less enforceable than a contract.
            </p>
            <div className="mt-6 space-y-0 border-t border-ink text-[14.5px]">
              {[
                [`${featured.creator.name} shares`, `${fmtBps(featured.revenueShareBps, { decimals: 0 })} of revenue`],
                ['Split across', `${fmtInt(featured.issuedShares)} shares`],
                ['So one share earns', `${sharePercent(featured.revenueShareBps, featured.issuedShares)} of every dollar`],
                ['Last month they made', fmtUsd(featured.monthlyRevenueCents, { decimals: 0 })],
                ['Which paid each share', fmtUsd(example.perShare, { decimals: 4 })],
                ['Months of payouts left', `${featured.remainingMonths}`],
              ].map(([k, v], i) => (
                <div key={k} className={`flex items-baseline justify-between gap-4 border-b border-rule py-2.5 ${i === 4 ? 'font-semibold' : ''}`}>
                  <span className={i === 4 ? '' : 'text-ink-2'}>{k}</span>
                  <span className="num text-right">{i === 4 ? <span className="mark">{v}</span> : v}</span>
                </div>
              ))}
            </div>
            <p className="mt-4 text-[13px] leading-relaxed text-ink-2">
              That is {centsPerTenThousand(featured.revenueShareBps, featured.issuedShares).toFixed(2)}¢ per share for every $10,000 earned. If revenue doubles, so does the
              payout. If the creator stops uploading, it shrinks. When the term ends, the share has paid everything it ever will — which is why you judge these on{' '}
              <strong className="font-semibold text-ink">total return</strong>, not price alone.
            </p>
          </div>
          <div className="lg:pt-6">
            <Certificate
              terms={{
                ticker: featured.ticker,
                creator: featured.creator,
                revenueShareBps: featured.revenueShareBps,
                totalShares: featured.issuedShares,
                termMonths: featured.termMonths,
                remainingMonths: featured.remainingMonths,
                endPeriod: null,
                eligibleSources: ['ads', 'sponsors', 'merch', 'memberships'],
                paidPerShareCents: featured.paidPerShareCents,
              }}
            />
          </div>
        </section>
      )}

      {/* ---------------------------------------------------- for creators */}
      <section className="mt-16 md:mt-24">
        <div className="card-ink grid gap-8 p-6 md:grid-cols-[1.2fr_1fr] md:p-10">
          <div>
            <div className="kicker">For creators</div>
            <h2 className="mt-2 text-[30px] md:text-[40px]">Raise from the people who already watch you.</h2>
            <p className="mt-3 max-w-lg text-[15px] leading-relaxed text-ink-2">
              Keep your channel, your company and your creative control. Share a percentage of revenue for a set term, see what it will really cost you before you
              commit, and let your audience fund the next thing.
            </p>
            <div className="mt-6 flex flex-wrap gap-3">
              {(hasDemo || hasReal) && (
                <a href={venueHref(hasDemo ? 'demo' : 'real', '/studio')} className="btn btn-accent btn-lg">
                  {hasReal || !hasDemo ? 'Price your offering' : 'Price your offering in the demo'} <ArrowRight size={17} />
                </a>
              )}
              {waitlist && (
                <a href={WAITLIST_HREF} className="btn btn-lg">
                  Join the creator waiting list
                </a>
              )}
            </div>
          </div>
          <ul className="space-y-0 self-center border-t border-ink text-[14px]">
            {[
              ['You give up', 'A slice of revenue, for a set term'],
              ['You keep', 'Ownership, control, everything after the term'],
              ['It costs', 'Shown up front, as an annual rate'],
              ['If it does not fill', 'Everyone is refunded, nothing is owed'],
            ].map(([k, v]) => (
              <li key={k} className="flex items-baseline justify-between gap-4 border-b border-rule py-3">
                <span className="kicker">{k}</span>
                <span className="text-right">{v}</span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* ------------------------------------------------- what this is */}
      <section className="mt-16 grid gap-8 md:mt-24 md:grid-cols-[auto_1fr] md:gap-12">
        <div className="pt-1">
          <Stamp tone="down" tilt={-6} className="text-[11px]">
            Read this part
          </Stamp>
        </div>
        <div>
          <h2 className="text-[26px] md:text-[32px]">What this is today, and what it is not.</h2>
          <div className="mt-4 grid gap-6 text-[14px] leading-relaxed text-ink-2 md:grid-cols-2">
            <p>
              <strong className="font-semibold text-ink">It is a complete exchange running on paper money.</strong> The ledger is double-entry, orders match by price
              and time, offerings settle or refund, and payouts are split to the cent. In the demo the creators and the other traders are simulated so the market
              has something to price.{' '}
              {hasReal
                ? 'In the real market nobody is: creators are checked one by one, and it is empty until the first of them lists.'
                : 'In the real market nobody will be: creators are checked one by one before they list. It is not open yet.'}
            </p>
            <p>
              <strong className="font-semibold text-ink">It is not an offer of securities.</strong> Selling revenue shares to the public for real money needs a
              licensed broker-dealer, verified revenue and proper disclosures. This build is the product those partners would plug into — and a fair way to find out
              whether people want it.
            </p>
          </div>
        </div>
      </section>
    </div>
  )
}
