/**
 * Builds the demo market. Rather than inserting finished rows, the seeder
 * replays two years of history through the real exchange: creators report
 * revenue, offerings are subscribed and settled, shares are issued, payouts
 * are distributed and a demo investor trades — so every balance in a fresh
 * database is backed by real journal entries and passes reconciliation.
 *
 * Only the daily price candles between those events are synthesised.
 */
import type { Config } from '../config'
import type { Db, Tx } from '../db'
import { insertMany } from '../db'
import { SIMULATED_CHECKS_SQL } from '../db/schema'
import { Effects, type EngineCtx } from '../domain/context'
import { ACCT, ensureAccount, ensureSystemAccounts } from '../domain/ledger'
import { createListing, MIN_FILL_BPS, OFFERING_DAYS, settleOffering, subscribe } from '../domain/offerings'
import { cancelLiveOrders, placeOrder, replaceQuotes } from '../domain/orders'
import { reconcile } from '../domain/reconcile'
import { createUser, depositPaper } from '../domain/users'
import { contractFairValue, refreshValuation } from '../domain/valuations'
import { newId } from '../ids'
import { ManualClock } from '../lib/clock'
import { log } from '../logger'
import { Rng } from '../../shared/prng'
import { addMonths, DAY_MS, dayKey, daysInPeriod, monthsBetween, periodKey, periodRange } from '../../shared/time'
import { closeMonth, setState } from './calendar'
import { initialState } from './fundamentals'
import { ladder } from './quoting'
import { HISTORY_MONTHS, priceListing, WORLD, type WorldCreator } from './world'

export interface House {
  /** The market maker. */
  mm: string
  /** Retail-crowd bots that subscribe to offerings and trade. */
  crowd: string[]
  /** The pre-built demo portfolio. */
  demo: string
  /** The demo operations account. */
  ops: string
}

type DemoStep =
  | { monthsAgo: number; day: number; kind: 'deposit'; usd: number }
  | { monthsAgo: number; day: number; kind: 'buy'; ticker: string; usd: number }
  | { monthsAgo: number; day: number; kind: 'subscribe'; ticker: string; usd: number }
  | { monthsAgo: number; day: number; kind: 'sell'; ticker: string; fraction: number }

/** What the demo investor did, relative to today. */
const DEMO_SCRIPT: DemoStep[] = [
  { monthsAgo: 14, day: 3, kind: 'deposit', usd: 25_000 },
  { monthsAgo: 14, day: 6, kind: 'buy', ticker: 'CRCT', usd: 4_200 },
  { monthsAgo: 13, day: 9, kind: 'buy', ticker: 'THYM', usd: 3_800 },
  { monthsAgo: 11, day: 14, kind: 'buy', ticker: 'PXLM', usd: 3_000 },
  { monthsAgo: 10, day: 5, kind: 'buy', ticker: 'REPT', usd: 3_300 },
  { monthsAgo: 8, day: 20, kind: 'buy', ticker: 'NBUS', usd: 1_600 },
  { monthsAgo: 7, day: 11, kind: 'buy', ticker: 'ORBT', usd: 2_600 },
  { monthsAgo: 5, day: 8, kind: 'sell', ticker: 'PXLM', fraction: 0.4 },
  { monthsAgo: 4, day: 16, kind: 'buy', ticker: 'PTCH', usd: 2_400 },
  { monthsAgo: 2, day: 4, kind: 'subscribe', ticker: 'KILN', usd: 1_500 },
  { monthsAgo: 1, day: 12, kind: 'buy', ticker: 'LING', usd: 1_200 },
]

const OPEN_DAY = 2
const SETTLE_DAY = 12
const pad = (n: number) => String(n).padStart(2, '0')
const at = (day: string, hour = 12) => new Date(`${day}T${pad(hour)}:00:00.000Z`)

interface Live {
  id: string
  ticker: string
  price: number
  prevClose: number
  sentiment: number
  fair: number
  issued: number
  listedDay: string
}

export async function seedWorld(db: Db, config: Config, now: Date): Promise<House> {
  const started = Date.now()
  const clock = new ManualClock(now)
  const ctx: EngineCtx = { clock, config }
  const rng = new Rng(config.sim.seed)
  const seed = config.sim.seed
  const run = <T>(fn: (tx: Tx, fx: Effects) => Promise<T>) => db.tx((tx) => fn(tx, new Effects()))

  const nowPeriod = periodKey(now)
  const today = dayKey(now)
  const firstPeriod = addMonths(nowPeriod, -HISTORY_MONTHS)

  // ------------------------------------------------------ house accounts --
  clock.set(at(`${firstPeriod}-01`, 0))
  const house = await run(async (tx) => {
    await ensureSystemAccounts(tx)
    const mm = await createUser(tx, { displayName: 'CX Market Maker', email: 'mm@bots.creatorx.local', role: 'bot' })
    await depositPaper(tx, mm.id, 500_000_000, clock.now(), { memo: 'Market-making capital' })
    const crowd: string[] = []
    for (let i = 1; i <= 24; i++) {
      const bot = await createUser(tx, {
        displayName: `Investor ${String.fromCharCode(64 + Math.ceil(i / 9))}${pad(i)}`,
        email: `crowd${pad(i)}@bots.creatorx.local`,
        role: 'bot',
      })
      await depositPaper(tx, bot.id, 40_000_000, clock.now(), { memo: 'Simulated investor capital' })
      crowd.push(bot.id)
    }
    const ops = await createUser(tx, { displayName: 'Ops Desk', email: 'ops@demo.creatorx.local', role: 'admin' })
    const demo = await createUser(tx, { displayName: 'Demo Investor', email: 'investor@demo.creatorx.local' })
    return { mm: mm.id, crowd, ops: ops.id, demo: demo.id } satisfies House
  })

  // ------------------------------------------------------------ creators --
  const creatorId = new Map<string, string>()
  await run(async (tx) => {
    for (const c of WORLD) {
      const id = newId('crt')
      creatorId.set(c.slug, id)
      await tx.query(
        `INSERT INTO creators (id, slug, name, handle, category, tagline, bio, hue, platforms, verified, sim_params, sim_state)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, TRUE, $10::jsonb, $11::jsonb)`,
        [
          id,
          c.slug,
          c.name,
          c.handle,
          c.category,
          c.tagline,
          c.bio,
          c.hue,
          JSON.stringify(c.platforms),
          JSON.stringify(c.sim),
          JSON.stringify(initialState(c.sim)),
        ],
      )
      await ensureAccount(tx, ACCT.earnings(id), 'creator_earnings')
      await ensureAccount(tx, ACCT.proceeds(id), 'creator_proceeds')
    }
  })

  // ------------------------------------------------------------- helpers --
  async function openListing(c: WorldCreator, status: 'live' | 'upcoming', opensAt: Date) {
    const id = creatorId.get(c.slug)!
    const l = c.listing
    const fair = await contractFairValue(db, id, {
      eligible: l.eligible,
      revenueShareBps: l.revenueShareBps,
      termMonths: l.termMonths,
    })
    if (!fair) throw new Error(`${c.slug} has no revenue history to price`)
    const { shares, priceCents } = priceListing(fair.valuation.fairValueCents * l.priceToFair, l.targetPriceCents)
    const ids = await run(async (tx) => {
      const created = await createListing(tx, ctx, {
        creatorId: id,
        ticker: l.ticker,
        revenueShareBps: l.revenueShareBps,
        termMonths: l.termMonths,
        eligibleSources: l.eligible,
        shares,
        priceCents,
        minShares: Math.ceil((shares * MIN_FILL_BPS) / 10_000),
        opensAt,
        closesAt: new Date(opensAt.getTime() + OFFERING_DAYS * DAY_MS),
        useOfFunds: l.useOfFunds,
        status,
      })
      await refreshValuation(tx, created.securityId)
      return created
    })
    return { ...ids, shares, priceCents }
  }

  /** Subscribe bots until `target` of the offering is taken: the market maker first, then the crowd. */
  async function fill(offeringId: string, shares: number, target: number): Promise<void> {
    let left = Math.round(shares * target)
    const anchor = Math.min(left, Math.floor(shares * 0.15))
    if (anchor > 0) {
      await run((tx, fx) => subscribe(tx, ctx, { userId: house.mm, offeringId, shares: anchor }, fx))
      left -= anchor
    }
    while (left > 0) {
      const lot = Math.min(left, Math.max(1, Math.round(shares * rng.range(0.01, 0.06))))
      await run((tx, fx) => subscribe(tx, ctx, { userId: rng.pick(house.crowd), offeringId, shares: lot }, fx))
      left -= lot
    }
  }

  const live = new Map<string, Live>()
  const demo = { cash: 0, escrow: 0, holdings: new Map<string, number>(), active: false }
  async function syncDemo(): Promise<void> {
    demo.cash = (await db.query('SELECT balance_cents AS b FROM accounts WHERE id = $1', [ACCT.cash(house.demo)]))[0].b
    demo.escrow = (
      await db.query(
        `SELECT COALESCE(SUM(amount_cents), 0)::bigint AS s FROM subscriptions WHERE user_id = $1 AND status = 'committed'`,
        [house.demo],
      )
    )[0].s
    demo.holdings = new Map(
      (
        await db.query(
          `SELECT s.ticker, p.quantity FROM positions p JOIN securities s ON s.id = p.security_id
           WHERE p.user_id = $1 AND p.quantity > 0`,
          [house.demo],
        )
      ).map((r) => [r.ticker as string, r.quantity as number]),
    )
  }

  async function mmInventory(securityId: string): Promise<number> {
    const row = (
      await db.query('SELECT quantity - reserved AS free FROM positions WHERE user_id = $1 AND security_id = $2', [
        house.mm,
        securityId,
      ])
    )[0]
    return row?.free ?? 0
  }

  /** The demo investor trades against the market maker's quotes, through the engine. */
  async function demoTrade(s: Live, side: 'buy' | 'sell', quantity: number): Promise<void> {
    if (quantity < 1) return
    const quotes = ladder({ refCents: s.price, inventory: await mmInventory(s.id), issued: s.issued, levels: 8, depth: 3 })
    await run((tx, fx) => replaceQuotes(tx, ctx, house.mm, s.id, quotes, fx))
    await run((tx, fx) => placeOrder(tx, ctx, { userId: house.demo, securityId: s.id, side, type: 'market', quantity }, fx))
    await run((tx, fx) => cancelLiveOrders(tx, { userId: house.mm, securityId: s.id }, fx))
  }

  // ------------------------------------------------------------ timeline --
  const periods = periodRange(firstPeriod, nowPeriod)
  const pendingSettle: { offeringId: string; securityId: string; ticker: string; price: number }[] = []
  const offeringBySlug = new Map<string, string>()

  for (let i = 0; i < periods.length; i++) {
    const period = periods[i]
    const monthsAgo = monthsBetween(period, nowPeriod)
    const lastDay = period === nowPeriod ? Number(today.slice(8, 10)) : daysInPeriod(period)

    // The 1st: last month closes — revenue is reported, contracts pay, everything is revalued.
    clock.set(at(`${period}-01`, 6))
    if (i > 0) {
      const closed = await run((tx, fx) => closeMonth(tx, ctx, periods[i - 1], seed, fx))
      const fairs = await db.query(`SELECT id, fair_value_cents FROM securities WHERE status = 'trading'`)
      const fairById = new Map(fairs.map((r) => [r.id as string, r.fair_value_cents as number]))
      for (const s of live.values()) {
        s.fair = fairById.get(s.id) ?? s.fair
        s.sentiment += closed.shocks.get(s.id) ?? 0
      }
      if (demo.active) await syncDemo()
    }

    const listingNow = WORLD.filter((c) => c.listing.stage === 'listed' && c.listing.when === monthsAgo)
    const candles: unknown[][] = []
    const snapshots: unknown[][] = []

    for (let d = 1; d <= lastDay; d++) {
      const day = `${period}-${pad(d)}`
      clock.set(at(day))

      if (d === OPEN_DAY) {
        for (const c of listingNow) {
          const o = await openListing(c, 'live', at(day, 9))
          offeringBySlug.set(c.slug, o.offeringId)
          pendingSettle.push({ offeringId: o.offeringId, securityId: o.securityId, ticker: c.listing.ticker, price: o.priceCents })
        }
      }
      if (d === OPEN_DAY + 3) {
        for (const c of listingNow) {
          const offeringId = offeringBySlug.get(c.slug)!
          const shares = (await db.query('SELECT shares_offered AS n FROM offerings WHERE id = $1', [offeringId]))[0].n
          // Leave room for the demo investor where the script has them subscribing.
          const reserve = DEMO_SCRIPT.some((s) => s.kind === 'subscribe' && s.ticker === c.listing.ticker) ? 0.03 : 0
          await fill(offeringId, shares, Math.max(0, c.listing.fill - reserve))
        }
      }

      for (const step of DEMO_SCRIPT) {
        if (step.monthsAgo !== monthsAgo || step.day !== d) continue
        if (step.kind === 'deposit') {
          await run((tx) => depositPaper(tx, house.demo, step.usd * 100, clock.now(), { memo: 'Opening deposit' }))
          demo.active = true
        } else if (step.kind === 'subscribe') {
          const pending = pendingSettle.find((p) => p.ticker === step.ticker)
          if (pending) {
            const shares = Math.floor((step.usd * 100) / pending.price)
            await run((tx, fx) => subscribe(tx, ctx, { userId: house.demo, offeringId: pending.offeringId, shares }, fx))
          }
        } else {
          const s = live.get(step.ticker)
          if (s) {
            const quantity =
              step.kind === 'buy'
                ? Math.floor((step.usd * 100) / (s.price * 1.02))
                : Math.round((demo.holdings.get(step.ticker) ?? 0) * step.fraction)
            await demoTrade(s, step.kind, quantity)
          }
        }
        await syncDemo()
      }

      if (d === SETTLE_DAY) {
        for (const p of pendingSettle.splice(0)) {
          const outcome = await run((tx, fx) => settleOffering(tx, ctx, p.offeringId, fx))
          if (outcome !== 'funded') throw new Error(`seed: ${p.ticker} offering did not fund`)
          const row = (await db.query('SELECT issued_shares, fair_value_cents FROM securities WHERE id = $1', [p.securityId]))[0]
          live.set(p.ticker, {
            id: p.securityId,
            ticker: p.ticker,
            price: p.price,
            prevClose: p.price,
            sentiment: 0.03,
            fair: row.fair_value_cents,
            issued: row.issued_shares,
            listedDay: day,
          })
        }
        if (demo.active) await syncDemo()
      }

      // Between real events, daily prices follow fair value and a slow-moving sentiment.
      for (const s of live.values()) {
        if (day <= s.listedDay) continue
        s.sentiment = s.sentiment * 0.96 + 0.016 * rng.normal()
        const ref = s.fair * Math.exp(s.sentiment)
        const close = Math.max(1, Math.round(ref * Math.exp(0.004 * rng.normal())))
        const open = s.price
        const high = Math.round(Math.max(open, close) * (1 + Math.abs(rng.normal()) * 0.005))
        const low = Math.max(1, Math.round(Math.min(open, close) * (1 - Math.abs(rng.normal()) * 0.005)))
        const volume = Math.max(1, Math.round(s.issued * 0.012 * Math.exp(0.6 * rng.normal())))
        candles.push([s.id, day, open, high, low, close, volume, s.fair])
        s.prevClose = s.price
        s.price = close
      }

      if (demo.active) {
        let equity = demo.cash + demo.escrow
        for (const [ticker, qty] of demo.holdings) equity += qty * (live.get(ticker)?.price ?? 0)
        snapshots.push([house.demo, day, equity, demo.cash])
      }
    }

    await run(async (tx) => {
      await insertMany(
        tx,
        'candles',
        ['security_id', 'day', 'open_cents', 'high_cents', 'low_cents', 'close_cents', 'volume', 'fair_value_cents'],
        candles,
        `ON CONFLICT (security_id, day) DO UPDATE SET
           high_cents = GREATEST(candles.high_cents, EXCLUDED.high_cents),
           low_cents = LEAST(candles.low_cents, EXCLUDED.low_cents),
           close_cents = EXCLUDED.close_cents,
           volume = candles.volume + EXCLUDED.volume`,
      )
      await insertMany(tx, 'portfolio_snapshots', ['user_id', 'day', 'equity_cents', 'cash_cents'], snapshots)
    })
  }

  // ----------------------------------------------------------------- now --
  clock.set(now)
  await run(async (tx) => {
    for (const s of live.values()) {
      await tx.query(
        'UPDATE securities SET last_price_cents = $2, prev_close_cents = $3, sentiment = $4 WHERE id = $1',
        [s.id, s.price, s.prevClose, s.sentiment],
      )
    }
  })

  // Offerings open right now, part-subscribed, and ones still to come.
  for (const c of WORLD) {
    if (c.listing.stage === 'live') {
      const opensAt = new Date(now.getTime() - c.listing.when * DAY_MS)
      clock.set(new Date(opensAt.getTime() + DAY_MS / 2))
      const o = await openListing(c, 'live', opensAt)
      await fill(o.offeringId, o.shares, c.listing.fill)
    } else if (c.listing.stage === 'upcoming') {
      clock.set(now)
      await openListing(c, 'upcoming', new Date(now.getTime() + c.listing.when * DAY_MS))
    }
  }
  clock.set(now)

  // The market maker's opening quotes.
  for (const s of live.values()) {
    const quotes = ladder({ refCents: s.price, inventory: await mmInventory(s.id), issued: s.issued })
    await run((tx, fx) => replaceQuotes(tx, ctx, house.mm, s.id, quotes, fx))
  }

  await run(async (tx) => {
    // The demo investor has "seen" all but their most recent notifications.
    await tx.query(
      `UPDATE notifications SET read_at = now()
       WHERE user_id = $1 AND seq <= (SELECT MAX(seq) FROM notifications WHERE user_id = $1) - 4`,
      [house.demo],
    )
    // In their fiction the invented creators were checked like anyone else; the record says it was simulated.
    await tx.exec(SIMULATED_CHECKS_SQL)
    await setState(tx, 'house', house)
    await setState(tx, 'clock', { simTime: now.toISOString() })
    await setState(tx, 'calendar', { lastDay: today })
    await setState(tx, 'seeded', { seed, at: new Date().toISOString(), today })
  })

  const books = await reconcile(db)
  if (!books.ok) {
    const failed = books.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`)
    throw new Error(`seeded world does not reconcile:\n${failed.join('\n')}`)
  }
  log.info('market seeded', {
    creators: WORLD.length,
    trading: live.size,
    months: periods.length,
    ms: Date.now() - started,
  })
  return house
}

/**
 * The real market's first start: the exchange's own accounts and nothing else.
 * No invented creators, no simulated traders, no history. It fills as real
 * creators apply and pass their checks, and as people sign up.
 */
export async function seedEmpty(db: Db, now: Date): Promise<House> {
  const house: House = { mm: '', crowd: [], demo: '', ops: '' }
  const today = dayKey(now)
  await db.tx(async (tx) => {
    await ensureSystemAccounts(tx)
    await setState(tx, 'house', house)
    await setState(tx, 'clock', { simTime: now.toISOString() })
    await setState(tx, 'calendar', { lastDay: today })
    await setState(tx, 'seeded', { empty: true, at: new Date().toISOString(), today })
  })
  return house
}
