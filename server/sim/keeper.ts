/**
 * Keeps the demo worth visiting.
 *
 * The invented market is finite: every share has a term, nothing new lists
 * after the first few months, and on a fast clock the last term ends within
 * hours of viewing. So a demo world is replaced once it is old and the room is
 * empty, and at once if it has almost nothing left to trade. A new world is
 * the same eighteen creators with their history rebuilt up to today; play
 * accounts from the old one go with it.
 */
import { DAY_MS } from '../../shared/time'
import type { Platform, World } from '../platform'
import { getState } from './calendar'

export interface WorldState {
  /** Market months since this world began. */
  ageMonths: number
  /** Creators whose shares are still trading. */
  trading: number
  /** How long nobody has been connected, in real milliseconds; 0 while somebody is. */
  emptyForMs: number
}

export interface WorldPolicy {
  maxMonths: number
  minTrading: number
  /** How long the room must be empty before an old world is replaced. A page change is not leaving. */
  idleMs: number
}

export function worldVerdict(w: WorldState, policy: WorldPolicy): 'keep' | 'rebuild' {
  if (w.trading < policy.minTrading) return 'rebuild'
  return w.ageMonths >= policy.maxMonths && w.emptyForMs >= policy.idleMs ? 'rebuild' : 'keep'
}

const MONTH_MS = 30.4375 * DAY_MS

export async function measureWorld(p: Platform, realNow: number = Date.now()): Promise<WorldState> {
  const world = (await getState<World>(p.db, 'world')) ?? p.world
  const rows = await p.db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM securities WHERE status = 'trading'`)
  return {
    ageMonths: (p.clock.now().getTime() - new Date(world.startedAt).getTime()) / MONTH_MS,
    trading: Number(rows[0].n),
    emptyForMs: p.emptyFor(realNow),
  }
}
