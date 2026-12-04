import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { StudioApplication } from '@shared/types'
import { api, newKey, type OrderDraft } from './api'
import { seedQuotes } from './live'
import { useSession } from './session'

/** Which cached queries each kind of server event makes stale. */
export const STALE = {
  market: ['market', 'security', 'fundamentals', 'candles', 'offerings', 'offering', 'portfolio', 'income', 'equity', 'studio', 'news'],
  offerings: ['offerings', 'offering'],
  day: ['market', 'security', 'candles', 'portfolio'],
  account: ['portfolio', 'orders', 'wallet', 'notifications', 'session', 'activity', 'security', 'offering', 'offerings', 'studio', 'equity', 'income'],
} as const

export function invalidate(qc: QueryClient, keys: readonly string[]): void {
  for (const key of keys) void qc.invalidateQueries({ queryKey: [key] })
}

/** Which markets the site runs. It does not change while the page is open. */
export const useSite = () => useQuery({ queryKey: ['site'], queryFn: api.site, staleTime: Infinity })

export function useMarket() {
  return useQuery({
    queryKey: ['market'],
    queryFn: async () => {
      const data = await api.market()
      seedQuotes(data.securities)
      return data
    },
    staleTime: 5_000,
    refetchInterval: 20_000,
  })
}

export function useSecurity(ticker: string) {
  return useQuery({
    queryKey: ['security', ticker],
    queryFn: async () => {
      const data = await api.security(ticker)
      seedQuotes([data])
      return data
    },
    staleTime: 5_000,
    refetchInterval: 30_000,
    retry: (count, err) => count < 2 && (err as { status?: number }).status !== 404 && (err as { status?: number }).status !== 409,
  })
}

export const useCandles = (ticker: string, range: string) =>
  useQuery({ queryKey: ['candles', ticker, range], queryFn: () => api.candles(ticker, range), staleTime: 6_000, placeholderData: (prev) => prev })

export const useFundamentals = (ticker: string) =>
  useQuery({ queryKey: ['fundamentals', ticker], queryFn: () => api.fundamentals(ticker), staleTime: 30_000, enabled: ticker.length > 0 })

export const useBook = (ticker: string) =>
  useQuery({ queryKey: ['book', ticker], queryFn: () => api.book(ticker), refetchInterval: 1500, staleTime: 500 })

export const useNews = (ticker?: string) =>
  useQuery({ queryKey: ['news', ticker ?? 'all'], queryFn: () => api.news(ticker), staleTime: 10_000 })

export const useOfferings = () =>
  useQuery({ queryKey: ['offerings'], queryFn: api.offerings, staleTime: 3_000, refetchInterval: 12_000 })

export const useOffering = (id: string) =>
  useQuery({
    queryKey: ['offering', id],
    queryFn: () => api.offering(id),
    staleTime: 2_000,
    refetchInterval: (q) => (q.state.data?.status === 'live' ? 4_000 : 20_000),
    retry: (count, err) => count < 2 && (err as { status?: number }).status !== 404,
  })

function useAuthed() {
  return useSession().user !== null
}

export const usePortfolio = () => {
  const enabled = useAuthed()
  return useQuery({ queryKey: ['portfolio'], queryFn: api.portfolio, enabled, staleTime: 2_000, refetchInterval: 30_000 })
}
export const useEquityHistory = (range: string) => {
  const enabled = useAuthed()
  return useQuery({ queryKey: ['equity', range], queryFn: () => api.equityHistory(range), enabled, staleTime: 6_000, placeholderData: (prev) => prev })
}
export const useIncome = () => {
  const enabled = useAuthed()
  return useQuery({ queryKey: ['income'], queryFn: api.income, enabled, staleTime: 10_000 })
}
export const useActivity = () => {
  const enabled = useAuthed()
  return useQuery({ queryKey: ['activity'], queryFn: api.activity, enabled, staleTime: 3_000 })
}
export const useOrders = (scope: 'open' | 'all') => {
  const enabled = useAuthed()
  return useQuery({ queryKey: ['orders', scope], queryFn: () => api.orders(scope), enabled, staleTime: 1_000 })
}
export const useWallet = () => {
  const enabled = useAuthed()
  return useQuery({ queryKey: ['wallet'], queryFn: api.wallet, enabled, staleTime: 2_000 })
}
export const useNotifications = (enabled: boolean) => {
  const authed = useAuthed()
  return useQuery({ queryKey: ['notifications'], queryFn: api.notifications, enabled: authed && enabled, staleTime: 2_000 })
}
export const useWatchlist = () => {
  const enabled = useAuthed()
  return useQuery({ queryKey: ['watchlist'], queryFn: api.watchlist, enabled, staleTime: 30_000 })
}
export const useStudio = () => {
  const enabled = useAuthed()
  return useQuery({ queryKey: ['studio'], queryFn: api.studio, enabled, staleTime: 3_000, refetchInterval: 10_000 })
}

export const useOps = (enabled: boolean) =>
  useQuery({ queryKey: ['ops'], queryFn: api.ops, enabled, refetchInterval: 3_000, staleTime: 1_000 })
export const useJournal = (enabled: boolean, kind?: string) =>
  useQuery({ queryKey: ['journal', kind ?? 'all'], queryFn: () => api.journal(kind), enabled, refetchInterval: 4_000 })
export const useAudit = (enabled: boolean) =>
  useQuery({ queryKey: ['audit'], queryFn: api.audit, enabled, refetchInterval: 8_000 })

// ------------------------------------------------------------ mutations ----

export function usePlaceOrder() {
  const qc = useQueryClient()
  return useMutation({
    // The key is made once per submit, so a retry of this mutation can never place a second order.
    mutationFn: ({ draft, key }: { draft: OrderDraft; key: string }) => api.placeOrder(draft, key),
    onSettled: (_d, _e, vars) => {
      invalidate(qc, STALE.account)
      void qc.invalidateQueries({ queryKey: ['book', vars.draft.ticker] })
    },
  })
}

export function useCancelOrder() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.cancelOrder(id),
    onSettled: () => {
      invalidate(qc, STALE.account)
      void qc.invalidateQueries({ queryKey: ['book'] })
    },
  })
}

export function useSubscribe(offeringId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ shares, key }: { shares: number; key: string }) => api.subscribe(offeringId, shares, key),
    onSuccess: (data) => qc.setQueryData(['offering', offeringId], data),
    onSettled: () => invalidate(qc, STALE.account),
  })
}

export function useDeposit() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (amountCents: number) => api.deposit(amountCents, newKey()),
    onSuccess: (data) => qc.setQueryData(['wallet'], data),
    onSettled: () => invalidate(qc, STALE.account),
  })
}

export function useToggleWatch(ticker: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (watch: boolean) => (watch ? api.watch(ticker) : api.unwatch(ticker)),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['watchlist'] })
      void qc.invalidateQueries({ queryKey: ['security', ticker] })
    },
  })
}

export function useApply() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (application: StudioApplication) => api.apply(application),
    onSettled: () => invalidate(qc, ['studio', 'offerings']),
  })
}
