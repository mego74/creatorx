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

  close(): void {
    clearInterval(this.sweeper)
  }
}
