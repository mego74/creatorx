/**
 * Gatekeeping. Before an offering may open, the application behind it has to
 * pass four checks:
 *
 *   channel     the channel belongs to the applicant (a code placed on it)
 *   revenue     the revenue is what they say (statements, confirmed by staff)
 *   agreement   the revenue-share agreement is signed
 *   collection  the revenue share can be collected at source
 *
 * The creator does their part; staff confirm the two things only staff can
 * vouch for. Every step records who did it, how and when.
 */
import { createHash, randomBytes } from 'node:crypto'
import { addMonths, periodKey } from '../../shared/time'
import type {
  ChannelMethod,
  CollectionMethod,
  Gates,
  RevenueMethod,
  StatementFigures,
  StatementView,
  VerificationSummary,
  VerificationView,
} from '../../shared/types'
import type { Source } from '../../shared/valuation'
import { agreementText, statementFlags, type PitchFigures } from '../../shared/verification'
import { insertMany, maybeOne, type Queryable, type Row, type Tx } from '../db'
import { fail } from '../errors'
import type { EngineCtx } from './context'
import { refreshValuation } from './valuations'

/** Months of track record an application must cover. */
export const TRACK_RECORD_MONTHS = 12

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null)

/** A code only this application knows, to be placed on the channel it claims. */
const newChannelCode = (): string => {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789'
  return `creatorx-${[...randomBytes(10)].map((b) => alphabet[b % alphabet.length]).join('')}`
}

/** Open the checks on a new application. `pitch` is what the applicant claimed, kept to compare with what is confirmed. */
export async function startVerification(
  tx: Tx,
  ctx: EngineCtx,
  offeringId: string,
  creatorId: string,
  pitch: PitchFigures,
): Promise<void> {
  await tx.query(
    'INSERT INTO verifications (offering_id, creator_id, applied_at, channel_code, pitch) VALUES ($1, $2, $3, $4, $5::jsonb)',
    [offeringId, creatorId, ctx.clock.now(), newChannelCode(), JSON.stringify(pitch)],
  )
}

const SELECT = `
  SELECT v.*, c.handle, c.owner_user_id, c.name AS creator_name, c.revenue_source,
         o.status AS offering_status, o.security_id
  FROM verifications v JOIN creators c ON c.id = v.creator_id JOIN offerings o ON o.id = v.offering_id`

const gatesOf = (r: Row): Gates => ({
  channel: r.channel_status,
  revenue: r.revenue_status,
  agreement: r.agreement_status,
  collection: r.collection_status,
})

const passed = (g: Gates): boolean =>
  g.channel === 'verified' && g.revenue === 'verified' && g.agreement === 'signed' && g.collection === 'authorized'

/** What is still missing before an application may be approved, in the order a reviewer works through it. */
function missing(g: Gates): string[] {
  const out: string[] = []
  if (g.channel !== 'verified') out.push('channel ownership')
  if (g.revenue !== 'verified') out.push('confirmed revenue')
  if (g.agreement !== 'signed') out.push('the signed agreement')
  if (g.collection !== 'authorized') out.push('collection authorisation')
  return out
}

/** The months a new application's track record must cover: the twelve before the month it applied in. */
export function trackRecordPeriods(appliedAt: Date): string[] {
  const applied = periodKey(appliedAt)
  return Array.from({ length: TRACK_RECORD_MONTHS }, (_, i) => addMonths(applied, i - TRACK_RECORD_MONTHS))
}

const toStatement = (r: Row): StatementView => ({
  period: r.period,
  ads: r.ads_cents,
  sponsors: r.sponsors_cents,
  merch: r.merch_cents,
  memberships: r.memberships_cents,
  status: r.status,
})

function toView(r: Row, statements: StatementView[]): VerificationView {
  const gates = gatesOf(r)
  const handle = String(r.handle).replace(/^@/, '')
  return {
    offeringId: r.offering_id,
    gates,
    ready: passed(gates),
    awaitingReview:
      (gates.channel === 'claimed' || gates.channel === 'verified') &&
      (gates.revenue === 'submitted' || gates.revenue === 'verified') &&
      gates.agreement === 'signed' &&
      gates.collection === 'authorized',
    simulated: r.channel_method === 'demo' || r.revenue_method === 'demo' || r.collection_method === 'demo',
    channel: {
      code: r.channel_code,
      handle: `@${handle}`,
      url: `https://www.youtube.com/@${encodeURIComponent(handle)}`,
      status: r.channel_status,
      method: r.channel_method,
      note: r.channel_note,
      at: iso(r.channel_at),
      evidence: r.channel_evidence ?? {},
    },
    revenue: {
      status: r.revenue_status,
      method: r.revenue_method,
      evidence: r.revenue_evidence,
      note: r.revenue_note,
      at: iso(r.revenue_at),
      generated: r.revenue_source === 'simulated',
      periods: trackRecordPeriods(r.applied_at),
      statements,
      flags: statementFlags(statements, r.pitch as PitchFigures),
    },
    agreement: { status: r.agreement_status, hash: r.agreement_hash, signedName: r.agreement_name, signedAt: iso(r.agreement_at) },
    collection: { status: r.collection_status, method: r.collection_method, at: iso(r.collection_at) },
  }
}

/**
 * The columns `summarize` reads, for a query that has the verifications table
 * as `v` and the creators table as `c`.
 */
export const SUMMARY_COLUMNS = `
  v.channel_status, v.channel_method, v.channel_at, v.revenue_status, v.revenue_method, v.revenue_at,
  v.agreement_status, v.agreement_at, v.agreement_hash, v.collection_status, v.collection_method, v.collection_at,
  (SELECT COUNT(*) FROM revenue_reports rr WHERE rr.creator_id = c.id) AS revenue_months`

/** What anyone may know about how a listing was checked: outcomes and methods, none of the working details. */
export function summarize(r: Row): VerificationSummary {
  const gates: Gates = {
    channel: r.channel_status ?? 'pending',
    revenue: r.revenue_status ?? 'pending',
    agreement: r.agreement_status ?? 'pending',
    collection: r.collection_status ?? 'pending',
  }
  return {
    gates,
    verified: passed(gates),
    simulated: r.channel_method === 'demo' || r.revenue_method === 'demo' || r.collection_method === 'demo',
    channelMethod: r.channel_method ?? null,
    channelAt: iso(r.channel_at ?? null),
    revenueMethod: r.revenue_method ?? null,
    revenueAt: iso(r.revenue_at ?? null),
    revenueMonths: r.revenue_months ?? 0,
    agreementAt: iso(r.agreement_at ?? null),
    agreementHash: r.agreement_hash ?? null,
    collectionMethod: r.collection_method ?? null,
    collectionAt: iso(r.collection_at ?? null),
  }
}

/** Who an application belongs to, for telling them what staff decided. */
export async function applicantOf(
  q: Queryable,
  offeringId: string,
): Promise<{ userId: string | null; creatorId: string; ticker: string; pitch: PitchFigures }> {
  const r = await maybeOne(
    q,
    `SELECT c.owner_user_id, c.id AS creator_id, s.ticker, v.pitch FROM verifications v JOIN creators c ON c.id = v.creator_id
     JOIN offerings o ON o.id = v.offering_id JOIN securities s ON s.id = o.security_id WHERE v.offering_id = $1`,
    [offeringId],
  )
  if (!r) throw fail.notFound('That application')
  return { userId: r.owner_user_id, creatorId: r.creator_id, ticker: r.ticker, pitch: r.pitch as PitchFigures }
}

/** The statements behind an application's track record, oldest first. */
async function trackRecord(q: Queryable, v: Row): Promise<Row[]> {
  return q.query('SELECT * FROM revenue_statements WHERE creator_id = $1 AND period = ANY($2::text[]) ORDER BY period', [
    v.creator_id,
    trackRecordPeriods(v.applied_at),
  ])
}

export async function loadVerification(q: Queryable, offeringId: string): Promise<VerificationView> {
  const row = await maybeOne(q, `${SELECT} WHERE v.offering_id = $1`, [offeringId])
  if (!row) throw fail.notFound('That application')
  return toView(row, (await trackRecord(q, row)).map(toStatement))
}

/** Refuse to open an offering whose application has not passed every check. */
export async function assertVerified(tx: Tx, offeringId: string): Promise<void> {
  const row = await maybeOne(tx, `${SELECT} WHERE v.offering_id = $1 FOR UPDATE OF v`, [offeringId])
  if (!row) throw fail.notFound('That application')
  const left = missing(gatesOf(row))
  if (left.length > 0) {
    throw fail.conflict('NOT_VERIFIED', `This application cannot be approved yet. Still missing: ${left.join(', ')}.`)
  }
}

// ------------------------------------------------------------ the steps ----

/**
 * The verification row for an application that is still being checked, locked.
 * With `ownerId`, anyone but the applicant is told it does not exist.
 */
async function open(tx: Tx, offeringId: string, ownerId?: string): Promise<Row> {
  const row = await maybeOne(tx, `${SELECT} WHERE v.offering_id = $1 FOR UPDATE OF v`, [offeringId])
  if (!row || (ownerId !== undefined && row.owner_user_id !== ownerId)) throw fail.notFound('That application')
  if (row.offering_status !== 'in_review') {
    throw fail.conflict('APPLICATION_CLOSED', 'This application has already been decided.')
  }
  return row
}

/** The creator says the code is on their channel and asks for it to be checked. */
export async function claimChannel(tx: Tx, _ctx: EngineCtx, offeringId: string, userId: string): Promise<void> {
  const v = await open(tx, offeringId, userId)
  if (v.channel_status === 'verified') throw fail.conflict('ALREADY_VERIFIED', 'Your channel is already verified.')
  await tx.query(
    `UPDATE verifications SET channel_status = 'claimed', channel_method = NULL, channel_note = NULL, channel_by = NULL,
                              channel_at = NULL, channel_evidence = '{}'
     WHERE offering_id = $1`,
    [offeringId],
  )
}

export interface ChannelDecision {
  verified: boolean
  method: ChannelMethod
  note?: string
  /** What the check found (channel title, audience, where the code was). */
  evidence?: Record<string, unknown>
}

/** Record the outcome of checking a channel. `by` is the reviewer, or null for an automatic check. */
export async function decideChannel(
  tx: Tx,
  ctx: EngineCtx,
  offeringId: string,
  by: string | null,
  decision: ChannelDecision,
): Promise<void> {
  await open(tx, offeringId)
  await tx.query(
    `UPDATE verifications SET channel_status = $2, channel_method = $3, channel_note = $4, channel_by = $5, channel_at = $6,
                              channel_evidence = $7::jsonb
     WHERE offering_id = $1`,
    [
      offeringId,
      decision.verified ? 'verified' : 'failed',
      decision.method,
      decision.note?.trim() || null,
      by,
      ctx.clock.now(),
      JSON.stringify(decision.evidence ?? {}),
    ],
  )
}

export interface RevenueSubmission {
  /** Where the proof of the figures can be seen. */
  evidence: string
  /** One entry for each month of the track record. An invented creator may omit them. */
  statements?: StatementFigures[]
  /** Typical monthly views and uploads, if the creator states them. */
  monthlyViews?: number
  uploadsPerMonth?: number
}

const MAX_MONTHLY_CENTS = 100_000_000_00

function checkStatements(statements: StatementFigures[], periods: string[]): void {
  const wanted = new Set(periods)
  const seen = new Set(statements.map((m) => m.period))
  if (statements.length !== periods.length || seen.size !== periods.length || [...seen].some((p) => !wanted.has(p))) {
    throw fail.invalid(`State each of the ${periods.length} months from ${periods[0]} to ${periods[periods.length - 1]}, once.`)
  }
  for (const m of statements) {
    for (const cents of [m.ads, m.sponsors, m.merch, m.memberships]) {
      if (!Number.isSafeInteger(cents) || cents < 0 || cents > MAX_MONTHLY_CENTS) {
        throw fail.invalid('Every amount must be a whole number of cents, zero or more.')
      }
    }
  }
  if (statements.every((m) => m.ads + m.sponsors + m.merch + m.memberships === 0)) {
    throw fail.invalid('These statements show no revenue at all.')
  }
}

/** The creator states their track record, month by month, and says where the proof is. */
export async function submitRevenue(
  tx: Tx,
  ctx: EngineCtx,
  offeringId: string,
  userId: string,
  input: RevenueSubmission,
): Promise<void> {
  const v = await open(tx, offeringId, userId)
  if (v.revenue_status === 'verified') throw fail.conflict('ALREADY_VERIFIED', 'Your revenue is already confirmed.')
  const periods = trackRecordPeriods(v.applied_at)
  const simulated = v.revenue_source === 'simulated'
  const evidence = input.evidence.trim()
  const pitch = v.pitch as PitchFigures

  let rows: unknown[][]
  if (input.statements === undefined) {
    if (!simulated) throw fail.invalid('State your revenue for each of the twelve months.')
    // An invented creator has no books of their own: their statements are the record generated for them.
    const record = await tx.query('SELECT * FROM revenue_reports WHERE creator_id = $1 AND period = ANY($2::text[])', [
      v.creator_id,
      periods,
    ])
    rows = record.map((r) => [r.period, r.ads_cents, r.sponsors_cents, r.merch_cents, r.memberships_cents, r.subscribers, r.views, r.uploads])
  } else {
    checkStatements(input.statements, periods)
    if (!simulated && evidence.length < 10) throw fail.invalid('Say where the proof of these figures can be seen.')
    const views = Math.max(0, Math.round(input.monthlyViews ?? 0))
    const uploads = Math.max(0, Math.round(input.uploadsPerMonth ?? 0))
    rows = input.statements.map((m) => [m.period, m.ads, m.sponsors, m.merch, m.memberships, pitch.subscribers ?? 0, views, uploads])
  }

  await tx.query('DELETE FROM revenue_statements WHERE creator_id = $1 AND period = ANY($2::text[])', [v.creator_id, periods])
  await insertMany(
    tx,
    'revenue_statements',
    ['creator_id', 'period', 'ads_cents', 'sponsors_cents', 'merch_cents', 'memberships_cents', 'subscribers', 'views', 'uploads', 'evidence', 'submitted_by', 'submitted_at'],
    rows.map((r) => [v.creator_id, ...r, evidence, userId, ctx.clock.now()]),
  )
  await tx.query(
    `UPDATE verifications SET revenue_status = 'submitted', revenue_evidence = $2, revenue_method = NULL, revenue_note = NULL,
                              revenue_by = NULL, revenue_at = NULL
     WHERE offering_id = $1`,
    [offeringId, evidence],
  )
}

export interface RevenueDecision {
  verified: boolean
  /** How the figures were checked. */
  method: RevenueMethod
  note?: string
}

/**
 * Engagement is not something a statement carries. Until it is measured, a
 * statement-based creator's audience-quality score is held at neutral.
 */
const UNMEASURED_ENGAGEMENT_BPS = 450

/** Record staff's decision on the stated track record. Confirming it makes it the official record. */
export async function decideRevenue(
  tx: Tx,
  ctx: EngineCtx,
  offeringId: string,
  by: string | null,
  decision: RevenueDecision,
): Promise<void> {
  const v = await open(tx, offeringId)
  if (v.revenue_status !== 'submitted') {
    throw fail.conflict('NOTHING_TO_CONFIRM', 'There are no submitted statements to decide on.')
  }
  const now = ctx.clock.now()
  const note = decision.note?.trim() || null
  const statements = await trackRecord(tx, v)
  const periods = statements.map((m) => m.period as string)

  if (decision.verified) {
    // History from before any contract existed: it is recorded, and no money moves.
    for (const m of statements) {
      await tx.query(
        `INSERT INTO revenue_reports (creator_id, period, ads_cents, sponsors_cents, merch_cents, memberships_cents,
                                      total_cents, subscribers, views, engagement_bps, uploads, reported_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (creator_id, period) DO UPDATE SET
           ads_cents = EXCLUDED.ads_cents, sponsors_cents = EXCLUDED.sponsors_cents, merch_cents = EXCLUDED.merch_cents,
           memberships_cents = EXCLUDED.memberships_cents, total_cents = EXCLUDED.total_cents`,
        [
          v.creator_id,
          m.period,
          m.ads_cents,
          m.sponsors_cents,
          m.merch_cents,
          m.memberships_cents,
          m.ads_cents + m.sponsors_cents + m.merch_cents + m.memberships_cents,
          m.subscribers,
          m.views,
          UNMEASURED_ENGAGEMENT_BPS,
          m.uploads,
          now,
        ],
      )
    }
  }
  await tx.query(
    `UPDATE revenue_statements SET status = $3, method = $4, note = $5, confirmed_by = $6, confirmed_at = $7
     WHERE creator_id = $1 AND period = ANY($2::text[])`,
    [v.creator_id, periods, decision.verified ? 'confirmed' : 'rejected', decision.method, note, by, now],
  )
  await tx.query(
    `UPDATE verifications SET revenue_status = $2, revenue_method = $3, revenue_note = $4, revenue_by = $5, revenue_at = $6
     WHERE offering_id = $1`,
    [offeringId, decision.verified ? 'verified' : 'rejected', decision.method, note, by, now],
  )
  if (decision.verified) await refreshValuation(tx, v.security_id)
}

// --------------------------------------------------------- the agreement ----

export interface Agreement {
  text: string
  /** SHA-256 of the signed text; null until it is signed. */
  hash: string | null
  signedAt: string | null
  signedName: string | null
}

/** The agreement for an offering: the words that were signed, or, before that, the words that will be. */
export async function agreementFor(q: Queryable, offeringId: string): Promise<Agreement> {
  const r = await maybeOne(
    q,
    `SELECT v.agreement_status, v.agreement_text, v.agreement_hash, v.agreement_name, v.agreement_at,
            c.name, c.handle, s.ticker, s.revenue_share_bps, s.term_months, s.eligible_sources,
            o.shares_offered, o.price_cents, o.min_shares, o.placement_fee_bps
     FROM verifications v JOIN creators c ON c.id = v.creator_id JOIN offerings o ON o.id = v.offering_id
     JOIN securities s ON s.id = o.security_id WHERE v.offering_id = $1`,
    [offeringId],
  )
  if (!r) throw fail.notFound('That agreement')
  const text =
    (r.agreement_text as string | null) ??
    agreementText({
      creatorName: r.name,
      handle: r.handle,
      ticker: r.ticker,
      revenueShareBps: r.revenue_share_bps,
      termMonths: r.term_months,
      eligibleSources: r.eligible_sources as Source[],
      shares: r.shares_offered,
      priceCents: r.price_cents,
      minShares: r.min_shares,
      placementFeeBps: r.placement_fee_bps,
    })
  const signed = r.agreement_status === 'signed'
  return { text, hash: signed ? r.agreement_hash : null, signedAt: signed ? iso(r.agreement_at) : null, signedName: signed ? r.agreement_name : null }
}

export interface Signature {
  /** The signer's name, typed by them. */
  name: string
  accept: boolean
  ip: string | null
}

/** The creator signs the agreement. The exact words, a fingerprint of them, who, when and from where are kept. */
export async function signAgreement(tx: Tx, ctx: EngineCtx, offeringId: string, userId: string, signature: Signature): Promise<void> {
  const v = await open(tx, offeringId, userId)
  if (v.agreement_status === 'signed') throw fail.conflict('ALREADY_SIGNED', 'You have already signed this agreement.')
  const name = signature.name.trim().replace(/\s+/g, ' ')
  if (name.length < 3 || name.length > 100) throw fail.invalid('Sign with your full name.')
  if (signature.accept !== true) throw fail.invalid('You have to accept the agreement to sign it.')
  const { text } = await agreementFor(tx, offeringId)
  await tx.query(
    `UPDATE verifications SET agreement_status = 'signed', agreement_text = $2, agreement_hash = $3, agreement_name = $4,
                              agreement_by = $5, agreement_at = $6, agreement_ip = $7
     WHERE offering_id = $1`,
    [offeringId, text, createHash('sha256').update(text).digest('hex'), name, userId, ctx.clock.now(), signature.ip],
  )
}

// ------------------------------------------------------------ collection ----

/** The ways a creator can let their revenue share be collected at source. */
export const COLLECTION_METHODS = ['payout_routing', 'direct_debit'] as const

export async function authorizeCollection(
  tx: Tx,
  ctx: EngineCtx,
  offeringId: string,
  userId: string,
  method: Exclude<CollectionMethod, 'demo'>,
): Promise<void> {
  await open(tx, offeringId, userId)
  if (!(COLLECTION_METHODS as readonly string[]).includes(method)) throw fail.invalid('Choose how your revenue share will be collected.')
  await tx.query(
    `UPDATE verifications SET collection_status = 'authorized', collection_method = $2, collection_at = $3 WHERE offering_id = $1`,
    [offeringId, method, ctx.clock.now()],
  )
}
