import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query'
import { Component, useEffect, type ReactNode } from 'react'
import { BrowserRouter, Link, Route, Routes } from 'react-router'
import { Shell } from './components/Shell'
import { Empty } from './components/ui'
import { connectStream } from './lib/live'
import { invalidate, STALE } from './lib/queries'
import { SessionProvider, useSession } from './lib/session'
import { ToastProvider, useToast } from './lib/toast'
import { Landing } from './pages/Landing'
import { Markets } from './pages/Markets'
import { OfferingDetail } from './pages/OfferingDetail'
import { Offerings } from './pages/Offerings'
import { Ops } from './pages/Ops'
import { Portfolio } from './pages/Portfolio'
import { Security } from './pages/Security'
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
  const { user, openSignIn } = useSession()
  if (user) return <>{children}</>
  return (
    <div className="py-16">
      <Empty
        title={`Sign in to see ${what}.`}
        action={
          <button className="btn btn-ink" onClick={() => openSignIn()}>
            Get paper money
          </button>
        }
      >
        It takes one click and no sign-up: a paper-money account you can trade and collect payouts with.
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
          <Link className="btn btn-ink" to="/markets">
            Go to the market
          </Link>
        }
      />
    </div>
  )
}

export function App() {
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <SessionProvider>
          <ToastProvider>
            <BrowserRouter>
              <LiveBridge />
              <Routes>
                <Route element={<Shell />}>
                  <Route index element={<Landing />} />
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
              </Routes>
            </BrowserRouter>
          </ToastProvider>
        </SessionProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  )
}
