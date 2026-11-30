import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { allocateProRata, mulBps, mulBpsCeil, mulDivFloor } from '../shared/money'

describe('basis-point math', () => {
  it('rounds half up', () => {
    expect(mulBps(10_000, 50)).toBe(50) // 0.50% of $100.00
    expect(mulBps(150, 50)).toBe(1) // 0.75c rounds up
    expect(mulBps(99, 50)).toBe(0) // 0.495c rounds down
    expect(mulBps(100, 50)).toBe(1) // exactly half a cent rounds up
  })

  it('ceil never undershoots the rounded charge', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e12 }), fc.integer({ min: 0, max: 10_000 }), (amount, bps) => {
        expect(mulBpsCeil(amount, bps)).toBeGreaterThanOrEqual(mulBps(amount, bps))
      }),
    )
  })

  it('does not lose precision on large amounts', () => {
    expect(mulBps(9_000_000_000_000, 9_999)).toBe(8_999_100_000_000)
    expect(mulDivFloor(9_000_000_000_000, 999, 1000)).toBe(8_991_000_000_000)
  })

  it('rejects non-integers and negatives', () => {
    expect(() => mulBps(1.5, 50)).toThrow()
    expect(() => mulBps(-1, 50)).toThrow()
  })
})

describe('pro-rata allocation', () => {
  it('splits exactly and gives the odd cent to the largest remainder', () => {
    expect(allocateProRata(100, [1, 1, 1])).toEqual([34, 33, 33])
    expect(allocateProRata(10, [3, 1])).toEqual([8, 2]) // 7.5 / 2.5: tie goes to the earlier holder
    expect(allocateProRata(0, [5, 5])).toEqual([0, 0])
  })

  it('always sums to the total and stays within a cent of the exact share', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1e12 }),
        fc.array(fc.integer({ min: 0, max: 1e7 }), { minLength: 1, maxLength: 60 }),
        (total, weights) => {
          const w = weights.reduce((a, b) => a + b, 0)
          fc.pre(w > 0)
          const parts = allocateProRata(total, weights)
          expect(parts.reduce((a, b) => a + b, 0)).toBe(total)
          parts.forEach((p, i) => {
            const exact = (total * weights[i]) / w
            expect(Math.abs(p - exact)).toBeLessThanOrEqual(1.01) // slack for the float used to check
            if (weights[i] === 0) expect(p).toBe(0)
          })
        },
      ),
    )
  })

  it('refuses to hand money to nobody', () => {
    expect(() => allocateProRata(100, [0, 0])).toThrow()
  })
})
