import { fail } from '../errors'

/**
 * Fixed-window rate limiter, in memory. Enough for a single instance; behind a
 * load balancer this moves to the database or Redis.
 */
export class RateLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>()
  private sweeper: NodeJS.Timeout

  constructor() {
    this.sweeper = setInterval(() => {
      const now = Date.now()
      for (const [key, h] of this.hits) if (h.resetAt <= now) this.hits.delete(key)
    }, 60_000)
    this.sweeper.unref()
  }

  /** Throws RATE_LIMITED once `key` has been used more than `limit` times in `windowMs`. */
  check(key: string, limit: number, windowMs: number): void {
    const now = Date.now()
    const h = this.hits.get(key)
    if (!h || h.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + windowMs })
      return
    }
    h.count++
    if (h.count > limit) throw fail.rateLimited()
  }

  /** Throws RATE_LIMITED if `key` already has `limit` strikes in its window. Counts nothing itself. */
  guard(key: string, limit: number): void {
    const h = this.hits.get(key)
    if (h && h.resetAt > Date.now() && h.count >= limit) throw fail.rateLimited()
  }

  /** Count one strike against `key` (a failed attempt). The window starts with the first strike. */
  strike(key: string, windowMs: number): void {
    const now = Date.now()
    const h = this.hits.get(key)
    if (!h || h.resetAt <= now) this.hits.set(key, { count: 1, resetAt: now + windowMs })
    else h.count++
  }

  /** Forget the strikes against `key` (the attempt succeeded). */
  reset(key: string): void {
    this.hits.delete(key)
  }

  close(): void {
    clearInterval(this.sweeper)
  }
}
