import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type {
  BookView,
  MarketOverview,
  OfferingView,
  OpsOverview,
  OrderResult,
  Portfolio,
  SecurityDetail,
  SessionInfo,
  StudioView,
  WalletView,
} from '../shared/types'
import { testConfig } from '../server/config'
import { settleOffering, subscribe } from '../server/domain/offerings'
import { Effects } from '../server/domain/context'
import { createApp } from '../server/http/app'
import { startPlatform, type Platform } from '../server/platform'

/**
 * End to end through the HTTP layer against a freshly seeded market: the
 * journeys an investor, a creator and an operator actually take.
 */

let p: Platform
let app: ReturnType<typeof createApp>['app']
let close: () => void

beforeAll(async () => {
  p = await startPlatform(testConfig({ sim: { enabled: true, secondsPerDay: 8, autoPause: false, seed: 11 } }), {
    now: new Date('2026-11-30T15:00:00Z'),
    start: false,
  })
  ;({ app, close } = createApp(p))
})
afterAll(async () => {
  const books = await p.scheduler.reconcileNow()
  expect(books.checks.filter((c) => !c.ok)).toEqual([])
  close()
  await p.stop()
})

/** A tiny browser: keeps the session cookie and speaks JSON. */
function client() {
  let cookie = ''
  const call = async <T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(path, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    })
    const set = res.headers.get('set-cookie')
    if (set) cookie = set.split(';')[0]
    const text = await res.text()
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T }
  }
  return {
    get: <T>(path: string) => call<T>('GET', path),
    post: <T>(path: string, body: unknown = {}, headers?: Record<string, string>) => call<T>('POST', path, body, headers),
    del: <T>(path: string) => call<T>('DELETE', path),
    put: <T>(path: string) => call<T>('PUT', path, {}),
  }
}
let n = 0
const idem = () => `test-key-${++n}-${Date.now()}`

describe('public market', () => {
  it('serves the market without an account', async () => {
    const c = client()
    const session = await c.get<SessionInfo>('/api/session')
    expect(session.body.user).toBeNull()
    expect(session.body.demoMode).toBe(true)

    const market = await c.get<MarketOverview>('/api/market')
    expect(market.status).toBe(200)
    expect(market.body.securities.length).toBe(12)
    expect(market.body.index.length).toBeGreaterThan(300)
    for (const s of market.body.securities) {
      expect(s.priceCents).toBeGreaterThan(0)
      expect(s.marketCapCents).toBe(s.priceCents * s.issuedShares)
      expect(s.spark.length).toBeGreaterThan(5)
      expect(s.remainingMonths).toBeGreaterThan(0)
      expect(s.grade).not.toBe('—')
    }

    const detail = await c.get<SecurityDetail>('/api/securities/crct')
    expect(detail.body.ticker).toBe('CRCT')
    // The demo's invented creators carry their checks like anyone else, marked as simulated.
    expect(detail.body.verification).toMatchObject({
      verified: true,
      simulated: true,
      gates: { channel: 'verified', revenue: 'verified', agreement: 'signed', collection: 'authorized' },
      channelMethod: 'demo',
      revenueMethod: 'demo',
    })
    expect(detail.body.verification.revenueMonths).toBeGreaterThanOrEqual(12)
    for (const o of (await c.get<OfferingView[]>('/api/offerings')).body) expect([o.ticker, o.verification.verified, o.verification.simulated]).toEqual([o.ticker, true, true])
    expect(detail.body.valuation?.projectedPerShare.length).toBe(detail.body.remainingMonths)
    expect(detail.body.nextPayout?.period).toBe('2026-11')
    expect(detail.body.position).toBeNull()

    const book = await c.get<BookView>('/api/securities/CRCT/book')
    expect(book.body.bids.length).toBeGreaterThan(0)
    expect(book.body.asks.length).toBeGreaterThan(0)
    expect(book.body.bids[0].priceCents).toBeLessThan(book.body.asks[0].priceCents)

    expect((await c.get<unknown[]>('/api/securities/CRCT/candles?range=1Y')).body.length).toBeGreaterThan(300)
    expect((await c.get('/api/securities/NOPE')).status).toBe(404)
    expect((await c.get('/api/portfolio')).status).toBe(401)
    expect((await c.post('/api/orders', {})).status).toBe(401)
    expect((await c.get('/api/ops/overview')).status).toBe(401)
  })
})

describe('an investor', () => {
  it('opens a guest account, trades, cancels, and sees it all in the portfolio', async () => {
    const c = client()
    const guest = await c.post<{ user: { id: string; isGuest: boolean } }>('/api/auth/guest')
    expect(guest.body.user.isGuest).toBe(true)

    let pf = (await c.get<Portfolio>('/api/portfolio')).body
    expect(pf).toMatchObject({ cashCents: 1_000_000, equityCents: 1_000_000, depositsCents: 1_000_000, positions: [] })

    const book = (await c.get<BookView>('/api/securities/CRCT/book')).body
    const ask = book.asks[0]

    // Market buy: fills against the best offers, charged the 0.5% taker fee.
    const key = idem()
    const order = { ticker: 'CRCT', side: 'buy', type: 'market', quantity: 10, idempotencyKey: key }
    const buy = await c.post<OrderResult>('/api/orders', order)
    expect(buy.status).toBe(200)
    expect(buy.body.order).toMatchObject({ status: 'filled', filledQuantity: 10, ticker: 'CRCT' })
    expect(buy.body.fills[0].priceCents).toBe(ask.priceCents)
    // A double-click or a network retry does not buy twice.
    const retry = await c.post<OrderResult>('/api/orders', order)
    expect(retry.body.replayed).toBe(true)
    expect(retry.body.order.id).toBe(buy.body.order.id)

    pf = (await c.get<Portfolio>('/api/portfolio')).body
    expect(pf.positions).toHaveLength(1)
    expect(pf.positions[0]).toMatchObject({ ticker: 'CRCT', quantity: 10 })
    const spent = buy.body.fills.reduce((a, f) => a + f.priceCents * f.quantity + f.feeCents, 0)
    expect(pf.cashCents).toBe(1_000_000 - spent)
    expect(pf.positions[0].estNextPayoutCents).toBeGreaterThan(0)

    // A resting limit order reserves cash until it is cancelled.
    const bid = await c.post<OrderResult>('/api/orders', {
      ticker: 'CRCT',
      side: 'buy',
      type: 'limit',
      quantity: 20,
      limitPriceCents: 500,
      idempotencyKey: idem(),
    })
    expect(bid.body.order.status).toBe('open')
    expect((await c.get<Portfolio>('/api/portfolio')).body.heldCents).toBe(20 * 500 + 50)
    expect((await c.get<unknown[]>('/api/orders')).body).toHaveLength(1)
    expect((await c.del<{ status: string }>(`/api/orders/${bid.body.order.id}`)).body.status).toBe('cancelled')
    expect((await c.get<Portfolio>('/api/portfolio')).body.heldCents).toBe(0)

    // Refusals come back as clear, typed errors.
    const tooBig = await c.post<{ error: { code: string } }>('/api/orders', {
      ticker: 'CRCT',
      side: 'buy',
      type: 'limit',
      quantity: 100_000,
      limitPriceCents: 5000,
      idempotencyKey: idem(),
    })
    expect(tooBig.status).toBe(422)
    expect(tooBig.body.error.code).toBe('INSUFFICIENT_FUNDS')
    const bad = await c.post<{ error: { code: string } }>('/api/orders', { ticker: 'CRCT', side: 'hold', quantity: -1 })
    expect(bad.status).toBe(400)

    const detail = (await c.get<SecurityDetail>('/api/securities/CRCT')).body
    expect(detail.position?.quantity).toBe(10)
    await c.put('/api/watchlist/THYM')
    expect((await c.get<string[]>('/api/watchlist')).body).toEqual(['THYM'])

    const wallet = (await c.get<WalletView>('/api/wallet')).body
    expect(wallet.statement[0].kind).toBe('trade')
    const dep = { amountCents: 500_000, idempotencyKey: idem() }
    await c.post('/api/wallet/deposit', dep)
    const after = (await c.post<WalletView>('/api/wallet/deposit', dep)).body
    expect(after.cashCents).toBe(wallet.cashCents + 500_000)
    expect((await c.post('/api/wallet/deposit', { amountCents: 99_999_999, idempotencyKey: idem() })).status).toBe(400)
  })

  it('subscribes to a live offering, within the per-investor cap', async () => {
    const c = client()
    await c.post('/api/auth/guest')
    const offerings = (await c.get<OfferingView[]>('/api/offerings')).body
    const live = offerings.filter((o) => o.status === 'live')
    expect(live.length).toBe(3)
    expect(offerings.some((o) => o.status === 'upcoming')).toBe(true)
    const o = live.find((x) => x.ticker === 'BYTE')!
    expect(o.irrBps).not.toBeNull()

    const sub = await c.post<OfferingView>(`/api/offerings/${o.id}/subscribe`, { shares: 50, idempotencyKey: idem() })
    expect(sub.status).toBe(200)
    expect(sub.body.mySubscribedShares).toBe(50)
    expect(sub.body.sharesSubscribed).toBe(o.sharesSubscribed + 50)

    const pf = (await c.get<Portfolio>('/api/portfolio')).body
    expect(pf.escrowCents).toBe(50 * o.priceCents)
    expect(pf.equityCents).toBe(1_000_000) // money in escrow is still theirs
    expect(pf.pending[0]).toMatchObject({ ticker: 'BYTE', shares: 50 })

    const over = await c.post<{ error: { code: string } }>(`/api/offerings/${o.id}/subscribe`, {
      shares: o.maxSharesPerInvestor,
      idempotencyKey: idem(),
    })
    expect(over.body.error.code).toMatch(/INVESTOR_CAP|INSUFFICIENT_FUNDS/)
  })

  it('registers with a password and signs back in', async () => {
    const c = client()
    const email = `ada${Date.now()}@example.test`
    const reg = await c.post<{ user: { email: string } }>('/api/auth/register', {
      email,
      password: 'correct horse battery',
      displayName: 'Ada',
    })
    expect(reg.status).toBe(200)
    expect((await c.get<Portfolio>('/api/portfolio')).body.cashCents).toBe(1_000_000)
    await c.post('/api/auth/logout')
    expect((await c.get('/api/portfolio')).status).toBe(401)

    const other = client()
    expect((await other.post('/api/auth/login', { email, password: 'wrong password' })).status).toBe(401)
    expect((await other.post('/api/auth/login', { email, password: 'correct horse battery' })).status).toBe(200)
    expect((await other.get<SessionInfo>('/api/session')).body.user?.email).toBe(email)
    expect((await client().post('/api/auth/register', { email, password: 'another password', displayName: 'Eve' })).status).toBe(409)
    expect((await client().post('/api/auth/register', { email: 'x@example.test', password: 'short', displayName: 'Eve' })).status).toBe(400)
  })

  it('shows the seeded demo portfolio with a year of history', async () => {
    const c = client()
    await c.post('/api/auth/demo', { persona: 'investor' })
    const pf = (await c.get<Portfolio>('/api/portfolio')).body
    expect(pf.positions.length).toBeGreaterThanOrEqual(8)
    expect(pf.incomeCents).toBeGreaterThan(100_000)
    expect(pf.equityCents).toBe(pf.cashCents + pf.investedCents + pf.escrowCents)
    expect(pf.totalReturnCents).toBe(pf.equityCents - 2_500_000)
    expect((await c.get<unknown[]>('/api/portfolio/history?range=ALL')).body.length).toBeGreaterThan(400)
    expect((await c.get<unknown[]>('/api/portfolio/income')).body.length).toBeGreaterThan(10)
    expect((await c.get<unknown[]>('/api/portfolio/activity')).body.length).toBeGreaterThan(20)
    expect((await c.get<unknown[]>('/api/notifications')).body.length).toBeGreaterThan(5)
    expect((await c.get('/api/ops/overview')).status).toBe(403)
  })
})

describe('a creator', () => {
  it('applies to list, is reviewed, and the offering opens', async () => {
    const c = client()
    await c.post('/api/auth/guest')
    const application = {
      name: 'Glass Lantern',
      handle: 'glasslantern',
      category: 'Art & Design',
      tagline: 'Stained glass, start to finish.',
      bio: 'A glass artist documenting large commissions from sketch to installation.',
      subscribers: 180_000,
      monthlyRevenueCents: 2_400_000,
      growthAnnualBps: 3000,
      mix: { ads: 40, sponsors: 30, merch: 20, memberships: 10 },
      eligibleSources: ['ads', 'sponsors', 'merch', 'memberships'],
      ticker: 'glas',
      revenueShareBps: 1000,
      termMonths: 48,
      raiseCents: 8_000_000,
      useOfFunds: 'A larger kiln and a studio assistant for two years.',
    }
    const applied = await c.post<{ offeringId: string; ticker: string }>('/api/studio/apply', application)
    expect(applied.status).toBe(200)
    expect(applied.body.ticker).toBe('GLAS')
    expect((await c.post<{ error: { code: string } }>('/api/studio/apply', { ...application, ticker: 'CRCT' })).body.error.code).toBe(
      'TICKER_TAKEN',
    )
    expect((await c.post('/api/studio/apply', { ...application, ticker: 'GLSX', revenueShareBps: 9000 })).status).toBe(400)

    const studio = (await c.get<StudioView>('/api/studio')).body
    expect(studio.listings).toHaveLength(1)
    const listing = studio.listings[0].offering
    expect(listing).toMatchObject({ status: 'in_review', ticker: 'GLAS', mine: true, targetCents: 8_000_000 })
    // The model has valued it from the track record, so the creator can see how the price compares.
    expect(listing.fairValueCents).toBeGreaterThan(0)
    expect(Math.abs(listing.monthlyRevenueCents - 2_400_000)).toBeLessThan(700_000)

    // Not public until reviewed: to anyone but the applicant and staff, the ticker does not exist.
    const stranger = client()
    await stranger.post('/api/auth/guest')
    const doors = [
      `/api/offerings/${applied.body.offeringId}`,
      '/api/offerings/GLAS',
      '/api/securities/GLAS',
      '/api/securities/GLAS/fundamentals',
      '/api/securities/GLAS/candles',
      '/api/securities/GLAS/book',
    ]
    for (const path of doors) {
      expect([path, (await client().get(path)).status]).toEqual([path, 404])
      expect([path, (await stranger.get(path)).status]).toEqual([path, 404])
    }
    expect((await stranger.put('/api/watchlist/GLAS')).status).toBe(404)
    expect((await stranger.post('/api/orders/preview', { ticker: 'GLAS', side: 'buy', type: 'market', quantity: 1 })).status).toBe(404)
    expect((await client().get<unknown[]>('/api/news?ticker=GLAS')).body).toEqual([])
    expect((await client().get<OfferingView[]>('/api/offerings')).body.map((o) => o.ticker)).not.toContain('GLAS')
    // The applicant sees their own track record.
    const own = await c.get<{ revenue: unknown[] }>('/api/securities/GLAS/fundamentals')
    expect(own.status).toBe(200)
    expect(own.body.revenue).toHaveLength(12)

    // ------------------------------------------------ the four checks, creator's side
    const id = applied.body.offeringId
    const mine = async () => (await c.get<StudioView>('/api/studio')).body.listings.find((l) => l.offering.id === id)!.verification
    const start = await mine()
    expect(start.gates).toEqual({ channel: 'pending', revenue: 'pending', agreement: 'pending', collection: 'pending' })
    expect(start.channel).toMatchObject({ handle: '@glasslantern', url: 'https://www.youtube.com/@glasslantern' })
    expect(start.channel.code).toMatch(/^creatorx-/)
    // Nobody else can act on, or read, the application's checks.
    for (const step of ['channel', 'revenue', 'agreement', 'collection']) {
      expect([step, (await stranger.post(`/api/studio/listings/${id}/${step}`, { evidence: '', name: 'Eve Example', accept: true, method: 'direct_debit' })).status]).toEqual([step, 404])
    }
    expect((await stranger.get(`/api/offerings/${id}/agreement`)).status).toBe(404)
    expect((await client().get(`/api/offerings/${id}/agreement`)).status).toBe(404)

    expect((await c.post(`/api/studio/listings/${id}/channel`)).status).toBe(200)
    expect((await c.post(`/api/studio/listings/${id}/revenue`, { evidence: '' })).status).toBe(200)
    const draft = await c.get<{ text: string; signedAt: string | null }>(`/api/offerings/${id}/agreement`)
    expect(draft.body.text).toContain('Glass Lantern (@glasslantern)')
    expect(draft.body.signedAt).toBeNull()
    expect((await c.post(`/api/studio/listings/${id}/agreement`, { name: 'Dana Whitfield', accept: false })).status).toBe(400)
    expect((await c.post(`/api/studio/listings/${id}/agreement`, { name: 'Dana Whitfield', accept: true })).status).toBe(200)
    expect((await c.post(`/api/studio/listings/${id}/collection`, { method: 'wishful_thinking' })).status).toBe(400)
    expect((await c.post(`/api/studio/listings/${id}/collection`, { method: 'payout_routing' })).status).toBe(200)
    const waiting = await mine()
    expect(waiting.gates).toEqual({ channel: 'claimed', revenue: 'submitted', agreement: 'signed', collection: 'authorized' })
    expect(waiting).toMatchObject({ awaitingReview: true, ready: false })
    expect(waiting.revenue.statements).toHaveLength(12)

    // ------------------------------------------------------------ staff's side
    const ops = client()
    await ops.post('/api/auth/demo', { persona: 'ops' })
    const overview = (await ops.get<OpsOverview>('/api/ops/overview')).body
    const item = overview.reviewQueue.find((r) => r.offering.ticker === 'GLAS')!
    expect(item.verification.channel.code).toBe(start.channel.code)
    expect(item.pitch).toMatchObject({ monthlyRevenueCents: 2_400_000, subscribers: 180_000 })
    expect((await ops.get(`/api/offerings/${id}`)).status).toBe(200)
    expect((await ops.get('/api/securities/GLAS/fundamentals')).status).toBe(200)

    // Staff cannot wave an application through: the two things only they can vouch for come first.
    const early = await ops.post<{ error: { code: string; message: string } }>(`/api/ops/offerings/${id}/review`, { decision: 'approve' })
    expect(early.status).toBe(409)
    expect(early.body.error.code).toBe('NOT_VERIFIED')
    expect(early.body.error.message).toMatch(/channel ownership, confirmed revenue\.$/)
    // And the applicant cannot confirm their own checks.
    expect((await c.post(`/api/ops/offerings/${id}/verify`, { gate: 'channel', verified: true })).status).toBe(403)

    expect((await ops.post(`/api/ops/offerings/${id}/verify`, { gate: 'channel', verified: true, note: 'Code seen in the channel description.' })).status).toBe(200)
    expect((await ops.post(`/api/ops/offerings/${id}/verify`, { gate: 'revenue', verified: true })).status).toBe(400) // how was it checked?
    expect((await ops.post(`/api/ops/offerings/${id}/verify`, { gate: 'revenue', verified: true, method: 'documents', note: 'Matches the bank statements.' })).status).toBe(200)
    expect((await mine()).ready).toBe(true)
    expect((await ops.post(`/api/ops/offerings/${id}/review`, { decision: 'approve', note: 'Looks right.' })).status).toBe(200)

    const open = (await client().get<OfferingView>(`/api/offerings/${applied.body.offeringId}`)).body
    expect(open.status).toBe('live')
    expect(open.creator.verified).toBe(true)
    // Investors can see what was checked and how, and read the agreement, but not who signed it or the working notes.
    expect(open.verification).toMatchObject({ verified: true, simulated: false, channelMethod: 'staff', revenueMethod: 'documents', collectionMethod: 'payout_routing', revenueMonths: 12 })
    expect(JSON.stringify(open)).not.toContain(start.channel.code)
    expect(JSON.stringify(open)).not.toContain('Dana Whitfield')
    const signed = await client().get<{ text: string; hash: string; signedAt: string; signedName?: string }>(`/api/offerings/${id}/agreement`)
    expect(signed.body.text).toBe(draft.body.text)
    expect(signed.body.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(signed.body.signedName).toBeUndefined()
    expect((await c.get<{ signedName?: string }>(`/api/offerings/${id}/agreement`)).body.signedName).toBe('Dana Whitfield')
    // What the reviewer wrote stays between staff and the applicant.
    expect(open.reviewNote).toBeNull()
    expect((await c.get<OfferingView>(`/api/offerings/${applied.body.offeringId}`)).body.reviewNote).toBe('Looks right.')
    expect((await client().get('/api/securities/GLAS/fundamentals')).status).toBe(200)

    // A second application is turned down. It stays visible to its owner, with the reason, and to nobody else.
    const second = await c.post<{ offeringId: string }>('/api/studio/apply', { ...application, name: 'Glass Lantern Two', ticker: 'GLTW' })
    expect(second.status).toBe(200)
    await ops.post(`/api/ops/offerings/${second.body.offeringId}/review`, { decision: 'reject', note: 'The figures could not be verified.' })
    for (const path of [`/api/offerings/${second.body.offeringId}`, '/api/offerings/GLTW', '/api/securities/GLTW/fundamentals', '/api/securities/GLTW/book']) {
      expect([path, (await client().get(path)).status]).toEqual([path, 404])
      expect([path, (await stranger.get(path)).status]).toEqual([path, 404])
    }
    const rejected = await c.get<OfferingView>(`/api/offerings/${second.body.offeringId}`)
    expect(rejected.body).toMatchObject({ status: 'rejected', mine: true, reviewNote: 'The figures could not be verified.' })
  })
})

describe('operations', () => {
  it('reports balanced books, exposes the journal, and guards its doors', async () => {
    const ops = client()
    await ops.post('/api/auth/demo', { persona: 'ops' })
    const run = await ops.post<{ ok: boolean; checks: { ok: boolean }[] }>('/api/ops/reconcile')
    expect(run.body.ok).toBe(true)
    expect(run.body.checks.length).toBeGreaterThanOrEqual(12)

    const overview = (await ops.get<OpsOverview>('/api/ops/overview')).body
    expect(overview.reconciliation?.ok).toBe(true)
    expect(overview.trialBalance.reduce((a, r) => a + r.balanceCents, 0)).toBe(0)
    expect(overview.listed).toBe(12)

    const journal = (await ops.get<{ lines: { amountCents: number }[] }[]>('/api/ops/journal')).body
    expect(journal.length).toBeGreaterThan(10)
    for (const e of journal) expect(e.lines.reduce((a, l) => a + l.amountCents, 0)).toBe(0)

    expect((await ops.post<{ paused: boolean }>('/api/ops/clock', { paused: true })).body.paused).toBe(true)
    expect((await ops.post<{ secondsPerDay: number }>('/api/ops/clock', { secondsPerDay: 4 })).body.secondsPerDay).toBe(4)
    expect((await ops.post('/api/ops/clock', { secondsPerDay: 1 })).status).toBe(400)
    expect((await ops.get<unknown[]>('/api/ops/audit')).body.length).toBeGreaterThan(2)
  })

  it('issues invitations, and holds the door when the Studio is invitation-only', async () => {
    const ops = client()
    await ops.post('/api/auth/demo', { persona: 'ops' })
    expect((await client().post('/api/ops/invites', { note: 'x' })).status).toBe(401)
    const made = await ops.post<OpsOverview>('/api/ops/invites', { note: 'For the woodworking channel' })
    expect(made.status).toBe(200)
    const invite = made.body.invites.find((i) => i.note === 'For the woodworking channel')!
    expect(invite).toMatchObject({ status: 'open', usedBy: null, ticker: null })
    const spare = (await ops.post<OpsOverview>('/api/ops/invites', { note: 'Spare' })).body.invites.find((i) => i.note === 'Spare')!

    // The same platform with applications by invitation only.
    const closed = createApp({ ...p, config: { ...p.config, studioInviteOnly: true } })
    let cookie = ''
    const call = async (path: string, body?: unknown) => {
      const res = await closed.app.request(path, {
        method: body ? 'POST' : 'GET',
        headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      })
      cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie
      return { status: res.status, body: (await res.json()) as any }
    }
    expect((await call('/api/session')).body.inviteOnly).toBe(true)
    expect((await client().get<SessionInfo>('/api/session')).body.inviteOnly).toBe(false)
    await call('/api/auth/guest', {})
    const pitch = {
      name: 'Plane & Chisel',
      handle: 'planeandchisel',
      category: 'DIY & Making',
      tagline: 'Hand-tool woodworking.',
      bio: 'A furniture maker filming whole builds with nothing that plugs in.',
      subscribers: 60_000,
      monthlyRevenueCents: 900_000,
      growthAnnualBps: 2000,
      mix: { ads: 60, sponsors: 20, merch: 20, memberships: 0 },
      eligibleSources: ['ads', 'sponsors', 'merch'],
      ticker: 'PLNE',
      revenueShareBps: 1000,
      termMonths: 36,
      raiseCents: 2_000_000,
      useOfFunds: 'Timber for a year of builds and a second camera.',
    }
    const refused = await call('/api/studio/apply', pitch)
    expect([refused.status, refused.body.error.code]).toEqual([409, 'INVITE_REQUIRED'])
    expect((await call('/api/studio/apply', { ...pitch, inviteCode: invite.code })).status).toBe(200)
    closed.close()

    const after = (await ops.get<OpsOverview>('/api/ops/overview')).body.invites
    expect(after.find((i) => i.code === invite.code)).toMatchObject({ status: 'used', ticker: 'PLNE' })
    // An unused invitation can be withdrawn; a used one cannot.
    expect((await ops.del(`/api/ops/invites/${spare.code}`)).status).toBe(200)
    expect((await ops.del(`/api/ops/invites/${invite.code}`)).status).toBe(409)
    expect((await ops.get<OpsOverview>('/api/ops/overview')).body.invites.find((i) => i.code === spare.code)?.status).toBe('revoked')
  })

  it('refuses cross-site writes', async () => {
    const c = client()
    const res = await c.post('/api/auth/guest', {}, { origin: 'https://evil.example', host: 'localhost' })
    expect(res.status).toBe(403)
    expect((await c.post('/api/auth/logout', {}, { origin: 'http://localhost' })).status).toBe(200)
    expect((await client().get<{ status: string }>('/api/health')).body.status).toBe('ok')
  })
})

describe('odd requests', () => {
  it('answers a retried deposit the way it answered the first time, even at the limit', async () => {
    // An account that starts just under the paper-money limit.
    const rich = createApp({ ...p, config: { ...p.config, startingCashCents: 24_000_000 } })
    let cookie = ''
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await rich.app.request(path, {
        method,
        headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      })
      cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie
      return { status: res.status, body: (await res.json()) as any }
    }
    await call('POST', '/api/auth/guest', {})
    const deposit = { amountCents: 1_000_000, idempotencyKey: idem() }
    const first = await call('POST', '/api/wallet/deposit', deposit)
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ cashCents: 25_000_000, depositedCents: 25_000_000 })

    // The response was lost and the app sends it again: same answer, and the money is not added twice.
    const retry = await call('POST', '/api/wallet/deposit', deposit)
    expect(retry.status).toBe(200)
    expect(retry.body).toMatchObject({ cashCents: 25_000_000, depositedCents: 25_000_000 })

    // A new deposit is a different matter.
    const more = await call('POST', '/api/wallet/deposit', { amountCents: 100, idempotencyKey: idem() })
    expect(more.status).toBe(409)
    expect(more.body.error.code).toBe('DEPOSIT_LIMIT')
    rich.close()
  })

  it('treats an unknown chart range as the default instead of failing', async () => {
    const c = client()
    await c.post('/api/auth/demo', { persona: 'investor' })
    const usual = (await c.get<unknown[]>('/api/securities/CRCT/candles?range=3M')).body
    expect(usual.length).toBeGreaterThan(60)
    for (const range of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'nonsense', '']) {
      const candles = await c.get<unknown[]>(`/api/securities/CRCT/candles?range=${range}`)
      expect([range, candles.status, candles.body.length]).toEqual([range, 200, usual.length])
      expect([range, (await c.get(`/api/portfolio/history?range=${range}`)).status]).toEqual([range, 200])
    }
    expect((await c.get<unknown[]>('/api/securities/CRCT/candles?range=1W')).body.length).toBeLessThan(usual.length)
  })
})

describe('the front door', () => {
  const json = { 'content-type': 'application/json' }
  /** The same platform behind one reverse proxy, with its own rate-limit counters. */
  const behindProxy = () => createApp({ ...p, config: { ...p.config, trustProxy: 1 } })

  it('only answers API requests addressed to its own host names', async () => {
    // A page elsewhere that points its own name at this machine gets nothing from the API.
    expect((await app.request('http://evil.example/api/session')).status).toBe(403)
    expect((await app.request('http://evil.example/api/auth/demo', { method: 'POST', headers: json, body: '{"persona":"ops"}' })).status).toBe(403)
    expect((await app.request('http://127.0.0.1:8787/api/session')).status).toBe(200)
    // Health checks arrive by address and are answered regardless.
    expect((await app.request('http://10.1.2.3:8787/api/health')).status).toBe(200)

    const anyHost = createApp({ ...p, config: { ...p.config, allowedHosts: null } })
    expect((await anyHost.app.request('http://creatorx.example/api/session')).status).toBe(200)
    anyHost.close()
  })

  it('cannot be talked out of its rate limits with a forged address', async () => {
    // Nine malformed sign-ups; the limit is eight a minute per address.
    const attempts = async (target: ReturnType<typeof createApp>, forwardedFor: (i: number) => string) => {
      const statuses: number[] = []
      for (let i = 0; i < 9; i++) {
        const res = await target.app.request('/api/auth/register', {
          method: 'POST',
          headers: { ...json, 'x-forwarded-for': forwardedFor(i) },
          body: '{}',
        })
        statuses.push(res.status)
      }
      target.close()
      return statuses
    }
    const limited = [400, 400, 400, 400, 400, 400, 400, 400, 429]

    // No proxy in front: the header is just something the client typed.
    expect(await attempts(createApp(p), (i) => `198.51.100.${i}`)).toEqual(limited)
    // One proxy in front: its entry (the last) is the client, whatever the client put before it.
    expect(await attempts(behindProxy(), (i) => `198.51.100.${i}, 203.0.113.50`)).toEqual(limited)
    // Nine really different clients are nine different budgets.
    expect(await attempts(behindProxy(), (i) => `203.0.113.${i}`)).toEqual(Array(9).fill(400))
  })

  it('stops password guessing from one place without locking the owner out', async () => {
    const edge = behindProxy()
    const post = (ip: string, path: string, body: unknown) =>
      edge.app.request(path, { method: 'POST', headers: { ...json, 'x-forwarded-for': ip }, body: JSON.stringify(body) })
    const login = async (ip: string, password: string) => (await post(ip, '/api/auth/login', { email, password })).status
    const email = `victim${Date.now()}@example.test`
    const [owner, stranger] = ['198.51.100.7', '203.0.113.9']
    expect((await post(owner, '/api/auth/register', { email, password: 'correct horse battery', displayName: 'Vic' })).status).toBe(200)

    // Five wrong guesses from one address, and that address is stopped, even with the right password.
    for (let i = 0; i < 5; i++) expect(await login(stranger, `guess number ${i}`)).toBe(401)
    expect(await login(stranger, 'correct horse battery')).toBe(429)
    // The owner, somewhere else, still gets in.
    expect(await login(owner, 'correct horse battery')).toBe(200)
    // A few typos and then the right password wipes the slate: typos never add up across sign-ins.
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 4; i++) expect(await login(owner, 'correct horse batery')).toBe(401)
      expect(await login(owner, 'correct horse battery')).toBe(200)
    }
    // An address nobody has an account for is answered the same way as a wrong password.
    expect((await post(owner, '/api/auth/login', { email: 'nobody@example.test', password: 'whatever it is' })).status).toBe(401)
    edge.close()
  })
})

describe('a real creator, in a real-time market', () => {
  it('is listed on confirmed statements and pays each month only once that month is confirmed', async () => {
    // The same platform with the simulation off: nothing about a new creator is invented.
    const real = createApp({ ...p, config: { ...p.config, sim: { ...p.config.sim, enabled: false } } })
    const browser = () => {
      let cookie = ''
      return async <T>(method: string, path: string, body?: unknown) => {
        const res = await real.app.request(path, {
          method,
          headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        })
        cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie
        return { status: res.status, body: (await res.json()) as T }
      }
    }
    const creator = browser()
    const ops = browser()
    await creator('POST', '/api/auth/guest', {})
    await ops('POST', '/api/auth/demo', { persona: 'ops' })

    const applied = await creator<{ offeringId: string }>('POST', '/api/studio/apply', {
      name: 'North Quay Kitchen',
      handle: 'northquaykitchen',
      category: 'Food',
      tagline: 'Harbour cooking, filmed in one take.',
      bio: 'A harbour-side cook filming whole services from the pass, start to finish.',
      subscribers: 150_000,
      monthlyRevenueCents: 2_000_000,
      growthAnnualBps: 1000,
      mix: { ads: 50, sponsors: 50, merch: 0, memberships: 0 },
      eligibleSources: ['ads', 'sponsors'],
      ticker: 'NQKT',
      revenueShareBps: 1000,
      termMonths: 24,
      raiseCents: 1_000_000,
      useOfFunds: 'A second camera and a sound recordist for a year.',
    })
    expect(applied.status).toBe(200)
    const id = applied.body.offeringId
    const listing = async () => (await creator<StudioView>('GET', '/api/studio')).body.listings.find((l) => l.offering.id === id)!

    // No track record was invented: the creator has to state it.
    const fresh = await listing()
    expect(fresh.verification.revenue).toMatchObject({ generated: false, statements: [] })
    expect(fresh.offering.fairValueCents).toBeNull()
    expect((await creator('POST', `/api/studio/listings/${id}/revenue`, { evidence: 'In the shared folder.' })).status).toBe(400)
    const statements = fresh.verification.revenue.periods.map((period) => ({ period, ads: 1_000_000, sponsors: 1_000_000, merch: 0, memberships: 0 }))
    expect((await creator('POST', `/api/studio/listings/${id}/revenue`, { evidence: 'Viewer access to YouTube Studio; statements in the shared folder.', statements })).status).toBe(200)
    await creator('POST', `/api/studio/listings/${id}/channel`, {})
    await creator('POST', `/api/studio/listings/${id}/agreement`, { name: 'Robin Quay', accept: true })
    await creator('POST', `/api/studio/listings/${id}/collection`, { method: 'direct_debit' })
    await ops('POST', `/api/ops/offerings/${id}/verify`, { gate: 'channel', verified: true })
    await ops('POST', `/api/ops/offerings/${id}/verify`, { gate: 'revenue', verified: true, method: 'platform_access' })
    expect((await ops('POST', `/api/ops/offerings/${id}/review`, { decision: 'approve' })).status).toBe(200)
    expect((await listing()).offering.fairValueCents).toBeGreaterThan(0)

    // The offering fills and settles (the market maker takes it all, to keep this about statements).
    const shares = (await listing()).offering.sharesOffered
    await p.ex.exec(async (tx) => {
      await subscribe(tx, p.ex.ctx, { userId: p.house.mm, offeringId: id, shares }, new Effects())
      expect(await settleOffering(tx, p.ex.ctx, id, new Effects())).toBe('funded')
    })
    const makerCash = async () => (await p.db.query('SELECT balance_cents FROM accounts WHERE id = $1', [`user:${p.house.mm}:cash`]))[0].balance_cents as number

    const was = p.clock.now()
    try {
      // The listing month ends. Nothing is generated, nothing is paid, and the creator owes a statement.
      const listed = `${was.toISOString().slice(0, 7)}`
      p.clock.jumpTo(new Date(Date.UTC(was.getUTCFullYear(), was.getUTCMonth() + 1, 3)))
      expect((await listing()).statementDue).toEqual({ period: listed, status: 'due', note: null })
      expect(((await (await real.app.request('/api/securities/NQKT')).json()) as SecurityDetail).awaitingStatement).toBe(listed)

      const month = { period: listed, ads: 1_200_000, sponsors: 800_000, merch: 500_000, memberships: 0, evidence: 'Same access as before; this month in the shared folder.' }
      expect((await creator('POST', `/api/studio/listings/${id}/statement`, month)).status).toBe(200)
      expect((await listing()).statementDue).toMatchObject({ status: 'submitted' })
      const queue = (await ops<OpsOverview>('GET', '/api/ops/overview')).body.statements
      expect(queue).toEqual([expect.objectContaining({ ticker: 'NQKT', period: listed, totalCents: 2_500_000, eligibleCents: 2_000_000 })])
      // Only staff confirm a month.
      expect((await creator('POST', '/api/ops/statements', { creatorId: queue[0].creatorId, period: listed, verified: true, method: 'documents' })).status).toBe(403)

      const before = await makerCash()
      expect((await ops('POST', '/api/ops/statements', { creatorId: queue[0].creatorId, period: listed, verified: true, method: 'documents' })).status).toBe(200)
      // 10% of the $20,000 of shared revenue (merchandise is not shared), all of it to the one holder.
      expect((await makerCash()) - before).toBe(200_000)
      expect((await listing()).statementDue).toBeNull()
      expect(((await (await real.app.request('/api/securities/NQKT')).json()) as SecurityDetail).awaitingStatement).toBeNull()
      expect((await ops<OpsOverview>('GET', '/api/ops/overview')).body.statements).toEqual([])
    } finally {
      p.clock.jumpTo(was)
      real.close()
    }
  })
})
