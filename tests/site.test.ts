import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type {
  MarketOverview,
  OfferingView,
  OrderResult,
  Portfolio,
  SecurityDetail,
  SessionInfo,
  SiteInfo,
  StudioView,
  WalletView,
} from '../shared/types'
import { testConfig, type SiteConfig } from '../server/config'
import { Effects } from '../server/domain/context'
import { settleOffering } from '../server/domain/offerings'
import { createUser, depositPaper } from '../server/domain/users'
import { createApp } from '../server/http/app'
import { createSession, ensureAdmin } from '../server/http/auth'
import { startSite, type Site } from '../server/site'

/**
 * The whole site through its one HTTP app: a demo market and a real market
 * side by side.
 */

const NOW = new Date('2026-11-30T15:00:00Z')

const config: SiteConfig = {
  ...testConfig({ paperTopUps: false, sim: { enabled: true, secondsPerDay: 8, autoPause: false, seed: 11 } }),
  venues: ['demo', 'real'],
}

let site: Site

beforeAll(async () => {
  site = await startSite(config, { now: NOW, start: false })
})
afterAll(async () => {
  for (const id of ['demo', 'real'] as const) {
    const books = await site.venue(id)!.platform.scheduler.reconcileNow()
    expect(books.checks.filter((c) => !c.ok)).toEqual([])
  }
  await site.stop()
})

/** A tiny browser: keeps every cookie it is given and speaks JSON. */
function client() {
  const jar = new Map<string, string>()
  const call = async <T>(method: string, path: string, body?: unknown) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    const res = await site.app.request(path, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    for (const set of res.headers.getSetCookie()) {
      const pair = set.split(';')[0]
      const at = pair.indexOf('=')
      if (pair.slice(at + 1)) jar.set(pair.slice(0, at), pair.slice(at + 1))
      else jar.delete(pair.slice(0, at))
    }
    const text = await res.text()
    let json: unknown = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: res.status, body: json as T, text, type: res.headers.get('content-type') ?? '' }
  }
  return {
    jar,
    get: <T>(path: string) => call<T>('GET', path),
    post: <T>(path: string, body: unknown = {}) => call<T>('POST', path, body),
  }
}

type Failure = { error: { code: string; message: string } }
let n = 0
const idem = () => `site-key-${++n}-${Date.now()}`
const count = async (id: 'demo' | 'real', sql: string) => Number((await site.venue(id)!.platform.db.query<{ n: number }>(sql))[0].n)

const STAFF = { email: 'desk@creatorx.test', password: 'a long enough secret' }
const staffClient = async () => {
  await ensureAdmin(site.venue('real')!.platform.ex, STAFF)
  const c = client()
  expect((await c.post('/api/real/auth/login', STAFF)).status).toBe(200)
  return c
}

describe('two markets on one site', () => {
  it('says which markets are open', async () => {
    const info = await client().get<SiteInfo>('/api/site')
    expect(info.status).toBe(200)
    expect(info.body).toMatchObject({ venues: ['demo', 'real'], showcase: 'demo', startingCashCents: 1_000_000 })
  })

  it('runs them as different markets', async () => {
    const c = client()
    const demo = (await c.get<SessionInfo>('/api/demo/session')).body
    const real = (await c.get<SessionInfo>('/api/real/session')).body
    expect(demo).toMatchObject({ venue: 'demo', demoMode: true, realTime: false, topUps: false, user: null })
    expect(real).toMatchObject({ venue: 'real', demoMode: false, realTime: true, topUps: false, user: null })
    expect(demo.clock.secondsPerDay).toBe(8)
    expect(real.clock).toMatchObject({ secondsPerDay: 86_400, paused: false })
  })

  it('the demo: one click in, a fixed stake, invented creators at different prices', async () => {
    const c = client()
    expect((await c.post('/api/demo/auth/guest')).status).toBe(200)
    const wallet = (await c.get<WalletView>('/api/demo/wallet')).body
    expect(wallet.cashCents).toBe(1_000_000)

    const market = (await c.get<MarketOverview>('/api/demo/market')).body
    const trading = market.securities.filter((s) => s.status === 'trading')
    expect(trading.length).toBeGreaterThanOrEqual(12)
    expect(new Set(trading.map((s) => s.priceCents)).size).toBeGreaterThanOrEqual(10)

    // Play money is a fixed amount: nobody can print more.
    const more = await c.post<Failure>('/api/demo/wallet/deposit', { amountCents: 100_000, idempotencyKey: idem() })
    expect(more.status).toBe(403)
    expect(more.body.error.message).toMatch(/fixed/i)
    expect((await c.get<WalletView>('/api/demo/wallet')).body.cashCents).toBe(1_000_000)
  })

  it('being signed in to the demo says nothing in the real market', async () => {
    const c = client()
    await c.post('/api/demo/auth/guest')
    expect((await c.get<SessionInfo>('/api/demo/session')).body.user).not.toBeNull()
    expect((await c.get<SessionInfo>('/api/real/session')).body.user).toBeNull()
    expect((await c.get('/api/real/portfolio')).status).toBe(401)
  })

  it('the real market: no one-click accounts, nothing invented, real time', async () => {
    const c = client()
    expect((await c.post('/api/real/auth/guest')).status).toBe(403)
    expect((await c.post('/api/real/auth/demo', { persona: 'investor' })).status).toBe(403)
    expect((await c.post('/api/real/auth/demo', { persona: 'ops' })).status).toBe(403)

    const market = (await c.get<MarketOverview>('/api/real/market')).body
    expect(market.securities).toEqual([])
    expect((await c.get<unknown[]>('/api/real/offerings')).body).toEqual([])
    expect(await count('real', 'SELECT COUNT(*) AS n FROM creators')).toBe(0)
    expect(await count('real', `SELECT COUNT(*) AS n FROM users WHERE role = 'bot'`)).toBe(0)
    expect(site.venue('real')!.platform.sim).toBeNull()
  })

  it('the real market: an account by email, with the same fixed stake', async () => {
    const c = client()
    const made = await c.post<{ user: { email: string; isGuest: boolean } }>('/api/real/auth/register', {
      email: 'ada@creatorx.test',
      password: 'correct horse battery',
      displayName: 'Ada',
    })
    expect(made.status).toBe(200)
    expect(made.body.user).toMatchObject({ email: 'ada@creatorx.test', isGuest: false })
    expect((await c.get<WalletView>('/api/real/wallet')).body.cashCents).toBe(1_000_000)
    expect((await c.post('/api/real/wallet/deposit', { amountCents: 100_000, idempotencyKey: idem() })).status).toBe(403)

    // The two sign-ins sit side by side: a play account in the demo does not replace it.
    await c.post('/api/demo/auth/guest')
    expect((await c.get<SessionInfo>('/api/real/session')).body.user).toMatchObject({ email: 'ada@creatorx.test' })
    expect((await c.get<SessionInfo>('/api/demo/session')).body.user).toMatchObject({ isGuest: true })
  })

  it('the real market keeps real time: its clock cannot be paused or sped up', async () => {
    const staff = await staffClient()
    const faster = await staff.post<Failure>('/api/real/ops/clock', { secondsPerDay: 8 })
    expect(faster.status).toBe(409)
    expect(faster.body.error.code).toBe('REAL_TIME')
    expect((await staff.post('/api/real/ops/clock', { paused: true })).status).toBe(409)
    expect((await staff.get<SessionInfo>('/api/real/session')).body.clock).toMatchObject({ secondsPerDay: 86_400, paused: false })
  })

  it('shows the demo market on the first page', async () => {
    const c = client()
    const home = (await c.get<MarketOverview>('/api/home/market')).body
    const demo = (await c.get<MarketOverview>('/api/demo/market')).body
    expect(home.securities.map((s) => s.ticker)).toEqual(demo.securities.map((s) => s.ticker))
    expect((await c.get<SessionInfo>('/api/home/session')).body.venue).toBe('demo')
  })

  it('answers plainly for a market that does not exist', async () => {
    const res = await client().get<Failure>('/api/casino/market')
    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe('NOT_FOUND')
  })

  it('reports the health of both', async () => {
    const res = await client().get<{ status: string; venues: Record<string, { status: string; booksBalanced: boolean | null }> }>('/api/health')
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('ok')
    expect(Object.keys(res.body.venues).sort()).toEqual(['demo', 'real'])
    expect(res.body.venues.demo.status).toBe('ok')
  })

  it('keeps no passwords in the demo: an account you keep belongs in the real market', async () => {
    const c = client()
    const res = await c.post<Failure>('/api/demo/auth/register', { email: 'dee@creatorx.test', password: 'correct horse battery', displayName: 'Dee' })
    expect(res.status).toBe(403)
    expect(res.body.error.message).toMatch(/real market/i)
    expect(await count('demo', `SELECT COUNT(*) AS n FROM users WHERE email = 'dee@creatorx.test'`)).toBe(0)
    expect((await c.post('/api/demo/auth/login', { email: 'dee@creatorx.test', password: 'correct horse battery' })).status).toBe(403)
  })

  it('can shut the one-click staff door on a public demo', async () => {
    const p = site.venue('demo')!.platform
    const shut = createApp({ ...p, config: { ...p.config, demoOps: false } })
    try {
      const post = (persona: string) =>
        shut.app.request('/api/auth/demo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ persona }) })
      expect((await post('ops')).status).toBe(403)
      expect((await post('investor')).status).toBe(200)
      const session = (await (await shut.app.request('/api/session')).json()) as SessionInfo
      expect(session.demoOps).toBe(false)
    } finally {
      shut.close()
    }
  })
})

describe('the real market, end to end', () => {
  it('lists a real creator only after the four checks, is funded by people with accounts, and trades between them', async () => {
    const real = site.venue('real')!.platform

    // ---- a creator applies. Nothing about them is invented, and nothing reviews them automatically.
    const creator = client()
    expect((await creator.post('/api/real/auth/register', { email: 'kit@creatorx.test', password: 'correct horse battery', displayName: 'Kit' })).status).toBe(200)
    const applied = await creator.post<{ offeringId: string }>('/api/real/studio/apply', {
      name: 'Kit Cuts Wood',
      handle: 'kitcutswood',
      category: 'DIY & Making',
      tagline: 'Hand-tool joinery, one piece a month.',
      bio: 'A joiner filming furniture made with hand tools only, from rough board to finished piece.',
      subscribers: 90_000,
      monthlyRevenueCents: 2_000_000,
      growthAnnualBps: 1000,
      mix: { ads: 50, sponsors: 50, merch: 0, memberships: 0 },
      eligibleSources: ['ads', 'sponsors'],
      ticker: 'KITC',
      revenueShareBps: 1000,
      termMonths: 24,
      raiseCents: 5_000_000,
      useOfFunds: 'A workshop assistant and a second camera for a year.',
    })
    expect(applied.status).toBe(200)
    const id = applied.body.offeringId
    const listing = async () => (await creator.get<StudioView>('/api/real/studio')).body.listings.find((l) => l.offering.id === id)!
    const fresh = await listing()
    expect(fresh.verification.revenue).toMatchObject({ generated: false, statements: [] })
    const statements = fresh.verification.revenue.periods.map((period) => ({ period, ads: 1_000_000, sponsors: 1_000_000, merch: 0, memberships: 0 }))
    expect((await creator.post(`/api/real/studio/listings/${id}/revenue`, { evidence: 'Viewer access to the channel analytics; statements in the shared folder.', statements })).status).toBe(200)
    expect((await creator.post(`/api/real/studio/listings/${id}/channel`)).status).toBe(200)
    expect((await creator.post(`/api/real/studio/listings/${id}/agreement`, { name: 'Kit Marlow', accept: true })).status).toBe(200)
    expect((await creator.post(`/api/real/studio/listings/${id}/collection`, { method: 'payout_routing' })).status).toBe(200)

    // ---- staff check the channel and the revenue; until they have, approval is refused.
    const staff = await staffClient()
    const early = await staff.post<Failure>(`/api/real/ops/offerings/${id}/review`, { decision: 'approve' })
    expect(early.body.error.code).toBe('NOT_VERIFIED')
    expect(await count('real', `SELECT COUNT(*) AS n FROM securities WHERE status = 'trading'`)).toBe(0)
    await staff.post(`/api/real/ops/offerings/${id}/verify`, { gate: 'channel', verified: true })
    await staff.post(`/api/real/ops/offerings/${id}/verify`, { gate: 'revenue', verified: true, method: 'platform_access' })
    expect((await staff.post(`/api/real/ops/offerings/${id}/review`, { decision: 'approve' })).status).toBe(200)
    const offering = (await creator.get<OfferingView>(`/api/real/offerings/${id}`)).body
    expect(offering.status).toBe('live')

    // ---- seven people with accounts take a tenth each: nobody may take more, and six tenths must be taken.
    const cap = Math.floor(offering.sharesOffered / 10)
    const as = (token: string) => {
      const send = async <T>(method: string, path: string, body?: unknown) => {
        const res = await site.app.request(path, {
          method,
          headers: { cookie: `cx_real=${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        })
        return { status: res.status, body: (await res.json()) as T }
      }
      return { get: <T>(path: string) => send<T>('GET', path), post: <T>(path: string, body: unknown) => send<T>('POST', path, body) }
    }
    const people: ReturnType<typeof as>[] = []
    for (let i = 0; i < 7; i++) {
      const user = await real.ex.exec(async (tx) => {
        const u = await createUser(tx, { email: `backer${i}@creatorx.test`, displayName: `Backer ${i}` })
        await depositPaper(tx, u.id, 1_000_000, real.clock.now(), { memo: 'Welcome: paper money to start with' })
        return u
      })
      people.push(as(await createSession(real.db, user.id)))
    }
    for (const person of people) {
      expect((await person.post(`/api/real/offerings/${id}/subscribe`, { shares: cap, idempotencyKey: idem() })).status).toBe(200)
    }
    expect((await people[0].post(`/api/real/offerings/${id}/subscribe`, { shares: 1, idempotencyKey: idem() })).status).toBeGreaterThanOrEqual(400)

    expect(await real.ex.exec((tx) => settleOffering(tx, real.ex.ctx, id, new Effects()))).toBe('funded')
    // Listed, and marked as checked rather than simulated. (The market list itself is cached for a moment.)
    const listed = (await client().get<SecurityDetail>('/api/real/securities/KITC')).body
    expect(listed).toMatchObject({ ticker: 'KITC', status: 'trading' })
    expect(listed.creator.verified).toBe(true)
    expect(listed.verification).toMatchObject({ verified: true, simulated: false })
    expect(await count('real', `SELECT COUNT(*) AS n FROM securities WHERE status = 'trading'`)).toBe(1)

    // ---- there is no market maker here: a trade happens when one person sells and another buys.
    const [seller, buyer] = people
    const ask = Math.round(offering.priceCents * 1.01)
    const resting = await seller.post<OrderResult>('/api/real/orders', { ticker: 'KITC', side: 'sell', type: 'limit', quantity: 10, limitPriceCents: ask, idempotencyKey: idem() })
    expect(resting.status).toBe(200)
    expect(resting.body.order).toMatchObject({ status: 'open', filledQuantity: 0 })
    const bought = await buyer.post<OrderResult>('/api/real/orders', { ticker: 'KITC', side: 'buy', type: 'market', quantity: 10, idempotencyKey: idem() })
    expect(bought.body.order).toMatchObject({ status: 'filled', filledQuantity: 10, avgPriceCents: ask })
    const held = async (person: ReturnType<typeof as>) => (await person.get<Portfolio>('/api/real/portfolio')).body.positions.find((x) => x.ticker === 'KITC')?.quantity
    expect(await held(seller)).toBe(cap - 10)
    expect(await held(buyer)).toBe(cap + 10)
  })
})

describe('a demo on its own', () => {
  it('runs without the real market', async () => {
    const alone = await startSite({ ...config, venues: ['demo'] }, { now: NOW, start: false })
    try {
      const get = async (path: string) => {
        const res = await alone.app.request(path)
        return { status: res.status, body: (await res.json()) as Record<string, unknown> }
      }
      expect((await get('/api/site')).body).toMatchObject({ venues: ['demo'], showcase: 'demo' })
      // The market itself is all there.
      expect((await get('/api/demo/session')).body).toMatchObject({ venue: 'demo' })
      expect((await get('/api/real/session')).status).toBe(404)
    } finally {
      await alone.stop()
    }
  })
})
