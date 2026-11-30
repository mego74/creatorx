import { randomBytes } from 'node:crypto'

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz' // Crockford base32

/** Prefixed random id, e.g. `ord_3k9x…`. 80 bits of entropy by default. */
export function newId(prefix: string, bytes = 10): string {
  const buf = randomBytes(bytes)
  let bits = 0
  let acc = 0
  let out = ''
  for (const b of buf) {
    acc = (acc << 8) | b
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(acc >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31]
  return `${prefix}_${out}`
}
