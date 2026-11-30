/** Loads a security's fundamentals, runs the shared valuation model, and stores the result. */
import type { StoredValuationView } from '../../shared/types'
import { monthsBetween } from '../../shared/time'
import {
  normalizeMix,
  scoreCreator,
  SOURCES,
  valueShare,
  type Source,
  type SourceMix,
  type Valuation,
} from '../../shared/valuation'
import { maybeOne, type Queryable, type Row } from '../db'

export type StoredValuation = StoredValuationView

export interface Fundamentals {
  reports: Row[]
  /** Monthly eligible revenue, oldest first. */
  history: number[]
  mix: SourceMix
  lastPeriod: string
}

/** A creator's reported revenue, restricted to the income sources a contract shares. */
export async function loadFundamentals(
  q: Queryable,
  creatorId: string,
  eligible: readonly Source[],
): Promise<Fundamentals | null> {
  const reports = await q.query('SELECT * FROM revenue_reports WHERE creator_id = $1 ORDER BY period DESC LIMIT 36', [
    creatorId,
  ])
  if (reports.length === 0) return null
  reports.reverse()
  const history = reports.map((r) => eligible.reduce((a, s) => a + (r[`${s}_cents`] as number), 0))
  const recent = reports.slice(-6)
  const raw: Partial<SourceMix> = {}
  for (const s of SOURCES) raw[s] = recent.reduce((a, r) => a + (r[`${s}_cents`] as number), 0)
  return { reports, history, mix: normalizeMix(raw, eligible), lastPeriod: reports[reports.length - 1].period }
}

/** The model's value today of an entire revenue-share contract (all shares together). */
export async function contractFairValue(
  q: Queryable,
  creatorId: string,
  terms: { eligible: readonly Source[]; revenueShareBps: number; termMonths: number },
): Promise<{ valuation: Valuation; fundamentals: Fundamentals } | null> {
  const f = await loadFundamentals(q, creatorId, terms.eligible)
  if (!f) return null
  const valuation = valueShare({
    eligibleHistory: f.history,
    lastPeriod: f.lastPeriod,
    mix: f.mix,
    revenueShareBps: terms.revenueShareBps,
    totalShares: 1,
    remainingMonths: terms.termMonths,
  })
  return { valuation, fundamentals: f }
}

export async function refreshValuation(q: Queryable, securityId: string): Promise<StoredValuation | null> {
  const sec = await maybeOne(q, 'SELECT * FROM securities WHERE id = $1', [securityId])
  if (!sec || sec.status === 'matured' || sec.status === 'cancelled') return null
  const f = await loadFundamentals(q, sec.creator_id, sec.eligible_sources as Source[])
  if (!f) return null

  // Before listing the whole term is ahead; after, the unpaid periods that remain.
  const remainingMonths =
    sec.status === 'trading' ? Math.max(0, monthsBetween(f.lastPeriod, sec.end_period)) : (sec.term_months as number)

  const v = valueShare({
    eligibleHistory: f.history,
    lastPeriod: f.lastPeriod,
    mix: f.mix,
    revenueShareBps: sec.revenue_share_bps,
    totalShares: sec.total_shares,
    remainingMonths,
  })
  const recent = f.reports.slice(-6)
  const scores = scoreCreator({
    growthAnnual: v.growthAnnual,
    risk: v.risk,
    engagementBps: Math.round(recent.reduce((a, r) => a + (r.engagement_bps as number), 0) / recent.length),
    uploads: f.reports.map((r) => r.uploads as number),
  })
  const stored: StoredValuation = {
    asOf: f.lastPeriod,
    remainingMonths,
    runRateCents: v.runRateCents,
    growthAnnual: v.growthAnnual,
    discountRate: v.discountRate,
    risk: v.risk,
    scenarios: v.scenarios,
    scores,
    mix: f.mix,
    projectedPerShare: v.projectedPerShare.map((x) => Math.round(x * 10000) / 10000),
  }
  await q.query('UPDATE securities SET fair_value_cents = $2, valuation = $3::jsonb WHERE id = $1', [
    sec.id,
    v.fairValueCents,
    JSON.stringify(stored),
  ])
  return stored
}
