/**
 * The reconciler re-derives the books from first principles and compares them
 * with the cached state the exchange runs on. It runs on a schedule, on demand
 * from the ops console, and after every test. Any failed check is a bug.
 */
import { one, type Queryable } from '../db'

export interface Check {
  name: string
  ok: boolean
  detail: string
}

export interface ReconcileResult {
  ok: boolean
  checks: Check[]
}

const sample = (rows: unknown[]) => JSON.stringify(rows).slice(0, 300)

export async function reconcile(q: Queryable): Promise<ReconcileResult> {
  const checks: Check[] = []
  const add = (name: string, bad: unknown[], okDetail: string) =>
    checks.push({ name, ok: bad.length === 0, detail: bad.length === 0 ? okDetail : sample(bad) })

  const totals = await one<{ lines: number; net: number; entries: number }>(
    q,
    `SELECT COUNT(*) AS lines, COALESCE(SUM(amount_cents), 0)::bigint AS net,
            COUNT(DISTINCT entry_seq) AS entries FROM journal_lines`,
  )
  checks.push({
    name: 'Ledger nets to zero',
    ok: totals.net === 0,
    detail:
      totals.net === 0
        ? `${totals.entries} entries, ${totals.lines} lines, net 0`
        : `ledger is off by ${totals.net} cents`,
  })

  add(
    'Every entry balances',
    await q.query(`SELECT entry_seq FROM journal_lines GROUP BY entry_seq HAVING SUM(amount_cents) <> 0 LIMIT 5`),
    'no unbalanced entries',
  )

  add(
    'Balances match the journal',
    await q.query(
      `SELECT a.id, a.balance_cents AS cached, COALESCE(l.s, 0)::bigint AS journal
       FROM accounts a
       LEFT JOIN (SELECT account_id, SUM(amount_cents)::bigint AS s FROM journal_lines GROUP BY account_id) l
         ON l.account_id = a.id
       WHERE a.balance_cents <> COALESCE(l.s, 0) LIMIT 5`,
    ),
    'every cached balance equals the sum of its lines',
  )

  add(
    'No overdrafts',
    await q.query(
      `SELECT id, balance_cents, held_cents FROM accounts
       WHERE held_cents < 0 OR (NOT allow_negative AND (balance_cents < 0 OR held_cents > balance_cents)) LIMIT 5`,
    ),
    'no account is negative or over-reserved',
  )

  add(
    'Cash holds match open buy orders',
    await q.query(
      `SELECT a.id, a.held_cents AS held, COALESCE(o.h, 0)::bigint AS open_orders
       FROM accounts a
       LEFT JOIN (SELECT user_id, SUM(held_cents)::bigint AS h FROM orders
                  WHERE side = 'buy' AND status IN ('open', 'partial') GROUP BY user_id) o
         ON o.user_id = a.owner_user_id
       WHERE a.type = 'user_cash' AND a.held_cents <> COALESCE(o.h, 0) LIMIT 5`,
    ),
    'reserved cash equals the cash open buy orders need',
  )

  add(
    'Closed orders hold nothing',
    await q.query(`SELECT id FROM orders WHERE status IN ('filled', 'cancelled') AND held_cents <> 0 LIMIT 5`),
    'no finished order is still reserving cash',
  )

  add(
    'Shares are conserved',
    await q.query(
      `SELECT s.ticker, s.issued_shares AS issued, COALESCE(p.q, 0)::bigint AS held
       FROM securities s
       LEFT JOIN (SELECT security_id, SUM(quantity)::bigint AS q FROM positions GROUP BY security_id) p
         ON p.security_id = s.id
       WHERE s.issued_shares <> COALESCE(p.q, 0) LIMIT 5`,
    ),
    'holdings add up to shares issued for every security',
  )

  add(
    'Share reserves match open sell orders',
    await q.query(
      `SELECT COALESCE(p.user_id, o.user_id) AS user_id, COALESCE(p.security_id, o.security_id) AS security_id,
              COALESCE(p.reserved, 0) AS reserved, COALESCE(o.r, 0)::bigint AS open_orders
       FROM positions p
       FULL JOIN (SELECT user_id, security_id, SUM(quantity - filled_quantity)::bigint AS r FROM orders
                  WHERE side = 'sell' AND status IN ('open', 'partial') GROUP BY user_id, security_id) o
         ON o.user_id = p.user_id AND o.security_id = p.security_id
       WHERE COALESCE(p.reserved, 0) <> COALESCE(o.r, 0) LIMIT 5`,
    ),
    'reserved shares equal the shares open sell orders need',
  )

  add(
    'Escrow matches committed subscriptions',
    await q.query(
      `SELECT o.id, COALESCE(a.balance_cents, 0) AS escrow, COALESCE(s.amt, 0)::bigint AS committed
       FROM offerings o
       LEFT JOIN accounts a ON a.id = 'offering:' || o.id || ':escrow'
       LEFT JOIN (SELECT offering_id, SUM(amount_cents)::bigint AS amt FROM subscriptions
                  WHERE status = 'committed' GROUP BY offering_id) s ON s.offering_id = o.id
       WHERE COALESCE(a.balance_cents, 0) <> COALESCE(s.amt, 0) LIMIT 5`,
    ),
    'each escrow account holds exactly what subscribers committed',
  )

  add(
    'Payouts add up to each pool',
    await q.query(
      `SELECT d.id, d.pool_cents AS pool, COALESCE(p.amt, 0)::bigint AS paid
       FROM distributions d
       LEFT JOIN (SELECT distribution_id, SUM(amount_cents)::bigint AS amt FROM distribution_payouts
                  GROUP BY distribution_id) p ON p.distribution_id = d.id
       WHERE d.pool_cents <> COALESCE(p.amt, 0) LIMIT 5`,
    ),
    'every distribution paid out its whole pool, to the cent',
  )

  add(
    'No crossed books',
    await q.query(
      `SELECT b.security_id, b.bid, a.ask FROM
         (SELECT security_id, MAX(limit_price_cents) AS bid FROM orders
          WHERE side = 'buy' AND status IN ('open', 'partial') GROUP BY security_id) b
       JOIN
         (SELECT security_id, MIN(limit_price_cents) AS ask FROM orders
          WHERE side = 'sell' AND status IN ('open', 'partial') GROUP BY security_id) a
         ON a.security_id = b.security_id
       WHERE b.bid >= a.ask LIMIT 5`,
    ),
    'best bid is below best ask everywhere',
  )

  add(
    'Fills match the tape',
    await q.query(
      `SELECT o.id, o.filled_quantity AS filled, COALESCE(t.q, 0)::bigint AS traded
       FROM orders o
       LEFT JOIN (SELECT order_id, SUM(quantity)::bigint AS q FROM
                    (SELECT buy_order_id AS order_id, quantity FROM trades
                     UNION ALL SELECT sell_order_id, quantity FROM trades) x
                  GROUP BY order_id) t ON t.order_id = o.id
       WHERE o.filled_quantity <> COALESCE(t.q, 0) LIMIT 5`,
    ),
    'every order’s filled quantity equals its trades',
  )

  return { ok: checks.every((c) => c.ok), checks }
}

export async function reconcileAndRecord(q: Queryable, simTime: Date | null): Promise<ReconcileResult> {
  const result = await reconcile(q)
  await q.query('INSERT INTO reconciliations (ok, checks, sim_time) VALUES ($1, $2::jsonb, $3)', [
    result.ok,
    JSON.stringify(result.checks),
    simTime,
  ])
  // Keep the last few hundred runs; this table is a status log, not a record.
  await q.query('DELETE FROM reconciliations WHERE seq < (SELECT MAX(seq) FROM reconciliations) - 300')
  return result
}
