import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query'
import { Component, useEffect, type ReactNode } from 'react'
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router'
import { fmtUsd } from '@shared/format'
import { Shell } from './components/Shell'
import { Empty } from './components/ui'
import { connectStream } from './lib/live'
import { invalidate, STALE, useSite } from './lib/queries'
import { NEW_WORLD_FLAG, SessionProvider, useSession } from './lib/session'
import { ToastProvider, useToast } from './lib/toast'
import { BASENAME, VENUE, venueHref, WAITLIST_HREF } from './lib/venue'
import { Landing } from './pages/Landing'
import { Markets } from './pages/Markets'
import { OfferingDetail } from './pages/OfferingDetail'
import { Offerings } from './pages/Offerings'
import { Ops } from './pages/Ops'
import { Portfolio } from './pages/Portfolio'
import { Security } from './pages/Security'
import { StaffDoor } from './pages/StaffDoor'
import { Studio } from './pages/Studio'
import { WalletPage } from './pages/Wallet'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, refetchOnWindowFocus: true },
    mutations: { retry: false },
  },
})

/** Turns server events into cache invalidations and toasts. */
function LiveBridge() {
  const qc = useQueryClient()
  const toast = useToast()
  useEffect(
    () =>
      connectStream({
        onMarket: () => invalidate(qc, STALE.market),
        onOfferings: () => invalidate(qc, STALE.offerings),
        onNews: () => undefined,
        onDayRoll: () => invalidate(qc, STALE.day),
        onReconnect: () => void qc.invalidateQueries(),
        onAccount: (notes) => {
          invalidate(qc, STALE.account)
          const payouts = notes.filter((n) => n.type === 'payout')
          if (payouts.length > 2) {
            toast({
              title: `${payouts.length} payouts just landed`,
              body: payouts
                .slice(0, 4)
                .map((n) => n.title.replace(' paid you ', ' '))
                .join(' · '),
              tone: 'money',
            })
          }
          for (const n of notes) {
            if (n.type === 'payout' && payouts.length > 2) continue
            toast({ title: n.title, body: n.body, tone: n.type === 'payout' ? 'money' : 'ok' })
          }
        },
      }),
    [qc, toast],
  )
  return null
}

class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(error: unknown) {
    console.error(error)
  }
  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div className="mx-auto max-w-lg px-6 py-24">
        <Empty
          title="This page tripped over itself."
          action={
            <button className="btn btn-ink" onClick={() => window.location.reload()}>
              Reload
            </button>
          }
        >
          Your account and orders are untouched — this is only the display. Reloading usually fixes it.
        </Empty>
      </div>
    )
  }
}

function RequireUser({ children, what }: { children: ReactNode; what: string }) {
  const { user, session, openSignIn } = useSession()
  if (user) return <>{children}</>
  return (
    <div className="py-16">
      <Empty
        title={session.demoMode ? `Take a play account to see ${what}.` : `Sign in to see ${what}.`}
        action={
          <button className="btn btn-ink" onClick={() => openSignIn()}>
            {session.demoMode ? 'Get play money' : 'Sign in or open an account'}
          </button>
        }
      >
        {session.demoMode
          ? 'It takes one click and no sign-up: a play-money account you can trade and collect payouts with.'
          : 'Your account holds your paper money, your shares and your monthly payouts.'}
      </Empty>
    </div>
  )
}

function NotFound() {
  return (
    <div className="py-20">
      <Empty
        title="No such page in this edition."
        action={
          VENUE ? (
            <Link className="btn btn-ink" to="/markets">
              Go to the market
            </Link>
          ) : (
            <a className="btn btn-ink" href="/">
              Go to the first page
            </a>
          )
        }
      />
    </div>
  )
}

/** Addresses from before the site had two markets (/markets, /c/CRCT, …) now live in the demo. */
function MovedToDemo() {
  const { pathname, search } = useLocation()
  const { data: site } = useSite()
  useEffect(() => {
    if (site) window.location.replace(venueHref(site.showcase, pathname + search))
  }, [site, pathname, search])
  return null
}

/** Says so, once, when the page was reloaded because the demo market started over. */
function NewWorldNotice() {
  const toast = useToast()
  const { session } = useSession()
  useEffect(() => {
    try {
      if (sessionStorage.getItem(NEW_WORLD_FLAG) !== '1') return
      sessionStorage.removeItem(NEW_WORLD_FLAG)
    } catch {
      return
    }
    toast({
      title: 'The demo market has started over',
      body: `It is rebuilt from time to time. Your play account went with the old one: take a fresh ${fmtUsd(session.startingCashCents, { decimals: 0 })} to carry on.`,
      tone: 'ok',
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return null
}

/** The real market before it opens has a waiting list and a staff door, and nothing else to show. */
function ToWaitingList() {
  useEffect(() => {
    window.location.replace(WAITLIST_HREF)
  }, [])
  return null
}

function Pages() {
  const { session, user } = useSession()
  // Until the real market opens its pages are for its staff. Anyone else finds the staff
  // sign-in at /real/ops, and the waiting list wherever else they land.
  if (VENUE === 'real' && !session.open && user?.role !== 'admin') {
    return (
      <Routes>
        <Route path="ops" element={<StaffDoor />} />
        <Route path="*" element={<ToWaitingList />} />
      </Routes>
    )
  }
  return (
    <Routes>
      {VENUE ? (
        // Inside a market: /demo/… or /real/…. The same pages, on that market's data.
        <Route element={<Shell />}>
          <Route index element={<Navigate to="/markets" replace />} />
          <Route path="markets" element={<Markets />} />
          <Route path="c/:ticker" element={<Security />} />
          <Route path="offerings" element={<Offerings />} />
          <Route path="offerings/:id" element={<OfferingDetail />} />
          <Route
            path="portfolio"
            element={
              <RequireUser what="your portfolio">
                <Portfolio />
              </RequireUser>
            }
          />
          <Route
            path="wallet"
            element={
              <RequireUser what="your wallet">
                <WalletPage />
              </RequireUser>
            }
          />
          <Route path="studio" element={<Studio />} />
          <Route path="ops" element={<Ops />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      ) : (
        // The first page: the pitch, the ways in and the waiting list.
        <Route element={<Shell />}>
          <Route index element={<Landing />} />
          {['markets', 'c/:ticker', 'offerings', 'offerings/:id', 'portfolio', 'wallet', 'studio', 'ops'].map((path) => (
            <Route key={path} path={path} element={<MovedToDemo />} />
          ))}
          <Route path="*" element={<NotFound />} />
        </Route>
      )}
    </Routes>
  )
}

export function App() {
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <SessionProvider>
          <ToastProvider>
            <BrowserRouter basename={BASENAME}>
              <LiveBridge />
              <NewWorldNotice />
              <Pages />
            </BrowserRouter>
          </ToastProvider>
        </SessionProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  )
}
