import { describe, expect, it } from 'vitest'
import { loadConfig } from '../server/config'

describe('configuration', () => {
  it('has safe defaults for local development', () => {
    const c = loadConfig({})
    expect(c).toMatchObject({ env: 'development', port: 8787, demoMode: true, takerFeeBps: 50, placementFeeBps: 400 })
    expect(c.databaseUrl).toBeUndefined()
    expect(c.sim).toMatchObject({ enabled: true, secondsPerDay: 8, autoPause: true })
  })

  it('turns the demo sign-ins off in production unless asked', () => {
    expect(loadConfig({ NODE_ENV: 'production' }).demoMode).toBe(false)
    expect(loadConfig({ NODE_ENV: 'production', DEMO_MODE: 'true' }).demoMode).toBe(true)
    expect(loadConfig({ DEMO_MODE: 'false' }).demoMode).toBe(false)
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
  })
})
