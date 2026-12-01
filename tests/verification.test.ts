import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../server/db'
import { createInvite, listInvites, revokeInvite } from '../server/domain/invites'
import { approveOffering, setOfferingStatus } from '../server/domain/offerings'
import { applyToList } from '../server/domain/studio'
import {
  agreementFor,
  authorizeCollection,
  claimChannel,
  decideChannel,
  decideRevenue,
  loadVerification,
  signAgreement,
  submitRevenue,
} from '../server/domain/verification'
import { demoReview } from '../server/sim/reviewer'
import type { StatementFigures, StudioApplication } from '../shared/types'
import { statementFlags } from '../shared/verification'
import { freshDb, fx, makeUser, nextTicker, T0, testCtx } from './helpers'

/**
 * The gatekeeping around a listing: nothing reaches investors until the
 * channel is proven to be the applicant's, the revenue is confirmed, the
 * agreement is signed and collection is authorised.
 */

let db: Db
const ctx = testCtx() // 15 January 2026

beforeAll(async () => {
  db = await freshDb()
})
afterAll(async () => {
  await db.close()
})

export const application = (over: Partial<StudioApplication> = {}): StudioApplication => ({
  name: 'Glass Lantern',
  handle: 'glasslantern',
  category: 'Art & Design',
  tagline: 'Stained glass, start to finish.',
  bio: 'A glass artist documenting large commissions from sketch to installation.',
  subscribers: 180_000,
  monthlyRevenueCents: 2_400_000,
  growthAnnualBps: 3000,
  mix: { ads: 40, sponsors: 30, merch: 20, memberships: 10 },
  eligibleSources: ['ads', 'sponsors', 'merch', 'memberships'],
  ticker: nextTicker(),
  revenueShareBps: 1000,
  termMonths: 48,
  raiseCents: 8_000_000,
  useOfFunds: 'A larger kiln and a studio assistant for two years.',
  ...over,
})

/** A new person applies. `simulated` is whether the market around them is the demo's invented one. */
async function apply(simulated: boolean, over: Partial<StudioApplication> = {}) {
  const owner = await makeUser(db, 'Applicant')
  const app = application(over)
  const { offeringId } = await db.tx((tx) => applyToList(tx, ctx, owner, app, { worldSeed: 7, simulated }, fx()))
  const creatorId = (await db.query(`SELECT id FROM creators WHERE owner_user_id = $1`, [owner]))[0].id as string
  return { owner, offeringId, creatorId, app }
}

const statusOf = async (offeringId: string) => (await db.query('SELECT status FROM offerings WHERE id = $1', [offeringId]))[0].status

describe('a new application', () => {
  it('starts with nothing verified and a code to put on the channel', async () => {
    const a = await apply(false)
    const b = await apply(false)
    const v = await loadVerification(db, a.offeringId)
    expect(v.gates).toEqual({ channel: 'pending', revenue: 'pending', agreement: 'pending', collection: 'pending' })
    expect(v.ready).toBe(false)
    expect(v.channel.code).toMatch(/^creatorx-[a-z0-9]{10}$/)
    // Each application gets its own code: one creator's code proves nothing about another's channel.
    expect((await loadVerification(db, b.offeringId)).channel.code).not.toBe(v.channel.code)
  })

  it('cannot be approved until every check has passed, and says which are missing', async () => {
    const a = await apply(false)
    await expect(db.tx((tx) => approveOffering(tx, ctx, a.offeringId, fx()))).rejects.toMatchObject({
      code: 'NOT_VERIFIED',
      message: expect.stringMatching(/channel.*revenue.*agreement.*collection/i),
    })
    expect(await statusOf(a.offeringId)).toBe('in_review')
    // Turning an application down needs no checks.
    await db.tx((tx) => setOfferingStatus(tx, ctx, a.offeringId, 'rejected', fx(), 'Not for us.'))
    expect(await statusOf(a.offeringId)).toBe('rejected')
  })

  it('in a real market, invents no track record and no future for the creator', async () => {
    const a = await apply(false)
    const creator = (await db.query('SELECT sim_params, revenue_source FROM creators WHERE id = $1', [a.creatorId]))[0]
    expect(creator).toEqual({ sim_params: {}, revenue_source: 'statements' })
    expect((await db.query('SELECT COUNT(*) AS n FROM revenue_reports WHERE creator_id = $1', [a.creatorId]))[0].n).toBe(0)
    expect((await db.query('SELECT fair_value_cents FROM securities WHERE creator_id = $1', [a.creatorId]))[0].fair_value_cents).toBeNull()
  })

  it('in the simulated market, still gets the demo track record it is valued from', async () => {
    const a = await apply(true)
    const creator = (await db.query('SELECT sim_params, revenue_source FROM creators WHERE id = $1', [a.creatorId]))[0]
    expect(creator.revenue_source).toBe('simulated')
    expect(Object.keys(creator.sim_params)).toContain('baseRevenueCents')
    expect((await db.query('SELECT COUNT(*) AS n FROM revenue_reports WHERE creator_id = $1', [a.creatorId]))[0].n).toBe(12)
    expect((await db.query('SELECT fair_value_cents FROM securities WHERE creator_id = $1', [a.creatorId]))[0].fair_value_cents).toBeGreaterThan(0)
    // It is still not verified: the demo simulates the creator, not the checks.
    expect((await loadVerification(db, a.offeringId)).ready).toBe(false)
  })
})

describe('channel ownership', () => {
  it('goes from the owner’s claim to a confirmation by staff, on the record', async () => {
    const a = await apply(false)
    const staff = await makeUser(db, 'Reviewer', 0, 'admin')
    const stranger = await makeUser(db, 'Stranger')

    // Nobody but the applicant can act on the application; to anyone else it does not exist.
    await expect(db.tx((tx) => claimChannel(tx, ctx, a.offeringId, stranger))).rejects.toMatchObject({ code: 'NOT_FOUND' })

    await db.tx((tx) => claimChannel(tx, ctx, a.offeringId, a.owner))
    expect((await loadVerification(db, a.offeringId)).gates.channel).toBe('claimed')

    await db.tx((tx) =>
      decideChannel(tx, ctx, a.offeringId, staff, { verified: true, method: 'staff', note: 'Saw the code in the channel description.' }),
    )
    const v = await loadVerification(db, a.offeringId)
    expect(v.channel).toMatchObject({
      status: 'verified',
      method: 'staff',
      note: 'Saw the code in the channel description.',
      at: T0.toISOString(),
    })
    expect((await db.query('SELECT channel_by FROM verifications WHERE offering_id = $1', [a.offeringId]))[0].channel_by).toBe(staff)
    // Verified is final: the creator cannot reopen it.
    await expect(db.tx((tx) => claimChannel(tx, ctx, a.offeringId, a.owner))).rejects.toMatchObject({ code: 'ALREADY_VERIFIED' })
  })

  it('lets the creator try again after a failed check', async () => {
    const a = await apply(false)
    const staff = await makeUser(db, 'Reviewer', 0, 'admin')
    await db.tx((tx) => claimChannel(tx, ctx, a.offeringId, a.owner))
    await db.tx((tx) => decideChannel(tx, ctx, a.offeringId, staff, { verified: false, method: 'staff', note: 'The code is not on the channel.' }))
    expect((await loadVerification(db, a.offeringId)).channel).toMatchObject({ status: 'failed', note: 'The code is not on the channel.' })

    await db.tx((tx) => claimChannel(tx, ctx, a.offeringId, a.owner))
    expect((await loadVerification(db, a.offeringId)).channel).toMatchObject({ status: 'claimed', note: null, method: null })
  })

  it('is closed once the application has been decided', async () => {
    const a = await apply(false)
    const staff = await makeUser(db, 'Reviewer', 0, 'admin')
    await db.tx((tx) => setOfferingStatus(tx, ctx, a.offeringId, 'rejected', fx(), 'Not for us.'))
    await expect(db.tx((tx) => claimChannel(tx, ctx, a.offeringId, a.owner))).rejects.toMatchObject({ code: 'APPLICATION_CLOSED' })
    await expect(
      db.tx((tx) => decideChannel(tx, ctx, a.offeringId, staff, { verified: true, method: 'staff' })),
    ).rejects.toMatchObject({ code: 'APPLICATION_CLOSED' })
  })
})

/** Twelve months of 2025, a little over $22,000 a month and rising gently. */
const year2025 = (over: (s: StatementFigures, i: number) => Partial<StatementFigures> = () => ({})): StatementFigures[] =>
  Array.from({ length: 12 }, (_, i) => {
    const base = { period: `2025-${String(i + 1).padStart(2, '0')}`, ads: 900_000 + i * 10_000, sponsors: 700_000, merch: 400_000, memberships: 200_000 }
    return { ...base, ...over(base, i) }
  })
const proof = 'Viewer access to YouTube Studio granted to the review team; bank statements in the shared folder.'

describe('revenue', () => {
  it('asks for the twelve months before the application', async () => {
    const a = await apply(false)
    expect((await loadVerification(db, a.offeringId)).revenue.periods).toEqual([
      '2025-01', '2025-02', '2025-03', '2025-04', '2025-05', '2025-06', '2025-07', '2025-08', '2025-09', '2025-10', '2025-11', '2025-12',
    ])
  })

  it('keeps stated figures off the record until staff confirm them', async () => {
    const a = await apply(false)
    const staff = await makeUser(db, 'Reviewer', 0, 'admin')
    const reports = async () => (await db.query('SELECT COUNT(*) AS n FROM revenue_reports WHERE creator_id = $1', [a.creatorId]))[0].n

    await db.tx((tx) => submitRevenue(tx, ctx, a.offeringId, a.owner, { evidence: proof, statements: year2025() }))
    const submitted = await loadVerification(db, a.offeringId)
    expect(submitted.gates.revenue).toBe('submitted')
    expect(submitted.revenue.evidence).toBe(proof)
    expect(submitted.revenue.statements).toHaveLength(12)
    expect(submitted.revenue.statements[11]).toEqual({ period: '2025-12', ads: 1_010_000, sponsors: 700_000, merch: 400_000, memberships: 200_000, status: 'submitted' })
    // Nothing the public or the valuation model reads has changed yet.
    expect(await reports()).toBe(0)

    await db.tx((tx) => decideRevenue(tx, ctx, a.offeringId, staff, { verified: true, method: 'platform_access', note: 'Matches YouTube Studio.' }))
    const confirmed = await loadVerification(db, a.offeringId)
    expect(confirmed.revenue).toMatchObject({ status: 'verified', method: 'platform_access', note: 'Matches YouTube Studio.', at: T0.toISOString() })
    expect(confirmed.revenue.statements.every((m) => m.status === 'confirmed')).toBe(true)
    // Now it is the record: twelve months, to the cent, and the contract can be valued from it.
    expect(await reports()).toBe(12)
    const december = (await db.query(`SELECT ads_cents, sponsors_cents, merch_cents, memberships_cents, total_cents FROM revenue_reports WHERE creator_id = $1 AND period = '2025-12'`, [a.creatorId]))[0]
    expect(december).toEqual({ ads_cents: 1_010_000, sponsors_cents: 700_000, merch_cents: 400_000, memberships_cents: 200_000, total_cents: 2_310_000 })
    expect((await db.query('SELECT fair_value_cents FROM securities WHERE creator_id = $1', [a.creatorId]))[0].fair_value_cents).toBeGreaterThan(0)
    // No money moved: this is history from before the contract existed.
    expect((await db.query(`SELECT COUNT(*) AS n FROM journal_entries WHERE kind = 'revenue' AND ref_id = $1`, [a.creatorId]))[0].n).toBe(0)
  })

  it('refuses statements that are not the twelve months asked for, or not whole non-negative cents', async () => {
    const a = await apply(false)
    const submit = (statements: StatementFigures[] | undefined, evidence = proof) =>
      db.tx((tx) => submitRevenue(tx, ctx, a.offeringId, a.owner, { evidence, statements }))
    const invalid = { code: 'INVALID_REQUEST' }
    await expect(submit(undefined)).rejects.toMatchObject(invalid) // a real creator has to state their figures
    await expect(submit(year2025().slice(1))).rejects.toMatchObject(invalid) // eleven months
    await expect(submit(year2025((_, i) => (i === 0 ? { period: '2024-12' } : {})))).rejects.toMatchObject(invalid) // the wrong month
    await expect(submit(year2025((_, i) => (i === 3 ? { period: '2025-03' } : {})))).rejects.toMatchObject(invalid) // a month twice
    await expect(submit(year2025((_, i) => (i === 5 ? { merch: -1 } : {})))).rejects.toMatchObject(invalid)
    await expect(submit(year2025((_, i) => (i === 5 ? { ads: 10.5 } : {})))).rejects.toMatchObject(invalid)
    await expect(submit(year2025(() => ({ ads: 0, sponsors: 0, merch: 0, memberships: 0 })))).rejects.toMatchObject(invalid) // nothing at all
    await expect(submit(year2025(), '  ')).rejects.toMatchObject(invalid) // no word on where the proof is
    expect((await loadVerification(db, a.offeringId)).gates.revenue).toBe('pending')
  })

  it('can be sent back, corrected and confirmed', async () => {
    const a = await apply(false)
    const staff = await makeUser(db, 'Reviewer', 0, 'admin')
    await expect(
      db.tx((tx) => decideRevenue(tx, ctx, a.offeringId, staff, { verified: true, method: 'documents' })),
    ).rejects.toMatchObject({ code: 'NOTHING_TO_CONFIRM' })

    await db.tx((tx) => submitRevenue(tx, ctx, a.offeringId, a.owner, { evidence: proof, statements: year2025() }))
    await db.tx((tx) => decideRevenue(tx, ctx, a.offeringId, staff, { verified: false, method: 'documents', note: 'June does not match the bank statement.' }))
    const rejected = await loadVerification(db, a.offeringId)
    expect(rejected.revenue).toMatchObject({ status: 'rejected', note: 'June does not match the bank statement.' })
    expect((await db.query('SELECT COUNT(*) AS n FROM revenue_reports WHERE creator_id = $1', [a.creatorId]))[0].n).toBe(0)

    await db.tx((tx) => submitRevenue(tx, ctx, a.offeringId, a.owner, { evidence: proof, statements: year2025((_, i) => (i === 5 ? { sponsors: 650_000 } : {})) }))
    const again = await loadVerification(db, a.offeringId)
    expect(again.revenue).toMatchObject({ status: 'submitted', note: null })
    expect(again.revenue.statements[5]).toMatchObject({ period: '2025-06', sponsors: 650_000, status: 'submitted' })

    await db.tx((tx) => decideRevenue(tx, ctx, a.offeringId, staff, { verified: true, method: 'documents' }))
    expect((await db.query(`SELECT sponsors_cents FROM revenue_reports WHERE creator_id = $1 AND period = '2025-06'`, [a.creatorId]))[0].sponsors_cents).toBe(650_000)
    // Confirmed is final.
    await expect(
      db.tx((tx) => submitRevenue(tx, ctx, a.offeringId, a.owner, { evidence: proof, statements: year2025() })),
    ).rejects.toMatchObject({ code: 'ALREADY_VERIFIED' })
  })

  it('in the simulated market, takes the generated record as the statements', async () => {
    const a = await apply(true)
    const before = await db.query('SELECT period, total_cents FROM revenue_reports WHERE creator_id = $1 ORDER BY period', [a.creatorId])
    await db.tx((tx) => submitRevenue(tx, ctx, a.offeringId, a.owner, { evidence: '' }))
    const v = await loadVerification(db, a.offeringId)
    expect(v.gates.revenue).toBe('submitted')
    expect(v.revenue.statements.map((m) => [m.period, m.ads + m.sponsors + m.merch + m.memberships])).toEqual(before.map((r) => [r.period, r.total_cents]))

    await db.tx((tx) => decideRevenue(tx, ctx, a.offeringId, null, { verified: true, method: 'demo' }))
    expect(await db.query('SELECT period, total_cents FROM revenue_reports WHERE creator_id = $1 ORDER BY period', [a.creatorId])).toEqual(before)
    expect((await loadVerification(db, a.offeringId)).simulated).toBe(true)
  })
})

describe('red flags in a set of statements', () => {
  const pitch = { monthlyRevenueCents: 2_400_000, growthAnnualBps: 1000, subscribers: 180_000 }
  const codes = (statements: StatementFigures[], p = pitch) => statementFlags(statements, p).map((f) => f.code)

  it('raises nothing when the statements bear out the application', () => {
    expect(codes(year2025())).toEqual([])
  })

  it('notices revenue well below what the application claimed', () => {
    // About $11,000 a month against a pitch of $24,000.
    const half = year2025((m) => ({ ads: m.ads / 2, sponsors: 350_000, merch: 200_000, memberships: 100_000 }))
    const flags = statementFlags(half, pitch)
    expect(flags.map((f) => f.code)).toContain('below_pitch')
    expect(flags.find((f) => f.code === 'below_pitch')?.message).toMatch(/\$11,5\d\d.*\$24,000/)
  })

  it('notices a month that more than triples, and a month with nothing', () => {
    expect(codes(year2025((_, i) => (i === 7 ? { sponsors: 6_000_000 } : {})))).toContain('jump')
    expect(codes(year2025((_, i) => (i === 4 ? { ads: 0, sponsors: 0, merch: 0, memberships: 0 } : {})))).toContain('gap')
  })

  it('notices a growth claim the twelve months do not support', () => {
    expect(codes(year2025(), { ...pitch, growthAnnualBps: 9000 })).toContain('growth_overstated')
    expect(codes(year2025(), { ...pitch, growthAnnualBps: 1000 })).not.toContain('growth_overstated')
  })

  it('notices revenue out of all proportion to the audience', () => {
    expect(codes(year2025(), { ...pitch, subscribers: 900 })).toContain('per_subscriber')
  })
})

describe('the agreement', () => {
  it('states the terms that were applied for', async () => {
    // 10% of all four sources for 48 months, raising $80,000: 8,000 shares at $10.00, 60% minimum, 4% fee.
    const a = await apply(false)
    const { text, signedAt } = await agreementFor(db, a.offeringId)
    expect(signedAt).toBeNull()
    expect(text).toContain('Glass Lantern (@glasslantern)')
    expect(text).toContain(a.app.ticker)
    expect(text).toContain('10% of revenue from advertising, sponsorships, merchandise and memberships')
    expect(text).toContain('48 months')
    expect(text).toContain('8,000 shares at $10.00 each, to raise up to $80,000')
    expect(text).toContain('fewer than 4,800 shares')
    expect(text).toContain('keeps 4% of the capital raised')
    // Different terms, different agreement.
    const b = await apply(false, { revenueShareBps: 2500, termMonths: 24, eligibleSources: ['ads'] })
    const other = (await agreementFor(db, b.offeringId)).text
    expect(other).toContain('25% of revenue from advertising')
    expect(other).not.toContain('sponsorships')
    expect(other).toContain('24 months')
  })

  it('is signed once, by the applicant, in their own name, and the signed words are kept', async () => {
    const a = await apply(false)
    const stranger = await makeUser(db, 'Stranger')
    const sign = (userId: string, name: string, accept = true) =>
      db.tx((tx) => signAgreement(tx, ctx, a.offeringId, userId, { name, accept, ip: '203.0.113.7' }))

    await expect(sign(stranger, 'Dana Whitfield')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(sign(a.owner, 'D')).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(sign(a.owner, 'Dana Whitfield', false)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect((await loadVerification(db, a.offeringId)).gates.agreement).toBe('pending')

    await sign(a.owner, '  Dana Whitfield ')
    const row = (await db.query('SELECT * FROM verifications WHERE offering_id = $1', [a.offeringId]))[0]
    expect(row).toMatchObject({ agreement_status: 'signed', agreement_name: 'Dana Whitfield', agreement_by: a.owner, agreement_ip: '203.0.113.7' })
    expect((row.agreement_at as Date).toISOString()).toBe(T0.toISOString())
    // The exact words that were signed are kept, with a fingerprint anyone can recompute.
    expect(row.agreement_text).toBe((await agreementFor(db, a.offeringId)).text)
    expect(row.agreement_hash).toBe(createHash('sha256').update(row.agreement_text).digest('hex'))
    expect(await agreementFor(db, a.offeringId)).toMatchObject({ signedAt: T0.toISOString(), hash: row.agreement_hash })

    await expect(sign(a.owner, 'Dana Whitfield')).rejects.toMatchObject({ code: 'ALREADY_SIGNED' })
  })
})

describe('collection', () => {
  it('is authorised by the applicant, by one of the ways revenue can actually be collected', async () => {
    const a = await apply(false)
    const stranger = await makeUser(db, 'Stranger')
    const authorise = (userId: string, method: string) =>
      db.tx((tx) => authorizeCollection(tx, ctx, a.offeringId, userId, method as 'payout_routing'))
    await expect(authorise(stranger, 'payout_routing')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(authorise(a.owner, 'cash_in_an_envelope')).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    // A creator cannot wave it through as a simulation.
    await expect(authorise(a.owner, 'demo')).rejects.toMatchObject({ code: 'INVALID_REQUEST' })

    await authorise(a.owner, 'direct_debit')
    expect((await loadVerification(db, a.offeringId)).collection).toEqual({ status: 'authorized', method: 'direct_debit', at: T0.toISOString() })
  })
})

type Gate = 'channel' | 'revenue' | 'agreement' | 'collection'

/** Take an application through every check except, optionally, one. */
async function passChecks(a: { offeringId: string; owner: string }, opts: { skip?: Gate; simulated?: boolean } = {}) {
  const staff = await makeUser(db, 'Reviewer', 0, 'admin')
  await db.tx(async (tx) => {
    if (opts.skip !== 'channel') {
      await claimChannel(tx, ctx, a.offeringId, a.owner)
      await decideChannel(tx, ctx, a.offeringId, staff, { verified: true, method: 'staff' })
    }
    if (opts.skip !== 'revenue') {
      await submitRevenue(tx, ctx, a.offeringId, a.owner, opts.simulated ? { evidence: '' } : { evidence: proof, statements: year2025() })
      await decideRevenue(tx, ctx, a.offeringId, staff, { verified: true, method: 'platform_access' })
    }
    if (opts.skip !== 'agreement') await signAgreement(tx, ctx, a.offeringId, a.owner, { name: 'Dana Whitfield', accept: true, ip: null })
    if (opts.skip !== 'collection') await authorizeCollection(tx, ctx, a.offeringId, a.owner, 'payout_routing')
  })
}

describe('approval', () => {
  const NAME: Record<Gate, string> = {
    channel: 'channel ownership',
    revenue: 'confirmed revenue',
    agreement: 'the signed agreement',
    collection: 'collection authorisation',
  }

  it.each(Object.keys(NAME) as Gate[])('is refused while the %s check is outstanding, and says so', async (gate) => {
    const a = await apply(false)
    await passChecks(a, { skip: gate })
    const refusal = await db.tx((tx) => approveOffering(tx, ctx, a.offeringId, fx())).catch((err) => err)
    expect(refusal).toMatchObject({ code: 'NOT_VERIFIED' })
    expect(refusal.message).toContain(NAME[gate])
    for (const other of (Object.keys(NAME) as Gate[]).filter((g) => g !== gate)) expect(refusal.message).not.toContain(NAME[other])
    expect(await statusOf(a.offeringId)).toBe('in_review')
  })

  it('opens the offering once every check has passed', async () => {
    const a = await apply(false)
    await passChecks(a)
    const v = await loadVerification(db, a.offeringId)
    expect(v).toMatchObject({ ready: true, awaitingReview: true, simulated: false })
    await db.tx((tx) => approveOffering(tx, ctx, a.offeringId, fx(), 'Approved.'))
    expect(await statusOf(a.offeringId)).toBe('live')
    expect((await db.query('SELECT verified FROM creators WHERE id = $1', [a.creatorId]))[0].verified).toBe(true)
  })
})

describe('the demo’s stand-in reviewer', () => {
  const twoDaysOn = testCtx(new Date(T0.getTime() + 2 * 86_400_000))
  const creatorSteps = async (a: { offeringId: string; owner: string }, opts: { sign: boolean; simulated: boolean }) =>
    db.tx(async (tx) => {
      await claimChannel(tx, ctx, a.offeringId, a.owner)
      await submitRevenue(tx, ctx, a.offeringId, a.owner, opts.simulated ? { evidence: '' } : { evidence: proof, statements: year2025() })
      if (opts.sign) await signAgreement(tx, ctx, a.offeringId, a.owner, { name: 'Dana Whitfield', accept: true, ip: null })
      await authorizeCollection(tx, ctx, a.offeringId, a.owner, 'payout_routing')
    })

  it('confirms and approves an invented creator who has done their part, and says nothing was checked', async () => {
    const done = await apply(true)
    const unsigned = await apply(true)
    await creatorSteps(done, { sign: true, simulated: true })
    await creatorSteps(unsigned, { sign: false, simulated: true })

    // Not before a market day has passed.
    expect(await db.tx((tx) => demoReview(tx, ctx, fx()))).toEqual([])
    expect(await db.tx((tx) => demoReview(tx, twoDaysOn, fx()))).toEqual([done.offeringId])

    const v = await loadVerification(db, done.offeringId)
    expect(v.gates).toEqual({ channel: 'verified', revenue: 'verified', agreement: 'signed', collection: 'authorized' })
    expect(v).toMatchObject({ simulated: true, channel: { method: 'demo' }, revenue: { method: 'demo' } })
    expect(await statusOf(done.offeringId)).toBe('live')
    expect((await db.query('SELECT review_note FROM offerings WHERE id = $1', [done.offeringId]))[0].review_note).toMatch(/nothing was actually checked/i)

    // The one still missing a signature is left exactly as it was.
    expect((await loadVerification(db, unsigned.offeringId)).gates).toEqual({ channel: 'claimed', revenue: 'submitted', agreement: 'pending', collection: 'authorized' })
    expect(await statusOf(unsigned.offeringId)).toBe('in_review')
  })

  it('never stands in for staff on a real creator', async () => {
    const real = await apply(false)
    await creatorSteps(real, { sign: true, simulated: false })
    expect(await db.tx((tx) => demoReview(tx, twoDaysOn, fx()))).toEqual([])
    expect((await loadVerification(db, real.offeringId)).gates).toMatchObject({ channel: 'claimed', revenue: 'submitted' })
    expect(await statusOf(real.offeringId)).toBe('in_review')
  })
})

describe('invitations', () => {
  const applyWith = async (opts: { inviteOnly: boolean; inviteCode?: string }) => {
    const owner = await makeUser(db, 'Recruit')
    const result = await db.tx((tx) => applyToList(tx, ctx, owner, application(), { worldSeed: 7, simulated: false, ...opts }, fx()))
    return { owner, ...result }
  }

  it('are the only way in while the Studio is invitation-only, and each works once', async () => {
    const staff = await makeUser(db, 'Recruiter', 0, 'admin')
    const invite = await db.tx((tx) => createInvite(tx, staff, 'For the woodworking channel we met in May'))
    expect(invite.code).toMatch(/^CX-[A-Z2-9]{4}-[A-Z2-9]{4}$/)

    await expect(applyWith({ inviteOnly: true })).rejects.toMatchObject({ code: 'INVITE_REQUIRED' })
    await expect(applyWith({ inviteOnly: true, inviteCode: 'CX-NOPE-NOPE' })).rejects.toMatchObject({ code: 'INVALID_INVITE' })

    // Typed the way people type codes: lower case, stray spaces.
    const first = await applyWith({ inviteOnly: true, inviteCode: `  ${invite.code.toLowerCase()} ` })
    const used = (await listInvites(db)).find((i) => i.code === invite.code)!
    expect(used).toMatchObject({ note: 'For the woodworking channel we met in May', status: 'used', usedBy: 'Recruit', ticker: first.ticker })

    await expect(applyWith({ inviteOnly: true, inviteCode: invite.code })).rejects.toMatchObject({ code: 'INVALID_INVITE' })
  })

  it('can be withdrawn before they are used', async () => {
    const staff = await makeUser(db, 'Recruiter', 0, 'admin')
    const invite = await db.tx((tx) => createInvite(tx, staff, ''))
    await db.tx((tx) => revokeInvite(tx, invite.code))
    expect((await listInvites(db)).find((i) => i.code === invite.code)?.status).toBe('revoked')
    await expect(applyWith({ inviteOnly: true, inviteCode: invite.code })).rejects.toMatchObject({ code: 'INVALID_INVITE' })
  })

  it('are optional while applications are open, but a code that is given must be good', async () => {
    const staff = await makeUser(db, 'Recruiter', 0, 'admin')
    const invite = await db.tx((tx) => createInvite(tx, staff, ''))
    await applyWith({ inviteOnly: false })
    await expect(applyWith({ inviteOnly: false, inviteCode: 'CX-NOPE-NOPE' })).rejects.toMatchObject({ code: 'INVALID_INVITE' })
    await applyWith({ inviteOnly: false, inviteCode: invite.code })
    expect((await listInvites(db)).find((i) => i.code === invite.code)?.status).toBe('used')
  })
})
