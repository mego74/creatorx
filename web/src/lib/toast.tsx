import { Check, CircleAlert, Coins, X } from 'lucide-react'
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react'
import { cn } from './util'

export interface Toast {
  id: number
  title: string
  body?: string
  tone?: 'ok' | 'error' | 'money' | 'plain'
}

const Ctx = createContext<{ push: (t: Omit<Toast, 'id'>) => void } | null>(null)

export function useToast() {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('useToast outside ToastProvider')
  return ctx.push
}

const ICON = { ok: Check, error: CircleAlert, money: Coins, plain: Check }

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])
  const seq = useRef(0)

  const dismiss = useCallback((id: number) => setToasts((ts) => ts.filter((t) => t.id !== id)), [])
  const push = useCallback(
    (t: Omit<Toast, 'id'>) => {
      const id = ++seq.current
      setToasts((ts) => [...ts.slice(-3), { ...t, id }])
      setTimeout(() => dismiss(id), t.tone === 'error' ? 7000 : 5000)
    },
    [dismiss],
  )
  const value = useMemo(() => ({ push }), [push])

  return (
    <Ctx.Provider value={value}>
      {children}
      <div
        className="pointer-events-none fixed inset-x-3 bottom-20 z-[90] flex flex-col items-end gap-2 md:inset-x-auto md:right-5 md:bottom-5"
        role="status"
        aria-live="polite"
      >
        {toasts.map((t) => {
          const Icon = ICON[t.tone ?? 'plain']
          return (
            <div
              key={t.id}
              className="pop card-ink pointer-events-auto flex w-full max-w-sm items-start gap-3 px-3.5 py-3"
            >
              <span
                className={cn(
                  'mt-0.5 grid size-6 shrink-0 place-items-center rounded-full',
                  t.tone === 'error' ? 'bg-down-soft text-down' : t.tone === 'money' ? 'bg-mark text-[#17140f]' : 'bg-up-soft text-up',
                )}
              >
                <Icon size={14} strokeWidth={2.5} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[13.5px] leading-snug font-semibold">{t.title}</div>
                {t.body && <div className="mt-0.5 text-[12.5px] leading-snug text-ink-2">{t.body}</div>}
              </div>
              <button className="text-ink-3 hover:text-ink" onClick={() => dismiss(t.id)} aria-label="Dismiss">
                <X size={15} />
              </button>
            </div>
          )
        })}
      </div>
    </Ctx.Provider>
  )
}
