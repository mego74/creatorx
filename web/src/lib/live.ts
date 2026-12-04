/**
 * The live market in the browser: one event stream, and small external stores
 * for prices, the tape, the market clock and the newswire. Components
 * subscribe to exactly the ticker they show, so a price print re-renders one
 * number, not the page.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { DAY_MS } from '@shared/time'
import type { ClockState, NewsItem, Side, StreamMessage } from '@shared/types'
import { API_BASE } from './venue'

export interface Quote {
  price: number
  /** Direction of the last change: 1 up, -1 down, 0 none. */
  dir: -1 | 0 | 1
  /** When it last changed (ms), for flash animations. */
  at: number
}

export interface TapePrint {
  id: number
  ticker: string
  price: number
  quantity: number
  side: Side
}

type Listener = () => void

const quotes = new Map<string, Quote>()
const quoteListeners = new Map<string, Set<Listener>>()
const channels = { tape: new Set<Listener>(), clock: new Set<Listener>(), news: new Set<Listener>(), status: new Set<Listener>() }

let tape: TapePrint[] = []
let tapeSeq = 0
let news: NewsItem[] = []
let clock: (ClockState & { receivedAt: number }) | null = null
let status: 'connecting' | 'live' | 'offline' = 'connecting'

const emit = (set: Set<Listener> | undefined) => set?.forEach((l) => l())

function setQuote(ticker: string, price: number, flash: boolean): void {
  const prev = quotes.get(ticker)
  if (prev && prev.price === price) return
  quotes.set(ticker, {
    price,
    dir: prev ? (price > prev.price ? 1 : -1) : 0,
    at: flash && prev ? Date.now() : 0,
  })
  emit(quoteListeners.get(ticker))
}

/** Prices from a normal fetch: authoritative, but not worth a flash. */
export function seedQuotes(list: { ticker: string; priceCents: number }[]): void {
  for (const s of list) setQuote(s.ticker, s.priceCents, false)
}

export function useQuote(ticker: string, fallback: number): Quote {
  const q = useSyncExternalStore(
    (cb) => {
      let set = quoteListeners.get(ticker)
      if (!set) quoteListeners.set(ticker, (set = new Set()))
      set.add(cb)
      return () => set.delete(cb)
    },
    () => quotes.get(ticker),
  )
  return q ?? { price: fallback, dir: 0, at: 0 }
}

/** Live value of a set of holdings: Σ shares × latest price. Re-renders only when the total changes. */
export function useLiveValue(holdings: { ticker: string; quantity: number; fallback: number }[]): number {
  const signature = holdings.map((h) => `${h.ticker}:${h.quantity}:${h.fallback}`).join('|')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stable = useMemo(() => holdings, [signature])
  return useSyncExternalStore(
    (cb) => {
      const undo = stable.map((h) => {
        let set = quoteListeners.get(h.ticker)
        if (!set) quoteListeners.set(h.ticker, (set = new Set()))
        set.add(cb)
        return () => set.delete(cb)
      })
      return () => undo.forEach((u) => u())
    },
    () => stable.reduce((a, h) => a + h.quantity * (quotes.get(h.ticker)?.price ?? h.fallback), 0),
  )
}

const channelHook =
  <T>(name: keyof typeof channels, read: () => T) =>
  (): T =>
    useSyncExternalStore((cb) => {
      channels[name].add(cb)
      return () => channels[name].delete(cb)
    }, read)

export const useTape = channelHook('tape', () => tape)
export const useLiveNews = channelHook('news', () => news)
export const useStreamStatus = channelHook('status', () => status)
export const useClock = channelHook('clock', () => clock)

export function setClock(state: ClockState): void {
  clock = { ...state, receivedAt: Date.now() }
  emit(channels.clock)
}

/** Market time right now, extrapolated from the last clock message. */
export function simNow(): Date {
  if (!clock) return new Date()
  const base = new Date(clock.simTime).getTime()
  if (clock.paused) return new Date(base)
  return new Date(base + (Date.now() - clock.receivedAt) * (DAY_MS / (clock.secondsPerDay * 1000)))
}

/** Re-renders on an interval so market dates and countdowns keep moving. */
export function useSimNow(everyMs = 1000): Date {
  const c = useClock()
  const [, tick] = useState(0)
  useEffect(() => {
    if (!c || c.paused) return
    const id = setInterval(() => tick((n) => n + 1), everyMs)
    return () => clearInterval(id)
  }, [c, everyMs])
  return simNow()
}

export interface StreamHandlers {
  onMarket: () => void
  onOfferings: (ids: string[]) => void
  onAccount: (notifications: { type: string; title: string; body: string }[]) => void
  onNews: (item: NewsItem) => void
  /** A new market day has started: yesterday's closes and today's candles have changed. */
  onDayRoll: () => void
  /** The stream came back after a drop: anything may have changed. */
  onReconnect: () => void
}

let source: EventSource | null = null
let handlers: StreamHandlers | null = null
let everOpened = false

function setStatus(next: typeof status): void {
  if (status === next) return
  status = next
  emit(channels.status)
}

function handle(msg: StreamMessage): void {
  switch (msg.type) {
    case 'hello':
    case 'clock': {
      const before = clock?.simTime.slice(0, 10)
      setClock(msg.clock)
      if (before && before !== msg.clock.simTime.slice(0, 10)) handlers?.onDayRoll()
      break
    }
    case 'tick': {
      for (const [ticker, price] of Object.entries(msg.prices)) setQuote(ticker, price, true)
      if (msg.trades.length > 0) {
        const fresh = msg.trades.map((t) => ({ id: ++tapeSeq, ticker: t.t, price: t.p, quantity: t.q, side: t.s }))
        tape = [...fresh.reverse(), ...tape].slice(0, 40)
        emit(channels.tape)
      }
      break
    }
    case 'news':
      news = [msg.item, ...news].slice(0, 40)
      emit(channels.news)
      handlers?.onNews(msg.item)
      break
    case 'market':
      handlers?.onMarket()
      break
    case 'offering':
      handlers?.onOfferings(msg.ids)
      break
    case 'account':
      handlers?.onAccount(msg.notifications)
      break
  }
}

function open(): void {
  source?.close()
  setStatus('connecting')
  const es = new EventSource(`${API_BASE}/stream`)
  source = es
  es.onopen = () => {
    setStatus('live')
    if (everOpened) handlers?.onReconnect()
    everOpened = true
  }
  es.onmessage = (e) => {
    try {
      handle(JSON.parse(e.data) as StreamMessage)
    } catch {
      /* a malformed frame is not worth breaking the stream for */
    }
  }
  // EventSource retries on its own; just reflect the state.
  es.onerror = () => setStatus(es.readyState === EventSource.CLOSED ? 'offline' : 'connecting')
}

/** How long a hidden tab keeps its stream before letting go. */
const HIDDEN_GRACE_MS = 60_000
let hiddenTimer: ReturnType<typeof setTimeout> | null = null

/**
 * A tab nobody is looking at should not hold the market open: the exchange
 * pauses its clock when no one is connected, so a forgotten background tab
 * drops its stream after a minute and picks it up again when it is shown.
 */
function onVisibility(): void {
  if (!handlers) return
  if (document.hidden) {
    hiddenTimer ??= setTimeout(() => {
      hiddenTimer = null
      source?.close()
      source = null
      setStatus('offline')
    }, HIDDEN_GRACE_MS)
    return
  }
  if (hiddenTimer) clearTimeout(hiddenTimer)
  hiddenTimer = null
  if (!source) open()
}

export function connectStream(h: StreamHandlers): () => void {
  handlers = h
  open()
  document.addEventListener('visibilitychange', onVisibility)
  return () => {
    document.removeEventListener('visibilitychange', onVisibility)
    if (hiddenTimer) clearTimeout(hiddenTimer)
    hiddenTimer = null
    source?.close()
    source = null
    handlers = null
  }
}

/** Re-open the stream so the server sees the new session (after sign-in or sign-out). */
export function reconnectStream(): void {
  if (handlers) {
    everOpened = false
    open()
  }
}
