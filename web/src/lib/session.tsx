import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Me, SessionInfo } from '@shared/types'
import { api } from './api'
import { reconnectStream, setClock } from './live'

interface SessionValue {
  session: SessionInfo
  user: Me | null
  signInOpen: boolean
  signInReason: string | null
  /** Open the sign-in sheet, optionally saying why it appeared. */
  openSignIn: (reason?: string) => void
  closeSignIn: () => void
  guest: () => Promise<void>
  demo: (persona: 'investor' | 'ops') => Promise<void>
  register: (input: { email: string; password: string; displayName: string }) => Promise<void>
  login: (input: { email: string; password: string }) => Promise<void>
  logout: () => Promise<void>
}

/** Set just before a reload caused by the demo starting over, so the next page can say so. */
export const NEW_WORLD_FLAG = 'cx-new-world'

const Ctx = createContext<SessionValue | null>(null)

export function useSession(): SessionValue {
  const v = useContext(Ctx)
  if (!v) throw new Error('useSession outside SessionProvider')
  return v
}

function Splash({ waiting }: { waiting: boolean }) {
  return (
    <div className="grid min-h-dvh place-items-center px-6">
      <div className="max-w-sm text-center">
        <div className="display text-5xl">
          Creator<span className="italic text-accent">X</span>
        </div>
        <div className="double-rule mx-auto mt-5 w-24" />
        <p className="serif mt-5 text-lg text-ink-2 italic">
          {waiting ? 'Setting the type for today’s edition…' : 'Opening the market…'}
        </p>
        {waiting && (
          <p className="kicker mt-4 leading-relaxed">
            Waiting for the exchange to start. On a first run it builds two years of market history, which takes a few
            seconds.
          </p>
        )}
      </div>
    </div>
  )
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient()
  const q = useQuery({
    queryKey: ['session'],
    queryFn: api.session,
    retry: true,
    retryDelay: 1500,
    staleTime: 30_000,
  })
  const [sheet, setSheet] = useState<{ open: boolean; reason: string | null }>({ open: false, reason: null })

  // The demo market is rebuilt from time to time. When that happens under an open page, everything
  // the page knows (the account, the prices, the holdings) belongs to a market that no longer exists.
  const world = useRef<string | null>(null)
  useEffect(() => {
    if (!q.data) return
    if (world.current && world.current !== q.data.world) {
      try {
        sessionStorage.setItem(NEW_WORLD_FLAG, '1')
      } catch {
        /* private mode: the page still reloads, just without the note */
      }
      window.location.reload()
      return
    }
    world.current = q.data.world
    setClock(q.data.clock)
  }, [q.data])

  const refresh = useCallback(async () => {
    // A different person is now signed in: nothing cached about "me" is true any more.
    qc.removeQueries({ predicate: (query) => !['session', 'market', 'site'].includes(String(query.queryKey[0])) })
    await qc.invalidateQueries()
    reconnectStream()
  }, [qc])

  const value = useMemo<SessionValue | null>(() => {
    if (!q.data) return null
    const done = async () => {
      await refresh()
      setSheet({ open: false, reason: null })
    }
    return {
      session: q.data,
      user: q.data.user,
      signInOpen: sheet.open,
      signInReason: sheet.reason,
      openSignIn: (reason) => setSheet({ open: true, reason: reason ?? null }),
      closeSignIn: () => setSheet({ open: false, reason: null }),
      guest: async () => {
        await api.guest()
        await done()
      },
      demo: async (persona) => {
        await api.demo(persona)
        await done()
      },
      register: async (input) => {
        await api.register(input)
        await done()
      },
      login: async (input) => {
        await api.login(input)
        await done()
      },
      logout: async () => {
        await api.logout()
        await refresh()
      },
    }
  }, [q.data, sheet, refresh])

  if (!value) return <Splash waiting={q.failureCount > 0} />
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
