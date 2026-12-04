import { useQueryClient } from '@tanstack/react-query'
import { Check, Copy, Download, ExternalLink, Pause, Play, RefreshCw, X } from 'lucide-react'
import { useState } from 'react'
import { fmtBps, fmtInt, fmtUsd, plural } from '@shared/format'
import { periodLabel } from '@shared/time'
import type { InviteView, JournalEntryView, PendingStatement, ReviewItem, RevenueMethod, WaitlistView } from '@shared/types'
import { Money } from '@/components/Price'
import { Empty, ErrorNote, PageSkeleton, SectionHead, Stamp, Stat } from '@/components/ui'
import { AgreementSheet, COLLECTION_METHOD, Flags, recordLine } from '@/components/Verification'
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

type Outcome = { tone: 'done' | 'wait' | 'bad' | 'todo'; label: string }
const OUTCOME: Record<Outcome['tone'], string> = {
  done: 'bg-up-soft text-up',
  wait: 'bg-mark text-[#17140f]',
  bad: 'bg-down-soft text-down',
  todo: 'bg-paper-2 text-ink-3',
}

function Gate({ title, outcome, children }: { title: string; outcome: Outcome; children: React.ReactNode }) {
  return (
    <div className="grid gap-x-5 gap-y-1.5 border-t border-rule py-3 md:grid-cols-[150px_1fr]">
      <div>
        <div className="text-[13px] font-semibold">{title}</div>
        <span className={cn('mt-1 inline-block rounded-full px-2 py-0.5 text-[10.5px] font-semibold', OUTCOME[outcome.tone])}>{outcome.label}</span>
      </div>
      <div className="min-w-0 text-[13px] leading-relaxed text-ink-2">{children}</div>
    </div>
  )
}

/** One application, with the two checks only staff can make and the decision that follows them. */
function Review({ item, onDone }: { item: ReviewItem; onDone: () => void }) {
  const { offering: o, verification: v, pitch } = item
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [method, setMethod] = useState<Exclude<RevenueMethod, 'demo'>>('platform_access')
  const [showTable, setShowTable] = useState(false)
  const [agreement, setAgreement] = useState(false)

  const run = async (what: string, call: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await call()
      toast({ title: `${o.ticker}: ${what}`, tone: 'ok' })
      setNote('')
      onDone()
    } catch (err) {
      toast({ title: 'That was not recorded', body: err instanceof Error ? err.message : undefined, tone: 'error' })
    } finally {
      setBusy(false)
    }
  }
  const said = note.trim() || undefined
  const g = v.gates
  const ratio = o.fairValueCents ? o.priceCents / o.fairValueCents : null
  const channel: Outcome =
    g.channel === 'verified' ? { tone: 'done', label: 'Confirmed' } : g.channel === 'claimed' ? { tone: 'wait', label: 'Check it' } : g.channel === 'failed' ? { tone: 'bad', label: 'Not found' } : { tone: 'todo', label: 'Creator to do' }
  const revenue: Outcome =
    g.revenue === 'verified' ? { tone: 'done', label: 'Confirmed' } : g.revenue === 'submitted' ? { tone: 'wait', label: 'Check it' } : g.revenue === 'rejected' ? { tone: 'bad', label: 'Sent back' } : { tone: 'todo', label: 'Creator to do' }

  return (
    <div className="border-b-[1.5px] border-ink py-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="text-[16px] font-semibold">
            {o.creator.name} <span className="num ml-1 text-[12px] text-ink-3">{o.ticker}</span>
          </div>
          <div className="num mt-1 text-[12.5px] text-ink-2">
            {fmtBps(o.revenueShareBps, { decimals: 0 })} of revenue · {o.termMonths} mo · raising {fmtUsd(o.targetCents, { compact: true })}
          </div>
          <div className="num mt-0.5 text-[12.5px] text-ink-3">
            Says: {fmtUsd(pitch.monthlyRevenueCents, { compact: true })}/mo · {fmtBps(pitch.growthAnnualBps, { decimals: 0, sign: true })} a year · {fmtInt(pitch.subscribers)} subscribers
          </div>
          <div className="mt-0.5 text-[12.5px]">
            {ratio !== null ? (
              <span className={ratio > 1.25 ? 'text-down' : ratio < 0.9 ? 'text-up' : 'text-ink-2'}>
                Offer price is {fmtBps(Math.round(Math.abs(ratio - 1) * 10_000), { decimals: 0 })} {ratio >= 1 ? 'above' : 'below'} the model
                {ratio > 1.25 ? ' — unlikely to fill' : ''}
              </span>
            ) : (
              <span className="text-ink-3">No model value until revenue is confirmed</span>
            )}
          </div>
        </div>
        <Stamp tone={v.ready ? 'up' : v.awaitingReview ? 'accent' : 'muted'} tilt={2} className="text-[10.5px]">
          {v.ready ? 'Ready to approve' : v.awaitingReview ? 'Waiting on you' : 'Waiting on the creator'}
        </Stamp>
      </div>

      <div className="mt-4">
        <Gate title="1 · Channel" outcome={channel}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <a className="inline-flex items-center gap-1 font-medium text-ink underline decoration-rule-2 underline-offset-[3px]" href={v.channel.url} target="_blank" rel="noreferrer">
              {v.channel.handle} <ExternalLink size={12} />
            </a>
            <span>
              must show <code className="num rounded-sm bg-paper-2 px-1.5 py-0.5 font-semibold text-ink">{v.channel.code}</code> in its description
            </span>
          </div>
          {v.channel.note && <div className="mt-1 text-ink-3">Note: {v.channel.note}</div>}
          {g.channel !== 'verified' && (
            <div className="mt-2 flex flex-wrap gap-2">
              <button className="btn btn-ink btn-sm" disabled={busy} onClick={() => void run('channel confirmed', () => api.verifyGate(o.id, { gate: 'channel', verified: true, note: said ?? 'Code seen on the channel.' }))}>
                <Check size={13} /> I saw the code there
              </button>
              <button className="btn btn-sm" disabled={busy} onClick={() => void run('channel sent back', () => api.verifyGate(o.id, { gate: 'channel', verified: false, note: said ?? 'The code is not on the channel.' }))}>
                <X size={13} /> It is not there
              </button>
            </div>
          )}
        </Gate>

        <Gate title="2 · Revenue" outcome={revenue}>
          <div className="num text-ink">{recordLine(v.revenue.statements)}</div>
          {v.revenue.evidence && <div className="mt-1">Proof, according to the creator: {v.revenue.evidence}</div>}
          {v.revenue.note && <div className="mt-1 text-ink-3">Note: {v.revenue.note}</div>}
          <Flags flags={v.revenue.flags} lead="Look into before confirming" />
          {v.revenue.statements.length > 0 && (
            <button className="mt-2 text-[12px] font-semibold underline underline-offset-2" onClick={() => setShowTable(!showTable)}>
              {showTable ? 'Hide the months' : 'Show every month'}
            </button>
          )}
          {showTable && (
            <div className="scroll-x mt-2">
              <table className="sheet min-w-[420px]">
                <thead>
                  <tr>
                    <th>Month</th>
                    <th className="r">Ads</th>
                    <th className="r">Sponsors</th>
                    <th className="r">Merch</th>
                    <th className="r">Members</th>
                    <th className="r">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {v.revenue.statements.map((m) => (
                    <tr key={m.period}>
                      <td className="num text-ink-2">{periodLabel(m.period)}</td>
                      <td className="r num">{fmtUsd(m.ads, { decimals: 0 })}</td>
                      <td className="r num">{fmtUsd(m.sponsors, { decimals: 0 })}</td>
                      <td className="r num">{fmtUsd(m.merch, { decimals: 0 })}</td>
                      <td className="r num">{fmtUsd(m.memberships, { decimals: 0 })}</td>
                      <td className="r num font-semibold">{fmtUsd(m.ads + m.sponsors + m.merch + m.memberships, { decimals: 0 })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {g.revenue === 'submitted' && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <select className="field h-8 w-auto pr-8 text-[12.5px]" value={method} onChange={(e) => setMethod(e.target.value as typeof method)} aria-label="How the revenue was checked">
                <option value="platform_access">I saw it on the platform’s own figures</option>
                <option value="documents">I checked it against statements</option>
                <option value="connected">It was pulled from the platform</option>
              </select>
              <button className="btn btn-ink btn-sm" disabled={busy} onClick={() => void run('revenue confirmed', () => api.verifyGate(o.id, { gate: 'revenue', verified: true, method, note: said }))}>
                <Check size={13} /> Confirm the record
              </button>
              <button className="btn btn-sm" disabled={busy} onClick={() => void run('statements sent back', () => api.verifyGate(o.id, { gate: 'revenue', verified: false, note: said ?? 'The figures could not be confirmed.' }))}>
                <X size={13} /> Send back
              </button>
            </div>
          )}
        </Gate>

        <Gate title="3 · Agreement" outcome={g.agreement === 'signed' ? { tone: 'done', label: 'Signed' } : { tone: 'todo', label: 'Creator to do' }}>
          {g.agreement === 'signed' ? (
            <>
              Signed by <span className="font-medium text-ink">{v.agreement.signedName}</span>
              {v.agreement.signedAt ? ` on ${shortDateYear(v.agreement.signedAt)}` : ''}.{' '}
              <button className="font-semibold underline underline-offset-2" onClick={() => setAgreement(true)}>
                Read it
              </button>
            </>
          ) : (
            'Not signed yet.'
          )}
        </Gate>

        <Gate title="4 · Collection" outcome={g.collection === 'authorized' ? { tone: 'done', label: 'Authorised' } : { tone: 'todo', label: 'Creator to do' }}>
          {g.collection === 'authorized' && v.collection.method ? COLLECTION_METHOD[v.collection.method] : 'No collection arrangement yet.'}
        </Gate>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-rule pt-3">
        <input className="field h-9 min-w-[220px] flex-1 text-[13px]" placeholder="A note for the record (goes with the next thing you press)" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
        <button className="btn btn-sm" disabled={busy} onClick={() => void run('rejected', () => api.review(o.id, 'reject', said ?? 'Not approved by the operations desk.'))}>
          <X size={14} /> Reject
        </button>
        <button
          className="btn btn-ink btn-sm"
          disabled={busy || !v.ready}
          title={v.ready ? undefined : 'Every check has to pass first'}
          onClick={() => void run('approved — the offering is open', () => api.review(o.id, 'approve', said ?? 'Approved by the operations desk.'))}
        >
          <Check size={14} /> Approve
        </button>
      </div>
      <AgreementSheet offeringId={o.id} open={agreement} onClose={() => setAgreement(false)} />
    </div>
  )
}

/** A stated month from a listed creator. Confirming it pays that creator's investors. */
function Statement({ m, onDone }: { m: PendingStatement; onDone: () => void }) {
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [method, setMethod] = useState<Exclude<RevenueMethod, 'demo'>>('platform_access')
  const decide = async (verified: boolean) => {
    setBusy(true)
    try {
      await api.confirmStatement({ creatorId: m.creatorId, period: m.period, verified, method: verified ? method : undefined, note: note.trim() || undefined })
      toast({ title: verified ? `${m.ticker}: ${periodLabel(m.period)} confirmed, ${fmtUsd(m.poolCents)} paid to investors` : `${m.ticker}: statement sent back`, tone: verified ? 'money' : 'plain' })
      onDone()
    } catch (err) {
      toast({ title: 'That was not recorded', body: err instanceof Error ? err.message : undefined, tone: 'error' })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="border-b border-rule py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div className="text-[15px] font-semibold">
          {m.creatorName} <span className="num ml-1 text-[12px] text-ink-3">{m.ticker}</span> <span className="ml-2 font-normal text-ink-2">{periodLabel(m.period)}</span>
        </div>
        <div className="num text-[13px]">
          {fmtUsd(m.totalCents, { decimals: 0 })} stated · {fmtUsd(m.eligibleCents, { decimals: 0 })} shared · <span className="font-semibold">pays investors {fmtUsd(m.poolCents)}</span>
        </div>
      </div>
      <div className="num mt-1 text-[12.5px] text-ink-2">
        Ads {fmtUsd(m.ads, { decimals: 0 })} · sponsors {fmtUsd(m.sponsors, { decimals: 0 })} · merch {fmtUsd(m.merch, { decimals: 0 })} · members {fmtUsd(m.memberships, { decimals: 0 })}
      </div>
      {m.evidence && <div className="mt-1 text-[12.5px] text-ink-2">Proof, according to the creator: {m.evidence}</div>}
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <select className="field h-8 w-auto pr-8 text-[12.5px]" value={method} onChange={(e) => setMethod(e.target.value as typeof method)} aria-label="How the revenue was checked">
          <option value="platform_access">I saw it on the platform’s own figures</option>
          <option value="documents">I checked it against statements</option>
          <option value="connected">It was pulled from the platform</option>
        </select>
        <input className="field h-8 min-w-[180px] flex-1 text-[12.5px]" placeholder="Note (optional)" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
        <button className="btn btn-ink btn-sm" disabled={busy} onClick={() => void decide(true)}>
          <Check size={13} /> Confirm and pay
        </button>
        <button className="btn btn-sm" disabled={busy} onClick={() => void decide(false)}>
          <X size={13} /> Send back
        </button>
      </div>
    </div>
  )
}

/** Invitations for creators the team has recruited. With the Studio invitation-only, a code is the only way to apply. */
function Invitations({ invites, inviteOnly, onDone }: { invites: InviteView[]; inviteOnly: boolean; onDone: () => void }) {
  const toast = useToast()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const run = async (call: () => Promise<unknown>, done: string) => {
    setBusy(true)
    try {
      await call()
      toast({ title: done, tone: 'ok' })
      setNote('')
      onDone()
    } catch (err) {
      toast({ title: 'That was not recorded', body: err instanceof Error ? err.message : undefined, tone: 'error' })
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="mt-12">
      <SectionHead kicker={inviteOnly ? 'The Studio is invitation-only' : 'Applications are open to anyone; a code marks the ones you recruited'} title="Invitations" />
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input className="field h-9 min-w-[220px] flex-1 text-[13px]" placeholder="Who is it for? (a note for the team)" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
        <button className="btn btn-ink btn-sm" disabled={busy} onClick={() => void run(() => api.createInvite(note), 'Invitation created')}>
          Create an invitation
        </button>
      </div>
      {invites.length > 0 && (
        <table className="sheet mt-2">
          <thead>
            <tr>
              <th>Code</th>
              <th>For</th>
              <th>Status</th>
              <th className="r" />
            </tr>
          </thead>
          <tbody>
            {invites.slice(0, 20).map((i) => (
              <tr key={i.code}>
                <td className="num font-semibold whitespace-nowrap">{i.code}</td>
                <td className="max-w-[280px] truncate text-ink-2">{i.note || '—'}</td>
                <td className="text-[12.5px]">
                  {i.status === 'used' ? `Used by ${i.usedBy ?? 'a creator'}${i.ticker ? ` · ${i.ticker}` : ''}` : i.status === 'revoked' ? 'Withdrawn' : 'Open'}
                </td>
                <td className="r whitespace-nowrap">
                  {i.status === 'open' && (
                    <>
                      <button className="btn btn-ghost btn-sm px-2" onClick={() => void navigator.clipboard?.writeText(i.code).then(() => toast({ title: 'Code copied', tone: 'plain' }))}>
                        <Copy size={13} /> Copy
                      </button>
                      <button className="btn btn-ghost btn-sm px-2" disabled={busy} onClick={() => void run(() => api.revokeInvite(i.code), 'Invitation withdrawn')}>
                        <X size={13} /> Withdraw
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

/** People who left an address on the first page. Addresses are as typed: nothing has confirmed them. */
function WaitingList({ list }: { list: WaitlistView }) {
  const total = list.creators + list.investors
  return (
    <section className="mt-12">
      <SectionHead kicker={`${plural(list.creators, 'creator')} · ${plural(list.investors, 'investor')}`} title="Waiting list">
        {list.readable && total > 0 && (
          <a className="btn btn-sm" href={api.waitlistCsvHref} download>
            <Download size={13} />
            Download all
          </a>
        )}
      </SectionHead>
      {!list.readable ? (
        <p className="py-5 text-[13.5px] text-ink-3">
          Anyone can open this demo desk with one click, so the addresses are not shown here. They are kept with the real market, for its staff.
        </p>
      ) : total === 0 ? (
        <p className="py-5 text-[13.5px] text-ink-3">Nobody yet. People who leave their address on the first page appear here.</p>
      ) : (
        <>
          <div className="scroll-x -mx-4 mt-3 md:mx-0">
            <table className="sheet min-w-[560px] md:min-w-0">
              <thead>
                <tr>
                  <th className="pl-4 md:pl-2.5">Joined</th>
                  <th>As</th>
                  <th>Email</th>
                  <th>Name</th>
                  <th className="pr-4 md:pr-2.5">Channel</th>
                </tr>
              </thead>
              <tbody>
                {list.entries.map((e) => (
                  <tr key={`${e.role}:${e.email}`}>
                    <td className="num pl-4 whitespace-nowrap text-ink-2 md:pl-2.5">{shortDateYear(e.joinedAt)}</td>
                    <td>
                      <span className="kicker">{e.role}</span>
                    </td>
                    <td className="num text-[13px]">{e.email}</td>
                    <td className="text-[13px]">{e.name || <span className="text-ink-3">—</span>}</td>
                    <td className="pr-4 text-[13px] break-all md:pr-2.5">{e.channel || <span className="text-ink-3">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[12px] leading-relaxed text-ink-3">
            {total > list.entries.length ? `The latest ${list.entries.length} of ${fmtInt(total)}; the download has them all. ` : ''}
            Addresses are as people typed them. Nothing has confirmed them, and a channel named here has not been checked.
          </p>
        </>
      )}
    </section>
  )
}

export function Ops() {
  const { user, session, demo, openSignIn } = useSession()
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
            session.demoOps ? (
              <button className="btn btn-ink" onClick={() => void demo('ops')}>
                Sign in to the demo desk
              </button>
            ) : !user && !session.demoMode ? (
              <button className="btn btn-ink" onClick={() => openSignIn('Staff sign in with their operations account')}>
                Sign in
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

          {session.realTime ? (
            <section className="enter" style={{ animationDelay: '180ms' }}>
              <SectionHead kicker="Running · real time" title="Market clock" />
              <p className="mt-2 text-[12px] leading-relaxed text-ink-3">
                Market time is {shortDateYear(data.clock.simTime)}. This market runs on the calendar: a day lasts a day, months close when they end, and the clock cannot
                be paused or sped up.
              </p>
            </section>
          ) : (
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
                Market time is {shortDateYear(data.clock.simTime)}. The demo runs on accelerated time so payouts, offerings and maturities happen while you watch; it pauses
                by itself when nobody is connected, and starts over once it is old and empty.
              </p>
            </section>
          )}
        </div>
      </div>

      <section className="mt-12">
        <SectionHead kicker={`${fmtInt(data.reviewQueue.length)} waiting`} title="Listing applications" />
        {data.reviewQueue.length === 0 ? (
          <p className="py-5 text-[13.5px] text-ink-3">
            Nothing to review. Applications from the Creator Studio appear here; none can be approved until its channel, revenue, agreement and collection have all been checked.
          </p>
        ) : (
          data.reviewQueue.map((r) => <Review key={r.offering.id} item={r} onDone={() => void qc.invalidateQueries({ queryKey: ['ops'] })} />)
        )}
      </section>

      <Invitations invites={data.invites} inviteOnly={session.inviteOnly} onDone={() => void qc.invalidateQueries({ queryKey: ['ops'] })} />

      <WaitingList list={data.waitlist} />

      {data.statements.length > 0 && (
        <section className="mt-12">
          <SectionHead kicker={`${fmtInt(data.statements.length)} waiting · confirming one pays its investors`} title="Monthly statements" />
          {data.statements.map((m) => (
            <Statement key={`${m.creatorId}-${m.period}-${m.ticker}`} m={m} onDone={() => void qc.invalidateQueries({ queryKey: ['ops'] })} />
          ))}
        </section>
      )}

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
