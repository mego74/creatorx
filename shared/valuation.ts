/**
 * The valuation model, shared by the server (fair value, bot quoting) and the
 * browser (the Creator Studio simulator). It is deliberately simple and fully
 * inspectable: a discounted cash-flow of the payouts a share is entitled to.
 *
 *   fair value per share = Σ  E[payout_t] / (1 + r)^(t/12)      t = 1 … months left
 *
 * Money in here is floating-point *estimates* in cents. Nothing in this file
 * ever touches a balance; real payouts are computed in integer cents elsewhere.
 */
import { addMonths, monthIndex } from './time'

export const SOURCES = ['ads', 'sponsors', 'merch', 'memberships'] as const
export type Source = (typeof SOURCES)[number]
export type SourceMix = Record<Source, number>

export const SOURCE_LABEL: Record<Source, string> = {
  ads: 'Ad revenue',
  sponsors: 'Sponsorships',
  merch: 'Merchandise',
  memberships: 'Memberships',
}

/** Typical seasonal shape of creator income, Jan → Dec. Ad rates and merch peak in Q4. */
export const AD_SEASONALITY = [0.86, 0.88, 0.95, 0.98, 1.0, 1.0, 0.97, 0.98, 1.02, 1.07, 1.13, 1.16]
export const MERCH_SEASONALITY = [0.85, 0.85, 0.9, 0.95, 0.95, 0.95, 0.95, 0.95, 1.0, 1.05, 1.3, 1.3]

export const MODEL = {
  priorGrowth: 0.1,
  terminalGrowth: 0.03,
  growthHalfLifeMonths: 18,
  baseDiscount: 0.12,
  volatilityPremium: 0.09,
  concentrationPremium: 0.05,
  platformPremium: 0.04,
  shortTrackPremium: 0.03,
} as const

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

export function seasonalFactor(month: number, mix: SourceMix, strength = 1): number {
  const ad = AD_SEASONALITY[month] - 1
  const merch = MERCH_SEASONALITY[month] - 1
  return 1 + strength * (mix.ads * ad + mix.sponsors * 0.5 * ad + mix.merch * merch)
}

export function normalizeMix(mix: Partial<SourceMix>, eligible: readonly Source[] = SOURCES): SourceMix {
  const out: SourceMix = { ads: 0, sponsors: 0, merch: 0, memberships: 0 }
  let total = 0
  for (const s of eligible) total += Math.max(0, mix[s] ?? 0)
  if (total <= 0) return { ads: 0.25, sponsors: 0.25, merch: 0.25, memberships: 0.25 }
  for (const s of eligible) out[s] = Math.max(0, mix[s] ?? 0) / total
  return out
}

/** Strip the seasonal shape out of a monthly history that ends at `lastPeriod`. */
export function deseasonalize(history: number[], lastPeriod: string, mix: SourceMix): number[] {
  const n = history.length
  return history.map((x, i) => x / seasonalFactor(monthIndex(addMonths(lastPeriod, i - (n - 1))), mix))
}

/**
 * Annual growth implied by recent (deseasonalized) revenue, shrunk toward a
 * prior. The trend is the median of all pairwise slopes (Theil–Sen), so a
 * single viral month, a one-off sponsor or a short slump does not get
 * mistaken for a change in the growth rate.
 */
export function estimateGrowth(deseasonalized: number[]): number {
  const w = deseasonalized.slice(-15)
  const n = w.length
  if (n < 4) return MODEL.priorGrowth
  const ys = w.map((x) => Math.log(Math.max(x, 1)))
  const slopes: number[] = []
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) slopes.push((ys[j] - ys[i]) / (j - i))
  }
  slopes.sort((a, b) => a - b)
  const mid = slopes.length >> 1
  const slope = slopes.length % 2 ? slopes[mid] : (slopes[mid - 1] + slopes[mid]) / 2
  const raw = clamp(Math.exp(12 * slope) - 1, -0.5, 2)
  const weight = Math.min(1, n / 12) * 0.7
  return clamp(weight * raw + (1 - weight) * MODEL.priorGrowth, -0.35, 1.2)
}

export interface RiskProfile {
  /** Standard deviation of month-over-month log changes. */
  volatility: number
  /** 0 = evenly spread across four income sources, 1 = a single source. */
  concentration: number
  /** Share of income a platform can switch off (ads + memberships). */
  platformDependence: number
  trackMonths: number
}

export function riskProfile(deseasonalized: number[], mix: SourceMix): RiskProfile {
  const w = deseasonalized.slice(-13)
  const changes: number[] = []
  for (let i = 1; i < w.length; i++) changes.push(Math.log(Math.max(w[i], 1) / Math.max(w[i - 1], 1)))
  const m = mean(changes)
  const volatility = changes.length > 1 ? Math.sqrt(mean(changes.map((c) => (c - m) ** 2))) : 0.15
  const hhi = SOURCES.reduce((a, s) => a + mix[s] ** 2, 0)
  return {
    volatility,
    concentration: clamp((hhi - 0.25) / 0.75, 0, 1),
    platformDependence: clamp(mix.ads + mix.memberships, 0, 1),
    trackMonths: deseasonalized.length,
  }
}

export function discountRateFor(risk: RiskProfile): number {
  return (
    MODEL.baseDiscount +
    MODEL.volatilityPremium * clamp(risk.volatility / 0.3, 0, 1) +
    MODEL.concentrationPremium * risk.concentration +
    MODEL.platformPremium * risk.platformDependence +
    (risk.trackMonths < 12 ? MODEL.shortTrackPremium : 0)
  )
}

/** Growth fades from today's rate toward a terminal rate with a fixed half-life. */
export function growthAt(monthsAhead: number, growthNow: number): number {
  const fade = Math.pow(0.5, monthsAhead / MODEL.growthHalfLifeMonths)
  return MODEL.terminalGrowth + (growthNow - MODEL.terminalGrowth) * fade
}

/** Expected revenue for each of the next `months` months after `lastPeriod`. */
export function projectRevenue(
  runRate: number,
  growthNow: number,
  months: number,
  lastPeriod: string,
  mix: SourceMix,
): number[] {
  const out: number[] = []
  let level = runRate
  for (let k = 1; k <= months; k++) {
    level *= Math.pow(1 + growthAt(k, growthNow), 1 / 12)
    out.push(level * seasonalFactor(monthIndex(addMonths(lastPeriod, k)), mix))
  }
  return out
}

export function presentValue(flows: number[], annualRate: number): number {
  let pv = 0
  for (let i = 0; i < flows.length; i++) pv += flows[i] / Math.pow(1 + annualRate, (i + 1) / 12)
  return pv
}

/** Annualised internal rate of return of paying `price` for monthly `flows`. */
export function irr(flows: number[], price: number): number | null {
  const total = flows.reduce((a, b) => a + b, 0)
  if (price <= 0 || flows.length === 0 || total <= 0) return null
  let lo = -0.99
  let hi = 50
  if (presentValue(flows, hi) > price) return hi
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2
    if (presentValue(flows, mid) > price) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

export function paybackMonths(flows: number[], price: number): number | null {
  let acc = 0
  for (let i = 0; i < flows.length; i++) {
    acc += flows[i]
    if (acc >= price) return i + 1
  }
  return null
}

export interface ValuationInputs {
  /** Monthly eligible revenue in cents, oldest first, ending at `lastPeriod`. */
  eligibleHistory: number[]
  lastPeriod: string
  /** Income mix of the eligible revenue (fractions summing to 1). */
  mix: SourceMix
  revenueShareBps: number
  /** Authorised shares. One share is entitled to revenueShare / totalShares of eligible revenue. */
  totalShares: number
  remainingMonths: number
}

export interface Valuation {
  fairValueCents: number
  runRateCents: number
  growthAnnual: number
  discountRate: number
  risk: RiskProfile
  /** Expected payout per share for each remaining month, in (fractional) cents. */
  projectedPerShare: number[]
  totalProjectedPerShare: number
  scenarios: { bear: number; base: number; bull: number }
}

export function valueShare(input: ValuationInputs): Valuation {
  const { eligibleHistory, lastPeriod, mix, revenueShareBps, totalShares, remainingMonths } = input
  const flat = deseasonalize(eligibleHistory, lastPeriod, mix)
  const runRate = mean(flat.slice(-3))
  const growthAnnual = estimateGrowth(flat)
  const risk = riskProfile(flat, mix)
  const discountRate = discountRateFor(risk)
  const perShare = revenueShareBps / 10000 / totalShares
  const months = Math.max(0, remainingMonths)

  const value = (g: number, scale: number) => {
    const flows = projectRevenue(runRate * scale, g, months, lastPeriod, mix).map((r) => r * perShare)
    return { flows, pv: presentValue(flows, discountRate) }
  }
  const base = value(growthAnnual, 1)
  const bear = value(growthAnnual - 0.2, 0.9)
  const bull = value(growthAnnual + 0.2, 1.05)

  return {
    fairValueCents: Math.max(0, Math.round(base.pv)),
    runRateCents: Math.round(runRate),
    growthAnnual,
    discountRate,
    risk,
    projectedPerShare: base.flows,
    totalProjectedPerShare: base.flows.reduce((a, b) => a + b, 0),
    scenarios: { bear: Math.round(bear.pv), base: Math.round(base.pv), bull: Math.round(bull.pv) },
  }
}

// ---------------------------------------------------------------- scores ----

export interface Scores {
  growth: number
  stability: number
  diversification: number
  authenticity: number
  consistency: number
  overall: number
  grade: string
}

export function gradeFor(score: number): string {
  if (score >= 84) return 'A+'
  if (score >= 77) return 'A'
  if (score >= 70) return 'A−'
  if (score >= 63) return 'B+'
  if (score >= 56) return 'B'
  if (score >= 49) return 'B−'
  if (score >= 42) return 'C+'
  if (score >= 35) return 'C'
  return 'D'
}

export function scoreCreator(args: {
  growthAnnual: number
  risk: RiskProfile
  /** Engagement in basis points of audience (likes + comments per view). */
  engagementBps: number
  /** Monthly upload counts, oldest first. */
  uploads: number[]
}): Scores {
  const { growthAnnual, risk, engagementBps, uploads } = args
  const growth = clamp((growthAnnual + 0.2) / 1.0, 0, 1) * 100
  const stability = (1 - clamp(risk.volatility / 0.3, 0, 1)) * 100
  const diversification = (1 - risk.concentration) * 100
  const authenticity = clamp((engagementBps - 100) / 700, 0, 1) * 100
  const u = uploads.slice(-12)
  const um = mean(u)
  const cv = um > 0 ? Math.sqrt(mean(u.map((x) => (x - um) ** 2))) / um : 1
  const consistency = (1 - clamp(cv / 0.6, 0, 1)) * 100
  const overall =
    0.3 * growth + 0.25 * stability + 0.15 * diversification + 0.15 * authenticity + 0.15 * consistency
  const r = (x: number) => Math.round(x)
  return {
    growth: r(growth),
    stability: r(stability),
    diversification: r(diversification),
    authenticity: r(authenticity),
    consistency: r(consistency),
    overall: r(overall),
    grade: gradeFor(overall),
  }
}

// ------------------------------------------------------- offering design ----

export interface OfferingDesignInput {
  /** Current monthly revenue from the sources being shared, in cents. */
  monthlyEligibleCents: number
  growthAnnual: number
  mix: SourceMix
  revenueShareBps: number
  termMonths: number
  raiseCents: number
  /** Period before the first paying month. */
  lastPeriod: string
  discountRate?: number
}

export type OfferingVerdict = 'generous' | 'fair' | 'rich' | 'overpriced'

export interface OfferingDesign {
  /** Projected amount paid to investors each month (cents, fractional). */
  pool: number[]
  /** Projected revenue the creator keeps each month. */
  kept: number[]
  totalPoolCents: number
  totalKeptCents: number
  /** What the model thinks the whole offering is worth today. */
  fairValueCents: number
  discountRate: number
  /** Investors' annualised return if the projection holds — the creator's cost of capital. */
  investorIrr: number | null
  /** Total projected payouts ÷ amount raised. */
  multiple: number
  paybackMonths: number | null
  /** Raise ÷ model fair value. Above 1 means the offering is priced above the model. */
  priceToFair: number
  verdict: OfferingVerdict
}

export function designOffering(input: OfferingDesignInput): OfferingDesign {
  const { monthlyEligibleCents, growthAnnual, mix, revenueShareBps, termMonths, raiseCents, lastPeriod } = input
  const base = monthlyEligibleCents / seasonalFactor(monthIndex(lastPeriod), mix)
  const revenue = projectRevenue(base, growthAnnual, termMonths, lastPeriod, mix)
  const share = revenueShareBps / 10000
  const pool = revenue.map((r) => r * share)
  const kept = revenue.map((r) => r * (1 - share))
  const hhi = SOURCES.reduce((a, s) => a + mix[s] ** 2, 0)
  const discountRate =
    input.discountRate ??
    discountRateFor({
      volatility: 0.07,
      concentration: clamp((hhi - 0.25) / 0.75, 0, 1),
      platformDependence: clamp(mix.ads + mix.memberships, 0, 1),
      trackMonths: 12,
    })
  const fairValueCents = presentValue(pool, discountRate)
  const totalPoolCents = pool.reduce((a, b) => a + b, 0)
  const priceToFair = fairValueCents > 0 ? raiseCents / fairValueCents : Infinity
  const verdict: OfferingVerdict =
    priceToFair <= 0.85 ? 'generous' : priceToFair <= 1.05 ? 'fair' : priceToFair <= 1.25 ? 'rich' : 'overpriced'
  return {
    pool,
    kept,
    totalPoolCents,
    totalKeptCents: kept.reduce((a, b) => a + b, 0),
    fairValueCents,
    discountRate,
    investorIrr: irr(pool, raiseCents),
    multiple: raiseCents > 0 ? totalPoolCents / raiseCents : 0,
    paybackMonths: paybackMonths(pool, raiseCents),
    priceToFair,
    verdict,
  }
}
