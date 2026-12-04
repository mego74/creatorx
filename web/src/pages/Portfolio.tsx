import { ArrowRight } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { fmtBps, fmtInt, fmtUsd, plural } from '@shared/format'
import { dayLabel, periodLabel } from '@shared/time'
import type { Portfolio as PortfolioData, PositionView } from '@shared/types'
import { Bars, LineChart, Spark } from '@/components/charts'
import { OpenOrders } from '@/components/OrderBook'
import { Delta, LiveDelta, LivePrice, Money } from '@/components/Price'
import { CreatorLine, Empty, ErrorNote, PageSkeleton, RangeTabs, SectionHead, Stat } from '@/components/ui'
import { useLiveValue, useQuote, useSimNow } from '@/lib/live'
import { useActivity, useEquityHistory, useIncome, useMarket, usePortfolio, useWatchlist } from '@/lib/queries'
import { useSession } from '@/lib/session'
import { daysUntil, relativeDay } from '@/lib/util'

const RANGES = ['1M', '3M', '6M', '1Y', 'ALL'] as const

function Hero({ pf }: { pf: PortfolioData }) {
  const [range, setRange] = useState<(typeof RANGES)[number]>('6M')
  const { data: history } = useEquityHistory(range)
  const invested = useLiveValue(pf.positions.map((p) => ({ ticker: p.ticker, quantity: p.quantity, fallback: p.priceCents })))
  const equity = pf.cashCents + pf.escrowCents + invested
  const total = equity - pf.depositsCents
  const dayChange = invested - pf.positions.reduce((a, p) => a + p.quantity * p.prevCloseCents, 0)

  const points = useMemo(() => {
    const rows = [...(history ?? [])]
    // The chart always ends at this instant, not at the last end-of-day snapshot.
    rows.push({ day: 'now', equityCents: equity })
    return rows
  }, [history, equity])
  const start = points[0]?.equityCents ?? equity

  return (
    <section className="enter">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="kicker">Account value</div>
          <div className="figure mt-2 text-[56px] sm:text-[76px]">{fmtUsd(equity)}</div>
          <div className="mt-3 flex flex-wrap items-baseline gap-x-6 gap-y-1.5 text-[14px]">
            <span>
              <Money cents={total} signed tone className="font-medium" />{' '}
              <Delta bps={pf.depositsCents > 0 ? Math.round((total / pf.depositsCents) * 10_000) : null} arrow={false} />
              <span className="kicker ml-2">all time, payouts included</span>
            </span>
            {pf.positions.length > 0 && (
              <span>
                <Money cents={dayChange} signed tone />
                <span className="kicker ml-2">today</span>
              </span>
            )}
          </div>
        </div>
        <RangeTabs ranges={RANGES} value={range} onChange={setRange} />
      </div>
      <LineChart
        className="mt-4"
        height={250}
        labels={points.map((p) => p.day)}
        series={[
          { key: 'equity', label: 'Account value', values: points.map((p) => p.equityCents), area: true, color: equity >= start ? 'var(--up)' : 'var(--down)' },
        ]}
        formatY={(v) => fmtUsd(v, { decimals: 0 })}
        formatLabel={(d) => (d === 'now' ? 'Now' : dayLabel(d, range === 'ALL' || range === '1Y'))}
        pulse
      />
    </section>
  )
}

function HoldingRow({ p }: { p: PositionView }) {
  const navigate = useNavigate()
  const q = useQuote(p.ticker, p.priceCents)
  const value = p.quantity * q.price
  const unrealized = value - p.costBasisCents
  return (
    <tr className="link" onClick={() => navigate(`/c/${p.ticker}`)}>
      <td className="max-w-[220px] pl-4 md:pl-2.5">
        <CreatorLine creator={p.creator} ticker={p.ticker} sub={`${fmtInt(p.quantity)} sh.${p.reserved > 0 ? ` · ${fmtInt(p.reserved)} for sale` : ''}`} />
      </td>
      <td className="r">
        <LivePrice ticker={p.ticker} fallback={p.priceCents} className="block font-medium" />
        <LiveDelta ticker={p.ticker} fallback={p.priceCents} reference={p.prevCloseCents} className="text-[11.5px]" />
      </td>
      <td className="r num hidden md:table-cell">{fmtUsd(p.avgCostCents)}</td>
      <td className="r num font-medium">{fmtUsd(value)}</td>
      <td className="r hidden sm:table-cell">
        <Money cents={unrealized} signed tone />
        <div className="text-[11.5px]">
          <Delta bps={p.costBasisCents > 0 ? Math.round((unrealized / p.costBasisCents) * 10_000) : null} arrow={false} />
        </div>
      </td>
      <td className="r hidden md:table-cell">
        <Money cents={p.incomeCents} tone />
      </td>
      <td className="r pr-4 md:pr-2.5">
        <Money cents={unrealized + p.incomeCents + p.realizedCents} signed tone className="font-medium" />
        {p.estNextPayoutCents !== null && <div className="num text-[11.5px] text-ink-3">next {fmtUsd(p.estNextPayoutCents)}</div>}
      </td>
    </tr>
  )
}

function Watchlist() {
  const { data: tickers } = useWatchlist()
  const { data: market } = useMarket()
  const list = (market?.securities ?? []).filter((s) => tickers?.includes(s.ticker))
  if (!tickers || list.length === 0) return null
  return (
    <section>
      <div className="kicker border-b-[1.5px] border-ink pb-2">Watching</div>
      {list.map((s) => (
        <Link key={s.ticker} to={`/c/${s.ticker}`} className="flex items-center justify-between gap-3 border-b border-rule py-2.5 hover:bg-paper-2">
          <CreatorLine creator={s.creator} ticker={s.ticker} subscribers={s.subscribers} size={30} link={false} />
          <span className="flex items-center gap-3">
            <Spark values={s.spark} width={60} height={22} />
            <span className="w-[72px] text-right text-[13px]">
              <LivePrice ticker={s.ticker} fallback={s.priceCents} className="block" />
              <LiveDelta ticker={s.ticker} fallback={s.priceCents} reference={s.prevCloseCents} className="text-[11.5px]" />
            </span>
          </span>
        </Link>
      ))}
    </section>
  )
}

function Activity() {
  const { data } = useActivity()
  const now = useSimNow(8000)
  if (!data) return null
  return (
    <section>
      <div className="kicker border-b-[1.5px] border-ink pb-2">Recent activity</div>
      {data.length === 0 && <p className="py-4 text-[13px] text-ink-3">Nothing yet.</p>}
      {data.slice(0, 12).map((a) => (
        <div key={a.id} className="flex items-baseline justify-between gap-3 border-b border-rule py-2.5 text-[13px]">
          <div className="min-w-0">
            <div className="truncate font-medium">{a.title}</div>
            <div className="kicker mt-0.5 truncate normal-case tracking-normal">
              {a.detail ? `${a.detail} · ` : ''}
              {relativeDay(a.simTime, now)}
            </div>
          </div>
          <Money cents={a.amountCents} signed tone className="shrink-0" />
        </div>
      ))}
      <Link to="/wallet" className="mt-3 inline-flex items-center gap-1 text-[12.5px] font-semibold hover:underline">
        Full statement <ArrowRight size={13} />
      </Link>
    </section>
  )
}

export function Portfolio() {
  const { user, session } = useSession()
  const { data: pf, error, refetch } = usePortfolio()
  const { data: income } = useIncome()
  const now = useSimNow(4000)

  if (error && !pf) {
    return (
      <div className="py-10">
        <ErrorNote error={error} retry={() => void refetch()} />
      </div>
    )
  }
  if (!pf) return <PageSkeleton />

  const empty = pf.positions.length === 0 && pf.pending.length === 0 && pf.matured.length === 0
  const months = (income ?? []).slice(-12)

  return (
    <div className="py-6 md:py-8">
      <div className="kicker mb-3 flex items-center justify-between">
        <span>
          {user?.displayName} · paper account
        </span>
        <Link to="/wallet" className="hover:text-ink hover:underline">
          Wallet & statement
        </Link>
      </div>
      <Hero pf={pf} />

      <div className="enter mt-6 grid grid-cols-2 gap-x-6 gap-y-5 border-y border-rule-2 py-5 md:grid-cols-5" style={{ animationDelay: '80ms' }}>
        <Stat label="Invested" value={fmtUsd(pf.investedCents)} sub={plural(pf.positions.length, 'holding')} />
        <Stat label="Cash" value={fmtUsd(pf.cashCents)} sub={pf.heldCents > 0 ? `${fmtUsd(pf.heldCents)} held by orders` : 'all available'} />
        <Stat
          label="Payouts received"
          value={<span className="text-up">{fmtUsd(pf.incomeCents)}</span>}
          sub="revenue share, all time"
        />
        <Stat
          label="Unrealised"
          value={<Money cents={pf.unrealizedCents} signed tone />}
          sub={pf.realizedCents !== 0 ? `${fmtUsd(pf.realizedCents, { sign: true })} realised` : 'on current holdings'}
          hint="Value of holdings against what you paid. Shares amortise, so this is usually negative even when total return is positive."
        />
        <Stat
          label="Next payout"
          value={pf.nextPayout ? <span className="text-up">{fmtUsd(pf.nextPayout.estCents)}</span> : '—'}
          sub={pf.nextPayout ? `est. · in ${plural(daysUntil(`${pf.nextPayout.payDay}T00:00:00Z`, now), 'market day')}` : 'own shares at month end'}
        />
      </div>

      {empty ? (
        <div className="enter mt-10" style={{ animationDelay: '120ms' }}>
          <Empty
            title="Cash in hand, nothing owned yet."
            action={
              <>
                <Link to="/markets" className="btn btn-ink">
                  Browse the listings
                </Link>
                <Link to="/offerings" className="btn">
                  See open offerings
                </Link>
              </>
            }
          >
            You have {fmtUsd(pf.cashCents)} of paper money. Buy shares in a creator and you will be paid a slice of their revenue at the end of every month
            {session.realTime ? ', once their figures for it are confirmed.' : ': on the demo’s fast clock, a few minutes away.'}
          </Empty>
        </div>
      ) : (
        <div className="mt-10 grid gap-10 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="min-w-0 space-y-10">
            <section className="enter" style={{ animationDelay: '120ms' }}>
              <SectionHead kicker={plural(pf.positions.length, 'creator')} title="Holdings" />
              {pf.positions.length === 0 ? (
                <p className="py-6 text-[13.5px] text-ink-3">No shares held right now.</p>
              ) : (
                <div className="scroll-x -mx-4 md:mx-0">
                  <table className="sheet min-w-[460px] md:min-w-0">
                    <thead>
                      <tr>
                        <th className="pl-4 md:pl-2.5">Creator</th>
                        <th className="r">Price</th>
                        <th className="r hidden md:table-cell">Avg cost</th>
                        <th className="r">Value</th>
                        <th className="r hidden sm:table-cell">Unrealised</th>
                        <th className="r hidden md:table-cell">Payouts</th>
                        <th className="r pr-4 md:pr-2.5" title="Unrealised + realised + payouts received">
                          Total return
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {pf.positions.map((p) => (
                        <HoldingRow key={p.ticker} p={p} />
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {pf.pending.length > 0 && (
                <div className="mt-5">
                  <div className="kicker pb-1.5">In escrow · waiting for offerings to close</div>
                  {pf.pending.map((s) => (
                    <Link key={s.offeringId} to={`/offerings/${s.offeringId}`} className="flex items-center justify-between gap-3 border-t border-rule py-2.5 text-[13px] hover:bg-paper-2">
                      <span>
                        <span className="num font-semibold">{s.ticker}</span> <span className="text-ink-2">{s.creatorName}</span>
                        <span className="num ml-2 text-ink-3">{fmtInt(s.shares)} sh.</span>
                      </span>
                      <span className="num">{fmtUsd(s.amountCents)}</span>
                    </Link>
                  ))}
                </div>
              )}
            </section>

            {months.length > 0 && (
              <section className="enter" style={{ animationDelay: '160ms' }}>
                <SectionHead kicker="What your shares have paid you" title="Monthly payouts" />
                <Bars
                  className="mt-4"
                  height={190}
                  labels={months.map((m) => m.period)}
                  series={[{ key: 'income', label: 'Payouts', values: months.map((m) => m.amountCents), fill: 'up' }]}
                  formatY={(v) => fmtUsd(v, { decimals: 0 })}
                  formatLabel={(p) => periodLabel(p, false)}
                />
              </section>
            )}

            {pf.matured.length > 0 && (
              <section>
                <SectionHead kicker="Sold out of, or run their course" title="Past holdings" />
                <table className="sheet">
                  <thead>
                    <tr>
                      <th>Creator</th>
                      <th className="r">Payouts</th>
                      <th className="r">Realised</th>
                      <th className="r">Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pf.matured.map((p) => (
                      <tr key={p.ticker}>
                        <td>
                          <CreatorLine creator={p.creator} ticker={p.ticker} size={30} sub={p.status === 'matured' ? 'Matured' : 'Sold'} />
                        </td>
                        <td className="r">
                          <Money cents={p.incomeCents} tone />
                        </td>
                        <td className="r">
                          <Money cents={p.realizedCents} signed tone />
                        </td>
                        <td className="r">
                          <Money cents={p.incomeCents + p.realizedCents - (p.status === 'matured' ? p.costBasisCents : 0)} signed tone className="font-medium" />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}
          </div>

          <aside className="enter min-w-0 space-y-8" style={{ animationDelay: '200ms' }}>
            <OpenOrders />
            <Watchlist />
            <Activity />
          </aside>
        </div>
      )}

      <p className="mt-10 max-w-3xl text-[12px] leading-relaxed text-ink-3">
        Total return is account value minus the paper money you put in, so it counts price changes, trading gains, fees and every payout. Estimated payouts come from the valuation
        model and will differ from what is actually paid. A fee of {fmtBps(session.fees.takerBps, { decimals: 1 })} is charged on trades that take liquidity.
      </p>
    </div>
  )
}
