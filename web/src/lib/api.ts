import type {
  ActivityItem,
  AgreementView,
  AuditEntry,
  BookView,
  Candle,
  ClockState,
  EquityPoint,
  Fundamentals,
  IncomePoint,
  JournalEntryView,
  MarketOverview,
  Me,
  NewsItem,
  NotificationView,
  OfferingView,
  OpsOverview,
  OrderPreview,
  OrderResult,
  OrderType,
  OrderView,
  Portfolio,
  ReconcileCheck,
  SecurityDetail,
  SessionInfo,
  RevenueMethod,
  Side,
  SiteInfo,
  StatementDue,
  StatementFigures,
  StudioApplication,
  StudioView,
  VerificationView,
  WaitlistRole,
  WalletView,
} from '@shared/types'
import { API_BASE } from './venue'

export class ApiFailure extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message)
    this.name = 'ApiFailure'
  }
}

/**
 * `path` is written as `/api/…` and sent to this page's market (`/api/demo/…` or `/api/real/…`).
 * `site: true` sends it as written: the few endpoints that belong to the site as a whole.
 */
async function request<T>(method: string, path: string, body?: unknown, site = false): Promise<T> {
  let res: Response
  try {
    res = await fetch(site ? path : API_BASE + path.slice('/api'.length), {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new ApiFailure('NETWORK', 'Cannot reach the exchange. Check your connection and try again.', 0)
  }
  const text = await res.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null // a proxy error page, not our API
  }
  if (!res.ok) {
    const err = (data as { error?: { code?: string; message?: string } } | null)?.error
    throw new ApiFailure(
      err?.code ?? (res.status >= 500 ? 'UNAVAILABLE' : 'ERROR'),
      err?.message ?? 'The exchange is not responding. Nothing was changed.',
      res.status,
    )
  }
  return data as T
}

const get = <T>(path: string) => request<T>('GET', path)
const post = <T>(path: string, body: unknown = {}) => request<T>('POST', path, body)

/** A fresh key per user intent, so a retry or double-click can never act twice. */
export const newKey = (): string =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`

export interface OrderDraft {
  ticker: string
  side: Side
  type: OrderType
  quantity: number
  limitPriceCents?: number
}

export const api = {
  // The site as a whole: which markets are open, and the first page's waiting list.
  site: () => request<SiteInfo>('GET', '/api/site', undefined, true),
  joinWaitlist: (input: { role: WaitlistRole; email: string; name?: string; channel?: string }) =>
    request<{ ok: true }>('POST', '/api/waitlist', input, true),
  /** How many creators the real market lists, for the first page's door. */
  realMarket: () => request<MarketOverview>('GET', '/api/real/market', undefined, true),
  /** Staff: the whole waiting list as a file. */
  waitlistCsvHref: `${API_BASE}/ops/waitlist.csv`,

  session: () => get<SessionInfo>('/api/session'),
  guest: () => post<{ user: Me }>('/api/auth/guest'),
  demo: (persona: 'investor' | 'ops') => post<{ user: Me }>('/api/auth/demo', { persona }),
  register: (input: { email: string; password: string; displayName: string }) =>
    post<{ user: Me }>('/api/auth/register', input),
  login: (input: { email: string; password: string }) => post<{ user: Me }>('/api/auth/login', input),
  logout: () => post<{ ok: true }>('/api/auth/logout'),

  market: () => get<MarketOverview>('/api/market'),
  security: (ticker: string) => get<SecurityDetail>(`/api/securities/${ticker}`),
  candles: (ticker: string, range: string) => get<Candle[]>(`/api/securities/${ticker}/candles?range=${range}`),
  fundamentals: (ticker: string) => get<Fundamentals>(`/api/securities/${ticker}/fundamentals`),
  book: (ticker: string) => get<BookView>(`/api/securities/${ticker}/book`),
  news: (ticker?: string) => get<NewsItem[]>(`/api/news?limit=40${ticker ? `&ticker=${ticker}` : ''}`),

  previewOrder: (draft: OrderDraft) => post<OrderPreview>('/api/orders/preview', draft),
  placeOrder: (draft: OrderDraft, idempotencyKey: string) => post<OrderResult>('/api/orders', { ...draft, idempotencyKey }),
  cancelOrder: (id: string) => request<OrderView>('DELETE', `/api/orders/${id}`),
  orders: (scope: 'open' | 'all') => get<OrderView[]>(`/api/orders?scope=${scope}`),

  offerings: () => get<OfferingView[]>('/api/offerings'),
  offering: (id: string) => get<OfferingView>(`/api/offerings/${id}`),
  subscribe: (id: string, shares: number, idempotencyKey: string) =>
    post<OfferingView>(`/api/offerings/${id}/subscribe`, { shares, idempotencyKey }),

  portfolio: () => get<Portfolio>('/api/portfolio'),
  equityHistory: (range: string) => get<EquityPoint[]>(`/api/portfolio/history?range=${range}`),
  income: () => get<IncomePoint[]>('/api/portfolio/income'),
  activity: () => get<ActivityItem[]>('/api/portfolio/activity'),
  wallet: () => get<WalletView>('/api/wallet'),
  deposit: (amountCents: number, idempotencyKey: string) =>
    post<WalletView>('/api/wallet/deposit', { amountCents, idempotencyKey }),
  notifications: () => get<NotificationView[]>('/api/notifications'),
  markRead: () => post<{ ok: true }>('/api/notifications/read'),
  watchlist: () => get<string[]>('/api/watchlist'),
  watch: (ticker: string) => request<{ ok: true }>('PUT', `/api/watchlist/${ticker}`, {}),
  unwatch: (ticker: string) => request<{ ok: true }>('DELETE', `/api/watchlist/${ticker}`),

  studio: () => get<StudioView>('/api/studio'),
  apply: (application: StudioApplication) => post<{ offeringId: string; ticker: string }>('/api/studio/apply', application),
  agreement: (offeringId: string) => get<AgreementView>(`/api/offerings/${offeringId}/agreement`),
  claimChannel: (offeringId: string) => post<VerificationView>(`/api/studio/listings/${offeringId}/channel`),
  submitRevenue: (
    offeringId: string,
    input: { evidence: string; statements?: StatementFigures[]; monthlyViews?: number; uploadsPerMonth?: number },
  ) => post<VerificationView>(`/api/studio/listings/${offeringId}/revenue`, input),
  signAgreement: (offeringId: string, name: string) =>
    post<VerificationView>(`/api/studio/listings/${offeringId}/agreement`, { name, accept: true }),
  authorizeCollection: (offeringId: string, method: 'payout_routing' | 'direct_debit') =>
    post<VerificationView>(`/api/studio/listings/${offeringId}/collection`, { method }),
  submitStatement: (offeringId: string, input: StatementFigures & { evidence: string }) =>
    post<StatementDue | null>(`/api/studio/listings/${offeringId}/statement`, input),

  ops: () => get<OpsOverview>('/api/ops/overview'),
  journal: (kind?: string) => get<JournalEntryView[]>(`/api/ops/journal${kind ? `?kind=${kind}` : ''}`),
  audit: () => get<AuditEntry[]>('/api/ops/audit'),
  reconcile: () => post<{ ok: boolean; ranAt: string; checks: ReconcileCheck[] }>('/api/ops/reconcile'),
  setClock: (input: { paused?: boolean; secondsPerDay?: number }) => post<ClockState>('/api/ops/clock', input),
  review: (id: string, decision: 'approve' | 'reject', note?: string) =>
    post<OpsOverview>(`/api/ops/offerings/${id}/review`, { decision, note }),
  createInvite: (note: string) => post<OpsOverview>('/api/ops/invites', { note }),
  revokeInvite: (code: string) => request<OpsOverview>('DELETE', `/api/ops/invites/${encodeURIComponent(code)}`),
  confirmStatement: (input: { creatorId: string; period: string; verified: boolean; method?: Exclude<RevenueMethod, 'demo'>; note?: string }) =>
    post<OpsOverview>('/api/ops/statements', input),
  verifyGate: (
    id: string,
    input: { gate: 'channel' | 'revenue'; verified: boolean; method?: Exclude<RevenueMethod, 'demo'>; note?: string },
  ) => post<OpsOverview>(`/api/ops/offerings/${id}/verify`, input),
}
