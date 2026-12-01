/**
 * The supply side: a creator applies to list a slice of their future revenue.
 *
 * An application is a pitch, not a fact. It opens a set of checks (see
 * verification.ts) and nothing reaches investors until they have passed.
 *
 * In the simulated market the creator is invented too, so a plausible track
 * record is generated around the pitch and a model plays out their future. In
 * a real market nothing is invented: the track record is the statements the
 * creator submits and staff confirm.
 */
import { hashString, Rng } from '../../shared/prng'
import { addMonths, DAY_MS, periodKey } from '../../shared/time'
import { CATEGORIES, type StudioApplication } from '../../shared/types'
import { normalizeMix, seasonalFactor, SOURCES, type SourceMix } from '../../shared/valuation'
import { monthIndex } from '../../shared/time'
import { maybeOne, one, type Tx } from '../db'
import { fail } from '../errors'
import { newId } from '../ids'
import { initialState, simulateMonth, type SimParams } from '../sim/fundamentals'
import { type Effects, type EngineCtx, notify } from './context'
import { recordRevenueReport } from './distributions'
import { claimInvite, redeemInvite } from './invites'
import { createListing, MIN_FILL_BPS, OFFERING_DAYS } from './offerings'
import { refreshValuation } from './valuations'
import { startVerification } from './verification'

export const STUDIO_LIMITS = {
  minMonthlyRevenueCents: 50_000,
  maxMonthlyRevenueCents: 500_000_000,
  minRaiseCents: 500_000,
  maxRaiseCents: 500_000_000,
  minShareBps: 100,
  maxShareBps: 3000,
  minTermMonths: 12,
  maxTermMonths: 84,
  maxOpenApplications: 2,
  historyMonths: 12,
} as const

const slugify = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'creator'

export interface ApplyOptions {
  worldSeed: number
  /** The market around this creator is the demo's invented one. */
  simulated: boolean
  /** Only creators holding an invitation from staff may apply. */
  inviteOnly?: boolean
  inviteCode?: string
}

export async function applyToList(
  tx: Tx,
  ctx: EngineCtx,
  userId: string,
  app: StudioApplication,
  opts: ApplyOptions,
  fx: Effects,
): Promise<{ offeringId: string; ticker: string }> {
  const { worldSeed } = opts
  const given = (opts.inviteCode ?? app.inviteCode ?? '').trim()
  if (opts.inviteOnly && !given) {
    throw fail.conflict('INVITE_REQUIRED', 'CreatorX is listing creators by invitation for now. Enter the code you were given.')
  }
  const invite = given ? await claimInvite(tx, given) : null
  const L = STUDIO_LIMITS
  const ticker = app.ticker.trim().toUpperCase()
  if (!(CATEGORIES as readonly string[]).includes(app.category)) throw fail.invalid('Pick a category from the list.')
  if (app.monthlyRevenueCents < L.minMonthlyRevenueCents || app.monthlyRevenueCents > L.maxMonthlyRevenueCents) {
    throw fail.invalid('Monthly revenue must be between $500 and $5,000,000.')
  }
  if (app.raiseCents < L.minRaiseCents || app.raiseCents > L.maxRaiseCents) {
    throw fail.invalid('The raise must be between $5,000 and $5,000,000.')
  }
  if (app.revenueShareBps < L.minShareBps || app.revenueShareBps > L.maxShareBps) {
    throw fail.invalid('The revenue share must be between 1% and 30%.')
  }
  if (app.termMonths < L.minTermMonths || app.termMonths > L.maxTermMonths) {
    throw fail.invalid('The term must be between 12 and 84 months.')
  }
  const eligible = SOURCES.filter((s) => app.eligibleSources.includes(s))
  const mix = normalizeMix(Object.fromEntries(SOURCES.map((s) => [s, app.mix[s] ?? 0])) as SourceMix)
  if (eligible.length === 0) throw fail.invalid('Share at least one source of revenue.')
  if (eligible.reduce((a, s) => a + mix[s], 0) < 0.05) {
    throw fail.invalid('The sources you are sharing make up almost none of your income.')
  }

  const open = await one<{ n: number }>(
    tx,
    `SELECT COUNT(*) AS n FROM offerings o JOIN securities s ON s.id = o.security_id
     JOIN creators c ON c.id = s.creator_id
     WHERE c.owner_user_id = $1 AND o.status IN ('in_review', 'upcoming', 'live')`,
    [userId],
  )
  if (open.n >= L.maxOpenApplications) {
    throw fail.conflict('TOO_MANY_APPLICATIONS', 'You already have applications in progress. Let those finish first.')
  }

  let slug = slugify(app.name)
  if (await maybeOne(tx, 'SELECT 1 FROM creators WHERE slug = $1', [slug])) slug = `${slug}-${newId('x', 3).slice(2)}`

  const now = ctx.clock.now()
  const period = periodKey(now)
  const creatorId = newId('crt')
  const insertCreator = (source: 'simulated' | 'statements', simParams: object, simState: object) =>
    tx.query(
      `INSERT INTO creators (id, slug, name, handle, category, tagline, bio, hue, platforms, verified, owner_user_id,
                             revenue_source, sim_params, sim_state)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, FALSE, $10, $11, $12::jsonb, $13::jsonb)`,
      [
        creatorId,
        slug,
        app.name.trim(),
        `@${app.handle.trim().replace(/^@/, '')}`,
        app.category,
        app.tagline.trim(),
        app.bio.trim(),
        hashString(slug) % 360,
        JSON.stringify([{ platform: 'YouTube', share: 1 }]),
        userId,
        source,
        JSON.stringify(simParams),
        JSON.stringify(simState),
      ],
    )

  if (!opts.simulated) {
    // A real creator: nothing about them is invented. Their track record will be the statements
    // they submit and staff confirm, and so will every month after listing.
    await insertCreator('statements', {}, {})
  } else {
    // The model behind this invented creator's future. What actually happens will differ from the pitch.
    const rng = new Rng(`${worldSeed}:${slug}`)
    const stated = app.growthAnnualBps / 10_000
    const sim: SimParams = {
      baseRevenueCents: app.monthlyRevenueCents / Math.pow(1 + Math.max(-0.5, stated), 1),
      growthAnnual: stated,
      growthHalfLifeMonths: 24,
      terminalGrowth: 0.04,
      volatility: 0.12,
      seasonality: 0.9,
      mix,
      viralProb: 0.03,
      slumpProb: 0.03,
      subscribers: Math.max(100, Math.round(app.subscribers / Math.pow(1 + Math.max(-0.5, stated) * 0.8, 1))),
      engagementBps: Math.round(rng.range(380, 720)),
      uploadsPerMonth: Math.round(rng.range(4, 12)),
      uploadJitter: rng.range(0.08, 0.3),
    }

    // A twelve-month track record that ends at the revenue in the pitch.
    let state = initialState(sim)
    const months = []
    for (let i = L.historyMonths; i >= 1; i--) {
      const p = addMonths(period, -i)
      // The record is drawn calmer than the future will be, so the model's read of it matches what the creator was shown.
      const m = simulateMonth({ ...sim, volatility: sim.volatility * 0.45, viralProb: 0, slumpProb: 0 }, state, p, `${worldSeed}:${slug}`, app.name)
      state = m.state
      months.push({ period: p, m })
    }
    const recent = months.slice(-3)
    const recentAvg =
      recent.reduce(
        (a, { period: p, m }) =>
          a + (m.adsCents + m.sponsorsCents + m.merchCents + m.membershipsCents) / seasonalFactor(monthIndex(p), mix),
        0,
      ) / recent.length
    const lastSeason = seasonalFactor(monthIndex(addMonths(period, -1)), mix)
    const scale = recentAvg > 0 ? app.monthlyRevenueCents / lastSeason / recentAvg : 1
    const subsScale = state.subscribers > 0 ? app.subscribers / state.subscribers : 1

    await insertCreator(
      'simulated',
      // Reality is usually a little less rosy than the pitch.
      { ...sim, growthAnnual: stated * rng.range(0.55, 1.0) },
      { ...state, level: state.level * scale, subscribers: Math.round(state.subscribers * subsScale) },
    )
    for (const { period: p, m } of months) {
      await recordRevenueReport(
        tx,
        ctx,
        {
          creatorId,
          period: p,
          adsCents: Math.round(m.adsCents * scale),
          sponsorsCents: Math.round(m.sponsorsCents * scale),
          merchCents: Math.round(m.merchCents * scale),
          membershipsCents: Math.round(m.membershipsCents * scale),
          subscribers: Math.round(m.subscribers * subsScale),
          views: Math.round(m.views * subsScale),
          engagementBps: m.engagementBps,
          uploads: m.uploads,
        },
        { collect: false },
      )
    }
  }

  // Shares are sized so the offer price lands near $10.
  const shares = Math.max(500, Math.round(app.raiseCents / 1000 / 100) * 100)
  const priceCents = Math.max(100, Math.round(app.raiseCents / shares))
  const opensAt = new Date(now.getTime() + DAY_MS)
  const { offeringId, securityId } = await createListing(tx, ctx, {
    creatorId,
    ticker,
    revenueShareBps: app.revenueShareBps,
    termMonths: app.termMonths,
    eligibleSources: eligible,
    shares,
    priceCents,
    minShares: Math.ceil((shares * MIN_FILL_BPS) / 10_000),
    opensAt,
    closesAt: new Date(opensAt.getTime() + OFFERING_DAYS * DAY_MS),
    useOfFunds: app.useOfFunds.trim(),
    status: 'in_review',
  })
  if (invite) await redeemInvite(tx, invite, userId, offeringId)
  await startVerification(tx, ctx, offeringId, creatorId, {
    monthlyRevenueCents: app.monthlyRevenueCents,
    growthAnnualBps: app.growthAnnualBps,
    subscribers: app.subscribers,
  })
  await refreshValuation(tx, securityId)

  await notify(tx, fx, {
    userId,
    type: 'application',
    title: `${ticker} application received`,
    body: 'Four checks stand between it and investors: your channel, your revenue, the agreement and collection. Start in the Studio.',
    data: { ticker, offeringId },
    simTime: now,
  })
  fx.marketChanged = true
  return { offeringId, ticker }
}
