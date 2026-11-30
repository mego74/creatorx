import { useQueryClient } from '@tanstack/react-query'
import { Check, Pause, Play, RefreshCw, X } from 'lucide-react'
import { useState } from 'react'
import { fmtBps, fmtInt, fmtUsd } from '@shared/format'
import type { JournalEntryView, OfferingView } from '@shared/types'
import { Money } from '@/components/Price'
import { Empty, ErrorNote, PageSkeleton, SectionHead, Stamp, Stat } from '@/components/ui'
import { api } from '@/lib/api'
import { useAudit, useJournal, useOps } from '@/lib/queries'
import { useSession } from '@/lib/session'
import { useToast } from '@/lib/toast'
import { cn, shortDateYear } from '@/lib/util'

const ACCOUNT_TYPE: Record<string, string> = {
  user_cash: 'Customer cash',
  platform_fees: 'Platform fee income',
  world: 'Outside world (deposits, creator revenue)',
  creator_proceeds: 'Capital raised by creators',
  creator_earnings: 'Creator revenue collected, net of payouts',
  escrow: 'Offering escrow',
}
const SPEEDS = [2, 4, 8, 20, 60] as const

function Entry({ e }: { e: JournalEntryView }) {
  const [open, setOpen] = useState(false)
  const moved = e.lines.filter((l) => l.amountCents > 0).reduce((a, l) => a + l.amountCents, 0)
  return (
    <>
      <tr className="link" onClick={() => setOpen(!open)}>
        <td className="num pl-2.5 text-ink-3">{e.seq}</td>
        <td>
          <span className="kicker">{e.kind.replace(/_/g, ' ')}</span>
        </td>
        <td className="max-w-[320px] truncate text-[13px]">{e.memo}</td>
        <td className="num hidden whitespace-nowrap text-ink-2 md:table-cell">{shortDateYear(e.simTime)}</td>
        <td className="r num pr-2.5">{fmtUsd(moved)}</td>
      </tr>
      {open && (
        <tr>
          <td colSpan={5} className="!border-b-[1.5px] !border-ink bg-paper-2 !p-0">
            <div className="grid grid-cols-[1fr_auto_auto] gap-x-6 gap-y-1 px-4 py-3 text-[12.5px]">
              <span className="kicker">Account</span>
              <span className="kicker text-right">Debit</span>
              <span className="kicker text-right">Credit</span>
              {e.lines.map((l, i) => (
                <div key={i} className="contents">
                  <span className="num truncate">{l.accountId}</span>
                  <span className="num text-right">{l.amountCents < 0 ? fmtUsd(-l.amountCents) : ''}</span>
                  <span className="num text-right">{l.amountCents > 0 ? fmtUsd(l.amountCents) : ''}</span>
                </div>
              ))}
              <span className="border-t border-rule-2 pt-1 font-semibold">Balanced</span>
              <span className="num border-t border-rule-2 pt-1 text-right font-semibold">{fmtUsd(moved)}</span>
              <span className="num border-t border-rule-2 pt-1 text-right font-semibold">{fmtUsd(moved)}</span>
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

function Review({ o, onDone }: { o: OfferingView; onDone: () => void }) {
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const decide = async (decision: 'approve' | 'reject') => {
    setBusy(true)
    try {
      await api.review(o.id, decision, decision === 'reject' ? 'Not approved by the operations desk.' : 'Approved by the operations desk.')
      toast({ title: `${o.ticker} ${decision === 'approve' ? 'approved — offering is open' : 'rejected'}`, tone: decision === 'approve' ? 'ok' : 'plain' })
      onDone()
    } catch (err) {
      toast({ title: 'Could not record the decision', body: err instanceof Error ? err.message : undefined, tone: 'error' })
    } finally {
      setBusy(false)
    }
  }
  const ratio = o.fairValueCents ? o.priceCents / o.fairValueCents : null
  return (
    <div className="border-b border-rule py-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="text-[15px] font-semibold">
            {o.creator.name} <span className="num ml-1 text-[12px] text-ink-3">{o.ticker}</span>
          </div>
          <div className="num mt-1 text-[12.5px] text-ink-2">
            {fmtBps(o.revenueShareBps, { decimals: 0 })} of revenue · {o.termMonths} mo · raising {fmtUsd(o.targetCents, { compact: true })} · {fmtUsd(o.monthlyRevenueCents, { compact: true })}/mo
            self-reported
          </div>
          <div className="mt-1 text-[12.5px]">
            {ratio !== null ? (
              <span className={ratio > 1.25 ? 'text-down' : ratio < 0.9 ? 'text-up' : 'text-ink-2'}>
                Offer price is {fmtBps(Math.round(Math.abs(ratio - 1) * 10_000), { decimals: 0 })} {ratio >= 1 ? 'above' : 'below'} the model
                {ratio > 1.25 ? ' — unlikely to fill' : ''}
              </span>
            ) : (
              <span className="text-ink-3">No model value yet</span>
            )}
          </div>
        </div>
        <div className="flex gap-2">
          <button className="btn btn-sm" disabled={busy} onClick={() => void decide('reject')}>
            <X size={14} /> Reject
          </button>
          <button className="btn btn-ink btn-sm" disabled={busy} onClick={() => void decide('approve')}>
            <Check size={14} /> Approve
          </button>
        </div>
      </div>
    </div>
  )
}

export function Ops() {
  const { user, session, demo } = useSession()
  const admin = user?.role === 'admin'
  const qc = useQueryClient()
  const toast = useToast()
  const { data, error, refetch } = useOps(admin)
  const [kind, setKind] = useState<string | undefined>(undefined)
  const { data: journal } = useJournal(admin, kind)
  const { data: audit } = useAudit(admin)
  const [running, setRunning] = useState(false)

  if (!admin) {
    return (
      <div className="py-16">
        <Empty
          title="The operations desk is for staff."
          action={
            session.demoMode ? (
              <button className="btn btn-ink" onClick={() => void demo('ops')}>
                Sign in to the demo desk
              </button>
            ) : undefined
          }
        >
          It shows the books: reconciliation, the journal, the review queue and the market clock.
        </Empty>
      </div>
    )
  }
  if (error && !data) {
    return (
      <div className="py-10">
        <ErrorNote error={error} retry={() => void refetch()} />
      </div>
    )
  }
  if (!data) return <PageSkeleton />

  const rec = data.reconciliation
  const reconcile = async () => {
    setRunning(true)
    try {
      const r = await api.reconcile()
      toast({ title: r.ok ? 'Books reconcile: every check passed' : 'RECONCILIATION FAILED', tone: r.ok ? 'ok' : 'error' })
      await qc.invalidateQueries({ queryKey: ['ops'] })
    } catch (err) {
      toast({ title: 'Could not run reconciliation', body: err instanceof Error ? err.message : undefined, tone: 'error' })
    } finally {
      setRunning(false)
    }
  }
  const clock = async (input: { paused?: boolean; secondsPerDay?: number }) => {
    try {
      await api.setClock(input)
      await qc.invalidateQueries({ queryKey: ['ops'] })
    } catch (err) {
      toast({ title: 'Could not change the clock', body: err instanceof Error ? err.message : undefined, tone: 'error' })
    }
  }
  const trialTotal = data.trialBalance.reduce((a, r) => a + r.balanceCents, 0)

  return (
    <div className="py-6 md:py-10">
      <header className="enter flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="kicker">Operations desk</div>
          <h1 className="display mt-2 text-[40px] md:text-[56px]">The books</h1>
        </div>
        <div className="flex items-center gap-3">
          {rec ? (
            <Stamp tone={rec.ok ? 'up' : 'down'} tilt={-3} className="text-[11px]">
              {rec.ok ? 'Books balanced' : 'Out of balance'}
            </Stamp>
          ) : (
            <Stamp tone="muted">Not yet checked</Stamp>
          )}
        </div>
      </header>

      <div className="enter mt-6 grid grid-cols-2 gap-x-6 gap-y-5 border-y border-rule-2 py-5 md:grid-cols-4" style={{ animationDelay: '60ms' }}>
        <Stat label="Customer assets" value={fmtUsd(data.aumCents, { compact: true })} sub={`${fmtUsd(data.cashCents, { compact: true })} of it cash`} />
        <Stat label="Fee income" value={fmtUsd(data.feesCents)} sub="trading and placement fees" />
        <Stat label="Traded today" value={fmtUsd(data.volumeTodayCents, { compact: true })} sub={`${fmtInt(data.tradesToday)} trades · ${fmtInt(data.tradesAllTime)} all time`} />
        <Stat label="People" value={fmtInt(data.people)} sub={`${fmtInt(data.guests)} guests`} />
        <Stat label="Listed" value={fmtInt(data.listed)} sub={`${fmtInt(data.offeringsLive)} offerings open`} />
        <Stat label="Journal" value={fmtInt(data.journalEntries)} sub="entries, append-only" />
        <Stat label="Exchange" value={fmtInt(data.engine.commands)} sub={`commands · ${data.engine.queued} queued`} />
        <Stat label="Connected" value={fmtInt(data.clients)} sub={`${data.db === 'embedded' ? 'embedded Postgres' : 'Postgres server'}`} />
      </div>

      <div className="mt-10 grid gap-10 lg:grid-cols-2">
        <section className="enter min-w-0" style={{ animationDelay: '100ms' }}>
          <SectionHead kicker={rec ? `Last run ${new Date(rec.ranAt).toLocaleTimeString()}` : 'Never run'} title="Reconciliation">
            <button className="btn btn-sm" onClick={() => void reconcile()} disabled={running}>
              <RefreshCw size={13} className={running ? 'animate-spin' : ''} /> Run now
            </button>
          </SectionHead>
          <p className="mt-3 text-[12.5px] leading-relaxed text-ink-2">
            Every balance is recomputed from the journal and compared with what the exchange is running on. It runs every few market days, on demand, and after every test.
          </p>
          <ul className="mt-3">
            {(rec?.checks ?? []).map((c) => (
              <li key={c.name} className="flex items-start gap-3 border-b border-rule py-2.5">
                <span className={cn('mt-0.5 grid size-5 shrink-0 place-items-center rounded-full', c.ok ? 'bg-up-soft text-up' : 'bg-down text-white')}>
                  {c.ok ? <Check size={12} strokeWidth={3} /> : <X size={12} strokeWidth={3} />}
                </span>
                <span className="min-w-0">
                  <span className="block text-[13.5px] font-semibold">{c.name}</span>
                  <span className={cn('block text-[12px] break-words', c.ok ? 'text-ink-3' : 'text-down')}>{c.detail}</span>
                </span>
              </li>
            ))}
            {!rec && <li className="py-4 text-[13px] text-ink-3">No run recorded yet. Run it now.</li>}
          </ul>
        </section>

        <div className="min-w-0 space-y-10">
          <section className="enter" style={{ animationDelay: '140ms' }}>
            <SectionHead kicker="All accounts, by type" title="Trial balance" />
            <table className="sheet mt-1">
              <thead>
                <tr>
                  <th>Account type</th>
                  <th className="r">Accounts</th>
                  <th className="r">Balance</th>
                </tr>
              </thead>
              <tbody>
                {data.trialBalance.map((r) => (
                  <tr key={r.type}>
                    <td>{ACCOUNT_TYPE[r.type] ?? r.type}</td>
                    <td className="r num">{fmtInt(r.accounts)}</td>
                    <td className="r">
                      <Money cents={r.balanceCents} />
                    </td>
                  </tr>
                ))}
                <tr>
                  <td className="!border-b-0 font-semibold">Net of everything</td>
                  <td className="!border-b-0" />
                  <td className={cn('r num !border-b-0 font-semibold', trialTotal === 0 ? 'text-up' : 'text-down')}>{fmtUsd(trialTotal)}</td>
                </tr>
              </tbody>
            </table>
            <p className="mt-2 text-[12px] leading-relaxed text-ink-3">
              Money enters from the outside world, which is why that row is negative. Everything else adds back up to it, to the cent.
            </p>
          </section>

          <section className="enter" style={{ animationDelay: '180ms' }}>
            <SectionHead kicker={data.clock.paused ? 'Paused' : `Running · a day every ${data.clock.secondsPerDay}s`} title="Market clock">
              <button className="btn btn-sm" onClick={() => void clock({ paused: !data.clock.paused })}>
                {data.clock.paused ? <Play size={13} /> : <Pause size={13} />}
                {data.clock.paused ? 'Resume' : 'Pause'}
              </button>
            </SectionHead>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <span className="kicker mr-1">Seconds per market day</span>
              {SPEEDS.map((s) => (
                <button key={s} className="chip num" aria-pressed={data.clock.secondsPerDay === s} onClick={() => void clock({ secondsPerDay: s })}>
                  {s}s
                </button>
              ))}
            </div>
            <p className="mt-2 text-[12px] leading-relaxed text-ink-3">
              Market time is {shortDateYear(data.clock.simTime)}. The demo runs on accelerated time so payouts, offerings and maturities happen while you watch; it also pauses by
              itself when nobody is connected.
            </p>
          </section>
        </div>
      </div>

      <section className="mt-12">
        <SectionHead kicker={`${fmtInt(data.reviewQueue.length)} waiting`} title="Listing applications" />
        {data.reviewQueue.length === 0 ? (
          <p className="py-5 text-[13.5px] text-ink-3">Nothing to review. Applications from the Creator Studio appear here.</p>
        ) : (
          data.reviewQueue.map((o) => <Review key={o.id} o={o} onDone={() => void qc.invalidateQueries({ queryKey: ['ops'] })} />)
        )}
      </section>

      <section className="mt-12">
        <SectionHead kicker="Newest first · click an entry to see both sides" title="Journal">
          {[undefined, 'trade', 'distribution', 'subscription', 'offering_settlement', 'deposit', 'revenue'].map((k) => (
            <button key={k ?? 'all'} className="chip" aria-pressed={kind === k} onClick={() => setKind(k)}>
              {k ? k.replace(/_/g, ' ') : 'All'}
            </button>
          ))}
        </SectionHead>
        <div className="scroll-x">
          <table className="sheet min-w-[560px]">
            <thead>
              <tr>
                <th className="pl-2.5">#</th>
                <th>Kind</th>
                <th>Memo</th>
                <th className="hidden md:table-cell">Market date</th>
                <th className="r pr-2.5">Moved</th>
              </tr>
            </thead>
            <tbody>{(journal ?? []).map((e) => <Entry key={e.seq} e={e} />)}</tbody>
          </table>
        </div>
      </section>

      <section className="mt-12">
        <SectionHead kicker="Who did what" title="Audit log" />
        {(audit ?? []).length === 0 ? (
          <p className="py-5 text-[13.5px] text-ink-3">No audited actions yet.</p>
        ) : (
          <table className="sheet">
            <thead>
              <tr>
                <th>When</th>
                <th>Who</th>
                <th>Action</th>
                <th className="hidden md:table-cell">Detail</th>
              </tr>
            </thead>
            <tbody>
              {(audit ?? []).slice(0, 25).map((a) => (
                <tr key={a.seq}>
                  <td className="num whitespace-nowrap text-ink-2">{new Date(a.at).toLocaleTimeString()}</td>
                  <td>{a.actor ?? 'system'}</td>
                  <td className="num text-[12.5px]">{a.action}</td>
                  <td className="num hidden max-w-[360px] truncate text-[12px] text-ink-3 md:table-cell">{JSON.stringify(a.data)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  )
}
