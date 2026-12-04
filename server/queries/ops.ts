/** Read models for the operations console. */
import { dayKey } from '../../shared/time'
import type { AuditEntry, JournalEntryView, OpsOverview } from '../../shared/types'
import { one, type Queryable } from '../db'
import { listInvites } from '../domain/invites'
import { loadWaitlist } from '../domain/waitlist'
import type { Platform } from '../platform'
import { loadPendingStatements, loadReviewQueue } from './offerings'

export async function audit(
  q: Queryable,
  actorId: string | null,
  action: string,
  target?: { type: string; id: string },
  data: Record<string, unknown> = {},
): Promise<void> {
  await q.query(
    `INSERT INTO audit_log (actor_id, action, target_type, target_id, data) VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [actorId, action, target?.type ?? null, target?.id ?? null, JSON.stringify(data)],
  )
}

export async function loadOpsOverview(p: Platform): Promise<OpsOverview> {
  const q = p.db
  const now = p.clock.now()
  const dayStart = new Date(`${dayKey(now)}T00:00:00.000Z`)
  const t = await one(
    q,
    `SELECT
       (SELECT COUNT(*) FROM users WHERE role <> 'bot') AS people,
       (SELECT COUNT(*) FROM users WHERE is_guest) AS guests,
       (SELECT COALESCE(SUM(a.balance_cents), 0)::bigint FROM accounts a JOIN users u ON u.id = a.owner_user_id
         WHERE a.type = 'user_cash' AND u.role <> 'bot') AS cash,
       (SELECT COALESCE(SUM(p.quantity * s.last_price_cents), 0)::bigint
          FROM positions p JOIN securities s ON s.id = p.security_id JOIN users u ON u.id = p.user_id
         WHERE s.status = 'trading' AND u.role <> 'bot') AS holdings,
       (SELECT balance_cents FROM accounts WHERE id = 'platform:fees') AS fees,
       (SELECT COALESCE(SUM(price_cents * quantity), 0)::bigint FROM trades WHERE sim_time >= $1) AS volume,
       (SELECT COUNT(*) FROM trades WHERE sim_time >= $1) AS trades_today,
       (SELECT COUNT(*) FROM trades) AS trades_all,
       (SELECT COUNT(*) FROM journal_entries) AS entries,
       (SELECT COUNT(*) FROM securities WHERE status = 'trading') AS listed,
       (SELECT COUNT(*) FROM offerings WHERE status = 'live') AS live`,
    [dayStart],
  )
  const trial = await q.query(
    `SELECT type, COUNT(*) AS accounts, COALESCE(SUM(balance_cents), 0)::bigint AS balance
     FROM accounts GROUP BY type ORDER BY type`,
  )
  const last =
    p.scheduler.lastReconcile ??
    (await (async () => {
      const row = (await q.query('SELECT ok, checks, ran_at FROM reconciliations ORDER BY seq DESC LIMIT 1'))[0]
      return row ? { ok: row.ok as boolean, checks: row.checks, ranAt: (row.ran_at as Date).toISOString() } : null
    })())
  return {
    clock: p.clock.state(),
    db: p.db.kind,
    clients: p.bus.size,
    engine: p.ex.stats,
    people: t.people,
    guests: t.guests,
    cashCents: t.cash,
    aumCents: t.cash + t.holdings,
    feesCents: t.fees,
    volumeTodayCents: t.volume,
    tradesToday: t.trades_today,
    tradesAllTime: t.trades_all,
    journalEntries: t.entries,
    listed: t.listed,
    offeringsLive: t.live,
    reconciliation: last ? { ok: last.ok, ranAt: last.ranAt, checks: last.checks } : null,
    trialBalance: trial.map((r) => ({ type: r.type, accounts: r.accounts, balanceCents: r.balance })),
    reviewQueue: await loadReviewQueue(q),
    statements: await loadPendingStatements(q),
    invites: await listInvites(q),
    // The addresses are real people's: withheld where anyone can sign in to this desk with one click.
    waitlist: await loadWaitlist(q, !(p.config.demoMode && p.config.demoOps)),
  }
}

export async function loadJournal(q: Queryable, limit = 40, kind?: string): Promise<JournalEntryView[]> {
  const entries = await q.query(
    `SELECT seq, id, kind, memo, sim_time FROM journal_entries
     WHERE ($2::text IS NULL OR kind = $2) ORDER BY seq DESC LIMIT $1`,
    [limit, kind ?? null],
  )
  if (entries.length === 0) return []
  const lines = await q.query(
    `SELECT entry_seq, account_id, amount_cents FROM journal_lines WHERE entry_seq = ANY($1::bigint[]) ORDER BY id`,
    [entries.map((e) => e.seq)],
  )
  return entries.map((e) => ({
    seq: e.seq,
    id: e.id,
    kind: e.kind,
    memo: e.memo,
    simTime: (e.sim_time as Date).toISOString(),
    lines: lines
      .filter((l) => l.entry_seq === e.seq)
      .map((l) => ({ accountId: l.account_id as string, amountCents: l.amount_cents as number })),
  }))
}

export async function loadAudit(q: Queryable, limit = 60): Promise<AuditEntry[]> {
  const rows = await q.query(
    `SELECT a.seq, u.display_name, a.action, a.target_type, a.target_id, a.data, a.created_at
     FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id ORDER BY a.seq DESC LIMIT $1`,
    [limit],
  )
  return rows.map((r) => ({
    seq: r.seq,
    actor: r.display_name,
    action: r.action,
    target: r.target_id ? `${r.target_type}:${r.target_id}` : null,
    data: r.data,
    at: (r.created_at as Date).toISOString(),
  }))
}
