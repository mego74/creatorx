import { Check } from 'lucide-react'
import { useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link } from 'react-router'
import { fmtBps, fmtInt, fmtPct, fmtUsd, plural } from '@shared/format'
import { addMonths, periodKey } from '@shared/time'
import { CATEGORIES, type StudioApplication, type StudioListing } from '@shared/types'
import { designOffering, MODEL, normalizeMix, SOURCE_LABEL, SOURCES, type OfferingVerdict, type Source } from '@shared/valuation'
import { Bars, Legend } from '@/components/charts'
import { Seal } from '@/components/Seal'
import { Line, SectionHead, Stamp } from '@/components/ui'
import { CreatorChecks, MonthlyStatement } from '@/components/Verification'
import { simNow } from '@/lib/live'
import { useApply, useStudio } from '@/lib/queries'
import { useSession } from '@/lib/session'
import { cn } from '@/lib/util'
import { OfferingProgress } from './Offerings'

const VERDICT: Record<OfferingVerdict, { stamp: string; tone: 'up' | 'ink' | 'down'; line: string }> = {
  generous: { stamp: 'Generous', tone: 'up', line: 'Investors would snap this up. You could raise more for the same slice, or give up less.' },
  fair: { stamp: 'Fairly priced', tone: 'ink', line: 'About where the model values it. Likely to fill within its window.' },
  rich: { stamp: 'On the rich side', tone: 'down', line: 'Above the model. It may fill slowly, or stall short of its minimum.' },
  overpriced: { stamp: 'Overpriced', tone: 'down', line: 'Well above the model. Expect this to miss its minimum and be refunded.' },
}

function Slider({
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
  format,
  hint,
}: {
  label: string
  value: number
  onChange: (v: number) => void
  min: number
  max: number
  step?: number
  format: (v: number) => string
  hint?: string
}) {
  return (
    <label className="block">
      <span className="flex items-baseline justify-between">
        <span className="kicker">{label}</span>
        <span className="num text-[15px] font-medium">{format(value)}</span>
      </span>
      <input type="range" className="mt-2 w-full" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      {hint && <span className="mt-0.5 block text-[11.5px] leading-snug text-ink-3">{hint}</span>}
    </label>
  )
}

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="block">
      <span className="kicker">{label}</span>
      <div className="mt-1">{children}</div>
      {hint && <span className="mt-1 block text-[11.5px] leading-snug text-ink-3">{hint}</span>}
    </label>
  )
}

const STEPS = ['Checks', 'Offering open', 'Funded', 'Trading'] as const

function ListingCard({ l }: { l: StudioListing }) {
  const o = l.offering
  const failed = o.status === 'failed' || o.status === 'rejected'
  const step = o.status === 'in_review' ? 0 : o.status === 'upcoming' || o.status === 'live' ? 1 : l.securityStatus === 'trading' || l.securityStatus === 'matured' ? 3 : 2
  return (
    <div className="card-ink p-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <Seal ticker={o.ticker} hue={o.creator.hue} size={56} />
          <div>
            <div className="num text-[12px] font-semibold text-ink-2">{o.ticker}</div>
            <div className="display text-[26px] leading-none">{o.creator.name}</div>
          </div>
        </div>
        {failed ? (
          <Stamp tone="down">{o.status === 'failed' ? 'Unfunded · refunded' : 'Not approved'}</Stamp>
        ) : (
          <ol className="flex items-center gap-1.5 text-[11px]">
            {STEPS.map((s, i) => (
              <li key={s} className="flex items-center gap-1.5">
                <span
                  className={cn(
                    'grid size-5 place-items-center rounded-full border text-[10px] font-bold',
                    i < step ? 'border-ink bg-ink text-paper' : i === step ? 'border-ink bg-mark text-[#17140f]' : 'border-rule-2 text-ink-3',
                  )}
                >
                  {i < step ? <Check size={11} strokeWidth={3} /> : i + 1}
                </span>
                <span className={cn('hidden sm:inline', i === step ? 'font-semibold' : 'text-ink-3')}>{s}</span>
                {i < STEPS.length - 1 && <span className="mx-0.5 h-px w-3 bg-rule-2 sm:w-5" />}
              </li>
            ))}
          </ol>
        )}
      </div>

      {(o.status === 'live' || o.status === 'funded' || o.status === 'failed') && <OfferingProgress o={o} className="mt-5" />}
      {o.status === 'in_review' && (
        <>
          <p className="mt-4 text-[13.5px] leading-relaxed text-ink-2">
            Nothing reaches investors until four checks have passed. Then the offering opens for {fmtInt(21)} days.{' '}
            {o.fairValueCents ? (
              <>
                The model values a share at <span className="num text-ink">{fmtUsd(o.fairValueCents)}</span> against your offer price of{' '}
                <span className="num text-ink">{fmtUsd(o.priceCents)}</span>.
              </>
            ) : (
              <>The model will value a share once your revenue is confirmed; your offer price is <span className="num text-ink">{fmtUsd(o.priceCents)}</span>.</>
            )}
          </p>
          <CreatorChecks l={l} />
        </>
      )}
      {o.reviewNote && failed && <p className="mt-3 text-[13px] text-ink-2">{o.reviewNote}</p>}
      <MonthlyStatement l={l} />

      <div className="mt-5 grid grid-cols-2 gap-x-6 gap-y-4 border-t border-rule pt-4 md:grid-cols-4">
        <div>
          <div className="kicker">Terms</div>
          <div className="num mt-1 text-[14px]">
            {fmtBps(o.revenueShareBps, { decimals: 0 })} · {o.termMonths} mo
          </div>
        </div>
        <div>
          <div className="kicker">Capital received</div>
          <div className="num mt-1 text-[14px]">{fmtUsd(l.proceedsCents)}</div>
        </div>
        <div>
          <div className="kicker">Paid to investors</div>
          <div className="num mt-1 text-[14px]">
            {fmtUsd(l.paidToInvestorsCents)} <span className="text-ink-3">· {plural(l.periodsPaid, 'month')}</span>
          </div>
        </div>
        <div>
          <div className="kicker">Share price</div>
          <div className="num mt-1 text-[14px]">{l.priceCents ? fmtUsd(l.priceCents) : `${fmtUsd(o.priceCents)} offer`}</div>
        </div>
      </div>
      <div className="mt-4 flex gap-2">
        <Link className="btn btn-sm" to={l.securityStatus === 'trading' ? `/c/${o.ticker}` : `/offerings/${o.id}`}>
          {l.securityStatus === 'trading' ? 'See it trade' : 'View the offering'}
        </Link>
      </div>
    </div>
  )
}

export function Studio() {
  const { user, session, openSignIn } = useSession()
  const { data: studio } = useStudio()
  const apply = useApply()
  const listingsRef = useRef<HTMLDivElement>(null)

  // ----------------------------------------------------------- the terms
  const [monthly, setMonthly] = useState('24000')
  const [growth, setGrowth] = useState(30)
  const [mix, setMix] = useState<Record<Source, number>>({ ads: 45, sponsors: 30, merch: 15, memberships: 10 })
  const [shared, setShared] = useState<Record<Source, boolean>>({ ads: true, sponsors: true, merch: true, memberships: true })
  const [share, setShare] = useState(10)
  const [term, setTerm] = useState(48)
  const [raise, setRaise] = useState<string | null>(null)

  // ------------------------------------------------------ the application
  const [form, setForm] = useState({ name: '', handle: '', category: 'Tech', tagline: '', bio: '', subscribers: '', ticker: '', useOfFunds: '', inviteCode: '' })
  const [error, setError] = useState<string | null>(null)

  const calc = useMemo(() => {
    const eligible = SOURCES.filter((s) => shared[s])
    const total = SOURCES.reduce((a, s) => a + mix[s], 0) || 1
    const eligibleShare = eligible.reduce((a, s) => a + mix[s], 0) / total
    const monthlyCents = Math.round((Number(monthly) || 0) * 100)
    const monthlyEligibleCents = Math.round(monthlyCents * eligibleShare)
    // The market's model does not take a growth claim at face value: it shrinks it toward a prior.
    const modelGrowth = 0.7 * (growth / 100) + 0.3 * MODEL.priorGrowth
    const lastPeriod = addMonths(periodKey(simNow()), -1)
    const base = {
      monthlyEligibleCents,
      growthAnnual: modelGrowth,
      mix: normalizeMix(mix, eligible.length ? eligible : SOURCES),
      revenueShareBps: share * 100,
      termMonths: term,
      lastPeriod,
    }
    const fair = designOffering({ ...base, raiseCents: 1 }).fairValueCents
    const suggested = Math.max(500_000, Math.round((fair * 0.95) / 100_000) * 100_000)
    const raiseCents = raise === null ? suggested : Math.round((Number(raise) || 0) * 100)
    const design = designOffering({ ...base, raiseCents: Math.max(1, raiseCents) })
    const years = Math.ceil(term / 12)
    const byYear = Array.from({ length: years }, (_, y) => ({
      investors: design.pool.slice(y * 12, y * 12 + 12).reduce((a, b) => a + b, 0),
      kept: design.kept.slice(y * 12, y * 12 + 12).reduce((a, b) => a + b, 0),
    }))
    const shares = Math.max(500, Math.round(raiseCents / 1000 / 100) * 100)
    return { eligible, eligibleShare, monthlyCents, monthlyEligibleCents, modelGrowth, fair, suggested, raiseCents, design, byYear, shares, priceCents: Math.max(100, Math.round(raiseCents / shares)) }
  }, [monthly, growth, mix, shared, share, term, raise])

  const { design } = calc
  const verdict = VERDICT[design.verdict]
  const fee = Math.round((calc.raiseCents * session.fees.placementBps) / 10_000)
  const mixTotal = SOURCES.reduce((a, s) => a + mix[s], 0)
  const usable = calc.monthlyCents >= 50_000 && calc.eligible.length > 0 && calc.raiseCents >= 500_000

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!user) return openSignIn('An account to list your revenue')
    setError(null)
    const application: StudioApplication = {
      name: form.name,
      handle: form.handle,
      category: form.category,
      tagline: form.tagline,
      bio: form.bio,
      subscribers: Number(form.subscribers) || 0,
      monthlyRevenueCents: calc.monthlyCents,
      growthAnnualBps: growth * 100,
      mix,
      eligibleSources: calc.eligible,
      ticker: form.ticker.toUpperCase(),
      revenueShareBps: share * 100,
      termMonths: term,
      raiseCents: calc.raiseCents,
      useOfFunds: form.useOfFunds,
      inviteCode: form.inviteCode.trim() || undefined,
    }
    apply.mutate(application, {
      onSuccess: () => {
        setForm({ name: '', handle: '', category: 'Tech', tagline: '', bio: '', subscribers: '', ticker: '', useOfFunds: '', inviteCode: '' })
        setTimeout(() => listingsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 200)
      },
      onError: (err) => setError(err instanceof Error ? err.message : 'The application was not submitted.'),
    })
  }

  return (
    <div className="py-6 md:py-10">
      <header className="enter max-w-3xl">
        <div className="kicker">For creators</div>
        <h1 className="display mt-2 text-[44px] md:text-[64px]">Price your own offering.</h1>
        <p className="serif mt-4 text-[18px] leading-snug text-ink-2">
          Decide how much of your revenue to share and for how long, and see what it is worth, what it will cost you, and whether investors are likely to fund it — before you
          commit to anything.
        </p>
      </header>

      {studio && studio.listings.length > 0 && (
        <section ref={listingsRef} className="enter mt-10 scroll-mt-20">
          <SectionHead kicker="Your side of the market" title="Your listings" />
          <div className="grid gap-5 pt-5">
            {studio.listings.map((l) => (
              <ListingCard key={l.offering.id} l={l} />
            ))}
          </div>
        </section>
      )}
      {(!studio || studio.listings.length === 0) && <div ref={listingsRef} />}

      <div className="mt-10 grid gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
        {/* ------------------------------------------------------- inputs */}
        <section className="enter min-w-0 space-y-7" style={{ animationDelay: '80ms' }}>
          <div className="kicker border-b-[1.5px] border-ink pb-2">1 · Your income</div>
          <Field label="Revenue last month, all sources">
            <div className="relative">
              <span className="num pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-3">$</span>
              <input className="field num pl-6 text-[17px]" inputMode="numeric" value={monthly} onChange={(e) => setMonthly(e.target.value.replace(/[^\d]/g, '').slice(0, 8))} aria-label="Monthly revenue in dollars" />
            </div>
          </Field>
          <Slider
            label="Growth you expect, a year"
            value={growth}
            onChange={setGrowth}
            min={-20}
            max={150}
            step={5}
            format={(v) => `${v > 0 ? '+' : ''}${v}%`}
            hint={`Investors’ models discount a growth claim. From yours they will assume about ${fmtPct(calc.modelGrowth, { sign: true, decimals: 0 })} at first, fading over time.`}
          />
          <div>
            <div className="flex items-baseline justify-between">
              <span className="kicker">Where it comes from · tick what you will share</span>
              <span className={cn('num text-[12px]', mixTotal === 100 ? 'text-ink-3' : 'text-down')}>{mixTotal}%</span>
            </div>
            <div className="mt-2 space-y-1.5">
              {SOURCES.map((s) => (
                <div key={s} className="flex items-center gap-3">
                  <label className="flex flex-1 cursor-pointer items-center gap-2.5 text-[14px]">
                    <input type="checkbox" className="size-4 accent-(--ink)" checked={shared[s]} onChange={(e) => setShared({ ...shared, [s]: e.target.checked })} />
                    <span className={shared[s] ? '' : 'text-ink-3 line-through'}>{SOURCE_LABEL[s]}</span>
                  </label>
                  <div className="relative w-24">
                    <input
                      className="field num h-9 pr-7 text-right text-[14px]"
                      inputMode="numeric"
                      value={mix[s]}
                      onChange={(e) => setMix({ ...mix, [s]: Math.min(100, Number(e.target.value.replace(/[^\d]/g, '')) || 0) })}
                      aria-label={`${SOURCE_LABEL[s]} share of income, percent`}
                    />
                    <span className="num pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-ink-3">%</span>
                  </div>
                </div>
              ))}
            </div>
            {mixTotal !== 100 && <p className="mt-1.5 text-[11.5px] text-ink-3">These will be scaled to add up to 100%.</p>}
          </div>

          <div className="kicker border-b-[1.5px] border-ink pb-2 pt-2">2 · What you offer</div>
          <Slider label="Share of that revenue" value={share} onChange={setShare} min={1} max={30} format={(v) => `${v}%`} />
          <Slider
            label="For how long"
            value={term}
            onChange={setTerm}
            min={12}
            max={84}
            step={6}
            format={(v) => `${v} months`}
            hint="After the last month, investors are owed nothing and 100% of revenue is yours again."
          />
          <Field label="How much to raise" hint={`The model values this slice at ${fmtUsd(calc.fair, { compact: true })} today.`}>
            <div className="relative">
              <span className="num pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-3">$</span>
              <input
                className="field num pl-6 text-[17px]"
                inputMode="numeric"
                value={raise ?? String(Math.round(calc.suggested / 100))}
                onChange={(e) => setRaise(e.target.value.replace(/[^\d]/g, '').slice(0, 8))}
                aria-label="Amount to raise in dollars"
              />
            </div>
            <div className="mt-2 flex flex-wrap gap-1">
              {(
                [
                  ['Model −15%', 0.85],
                  ['At the model', 1],
                  ['Model +20%', 1.2],
                ] as const
              ).map(([label, k]) => (
                <button key={label} type="button" className="chip h-6 px-2 text-[11px]" onClick={() => setRaise(String(Math.round((calc.fair * k) / 100_000) * 1000))}>
                  {label}
                </button>
              ))}
            </div>
          </Field>
        </section>

        {/* ------------------------------------------------------ results */}
        <section className="enter min-w-0" style={{ animationDelay: '140ms' }}>
          <div className="card-ink p-5 md:p-6 lg:sticky lg:top-[68px]">
            <div className="flex items-start justify-between gap-4">
              <div>
                <div className="kicker">The deal, as the market will see it</div>
                <p className="serif mt-2 text-[19px] leading-snug">{usable ? verdict.line : 'Fill in your income and terms to price the offering.'}</p>
              </div>
              {usable && (
                <Stamp tone={verdict.tone} tilt={3} className="mt-1 shrink-0">
                  {verdict.stamp}
                </Stamp>
              )}
            </div>

            <div className="mt-5 grid grid-cols-2 gap-x-6 gap-y-4 border-y border-rule-2 py-4">
              <div>
                <div className="kicker">You receive</div>
                <div className="figure mt-1 text-[34px]">{fmtUsd(calc.raiseCents - fee, { compact: true })}</div>
                <div className="text-[11.5px] text-ink-3">
                  of {fmtUsd(calc.raiseCents, { compact: true })} raised, after the {fmtBps(session.fees.placementBps, { decimals: 0 })} fee
                </div>
              </div>
              <div>
                <div className="kicker">It costs you about</div>
                <div className="figure mt-1 text-[34px]">{design.investorIrr !== null ? fmtPct(design.investorIrr, { decimals: 1 }) : '—'}</div>
                <div className="text-[11.5px] text-ink-3">a year — what investors earn if the projection holds</div>
              </div>
            </div>

            <div className="mt-4 space-y-2">
              <Line label={`Projected payouts to investors over ${term} months`} value={fmtUsd(design.totalPoolCents, { compact: true })} />
              <Line label="That is, per dollar raised" value={`${design.multiple.toFixed(2)}×`} />
              <Line label="Investors get their money back in" value={design.paybackMonths ? `${design.paybackMonths} months` : 'not within the term'} />
              <Line label="Revenue you keep over the term" value={fmtUsd(design.totalKeptCents, { compact: true })} />
              <Line label="Offered as" value={`${fmtInt(calc.shares)} shares at ${fmtUsd(calc.priceCents)}`} strong />
            </div>

            <div className="mt-6">
              <div className="flex items-end justify-between gap-3">
                <div className="kicker">Each year of the term</div>
                <Legend
                  items={[
                    { label: 'To investors', fill: 'accent' },
                    { label: 'You keep', fill: 'hatch' },
                  ]}
                />
              </div>
              <Bars
                className="mt-2"
                height={180}
                labels={calc.byYear.map((_, i) => `Year ${i + 1}`)}
                series={[
                  { key: 'inv', label: 'To investors', values: calc.byYear.map((y) => y.investors), fill: 'accent' },
                  { key: 'kept', label: 'You keep', values: calc.byYear.map((y) => y.kept), fill: 'hatch' },
                ]}
                formatY={(v) => fmtUsd(v, { compact: true, decimals: 0 })}
              />
            </div>
            <p className="mt-4 text-[11.5px] leading-relaxed text-ink-3">
              A projection from a simple model, not a promise. If revenue grows faster, investors do better and so do you; if it falls, payouts fall with it and you never owe
              a fixed amount.
            </p>
          </div>
        </section>
      </div>

      {/* --------------------------------------------------------- apply */}
      <section className="mt-14">
        <SectionHead kicker="3 · Put it in front of investors" title="Apply to list" />
        <form onSubmit={submit} className="grid gap-x-8 gap-y-4 pt-6 md:grid-cols-2">
          <Field label="Channel or brand name">
            <input className="field" required minLength={2} maxLength={60} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value, ticker: form.ticker || '' })} />
          </Field>
          <div className="grid grid-cols-[1fr_120px] gap-4">
            <Field label="Handle">
              <input
                className="field"
                required
                pattern="@?[A-Za-z0-9._\-]{3,30}"
                title="Your YouTube handle: 3 to 30 letters, numbers, dots, dashes or underscores"
                maxLength={31}
                placeholder="@yourname"
                value={form.handle}
                onChange={(e) => setForm({ ...form, handle: e.target.value.replace(/\s/g, '') })}
              />
            </Field>
            <Field label="Ticker">
              <input
                className="field num uppercase"
                required
                pattern="[A-Za-z]{2,5}"
                maxLength={5}
                placeholder="ABCD"
                value={form.ticker}
                onChange={(e) => setForm({ ...form, ticker: e.target.value.replace(/[^A-Za-z]/g, '').toUpperCase() })}
              />
            </Field>
          </div>
          <Field label="Category">
            <select className="field" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
              {CATEGORIES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </Field>
          <Field label="Subscribers, all platforms">
            <input className="field num" required inputMode="numeric" value={form.subscribers} onChange={(e) => setForm({ ...form, subscribers: e.target.value.replace(/[^\d]/g, '').slice(0, 9) })} />
          </Field>
          <Field label="One line about what you make">
            <input className="field" required minLength={4} maxLength={120} value={form.tagline} onChange={(e) => setForm({ ...form, tagline: e.target.value })} />
          </Field>
          <Field label="What the money is for">
            <input className="field" required minLength={10} maxLength={400} value={form.useOfFunds} onChange={(e) => setForm({ ...form, useOfFunds: e.target.value })} />
          </Field>
          <div className="md:col-span-2">
            <Field
              label={session.inviteOnly ? 'Invitation code' : 'Invitation code · if you were given one'}
              hint={session.inviteOnly ? 'CreatorX is listing creators by invitation for now. Use the code our team gave you.' : undefined}
            >
              <input
                className="field num uppercase md:max-w-xs"
                required={session.inviteOnly}
                maxLength={20}
                placeholder="CX-XXXX-XXXX"
                value={form.inviteCode}
                onChange={(e) => setForm({ ...form, inviteCode: e.target.value.toUpperCase() })}
              />
            </Field>
          </div>
          <div className="md:col-span-2">
            <Field label="About you, for investors">
              <textarea className="field" rows={3} required minLength={10} maxLength={600} value={form.bio} onChange={(e) => setForm({ ...form, bio: e.target.value })} />
            </Field>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-4 md:col-span-2">
            <p className="max-w-xl text-[12.5px] leading-relaxed text-ink-2">
              You are applying to offer <strong className="font-semibold text-ink">{share}%</strong> of{' '}
              {calc.eligible.length === 4 ? 'all revenue' : calc.eligible.map((s) => SOURCE_LABEL[s].toLowerCase()).join(', ') || '—'} for{' '}
              <strong className="font-semibold text-ink">{term} months</strong>, raising <strong className="num font-semibold text-ink">{fmtUsd(calc.raiseCents, { decimals: 0 })}</strong>.
              Applying is the start, not the listing: before anything reaches investors you prove the channel is yours, back up twelve months of revenue, sign the agreement and
              authorise collection, and a reviewer confirms it.
            </p>
            <button className="btn btn-ink btn-lg" disabled={apply.isPending || !usable}>
              {!user ? 'Get an account to apply' : apply.isPending ? 'Submitting…' : 'Submit for review'}
            </button>
          </div>
          {error && <p className="text-[13px] text-down md:col-span-2">{error}</p>}
        </form>
      </section>
    </div>
  )
}
