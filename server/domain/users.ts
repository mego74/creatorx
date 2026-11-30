import { maybeOne, one, type Queryable, type Tx } from '../db'
import { fail } from '../errors'
import { newId } from '../ids'
import { ACCT, ensureAccount, postEntry } from './ledger'

export type Role = 'investor' | 'admin' | 'bot'

export interface User {
  id: string
  email: string | null
  displayName: string
  role: Role
  isGuest: boolean
  createdAt: Date
}

const toUser = (r: any): User => ({
  id: r.id,
  email: r.email,
  displayName: r.display_name,
  role: r.role,
  isGuest: r.is_guest,
  createdAt: r.created_at,
})

export async function createUser(
  tx: Tx,
  input: {
    id?: string
    email?: string | null
    displayName: string
    passwordHash?: string | null
    role?: Role
    isGuest?: boolean
  },
): Promise<User> {
  const email = input.email ? input.email.trim().toLowerCase() : null
  if (email) {
    const taken = await maybeOne(tx, 'SELECT 1 FROM users WHERE email = $1', [email])
    if (taken) throw fail.conflict('EMAIL_TAKEN', 'An account with that email already exists.')
  }
  const row = await one(
    tx,
    `INSERT INTO users (id, email, display_name, password_hash, role, is_guest)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [
      input.id ?? newId('usr'),
      email,
      input.displayName.trim(),
      input.passwordHash ?? null,
      input.role ?? 'investor',
      input.isGuest ?? false,
    ],
  )
  await ensureAccount(tx, ACCT.cash(row.id), 'user_cash', { ownerUserId: row.id })
  return toUser(row)
}

export async function getUser(q: Queryable, id: string): Promise<User | null> {
  const row = await maybeOne(q, 'SELECT * FROM users WHERE id = $1', [id])
  return row ? toUser(row) : null
}

/** Credit paper money. The other side of the entry is the `world:paper_deposits` account. */
export async function depositPaper(
  tx: Tx,
  userId: string,
  cents: number,
  simTime: Date,
  opts: { memo?: string; idempotencyKey?: string } = {},
): Promise<void> {
  if (!Number.isSafeInteger(cents) || cents <= 0) throw fail.invalid('Deposit amount must be positive.')
  await postEntry(tx, {
    kind: 'deposit',
    memo: opts.memo ?? 'Paper money deposit',
    refType: 'user',
    refId: userId,
    idempotencyKey: opts.idempotencyKey,
    simTime,
    lines: [
      { accountId: ACCT.paperDeposits, amountCents: -cents },
      { accountId: ACCT.cash(userId), amountCents: cents },
    ],
  })
}
