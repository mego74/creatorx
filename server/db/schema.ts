import type { Db } from './index'

/**
 * Migrations are append-only: never edit one that has shipped, add a new one.
 * All money is BIGINT cents, all rates are INT basis points, market days and
 * periods are sortable TEXT ("2026-11-30", "2026-11").
 */
/**
 * Gives every offering that has no verification record a simulated one: passed,
 * by method "demo", unless it is still in review or was rejected. Used by the
 * migration that introduced the checks (for databases that already had
 * offerings) and by the seeder (the demo's invented creators were, in their
 * fiction, checked like anyone else). Part of migration 002: do not change it.
 */
export const SIMULATED_CHECKS_SQL = /* sql */ `
INSERT INTO verifications (offering_id, creator_id, applied_at, channel_code,
                           channel_status, channel_method, channel_at,
                           revenue_status, revenue_method, revenue_at,
                           agreement_status, agreement_at,
                           collection_status, collection_method, collection_at)
SELECT o.id, s.creator_id, COALESCE(o.opens_at, o.created_at), 'creatorx-' || substr(md5(o.id), 1, 10),
       CASE WHEN o.status IN ('in_review', 'rejected') THEN 'pending' ELSE 'verified' END,
       CASE WHEN o.status IN ('in_review', 'rejected') THEN NULL ELSE 'demo' END,
       CASE WHEN o.status IN ('in_review', 'rejected') THEN NULL ELSE COALESCE(o.opens_at, o.created_at) END,
       CASE WHEN o.status IN ('in_review', 'rejected') THEN 'pending' ELSE 'verified' END,
       CASE WHEN o.status IN ('in_review', 'rejected') THEN NULL ELSE 'demo' END,
       CASE WHEN o.status IN ('in_review', 'rejected') THEN NULL ELSE COALESCE(o.opens_at, o.created_at) END,
       CASE WHEN o.status IN ('in_review', 'rejected') THEN 'pending' ELSE 'signed' END,
       CASE WHEN o.status IN ('in_review', 'rejected') THEN NULL ELSE COALESCE(o.opens_at, o.created_at) END,
       CASE WHEN o.status IN ('in_review', 'rejected') THEN 'pending' ELSE 'authorized' END,
       CASE WHEN o.status IN ('in_review', 'rejected') THEN NULL ELSE 'demo' END,
       CASE WHEN o.status IN ('in_review', 'rejected') THEN NULL ELSE COALESCE(o.opens_at, o.created_at) END
FROM offerings o JOIN securities s ON s.id = o.security_id
WHERE NOT EXISTS (SELECT 1 FROM verifications v WHERE v.offering_id = o.id)`

export const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: '001_core',
    sql: /* sql */ `
-- ---------------------------------------------------------------- people --
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT,
  role          TEXT NOT NULL DEFAULT 'investor' CHECK (role IN ('investor', 'admin', 'bot')),
  is_guest      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

-- ---------------------------------------------------------------- ledger --
-- Double entry. An account's balance is the sum of its journal lines; the
-- cached balance is updated in the same transaction and checked by the
-- reconciler. held_cents is cash reserved by open buy orders: still owned,
-- not spendable.
CREATE TABLE accounts (
  id             TEXT PRIMARY KEY,
  type           TEXT NOT NULL CHECK (type IN
                   ('user_cash', 'platform_fees', 'world', 'creator_proceeds', 'creator_earnings', 'escrow')),
  owner_user_id  TEXT REFERENCES users(id),
  balance_cents  BIGINT NOT NULL DEFAULT 0,
  held_cents     BIGINT NOT NULL DEFAULT 0,
  allow_negative BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT accounts_no_overdraft   CHECK (allow_negative OR balance_cents >= 0),
  CONSTRAINT accounts_hold_positive  CHECK (held_cents >= 0),
  CONSTRAINT accounts_hold_covered   CHECK (allow_negative OR held_cents <= balance_cents)
);
CREATE UNIQUE INDEX accounts_one_cash_per_user ON accounts (owner_user_id) WHERE type = 'user_cash';

CREATE TABLE journal_entries (
  seq             BIGSERIAL PRIMARY KEY,
  id              TEXT NOT NULL UNIQUE,
  kind            TEXT NOT NULL,
  memo            TEXT NOT NULL DEFAULT '',
  ref_type        TEXT,
  ref_id          TEXT,
  idempotency_key TEXT UNIQUE,
  sim_time        TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX journal_entries_ref_idx ON journal_entries (ref_type, ref_id);

CREATE TABLE journal_lines (
  id                  BIGSERIAL PRIMARY KEY,
  entry_seq           BIGINT NOT NULL REFERENCES journal_entries(seq),
  account_id          TEXT NOT NULL REFERENCES accounts(id),
  amount_cents        BIGINT NOT NULL CHECK (amount_cents <> 0),
  balance_after_cents BIGINT NOT NULL
);
CREATE INDEX journal_lines_entry_idx ON journal_lines (entry_seq);
CREATE INDEX journal_lines_account_idx ON journal_lines (account_id, id DESC);

-- The database itself refuses an entry that does not sum to zero …
CREATE FUNCTION journal_entry_must_balance() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE total BIGINT;
BEGIN
  SELECT COALESCE(SUM(amount_cents), 0) INTO total FROM journal_lines WHERE entry_seq = NEW.entry_seq;
  IF total <> 0 THEN
    RAISE EXCEPTION 'journal entry % does not balance (off by % cents)', NEW.entry_seq, total;
  END IF;
  RETURN NULL;
END $fn$;

CREATE CONSTRAINT TRIGGER journal_lines_balance
  AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entry_must_balance();

-- … and refuses to rewrite history.
CREATE FUNCTION journal_is_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'the journal is append-only';
END $fn$;

CREATE TRIGGER journal_entries_append_only BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION journal_is_append_only();
CREATE TRIGGER journal_lines_append_only BEFORE UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION journal_is_append_only();
CREATE TRIGGER journal_entries_no_truncate BEFORE TRUNCATE ON journal_entries
  FOR EACH STATEMENT EXECUTE FUNCTION journal_is_append_only();
CREATE TRIGGER journal_lines_no_truncate BEFORE TRUNCATE ON journal_lines
  FOR EACH STATEMENT EXECUTE FUNCTION journal_is_append_only();

-- -------------------------------------------------------------- creators --
CREATE TABLE creators (
  id            TEXT PRIMARY KEY,
  slug          TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  handle        TEXT NOT NULL,
  category      TEXT NOT NULL,
  tagline       TEXT NOT NULL DEFAULT '',
  bio           TEXT NOT NULL DEFAULT '',
  hue           INT NOT NULL DEFAULT 220,
  platforms     JSONB NOT NULL DEFAULT '[]',
  verified      BOOLEAN NOT NULL DEFAULT FALSE,
  owner_user_id TEXT REFERENCES users(id),
  sim_params    JSONB NOT NULL DEFAULT '{}',
  sim_state     JSONB NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE revenue_reports (
  creator_id        TEXT NOT NULL REFERENCES creators(id),
  period            TEXT NOT NULL,
  ads_cents         BIGINT NOT NULL CHECK (ads_cents >= 0),
  sponsors_cents    BIGINT NOT NULL CHECK (sponsors_cents >= 0),
  merch_cents       BIGINT NOT NULL CHECK (merch_cents >= 0),
  memberships_cents BIGINT NOT NULL CHECK (memberships_cents >= 0),
  total_cents       BIGINT NOT NULL,
  subscribers       BIGINT NOT NULL,
  views             BIGINT NOT NULL,
  engagement_bps    INT NOT NULL,
  uploads           INT NOT NULL,
  reported_at       TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (creator_id, period)
);

-- ------------------------------------------------------------ securities --
-- One security = one revenue-share contract. A share is entitled to
-- revenue_share_bps / total_shares of the creator's eligible revenue for
-- every period from start_period to end_period.
CREATE TABLE securities (
  id                      TEXT PRIMARY KEY,
  creator_id              TEXT NOT NULL REFERENCES creators(id),
  ticker                  TEXT NOT NULL UNIQUE,
  revenue_share_bps       INT NOT NULL CHECK (revenue_share_bps BETWEEN 1 AND 5000),
  term_months             INT NOT NULL CHECK (term_months BETWEEN 6 AND 120),
  eligible_sources        JSONB NOT NULL,
  total_shares            BIGINT NOT NULL CHECK (total_shares > 0),
  issued_shares           BIGINT NOT NULL DEFAULT 0 CHECK (issued_shares >= 0),
  status                  TEXT NOT NULL CHECK (status IN ('offering', 'trading', 'matured', 'cancelled')),
  offer_price_cents       BIGINT NOT NULL CHECK (offer_price_cents > 0),
  start_period            TEXT,
  end_period              TEXT,
  periods_paid            INT NOT NULL DEFAULT 0,
  last_price_cents        BIGINT,
  prev_close_cents        BIGINT,
  fair_value_cents        BIGINT,
  valuation               JSONB,
  sentiment               DOUBLE PRECISION NOT NULL DEFAULT 0,
  total_distributed_cents BIGINT NOT NULL DEFAULT 0,
  listed_at               TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT securities_issue_cap CHECK (issued_shares <= total_shares)
);
CREATE INDEX securities_creator_idx ON securities (creator_id);

CREATE TABLE offerings (
  id                TEXT PRIMARY KEY,
  security_id       TEXT NOT NULL UNIQUE REFERENCES securities(id),
  price_cents       BIGINT NOT NULL CHECK (price_cents > 0),
  shares_offered    BIGINT NOT NULL CHECK (shares_offered > 0),
  min_shares        BIGINT NOT NULL CHECK (min_shares >= 0),
  shares_subscribed BIGINT NOT NULL DEFAULT 0,
  status            TEXT NOT NULL CHECK (status IN ('in_review', 'upcoming', 'live', 'funded', 'failed', 'rejected')),
  opens_at          TIMESTAMPTZ,
  closes_at         TIMESTAMPTZ,
  use_of_funds      TEXT NOT NULL DEFAULT '',
  placement_fee_bps INT NOT NULL,
  review_note       TEXT,
  settled_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT offerings_not_oversold CHECK (shares_subscribed <= shares_offered)
);

CREATE TABLE subscriptions (
  id              TEXT PRIMARY KEY,
  offering_id     TEXT NOT NULL REFERENCES offerings(id),
  user_id         TEXT NOT NULL REFERENCES users(id),
  shares          BIGINT NOT NULL CHECK (shares > 0),
  amount_cents    BIGINT NOT NULL CHECK (amount_cents > 0),
  status          TEXT NOT NULL CHECK (status IN ('committed', 'allocated', 'refunded')),
  idempotency_key TEXT,
  sim_time        TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX subscriptions_offering_idx ON subscriptions (offering_id);
CREATE INDEX subscriptions_user_idx ON subscriptions (user_id);

CREATE TABLE positions (
  user_id            TEXT NOT NULL REFERENCES users(id),
  security_id        TEXT NOT NULL REFERENCES securities(id),
  quantity           BIGINT NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  reserved           BIGINT NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  cost_basis_cents   BIGINT NOT NULL DEFAULT 0,
  realized_pnl_cents BIGINT NOT NULL DEFAULT 0,
  income_cents       BIGINT NOT NULL DEFAULT 0,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, security_id),
  CONSTRAINT positions_reserve_covered CHECK (reserved <= quantity)
);
CREATE INDEX positions_security_idx ON positions (security_id) WHERE quantity > 0;

-- --------------------------------------------------------------- trading --
CREATE TABLE orders (
  seq                   BIGSERIAL PRIMARY KEY,
  id                    TEXT NOT NULL UNIQUE,
  user_id               TEXT NOT NULL REFERENCES users(id),
  security_id           TEXT NOT NULL REFERENCES securities(id),
  side                  TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  type                  TEXT NOT NULL CHECK (type IN ('limit', 'market')),
  limit_price_cents     BIGINT NOT NULL CHECK (limit_price_cents > 0),
  quantity              BIGINT NOT NULL CHECK (quantity > 0),
  filled_quantity       BIGINT NOT NULL DEFAULT 0,
  filled_notional_cents BIGINT NOT NULL DEFAULT 0,
  fee_cents             BIGINT NOT NULL DEFAULT 0,
  held_cents            BIGINT NOT NULL DEFAULT 0 CHECK (held_cents >= 0),
  status                TEXT NOT NULL CHECK (status IN ('open', 'partial', 'filled', 'cancelled')),
  idempotency_key       TEXT,
  sim_time              TIMESTAMPTZ NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key),
  CONSTRAINT orders_not_overfilled CHECK (filled_quantity <= quantity)
);
CREATE INDEX orders_book_idx ON orders (security_id, side, limit_price_cents, seq) WHERE status IN ('open', 'partial');
CREATE INDEX orders_user_idx ON orders (user_id, seq DESC);
CREATE INDEX orders_user_open_idx ON orders (user_id, security_id) WHERE status IN ('open', 'partial');

CREATE TABLE trades (
  seq           BIGSERIAL PRIMARY KEY,
  id            TEXT NOT NULL UNIQUE,
  security_id   TEXT NOT NULL REFERENCES securities(id),
  price_cents   BIGINT NOT NULL CHECK (price_cents > 0),
  quantity      BIGINT NOT NULL CHECK (quantity > 0),
  buy_order_id  TEXT NOT NULL,
  sell_order_id TEXT NOT NULL,
  buyer_id      TEXT NOT NULL REFERENCES users(id),
  seller_id     TEXT NOT NULL REFERENCES users(id),
  taker_side    TEXT NOT NULL CHECK (taker_side IN ('buy', 'sell')),
  fee_cents     BIGINT NOT NULL DEFAULT 0,
  entry_seq     BIGINT NOT NULL REFERENCES journal_entries(seq),
  sim_time      TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX trades_security_idx ON trades (security_id, seq DESC);
CREATE INDEX trades_buyer_idx ON trades (buyer_id, seq DESC);
CREATE INDEX trades_seller_idx ON trades (seller_id, seq DESC);

CREATE TABLE candles (
  security_id      TEXT NOT NULL REFERENCES securities(id),
  day              TEXT NOT NULL,
  open_cents       BIGINT NOT NULL,
  high_cents       BIGINT NOT NULL,
  low_cents        BIGINT NOT NULL,
  close_cents      BIGINT NOT NULL,
  volume           BIGINT NOT NULL DEFAULT 0,
  fair_value_cents BIGINT,
  PRIMARY KEY (security_id, day)
);

-- --------------------------------------------------------------- payouts --
CREATE TABLE distributions (
  id                     TEXT PRIMARY KEY,
  security_id            TEXT NOT NULL REFERENCES securities(id),
  period                 TEXT NOT NULL,
  eligible_revenue_cents BIGINT NOT NULL,
  pool_cents             BIGINT NOT NULL,
  shares_outstanding     BIGINT NOT NULL,
  holders                INT NOT NULL,
  entry_seq              BIGINT REFERENCES journal_entries(seq),
  paid_at                TIMESTAMPTZ NOT NULL,
  UNIQUE (security_id, period)
);

CREATE TABLE distribution_payouts (
  distribution_id TEXT NOT NULL REFERENCES distributions(id),
  user_id         TEXT NOT NULL REFERENCES users(id),
  shares          BIGINT NOT NULL,
  amount_cents    BIGINT NOT NULL,
  PRIMARY KEY (distribution_id, user_id)
);
CREATE INDEX distribution_payouts_user_idx ON distribution_payouts (user_id);

-- ------------------------------------------------------------------ feed --
CREATE TABLE market_events (
  seq         BIGSERIAL PRIMARY KEY,
  type        TEXT NOT NULL,
  creator_id  TEXT REFERENCES creators(id),
  security_id TEXT REFERENCES securities(id),
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  data        JSONB NOT NULL DEFAULT '{}',
  sim_time    TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX market_events_security_idx ON market_events (security_id, seq DESC);

CREATE TABLE notifications (
  seq        BIGSERIAL PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL DEFAULT '',
  data       JSONB NOT NULL DEFAULT '{}',
  read_at    TIMESTAMPTZ,
  sim_time   TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (user_id, seq DESC);

CREATE TABLE watchlist (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  security_id TEXT NOT NULL REFERENCES securities(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, security_id)
);

CREATE TABLE portfolio_snapshots (
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day          TEXT NOT NULL,
  equity_cents BIGINT NOT NULL,
  cash_cents   BIGINT NOT NULL,
  PRIMARY KEY (user_id, day)
);

-- ------------------------------------------------------------ operations --
CREATE TABLE platform_state (
  key   TEXT PRIMARY KEY,
  value JSONB NOT NULL
);

CREATE TABLE audit_log (
  seq         BIGSERIAL PRIMARY KEY,
  actor_id    TEXT,
  action      TEXT NOT NULL,
  target_type TEXT,
  target_id   TEXT,
  data        JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE reconciliations (
  seq      BIGSERIAL PRIMARY KEY,
  ok       BOOLEAN NOT NULL,
  checks   JSONB NOT NULL,
  sim_time TIMESTAMPTZ,
  ran_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
`,
  },
  {
    id: '002_gatekeeping',
    sql: /* sql */ `
-- ----------------------------------------------------------- gatekeeping --
-- What an application has to prove before its offering may open: that the
-- channel is the applicant's, that the revenue is real, that the agreement is
-- signed, and that the revenue share can be collected. One row per offering;
-- every confirmation records who made it, how and when.
CREATE TABLE verifications (
  offering_id        TEXT PRIMARY KEY REFERENCES offerings(id),
  creator_id         TEXT NOT NULL REFERENCES creators(id),
  -- When it was applied for, in market time: the track record covers the twelve months before it.
  applied_at         TIMESTAMPTZ NOT NULL,
  -- What the applicant claimed up front (revenue, growth, audience), kept to compare with what is confirmed.
  pitch              JSONB NOT NULL DEFAULT '{}',

  channel_code       TEXT NOT NULL UNIQUE,
  channel_status     TEXT NOT NULL DEFAULT 'pending' CHECK (channel_status IN ('pending', 'claimed', 'verified', 'failed')),
  channel_method     TEXT CHECK (channel_method IN ('youtube_api', 'staff', 'demo')),
  channel_note       TEXT,
  channel_evidence   JSONB NOT NULL DEFAULT '{}',
  channel_by         TEXT REFERENCES users(id),
  channel_at         TIMESTAMPTZ,

  revenue_status     TEXT NOT NULL DEFAULT 'pending' CHECK (revenue_status IN ('pending', 'submitted', 'verified', 'rejected')),
  revenue_method     TEXT CHECK (revenue_method IN ('platform_access', 'documents', 'connected', 'demo')),
  revenue_evidence   TEXT NOT NULL DEFAULT '',
  revenue_note       TEXT,
  revenue_by         TEXT REFERENCES users(id),
  revenue_at         TIMESTAMPTZ,

  agreement_status   TEXT NOT NULL DEFAULT 'pending' CHECK (agreement_status IN ('pending', 'signed')),
  agreement_text     TEXT,
  agreement_hash     TEXT,
  agreement_name     TEXT,
  agreement_by       TEXT REFERENCES users(id),
  agreement_at       TIMESTAMPTZ,
  agreement_ip       TEXT,

  collection_status  TEXT NOT NULL DEFAULT 'pending' CHECK (collection_status IN ('pending', 'authorized')),
  collection_method  TEXT CHECK (collection_method IN ('payout_routing', 'direct_debit', 'demo')),
  collection_at      TIMESTAMPTZ,

  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX verifications_creator_idx ON verifications (creator_id);

-- A month of revenue as the creator states it. It becomes part of the official
-- record (revenue_reports), and can move money, only once staff confirm it.
CREATE TABLE revenue_statements (
  creator_id        TEXT NOT NULL REFERENCES creators(id),
  period            TEXT NOT NULL,
  ads_cents         BIGINT NOT NULL CHECK (ads_cents >= 0),
  sponsors_cents    BIGINT NOT NULL CHECK (sponsors_cents >= 0),
  merch_cents       BIGINT NOT NULL CHECK (merch_cents >= 0),
  memberships_cents BIGINT NOT NULL CHECK (memberships_cents >= 0),
  subscribers       BIGINT NOT NULL DEFAULT 0 CHECK (subscribers >= 0),
  views             BIGINT NOT NULL DEFAULT 0 CHECK (views >= 0),
  uploads           INT NOT NULL DEFAULT 0 CHECK (uploads >= 0),
  status            TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'confirmed', 'rejected')),
  method            TEXT CHECK (method IN ('platform_access', 'documents', 'connected', 'demo')),
  evidence          TEXT NOT NULL DEFAULT '',
  note              TEXT,
  submitted_by      TEXT REFERENCES users(id),
  submitted_at      TIMESTAMPTZ NOT NULL,
  confirmed_by      TEXT REFERENCES users(id),
  confirmed_at      TIMESTAMPTZ,
  PRIMARY KEY (creator_id, period)
);
CREATE INDEX revenue_statements_waiting_idx ON revenue_statements (submitted_at) WHERE status = 'submitted';

-- Invitations staff hand to creators they have recruited.
CREATE TABLE creator_invites (
  code        TEXT PRIMARY KEY,
  note        TEXT NOT NULL DEFAULT '',
  created_by  TEXT REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_by     TEXT REFERENCES users(id),
  used_at     TIMESTAMPTZ,
  offering_id TEXT REFERENCES offerings(id),
  revoked_at  TIMESTAMPTZ
);

-- Where a creator's monthly revenue comes from: the demo's model, or statements that staff confirm.
ALTER TABLE creators ADD COLUMN revenue_source TEXT NOT NULL DEFAULT 'simulated'
  CHECK (revenue_source IN ('simulated', 'statements'));

-- Offerings that existed before these checks did belong to the simulated market.
${SIMULATED_CHECKS_SQL};
`,
  },
  {
    id: '003_simulated_check_dates',
    sql: /* sql */ `
-- Simulated checks are dated from when their offering opened (market time), not from when the row was written.
UPDATE verifications v
SET channel_at = x.at, revenue_at = x.at, agreement_at = x.at, collection_at = x.at
FROM (SELECT o.id, COALESCE(o.opens_at, o.created_at) AS at FROM offerings o) x
WHERE x.id = v.offering_id AND v.channel_method = 'demo' AND v.revenue_method = 'demo' AND v.collection_method = 'demo';
`,
  },
  {
    id: '004_waitlist',
    sql: /* sql */ `
-- People who asked to be told when they can list (creators) or invest for real (investors).
-- An address is taken as typed: nothing here says it was confirmed.
CREATE TABLE waitlist (
  id          BIGSERIAL PRIMARY KEY,
  role        TEXT NOT NULL CHECK (role IN ('creator', 'investor')),
  email       TEXT NOT NULL CHECK (email = lower(email)),
  name        TEXT NOT NULL DEFAULT '',
  channel     TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (email, role)
);
`,
  },
]

export async function migrate(db: Db): Promise<string[]> {
  await db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  )
  const done = new Set((await db.query<{ id: string }>('SELECT id FROM schema_migrations')).map((r) => r.id))
  const applied: string[] = []
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue
    await db.tx(async (tx) => {
      await tx.exec(m.sql)
      await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [m.id])
    })
    applied.push(m.id)
  }
  return applied
}
