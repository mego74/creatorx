import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Copy, ExternalLink } from 'lucide-react'
import { useState, type ClipboardEvent, type ReactNode } from 'react'
import { fmtUsd } from '@shared/format'
import { periodLabel } from '@shared/time'
import type {
  ChannelMethod,
  CollectionMethod,
  RevenueMethod,
  StatementFigures,
  StatementFlag,
  StudioListing,
  VerificationSummary,
  VerificationView,
} from '@shared/types'
import { api } from '@/lib/api'
import { useSession } from '@/lib/session'
import { useToast } from '@/lib/toast'
import { cn, shortDateYear } from '@/lib/util'
import { Line, Sheet, Skeleton, Stamp } from './ui'

/** How each check was made, in the words shown to investors. */
export const CHANNEL_METHOD: Record<ChannelMethod, string> = {
  youtube_api: 'Checked against YouTube',
  staff: 'Confirmed by staff',
  demo: 'Simulated',
}
export const REVENUE_METHOD: Record<RevenueMethod, string> = {
  platform_access: 'Confirmed on the platform’s own figures',
  documents: 'Confirmed from statements',
  connected: 'Pulled directly from the platform',
  demo: 'Simulated',
}
export const COLLECTION_METHOD: Record<CollectionMethod, string> = {
  payout_routing: 'Platform payouts routed through CreatorX',
  direct_debit: 'Monthly direct debit',
  demo: 'Simulated',
}

const sum = (m: StatementFigures): number => m.ads + m.sponsors + m.merch + m.memberships

// ------------------------------------------------------------ agreement ----

/** The agreement behind an offering. With `onSign`, the creator signs it here. */
export function AgreementSheet({
  offeringId,
  open,
  onClose,
  onSign,
}: {
  offeringId: string
  open: boolean
  onClose: () => void
  onSign?: (name: string) => Promise<void>
}) {
  const { data, error } = useQuery({ queryKey: ['agreement', offeringId], queryFn: () => api.agreement(offeringId), enabled: open, staleTime: 5_000 })
  const [name, setName] = useState('')
  const [accept, setAccept] = useState(false)
  const [busy, setBusy] = useState(false)
  const sign = async () => {
    if (!onSign) return
    setBusy(true)
    try {
      await onSign(name)
      onClose()
    } finally {
      setBusy(false)
    }
  }
  return (
    <Sheet open={open} onClose={onClose} kicker="Revenue-share agreement" title={data?.signedAt ? 'As signed' : onSign ? 'Read, then sign' : 'The agreement'} wide>
      {error ? (
        <p className="text-[13.5px] text-down">The agreement could not be loaded.</p>
      ) : !data ? (
        <Skeleton className="h-64 w-full" />
      ) : (
        <>
          <pre className="serif max-h-[48dvh] overflow-y-auto rounded-sm border border-rule-2 bg-paper-2 p-4 text-[13.5px] leading-relaxed whitespace-pre-wrap">{data.text}</pre>
          {data.signedAt ? (
            <p className="mt-3 text-[12px] leading-relaxed text-ink-3">
              Signed {shortDateYear(data.signedAt)}
              {data.signedName ? ` by ${data.signedName}` : ' by the creator'}. Fingerprint of the signed text:{' '}
              <span className="num break-all text-ink-2">{data.hash}</span>
            </p>
          ) : onSign ? (
            <div className="mt-4 space-y-3">
              <label className="block">
                <span className="kicker">Your full name, as your signature</span>
                <input className="field mt-1" value={name} maxLength={100} autoComplete="name" onChange={(e) => setName(e.target.value)} />
              </label>
              <label className="flex cursor-pointer items-start gap-2.5 text-[13px] leading-snug">
                <input type="checkbox" className="mt-0.5 size-4 accent-(--ink)" checked={accept} onChange={(e) => setAccept(e.target.checked)} />
                <span>I have read this agreement, the channel is mine, and the figures I give are true.</span>
              </label>
              <button className="btn btn-ink btn-lg w-full" disabled={busy || !accept || name.trim().length < 3} onClick={() => void sign()}>
                {busy ? 'Signing…' : 'Sign the agreement'}
              </button>
            </div>
          ) : (
            <p className="mt-3 text-[12px] text-ink-3">Not signed yet.</p>
          )}
        </>
      )}
    </Sheet>
  )
}

// --------------------------------------------------- what investors see ----

/** The outcome of each check and how it was made. No working details: those are for the creator and staff. */
export function ChecksPanel({ v, offeringId, creatorName }: { v: VerificationSummary; offeringId: string | null; creatorName: string }) {
  const [open, setOpen] = useState(false)
  const on = (iso: string | null) => (iso ? ` · ${shortDateYear(iso)}` : '')
  const pending = <span className="text-ink-3">Not yet</span>
  return (
    <section>
      <div className="flex items-end justify-between gap-3 border-b-[1.5px] border-ink pb-2">
        <div className="kicker">Checked before listing</div>
        {v.simulated ? (
          <Stamp tone="muted" tilt={2}>
            Simulated
          </Stamp>
        ) : v.verified ? (
          <Stamp tone="accent" tilt={2}>
            Verified
          </Stamp>
        ) : (
          <Stamp tone="muted" tilt={2}>
            Being checked
          </Stamp>
        )}
      </div>
      <div className="mt-3 space-y-2">
        <Line label="The channel is the creator’s" value={v.gates.channel === 'verified' && v.channelMethod ? `${CHANNEL_METHOD[v.channelMethod]}${on(v.channelAt)}` : pending} />
        <Line
          label={v.revenueMonths > 0 ? `Revenue · ${v.revenueMonths} months on record` : 'Revenue'}
          value={v.gates.revenue === 'verified' && v.revenueMethod ? `${REVENUE_METHOD[v.revenueMethod]}${on(v.revenueAt)}` : pending}
        />
        <Line
          label="Revenue-share agreement"
          value={
            v.gates.agreement === 'signed' && offeringId ? (
              <button className="font-medium underline decoration-rule-2 underline-offset-[3px] hover:decoration-ink" onClick={() => setOpen(true)}>
                Signed{on(v.agreementAt)} · read it
              </button>
            ) : (
              pending
            )
          }
        />
        <Line label="Collection at source" value={v.gates.collection === 'authorized' && v.collectionMethod ? COLLECTION_METHOD[v.collectionMethod] : pending} />
      </div>
      <p className="mt-3 text-[12px] leading-relaxed text-ink-3">
        {v.simulated
          ? `${creatorName} is one of this demo’s invented creators, so its checks are simulated. A real creator’s channel and revenue are confirmed by staff before anything is offered.`
          : v.verified
            ? 'Staff confirmed the channel and twelve months of revenue before this offering was allowed to open.'
            : 'An offering cannot open until all four have passed.'}
      </p>
      {offeringId && <AgreementSheet offeringId={offeringId} open={open} onClose={() => setOpen(false)} />}
    </section>
  )
}

// ----------------------------------------------------- the creator's side ----

type Tone = 'done' | 'wait' | 'todo' | 'bad'
const TONE: Record<Tone, string> = {
  done: 'border-up bg-up-soft text-up',
  wait: 'border-rule-2 bg-paper-2 text-ink-2',
  todo: 'border-ink text-ink',
  bad: 'border-down bg-down-soft text-down',
}

function Step({ n, title, tone, status, children }: { n: number; title: string; tone: Tone; status: string; children?: ReactNode }) {
  return (
    <li className="border-b border-rule py-4 last:border-b-0">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className={cn('grid size-6 shrink-0 place-items-center rounded-full border text-[11px] font-bold', tone === 'done' ? 'border-ink bg-ink text-paper' : 'border-ink')}>
            {tone === 'done' ? <Check size={12} strokeWidth={3} /> : n}
          </span>
          <span className="truncate text-[15px] font-semibold">{title}</span>
        </div>
        <span className={cn('shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap', TONE[tone])}>{status}</span>
      </div>
      {children && <div className="mt-3 pl-9 text-[13.5px] leading-relaxed text-ink-2">{children}</div>}
    </li>
  )
}

export function Flags({ flags, lead }: { flags: StatementFlag[]; lead: string }) {
  if (flags.length === 0) return null
  return (
    <div className="mt-3 rounded-sm border border-down bg-down-soft px-3 py-2.5 text-[12.5px] leading-snug">
      <div className="font-semibold text-down">{lead}</div>
      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-ink-2">
        {flags.map((f, i) => (
          <li key={`${f.code}-${i}`}>{f.message}</li>
        ))}
      </ul>
    </div>
  )
}

/** One line on a stated track record: how long, how much, and its recent run-rate. */
export function recordLine(statements: StatementFigures[]): string {
  if (statements.length === 0) return 'No statements yet.'
  const total = statements.reduce((a, m) => a + sum(m), 0)
  const recent = statements.slice(-3).reduce((a, m) => a + sum(m), 0) / Math.min(3, statements.length)
  return `${statements.length} months, ${periodLabel(statements[0].period)} to ${periodLabel(statements[statements.length - 1].period)} · ${fmtUsd(total, { compact: true })} in all · ${fmtUsd(recent, { decimals: 0 })} a month lately`
}

const SOURCE_COLUMNS = [
  ['ads', 'Ads'],
  ['sponsors', 'Sponsors'],
  ['merch', 'Merch'],
  ['memberships', 'Members'],
] as const
type Cell = (typeof SOURCE_COLUMNS)[number][0]

/** Twelve months by four sources, in dollars. A block copied from a spreadsheet can be pasted into any cell. */
function StatementsForm({ periods, busy, onSubmit }: { periods: string[]; busy: boolean; onSubmit: (input: { evidence: string; statements: StatementFigures[]; monthlyViews?: number; uploadsPerMonth?: number }) => void }) {
  const [grid, setGrid] = useState<Record<string, Record<Cell, string>>>(() =>
    Object.fromEntries(periods.map((p) => [p, { ads: '', sponsors: '', merch: '', memberships: '' }])),
  )
  const [evidence, setEvidence] = useState('')
  const [views, setViews] = useState('')
  const [uploads, setUploads] = useState('')
  const dollars = (s: string) => Math.round((Number(s.replace(/[^\d.]/g, '')) || 0) * 100)
  const statements = periods.map((p) => ({ period: p, ads: dollars(grid[p].ads), sponsors: dollars(grid[p].sponsors), merch: dollars(grid[p].merch), memberships: dollars(grid[p].memberships) }))
  const total = statements.reduce((a, m) => a + sum(m), 0)
  const set = (period: string, cell: Cell, value: string) => setGrid((g) => ({ ...g, [period]: { ...g[period], [cell]: value.replace(/[^\d.]/g, '').slice(0, 10) } }))

  const paste = (e: ClipboardEvent<HTMLInputElement>, row: number, col: number) => {
    const text = e.clipboardData.getData('text')
    if (!/[\t\n]/.test(text)) return
    e.preventDefault()
    setGrid((g) => {
      const next = { ...g }
      text
        .trim()
        .split(/\r?\n/)
        .forEach((line, r) => {
          const period = periods[row + r]
          if (!period) return
          next[period] = { ...next[period] }
          line.split('\t').forEach((value, c) => {
            const cell = SOURCE_COLUMNS[col + c]?.[0]
            if (cell) next[period][cell] = value.replace(/[^\d.]/g, '').slice(0, 10)
          })
        })
      return next
    })
  }

  return (
    <div>
      <p>
        State what you earned in each of the last twelve months, in dollars, by source. You can paste a block straight from a spreadsheet. Nothing here is shown to investors until
        a reviewer has confirmed it.
      </p>
      <div className="scroll-x mt-3">
        <table className="sheet min-w-[460px]">
          <thead>
            <tr>
              <th>Month</th>
              {SOURCE_COLUMNS.map(([, label]) => (
                <th key={label} className="r">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {periods.map((p, row) => (
              <tr key={p}>
                <td className="num whitespace-nowrap text-ink-2">{periodLabel(p)}</td>
                {SOURCE_COLUMNS.map(([cell, label], col) => (
                  <td key={cell} className="!py-1">
                    <input
                      className="field num h-8 px-2 text-right text-[13px]"
                      inputMode="decimal"
                      placeholder="0"
                      value={grid[p][cell]}
                      onChange={(e) => set(p, cell, e.target.value)}
                      onPaste={(e) => paste(e, row, col)}
                      aria-label={`${label}, ${periodLabel(p)}, dollars`}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="kicker">Views in a typical month · optional</span>
          <input className="field num mt-1 h-9" inputMode="numeric" value={views} onChange={(e) => setViews(e.target.value.replace(/[^\d]/g, '').slice(0, 11))} />
        </label>
        <label className="block">
          <span className="kicker">Uploads in a typical month · optional</span>
          <input className="field num mt-1 h-9" inputMode="numeric" value={uploads} onChange={(e) => setUploads(e.target.value.replace(/[^\d]/g, '').slice(0, 4))} />
        </label>
      </div>
      <label className="mt-3 block">
        <span className="kicker">Where can we see the proof?</span>
        <textarea
          className="field mt-1"
          rows={2}
          maxLength={600}
          placeholder="For example: viewer access to my YouTube Studio is granted to your review address; bank statements are in this shared folder…"
          value={evidence}
          onChange={(e) => setEvidence(e.target.value)}
        />
      </label>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <span className="num text-[12.5px] text-ink-3">{fmtUsd(total)} over twelve months</span>
        <button
          className="btn btn-ink"
          disabled={busy || total === 0 || evidence.trim().length < 10}
          onClick={() => onSubmit({ evidence, statements, monthlyViews: views ? Number(views) : undefined, uploadsPerMonth: uploads ? Number(uploads) : undefined })}
        >
          {busy ? 'Sending…' : 'Submit statements'}
        </button>
      </div>
    </div>
  )
}

/** The four checks as the applicant works through them in the Studio. */
export function CreatorChecks({ l }: { l: StudioListing }) {
  const v: VerificationView = l.verification
  const id = l.offering.id
  const { session } = useSession()
  const qc = useQueryClient()
  const toast = useToast()
  const [busy, setBusy] = useState<string | null>(null)
  const [signing, setSigning] = useState(false)
  const [method, setMethod] = useState<'payout_routing' | 'direct_debit'>('payout_routing')
  const [proof, setProof] = useState('')

  const act = async (key: string, run: () => Promise<unknown>, done: string) => {
    setBusy(key)
    try {
      await run()
      toast({ title: done, tone: 'ok' })
    } catch (err) {
      toast({ title: 'That did not go through', body: err instanceof Error ? err.message : undefined, tone: 'error' })
      throw err
    } finally {
      setBusy(null)
      void qc.invalidateQueries({ queryKey: ['studio'] })
      void qc.invalidateQueries({ queryKey: ['agreement', id] })
    }
  }
  const quietly = (p: Promise<unknown>) => void p.catch(() => undefined)

  const g = v.gates
  const passed = [g.channel === 'verified', g.revenue === 'verified', g.agreement === 'signed', g.collection === 'authorized'].filter(Boolean).length
  const channel: [Tone, string] =
    g.channel === 'verified' ? ['done', 'Confirmed'] : g.channel === 'claimed' ? ['wait', 'Being checked'] : g.channel === 'failed' ? ['bad', 'Not found'] : ['todo', 'To do']
  const revenue: [Tone, string] =
    g.revenue === 'verified' ? ['done', 'Confirmed'] : g.revenue === 'submitted' ? ['wait', 'With a reviewer'] : g.revenue === 'rejected' ? ['bad', 'Sent back'] : ['todo', 'To do']

  return (
    <div className="mt-5 border-t border-rule pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="kicker">Before your offering can open</div>
        <div className="num text-[12px] text-ink-3">{passed} of 4 checks passed</div>
      </div>
      <ol>
        <Step n={1} title="Prove the channel is yours" tone={channel[0]} status={channel[1]}>
          {g.channel === 'verified' ? (
            <p>
              {v.channel.method ? CHANNEL_METHOD[v.channel.method] : 'Confirmed'}
              {v.channel.at ? ` on ${shortDateYear(v.channel.at)}` : ''}. You can take the code out of your description now.
            </p>
          ) : (
            <>
              <p>
                Put this code anywhere in the description of{' '}
                <a className="inline-flex items-center gap-1 font-medium text-ink underline decoration-rule-2 underline-offset-[3px]" href={v.channel.url} target="_blank" rel="noreferrer">
                  {v.channel.handle} <ExternalLink size={12} />
                </a>
                . Only someone who controls the channel can do that. Take it out again once it is confirmed.
              </p>
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <code className="num rounded-sm border border-rule-2 bg-paper-2 px-3 py-2 text-[14px] font-semibold tracking-wide text-ink select-all">{v.channel.code}</code>
                <button
                  className="btn btn-sm"
                  onClick={() => void navigator.clipboard?.writeText(v.channel.code).then(() => toast({ title: 'Code copied', tone: 'plain' }))}
                >
                  <Copy size={13} /> Copy
                </button>
                {g.channel !== 'claimed' && (
                  <button className="btn btn-ink btn-sm" disabled={busy !== null} onClick={() => quietly(act('channel', () => api.claimChannel(id), 'We will check your channel'))}>
                    {busy === 'channel' ? 'Sending…' : 'I have added it'}
                  </button>
                )}
              </div>
              {g.channel === 'claimed' && <p className="mt-2 text-ink-3">You have told us it is there. A reviewer will look at the channel.</p>}
              {g.channel === 'failed' && <p className="mt-2 text-down">{v.channel.note ?? 'The code was not found on the channel.'} Add it and tell us again.</p>}
            </>
          )}
        </Step>

        <Step n={2} title="Back up your revenue" tone={revenue[0]} status={revenue[1]}>
          {g.revenue === 'rejected' && <p className="mb-2 text-down">{v.revenue.note ?? 'A reviewer sent these back.'}</p>}
          {g.revenue === 'pending' || g.revenue === 'rejected' ? (
            v.revenue.generated ? (
              <>
                <p>
                  Your creator is invented, so this demo generated a twelve-month record around your pitch. In a real market you would state each month yourself and show where
                  the proof is.
                </p>
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <input className="field h-9 min-w-[200px] flex-1 text-[13px]" placeholder="Where the proof would be (optional here)" maxLength={600} value={proof} onChange={(e) => setProof(e.target.value)} />
                  <button className="btn btn-ink btn-sm" disabled={busy !== null} onClick={() => quietly(act('revenue', () => api.submitRevenue(id, { evidence: proof }), 'Statements submitted'))}>
                    {busy === 'revenue' ? 'Sending…' : 'Submit the statements'}
                  </button>
                </div>
              </>
            ) : (
              <StatementsForm periods={v.revenue.periods} busy={busy === 'revenue'} onSubmit={(input) => quietly(act('revenue', () => api.submitRevenue(id, input), 'Statements submitted'))} />
            )
          ) : (
            <>
              <p className="num text-[13px] text-ink">{recordLine(v.revenue.statements)}</p>
              {g.revenue === 'verified' ? (
                <p className="mt-1">
                  {v.revenue.method ? REVENUE_METHOD[v.revenue.method] : 'Confirmed'}
                  {v.revenue.at ? ` on ${shortDateYear(v.revenue.at)}` : ''}. This is now your public track record.
                </p>
              ) : (
                <>
                  <p className="mt-1 text-ink-3">A reviewer is checking these against the source. Nothing is public until they are confirmed.</p>
                  <Flags flags={v.revenue.flags} lead="A reviewer will ask about" />
                </>
              )}
            </>
          )}
        </Step>

        <Step n={3} title="Sign the agreement" tone={g.agreement === 'signed' ? 'done' : 'todo'} status={g.agreement === 'signed' ? 'Signed' : 'To do'}>
          {g.agreement === 'signed' ? (
            <p>
              Signed{v.agreement.signedName ? ` as ${v.agreement.signedName}` : ''}
              {v.agreement.signedAt ? ` on ${shortDateYear(v.agreement.signedAt)}` : ''}.{' '}
              <button className="font-medium text-ink underline decoration-rule-2 underline-offset-[3px]" onClick={() => setSigning(true)}>
                Read what you signed
              </button>
            </p>
          ) : (
            <>
              <p>The revenue-share agreement, written from the exact terms you applied with. Investors will be able to read it.</p>
              <button className="btn btn-ink btn-sm mt-2.5" onClick={() => setSigning(true)}>
                Read and sign
              </button>
            </>
          )}
        </Step>

        <Step n={4} title="Authorise collection" tone={g.collection === 'authorized' ? 'done' : 'todo'} status={g.collection === 'authorized' ? 'Authorised' : 'To do'}>
          {g.collection === 'authorized' ? (
            <p>{v.collection.method ? COLLECTION_METHOD[v.collection.method] : 'Authorised'}. Investors are paid from what is collected, never from a promise.</p>
          ) : (
            <>
              <p>Investors’ share is collected at source each month, so paying them never depends on anyone remembering to. Choose how.</p>
              <div className="mt-2.5 space-y-1.5">
                {(
                  [
                    ['payout_routing', 'Route my platform payouts through my CreatorX collection account', 'The share is taken as the money arrives; the rest is passed on to you.'],
                    ['direct_debit', 'Debit my bank account each month', 'Once the month’s revenue is confirmed, the share is collected by direct debit.'],
                  ] as const
                ).map(([value, title, detail]) => (
                  <label key={value} className="flex cursor-pointer items-start gap-2.5">
                    <input type="radio" name={`collection-${id}`} className="mt-1 size-4 accent-(--ink)" checked={method === value} onChange={() => setMethod(value)} />
                    <span>
                      <span className="block font-medium text-ink">{title}</span>
                      <span className="block text-[12.5px] text-ink-3">{detail}</span>
                    </span>
                  </label>
                ))}
              </div>
              <button className="btn btn-ink btn-sm mt-3" disabled={busy !== null} onClick={() => quietly(act('collection', () => api.authorizeCollection(id, method), 'Collection authorised'))}>
                {busy === 'collection' ? 'Sending…' : 'Authorise'}
              </button>
              <p className="mt-2 text-[12px] text-ink-3">On paper money this is a recorded mandate. With real money it becomes a payment instruction with a banking partner.</p>
            </>
          )}
        </Step>
      </ol>

      <p className="mt-1 rounded-sm bg-paper-2 px-3 py-2.5 text-[12.5px] leading-relaxed text-ink-2">
        {v.ready
          ? 'Every check has passed. Your offering opens as soon as it is approved.'
          : v.awaitingReview
            ? session.demoMode && v.revenue.generated
              ? 'Your part is done. In this demo an automated reviewer stands in for staff after about one market day. It checks nothing, and the listing is marked as simulated.'
              : 'Your part is done. A reviewer now confirms your channel and your revenue, then approves the application.'
            : 'Work through the four checks in any order. A reviewer confirms your channel and revenue once you have done your part.'}
      </p>

      <AgreementSheet
        offeringId={id}
        open={signing}
        onClose={() => setSigning(false)}
        onSign={g.agreement === 'signed' ? undefined : (name) => act('agreement', () => api.signAgreement(id, name), 'Agreement signed')}
      />
    </div>
  )
}

/** After listing: the month a creator who states their own revenue owes next. */
export function MonthlyStatement({ l }: { l: StudioListing }) {
  const due = l.statementDue
  const qc = useQueryClient()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const [amounts, setAmounts] = useState<Record<Cell, string>>({ ads: '', sponsors: '', merch: '', memberships: '' })
  const [evidence, setEvidence] = useState('')
  if (!due) return null
  const cents = (s: string) => Math.round((Number(s) || 0) * 100)
  const month = periodLabel(due.period)
  const submit = async () => {
    setBusy(true)
    try {
      await api.submitStatement(l.offering.id, { period: due.period, ads: cents(amounts.ads), sponsors: cents(amounts.sponsors), merch: cents(amounts.merch), memberships: cents(amounts.memberships), evidence })
      toast({ title: `${month} statement submitted`, tone: 'ok' })
    } catch (err) {
      toast({ title: 'That did not go through', body: err instanceof Error ? err.message : undefined, tone: 'error' })
    } finally {
      setBusy(false)
      void qc.invalidateQueries({ queryKey: ['studio'] })
    }
  }
  return (
    <div className="mt-5 border-t border-rule pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="kicker">Monthly statement · {month}</div>
        <span className={cn('rounded-full border px-2.5 py-0.5 text-[11px] font-semibold', TONE[due.status === 'submitted' ? 'wait' : due.status === 'rejected' ? 'bad' : 'todo'])}>
          {due.status === 'submitted' ? 'With a reviewer' : due.status === 'rejected' ? 'Sent back' : 'Due'}
        </span>
      </div>
      {due.status === 'submitted' ? (
        <p className="mt-2 text-[13.5px] text-ink-2">A reviewer is confirming it. Your investors are paid for {month} as soon as it is.</p>
      ) : (
        <>
          <p className="mt-2 text-[13.5px] leading-relaxed text-ink-2">
            {due.status === 'rejected' ? <span className="text-down">{due.note ?? 'A reviewer sent this back.'} </span> : null}
            State what you earned in {month}, in dollars. Your investors are paid once a reviewer has confirmed it.
          </p>
          <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
            {SOURCE_COLUMNS.map(([cell, label]) => (
              <label key={cell} className="block">
                <span className="kicker">{label}</span>
                <input
                  className="field num mt-1 h-9 text-right"
                  inputMode="decimal"
                  placeholder="0"
                  value={amounts[cell]}
                  onChange={(e) => setAmounts({ ...amounts, [cell]: e.target.value.replace(/[^\d.]/g, '').slice(0, 10) })}
                />
              </label>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input className="field h-9 min-w-[220px] flex-1 text-[13px]" placeholder="Where can we see the proof?" maxLength={600} value={evidence} onChange={(e) => setEvidence(e.target.value)} />
            <button className="btn btn-ink btn-sm" disabled={busy || evidence.trim().length < 10} onClick={() => void submit()}>
              {busy ? 'Sending…' : `Submit ${month}`}
            </button>
          </div>
        </>
      )}
    </div>
  )
}
