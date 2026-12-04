# CreatorX

An exchange for **creator revenue shares**. A creator sells a slice of their future revenue for a fixed term; investors buy shares in it, are paid a cut of that revenue every month, and trade the shares on an order book.

This repository is the whole product running on **paper money**: a double-entry ledger, a price-time matching engine, fixed-price offerings with escrow, monthly payouts split to the cent, a valuation model, a creator-side studio and an operations console. The site runs two markets: a **demo** with a simulated market (fictional creators, bot traders, accelerated time), so there is something to trade against from the first second, and the **real market**, where people sign in and only creators who have been checked are listed. The real market is **not open yet**: until it is, the site offers the demo and a waiting list.

> Nothing here is an offer of securities and no real money moves. See [What it would take to go live](#what-it-would-take-to-go-live).

A six-page overview of the product and its architecture: [docs/CreatorX-Product-and-Architecture.pdf](docs/CreatorX-Product-and-Architecture.pdf).

## Run it

Needs Node 22.22 or newer. No database to install.

```bash
npm install
npm run dev
```

Open http://localhost:5173. The first page has the pitch, the demo, and a waiting list (creator or investor).

**The real market is shut until `REAL_MARKET_OPEN=true`.** While it is shut nobody can open an account or sign in there, the site has no sign-in anywhere, and every `/real` address leads to the waiting list. The one exception is `/real/ops`, where staff sign in to read the list. Once it is open, the first page shows both:

| | The demo, `/demo` | The real market, `/real`, once open |
|---|---|---|
| Who is listed | 18 invented creators, each at its own price | Only creators who applied and passed [the four checks](#listing-a-creator). It starts empty. |
| Getting in | One click, no sign-up | An account by email and password |
| Money | A fixed $10,000 of play money, no top-ups | The same fixed stake, in paper money |
| Other traders | A market maker and 24 simulated investors | Whoever else has signed up |
| Clock | A market day every 8 seconds, paused when nobody is connected | Real time |
| Staff | An automated reviewer. Visitors cannot open the operations desk; `DEMO_OPS=true` adds a one-click way in, for showing it off | The `ADMIN_EMAIL` account, at `/real/ops`: it reads the waiting list and checks and approves each creator |

The two are separate exchanges inside one server: each has its own database (`./data/demo`, `./data/real`), accounts, ledger and sign-in. Play money cannot reach the real market's books.

In the demo a month-end payout lands roughly every four minutes. Its market is finite (every share has a term and nothing new lists after the first months), so the demo **rebuilds itself**: once it is twelve market months old and nobody is in it, it is replaced by a fresh one, and play accounts go with it.

To act as staff on the real market, put `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env`, restart, and sign in at http://localhost:5173/real/ops. That works whether or not the market is open, and nothing on the site links to it.

```bash
npm test          # unit, property and end-to-end tests; each file gets its own in-memory Postgres
npm run typecheck
npm run build     # web app to dist/web, server to dist/server
npm start         # production: one process serves the API and the built app
npm run reset     # delete the demo's data and start it over (the real market is left alone)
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
- **Nothing lists unchecked.** An application is a pitch, not a fact. Before its offering can open, the channel is proven to be the applicant's, twelve months of revenue are confirmed by staff, the agreement is signed and collection is authorised; approval is refused until all four have passed.
- **Trust, then verify.** A reconciler re-derives every balance from the journal and checks twelve invariants (ledger nets to zero, holds match open orders, shares are conserved, escrow matches subscriptions, payouts equal their pool, fills match the tape, …). It runs on a schedule, on demand from the ops console, and after every test — including a property test that throws random order flow at the engine.

**The simulated market** is confined to `server/sim`. Creators' monthly revenue comes from a seeded stochastic model. A market maker quotes each security around its model value and a crowd of bots trades and subscribes to offerings. The bots have no privileges: they are ordinary accounts placing ordinary orders, so every print is a real match and the books reconcile with them included. History is not inserted as finished rows; the seeder replays two years through the real offering, trading and payout code.

## Listing a creator

| Check | The creator | Staff |
|---|---|---|
| **Channel** | Puts a one-off code in their channel description | Sees it there and confirms |
| **Revenue** | States twelve months by source and says where the proof is | Confirms it at source (viewer access to the platform's own figures, or statements). Automatic red flags: below the pitch, sudden jumps, gaps, growth the record does not support, revenue out of proportion to the audience |
| **Agreement** | Reads and signs the revenue-share agreement, written from the exact terms | The signed words are kept with a SHA-256 fingerprint; investors can read them |
| **Collection** | Authorises collection at source (payout routing or direct debit) | A recorded mandate on paper money |

- **Approval** is by staff, in the Operations desk, and only once all four have passed. Each confirmation records who, how and when.
- **After listing**, a real creator states each month; confirming it records the revenue, collects it and pays investors in one step. Until then nobody is paid on it, and months are confirmed in order.
- **Recruiting.** Staff issue invitation codes; `STUDIO_INVITE_ONLY=true` makes a code the only way to apply.
- **In the demo** the creators are invented, so a track record is generated around the pitch and an automated reviewer stands in for staff. It checks nothing, and every such listing is labelled *Simulated*. It never acts on a real creator.

What this does not do: pull figures from YouTube automatically (that needs Google API credentials) or move real money.

## Layout

```
shared/          money math, calendar, valuation model, API types (used by server and web)
server/
  domain/        ledger, orders, offerings, distributions, studio, reconcile,
                 verification (the four checks), statements (monthly), invites
  queries/       read models
  sim/           revenue model, creator roster, bots, scheduler, seeder
  http/          API routes, auth, rate limiting
  db/            schema and the two database drivers
  exchange.ts    the sequencer
  site.ts        both markets behind one HTTP app; rebuilds the demo as it ages
web/src/         pages, components, live data layer, design system
tests/           unit, property and end-to-end API tests
```

## Configuration

Copy `.env.example` to `.env`. The ones that matter:

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | *(empty)* | The real market's database. Empty runs the embedded Postgres in `DATA_DIR`, which one process at a time may open (a second is refused with a message saying who holds it). A `postgres://` URL uses that server (`PG_POOL_MAX` sets the pool size, default 10). |
| `VENUES` | `demo,real` | Which markets to run. `demo` or `real` runs one on its own. |
| `REAL_MARKET_OPEN` | `false` | `false`: the real market opens no accounts and signs in nobody but its staff, sign-ins left over from before are not honored, and the site offers the demo and the waiting list. `true` opens it. |
| `DEMO_DATABASE_URL` | *(empty)* | A Postgres server for the demo. Empty keeps the demo on the embedded database even when `DATABASE_URL` is set. It is wiped whenever the demo rebuilds, so it must not be the real market's. |
| `DEMO_WORLD_MONTHS` | `12` | The demo is rebuilt once it is this many market months old and nobody is in it. |
| `DEMO_OPS` | `false` | `true` adds a one-click sign-in to the demo's operations desk, for showing the desk off. Anyone who has it can pause the demo, so it is off unless you turn it on. |
| `PAPER_TOP_UPS` | `false` | `true` lets people add paper money beyond the starting stake. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | *(unset)* | The real market's operations login, ensured at boot and used at `/real/ops`. Without it nobody can read the waiting list or check or approve a creator. If an account with that email already exists it is taken over and signed out everywhere. |
| `STUDIO_INVITE_ONLY` | `false` | Only creators holding an invitation code from the Operations desk can apply to list. |
| `TRUST_PROXY` | `0` | How many reverse proxies are in front of the server. Rate limits go by client address: `0` uses the connection's own address and ignores `X-Forwarded-For`; behind one proxy set `1`. |
| `ALLOWED_HOSTS` | this machine locally, any in production | Host names the API answers for. Set it to your domain in production. |
| `SIM_SECONDS_PER_DAY` | `8` | Real seconds per market day in the demo. |
| `TAKER_FEE_BPS`, `PLACEMENT_FEE_BPS` | `50`, `400` | Trading fee on liquidity-taking fills; fee on capital raised. |

## Deploying

`npm run build && npm start` runs one Node process that serves the API and the built web app on `PORT`. A `Dockerfile` is included. Set the admin login for the real market, and `DATABASE_URL` for its data (the waiting list lives there); the demo can stay on the embedded database, since it is rebuilt anyway. Behind a hosting platform's proxy set `TRUST_PROXY=1` (otherwise every visitor shares one rate limit) and set `ALLOWED_HOSTS` to your domain.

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
- **Revenue pulled, not stated, and collected by a bank.** The checks here make staff confirm every figure before it counts and record a collection mandate. Going live means pulling the figures directly (platform and bank connections) and a real collection account with a banking partner, so payouts never depend on a creator choosing to pay.
- **Market integrity.** Creators hold inside information about their own revenue; surveillance, disclosure rules and trading restrictions are part of the product.

Every creator, figure and trader in this repository is fictional.
