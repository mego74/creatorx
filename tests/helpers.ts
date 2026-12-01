import { testConfig } from '../server/config'
import { openDb, type Db, type Tx } from '../server/db'
import { migrate } from '../server/db/schema'
import { Effects, type EngineCtx } from '../server/domain/context'
import { ensureSystemAccounts } from '../server/domain/ledger'
import { reconcile } from '../server/domain/reconcile'
import { createUser, depositPaper, type Role } from '../server/domain/users'
import { authorizeCollection, claimChannel, decideChannel, decideRevenue, signAgreement, submitRevenue } from '../server/domain/verification'
import { newId } from '../server/ids'
import { ManualClock } from '../server/lib/clock'

export const T0 = new Date('2026-01-15T12:00:00.000Z')

/** A fresh in-memory Postgres with the full schema. */
export async function freshDb(): Promise<Db> {
  const db = await openDb({ dataDir: ':memory:' })
  await migrate(db)
  await ensureSystemAccounts(db)
  return db
}

export function testCtx(start: Date = T0): EngineCtx & { clock: ManualClock } {
  return { clock: new ManualClock(start), config: testConfig() }
}

export const fx = () => new Effects()

export async function makeUser(db: Db, name: string, cashCents = 0, role: Role = 'investor'): Promise<string> {
  return db.tx(async (tx) => {
    const user = await createUser(tx, { displayName: name, role })
    if (cashCents > 0) await depositPaper(tx, user.id, cashCents, T0)
    return user.id
  })
}

let tickerSeq = 0

export async function makeCreator(db: Db, name = 'Test Creator'): Promise<string> {
  const id = newId('crt')
  await db.query(`INSERT INTO creators (id, slug, name, handle, category) VALUES ($1, $2, $3, $4, 'test')`, [
    id,
    `slug-${id}`,
    name,
    '@test',
  ])
  return id
}

/** Tickers are capital letters only, so number them in base 26. */
export function nextTicker(): string {
  let n = ++tickerSeq
  let s = ''
  for (let i = 0; i < 4; i++) {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26)
  }
  return s
}

/**
 * A security that is already trading, with its shares handed straight to the
 * given holders (cost basis: the offer price). Used where a test is about
 * trading or payouts rather than the offering that precedes them.
 */
export async function makeSecurity(
  db: Db,
  opts: {
    holders: Record<string, number>
    totalShares?: number
    revenueShareBps?: number
    termMonths?: number
    offerPriceCents?: number
    startPeriod?: string
    endPeriod?: string
    eligible?: string[]
  },
): Promise<{ id: string; ticker: string; creatorId: string }> {
  const ticker = nextTicker()
  const n = tickerSeq
  const creatorId = newId('crt')
  const id = newId('sec')
  const issued = Object.values(opts.holders).reduce((a, b) => a + b, 0)
  const price = opts.offerPriceCents ?? 1000
  await db.tx(async (tx) => {
    await tx.query(
      `INSERT INTO creators (id, slug, name, handle, category) VALUES ($1, $2, $3, $4, 'test')`,
      [creatorId, `creator-${n}-${creatorId}`, `Creator ${n}`, `@creator${n}`],
    )
    await tx.query(
      `INSERT INTO securities (id, creator_id, ticker, revenue_share_bps, term_months, eligible_sources, total_shares,
                               issued_shares, status, offer_price_cents, start_period, end_period, last_price_cents,
                               prev_close_cents, listed_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, 'trading', $9, $10, $11, $9, $9, $12)`,
      [
        id,
        creatorId,
        ticker,
        opts.revenueShareBps ?? 1000,
        opts.termMonths ?? 60,
        JSON.stringify(opts.eligible ?? ['ads', 'sponsors', 'merch', 'memberships']),
        opts.totalShares ?? issued,
        issued,
        price,
        opts.startPeriod ?? '2026-01',
        opts.endPeriod ?? '2030-12',
        T0,
      ],
    )
    for (const [userId, quantity] of Object.entries(opts.holders)) {
      await tx.query(
        `INSERT INTO positions (user_id, security_id, quantity, cost_basis_cents) VALUES ($1, $2, $3, $4)`,
        [userId, id, quantity, quantity * price],
      )
    }
  })
  return { id, ticker, creatorId }
}

/** Every invariant that must hold for the books to be right, as a list of violations. */
export async function bookViolations(db: Db): Promise<string[]> {
  const result = await reconcile(db)
  return result.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`)
}

export async function cashOf(db: Db, userId: string): Promise<{ balance: number; held: number }> {
  const row = (await db.query('SELECT balance_cents, held_cents FROM accounts WHERE id = $1', [`user:${userId}:cash`]))[0]
  return { balance: row.balance_cents, held: row.held_cents }
}

export async function positionOf(
  db: Db,
  userId: string,
  securityId: string,
): Promise<{ quantity: number; reserved: number; cost: number; realized: number; income: number }> {
  const row = (
    await db.query('SELECT * FROM positions WHERE user_id = $1 AND security_id = $2', [userId, securityId])
  )[0]
  return {
    quantity: row?.quantity ?? 0,
    reserved: row?.reserved ?? 0,
    cost: row?.cost_basis_cents ?? 0,
    realized: row?.realized_pnl_cents ?? 0,
    income: row?.income_cents ?? 0,
  }
}

/**
 * Take an invented creator's application through all four checks, with a member
 * of staff confirming the two that staff confirm. For tests that need a listing
 * approved and are not about the checks themselves.
 */
export async function passSimulatedChecks(tx: Tx, ctx: EngineCtx, a: { offeringId: string; owner: string }, staffId: string | null = null): Promise<void> {
  await claimChannel(tx, ctx, a.offeringId, a.owner)
  await decideChannel(tx, ctx, a.offeringId, staffId, { verified: true, method: 'staff' })
  await submitRevenue(tx, ctx, a.offeringId, a.owner, { evidence: '' })
  await decideRevenue(tx, ctx, a.offeringId, staffId, { verified: true, method: 'documents' })
  await signAgreement(tx, ctx, a.offeringId, a.owner, { name: 'Test Creator', accept: true, ip: null })
  await authorizeCollection(tx, ctx, a.offeringId, a.owner, 'payout_routing')
}
