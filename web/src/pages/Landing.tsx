import { ArrowRight } from 'lucide-react'
import { useMemo } from 'react'
import { Link, useNavigate } from 'react-router'
import { fmtBps, fmtInt, fmtUsd } from '@shared/format'
import { investorPool } from '@shared/money'
import type { SecuritySummary } from '@shared/types'
import { Certificate, centsPerTenThousand, sharePercent } from '@/components/Certificate'
import { Spark } from '@/components/charts'
import { LiveDelta, LivePrice } from '@/components/Price'
import { CreatorLine, Skeleton, Stamp } from '@/components/ui'
import { useMarket } from '@/lib/queries'
import { useSession } from '@/lib/session'
import { useToast } from '@/lib/toast'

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

export function Landing() {
  const { data } = useMarket()
  const { user, session, openSignIn, guest, demo } = useSession()
  const navigate = useNavigate()
  const toast = useToast()

  const trading = useMemo(() => (data?.securities ?? []).filter((s) => s.status === 'trading'), [data])
  const featured = useMemo(() => [...trading].sort((a, b) => b.score - a.score)[0], [trading])
  const board = useMemo(() => [...trading].sort((a, b) => b.marketCapCents - a.marketCapCents).slice(0, 6), [trading])
  const cash = fmtUsd(session.startingCashCents, { decimals: 0 })

  const start = async () => {
    if (user) return navigate('/markets')
    if (!session.demoMode) return openSignIn()
    try {
      await guest()
      toast({ title: `You're in. ${cash} of paper money is ready.`, tone: 'ok' })
      navigate('/markets')
    } catch {
      openSignIn()
    }
  }
  const tour = async () => {
    try {
      await demo('investor')
      navigate('/portfolio')
    } catch {
      openSignIn()
    }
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
            <button className="btn btn-ink btn-lg" onClick={() => void start()}>
              {user ? 'Go to the market' : `Start with ${cash} in paper money`}
              <ArrowRight size={17} />
            </button>
            {!user && session.demoMode && (
              <button className="btn btn-lg" onClick={() => void tour()}>
                Tour a demo portfolio
              </button>
            )}
          </div>
          <p className="kicker mt-5 max-w-lg leading-relaxed">
            A simulated market. Paper money only. Every creator shown is fictional. No sign-up needed.
          </p>
        </div>

        <div className="enter relative mx-auto w-full max-w-[400px]" style={{ animationDelay: '120ms' }}>
          {featured ? (
            <>
              <div className="absolute inset-0 translate-x-3 translate-y-3 rotate-[4deg] rounded-[3px] border-[1.5px] border-ink bg-paper-2" aria-hidden="true" />
              <Link to={`/c/${featured.ticker}`} className="relative block rotate-[-1.5deg] transition-transform duration-300 hover:rotate-0">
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
                  <span className="kicker text-paper/60">One share, right now</span>
                  <span className="flex items-baseline gap-3 text-[15px]">
                    <LivePrice ticker={featured.ticker} fallback={featured.priceCents} className="text-[19px] font-semibold" flash={false} />
                  </span>
                </div>
              </Link>
            </>
          ) : (
            <Skeleton className="h-[420px]" />
          )}
        </div>
      </section>

      {/* ----------------------------------------------------------- board */}
      <section className="mt-6 md:mt-10">
        <div className="double-rule" />
        <div className="flex items-end justify-between gap-4 py-3">
          <div>
            <div className="kicker">Trading now</div>
            <h2 className="mt-1 text-[26px] md:text-[32px]">Today’s board</h2>
          </div>
          <Link to="/markets" className="btn btn-sm">
            All {trading.length || ''} listings <ArrowRight size={14} />
          </Link>
        </div>
        <div className="grid gap-x-10 border-t-[1.5px] border-ink md:grid-cols-2">
          {(board.length ? board : Array.from<SecuritySummary | null>({ length: 6 }).fill(null)).map((s: SecuritySummary | null, i) =>
            s ? (
              <Link key={s.ticker} to={`/c/${s.ticker}`} className="flex items-center justify-between gap-4 border-b border-rule py-3 hover:bg-paper-2">
                <CreatorLine creator={s.creator} ticker={s.ticker} link={false} />
                <span className="flex items-center gap-4">
                  <Spark values={s.spark} className="hidden xs:block" />
                  <span className="w-[86px] text-right text-[13.5px]">
                    <LivePrice ticker={s.ticker} fallback={s.priceCents} className="block font-medium" />
                    <LiveDelta ticker={s.ticker} fallback={s.priceCents} reference={s.prevCloseCents} className="text-[12px]" />
                  </span>
                </span>
              </Link>
            ) : (
              <Skeleton key={i} className="my-2 h-11" />
            ),
          )}
        </div>
      </section>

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
            <div className="kicker">The fine print, made large</div>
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
              <Link to="/studio" className="btn btn-accent btn-lg">
                Price your offering <ArrowRight size={17} />
              </Link>
              <Link to="/offerings" className="btn btn-lg">
                See live offerings
              </Link>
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
              and time, offerings settle or refund, and payouts are split to the cent. The creators and the other traders are simulated so the market has something
              true to price.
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
