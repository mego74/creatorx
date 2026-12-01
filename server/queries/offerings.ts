/** Read models for the primary market and the creator studio. */
import { addDays } from '../../shared/time'
import { investorPool } from '../../shared/money'
import type { OfferingView, PendingStatement, ReviewItem, StoredValuationView, StudioListing } from '../../shared/types'
import { irr, type Source } from '../../shared/valuation'
import type { Queryable, Row } from '../db'
import { ACCT, getBalance } from '../domain/ledger'
import { MAX_INVESTOR_SHARE_BPS } from '../domain/offerings'
import { statementsDue } from '../domain/statements'
import { applicantOf, loadVerification, summarize, SUMMARY_COLUMNS } from '../domain/verification'
import { fail } from '../errors'
import { creatorCard, type Viewer } from './market'

const SELECT = `
  SELECT o.*, s.ticker, s.revenue_share_bps, s.term_months, s.eligible_sources, s.fair_value_cents, s.valuation,
         s.status AS security_status, s.last_price_cents, s.total_distributed_cents, s.periods_paid, s.start_period,
         c.id AS creator_id, c.slug, c.name AS creator_name, c.handle, c.category, c.tagline, c.hue, c.verified,
         c.bio, c.platforms, c.owner_user_id,
         (SELECT COUNT(DISTINCT x.user_id) FROM subscriptions x
          WHERE x.offering_id = o.id AND x.status <> 'refunded') AS investors,
         COALESCE((SELECT SUM(x.shares) FROM subscriptions x
                   WHERE x.offering_id = o.id AND x.user_id = $1 AND x.status = 'committed'), 0)::bigint AS my_shares,
         r.ads_cents, r.sponsors_cents, r.merch_cents, r.memberships_cents, r.subscribers,
         ${SUMMARY_COLUMNS}
  FROM offerings o
  JOIN securities s ON s.id = o.security_id
  JOIN creators c ON c.id = s.creator_id
  LEFT JOIN verifications v ON v.offering_id = o.id
  LEFT JOIN LATERAL (SELECT * FROM revenue_reports rr WHERE rr.creator_id = c.id ORDER BY rr.period DESC LIMIT 1) r ON TRUE`

const ORDER = `
  ORDER BY CASE o.status WHEN 'live' THEN 0 WHEN 'upcoming' THEN 1 WHEN 'in_review' THEN 2 ELSE 3 END,
           COALESCE(o.settled_at, o.closes_at) DESC NULLS LAST, s.ticker`

function toView(r: Row, userId: string | null, staff = false): OfferingView {
  const mine = userId !== null && r.owner_user_id === userId
  const v = r.valuation as StoredValuationView | null
  const sources = r.eligible_sources as Source[]
  const implied = v ? irr(v.projectedPerShare, r.price_cents) : null
  return {
    id: r.id,
    ticker: r.ticker,
    creator: { ...creatorCard(r), bio: r.bio, platforms: r.platforms },
    status: r.status,
    priceCents: r.price_cents,
    sharesOffered: r.shares_offered,
    sharesSubscribed: r.shares_subscribed,
    minShares: r.min_shares,
    targetCents: r.shares_offered * r.price_cents,
    raisedCents: r.shares_subscribed * r.price_cents,
    investors: r.investors,
    opensAt: r.opens_at ? (r.opens_at as Date).toISOString() : null,
    closesAt: r.closes_at ? (r.closes_at as Date).toISOString() : null,
    revenueShareBps: r.revenue_share_bps,
    termMonths: r.term_months,
    eligibleSources: sources,
    useOfFunds: r.use_of_funds,
    placementFeeBps: r.placement_fee_bps,
    // Once listed, the security's fair value moves on; keep the offering view about the offering.
    fairValueCents: r.security_status === 'offering' ? r.fair_value_cents : null,
    monthlyRevenueCents: sources.reduce((a, s) => a + ((r[`${s}_cents`] as number | null) ?? 0), 0),
    growthAnnualBps: v ? Math.round(v.growthAnnual * 10_000) : 0,
    subscribers: r.subscribers ?? 0,
    score: v?.scores.overall ?? 0,
    grade: v?.scores.grade ?? '—',
    irrBps: r.security_status === 'offering' && implied !== null ? Math.round(implied * 10_000) : null,
    valuation: r.security_status === 'offering' ? v : null,
    mySubscribedShares: r.my_shares,
    maxSharesPerInvestor: Math.max(1, Math.floor((r.shares_offered * MAX_INVESTOR_SHARE_BPS) / 10_000)),
    // What a reviewer wrote is for the applicant and for staff.
    reviewNote: mine || staff ? r.review_note : null,
    mine,
    verification: summarize(r),
  }
}

/** Open and upcoming offerings, plus those that closed in the last two months. */
export async function loadOfferings(q: Queryable, now: Date, userId: string | null): Promise<OfferingView[]> {
  const rows = await q.query(
    `${SELECT}
     WHERE o.status IN ('live', 'upcoming')
        OR (o.status IN ('funded', 'failed') AND o.settled_at >= $2)
        OR (o.status = 'in_review' AND c.owner_user_id = $1)
     ${ORDER}`,
    [userId, new Date(`${addDays(now.toISOString().slice(0, 10), -60)}T00:00:00.000Z`)],
  )
  return rows.map((r) => toView(r, userId))
}

/** One offering. An application in review, or one that was turned down, exists only for its owner and for staff. */
export async function loadOffering(q: Queryable, id: string, viewer: Viewer): Promise<OfferingView> {
  const staff = viewer?.role === 'admin'
  const rows = await q.query(`${SELECT} WHERE o.id = $2 OR s.ticker = UPPER($2)`, [viewer?.id ?? null, id])
  if (rows.length === 0) throw fail.notFound('That offering')
  const view = toView(rows[0], viewer?.id ?? null, staff)
  const unlisted = view.status === 'in_review' || view.status === 'rejected'
  if (unlisted && !view.mine && !staff) throw fail.notFound('That offering')
  return view
}

/** Applications waiting on staff, oldest first, each with everything a reviewer needs to decide it. */
export async function loadReviewQueue(q: Queryable): Promise<ReviewItem[]> {
  const rows = await q.query(`${SELECT} WHERE o.status = 'in_review' ORDER BY o.created_at, o.id`, [null])
  const out: ReviewItem[] = []
  for (const r of rows) {
    out.push({
      offering: toView(r, null, true),
      verification: await loadVerification(q, r.id),
      pitch: (await applicantOf(q, r.id)).pitch,
    })
  }
  return out
}

/** Monthly statements from listed creators that staff have not decided on yet, oldest first. */
export async function loadPendingStatements(q: Queryable): Promise<PendingStatement[]> {
  const rows = await q.query(
    `SELECT m.*, c.name AS creator_name, s.ticker, s.eligible_sources, s.revenue_share_bps, s.issued_shares, s.total_shares
     FROM revenue_statements m JOIN creators c ON c.id = m.creator_id
     JOIN securities s ON s.creator_id = c.id AND s.status = 'trading' AND s.start_period <= m.period AND s.end_period >= m.period
     WHERE m.status = 'submitted' ORDER BY m.submitted_at, s.ticker`,
  )
  return rows.map((r) => {
    const eligible = (r.eligible_sources as Source[]).reduce((a, s) => a + (r[`${s}_cents`] as number), 0)
    return {
      creatorId: r.creator_id,
      creatorName: r.creator_name,
      ticker: r.ticker,
      period: r.period,
      ads: r.ads_cents,
      sponsors: r.sponsors_cents,
      merch: r.merch_cents,
      memberships: r.memberships_cents,
      totalCents: r.ads_cents + r.sponsors_cents + r.merch_cents + r.memberships_cents,
      eligibleCents: eligible,
      poolCents: investorPool(eligible, r.revenue_share_bps, r.issued_shares, r.total_shares),
      evidence: r.evidence,
    }
  })
}

/** Everything a creator has listed, with what it raised and what it has paid out. */
export async function loadStudioListings(q: Queryable, now: Date, userId: string): Promise<StudioListing[]> {
  const rows = await q.query(`${SELECT} WHERE c.owner_user_id = $1 ORDER BY o.created_at DESC`, [userId])
  const out: StudioListing[] = []
  for (const r of rows) {
    const due = r.security_status === 'trading' ? (await statementsDue(q, now, r.creator_id)).find((d) => d.ticker === r.ticker) : undefined
    const proceeds = await getBalance(q, ACCT.proceeds(r.creator_id))
    const revenue = r.start_period
      ? ((
          await q.query(
            `SELECT COALESCE(SUM(total_cents), 0)::bigint AS total FROM revenue_reports
             WHERE creator_id = $1 AND period >= $2`,
            [r.creator_id, r.start_period],
          )
        )[0].total as number)
      : 0
    out.push({
      offering: toView(r, userId),
      verification: await loadVerification(q, r.id),
      statementDue: due ? { period: due.period, status: due.status, note: due.note } : null,
      securityStatus: r.security_status,
      proceedsCents: proceeds.balanceCents,
      paidToInvestorsCents: r.total_distributed_cents,
      revenueCents: revenue,
      priceCents: r.security_status === 'trading' ? r.last_price_cents : null,
      periodsPaid: r.periods_paid,
    })
  }
  return out
}
