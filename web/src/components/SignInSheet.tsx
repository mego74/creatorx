import { ArrowRight, Briefcase, Coins, Mail } from 'lucide-react'
import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { fmtUsd } from '@shared/format'
import { useSite } from '@/lib/queries'
import { useSession } from '@/lib/session'
import { useToast } from '@/lib/toast'
import { venueHref, WAITLIST_HREF } from '@/lib/venue'
import { Sheet } from './ui'

function Door({
  icon,
  title,
  body,
  onClick,
  busy,
  primary = false,
}: {
  icon: ReactNode
  title: string
  body: string
  onClick: () => void
  busy: boolean
  primary?: boolean
}) {
  return (
    <button
      onClick={onClick}
      disabled={busy}
      className={`btn h-auto w-full justify-start gap-3.5 px-4 py-3.5 text-left whitespace-normal ${primary ? 'btn-ink' : ''}`}
    >
      <span className={`grid size-9 shrink-0 place-items-center rounded-full border-[1.5px] ${primary ? 'border-paper/40' : 'border-ink'}`}>{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] leading-tight font-semibold">{title}</span>
        <span className={`mt-0.5 block text-[12.5px] leading-snug font-normal ${primary ? 'text-paper/70' : 'text-ink-2'}`}>{body}</span>
      </span>
      <ArrowRight size={16} className={busy ? 'blink' : ''} />
    </button>
  )
}

export function SignInSheet() {
  const s = useSession()
  const { data: site } = useSite()
  const toast = useToast()
  const navigate = useNavigate()
  const [view, setView] = useState<'doors' | 'email'>('doors')
  const [creating, setCreating] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [form, setForm] = useState({ displayName: '', email: '', password: '' })

  useEffect(() => {
    if (s.signInOpen) {
      setView(s.session.demoMode ? 'doors' : 'email')
      setError(null)
    }
  }, [s.signInOpen, s.session.demoMode])

  const run = async (name: string, fn: () => Promise<void>, welcome: string, then?: () => void) => {
    setBusy(name)
    setError(null)
    try {
      await fn()
      toast({ title: welcome, tone: 'ok' })
      then?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Try again.')
    } finally {
      setBusy(null)
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    void run(
      'email',
      () => (creating ? s.register(form) : s.login({ email: form.email, password: form.password })),
      creating ? `Welcome. ${fmtUsd(s.session.startingCashCents, { decimals: 0 })} of paper money is in your account.` : 'Signed in.',
    )
  }

  const cash = fmtUsd(s.session.startingCashCents, { decimals: 0 })
  // In the demo of a two-market site, accounts are wiped whenever the demo starts over,
  // so it offers no email accounts: an account to keep belongs in the real market.
  const playOnly = s.session.venue === 'demo'
  return (
    <Sheet
      open={s.signInOpen}
      onClose={s.closeSignIn}
      kicker={s.signInReason ?? (s.session.demoMode ? 'Play money · no card, no risk' : 'Paper money · no card, no risk')}
      title={view === 'doors' ? 'Step onto the floor' : creating ? 'Open an account' : 'Sign in'}
    >
      {view === 'doors' ? (
        <div className="space-y-2.5">
          <Door
            primary
            icon={<Coins size={17} />}
            title={`Start fresh with ${cash}`}
            body="A new account funded with play money. No sign-up."
            busy={busy !== null}
            onClick={() => void run('guest', s.guest, `You're in. ${cash} of play money is ready.`)}
          />
          <Door
            icon={<Briefcase size={17} />}
            title="Tour a demo portfolio"
            body="Fourteen months of holdings, trades and monthly payouts already in place."
            busy={busy !== null}
            onClick={() => void run('demo', () => s.demo('investor'), 'You are viewing the demo portfolio.', () => navigate('/portfolio'))}
          />
          {!playOnly && (
            <Door
              icon={<Mail size={17} />}
              title="Use an email"
              body="Keep the same account across visits."
              busy={busy !== null}
              onClick={() => setView('email')}
            />
          )}
          {error && <p className="pt-1 text-[13px] text-down">{error}</p>}
          {playOnly && (
            <p className="pt-2 text-[12px] leading-relaxed text-ink-3">
              The demo starts over from time to time and play accounts go with it.
              {site?.venues.includes('real') ? (
                <>
                  {' '}
                  For an account you keep, use the{' '}
                  <a className="underline underline-offset-2 hover:text-ink" href={venueHref('real')}>
                    real market
                  </a>
                  .
                </>
              ) : site?.waitlist ? (
                <>
                  {' '}
                  The real market is not open yet:{' '}
                  <a className="underline underline-offset-2 hover:text-ink" href={WAITLIST_HREF}>
                    join the waiting list
                  </a>{' '}
                  to hear when it is.
                </>
              ) : null}
            </p>
          )}
          <div className="flex items-center justify-between pt-3 text-[12px] text-ink-3">
            <span>Nothing here is real money.</span>
            {s.session.demoOps && (
              <button
                className="underline underline-offset-2 hover:text-ink"
                disabled={busy !== null}
                onClick={() => void run('ops', () => s.demo('ops'), 'Signed in to the operations desk.', () => navigate('/ops'))}
              >
                Operations desk (demo)
              </button>
            )}
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-3">
          {creating && (
            <label className="block">
              <span className="kicker">Name</span>
              <input
                className="field mt-1"
                autoComplete="name"
                required
                minLength={2}
                maxLength={40}
                value={form.displayName}
                onChange={(e) => setForm({ ...form, displayName: e.target.value })}
              />
            </label>
          )}
          <label className="block">
            <span className="kicker">Email</span>
            <input
              className="field mt-1"
              type="email"
              autoComplete="email"
              required
              value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
            />
          </label>
          <label className="block">
            <span className="kicker">Password</span>
            <input
              className="field mt-1"
              type="password"
              autoComplete={creating ? 'new-password' : 'current-password'}
              required
              minLength={creating ? 8 : 1}
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
            />
            {creating && <span className="mt-1 block text-[11.5px] text-ink-3">At least 8 characters.</span>}
          </label>
          {error && <p className="text-[13px] text-down">{error}</p>}
          <button className="btn btn-ink btn-lg w-full" disabled={busy !== null}>
            {busy ? 'One moment…' : creating ? `Open account with ${cash}` : 'Sign in'}
          </button>
          <div className="flex items-center justify-between pt-1 text-[12.5px] text-ink-2">
            <button type="button" className="underline underline-offset-2" onClick={() => setCreating(!creating)}>
              {creating ? 'I already have an account' : 'Create a new account'}
            </button>
            {s.session.demoMode && (
              <button type="button" className="underline underline-offset-2" onClick={() => setView('doors')}>
                Back
              </button>
            )}
          </div>
          {s.session.venue === 'real' && (
            <p className="border-t border-rule pt-3 text-[12px] leading-relaxed text-ink-3">
              This is the real market: real creators, checked before they list, traded with paper money. To play with invented ones first, try the{' '}
              <a className="underline underline-offset-2 hover:text-ink" href={venueHref('demo')}>
                demo
              </a>
              .
            </p>
          )}
        </form>
      )}
    </Sheet>
  )
}
