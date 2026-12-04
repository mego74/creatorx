/**
 * The waiting list: people who left an address on the first page so they can be
 * told when they can list (creators) or invest for real (investors).
 *
 * Addresses are taken as typed. Nothing confirms them, so the list is a set of
 * leads for staff to write to, not a set of accounts.
 */
import type { WaitlistEntry, WaitlistRole, WaitlistView } from '../../shared/types'
import type { Queryable } from '../db'

export interface WaitlistSignup {
  role: WaitlistRole
  email: string
  name?: string
  channel?: string
}

/** Add someone, once per address and role. Says whether they were new; callers must not tell the visitor. */
export async function joinWaitlist(q: Queryable, input: WaitlistSignup): Promise<{ added: boolean }> {
  const rows = await q.query(
    `INSERT INTO waitlist (role, email, name, channel) VALUES ($1, $2, $3, $4)
     ON CONFLICT (email, role) DO NOTHING RETURNING id`,
    [input.role, input.email.trim().toLowerCase(), (input.name ?? '').trim(), (input.channel ?? '').trim()],
  )
  return { added: rows.length > 0 }
}

const toEntry = (r: { role: WaitlistRole; email: string; name: string; channel: string; created_at: Date }): WaitlistEntry => ({
  role: r.role,
  email: r.email,
  name: r.name,
  channel: r.channel,
  joinedAt: new Date(r.created_at).toISOString(),
})

/** Counts for everyone who may see the operations desk; the addresses only when `readable`. */
export async function loadWaitlist(q: Queryable, readable: boolean, limit = 50): Promise<WaitlistView> {
  const counts = await q.query<{ role: WaitlistRole; n: number }>(`SELECT role, COUNT(*)::int AS n FROM waitlist GROUP BY role`)
  const of = (role: WaitlistRole) => counts.find((c) => c.role === role)?.n ?? 0
  const entries = readable
    ? (await q.query<Parameters<typeof toEntry>[0]>(`SELECT role, email, name, channel, created_at FROM waitlist ORDER BY id DESC LIMIT $1`, [limit])).map(toEntry)
    : []
  return { creators: of('creator'), investors: of('investor'), readable, entries }
}

/**
 * One spreadsheet cell. Quoted when it has to be, and a value that a spreadsheet
 * would run as a formula (it starts with = + - or @) is made plain text first:
 * these are strings typed by strangers, opened by staff.
 */
function cell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

/** The whole list, oldest first, as a CSV file. */
export async function waitlistCsv(q: Queryable): Promise<string> {
  const rows = await q.query<Parameters<typeof toEntry>[0]>(`SELECT role, email, name, channel, created_at FROM waitlist ORDER BY id`)
  const lines = [
    'joined,role,email,name,channel',
    ...rows.map(toEntry).map((e) => [e.joinedAt, e.role, e.email, e.name, e.channel].map(cell).join(',')),
  ]
  return lines.join('\r\n') + '\r\n'
}
