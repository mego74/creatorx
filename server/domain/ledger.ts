/**
 * The ledger. Money only ever moves by posting a journal entry whose lines sum
 * to zero, inside the caller's transaction. Positive amounts increase an
 * account, negative amounts decrease it.
 *
 * Money enters the system from the `world:*` accounts (which run negative), so
 * the sum of every balance is always exactly zero — the reconciler checks it.
 */
import { assertInt } from '../../shared/money'
import { insertMany, maybeOne, one, type Queryable, type Tx } from '../db'
import { fail } from '../errors'
import { newId } from '../ids'

export type AccountType =
  | 'user_cash'
  | 'platform_fees'
  | 'world'
  | 'creator_proceeds'
  | 'creator_earnings'
  | 'escrow'

/** Account ids are derived, so no lookup is ever needed to find one. */
export const ACCT = {
  fees: 'platform:fees',
  paperDeposits: 'world:paper_deposits',
  creatorRevenue: 'world:creator_revenue',
  cash: (userId: string) => `user:${userId}:cash`,
  escrow: (offeringId: string) => `offering:${offeringId}:escrow`,
  proceeds: (creatorId: string) => `creator:${creatorId}:proceeds`,
  earnings: (creatorId: string) => `creator:${creatorId}:earnings`,
} as const

export async function ensureAccount(
  q: Queryable,
  id: string,
  type: AccountType,
  opts: { ownerUserId?: string; allowNegative?: boolean } = {},
): Promise<void> {
  await q.query(
    `INSERT INTO accounts (id, type, owner_user_id, allow_negative) VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO NOTHING`,
    [id, type, opts.ownerUserId ?? null, opts.allowNegative ?? false],
  )
}

export async function ensureSystemAccounts(q: Queryable): Promise<void> {
  await ensureAccount(q, ACCT.fees, 'platform_fees')
  await ensureAccount(q, ACCT.paperDeposits, 'world', { allowNegative: true })
  await ensureAccount(q, ACCT.creatorRevenue, 'world', { allowNegative: true })
}

export interface Line {
  accountId: string
  amountCents: number
}

export interface EntryInput {
  kind: string
  memo?: string
  refType?: string
  refId?: string
  /** Posting the same key twice is a no-op that returns the first entry. */
  idempotencyKey?: string
  simTime: Date
  lines: Line[]
}

export interface Posted {
  seq: number
  id: string
  replayed: boolean
}

export async function postEntry(tx: Tx, input: EntryInput): Promise<Posted> {
  const merged = new Map<string, number>()
  for (const l of input.lines) {
    assertInt(l.amountCents, 'amountCents')
    merged.set(l.accountId, (merged.get(l.accountId) ?? 0) + l.amountCents)
  }
  // Sorted so concurrent postings always lock accounts in the same order.
  const lines = [...merged].filter(([, amount]) => amount !== 0).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const total = lines.reduce((s, [, amount]) => s + amount, 0)
  if (total !== 0) throw new Error(`unbalanced journal entry "${input.kind}": off by ${total} cents`)
  if (lines.length < 2) throw new Error(`journal entry "${input.kind}" needs at least two non-zero lines`)

  if (input.idempotencyKey) {
    const prior = await maybeOne<{ seq: number; id: string }>(
      tx,
      'SELECT seq, id FROM journal_entries WHERE idempotency_key = $1',
      [input.idempotencyKey],
    )
    if (prior) return { ...prior, replayed: true }
  }

  const ids = lines.map(([id]) => id)
  const accounts = await tx.query<{
    id: string
    balance_cents: number
    held_cents: number
    allow_negative: boolean
    type: AccountType
  }>(
    `SELECT id, balance_cents, held_cents, allow_negative, type FROM accounts
     WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
    [ids],
  )
  const byId = new Map(accounts.map((a) => [a.id, a]))

  const next: [string, number][] = []
  for (const [id, amount] of lines) {
    const acct = byId.get(id)
    if (!acct) throw new Error(`journal entry "${input.kind}" references unknown account ${id}`)
    const balance = acct.balance_cents + amount
    if (!acct.allow_negative && balance - acct.held_cents < 0) {
      if (acct.type === 'user_cash') throw fail.insufficientFunds()
      throw new Error(`journal entry "${input.kind}" would overdraw ${id}`)
    }
    next.push([id, balance])
  }

  const entry = await one<{ seq: number; id: string }>(
    tx,
    `INSERT INTO journal_entries (id, kind, memo, ref_type, ref_id, idempotency_key, sim_time)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING seq, id`,
    [
      newId('je'),
      input.kind,
      input.memo ?? '',
      input.refType ?? null,
      input.refId ?? null,
      input.idempotencyKey ?? null,
      input.simTime,
    ],
  )

  await insertMany(
    tx,
    'journal_lines',
    ['entry_seq', 'account_id', 'amount_cents', 'balance_after_cents'],
    lines.map(([id, amount], i) => [entry.seq, id, amount, next[i][1]]),
  )

  for (let i = 0; i < next.length; i += 5000) {
    const params: unknown[] = []
    const values = next
      .slice(i, i + 5000)
      .map(([id, balance]) => `($${params.push(id)}::text, $${params.push(balance)}::bigint)`)
    await tx.query(
      `UPDATE accounts a SET balance_cents = v.balance
       FROM (VALUES ${values.join(', ')}) AS v(id, balance) WHERE a.id = v.id`,
      params,
    )
  }

  return { ...entry, replayed: false }
}

/** Reserve spendable cash (an open buy order). Fails if the cash is not there. */
export async function placeHold(tx: Tx, accountId: string, cents: number): Promise<void> {
  assertInt(cents, 'hold')
  if (cents <= 0) throw new Error('a hold must be positive')
  const rows = await tx.query(
    `UPDATE accounts SET held_cents = held_cents + $2
     WHERE id = $1 AND balance_cents - held_cents >= $2 RETURNING id`,
    [accountId, cents],
  )
  if (rows.length === 0) throw fail.insufficientFunds()
}

export async function releaseHold(tx: Tx, accountId: string, cents: number): Promise<void> {
  assertInt(cents, 'release')
  if (cents < 0) throw new Error('a release must not be negative')
  if (cents === 0) return
  await tx.query('UPDATE accounts SET held_cents = held_cents - $2 WHERE id = $1', [accountId, cents])
}

export interface Balance {
  balanceCents: number
  heldCents: number
  availableCents: number
}

export async function getBalance(q: Queryable, accountId: string): Promise<Balance> {
  const row = await maybeOne<{ balance_cents: number; held_cents: number }>(
    q,
    'SELECT balance_cents, held_cents FROM accounts WHERE id = $1',
    [accountId],
  )
  const balanceCents = row?.balance_cents ?? 0
  const heldCents = row?.held_cents ?? 0
  return { balanceCents, heldCents, availableCents: balanceCents - heldCents }
}

export interface StatementLine {
  lineId: number
  entryId: string
  kind: string
  memo: string
  amountCents: number
  balanceAfterCents: number
  simTime: Date
}

export async function statement(q: Queryable, accountId: string, limit = 50): Promise<StatementLine[]> {
  const rows = await q.query(
    `SELECT l.id, e.id AS entry_id, e.kind, e.memo, l.amount_cents, l.balance_after_cents, e.sim_time
     FROM journal_lines l JOIN journal_entries e ON e.seq = l.entry_seq
     WHERE l.account_id = $1 ORDER BY l.id DESC LIMIT $2`,
    [accountId, limit],
  )
  return rows.map((r) => ({
    lineId: r.id,
    entryId: r.entry_id,
    kind: r.kind,
    memo: r.memo,
    amountCents: r.amount_cents,
    balanceAfterCents: r.balance_after_cents,
    simTime: r.sim_time,
  }))
}
