import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Bus } from '../server/bus'
import { testConfig } from '../server/config'
import type { Db } from '../server/db'
import { createUser } from '../server/domain/users'
import { Exchange } from '../server/exchange'
import { createSession, ensureAdmin, hashPassword, sessionUser, verifyPassword } from '../server/http/auth'
import { clientIp, hostAllowed } from '../server/http/net'
import { RateLimiter } from '../server/http/rate-limit'
import { freshDb, testCtx } from './helpers'

describe('who is asking', () => {
  it('ignores X-Forwarded-For unless a proxy is known to be in front', () => {
    expect(clientIp('1.2.3.4', '10.0.0.1', 0)).toBe('10.0.0.1')
    expect(clientIp(undefined, '10.0.0.1', 0)).toBe('10.0.0.1')
    expect(clientIp('1.2.3.4', undefined, 0)).toBe('unknown')
  })

  it('behind proxies, reads the entry the nearest trusted proxy wrote, not what the client claims', () => {
    // One proxy: it appended the address it saw; anything before that came from the client.
    expect(clientIp('203.0.113.9', '10.0.0.1', 1)).toBe('203.0.113.9')
    expect(clientIp('6.6.6.6, 7.7.7.7, 203.0.113.9', '10.0.0.1', 1)).toBe('203.0.113.9')
    // Two proxies (say a CDN and a load balancer).
    expect(clientIp('6.6.6.6, 203.0.113.9, 172.16.0.5', '10.0.0.1', 2)).toBe('203.0.113.9')
    // A request that skipped the proxies has a shorter chain: fall back to what is there.
    expect(clientIp(undefined, '198.51.100.4', 1)).toBe('198.51.100.4')
    expect(clientIp('203.0.113.9', '10.0.0.1', 3)).toBe('203.0.113.9')
    expect(clientIp(' , ,', '10.0.0.1', 1)).toBe('10.0.0.1')
  })

  it('knows which host names it answers for', () => {
    const local = ['localhost', '127.0.0.1', '[::1]']
    expect(hostAllowed('localhost', local)).toBe(true)
    expect(hostAllowed('LOCALHOST', local)).toBe(true)
    expect(hostAllowed(new URL('http://[::1]:8787/api').hostname, local)).toBe(true)
    expect(hostAllowed('evil.example', local)).toBe(false)
    expect(hostAllowed('localhost.evil.example', local)).toBe(false)
    expect(hostAllowed('anything.example', null)).toBe(true)
  })
})

describe('rate limiter', () => {
  it('counts failures separately from attempts, and forgets them on success', () => {
    const limiter = new RateLimiter()
    try {
      for (let i = 0; i < 3; i++) {
        limiter.guard('k', 3) // not yet blocked
        limiter.strike('k', 60_000)
      }
      expect(() => limiter.guard('k', 3)).toThrow(/Too many requests/)
      limiter.guard('other', 3)
      limiter.reset('k')
      limiter.guard('k', 3)

      // The plain attempt counter still works as before.
      for (let i = 0; i < 2; i++) limiter.check('attempts', 2, 60_000)
      expect(() => limiter.check('attempts', 2, 60_000)).toThrow(/Too many requests/)
    } finally {
      limiter.close()
    }
  })
})

describe('passwords', () => {
  it('accepts the right password and nothing else', async () => {
    const stored = await hashPassword('correct horse battery')
    expect(await verifyPassword('correct horse battery', stored)).toBe(true)
    expect(await verifyPassword('correct horse batterx', stored)).toBe(false)
    expect(await verifyPassword('correct horse battery', null)).toBe(false)
    expect(await verifyPassword('correct horse battery', 'not-a-hash')).toBe(false)
  })

  it('takes as long to reject an unknown account as a wrong password', async () => {
    const stored = await hashPassword('correct horse battery')
    const median = async (run: () => Promise<unknown>) => {
      const times: number[] = []
      for (let i = 0; i < 5; i++) {
        const t = performance.now()
        await run()
        times.push(performance.now() - t)
      }
      return times.sort((a, b) => a - b)[2]
    }
    const wrongPassword = await median(() => verifyPassword('a guess', stored))
    const noSuchAccount = await median(() => verifyPassword('a guess', null))
    // Without the decoy the second is a thousand times quicker than the first.
    expect(noSuchAccount).toBeGreaterThan(wrongPassword * 0.5)
    expect(noSuchAccount).toBeLessThan(wrongPassword * 2)
  })
})

describe('the operations login', () => {
  let db: Db
  let bus: Bus
  let ex: Exchange
  const admin = { email: 'ops@example.test', password: 'a long enough secret' }
  const row = async () => (await db.query('SELECT id, role, password_hash, is_guest FROM users WHERE email = $1', [admin.email]))[0]
  const sessions = async (userId: string) => (await db.query('SELECT COUNT(*) AS n FROM sessions WHERE user_id = $1', [userId]))[0].n

  beforeAll(async () => {
    db = await freshDb()
    bus = new Bus()
    ex = new Exchange(db, testCtx().clock, testConfig(), bus)
  })
  afterAll(async () => {
    bus.close()
    await db.close()
  })

  it('ends the sessions of an account it takes over', async () => {
    // Somebody registers the operations address before the operator configures it, and stays signed in.
    const squatter = await db.tx((tx) =>
      createUser(tx, { email: admin.email, displayName: 'Not Ops', passwordHash: null, isGuest: true }),
    )
    await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [squatter.id, await hashPassword('the squatter knows this')])
    const token = await createSession(db, squatter.id)
    expect((await sessionUser(db, token))?.role).toBe('investor')

    expect(await ensureAdmin(ex, admin)).toBe('promoted')
    const after = await row()
    expect(after).toMatchObject({ id: squatter.id, role: 'admin', is_guest: false })
    // The old session is gone and the old password no longer opens the account.
    expect(await sessionUser(db, token)).toBeNull()
    expect(await sessions(squatter.id)).toBe(0)
    expect(await verifyPassword('the squatter knows this', after.password_hash)).toBe(false)
    expect(await verifyPassword(admin.password, after.password_hash)).toBe(true)
  })

  it('leaves a login that is already right alone, sessions included', async () => {
    const before = await row()
    const token = await createSession(db, before.id)
    expect(await ensureAdmin(ex, admin)).toBe('unchanged')
    expect((await row()).password_hash).toBe(before.password_hash)
    expect((await sessionUser(db, token))?.role).toBe('admin')
  })

  it('ends sessions when the configured password changes', async () => {
    const { id } = await row()
    expect(await sessions(id)).toBe(1)
    expect(await ensureAdmin(ex, { ...admin, password: 'a different long secret' })).toBe('password_changed')
    expect(await sessions(id)).toBe(0)
    expect(await verifyPassword('a different long secret', (await row()).password_hash)).toBe(true)
  })

  it('creates the login when nobody has that address', async () => {
    expect(await ensureAdmin(ex, { email: 'second-ops@example.test', password: 'another long secret' })).toBe('created')
    const created = (await db.query(`SELECT role, display_name FROM users WHERE email = 'second-ops@example.test'`))[0]
    expect(created).toEqual({ role: 'admin', display_name: 'Operations' })
  })
})
