/**
 * The whole site: two markets side by side behind one HTTP app.
 *
 *   /api/demo/…   the demo: invented creators, a fast clock, one-click play accounts
 *   /api/real/…   the real market: people sign in, only checked creators are listed, real time.
 *                 Until it is opened it signs in nobody but its staff.
 *   /api/home/…   whichever market the first page shows prices from (the demo)
 *   /api/waitlist the first page's waiting list, kept with the real market
 *
 * Each market is a complete exchange of its own: its own database, accounts,
 * ledger and sign-in cookie. Nothing is shared, so play money can never reach
 * the real market's books, and the demo can be wiped and rebuilt as it ages
 * without touching anything real.
 */
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { secureHeaders } from 'hono/secure-headers'
import type { ApiError, SiteInfo } from '../shared/types'
import { venueConfig, type SiteConfig, type VenueId } from './config'
import type { Db } from './db'
import { createApp } from './http/app'
import { ensureAdmin, pruneSessions } from './http/auth'
import { log } from './logger'
import { startPlatform, type Platform, type StartOptions } from './platform'
import { measureWorld, worldVerdict } from './sim/keeper'

/** How often the demo is looked at to see whether it has run its course. */
const KEEPER_MS = 20_000
/** Fewer creators trading than this and the demo is replaced even while someone is in it. */
const MIN_TRADING = 8
/** How long the demo must be empty before an old world is replaced. Moving between pages is not leaving. */
const IDLE_MS = 45_000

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
  /** A market that is up. The demo is absent for the few seconds it takes to rebuild. */
  venue(id: VenueId): Venue | null
  /** Look at the demo and rebuild it if it has run its course. */
  keepDemo(realNow?: number): Promise<'kept' | 'rebuilt'>
  /** Replace the demo with a new world: same invented creators, history rebuilt up to now, no play accounts. */
  rebuildDemo(reason: string): Promise<void>
  stop(): Promise<void>
}

const json = (error: ApiError['error'], status: 404 | 500 | 503, headers?: Record<string, string>) =>
  new Response(JSON.stringify({ error } satisfies ApiError), {
    status,
    headers: { 'content-type': 'application/json; charset=UTF-8', 'cache-control': 'no-store', ...headers },
  })

export async function startSite(config: SiteConfig, opts: Pick<StartOptions, 'now' | 'start'> = {}): Promise<Site> {
  const venues = new Map<VenueId, Venue>()
  let rebuilding = false
  let stopped = false
  // The demo's database while the demo itself is down: between worlds, or after a rebuild that failed.
  let spare: Db | null = null
  let keeper: NodeJS.Timeout | null = null

  const open = async (id: VenueId, extra: Pick<StartOptions, 'db' | 'fresh'> = {}): Promise<Venue> => {
    const venue = venueConfig(config, id)
    const platform = await startPlatform(venue, { ...opts, ...extra })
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

  const shut = async (v: Venue, keepDb = false) => {
    v.close()
    await v.platform.stop({ keepDb })
  }

  try {
    for (const id of config.venues) venues.set(id, await open(id))
  } catch (err) {
    for (const v of venues.values()) await shut(v).catch(() => undefined)
    throw err
  }

  const showcase: VenueId = config.venues.includes('demo') ? 'demo' : 'real'
  // The waiting list is real people's addresses. It is kept with the real market and nowhere else:
  // a demo on its own takes none, because the demo's database is wiped whenever it is rebuilt.
  const waitlist = config.venues.includes('real')
  // The markets the pages send people to. The real market runs from the start, to keep the waiting
  // list and let its staff in, but nobody is pointed at it until it has opened.
  const entered = config.venues.filter((id) => id === 'demo' || config.realOpen)

  // ------------------------------------------------------------- demo ----
  const rebuildDemo = async (reason: string): Promise<void> => {
    const old = venues.get('demo')
    const db = old?.platform.db ?? spare
    if (!db || rebuilding) return
    rebuilding = true
    const started = Date.now()
    try {
      // Requests for the demo are told to come back in a moment while it is away.
      spare = db
      if (old) {
        venues.delete('demo')
        await shut(old, true)
      }
      venues.set('demo', await open('demo', { db, fresh: true }))
      spare = null
      log.info('the demo market was rebuilt', { reason, ms: Date.now() - started })
    } finally {
      rebuilding = false
    }
  }

  const keepDemo = async (realNow: number = Date.now()): Promise<'kept' | 'rebuilt'> => {
    const demo = venues.get('demo')
    if (rebuilding || stopped) return 'kept'
    if (!demo) {
      // A rebuild failed part-way and left no demo at all: try again.
      if (!spare) return 'kept'
      await rebuildDemo('finishing a rebuild that failed')
      return 'rebuilt'
    }
    const state = await measureWorld(demo.platform, realNow)
    if (worldVerdict(state, { maxMonths: config.demoWorldMonths, minTrading: MIN_TRADING, idleMs: IDLE_MS }) === 'keep') return 'kept'
    await rebuildDemo(
      state.trading < MIN_TRADING ? `only ${state.trading} creators still trading` : `${Math.floor(state.ageMonths)} market months old and nobody in it`,
    )
    return 'rebuilt'
  }

  if (opts.start !== false && config.venues.includes('demo')) {
    keeper = setInterval(() => {
      keepDemo().catch((err) => log.error('could not check on the demo market', { error: err instanceof Error ? (err.stack ?? err.message) : String(err) }))
    }, KEEPER_MS)
    keeper.unref()
  }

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
    if (!venue) {
      if (id === 'demo' && (rebuilding || spare)) {
        return json({ code: 'REBUILDING', message: 'The demo market is starting over. It will be back in a few seconds.' }, 503, { 'retry-after': '5' })
      }
      return noSuch()
    }
    const url = new URL(c.req.url)
    url.pathname = `/api${path}`
    return venue.app.fetch(new Request(url, c.req.raw), c.env)
  }
  /** What follows `/api/<prefix>` in the request, still encoded as it arrived. */
  const rest = (c: Context, prefix: string) => new URL(c.req.url).pathname.slice(`/api/${prefix}`.length) || '/'

  app.get('/api/site', (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json<SiteInfo>({ venues: entered, showcase, waitlist, startingCashCents: config.startingCashCents })
  })

  // One answer for whoever watches the process. A demo that is rebuilding is not a reason to restart it.
  app.get('/api/health', async (c) => {
    const report: Record<string, unknown> = {}
    let ok = true
    for (const id of config.venues) {
      const venue = venues.get(id)
      if (!venue) {
        report[id] = { status: 'rebuilding' }
        continue
      }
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
  app.all('/api/waitlist', (c) => (waitlist ? forward(c, 'real', '/waitlist') : noSuch()))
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
    keepDemo,
    rebuildDemo,
    async stop() {
      stopped = true
      if (keeper) clearInterval(keeper)
      // Let a rebuild that is under way finish, so its database is closed with the rest.
      for (let i = 0; i < 400 && rebuilding; i++) await new Promise((r) => setTimeout(r, 50))
      for (const v of venues.values()) await shut(v)
      venues.clear()
      if (spare) await spare.close().catch(() => undefined)
      spare = null
    },
  }
}
