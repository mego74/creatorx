/**
 * Integer money math. Every amount in the system is a whole number of cents and
 * every rate is a whole number of basis points; floats never touch a balance.
 * Intermediate products use BigInt so nothing can lose precision.
 */

export function assertInt(n: number, name = 'value'): void {
  if (!Number.isSafeInteger(n)) throw new RangeError(`${name} must be a safe integer, got ${n}`)
}

function assertNonNegInt(n: number, name: string): void {
  assertInt(n, name)
  if (n < 0) throw new RangeError(`${name} must not be negative, got ${n}`)
}

function toSafe(n: bigint): number {
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('amount exceeds safe integer range')
  return Number(n)
}

/** amount × bps / 10 000, rounded half up. */
export function mulBps(amount: number, bps: number): number {
  assertNonNegInt(amount, 'amount')
  assertNonNegInt(bps, 'bps')
  return toSafe((BigInt(amount) * BigInt(bps) + 5000n) / 10000n)
}

/** amount × bps / 10 000, rounded up. Used when reserving, so a reserve always covers the charge. */
export function mulBpsCeil(amount: number, bps: number): number {
  assertNonNegInt(amount, 'amount')
  assertNonNegInt(bps, 'bps')
  return toSafe((BigInt(amount) * BigInt(bps) + 9999n) / 10000n)
}

/** floor(a × b / c) without overflow. */
export function mulDivFloor(a: number, b: number, c: number): number {
  assertNonNegInt(a, 'a')
  assertNonNegInt(b, 'b')
  assertInt(c, 'c')
  if (c <= 0) throw new RangeError('divisor must be positive')
  return toSafe((BigInt(a) * BigInt(b)) / BigInt(c))
}

/**
 * Split `total` across `weights` in proportion, in whole cents, so the parts
 * sum to exactly `total` (largest-remainder method; ties go to the earlier index).
 */
export function allocateProRata(total: number, weights: number[]): number[] {
  assertNonNegInt(total, 'total')
  const w = weights.map((x, i) => {
    assertNonNegInt(x, `weights[${i}]`)
    return BigInt(x)
  })
  const sum = w.reduce((a, b) => a + b, 0n)
  if (sum === 0n) {
    if (total === 0) return weights.map(() => 0)
    throw new RangeError('cannot allocate a non-zero total across zero weight')
  }
  const T = BigInt(total)
  const base = w.map((x) => (T * x) / sum)
  const rem = w.map((x, i) => ({ i, r: (T * x) % sum }))
  let left = T - base.reduce((a, b) => a + b, 0n)
  rem.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1))
  for (const { i } of rem) {
    if (left === 0n) break
    base[i] += 1n
    left -= 1n
  }
  return base.map(toSafe)
}

/**
 * The investor pool for one period: eligible revenue × revenue share, scaled by
 * how many of the authorised shares were actually issued. Rounded down, so the
 * creator keeps the fraction of a cent.
 *
 *   pool = ⌊ eligible × bps × issued ÷ (10 000 × authorised) ⌋
 */
export function investorPool(eligibleCents: number, shareBps: number, issued: number, authorised: number): number {
  assertNonNegInt(eligibleCents, 'eligibleCents')
  assertNonNegInt(shareBps, 'shareBps')
  assertNonNegInt(issued, 'issued')
  assertInt(authorised, 'authorised')
  if (authorised <= 0) throw new RangeError('authorised shares must be positive')
  if (issued > authorised) throw new RangeError('issued shares exceed authorised shares')
  return toSafe((BigInt(eligibleCents) * BigInt(shareBps) * BigInt(issued)) / (10000n * BigInt(authorised)))
}

export const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0)
