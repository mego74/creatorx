import { getConnInfo } from '@hono/node-server/conninfo'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { secureHeaders } from 'hono/secure-headers'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { dayKey } from '../../shared/time'
import type {
  AgreementView,
  ApiError,
  Me,
  OrderPreview,
  OrderResult,
  SessionInfo,
  StreamMessage,
  StudioView,
} from '../../shared/types'
import { CATEGORIES } from '../../shared/types'
import { SOURCES } from '../../shared/valuation'
import { notify } from '../domain/context'
import { createInvite, revokeInvite } from '../domain/invites'
import { approveOffering, setOfferingStatus, subscribe } from '../domain/offerings'
import { cancelOrder, placeOrder, previewOrder } from '../domain/orders'
import { decideMonthlyStatement, submitMonthlyStatement } from '../domain/statements'
import { applyToList } from '../domain/studio'
import { createUser, depositPaper, type User } from '../domain/users'
import { joinWaitlist, waitlistCsv } from '../domain/waitlist'
import {
  agreementFor,
  applicantOf,
  authorizeCollection,
  claimChannel,
  decideChannel,
  decideRevenue,
  loadVerification,
  signAgreement,
  submitRevenue,
} from '../domain/verification'
import { maybeOne } from '../db'
import { DomainError, fail } from '../errors'
import { log } from '../logger'
import type { Platform } from '../platform'
import {
  loadBook,
  loadCandles,
  loadDetail,
  loadFundamentals,
  loadNews,
  loadOverview,
  securityByTicker,
} from '../queries/market'
import { loadOffering, loadOfferings, loadStudioListings } from '../queries/offerings'
import { audit, loadAudit, loadJournal, loadOpsOverview } from '../queries/ops'
import {
  DEPOSIT_LIMIT_CENTS,
  loadActivity,
  loadEquityHistory,
  loadIncome,
  loadNotifications,
  loadOrder,
  loadOrders,
  loadPortfolio,
  loadWallet,
  MAX_DEPOSIT_CENTS,
  totalDeposits,
  unreadCount,
} from '../queries/portfolio'
import {
  createSession,
  destroySession,
  hashPassword,
  SESSION_DAYS,
  sessionUser,
  verifyPassword,
} from './auth'
import { clientIp, hostAllowed } from './net'
import { RateLimiter } from './rate-limit'

type Env = { Variables: { user: User | null; ip: string } }
type C = Context<Env>

const key = z.string().min(8).max(64)
const ticker = z.string().trim().min(2).max(5)

const schemas = {
  register: z.object({
    email: z.email().max(200),
    password: z.string().min(8, 'Use at least 8 characters.').max(200),
    displayName: z.string().trim().min(2).max(40),
  }),
  login: z.object({ email: z.string().max(200), password: z.string().max(200) }),
  demo: z.object({ persona: z.enum(['investor', 'ops']) }),
  order: z.object({
    ticker,
    side: z.enum(['buy', 'sell']),
    type: z.enum(['limit', 'market']),
    quantity: z.number().int().positive().max(1_000_000),
    limitPriceCents: z.number().int().positive().max(10_000_000).optional(),
    idempotencyKey: key,
  }),
  preview: z.object({
    ticker,
    side: z.enum(['buy', 'sell']),
    type: z.enum(['limit', 'market']),
    quantity: z.number().int().positive().max(1_000_000),
    limitPriceCents: z.number().int().positive().max(10_000_000).optional(),
  }),
  subscribe: z.object({ shares: z.number().int().positive().max(10_000_000), idempotencyKey: key }),
  deposit: z.object({ amountCents: z.number().int().min(100).max(MAX_DEPOSIT_CENTS), idempotencyKey: key }),
  application: z.object({
    name: z.string().trim().min(2).max(60),
    handle: z.string().trim().min(2).max(40),
    category: z.enum(CATEGORIES),
    tagline: z.string().trim().min(4).max(120),
    bio: z.string().trim().min(10).max(600),
    subscribers: z.number().int().min(100).max(500_000_000),
    monthlyRevenueCents: z.number().int().positive(),
    growthAnnualBps: z.number().int().min(-5000).max(30_000),
    mix: z.object({
      ads: z.number().min(0).max(100),
      sponsors: z.number().min(0).max(100),
      merch: z.number().min(0).max(100),
      memberships: z.number().min(0).max(100),
    }),
    eligibleSources: z.array(z.enum(SOURCES)).min(1),
    ticker: z.string().trim().regex(/^[A-Za-z]{2,5}$/, 'Ticker must be 2–5 letters.'),
    revenueShareBps: z.number().int(),
    termMonths: z.number().int(),
    raiseCents: z.number().int().positive(),
    useOfFunds: z.string().trim().min(10).max(400),
    inviteCode: z.string().trim().max(40).optional(),
  }),
  invite: z.object({ note: z.string().trim().max(200).default('') }),
  revenue: z.object({
    evidence: z.string().max(600).default(''),
    statements: z
      .array(
        z.object({
          period: z.string().regex(/^\d{4}-\d{2}$/),
          ads: z.number().int().min(0),
          sponsors: z.number().int().min(0),
          merch: z.number().int().min(0),
          memberships: z.number().int().min(0),
        }),
      )
      .max(36)
      .optional(),
    monthlyViews: z.number().int().min(0).max(100_000_000_000).optional(),
    uploadsPerMonth: z.number().int().min(0).max(10_000).optional(),
  }),
  statement: z.object({
    period: z.string().regex(/^\d{4}-\d{2}$/),
    ads: z.number().int().min(0),
    sponsors: z.number().int().min(0),
    merch: z.number().int().min(0),
    memberships: z.number().int().min(0),
    evidence: z.string().max(600),
  }),
  confirmStatement: z.object({
    creatorId: z.string().min(1).max(64),
    period: z.string().regex(/^\d{4}-\d{2}$/),
    verified: z.boolean(),
    method: z.enum(['platform_access', 'documents', 'connected']).optional(),
    note: z.string().trim().max(400).optional(),
  }),
  signature: z.object({ name: z.string().max(120), accept: z.boolean() }),
  collection: z.object({ method: z.enum(['payout_routing', 'direct_debit']) }),
  verify: z.object({
    gate: z.enum(['channel', 'revenue']),
    verified: z.boolean(),
    method: z.enum(['platform_access', 'documents', 'connected']).optional(),
    note: z.string().trim().max(400).optional(),
  }),
  clock: z.object({
    paused: z.boolean().optional(),
    secondsPerDay: z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(20), z.literal(60)]).optional(),
  }),
  review: z.object({ decision: z.enum(['approve', 'reject']), note: z.string().trim().max(300).optional() }),
  waitlist: z.object({
    role: z.enum(['creator', 'investor']),
    email: z.string().trim().toLowerCase().pipe(z.email().max(200)),
    name: z.string().trim().max(80).optional(),
    channel: z.string().trim().max(200).optional(),
  }),
}

const toMe = (u: User): Me => ({
  id: u.id,
  displayName: u.displayName,
  email: u.email,
  role: u.role === 'admin' ? 'admin' : 'investor',
  isGuest: u.isGuest,
})

export function createApp(p: Platform): { app: Hono<Env>; close: () => void } {
  const { db, ex, config } = p
  const app = new Hono<Env>()
  const limiter = new RateLimiter()
  const production = config.env === 'production'
  const now = () => p.clock.now()
  // Where anyone can walk into the operations desk with one click, it must not show real people's addresses.
  const openDesk = config.demoMode && config.demoOps
  // The demo is wiped and rebuilt as it ages. It has play accounts only: nobody's email or password is kept in it.
  const playOnly = () => {
    if (config.venue === 'demo') throw fail.forbidden('The demo has play accounts only. For an account you keep, use the real market.')
  }
  // Until the real market opens it takes a waiting list instead of accounts, and signs in nobody but its staff.
  const notOpen = () => new DomainError('NOT_OPEN', 'The real market is not open yet. Join the waiting list and we will tell you when it is.', 403)

  // ----------------------------------------------------------- plumbing ----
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
    if (err instanceof DomainError) {
      return c.json<ApiError>({ error: { code: err.code, message: err.message } }, err.status as 400)
    }
    if (err instanceof z.ZodError) {
      const first = err.issues[0]
      const where = first?.path.length ? `${first.path.join('.')}: ` : ''
      return c.json<ApiError>({ error: { code: 'INVALID_REQUEST', message: `${where}${first?.message ?? 'Invalid request.'}` } }, 400)
    }
    if (err instanceof SyntaxError) {
      return c.json<ApiError>({ error: { code: 'INVALID_REQUEST', message: 'The request body is not valid JSON.' } }, 400)
    }
    log.error('unhandled request error', {
      path: c.req.path,
      error: err instanceof Error ? (err.stack ?? err.message) : String(err),
    })
    return c.json<ApiError>({ error: { code: 'INTERNAL', message: 'Something went wrong on our side. Nothing was changed.' } }, 500)
  })

  let warnedAboutProxy = false
  app.use('/api/*', async (c, next) => {
    const url = new URL(c.req.url)

    // Only answer for host names we are known by. Without this a page on another site can point
    // its own name at this machine and talk to the API as if it were same-origin (DNS rebinding).
    // Health checks are exempt: a hosting platform probes by address, and the answer is not private.
    if (c.req.path !== '/api/health' && !hostAllowed(url.hostname, config.allowedHosts)) {
      throw fail.forbidden('This server does not answer to that host name.')
    }

    let socket: string | undefined
    try {
      socket = getConnInfo(c).remote.address
    } catch {
      socket = undefined
    }
    const forwarded = c.req.header('x-forwarded-for')
    if (forwarded && config.trustProxy === 0 && production && !warnedAboutProxy) {
      warnedAboutProxy = true
      log.warn(
        'requests carry X-Forwarded-For but TRUST_PROXY is 0: if this server is behind a proxy, every visitor shares one rate limit. ' +
          'Set TRUST_PROXY to the number of proxies in front of it.',
      )
    }
    c.set('ip', clientIp(forwarded, socket, config.trustProxy))

    // Cross-site requests cannot change anything: the cookie is SameSite=Lax and
    // every state-changing request must come from this origin.
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      const origin = c.req.header('origin')
      if (origin) {
        let host: string | null = null
        try {
          host = new URL(origin).host
        } catch {
          host = null
        }
        if (host !== url.host) throw fail.forbidden('Cross-site requests are not allowed.')
      }
    }

    const token = getCookie(c, config.sessionCookie)
    const user = token ? await sessionUser(db, token) : null
    // A market that is not open yet knows its staff and nobody else, whatever sign-ins are left over from before.
    c.set('user', config.open || user?.role === 'admin' ? user : null)
    c.header('Cache-Control', 'no-store')
    await next()
  })

  const requireUser: MiddlewareHandler<Env> = async (c, next) => {
    if (!c.get('user')) throw fail.unauthenticated()
    await next()
  }
  const requireAdmin: MiddlewareHandler<Env> = async (c, next) => {
    const user = c.get('user')
    if (!user) throw fail.unauthenticated()
    if (user.role !== 'admin') throw fail.forbidden('The operations console is for staff.')
    await next()
  }
  const me = (c: C): User => c.get('user')!

  const body = async <T extends z.ZodType>(c: C, schema: T): Promise<z.infer<T>> => schema.parse(await c.req.json())

  const signIn = async (c: C, userId: string) => {
    const token = await createSession(db, userId)
    setCookie(c, config.sessionCookie, token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: production,
      path: '/',
      maxAge: SESSION_DAYS * 86_400,
    })
  }

  /** A new person: an account, paper money to start with, and a first point on their equity curve. */
  const openAccount = (input: Parameters<typeof createUser>[1]) =>
    ex.exec(async (tx) => {
      const user = await createUser(tx, input)
      if (config.startingCashCents > 0) {
        await depositPaper(tx, user.id, config.startingCashCents, now(), { memo: 'Welcome: paper money to start with' })
      }
      await tx.query(
        `INSERT INTO portfolio_snapshots (user_id, day, equity_cents, cash_cents) VALUES ($1, $2, $3, $3)`,
        [user.id, dayKey(now()), config.startingCashCents],
      )
      return user
    })

  // -------------------------------------------------------------- health ----
  app.get('/api/health', async (c) => {
    await db.query('SELECT 1')
    const books = p.scheduler.lastReconcile
    return c.json({
      status: 'ok',
      db: db.kind,
      clock: p.clock.state(),
      clients: p.bus.size,
      engine: ex.stats,
      booksBalanced: books?.ok ?? null,
    })
  })

  // ---------------------------------------------------------------- auth ----
  app.get('/api/session', async (c) => {
    const user = c.get('user')
    return c.json<SessionInfo>({
      user: user ? toMe(user) : null,
      venue: config.venue,
      open: config.open,
      world: p.world.id,
      realTime: !config.sim.enabled,
      topUps: config.paperTopUps,
      demoOps: openDesk,
      demoMode: config.demoMode,
      inviteOnly: config.studioInviteOnly,
      clock: p.clock.state(),
      fees: { takerBps: config.takerFeeBps, placementBps: config.placementFeeBps, collarBps: config.marketCollarBps },
      startingCashCents: config.startingCashCents,
      unread: user ? await unreadCount(db, user.id) : 0,
    })
  })

  app.post('/api/auth/guest', async (c) => {
    if (!config.demoMode) throw fail.forbidden('Guest accounts are turned off.')
    limiter.check(`guest:${c.get('ip')}`, 12, 60_000)
    const user = await openAccount({
      displayName: `Guest ${Math.floor(1000 + Math.random() * 9000)}`,
      isGuest: true,
    })
    await signIn(c, user.id)
    return c.json({ user: toMe(user) })
  })

  app.post('/api/auth/demo', async (c) => {
    if (!config.demoMode) throw fail.forbidden('Demo accounts are turned off.')
    limiter.check(`demo:${c.get('ip')}`, 30, 60_000)
    const { persona } = await body(c, schemas.demo)
    if (persona === 'ops' && !config.demoOps) throw fail.forbidden('The demo operations desk is closed on this site.')
    const userId = persona === 'ops' ? p.house.ops : p.house.demo
    await signIn(c, userId)
    await audit(db, userId, 'auth.demo_sign_in', undefined, { persona })
    const row = await maybeOne(db, 'SELECT * FROM users WHERE id = $1', [userId])
    return c.json({
      user: toMe({ id: row!.id, email: row!.email, displayName: row!.display_name, role: row!.role, isGuest: false, createdAt: row!.created_at }),
    })
  })

  app.post('/api/auth/register', async (c) => {
    playOnly()
    if (!config.open) throw notOpen()
    limiter.check(`register:${c.get('ip')}`, 8, 60_000)
    const input = await body(c, schemas.register)
    const passwordHash = await hashPassword(input.password)
    const user = await openAccount({ email: input.email, displayName: input.displayName, passwordHash })
    await signIn(c, user.id)
    await audit(db, user.id, 'auth.register')
    return c.json({ user: toMe(user) })
  })

  app.post('/api/auth/login', async (c) => {
    playOnly()
    const ip = c.get('ip')
    limiter.check(`login:${ip}`, 20, 60_000)
    const input = await body(c, schemas.login)
    const email = input.email.trim().toLowerCase()
    // Wrong guesses are counted per address and account together. That stops guessing from one
    // place without letting a stranger lock somebody else out of their own account, and a
    // correct password is never counted against anyone.
    const guesses = `login-failed:${ip}:${email}`
    limiter.guard(guesses, 5)
    const row = await maybeOne(db, `SELECT * FROM users WHERE email = $1 AND role <> 'bot'`, [email])
    // verifyPassword does the same work when there is no such account, so timing says nothing.
    const ok = await verifyPassword(input.password, row?.password_hash ?? null)
    if (!row || !ok) {
      limiter.strike(guesses, 300_000)
      throw new DomainError('BAD_CREDENTIALS', 'That email and password do not match.', 401)
    }
    limiter.reset(guesses)
    // Said only to someone who knows the password, so it tells nobody else which addresses have accounts.
    if (!config.open && row.role !== 'admin') throw notOpen()
    await signIn(c, row.id)
    return c.json({
      user: toMe({ id: row.id, email: row.email, displayName: row.display_name, role: row.role, isGuest: row.is_guest, createdAt: row.created_at }),
    })
  })

  app.post('/api/auth/logout', async (c) => {
    const token = getCookie(c, config.sessionCookie)
    if (token) await destroySession(db, token)
    deleteCookie(c, config.sessionCookie, { path: '/' })
    return c.json({ ok: true })
  })

  // -------------------------------------------------------------- market ----
  let overviewCache: { at: number; value: Awaited<ReturnType<typeof loadOverview>> } | null = null
  app.get('/api/market', async (c) => {
    if (!overviewCache || Date.now() - overviewCache.at > 1500) {
      overviewCache = { at: Date.now(), value: await loadOverview(db, now(), p.clock.state()) }
    }
    return c.json({ ...overviewCache.value, clock: p.clock.state() })
  })

  app.get('/api/securities/:ticker', async (c) => c.json(await loadDetail(db, now(), c.req.param('ticker'), c.get('user'))))
  app.get('/api/securities/:ticker/candles', async (c) =>
    c.json(await loadCandles(db, now(), c.req.param('ticker'), c.req.query('range') ?? '3M', c.get('user'))),
  )
  app.get('/api/securities/:ticker/fundamentals', async (c) =>
    c.json(await loadFundamentals(db, c.req.param('ticker'), c.get('user'))),
  )
  app.get('/api/securities/:ticker/book', async (c) => c.json(await loadBook(db, c.req.param('ticker'), c.get('user'))))
  app.get('/api/news', async (c) => {
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? 30) || 30))
    return c.json(await loadNews(db, limit, c.req.query('ticker')?.toUpperCase()))
  })

  app.get('/api/stream', (c) => {
    const user = c.get('user')
    c.header('X-Accel-Buffering', 'no')
    return streamSSE(c, async (stream) => {
      let open = true
      let backlog = 0
      const send = (msg: StreamMessage) => {
        // A client that cannot keep up misses hints, not data: everything is refetchable.
        if (!open || backlog > 200) return
        backlog++
        stream
          .writeSSE({ data: JSON.stringify(msg) })
          .catch(() => {
            open = false
          })
          .finally(() => {
            backlog--
          })
      }
      const unsubscribe = p.bus.subscribe(user?.id ?? null, send)
      stream.onAbort(() => {
        open = false
        unsubscribe()
      })
      send({ type: 'hello', clock: p.clock.state() })
      while (open && !stream.aborted) {
        await stream.sleep(20_000)
        if (open) await stream.writeSSE({ event: 'ping', data: '1' }).catch(() => (open = false))
      }
      unsubscribe()
    })
  })

  // ------------------------------------------------------------- trading ----
  app.post('/api/orders/preview', requireUser, async (c) => {
    const input = await body(c, schemas.preview)
    const sec = await securityByTicker(db, input.ticker, me(c))
    const preview = await previewOrder(db, ex.ctx, {
      userId: me(c).id,
      securityId: sec.id,
      side: input.side,
      type: input.type,
      quantity: input.quantity,
      limitPriceCents: input.limitPriceCents,
    })
    return c.json<OrderPreview>(preview)
  })

  app.post('/api/orders', requireUser, async (c) => {
    const user = me(c)
    limiter.check(`order:${user.id}`, 120, 60_000)
    const input = await body(c, schemas.order)
    const sec = await securityByTicker(db, input.ticker, user)
    const result = await ex.exec((tx, fx) =>
      placeOrder(
        tx,
        ex.ctx,
        {
          userId: user.id,
          securityId: sec.id,
          side: input.side,
          type: input.type,
          quantity: input.quantity,
          limitPriceCents: input.limitPriceCents,
          idempotencyKey: input.idempotencyKey,
        },
        fx,
      ),
    )
    return c.json<OrderResult>({
      order: await loadOrder(db, result.order.id),
      fills: result.fills.map((f) => ({ priceCents: f.priceCents, quantity: f.quantity, feeCents: f.feeCents })),
      replayed: result.replayed,
    })
  })

  app.delete('/api/orders/:id', requireUser, async (c) => {
    const user = me(c)
    limiter.check(`order:${user.id}`, 120, 60_000)
    const order = await ex.exec((tx, fx) => cancelOrder(tx, { orderId: c.req.param('id'), userId: user.id }, fx))
    return c.json(await loadOrder(db, order.id))
  })

  app.get('/api/orders', requireUser, async (c) =>
    c.json(await loadOrders(db, me(c).id, c.req.query('scope') === 'all' ? 'all' : 'open')),
  )

  // ----------------------------------------------------------- offerings ----
  app.get('/api/offerings', async (c) => c.json(await loadOfferings(db, now(), c.get('user')?.id ?? null)))
  app.get('/api/offerings/:id', async (c) => c.json(await loadOffering(db, c.req.param('id'), c.get('user'))))

  app.get('/api/offerings/:id/agreement', async (c) => {
    // Whoever may see the offering may read its agreement; who signed it is for the creator and staff.
    const viewer = c.get('user')
    const offering = await loadOffering(db, c.req.param('id'), viewer)
    const { signedName, ...agreement } = await agreementFor(db, offering.id)
    const insider = offering.mine || viewer?.role === 'admin'
    return c.json<AgreementView>(insider ? { ...agreement, signedName } : agreement)
  })

  app.post('/api/offerings/:id/subscribe', requireUser, async (c) => {
    const user = me(c)
    limiter.check(`subscribe:${user.id}`, 30, 60_000)
    const input = await body(c, schemas.subscribe)
    const id = c.req.param('id')
    await ex.exec((tx, fx) =>
      subscribe(tx, ex.ctx, { userId: user.id, offeringId: id, shares: input.shares, idempotencyKey: input.idempotencyKey }, fx),
    )
    return c.json(await loadOffering(db, id, user))
  })

  // ------------------------------------------------------------- account ----
  app.get('/api/portfolio', requireUser, async (c) => c.json(await loadPortfolio(db, now(), me(c).id)))
  app.get('/api/portfolio/history', requireUser, async (c) =>
    c.json(await loadEquityHistory(db, now(), me(c).id, c.req.query('range') ?? '3M')),
  )
  app.get('/api/portfolio/income', requireUser, async (c) => c.json(await loadIncome(db, me(c).id)))
  app.get('/api/portfolio/activity', requireUser, async (c) => c.json(await loadActivity(db, me(c).id)))
  app.get('/api/wallet', requireUser, async (c) => c.json(await loadWallet(db, me(c).id)))

  app.post('/api/wallet/deposit', requireUser, async (c) => {
    const user = me(c)
    // Everyone plays with the same amount unless top-ups are switched on.
    if (!config.paperTopUps) throw fail.forbidden('Your stake is fixed: paper money cannot be topped up here.')
    limiter.check(`deposit:${user.id}`, 10, 60_000)
    const input = await body(c, schemas.deposit)
    await ex.exec(async (tx, fx) => {
      const idempotencyKey = `deposit:${user.id}:${input.idempotencyKey}`
      // A retry of a deposit that already went through is answered as before, not judged
      // again against a limit that the deposit itself has since used up.
      if (await maybeOne(tx, 'SELECT 1 FROM journal_entries WHERE idempotency_key = $1', [idempotencyKey])) return
      const already = await totalDeposits(tx, user.id)
      if (already + input.amountCents > DEPOSIT_LIMIT_CENTS) {
        throw fail.conflict('DEPOSIT_LIMIT', 'That would take you past the paper-money limit for one account.')
      }
      await depositPaper(tx, user.id, input.amountCents, now(), { idempotencyKey })
      fx.users.add(user.id)
    })
    return c.json(await loadWallet(db, user.id))
  })

  app.get('/api/notifications', requireUser, async (c) => c.json(await loadNotifications(db, me(c).id)))
  app.post('/api/notifications/read', requireUser, async (c) => {
    await db.query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [me(c).id])
    return c.json({ ok: true })
  })

  app.get('/api/watchlist', requireUser, async (c) => {
    const rows = await db.query<{ ticker: string }>(
      `SELECT s.ticker FROM watchlist w JOIN securities s ON s.id = w.security_id WHERE w.user_id = $1 ORDER BY w.created_at`,
      [me(c).id],
    )
    return c.json(rows.map((r) => r.ticker))
  })
  app.put('/api/watchlist/:ticker', requireUser, async (c) => {
    const sec = await securityByTicker(db, c.req.param('ticker'), me(c))
    await db.query('INSERT INTO watchlist (user_id, security_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [me(c).id, sec.id])
    return c.json({ ok: true })
  })
  app.delete('/api/watchlist/:ticker', requireUser, async (c) => {
    const sec = await securityByTicker(db, c.req.param('ticker'), me(c))
    await db.query('DELETE FROM watchlist WHERE user_id = $1 AND security_id = $2', [me(c).id, sec.id])
    return c.json({ ok: true })
  })

  // -------------------------------------------------------------- studio ----
  app.get('/api/studio', requireUser, async (c) =>
    c.json<StudioView>({ listings: await loadStudioListings(db, now(), me(c).id), categories: [...CATEGORIES] }),
  )

  app.post('/api/studio/apply', requireUser, async (c) => {
    const user = me(c)
    limiter.check(`apply:${user.id}`, 6, 60_000)
    const input = await body(c, schemas.application)
    const result = await ex.exec(async (tx, fx) => {
      const created = await applyToList(tx, ex.ctx, user.id, input, { worldSeed: config.sim.seed, simulated: config.sim.enabled, inviteOnly: config.studioInviteOnly }, fx)
      await audit(tx, user.id, 'studio.apply', { type: 'offering', id: created.offeringId }, { ticker: created.ticker })
      return created
    })
    return c.json(result)
  })

  // The creator's side of the four checks. Each answers with the application's checks as they now stand.
  const studioStep = <T extends z.ZodType>(
    name: 'channel' | 'revenue' | 'agreement' | 'collection',
    schema: T,
    run: (tx: Parameters<Parameters<typeof ex.exec>[0]>[0], id: string, user: User, input: z.infer<T>, c: C) => Promise<void>,
  ) =>
    app.post(`/api/studio/listings/:id/${name}`, requireUser, async (c) => {
      const user = me(c)
      limiter.check(`checks:${user.id}`, 40, 60_000)
      const input = await body(c, schema)
      const id = c.req.param('id')
      await ex.exec(async (tx, fx) => {
        await run(tx, id, user, input, c)
        await audit(tx, user.id, `studio.${name}`, { type: 'offering', id })
        fx.users.add(user.id)
      })
      return c.json(await loadVerification(db, id))
    })

  studioStep('channel', z.object({}), (tx, id, user) => claimChannel(tx, ex.ctx, id, user.id))
  studioStep('revenue', schemas.revenue, (tx, id, user, input) => submitRevenue(tx, ex.ctx, id, user.id, input))
  studioStep('agreement', schemas.signature, (tx, id, user, input, c) =>
    signAgreement(tx, ex.ctx, id, user.id, { name: input.name, accept: input.accept, ip: c.get('ip') }),
  )
  studioStep('collection', schemas.collection, (tx, id, user, input) => authorizeCollection(tx, ex.ctx, id, user.id, input.method))

  // After listing, a creator who states their own revenue does so here, month by month.
  app.post('/api/studio/listings/:id/statement', requireUser, async (c) => {
    const user = me(c)
    limiter.check(`checks:${user.id}`, 40, 60_000)
    const input = await body(c, schemas.statement)
    const id = c.req.param('id')
    await ex.exec(async (tx, fx) => {
      const { creatorId } = await applicantOf(tx, id)
      await submitMonthlyStatement(tx, ex.ctx, creatorId, user.id, input)
      await audit(tx, user.id, 'studio.statement', { type: 'offering', id }, { period: input.period })
      fx.users.add(user.id)
    })
    return c.json((await loadStudioListings(db, now(), user.id)).find((l) => l.offering.id === id)?.statementDue ?? null)
  })

  // ----------------------------------------------------------------- ops ----
  app.get('/api/ops/overview', requireAdmin, async (c) => c.json(await loadOpsOverview(p)))
  app.get('/api/ops/journal', requireAdmin, async (c) => c.json(await loadJournal(db, 40, c.req.query('kind') || undefined)))
  app.get('/api/ops/audit', requireAdmin, async (c) => c.json(await loadAudit(db)))

  app.post('/api/ops/reconcile', requireAdmin, async (c) => {
    const result = await p.scheduler.reconcileNow()
    await audit(db, me(c).id, 'ops.reconcile', undefined, { ok: result.ok })
    return c.json(result)
  })

  app.post('/api/ops/clock', requireAdmin, async (c) => {
    // In real time the market clock is the wall clock. Pausing it would leave the market behind the calendar.
    if (!config.sim.enabled) throw fail.conflict('REAL_TIME', 'This market runs in real time. Its clock cannot be paused or sped up.')
    const input = await body(c, schemas.clock)
    if (input.secondsPerDay !== undefined) p.setSecondsPerDay(input.secondsPerDay)
    if (input.paused !== undefined) p.setPaused(input.paused)
    await audit(db, me(c).id, 'ops.clock', undefined, input)
    return c.json(p.clock.state())
  })

  // Staff's side of the checks: the two things only staff can vouch for.
  app.post('/api/ops/offerings/:id/verify', requireAdmin, async (c) => {
    const input = await body(c, schemas.verify)
    const id = c.req.param('id')
    const staff = me(c)
    await ex.exec(async (tx, fx) => {
      const applicant = await applicantOf(tx, id)
      if (input.gate === 'channel') {
        await decideChannel(tx, ex.ctx, id, staff.id, { verified: input.verified, method: 'staff', note: input.note })
      } else {
        if (input.verified && !input.method) throw fail.invalid('Say how the revenue was checked.')
        await decideRevenue(tx, ex.ctx, id, staff.id, { verified: input.verified, method: input.method ?? 'documents', note: input.note })
      }
      const what = input.gate === 'channel' ? 'channel' : 'revenue'
      if (applicant.userId) {
        await notify(tx, fx, {
          userId: applicant.userId,
          type: 'verification',
          title: input.verified ? `${applicant.ticker}: your ${what} is confirmed` : `${applicant.ticker}: your ${what} needs another look`,
          body: input.note ?? (input.verified ? 'One step closer to opening your offering.' : 'See the note in the Studio and send it again.'),
          data: { ticker: applicant.ticker, offeringId: id },
          simTime: now(),
        })
      }
      await audit(tx, staff.id, `ops.${what}_${input.verified ? 'confirmed' : 'refused'}`, { type: 'offering', id }, { method: input.method ?? null, note: input.note ?? null })
    })
    return c.json(await loadOpsOverview(p))
  })

  // Invitations for creators staff have recruited.
  app.post('/api/ops/invites', requireAdmin, async (c) => {
    const input = await body(c, schemas.invite)
    await ex.exec(async (tx) => {
      const { code } = await createInvite(tx, me(c).id, input.note)
      await audit(tx, me(c).id, 'ops.invite_created', { type: 'invite', id: code }, { note: input.note })
    })
    return c.json(await loadOpsOverview(p))
  })
  app.delete('/api/ops/invites/:code', requireAdmin, async (c) => {
    const code = c.req.param('code')
    await ex.exec(async (tx) => {
      await revokeInvite(tx, code)
      await audit(tx, me(c).id, 'ops.invite_revoked', { type: 'invite', id: code })
    })
    return c.json(await loadOpsOverview(p))
  })

  // Confirming a stated month puts it on the record, collects it and pays the creator's investors.
  app.post('/api/ops/statements', requireAdmin, async (c) => {
    const input = await body(c, schemas.confirmStatement)
    const staff = me(c)
    if (input.verified && !input.method) throw fail.invalid('Say how the revenue was checked.')
    await ex.exec(async (tx, fx) => {
      const paid = await decideMonthlyStatement(
        tx,
        ex.ctx,
        input.creatorId,
        input.period,
        staff.id,
        { verified: input.verified, method: input.method ?? 'documents', note: input.note },
        fx,
      )
      const owner = await maybeOne<{ owner_user_id: string | null; ticker: string }>(
        tx,
        `SELECT c.owner_user_id, (SELECT ticker FROM securities s WHERE s.creator_id = c.id ORDER BY s.created_at DESC LIMIT 1) AS ticker
         FROM creators c WHERE c.id = $1`,
        [input.creatorId],
      )
      if (owner?.owner_user_id) {
        await notify(tx, fx, {
          userId: owner.owner_user_id,
          type: 'statement',
          title: input.verified ? `${owner.ticker}: your ${input.period} statement is confirmed` : `${owner.ticker}: your ${input.period} statement was sent back`,
          body: input.verified ? 'Your investors have been paid for the month.' : (input.note ?? 'See the note in the Studio and send it again.'),
          data: { ticker: owner.ticker, period: input.period },
          simTime: now(),
        })
      }
      await audit(tx, staff.id, `ops.statement_${input.verified ? 'confirmed' : 'refused'}`, { type: 'creator', id: input.creatorId }, {
        period: input.period,
        method: input.method ?? null,
        paidCents: paid.reduce((a, d) => a + d.poolCents, 0),
      })
    })
    return c.json(await loadOpsOverview(p))
  })

  app.post('/api/ops/offerings/:id/review', requireAdmin, async (c) => {
    const input = await body(c, schemas.review)
    const id = c.req.param('id')
    await ex.exec(async (tx, fx) => {
      if (input.decision === 'approve') await approveOffering(tx, ex.ctx, id, fx, input.note)
      else await setOfferingStatus(tx, ex.ctx, id, 'rejected', fx, input.note ?? 'Not approved.')
      await audit(tx, me(c).id, `ops.offering_${input.decision}`, { type: 'offering', id }, { note: input.note ?? null })
    })
    return c.json(await loadOpsOverview(p))
  })

  // ------------------------------------------------------- waiting list ----
  // Anyone may join. The answer is the same whether or not the address was already there,
  // so the form cannot be used to find out who has signed up.
  app.post('/api/waitlist', async (c) => {
    limiter.check(`waitlist:${c.get('ip')}`, 10, 60_000)
    const input = await body(c, schemas.waitlist)
    await joinWaitlist(db, input)
    return c.json({ ok: true })
  })

  app.get('/api/ops/waitlist.csv', requireAdmin, async (c) => {
    if (openDesk) throw fail.forbidden('The waiting list is not shown where the operations desk is open to anyone.')
    const csv = await waitlistCsv(db)
    await audit(db, me(c).id, 'ops.waitlist_exported', undefined, { rows: csv.trimEnd().split('\r\n').length - 1 })
    return c.body(csv, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="creatorx-waiting-list.csv"',
    })
  })

  app.all('/api/*', (c) => c.json<ApiError>({ error: { code: 'NOT_FOUND', message: 'No such endpoint.' } }, 404))

  return { app, close: () => limiter.close() }
}
