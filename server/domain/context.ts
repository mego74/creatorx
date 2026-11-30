import type { Config } from '../config'
import { maybeOne, type Queryable, type Tx } from '../db'
import type { Clock } from '../lib/clock'
import type { Role } from './users'

/** What every domain command needs: the business clock and the fee schedule. */
export interface EngineCtx {
  clock: Clock
  config: Pick<Config, 'takerFeeBps' | 'placementFeeBps' | 'marketCollarBps'>
}

export interface TradePrint {
  securityId: string
  ticker: string
  priceCents: number
  quantity: number
  takerSide: 'buy' | 'sell'
  simTime: Date
}

export interface Notification {
  userId: string
  type: string
  title: string
  body: string
  data: Record<string, unknown>
  simTime: Date
}

export interface MarketEvent {
  type: string
  creatorId?: string | null
  securityId?: string | null
  ticker?: string | null
  title: string
  body: string
  data?: Record<string, unknown>
  simTime: Date
}

/**
 * Side effects of a command, collected while its transaction runs and only
 * broadcast after it commits — so nobody is ever told about something that
 * was rolled back.
 */
export class Effects {
  trades: TradePrint[] = []
  /** Ids of securities whose book changed. */
  books = new Set<string>()
  /** Last traded price by ticker. */
  prices = new Map<string, number>()
  /** Users whose cash, holdings or orders changed. */
  users = new Set<string>()
  /** Offerings whose progress or status changed. */
  offerings = new Set<string>()
  notifications: Notification[] = []
  events: MarketEvent[] = []
  /** Something structural changed (listing, month close): clients should refetch the market. */
  marketChanged = false
}

const roles = new Map<string, Role>()

export async function roleOf(q: Queryable, userId: string): Promise<Role> {
  const hit = roles.get(userId)
  if (hit) return hit
  const row = await maybeOne<{ role: Role }>(q, 'SELECT role FROM users WHERE id = $1', [userId])
  if (!row) throw new Error(`unknown user ${userId}`)
  roles.set(userId, row.role)
  return row.role
}

export const isBot = async (q: Queryable, userId: string): Promise<boolean> => (await roleOf(q, userId)) === 'bot'

/** Record a notification for a person. Bots are not notified. */
export async function notify(tx: Tx, fx: Effects, n: Notification): Promise<void> {
  if (await isBot(tx, n.userId)) return
  await tx.query(
    `INSERT INTO notifications (user_id, type, title, body, data, sim_time) VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
    [n.userId, n.type, n.title, n.body, JSON.stringify(n.data), n.simTime],
  )
  fx.notifications.push(n)
  fx.users.add(n.userId)
}

export async function recordEvent(tx: Tx, fx: Effects, e: MarketEvent): Promise<void> {
  await tx.query(
    `INSERT INTO market_events (type, creator_id, security_id, title, body, data, sim_time)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [e.type, e.creatorId ?? null, e.securityId ?? null, e.title, e.body, JSON.stringify(e.data ?? {}), e.simTime],
  )
  fx.events.push(e)
}
