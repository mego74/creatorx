/** Passwords (scrypt) and server-side sessions. The cookie holds a random token; the database holds only its hash. */
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { maybeOne, type Queryable } from '../db'
import { createUser, type User } from '../domain/users'
import type { Exchange } from '../exchange'

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>

const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 }
const KEY_LENGTH = 64

export const SESSION_COOKIE = 'cx_session'
export const SESSION_DAYS = 30

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await scryptAsync(password, salt, KEY_LENGTH, SCRYPT)
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${key.toString('base64url')}`
}

async function matches(password: string, stored: string): Promise<boolean> {
  const [scheme, N, r, p, salt, key] = stored.split('$')
  if (scheme !== 'scrypt' || !salt || !key) return false
  const expected = Buffer.from(key, 'base64url')
  const actual = await scryptAsync(password, Buffer.from(salt, 'base64url'), expected.length, {
    N: Number(N),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT.maxmem,
  })
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

let decoy: Promise<string> | null = null

/**
 * Check a password against a stored hash. With nothing to check against (no
 * such account, or one without a password) it still does the same amount of
 * work against a throwaway hash, so how long a sign-in takes does not reveal
 * which email addresses have accounts.
 */
export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (!stored) {
    decoy ??= hashPassword(randomBytes(24).toString('base64url'))
    await matches(password, await decoy)
    return false
  }
  return matches(password, stored)
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('base64url')

export async function createSession(q: Queryable, userId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url')
  await q.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))`,
    [hashToken(token), userId, SESSION_DAYS],
  )
  return token
}

export async function sessionUser(q: Queryable, token: string): Promise<User | null> {
  const row = await maybeOne(
    q,
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  )
  if (!row || row.role === 'bot') return null
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    isGuest: row.is_guest,
    createdAt: row.created_at,
  }
}

export async function destroySession(q: Queryable, token: string): Promise<void> {
  await q.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)])
}

export async function pruneSessions(q: Queryable): Promise<void> {
  await q.query('DELETE FROM sessions WHERE expires_at <= now()')
}

export type AdminBootstrap = 'created' | 'promoted' | 'password_changed' | 'unchanged'

/**
 * Make sure the configured operations login exists and works.
 *
 * Anyone can register any email address, so an account with the operations
 * address may already exist and belong to somebody else. When it is taken over
 * (made an admin, given the configured password) every session it had is ended:
 * whoever was signed in to it does not ride along into the operations console.
 */
export async function ensureAdmin(
  ex: Pick<Exchange, 'db' | 'exec'>,
  admin: { email: string; password: string },
): Promise<AdminBootstrap> {
  const current = await maybeOne<{ role: string; password_hash: string | null }>(
    ex.db,
    'SELECT role, password_hash FROM users WHERE email = $1',
    [admin.email],
  )
  // Already exactly this login: leave it, and its sessions, alone.
  if (current?.role === 'admin' && current.password_hash && (await matches(admin.password, current.password_hash))) {
    return 'unchanged'
  }
  const passwordHash = await hashPassword(admin.password)
  return ex.exec(async (tx) => {
    const row = await maybeOne<{ id: string; role: string }>(tx, 'SELECT id, role FROM users WHERE email = $1 FOR UPDATE', [
      admin.email,
    ])
    if (!row) {
      await createUser(tx, { email: admin.email, displayName: 'Operations', passwordHash, role: 'admin' })
      return 'created'
    }
    await tx.query(`UPDATE users SET role = 'admin', password_hash = $2, is_guest = FALSE WHERE id = $1`, [row.id, passwordHash])
    await tx.query('DELETE FROM sessions WHERE user_id = $1', [row.id])
    return row.role === 'admin' ? 'password_changed' : 'promoted'
  })
}
