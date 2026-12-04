import { useState } from 'react'
import { fmtUsd } from '@shared/format'
import { Money } from '@/components/Price'
import { ErrorNote, Line, PageSkeleton, SectionHead, Stamp } from '@/components/ui'
import { useSimNow } from '@/lib/live'
import { useDeposit, useWallet } from '@/lib/queries'
import { useSession } from '@/lib/session'
import { useToast } from '@/lib/toast'
import { shortDateYear } from '@/lib/util'

const KIND: Record<string, string> = {
  trade: 'Trade',
  distribution: 'Payout',
  deposit: 'Deposit',
  subscription: 'Subscription',
  offering_refund: 'Refund',
}

export function WalletPage() {
  const { user, session } = useSession()
  const { data: w, error, refetch } = useWallet()
  const deposit = useDeposit()
  const toast = useToast()
  const [amount, setAmount] = useState('5000')
  useSimNow(10_000)

  if (error && !w) {
    return (
      <div className="py-10">
        <ErrorNote error={error} retry={() => void refetch()} />
      </div>
    )
  }
  if (!w) return <PageSkeleton />

  const cents = Math.round((Number(amount) || 0) * 100)
  const room = Math.max(0, w.depositLimitCents - w.depositedCents)
  const problem = cents < 100 ? 'Enter at least $1.' : cents > 2_500_000 ? 'Up to $25,000 at a time.' : cents > room ? `You can add ${fmtUsd(room)} more to this account.` : null

  const add = () => {
    if (problem) return
    deposit.mutate(cents, {
      onSuccess: () => toast({ title: `${fmtUsd(cents)} of paper money added`, tone: 'money' }),
      onError: (err) => toast({ title: 'Deposit failed', body: err instanceof Error ? err.message : undefined, tone: 'error' }),
    })
  }

  return (
    <div className="py-6 md:py-10">
      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0">
          <div className="enter cert">
            <div className="cert-inner px-5 py-6 md:px-8">
              <div className="kicker flex items-center justify-between">
                <span>Cash account</span>
                <span>{user?.displayName}</span>
              </div>
              <div className="figure mt-4 text-[52px] sm:text-[68px]">{fmtUsd(w.cashCents)}</div>
              <div className="mt-5 grid gap-x-10 gap-y-1.5 sm:grid-cols-2">
                <Line label="Buying power" value={fmtUsd(w.buyingPowerCents)} strong />
                <Line label="Reserved by open orders" value={fmtUsd(w.heldCents)} />
                <Line label="In escrow for offerings" value={fmtUsd(w.escrowCents)} />
                <Line label={session.topUps ? 'Paper money added, all time' : 'Paper money you started with'} value={fmtUsd(w.depositedCents)} />
              </div>
              <div className="mt-5">
                <Stamp tone="down" tilt={-2}>
                  Paper money · no cash value
                </Stamp>
              </div>
            </div>
          </div>

          <section className="enter mt-10" style={{ animationDelay: '100ms' }}>
            <SectionHead kicker="Every movement on your cash account, newest first" title="Statement" />
            {w.statement.length === 0 ? (
              <p className="py-6 text-[13.5px] text-ink-3">No entries yet.</p>
            ) : (
              <div className="scroll-x -mx-4 md:mx-0">
                <table className="sheet min-w-[520px] md:min-w-0">
                  <thead>
                    <tr>
                      <th className="pl-4 md:pl-2.5">Date</th>
                      <th>Entry</th>
                      <th className="r">Amount</th>
                      <th className="r pr-4 md:pr-2.5">Balance</th>
                    </tr>
                  </thead>
                  <tbody>
                    {w.statement.map((l) => (
                      <tr key={l.id}>
                        <td className="num pl-4 whitespace-nowrap text-ink-2 md:pl-2.5">{shortDateYear(l.simTime)}</td>
                        <td>
                          <span className="kicker mr-2">{KIND[l.kind] ?? l.kind}</span>
                          <span className="text-[13px]">{l.memo}</span>
                        </td>
                        <td className="r">
                          <Money cents={l.amountCents} signed tone />
                        </td>
                        <td className="r num pr-4 md:pr-2.5">{fmtUsd(l.balanceAfterCents)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="mt-4 max-w-2xl text-[12px] leading-relaxed text-ink-3">
              This is your slice of the exchange’s double-entry ledger. Every line here has an equal and opposite line on another account, and the ledger can only be added to,
              never edited.
            </p>
          </section>
        </div>

        <aside className="enter min-w-0" style={{ animationDelay: '60ms' }}>
          {!session.topUps ? (
            <div className="ticket-wrap lg:sticky lg:top-[68px]">
              <div className="ticket">
                <div className="kicker">A fixed stake</div>
                <div className="figure mt-3 text-[40px]">{fmtUsd(session.startingCashCents, { decimals: 0 })}</div>
                <p className="mt-3 text-[13px] leading-relaxed text-ink-2">
                  Every account starts with the same amount and nobody can add more. What you have now is what you made of it: trades, fees and the payouts your
                  shares earned.
                </p>
                <div className="tear" />
                <p className="text-[11.5px] leading-relaxed text-ink-3">
                  {session.venue === 'demo'
                    ? 'Spent it all? The demo starts over from time to time, and a new play account is one click away after you sign out.'
                    : 'It is paper money. Real deposits would arrive here from a bank through a payments partner.'}
                </p>
              </div>
            </div>
          ) : (
            <div className="ticket-wrap lg:sticky lg:top-[68px]">
              <div className="ticket">
                <div className="kicker">Add paper money</div>
                <label className="mt-3 block">
                  <span className="kicker">Amount</span>
                  <div className="relative mt-1">
                    <span className="num pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-3">$</span>
                    <input
                      className="field num pl-6 text-[17px]"
                      inputMode="decimal"
                      value={amount}
                      onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, '').slice(0, 8))}
                      aria-label="Amount in dollars"
                    />
                  </div>
                </label>
                <div className="mt-2 flex flex-wrap gap-1">
                  {[1000, 5000, 10000, 25000].map((n) => (
                    <button key={n} className="chip h-6 px-2 text-[11px]" onClick={() => setAmount(String(n))}>
                      {fmtUsd(n * 100, { decimals: 0 })}
                    </button>
                  ))}
                </div>
                <div className="tear" />
                <Line label="New balance" value={fmtUsd(w.cashCents + (problem ? 0 : cents))} strong />
                {problem && cents > 0 && <p className="mt-2 text-[12.5px] text-down">{problem}</p>}
                <button className="btn btn-ink btn-lg mt-3.5 w-full" disabled={deposit.isPending || problem !== null} onClick={add}>
                  {deposit.isPending ? 'Adding…' : `Add ${fmtUsd(cents)}`}
                </button>
                <p className="mt-3 text-[11.5px] leading-relaxed text-ink-3">
                  It is play money, capped at {fmtUsd(w.depositLimitCents, { decimals: 0 })} per account so leaderboards stay honest. Real deposits would arrive here from a bank
                  through a payments partner.
                </p>
              </div>
            </div>
          )}
        </aside>
      </div>
    </div>
  )
}
