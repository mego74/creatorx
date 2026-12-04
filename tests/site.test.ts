import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type {
  MarketOverview,
  OfferingView,
  OpsOverview,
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
import { createSession, ensureAdmin, hashPassword } from '../server/http/auth'
import { setState } from '../server/sim/calendar'
import { worldVerdict } from '../server/sim/keeper'
import { startSite, type Site } from '../server/site'

/**
 * The whole site through its one HTTP app: a demo market and a real market
 * side by side, the first page's waiting list, the demo rebuilding itself,
 * and the real market while it is still shut.
 */

const NOW = new Date('2026-11-30T15:00:00Z')
const HOUR = 3_600_000

const config: SiteConfig = {
  ...testConfig({ paperTopUps: false, sim: { enabled: true, secondsPerDay: 8, autoPause: false, seed: 11 } }),
  venues: ['demo', 'real'],
  demoWorldMonths: 12,
  // Most of what follows is about the real market once it has opened.
  realOpen: true,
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
function client(on: Site = site) {
  const jar = new Map<string, string>()
  const call = async <T>(method: string, path: string, body?: unknown) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    const res = await on.app.request(path, {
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
    expect(info.body).toMatchObject({ venues: ['demo', 'real'], showcase: 'demo', waitlist: true, startingCashCents: 1_000_000 })
  })

  it('runs them as different markets', async () => {
    const c = client()
    const demo = (await c.get<SessionInfo>('/api/demo/session')).body
    const real = (await c.get<SessionInfo>('/api/real/session')).body
    expect(demo).toMatchObject({ venue: 'demo', demoMode: true, realTime: false, topUps: false, user: null })
    expect(real).toMatchObject({ venue: 'real', demoMode: false, realTime: true, topUps: false, user: null })
    expect(demo.clock.secondsPerDay).toBe(8)
    expect(real.clock).toMatchObject({ secondsPerDay: 86_400, paused: false })
    expect(demo.world).toBeTruthy()
    expect(real.world).toBeTruthy()
    expect(demo.world).not.toBe(real.world)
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

describe('the waiting list', () => {
  it('takes creators and investors from the first page, into the real market only', async () => {
    const c = client()
    const creator = await c.post<{ ok: boolean }>('/api/waitlist', {
      role: 'creator',
      email: 'Maya@Example.com ',
      name: 'Maya',
      channel: 'youtube.com/@mayamakes',
    })
    expect(creator.status).toBe(200)
    expect(creator.body).toEqual({ ok: true })
    expect((await c.post('/api/waitlist', { role: 'investor', email: 'sam@example.com' })).status).toBe(200)

    expect(await count('real', 'SELECT COUNT(*) AS n FROM waitlist')).toBe(2)
    expect(await count('demo', 'SELECT COUNT(*) AS n FROM waitlist')).toBe(0)
    const rows = await site.venue('real')!.platform.db.query('SELECT role, email, name, channel FROM waitlist ORDER BY id')
    expect(rows).toEqual([
      { role: 'creator', email: 'maya@example.com', name: 'Maya', channel: 'youtube.com/@mayamakes' },
      { role: 'investor', email: 'sam@example.com', name: '', channel: '' },
    ])
  })

  it('counts the same person once, and the answer does not say they were already there', async () => {
    const c = client()
    const again = await c.post<{ ok: boolean }>('/api/waitlist', { role: 'creator', email: 'maya@example.com', name: 'Someone else' })
    expect(again.status).toBe(200)
    expect(again.body).toEqual({ ok: true })
    expect(await count('real', 'SELECT COUNT(*) AS n FROM waitlist')).toBe(2)
    // The same person can wait as both.
    expect((await c.post('/api/waitlist', { role: 'investor', email: 'maya@example.com' })).status).toBe(200)
    expect(await count('real', 'SELECT COUNT(*) AS n FROM waitlist')).toBe(3)
  })

  it('refuses what is not an email address or a role', async () => {
    const c = client()
    expect((await c.post('/api/waitlist', { role: 'investor', email: 'not an email' })).status).toBe(400)
    expect((await c.post('/api/waitlist', { role: 'whale', email: 'w@example.com' })).status).toBe(400)
    expect((await c.post('/api/waitlist', { email: 'w@example.com' })).status).toBe(400)
    expect(await count('real', 'SELECT COUNT(*) AS n FROM waitlist')).toBe(3)
  })

  it('is for staff eyes only', async () => {
    expect((await client().get('/api/real/ops/waitlist.csv')).status).toBe(401)
    const investor = client()
    await investor.post('/api/real/auth/register', { email: 'bo@creatorx.test', password: 'correct horse battery', displayName: 'Bo' })
    expect((await investor.get('/api/real/ops/waitlist.csv')).status).toBe(403)
    expect((await investor.get('/api/real/ops/overview')).status).toBe(403)

    // A formula in a name must not run when staff open the file in a spreadsheet.
    await client().post('/api/waitlist', { role: 'creator', email: 'eve@example.com', name: '=HYPERLINK("http://evil.example")', channel: 'a "quoted", channel' })

    const staff = await staffClient()
    const overview = (await staff.get<OpsOverview>('/api/real/ops/overview')).body
    expect(overview.waitlist).toMatchObject({ creators: 2, investors: 2, readable: true })
    expect(overview.waitlist.entries.map((e) => `${e.role}:${e.email}`)).toEqual([
      'creator:eve@example.com',
      'investor:maya@example.com',
      'investor:sam@example.com',
      'creator:maya@example.com',
    ])

    const csv = await staff.get('/api/real/ops/waitlist.csv')
    expect(csv.status).toBe(200)
    expect(csv.type).toMatch(/text\/csv/)
    const lines = csv.text.trim().split('\r\n')
    expect(lines[0]).toBe('joined,role,email,name,channel')
    expect(lines).toHaveLength(5)
    expect(lines.some((l) => /,creator,maya@example\.com,Maya,youtube\.com\/@mayamakes$/.test(l))).toBe(true)
    expect(lines.some((l) => l.endsWith(`,creator,eve@example.com,"'=HYPERLINK(""http://evil.example"")","a ""quoted"", channel"`))).toBe(true)
  })

  it('does not hand the list to a one-click demo staff account', async () => {
    const c = client()
    expect((await c.post('/api/demo/auth/demo', { persona: 'ops' })).status).toBe(200)
    const overview = (await c.get<OpsOverview>('/api/demo/ops/overview')).body
    expect(overview.waitlist).toMatchObject({ readable: false, entries: [] })
    expect((await c.get('/api/demo/ops/waitlist.csv')).status).toBe(403)
  })

  it('slows down a flood from one address', async () => {
    const c = client()
    const statuses: number[] = []
    for (let i = 0; i < 14; i++) statuses.push((await c.post('/api/waitlist', { role: 'investor', email: `flood${i}@example.com` })).status)
    expect(statuses).toContain(200)
    expect(statuses).toContain(429)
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

describe('the demo rebuilds itself', () => {
  const policy = { maxMonths: 12, minTrading: 8, idleMs: 45_000 }

  it('lets a world run while it is young or someone is in it, and replaces it once it is old and the room is empty', () => {
    expect(worldVerdict({ ageMonths: 3, trading: 14, emptyForMs: 10 * HOUR }, policy)).toBe('keep')
    expect(worldVerdict({ ageMonths: 30, trading: 14, emptyForMs: 0 }, policy)).toBe('keep')
    // Someone who has only just left may be loading the next page.
    expect(worldVerdict({ ageMonths: 30, trading: 14, emptyForMs: 5_000 }, policy)).toBe('keep')
    expect(worldVerdict({ ageMonths: 12, trading: 14, emptyForMs: 45_000 }, policy)).toBe('rebuild')
    // A market with almost nothing left to trade is no demo at all, even with someone watching.
    expect(worldVerdict({ ageMonths: 2, trading: 7, emptyForMs: 0 }, policy)).toBe('rebuild')
  })

  it('starts a new world and leaves the real market untouched', async () => {
    const c = client()
    await c.post('/api/demo/auth/guest')
    await c.post('/api/real/auth/register', { email: 'cy@creatorx.test', password: 'correct horse battery', displayName: 'Cy' })
    const before = (await c.get<SessionInfo>('/api/demo/session')).body
    expect(before.user).not.toBeNull()
    const realBefore = (await c.get<SessionInfo>('/api/real/session')).body
    const waiting = await count('real', 'SELECT COUNT(*) AS n FROM waitlist')
    const guests = await count('demo', 'SELECT COUNT(*) AS n FROM users WHERE is_guest')
    expect(guests).toBeGreaterThan(0)

    await site.rebuildDemo('test')

    const after = (await c.get<SessionInfo>('/api/demo/session')).body
    expect(after.world).not.toBe(before.world)
    // The play account went with the old world.
    expect(after.user).toBeNull()
    expect(await count('demo', 'SELECT COUNT(*) AS n FROM users WHERE is_guest')).toBe(0)
    const market = (await c.get<MarketOverview>('/api/demo/market')).body
    expect(market.securities.filter((s) => s.status === 'trading').length).toBeGreaterThanOrEqual(12)
    // …and a new one is one click away.
    expect((await c.post('/api/demo/auth/guest')).status).toBe(200)
    expect((await c.get<WalletView>('/api/demo/wallet')).body.cashCents).toBe(1_000_000)

    const realAfter = (await c.get<SessionInfo>('/api/real/session')).body
    expect(realAfter.world).toBe(realBefore.world)
    expect(realAfter.user).toMatchObject({ email: 'cy@creatorx.test' })
    expect(await count('real', 'SELECT COUNT(*) AS n FROM waitlist')).toBe(waiting)
  })

  it('checks on its own: a young world stays, an old empty one goes, a watched one stays', async () => {
    const later = Date.now() + HOUR
    const world = async () => (await client().get<SessionInfo>('/api/demo/session')).body.world
    const first = await world()
    expect(await site.keepDemo(later)).toBe('kept')
    expect(await world()).toBe(first)

    // Make this world thirteen months old.
    const age = async () => {
      const p = site.venue('demo')!.platform
      const started = new Date(p.clock.now())
      started.setUTCMonth(started.getUTCMonth() - 13)
      await setState(p.db, 'world', { id: p.world.id, startedAt: started.toISOString() })
    }
    await age()
    // Somebody is watching: leave it alone.
    const leave = site.venue('demo')!.platform.bus.subscribe(null, () => undefined)
    expect(await site.keepDemo(later)).toBe('kept')
    leave()
    expect(await site.keepDemo(Date.now() + 5_000)).toBe('kept')
    expect(await world()).toBe(first)

    expect(await site.keepDemo(later)).toBe('rebuilt')
    const second = await world()
    expect(second).not.toBe(first)
    expect(await site.keepDemo(later)).toBe('kept')
  })
})

describe('before the real market opens', () => {
  // How the site runs until it is told the real market is open: a demo to play in,
  // a waiting list, and a real market that only its staff can enter.
  const DESK = { email: 'desk@creatorx.test', password: 'a long enough secret' }
  const PASSWORD = 'correct horse battery'
  let early: Site

  beforeAll(async () => {
    early = await startSite({ ...config, realOpen: false, admin: DESK }, { now: NOW, start: false })
  })
  afterAll(async () => {
    await early.stop()
  })

  const real = () => early.venue('real')!.platform
  const rows = async (sql: string) => Number((await real().db.query<{ n: number }>(sql))[0].n)
  /** Somebody whose account dates from a time the market was open. */
  const earlier = async (email: string) => {
    const passwordHash = await hashPassword(PASSWORD)
    return real().ex.exec((tx) => createUser(tx, { email, displayName: 'Old Hand', passwordHash }))
  }

  it('offers the demo and the waiting list, and nothing else', async () => {
    const c = client(early)
    expect((await c.get<SiteInfo>('/api/site')).body).toMatchObject({ venues: ['demo'], showcase: 'demo', waitlist: true })
    expect((await c.get<SessionInfo>('/api/real/session')).body).toMatchObject({ venue: 'real', open: false, user: null })
    expect((await c.get<SessionInfo>('/api/demo/session')).body).toMatchObject({ venue: 'demo', open: true })

    expect((await c.post('/api/demo/auth/guest')).status).toBe(200)
    expect((await c.post('/api/waitlist', { role: 'investor', email: 'sam@example.com' })).status).toBe(200)
    expect(await rows('SELECT COUNT(*) AS n FROM waitlist')).toBe(1)
  })

  it('opens no accounts', async () => {
    const c = client(early)
    const res = await c.post<Failure>('/api/real/auth/register', { email: 'ada@creatorx.test', password: PASSWORD, displayName: 'Ada' })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('NOT_OPEN')
    expect(res.body.error.message).toMatch(/waiting list/i)
    expect(c.jar.has('cx_real')).toBe(false)
    expect(await rows(`SELECT COUNT(*) AS n FROM users WHERE email = 'ada@creatorx.test'`)).toBe(0)
  })

  it('signs in nobody but staff', async () => {
    await earlier('old@creatorx.test')
    const c = client(early)
    const refused = await c.post<Failure>('/api/real/auth/login', { email: 'old@creatorx.test', password: PASSWORD })
    expect(refused.status).toBe(403)
    expect(refused.body.error.code).toBe('NOT_OPEN')
    expect(c.jar.has('cx_real')).toBe(false)
    expect(await rows('SELECT COUNT(*) AS n FROM sessions')).toBe(0)
    // A wrong password is answered as it always is, so the door says nothing about who has an account.
    const wrong = await c.post<Failure>('/api/real/auth/login', { email: 'old@creatorx.test', password: 'not the password' })
    expect(wrong.status).toBe(401)
    expect(wrong.body.error.code).toBe('BAD_CREDENTIALS')
  })

  it('does not honor a sign-in left over from when it was open', async () => {
    const user = await earlier('left@creatorx.test')
    const cookie = `cx_real=${await createSession(real().db, user.id)}`
    const session = (await (await early.app.request('/api/real/session', { headers: { cookie } })).json()) as SessionInfo
    expect(session.user).toBeNull()
    expect((await early.app.request('/api/real/portfolio', { headers: { cookie } })).status).toBe(401)
  })

  it('lets staff in to read the waiting list', async () => {
    expect((await client(early).post('/api/waitlist', { role: 'creator', email: 'maya@example.com' })).status).toBe(200)
    const staff = client(early)
    expect((await staff.post('/api/real/auth/login', DESK)).status).toBe(200)
    expect((await staff.get<SessionInfo>('/api/real/session')).body.user).toMatchObject({ role: 'admin' })
    const overview = await staff.get<OpsOverview>('/api/real/ops/overview')
    expect(overview.status).toBe(200)
    expect(overview.body.waitlist).toMatchObject({ creators: 1, readable: true })
    expect((await staff.get('/api/real/ops/waitlist.csv')).status).toBe(200)
  })
})

describe('a demo on its own', () => {
  it('takes no waiting list: the demo is wiped as it ages, and addresses must not go with it', async () => {
    const alone = await startSite({ ...config, venues: ['demo'] }, { now: NOW, start: false })
    try {
      const get = async (path: string) => {
        const res = await alone.app.request(path)
        return { status: res.status, body: (await res.json()) as Record<string, unknown> }
      }
      expect((await get('/api/site')).body).toMatchObject({ venues: ['demo'], showcase: 'demo', waitlist: false })
      const join = await alone.app.request('/api/waitlist', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'investor', email: 'sam@example.com' }),
      })
      expect(join.status).toBe(404)
      expect(Number((await alone.venue('demo')!.platform.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM waitlist'))[0].n)).toBe(0)
      // The market itself is all there.
      expect((await get('/api/demo/session')).body).toMatchObject({ venue: 'demo' })
      expect((await get('/api/real/session')).status).toBe(404)
    } finally {
      await alone.stop()
    }
  })
})
