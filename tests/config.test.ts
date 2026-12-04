import { describe, expect, it } from 'vitest'
import { loadConfig, venueConfig } from '../server/config'

describe('configuration', () => {
  it('has safe defaults for local development', () => {
    const c = loadConfig({})
    expect(c).toMatchObject({ env: 'development', port: 8787, takerFeeBps: 50, placementFeeBps: 400 })
    expect(c.databaseUrl).toBeUndefined()
    expect(c.sim).toMatchObject({ secondsPerDay: 8, autoPause: true })
    // Both markets run, and nobody can print themselves more paper money.
    expect(c).toMatchObject({ venues: ['demo', 'real'], paperTopUps: false, demoWorldMonths: 12 })
    // The real market is not open to the public until it is told to be.
    expect(c.realOpen).toBe(false)
  })

  it('keeps the real market shut until it is opened, and never shuts the demo', () => {
    expect(venueConfig(loadConfig({}), 'real').open).toBe(false)
    expect(venueConfig(loadConfig({ REAL_MARKET_OPEN: 'false' }), 'real').open).toBe(false)
    expect(venueConfig(loadConfig({ REAL_MARKET_OPEN: 'true' }), 'real').open).toBe(true)
    expect(venueConfig(loadConfig({}), 'demo').open).toBe(true)
    expect(venueConfig(loadConfig({ REAL_MARKET_OPEN: 'false' }), 'demo').open).toBe(true)
  })

  it('runs the demo as a play market: invented creators, fast clock, one-click accounts, a fixed stake', () => {
    const demo = venueConfig(loadConfig({ ADMIN_EMAIL: 'ops@example.com', ADMIN_PASSWORD: 'a long enough secret', STUDIO_INVITE_ONLY: 'true' }), 'demo')
    expect(demo).toMatchObject({
      venue: 'demo',
      demoMode: true,
      invented: true,
      paperTopUps: false,
      startingCashCents: 1_000_000,
      sessionCookie: 'cx_demo',
      dataDir: 'data/demo',
      // The staff login and the invitation rule belong to the real market only.
      admin: undefined,
      studioInviteOnly: false,
    })
    expect(demo.sim).toMatchObject({ enabled: true, secondsPerDay: 8, autoPause: true })
  })

  it('runs the real market in real time, with accounts, staff approval and nothing invented', () => {
    const real = venueConfig(loadConfig({ ADMIN_EMAIL: 'ops@example.com', ADMIN_PASSWORD: 'a long enough secret', STUDIO_INVITE_ONLY: 'true' }), 'real')
    expect(real).toMatchObject({
      venue: 'real',
      demoMode: false,
      demoOps: false,
      invented: false,
      paperTopUps: false,
      sessionCookie: 'cx_real',
      dataDir: 'data/real',
      admin: { email: 'ops@example.com', password: 'a long enough secret' },
      studioInviteOnly: true,
    })
    expect(real.sim).toMatchObject({ enabled: false, autoPause: false })
  })

  it('keeps the two markets in separate databases', () => {
    const site = loadConfig({ DATABASE_URL: 'postgres://real.example/creatorx' })
    expect(venueConfig(site, 'real').databaseUrl).toBe('postgres://real.example/creatorx')
    // The demo never shares the real market's database: it stays embedded unless given its own server.
    expect(venueConfig(site, 'demo').databaseUrl).toBeUndefined()
    expect(venueConfig(loadConfig({ DATABASE_URL: 'postgres://real.example/creatorx', DEMO_DATABASE_URL: 'postgres://demo.example/play' }), 'demo').databaseUrl).toBe(
      'postgres://demo.example/play',
    )
    expect(() => loadConfig({ DATABASE_URL: 'postgres://one.example/db', DEMO_DATABASE_URL: 'postgres://one.example/db' })).toThrow(/DEMO_DATABASE_URL/)
    // In memory (tests) there is no folder to split.
    const memory = { ...loadConfig({}), dataDir: ':memory:' }
    expect(venueConfig(memory, 'demo').dataDir).toBe(':memory:')
    expect(venueConfig(memory, 'real').dataDir).toBe(':memory:')
  })

  it('can run one market on its own', () => {
    expect(loadConfig({ VENUES: 'demo' }).venues).toEqual(['demo'])
    expect(loadConfig({ VENUES: 'real, demo' }).venues).toEqual(['demo', 'real'])
    expect(() => loadConfig({ VENUES: 'demo,casino' })).toThrow(/VENUES/)
    expect(() => loadConfig({ VENUES: ' ' })).toThrow(/VENUES/)
  })

  it('keeps the one-click staff sign-in to the demo desk shut unless asked', () => {
    // Visitors have no business at the operations desk, on this machine or on a public site.
    expect(venueConfig(loadConfig({}), 'demo').demoOps).toBe(false)
    expect(venueConfig(loadConfig({ NODE_ENV: 'production' }), 'demo').demoOps).toBe(false)
    expect(venueConfig(loadConfig({ DEMO_OPS: 'true' }), 'demo').demoOps).toBe(true)
    expect(venueConfig(loadConfig({ NODE_ENV: 'production', DEMO_OPS: 'true' }), 'demo').demoOps).toBe(true)
    expect(venueConfig(loadConfig({ DEMO_OPS: 'false' }), 'demo').demoOps).toBe(false)
  })

  it('takes the port from the host in production', () => {
    expect(loadConfig({ NODE_ENV: 'production', PORT: '9000', API_PORT: '8787' }).port).toBe(9000)
    expect(loadConfig({ PORT: '9000' }).port).toBe(8787)
  })

  it('only accepts a usable admin login', () => {
    expect(loadConfig({ ADMIN_EMAIL: 'Ops@Example.com', ADMIN_PASSWORD: 'a long enough secret' }).admin).toEqual({
      email: 'ops@example.com',
      password: 'a long enough secret',
    })
    expect(loadConfig({ ADMIN_EMAIL: 'ops@example.com' }).admin).toBeUndefined()
    expect(() => loadConfig({ ADMIN_EMAIL: 'ops@example.com', ADMIN_PASSWORD: 'short' })).toThrow(/Invalid configuration/)
  })

  it('trusts no proxy and, locally, only its own host names unless told otherwise', () => {
    expect(loadConfig({})).toMatchObject({ trustProxy: 0, allowedHosts: ['localhost', '127.0.0.1', '[::1]'] })
    // In production the public host name is not knowable; it is open until ALLOWED_HOSTS names it.
    expect(loadConfig({ NODE_ENV: 'production' }).allowedHosts).toBeNull()
    expect(loadConfig({ NODE_ENV: 'production', ALLOWED_HOSTS: 'CreatorX.example, www.creatorx.example', TRUST_PROXY: '1' })).toMatchObject({
      trustProxy: 1,
      allowedHosts: ['creatorx.example', 'www.creatorx.example'],
    })
    expect(loadConfig({ ALLOWED_HOSTS: '*' }).allowedHosts).toBeNull()
    expect(() => loadConfig({ TRUST_PROXY: '-1' })).toThrow(/TRUST_PROXY/)
  })

  it('refuses nonsense instead of starting with it', () => {
    expect(() => loadConfig({ TAKER_FEE_BPS: '-5' })).toThrow(/TAKER_FEE_BPS/)
    expect(() => loadConfig({ SIM_SECONDS_PER_DAY: '0' })).toThrow(/SIM_SECONDS_PER_DAY/)
    expect(() => loadConfig({ NODE_ENV: 'staging' })).toThrow(/NODE_ENV/)
    expect(() => loadConfig({ DEMO_WORLD_MONTHS: '0' })).toThrow(/DEMO_WORLD_MONTHS/)
  })
})
