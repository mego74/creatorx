# CreatorX

An exchange for **creator revenue shares**. A creator sells a slice of their future revenue for a fixed term; investors buy shares in it, are paid a cut of that revenue every month, and trade the shares on an order book.

This repository is the whole product running on **paper money**: a double-entry ledger, a price-time matching engine, fixed-price offerings with escrow, monthly payouts split to the cent, a valuation model, a creator-side studio and an operations console — plus a simulated market (fictional creators, bot traders, accelerated time) so there is something real to trade against from the first second.

> Nothing here is an offer of securities and no real money moves. See [What it would take to go live](#what-it-would-take-to-go-live).

## Run it

Needs Node 22.22 or newer. No database to install.

```bash
npm install
npm run dev
```

Open http://localhost:5173. The first start builds two years of market history (about two seconds) into `./data`.

- **Start fresh** gives you a guest account with $10,000 of paper money.
- **Tour a demo portfolio** signs you into an account with fourteen months of holdings and payouts.
- **Operations desk (demo)**, at the bottom of the sign-in sheet, opens the books.

One market day passes every 8 seconds, so a month-end payout lands roughly every four minutes. The market pauses itself when nobody is connected.

```bash
npm test          # unit, property and end-to-end tests; each file gets its own in-memory Postgres
npm run typecheck
npm run build     # web app to dist/web, server to dist/server
npm start         # production: one process serves the API and the built app
npm run reset     # delete ./data and start the market over
```

## What one share is

A security here is a contract: *X% of a creator's revenue from named sources, for N months, split across S shares.* One share is entitled to `X% ÷ S` of every eligible dollar until the term ends, and nothing after. It is a claim on revenue, not ownership of the creator or their company.

Because the contract ends, a share **amortises**: its price drifts toward zero as payouts are made. The honest measures are *total return* (price plus payouts received) and *implied return* (the IRR of buying today and collecting the projected payouts). Both are first-class in the UI; price change alone is not.

## How it is built

```
 browser ── React + Vite ──────────────────────────────┐
   REST (commands, reads)        SSE (prices, events)  │
                                                       ▼
 ┌──────────────────────── Hono API ───────────────────────────┐
 │ sessions · validation · rate limits · origin check          │
 └──────────────┬───────────────────────────────┬──────────────┘
        commands │                         reads │
                 ▼                               ▼
 ┌──────── Exchange (sequencer) ────────┐   read models (SQL)
 │ one command at a time, one database  │
 │ transaction each, effects published  │◀── scheduler: day roll, month close,
 │ only after commit                    │    offering settlement, reconciliation
 └──┬────────┬──────────┬───────────┬───┘◀── market bots (ordinary accounts)
    ▼        ▼          ▼           ▼
  ledger   orders    offerings   payouts        valuation model (shared with
    └────────┴──── Postgres ──────┘             the browser for the studio)
```

**The rules the money code keeps**

- **Integers only.** Every amount is whole cents, every rate whole basis points; intermediate products use `BigInt`. Floats appear only in estimates (the valuation model), never in a balance.
- **Double entry.** Money moves only by posting a journal entry whose lines sum to zero. Money enters from `world:*` accounts that run negative, so the sum of all balances is always exactly zero.
- **The database refuses bad books.** A deferred constraint trigger rejects any entry that does not balance; triggers make the journal append-only; `CHECK` constraints make overdrafts, over-reserved cash and oversold positions impossible even if application code were wrong.
- **One writer.** Every state-changing command goes through `Exchange.exec`: serialised, one transaction, all-or-nothing. Each command also takes a database-wide lock, so this does not depend on there being only one server process. Clients are told about a change only after it commits.
- **Reservations, not hope.** A buy order holds cash for its worst case; a sell order reserves its shares. A fill releases exactly what it spends. The taker fee is charged on the running order total so per-fill rounding cannot compound.
- **Retries are safe.** Orders, subscriptions and deposits carry an idempotency key; sending one twice does it once.
- **Trust, then verify.** A reconciler re-derives every balance from the journal and checks twelve invariants (ledger nets to zero, holds match open orders, shares are conserved, escrow matches subscriptions, payouts equal their pool, fills match the tape, …). It runs on a schedule, on demand from the ops console, and after every test — including a property test that throws random order flow at the engine.

**The simulated market** is confined to `server/sim`. Creators' monthly revenue comes from a seeded stochastic model. A market maker quotes each security around its model value and a crowd of bots trades and subscribes to offerings. The bots have no privileges: they are ordinary accounts placing ordinary orders, so every print is a real match and the books reconcile with them included. History is not inserted as finished rows; the seeder replays two years through the real offering, trading and payout code.

## Layout

```
shared/          money math, calendar, valuation model, API types (used by server and web)
server/
  domain/        ledger, orders, offerings, distributions, studio, reconcile
  queries/       read models
  sim/           revenue model, creator roster, bots, scheduler, seeder
  http/          API routes, auth, rate limiting
  db/            schema and the two database drivers
  exchange.ts    the sequencer
web/src/         pages, components, live data layer, design system
tests/           unit, property and end-to-end API tests
```

## Configuration

Copy `.env.example` to `.env`. The ones that matter:

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | *(empty)* | Empty runs the embedded Postgres in `DATA_DIR`, which one process at a time may open (a second is refused with a message saying who holds it). A `postgres://` URL uses that server (`PG_POOL_MAX` sets the pool size, default 10). |
| `DEMO_MODE` | on locally, **off in production** | One-click guest, demo and ops sign-ins, and automatic review of creator applications. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | *(unset)* | Ensures an operations login at boot. Needed when demo mode is off. If an account with that email already exists it is taken over and signed out everywhere. |
| `TRUST_PROXY` | `0` | How many reverse proxies are in front of the server. Rate limits go by client address: `0` uses the connection's own address and ignores `X-Forwarded-For`; behind one proxy set `1`. |
| `ALLOWED_HOSTS` | this machine locally, any in production | Host names the API answers for. Set it to your domain in production. |
| `SIM_SECONDS_PER_DAY` | `8` | Real seconds per market day. |
| `SIM_ENABLED` | `true` | `false` turns the bots off and runs the clock in real time. |
| `TAKER_FEE_BPS`, `PLACEMENT_FEE_BPS` | `50`, `400` | Trading fee on liquidity-taking fills; fee on capital raised. |

## Deploying

`npm run build && npm start` runs one Node process that serves the API and the built web app on `PORT`. A `Dockerfile` is included. For a public demo set `DEMO_MODE=true`; for anything else leave it off and set the admin login. Behind a hosting platform's proxy set `TRUST_PROXY=1` (otherwise every visitor shares one rate limit) and set `ALLOWED_HOSTS` to your domain.

What has and has not been exercised here:

- **The Postgres-server driver is tested, with a caveat.** `tests/postgres-driver.test.ts` runs an offering, trading, a cancel and a payout through `node-postgres` over the real wire protocol, against the embedded engine with a pool of one connection. It has not been run against a standalone Postgres server or under concurrent connections; do that before relying on it.
- **The Docker image has not been built.**

- **The embedded database is for development and demos.** It survives a crash of the process, but it never forces writes to disk, so a power cut can lose recent commits. The server says so at boot if it is started in production without `DATABASE_URL`.

Run one server instance. If a second is ever pointed at the same Postgres database the books stay correct, because every command takes a database lock and each market day is rolled only once. The market clock, the bots and the rate limits are still per process, so the simulated market would run double.

## What it would take to go live

The software is the smaller half. Selling revenue shares to the public for real money means, at minimum:

- **A licensed intermediary.** Primary offerings through a registered funding portal or broker-dealer; secondary trading through an alternative trading system. Offerings need an exemption or registration and real disclosures.
- **Identity and eligibility.** KYC/AML, investor limits, sanctions screening.
- **Real money rails.** Deposits and withdrawals through a payments partner, with customer funds held at a bank; the `world:paper_deposits` account becomes a bank account.
- **Verified revenue, collected at source.** Platform and bank connections, and revenue routed through a controlled collection account, so payouts never depend on a creator choosing to pay. `recordRevenueReport` is where that plugs in.
- **Market integrity.** Creators hold inside information about their own revenue; surveillance, disclosure rules and trading restrictions are part of the product.

Every creator, figure and trader in this repository is fictional.
