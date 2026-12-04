import { useState, type FormEvent } from 'react'
import { useSite } from '@/lib/queries'
import { useSession } from '@/lib/session'
import { venueHref, WAITLIST_HREF } from '@/lib/venue'

/**
 * The only way into the real market before it opens: the operations login,
 * at /real/ops. Nothing on the site links here, and there is no account to
 * open: everyone else has the demo and the waiting list.
 */
export function StaffDoor() {
  const { login } = useSession()
  const { data: site } = useSite()
  const demo = site?.venues.includes('demo') ?? false
  const waitlist = site?.waitlist ?? false
  const [form, setForm] = useState({ email: '', password: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      // Signed in as staff, the page becomes the operations desk.
      await login(form)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid min-h-dvh place-items-center px-6 py-12">
      <div className="w-full max-w-sm">
        <a href="/" className="display block text-center text-5xl" aria-label="CreatorX first page">
          Creator<span className="text-accent italic">X</span>
        </a>
        <div className="double-rule mx-auto mt-5 w-24" />
        <form onSubmit={submit} className="card-ink mt-8 space-y-3 p-6">
          <div>
            <div className="kicker">Staff only</div>
            <h1 className="mt-1 text-[28px]">Operations desk</h1>
          </div>
          <label className="block">
            <span className="kicker">Email</span>
            <input
              className="field mt-1"
              type="email"
              autoComplete="username"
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
              autoComplete="current-password"
              required
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
            />
          </label>
          {error && (
            <p className="text-[13px] text-down" role="alert">
              {error}
            </p>
          )}
          <button className="btn btn-ink btn-lg w-full" disabled={busy}>
            {busy ? 'One moment…' : 'Sign in'}
          </button>
        </form>
        <p className="mt-5 text-center text-[12.5px] leading-relaxed text-ink-3">
          The real market is not open yet.{(demo || waitlist) && ' Not staff? '}
          {demo && (
            <a className="underline underline-offset-2 hover:text-ink" href={venueHref('demo')}>
              Try the demo
            </a>
          )}
          {demo && waitlist && ' or '}
          {waitlist && (
            <a className="underline underline-offset-2 hover:text-ink" href={WAITLIST_HREF}>
              {demo ? 'join the waiting list' : 'Join the waiting list'}
            </a>
          )}
          {(demo || waitlist) && '.'}
        </p>
      </div>
    </div>
  )
}
