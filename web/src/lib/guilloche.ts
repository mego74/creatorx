/**
 * Every creator gets a seal: an engraved rosette, like the ones on banknotes
 * and old share certificates, generated from their ticker. No two are alike,
 * and the same ticker always draws the same seal.
 */
import { Rng } from '@shared/prng'

export interface SealGeometry {
  /** The scalloped outer edge. */
  edge: string
  /** Interlaced curves inside it. */
  curves: string[]
}

const cache = new Map<string, SealGeometry>()
const f = (n: number) => n.toFixed(1)

function polar(points: number, radius: (theta: number) => number, turns = 1): string {
  let d = ''
  for (let i = 0; i <= points; i++) {
    const t = (i / points) * Math.PI * 2 * turns
    const r = radius(t)
    d += `${i === 0 ? 'M' : 'L'}${f(50 + r * Math.cos(t))},${f(50 + r * Math.sin(t))}`
  }
  return `${d}Z`
}

/** A hypotrochoid — the curve a spirograph draws — scaled to `size`. */
function spiro(p: number, q: number, d: number, size: number, phase: number, perTurn: number): string {
  const r = p / q
  const max = 1 - r + d
  const n = q * perTurn
  let path = ''
  for (let i = 0; i <= n; i++) {
    const t = (i / n) * Math.PI * 2 * q + phase
    const k = (1 - r) / r
    const x = ((1 - r) * Math.cos(t) + d * Math.cos(k * t)) / max
    const y = ((1 - r) * Math.sin(t) - d * Math.sin(k * t)) / max
    path += `${i === 0 ? 'M' : 'L'}${f(50 + x * size)},${f(50 + y * size)}`
  }
  return path
}

const RATIOS: [number, number][] = [
  [2, 7],
  [3, 8],
  [2, 9],
  [4, 9],
  [3, 10],
  [3, 11],
  [5, 11],
  [5, 12],
  [4, 13],
  [5, 13],
]

export function sealGeometry(seed: string, detail: 'low' | 'high'): SealGeometry {
  const key = `${seed}:${detail}`
  const hit = cache.get(key)
  if (hit) return hit

  const rng = new Rng(`seal:${seed}`)
  const scallops = rng.int(14, 26)
  const edge = polar(detail === 'high' ? 360 : 200, (t) => 45.5 + 2 * Math.cos(scallops * t))
  const [p, q] = rng.pick(RATIOS)
  const d = (p / q) * rng.range(0.55, 1.05)
  const phase = rng.range(0, Math.PI)
  const curves: string[] = []

  if (detail === 'high') {
    // Three passes of the same figure, slightly detuned, give the moiré of real engraving.
    for (let i = 0; i < 3; i++) curves.push(spiro(p, q, d * (1 - i * 0.14), 40 - i * 2.5, phase + i * 0.05, 90))
    const petals = rng.int(5, 12)
    curves.push(polar(240, (t) => 22 + 6 * Math.cos(petals * t)))
    curves.push(polar(240, (t) => 22 + 6 * Math.cos(petals * t + Math.PI)))
  } else {
    curves.push(spiro(p, q, d, 39, phase, 36))
  }

  const g = { edge, curves }
  cache.set(key, g)
  return g
}
