/**
 * Invitations. Early on, the creators worth listing are the ones staff have
 * gone out and recruited. Staff hand each of them a code; with the Studio set
 * to invitation-only, a code is the only way to apply. Each works once.
 */
import { randomBytes } from 'node:crypto'
import type { InviteView } from '../../shared/types'
import { maybeOne, type Queryable, type Tx } from '../db'
import { fail } from '../errors'

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // no 0/O or 1/I to misread
const block = (): string => [...randomBytes(4)].map((b) => ALPHABET[b % ALPHABET.length]).join('')

/** Codes are stored upper-case; people type them any way they like. */
export const normalizeInvite = (code: string): string => code.trim().toUpperCase()

export async function createInvite(tx: Tx, staffId: string, note: string): Promise<{ code: string }> {
  const code = `CX-${block()}-${block()}`
  await tx.query('INSERT INTO creator_invites (code, note, created_by) VALUES ($1, $2, $3)', [code, note.trim().slice(0, 200), staffId])
  return { code }
}

export async function revokeInvite(tx: Tx, code: string): Promise<void> {
  const rows = await tx.query(
    'UPDATE creator_invites SET revoked_at = now() WHERE code = $1 AND used_at IS NULL AND revoked_at IS NULL RETURNING code',
    [normalizeInvite(code)],
  )
  if (rows.length === 0) throw fail.conflict('INVALID_INVITE', 'That invitation has already been used or withdrawn.')
}

/** Check that a code can still be used, and lock it until this application has gone through. */
export async function claimInvite(tx: Tx, code: string): Promise<string> {
  const row = await maybeOne(tx, 'SELECT code FROM creator_invites WHERE code = $1 AND used_at IS NULL AND revoked_at IS NULL FOR UPDATE', [
    normalizeInvite(code),
  ])
  if (!row) throw fail.conflict('INVALID_INVITE', 'That invitation code is not valid, or has already been used.')
  return row.code
}

export async function redeemInvite(tx: Tx, code: string, userId: string, offeringId: string): Promise<void> {
  await tx.query('UPDATE creator_invites SET used_by = $2, used_at = now(), offering_id = $3 WHERE code = $1', [code, userId, offeringId])
}

export async function listInvites(q: Queryable, limit = 60): Promise<InviteView[]> {
  const rows = await q.query(
    `SELECT i.code, i.note, i.created_at, i.used_at, i.revoked_at, u.display_name AS used_by, s.ticker
     FROM creator_invites i LEFT JOIN users u ON u.id = i.used_by
     LEFT JOIN offerings o ON o.id = i.offering_id LEFT JOIN securities s ON s.id = o.security_id
     ORDER BY i.created_at DESC, i.code LIMIT $1`,
    [limit],
  )
  return rows.map((r) => ({
    code: r.code,
    note: r.note,
    status: r.used_at ? 'used' : r.revoked_at ? 'revoked' : 'open',
    createdAt: (r.created_at as Date).toISOString(),
    usedBy: r.used_by ?? null,
    ticker: r.ticker ?? null,
  }))
}
