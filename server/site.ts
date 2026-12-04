/**
 * The whole site: two markets side by side behind one HTTP app.
 *
 *   /api/demo/…   the demo: invented creators, a fast clock, one-click play accounts
 *   /api/real/…   the real market: people sign in, only checked creators are listed, real time
 *   /api/home/…   whichever market the first page shows prices from (the demo)
 *
 * Each market is a complete exchange of its own: its own database, accounts,
 * ledger and sign-in cookie. Nothing is shared, so play money can never reach
 * the real market's books, and the demo can be reset without touching
 * anything real.
 */
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { secureHeaders } from 'hono/secure-headers'
import type { ApiError, SiteInfo } from '../shared/types'
import { venueConfig, type SiteConfig, type VenueId } from './config'
import { createApp } from './http/app'
import { ensureAdmin, pruneSessions } from './http/auth'
import { log } from './logger'
import { startPlatform, type Platform, type StartOptions } from './platform'

export interface Venue {
  id: VenueId
  platform: Platform
  app: ReturnType<typeof createApp>['app']
  close(): void
}

export interface Site {
  config: SiteConfig
  /** The one HTTP app: both markets' APIs, the first page's endpoints and, in production, the pages. */
  app: Hono
  /** A market this site runs; null for one it does not. */
  venue(id: VenueId): Venue | null
  stop(): Promise<void>
}

const json = (error: ApiError['error'], status: 404 | 500) =>
  new Response(JSON.stringify({ error } satisfies ApiError), {
    status,
    headers: { 'content-type': 'application/json; charset=UTF-8', 'cache-control': 'no-store' },
  })

export async function startSite(config: SiteConfig, opts: StartOptions = {}): Promise<Site> {
  const venues = new Map<VenueId, Venue>()

  const open = async (id: VenueId): Promise<Venue> => {
    const venue = venueConfig(config, id)
    const platform = await startPlatform(venue, opts)
    await pruneSessions(platform.db)
    if (venue.admin) {
      // The way into the real market's operations desk.
      const outcome = await ensureAdmin(platform.ex, venue.admin)
      log.info('operations account ready', { market: id, email: venue.admin.email, outcome })
      if (outcome === 'promoted') {
        log.warn('an account with the operations email already existed: it was taken over and its sessions were ended', {
          email: venue.admin.email,
        })
      }
    }
    const { app, close } = createApp(platform)
    return { id, platform, app, close }
  }

  const shut = async (v: Venue) => {
    v.close()
    await v.platform.stop()
  }

  try {
    for (const id of config.venues) venues.set(id, await open(id))
  } catch (err) {
    for (const v of venues.values()) await shut(v).catch(() => undefined)
    throw err
  }

  const showcase: VenueId = config.venues.includes('demo') ? 'demo' : 'real'

  // ------------------------------------------------------------- http ----
  const production = config.env === 'production'
  const app = new Hono()

  app.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: production
        ? {
            defaultSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            imgSrc: ["'self'", 'data:'],
            fontSrc: ["'self'", 'data:'],
            connectSrc: ["'self'"],
            frameAncestors: ["'none'"],
          }
        : undefined,
    }),
  )

  app.onError((err, c) => {
    log.error('unhandled request error', { path: c.req.path, error: err instanceof Error ? (err.stack ?? err.message) : String(err) })
    return json({ code: 'INTERNAL', message: 'Something went wrong on our side. Nothing was changed.' }, 500)
  })

  const noSuch = () => json({ code: 'NOT_FOUND', message: 'No such endpoint.' }, 404)

  /** Hand a request to one market, as if it had been sent to that market's own API. */
  const forward = (c: Context, id: VenueId, path: string): Response | Promise<Response> => {
    const venue = venues.get(id)
    if (!venue) return noSuch()
    const url = new URL(c.req.url)
    url.pathname = `/api${path}`
    return venue.app.fetch(new Request(url, c.req.raw), c.env)
  }
  /** What follows `/api/<prefix>` in the request, still encoded as it arrived. */
  const rest = (c: Context, prefix: string) => new URL(c.req.url).pathname.slice(`/api/${prefix}`.length) || '/'

  app.get('/api/site', (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json<SiteInfo>({ venues: [...config.venues], showcase, startingCashCents: config.startingCashCents })
  })

  // One answer for whoever watches the process.
  app.get('/api/health', async (c) => {
    const report: Record<string, unknown> = {}
    let ok = true
    for (const [id, venue] of venues) {
      try {
        const res = await venue.app.request('/api/health')
        report[id] = await res.json()
        if (!res.ok) ok = false
      } catch (err) {
        ok = false
        report[id] = { status: 'down', error: String(err) }
      }
    }
    c.header('Cache-Control', 'no-store')
    return c.json({ status: ok ? 'ok' : 'degraded', venues: report }, ok ? 200 : 503)
  })

  app.all('/api/home/*', (c) => forward(c, showcase, rest(c, 'home')))
  app.all('/api/:venue/*', (c) => {
    const id = c.req.param('venue')
    return id === 'demo' || id === 'real' ? forward(c, id, rest(c, id)) : noSuch()
  })
  app.all('/api/*', () => noSuch())

  // In production this one process also serves the built web app.
  if (production) {
    app.use('/assets/*', async (c, next) => {
      await next()
      c.header('Cache-Control', 'public, max-age=31536000, immutable')
    })
    app.use('*', serveStatic({ root: './dist/web' }))
    app.get('*', serveStatic({ root: './dist/web', path: 'index.html' }))
  }

  return {
    config,
    app,
    venue: (id) => venues.get(id) ?? null,
    async stop() {
      for (const v of venues.values()) await shut(v)
      venues.clear()
    },
  }
}
