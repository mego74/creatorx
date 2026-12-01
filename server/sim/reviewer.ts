/**
 * The demo has no staff, so an automated reviewer stands in for them: once an
 * invented creator has done their part, it confirms the two checks only staff
 * can make and approves the application.
 *
 * It checks nothing, and says so on everything it touches. It never acts on a
 * real creator: their channel and revenue are for real staff to confirm.
 */
import type { Tx } from '../db'
import type { Effects, EngineCtx } from '../domain/context'
import { approveOffering } from '../domain/offerings'
import { decideChannel, decideRevenue } from '../domain/verification'

const NOTE = 'Simulated check: this creator is invented, so there was nothing real to check.'

/** Review every invented creator's application that has waited a market day. Returns the offerings it opened. */
export async function demoReview(tx: Tx, ctx: EngineCtx, fx: Effects): Promise<string[]> {
  const due = await tx.query<{ id: string; channel_status: string; revenue_status: string }>(
    `SELECT o.id, v.channel_status, v.revenue_status
     FROM offerings o JOIN verifications v ON v.offering_id = o.id JOIN creators c ON c.id = v.creator_id
     WHERE o.status = 'in_review' AND o.opens_at <= $1 AND c.revenue_source = 'simulated'
       AND v.channel_status IN ('claimed', 'verified') AND v.revenue_status IN ('submitted', 'verified')
       AND v.agreement_status = 'signed' AND v.collection_status = 'authorized'
     ORDER BY o.created_at, o.id`,
    [ctx.clock.now()],
  )
  for (const a of due) {
    if (a.channel_status === 'claimed') await decideChannel(tx, ctx, a.id, null, { verified: true, method: 'demo', note: NOTE })
    if (a.revenue_status === 'submitted') await decideRevenue(tx, ctx, a.id, null, { verified: true, method: 'demo', note: NOTE })
    await approveOffering(tx, ctx, a.id, fx, 'Approved by the automated demo reviewer. Nothing was actually checked: this creator is invented.')
  }
  return due.map((a) => a.id)
}
