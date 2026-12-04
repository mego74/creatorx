import { useQueryClient } from '@tanstack/react-query'
import { Bell, Briefcase, ChartCandlestick, Clapperboard, LogOut, Moon, Search, ShieldCheck, Sun, Ticket, User, Wallet } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router'
import { fmtBps, fmtCompact, fmtUsd } from '@shared/format'
import type { SecuritySummary } from '@shared/types'
import { api } from '@/lib/api'
import { useClock, useQuote, useSimNow, useStreamStatus } from '@/lib/live'
import { useMarket, useNotifications, usePortfolio, useSite } from '@/lib/queries'
import { useSession } from '@/lib/session'
import { cn, longDate, relativeDay } from '@/lib/util'
import { VENUE, VENUE_NAME, venueHref, WAITLIST_HREF } from '@/lib/venue'
import { PatternDefs } from './charts'
import { MarketLink } from './MarketLink'
import { Seal } from './Seal'
import { SignInSheet } from './SignInSheet'
import { Stamp } from './ui'

// ------------------------------------------------------------ ticker tape ----

function TapeItem({ s }: { s: SecuritySummary }) {
  const q = useQuote(s.ticker, s.priceCents)
  const bps = s.prevCloseCents > 0 ? Math.round((q.price / s.prevCloseCents - 1) * 10_000) : 0
  return (
    <MarketLink to={`/c/${s.ticker}`} className="num inline-flex items-center gap-2 px-4 text-[11.5px] hover:underline">
      <span className="font-semibold tracking-wide">{s.ticker}</span>
      <span>{fmtUsd(q.price)}</span>
      <span className={bps > 0 ? 'text-[#5fe0a5]' : bps < 0 ? 'text-[#ff8f7c]' : 'opacity-60'}>
        {bps > 0 ? '▲' : bps < 0 ? '▼' : '◆'} {fmtBps(Math.abs(bps))}
      </span>
    </MarketLink>
  )
}

function TickerTape() {
  const { data } = useMarket()
  const list = useMemo(() => (data?.securities ?? []).filter((s) => s.status === 'trading'), [data])
  if (list.length === 0) return <div className="h-7 bg-[#17140f]" />
  return (
    <div className="tape h-7 bg-[#17140f] leading-7 text-[#f4efe3]" aria-label="Live prices" style={{ '--tape-seconds': `${list.length * 5}s` } as React.CSSProperties}>
      <div className="tape-track">
        {[0, 1].map((copy) => (
          <span key={copy} className="inline-flex" aria-hidden={copy === 1}>
            {list.map((s) => (
              <TapeItem key={`${copy}-${s.ticker}`} s={s} />
            ))}
          </span>
        ))}
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ theme ----

function useTheme(): [boolean, () => void] {
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme === 'dark')
  const toggle = () => {
    const next = !dark
    document.documentElement.dataset.theme = next ? 'dark' : 'light'
    try {
      localStorage.setItem('cx-theme', next ? 'dark' : 'light')
    } catch {
      /* private mode */
    }
    setDark(next)
  }
  return [dark, toggle]
}

// ----------------------------------------------------------------- search ----

function SearchBox() {
  const { data } = useMarket()
  const navigate = useNavigate()
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLInputElement>(null)
  const hits = useMemo(() => {
    const needle = q.trim().toLowerCase()
    if (!needle) return []
    return (data?.securities ?? [])
      .filter((s) => s.ticker.toLowerCase().includes(needle) || s.creator.name.toLowerCase().includes(needle) || s.creator.category.toLowerCase().includes(needle))
      .slice(0, 6)
  }, [q, data])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) {
        e.preventDefault()
        ref.current?.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const go = (ticker: string) => {
    setQ('')
    setOpen(false)
    ref.current?.blur()
    navigate(`/c/${ticker}`)
  }

  return (
    <div className="relative hidden lg:block">
      <Search size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-3" />
      <input
        ref={ref}
        value={q}
        onChange={(e) => {
          setQ(e.target.value)
          setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && hits[0]) go(hits[0].ticker)
          if (e.key === 'Escape') ref.current?.blur()
        }}
        placeholder="Search creators"
        aria-label="Search creators"
        className="h-8 w-44 rounded-sm border border-rule-2 bg-transparent pr-7 pl-8 text-[13px] transition-[width,border-color] placeholder:text-ink-3 focus:w-60 focus:border-ink focus:outline-none"
      />
      <kbd className="num pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded-sm border border-rule-2 px-1 text-[10px] text-ink-3">/</kbd>
      {open && hits.length > 0 && (
        <div className="card-ink absolute top-10 right-0 z-50 w-72 overflow-hidden py-1">
          {hits.map((s) => (
            <button key={s.ticker} onMouseDown={(e) => e.preventDefault()} onClick={() => go(s.ticker)} className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-paper-2">
              <Seal ticker={s.ticker} hue={s.creator.hue} size={28} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-semibold">{s.creator.name}</span>
                <span className="num block truncate text-[11px] text-ink-3">
                  {s.ticker}
                  {s.subscribers > 0 && ` · ${fmtCompact(s.subscribers)} subscribers`}
                </span>
              </span>
              <span className="num text-[12.5px]">{fmtUsd(s.priceCents)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------- notifications ----

function Notifications() {
  const { session } = useSession()
  const qc = useQueryClient()
  const now = useSimNow(5000)
  const [open, setOpen] = useState(false)
  const { data } = useNotifications(open)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    if (session.unread > 0) {
      void api.markRead().then(() => qc.invalidateQueries({ queryKey: ['session'] }))
    }
    return () => document.removeEventListener('mousedown', onDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  return (
    <div className="relative" ref={ref}>
      <button className="btn btn-ghost btn-sm relative px-2" onClick={() => setOpen(!open)} aria-label={`Notifications${session.unread ? `, ${session.unread} unread` : ''}`}>
        <Bell size={17} />
        {session.unread > 0 && (
          <span className="num absolute -top-0.5 -right-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-down px-1 text-[9.5px] font-bold text-white">
            {session.unread > 9 ? '9+' : session.unread}
          </span>
        )}
      </button>
      {open && (
        <div className="card-ink pop absolute top-10 right-0 z-50 w-[min(92vw,360px)]">
          <div className="kicker border-b border-rule px-3.5 py-2.5">Your wire</div>
          <div className="max-h-[60vh] overflow-y-auto">
            {!data ? (
              <div className="px-3.5 py-6 text-center text-[13px] text-ink-3">Loading…</div>
            ) : data.length === 0 ? (
              <div className="px-3.5 py-6 text-center text-[13px] text-ink-3">Nothing yet. Fills and payouts land here.</div>
            ) : (
              data.slice(0, 14).map((n) => (
                <Link
                  key={n.seq}
                  to={n.ticker ? `/c/${n.ticker}` : '/portfolio'}
                  onClick={() => setOpen(false)}
                  className="block border-b border-rule px-3.5 py-2.5 last:border-0 hover:bg-paper-2"
                >
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="text-[13px] leading-snug font-semibold">{n.title}</span>
                    <span className="kicker shrink-0">{relativeDay(n.simTime, now)}</span>
                  </div>
                  <div className="mt-0.5 text-[12px] leading-snug text-ink-2">{n.body}</div>
                </Link>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// --------------------------------------------------------------- masthead ----

const NAV = [
  { to: '/markets', label: 'Markets', icon: ChartCandlestick },
  { to: '/offerings', label: 'Offerings', icon: Ticket },
  { to: '/portfolio', label: 'Portfolio', icon: Briefcase },
  { to: '/studio', label: 'For creators', short: 'Studio', icon: Clapperboard },
]

function LiveBadge() {
  const clock = useClock()
  const status = useStreamStatus()
  if (status !== 'live') {
    return (
      <span className="inline-flex items-center gap-1.5">
        <i className="blink size-1.5 rounded-full bg-down" />
        {status === 'connecting' ? 'Connecting to the floor…' : 'Offline — retrying'}
      </span>
    )
  }
  if (!clock || clock.paused) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <i className="size-1.5 rounded-full bg-ink-3" />
        Market paused
      </span>
    )
  }
  // A day that lasts a day is real time: the real market, with no fast-forward.
  if (clock.secondsPerDay >= 86_400) {
    return (
      <span className="inline-flex items-center gap-1.5" title="This market runs in real time. Nobody here is simulated.">
        <i className="blink size-1.5 rounded-full bg-up" />
        Market open <span className="hidden sm:inline">· real time</span>
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1.5" title="This is a simulated market running on accelerated time.">
      <i className="blink size-1.5 rounded-full bg-up" />
      Market open <span className="hidden sm:inline">· one day every {clock.secondsPerDay}s</span>
    </span>
  )
}

/** The two markets, side by side, once both are open. Crossing over reloads the page: they share nothing. */
function VenueSwitch({ className }: { className?: string }) {
  const { data: site } = useSite()
  const venues = site?.venues ?? []
  if (venues.length < 2) return null
  return (
    <div className={cn('seg', className)} role="navigation" aria-label="Demo or real market">
      {venues.map((v) => (
        <a
          key={v}
          href={venueHref(v)}
          aria-current={VENUE === v ? 'page' : undefined}
          title={v === 'demo' ? 'Play money, invented creators, a fast clock' : 'Your own account, checked creators, real time'}
        >
          {VENUE_NAME[v]}
        </a>
      ))}
    </div>
  )
}

function AccountMenu() {
  const { user, session, logout, openSignIn } = useSession()
  const { data: pf } = usePortfolio()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  if (!user) {
    return (
      <div className="flex items-center gap-2">
        {!session.demoMode && (
          <button className="btn btn-ghost btn-sm hidden sm:inline-flex" onClick={() => openSignIn()}>
            Sign in
          </button>
        )}
        <button className="btn btn-ink btn-sm" onClick={() => openSignIn()}>
          {session.demoMode ? 'Get play money' : 'Open an account'}
        </button>
      </div>
    )
  }
  return (
    <div className="flex items-center gap-1.5">
      <Link to="/wallet" className="btn btn-sm hidden gap-1.5 sm:inline-flex" title="Buying power">
        <Wallet size={14} />
        <span className="num">{pf ? fmtUsd(pf.buyingPowerCents) : '—'}</span>
      </Link>
      <Notifications />
      <div className="relative" ref={ref}>
        <button className="btn btn-ghost btn-sm gap-2 px-2" onClick={() => setOpen(!open)} aria-haspopup="menu" aria-expanded={open}>
          <span className="num grid size-6 place-items-center rounded-full bg-ink text-[11px] font-bold text-paper">{user.displayName.slice(0, 1).toUpperCase()}</span>
          <span className="hidden max-w-28 truncate md:inline">{user.displayName}</span>
        </button>
        {open && (
          <div className="card-ink pop absolute top-10 right-0 z-50 w-56 py-1.5" role="menu">
            <div className="border-b border-rule px-3.5 pt-1 pb-2.5">
              <div className="truncate text-[13.5px] font-semibold">{user.displayName}</div>
              <div className="kicker mt-0.5">{user.role === 'admin' ? 'Operations' : user.isGuest ? 'Guest · play account' : (user.email ?? 'Paper account')}</div>
            </div>
            {[
              { to: '/portfolio', label: 'Portfolio', icon: Briefcase },
              { to: '/wallet', label: 'Wallet & statement', icon: Wallet },
              ...(user.role === 'admin' ? [{ to: '/ops', label: 'Operations desk', icon: ShieldCheck }] : []),
            ].map((item) => (
              <Link key={item.to} to={item.to} onClick={() => setOpen(false)} className="flex items-center gap-2.5 px-3.5 py-2 text-[13.5px] hover:bg-paper-2" role="menuitem">
                <item.icon size={15} className="text-ink-3" />
                {item.label}
              </Link>
            ))}
            <button
              className="flex w-full items-center gap-2.5 border-t border-rule px-3.5 py-2 text-left text-[13.5px] hover:bg-paper-2"
              onClick={() => {
                setOpen(false)
                void logout().then(() => navigate('/'))
              }}
              role="menuitem"
            >
              <LogOut size={15} className="text-ink-3" />
              Sign out
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

/** What the red stamp beside the title says: which edition of the paper this is. */
const EDITION = { demo: 'Demo · play money', real: 'Real creators · paper money', home: 'Paper money edition' } as const

function Masthead() {
  const { user } = useSession()
  const { data: site } = useSite()
  const waitlist = site?.waitlist ?? true
  const now = useSimNow(1000)
  const [dark, toggleTheme] = useTheme()
  const issue = Math.max(1, Math.floor((now.getTime() - Date.UTC(2024, 11, 1)) / 86_400_000))

  return (
    <>
      <header className="mx-auto w-full max-w-[1240px] px-4 md:px-6">
        {/* The first page belongs to neither market. An issue number, the demo's clock and its
            fast-forwarded date would only read as mistakes there, so they are kept inside the markets. */}
        <div className={cn('kicker flex items-center gap-3 py-2', VENUE ? 'justify-between' : 'justify-end')}>
          {VENUE && <span className="hidden md:inline">Vol. II · No. {issue}</span>}
          {VENUE && <LiveBadge />}
          <button className="inline-flex items-center gap-1.5 hover:text-ink" onClick={toggleTheme} aria-label="Switch between day and night editions">
            {dark ? <Moon size={12} /> : <Sun size={12} />}
            {dark ? 'Night edition' : 'Day edition'}
          </button>
        </div>
        <div className="border-t border-ink" />
        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 py-3 md:py-4">
          <div className="hidden md:block">
            <Stamp tone="down" tilt={-4}>
              {EDITION[VENUE ?? 'home']}
            </Stamp>
          </div>
          <a href="/" className="display col-start-1 text-[34px] md:col-start-2 md:text-[58px]" aria-label="CreatorX first page">
            Creator<span className="text-accent italic">X</span>
          </a>
          <div className="serif col-span-2 text-right text-[12.5px] leading-tight text-ink-2 italic md:col-span-1 md:text-[15px]">
            {VENUE ? (
              <>
                <span className="md:hidden">{longDate(now).split(', ').slice(1).join(', ')}</span>
                <span className="hidden md:inline">{longDate(now)}</span>
                <span className="kicker mt-1 block not-italic">The creator exchange</span>
              </>
            ) : (
              'The creator exchange'
            )}
          </div>
        </div>
        <div className="double-rule" />
      </header>

      <div className="sticky top-0 z-40 border-b border-rule-2 bg-paper/92 backdrop-blur-sm">
        <div className="mx-auto flex h-12 w-full max-w-[1240px] items-center justify-between gap-3 px-4 md:px-6">
          <nav className="hidden items-center gap-1 md:flex" aria-label="Main">
            <VenueSwitch className="mr-3" />
            {(VENUE ? NAV : []).map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                className={({ isActive }) =>
                  cn(
                    'relative px-3 py-3.5 text-[13.5px] font-semibold transition-colors',
                    isActive ? 'text-ink after:absolute after:inset-x-3 after:bottom-0 after:h-[3px] after:bg-ink' : 'text-ink-3 hover:text-ink',
                  )
                }
              >
                {item.label}
              </NavLink>
            ))}
            {VENUE && user?.role === 'admin' && (
              <NavLink to="/ops" className={({ isActive }) => cn('px-3 py-3.5 text-[13.5px] font-semibold', isActive ? 'text-ink' : 'text-ink-3 hover:text-ink')}>
                Ops desk
              </NavLink>
            )}
          </nav>
          <div className="flex items-center gap-2.5 md:hidden">
            <a href="/" className="display text-[22px]" aria-label="CreatorX first page">
              C<span className="text-accent italic">X</span>
            </a>
            <VenueSwitch />
          </div>
          {VENUE ? (
            <div className="flex items-center gap-2">
              <SearchBox />
              <AccountMenu />
            </div>
          ) : (
            waitlist && (
              <a href={WAITLIST_HREF} className="btn btn-ink btn-sm">
                Join the waiting list
              </a>
            )
          )}
        </div>
      </div>
    </>
  )
}

function MobileTabs() {
  const { user, session, openSignIn } = useSession()
  if (!VENUE) return null
  return (
    <nav className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t-[1.5px] border-ink bg-paper pb-[env(safe-area-inset-bottom)] md:hidden" aria-label="Main">
      {NAV.map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          className={({ isActive }) => cn('flex h-14 flex-col items-center justify-center gap-1 text-[10px] font-semibold', isActive ? 'text-ink' : 'text-ink-3')}
        >
          {({ isActive }) => (
            <>
              <item.icon size={19} strokeWidth={isActive ? 2.4 : 1.8} />
              {item.short ?? item.label}
            </>
          )}
        </NavLink>
      ))}
      {user ? (
        <NavLink to="/wallet" className={({ isActive }) => cn('flex h-14 flex-col items-center justify-center gap-1 text-[10px] font-semibold', isActive ? 'text-ink' : 'text-ink-3')}>
          <Wallet size={19} strokeWidth={1.8} />
          Wallet
        </NavLink>
      ) : (
        <button className="flex h-14 flex-col items-center justify-center gap-1 text-[10px] font-semibold text-ink-3" onClick={() => openSignIn()}>
          <User size={19} strokeWidth={1.8} />
          {session.demoMode ? 'Play' : 'Sign in'}
        </button>
      )}
    </nav>
  )
}

function Footer() {
  const { data: site } = useSite()
  const waitlist = site?.waitlist ?? true
  const venues = site?.venues ?? []
  return (
    <footer className="mx-auto mt-16 w-full max-w-[1240px] px-4 pb-8 md:px-6">
      <div className="double-rule" />
      <div className="grid gap-6 pt-5 text-[12.5px] leading-relaxed text-ink-2 md:grid-cols-[1.4fr_1fr_1fr]">
        <div>
          <div className="display text-2xl text-ink">
            Creator<span className="text-accent italic">X</span>
          </div>
          <p className="mt-2 max-w-md">
            {VENUE === 'real'
              ? 'A working exchange for creator revenue shares, running on paper money. The creators here are real and checked before they list; no money changes hands yet. '
              : 'A working exchange for creator revenue shares, running on paper money. In the demo every creator, price and payout is simulated. '}
            Nothing on this site is an offer to sell, or a solicitation to buy, any security.
          </p>
        </div>
        <div>
          <div className="kicker mb-2">{VENUE ? VENUE_NAME[VENUE] : 'Ways in'}</div>
          {VENUE ? (
            <ul className="space-y-1">
              <li>
                <Link className="hover:underline" to="/markets">
                  Markets
                </Link>
              </li>
              <li>
                <Link className="hover:underline" to="/offerings">
                  Offerings
                </Link>
              </li>
              <li>
                <Link className="hover:underline" to="/studio">
                  List your revenue
                </Link>
              </li>
              {waitlist && (
                <li>
                  <a className="hover:underline" href={WAITLIST_HREF}>
                    Waiting list
                  </a>
                </li>
              )}
            </ul>
          ) : (
            <ul className="space-y-1">
              {venues.includes('demo') && (
                <li>
                  <a className="hover:underline" href={venueHref('demo')}>
                    The demo: play money, invented creators
                  </a>
                </li>
              )}
              {venues.includes('real') && (
                <li>
                  <a className="hover:underline" href={venueHref('real')}>
                    The real market: your account, checked creators
                  </a>
                </li>
              )}
              {waitlist && (
                <li>
                  <a className="hover:underline" href={WAITLIST_HREF}>
                    {venues.includes('real') ? 'Waiting list' : 'The waiting list: hear when the real market opens'}
                  </a>
                </li>
              )}
            </ul>
          )}
        </div>
        <div>
          <div className="kicker mb-2">How to read it</div>
          <p>
            {VENUE === 'real' ? 'Prices are whatever buyers and sellers here agree.' : 'Prices move with a simulated market.'} A share pays a slice of the creator’s
            revenue every month until its contract ends, so judge it on <em>total return</em>: price plus payouts.
          </p>
        </div>
      </div>
    </footer>
  )
}

function ScrollToTop() {
  const { pathname } = useLocation()
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [pathname])
  return null
}

export function Shell() {
  return (
    <div className="flex min-h-dvh flex-col pb-14 md:pb-0">
      <PatternDefs />
      <ScrollToTop />
      <TickerTape />
      <Masthead />
      <main className="mx-auto w-full max-w-[1240px] flex-1 px-4 md:px-6">
        <Outlet />
      </main>
      <Footer />
      <MobileTabs />
      {VENUE && <SignInSheet />}
    </div>
  )
}
