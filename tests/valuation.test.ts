import { describe, expect, it } from 'vitest'
import {
  deseasonalize,
  designOffering,
  discountRateFor,
  estimateGrowth,
  irr,
  normalizeMix,
  paybackMonths,
  presentValue,
  riskProfile,
  scoreCreator,
  seasonalFactor,
  valueShare,
  type SourceMix,
} from '../shared/valuation'
import { addMonths, monthIndex } from '../shared/time'

const mix: SourceMix = { ads: 0.45, sponsors: 0.35, merch: 0.12, memberships: 0.08 }
const LAST = '2026-10'

/** `months` of revenue growing at `annual`, with the model's own seasonal shape, ending at LAST. */
function history(months: number, start: number, annual: number, seasonal = true): number[] {
  const out: number[] = []
  for (let i = 0; i < months; i++) {
    const level = start * Math.pow(1 + annual, i / 12)
    const period = addMonths(LAST, i - (months - 1))
    out.push(level * (seasonal ? seasonalFactor(monthIndex(period), mix) : 1))
  }
  return out
}
const base = (over: Partial<Parameters<typeof valueShare>[0]> = {}) =>
  valueShare({
    eligibleHistory: history(18, 4_000_000, 0.3),
    lastPeriod: LAST,
    mix,
    revenueShareBps: 1000,
    totalShares: 20_000,
    remainingMonths: 60,
    ...over,
  })

describe('valuation model', () => {
  it('sees through seasonality when estimating growth', () => {
    const flat = deseasonalize(history(18, 4_000_000, 0), LAST, mix)
    expect(Math.max(...flat) / Math.min(...flat)).toBeCloseTo(1, 6)
    const growing = estimateGrowth(deseasonalize(history(18, 4_000_000, 0.4), LAST, mix))
    const steady = estimateGrowth(deseasonalize(history(18, 4_000_000, 0), LAST, mix))
    const shrinking = estimateGrowth(deseasonalize(history(18, 4_000_000, -0.25), LAST, mix))
    expect(growing).toBeGreaterThan(steady)
    expect(steady).toBeGreaterThan(shrinking)
    // Estimates are shrunk toward a 10% prior, so they land between the prior and the truth.
    expect(growing).toBeGreaterThan(0.1)
    expect(growing).toBeLessThan(0.4)
    expect(steady).toBeGreaterThan(0)
    expect(steady).toBeLessThan(0.1)
  })

  it('values a share as the discounted payouts it is entitled to', () => {
    const v = base()
    expect(v.projectedPerShare).toHaveLength(60)
    expect(v.fairValueCents).toBeGreaterThan(0)
    expect(v.fairValueCents).toBeLessThan(v.totalProjectedPerShare)
    expect(v.fairValueCents).toBe(Math.round(presentValue(v.projectedPerShare, v.discountRate)))
    // Revenue has grown from $40k to about $58k a month; 10% of that across 20,000 shares,
    // lifted by November's seasonal bump, is a little over 30c a share.
    expect(v.projectedPerShare[0]).toBeGreaterThan(27)
    expect(v.projectedPerShare[0]).toBeLessThan(37)
    expect(v.scenarios.bear).toBeLessThan(v.scenarios.base)
    expect(v.scenarios.bull).toBeGreaterThan(v.scenarios.base)
  })

  it('moves the right way when the inputs move', () => {
    const v = base().fairValueCents
    expect(base({ remainingMonths: 36 }).fairValueCents).toBeLessThan(v)
    expect(base({ remainingMonths: 0 }).fairValueCents).toBe(0)
    expect(base({ revenueShareBps: 2000 }).fairValueCents).toBeGreaterThan(v * 1.9)
    expect(base({ totalShares: 40_000 }).fairValueCents).toBeLessThan(v * 0.52)
    expect(base({ eligibleHistory: history(18, 4_000_000, 0.8) }).fairValueCents).toBeGreaterThan(v)
    expect(base({ eligibleHistory: history(18, 4_000_000, -0.2) }).fairValueCents).toBeLessThan(v)
    // A share amortises: one month later, with one fewer payout ahead, it is worth less on flat revenue.
    const flat = { eligibleHistory: history(18, 4_000_000, 0) }
    expect(base({ ...flat, remainingMonths: 11 }).fairValueCents).toBeLessThan(base({ ...flat, remainingMonths: 12 }).fairValueCents)
  })

  it('demands a higher return from riskier income', () => {
    const calm = riskProfile(history(18, 4_000_000, 0.2, false), mix)
    const wild = riskProfile(
      history(18, 4_000_000, 0.2, false).map((x, i) => x * (i % 2 ? 1.5 : 0.6)),
      mix,
    )
    expect(discountRateFor(wild)).toBeGreaterThan(discountRateFor(calm))
    const oneSource = normalizeMix({ ads: 1 })
    expect(discountRateFor(riskProfile(history(18, 1, 0, false), oneSource))).toBeGreaterThan(
      discountRateFor(riskProfile(history(18, 1, 0, false), normalizeMix({ ads: 1, sponsors: 1, merch: 1, memberships: 1 }))),
    )
    const short = riskProfile(history(6, 4_000_000, 0.2, false), mix)
    expect(discountRateFor(short)).toBeGreaterThan(discountRateFor(calm))
    for (const r of [calm, wild, short]) {
      expect(discountRateFor(r)).toBeGreaterThanOrEqual(0.12)
      expect(discountRateFor(r)).toBeLessThanOrEqual(0.34)
    }
  })

  it('computes IRR and payback consistently with present value', () => {
    const flows = Array.from({ length: 48 }, (_, i) => 20 + i * 0.3)
    for (const r of [0.05, 0.18, 0.6]) expect(irr(flows, presentValue(flows, r))).toBeCloseTo(r, 4)
    expect(irr(flows, 0)).toBeNull()
    expect(irr([], 100)).toBeNull()
    expect(paybackMonths([10, 10, 10, 10], 25)).toBe(3)
    expect(paybackMonths([10, 10], 25)).toBeNull()
    // Paying more than everything the share will ever pay is a negative return.
    expect(irr(flows, flows.reduce((a, b) => a + b, 0) * 1.2)!).toBeLessThan(0)
  })

  it('scores stay in range and reward the obvious things', () => {
    const risk = riskProfile(history(18, 4_000_000, 0.3, false), mix)
    const good = scoreCreator({ growthAnnual: 0.6, risk, engagementBps: 650, uploads: Array(12).fill(8) })
    const poor = scoreCreator({ growthAnnual: -0.1, risk, engagementBps: 150, uploads: [1, 12, 0, 9, 2, 14, 0, 0, 7, 1, 11, 3] })
    for (const s of [good, poor]) {
      for (const k of ['growth', 'stability', 'diversification', 'authenticity', 'consistency', 'overall'] as const) {
        expect(s[k]).toBeGreaterThanOrEqual(0)
        expect(s[k]).toBeLessThanOrEqual(100)
      }
    }
    expect(good.overall).toBeGreaterThan(poor.overall)
    expect(good.consistency).toBe(100)
  })
})

describe('offering design', () => {
  const design = (raiseCents: number, over: Partial<Parameters<typeof designOffering>[0]> = {}) =>
    designOffering({
      monthlyEligibleCents: 4_000_000,
      growthAnnual: 0.25,
      mix,
      revenueShareBps: 1000,
      termMonths: 48,
      raiseCents,
      lastPeriod: LAST,
      ...over,
    })

  it('prices capital: the more a creator raises for the same slice, the less investors earn', () => {
    const cheap = design(10_000_000)
    const dear = design(30_000_000)
    expect(cheap.fairValueCents).toBeCloseTo(dear.fairValueCents, 6)
    expect(cheap.investorIrr!).toBeGreaterThan(dear.investorIrr!)
    expect(cheap.multiple).toBeGreaterThan(dear.multiple)
    expect(cheap.pool).toHaveLength(48)
    expect(cheap.totalPoolCents + cheap.totalKeptCents).toBeCloseTo((cheap.totalPoolCents / 0.1) * 1, 3)
  })

  it('judges the price against the model', () => {
    const fair = design(1).fairValueCents
    expect(design(fair * 0.7).verdict).toBe('generous')
    expect(design(fair * 1.0).verdict).toBe('fair')
    expect(design(fair * 1.15).verdict).toBe('rich')
    expect(design(fair * 1.6).verdict).toBe('overpriced')
    // Raising exactly fair value earns investors the model's discount rate.
    expect(design(fair).investorIrr!).toBeCloseTo(design(fair).discountRate, 3)
  })
})
