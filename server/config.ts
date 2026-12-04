import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { StartupError } from './errors'

const flag = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined ? def : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())))

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().optional(),
  API_PORT: z.coerce.number().int().positive().default(8787),
  DATABASE_URL: z.string().optional(),
  PG_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DATA_DIR: z.string().default('./data'),
  VENUES: z.string().optional(),
  REAL_MARKET_OPEN: flag(false),
  DEMO_DATABASE_URL: z.string().optional(),
  DEMO_OPS: flag(false),
  DEMO_WORLD_MONTHS: z.coerce.number().int().min(1).max(600).default(12),
  PAPER_TOP_UPS: flag(false),
  ADMIN_EMAIL: z.email().optional(),
  ADMIN_PASSWORD: z.string().min(12, 'use at least 12 characters').optional(),
  STUDIO_INVITE_ONLY: flag(false),
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  ALLOWED_HOSTS: z.string().optional(),
  STARTING_CASH_CENTS: z.coerce.number().int().min(0).default(1_000_000),
  TAKER_FEE_BPS: z.coerce.number().int().min(0).max(500).default(50),
  PLACEMENT_FEE_BPS: z.coerce.number().int().min(0).max(2000).default(400),
  MARKET_COLLAR_BPS: z.coerce.number().int().min(0).max(5000).default(500),
  SIM_SECONDS_PER_DAY: z.coerce.number().positive().default(8),
  SIM_AUTOPAUSE: flag(true),
  WORLD_SEED: z.coerce.number().int().default(20261130),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
})

/**
 * The site runs two markets side by side, each with its own database, accounts and books:
 * the demo (invented creators, a fast clock, one-click play accounts) and the real market
 * (people sign in, only checked creators are listed, real time). Until the real market is
 * opened it takes a waiting list instead of accounts, and only its staff can sign in.
 */
export type VenueId = 'demo' | 'real'
export const VENUE_IDS: VenueId[] = ['demo', 'real']

export interface Config {
  env: 'development' | 'test' | 'production'
  port: number
  databaseUrl?: string
  /** Connections in the pool when DATABASE_URL is set. */
  dbPoolMax?: number
  dataDir: string
  /** Which market this is. Null is a single unnamed market, as the tests run it. */
  venue: VenueId | null
  /** One-click guest and demo-portfolio sign-ins, and an automated reviewer for creator applications. */
  demoMode: boolean
  /** One-click sign-in to the demo's operations desk. Off unless asked for: whoever has it can pause the market. */
  demoOps: boolean
  /**
   * People can open accounts and sign in. Off, the market is not open yet: it opens no accounts
   * and signs in nobody but its staff, whatever sign-ins are left over from before.
   */
  open: boolean
  /** Build the invented creators, their two years of history and the simulated traders on first start. */
  invented: boolean
  /** Let people add paper money on top of their starting stake. Off: everyone has the same fixed stake. */
  paperTopUps: boolean
  /** Name of the sign-in cookie. Each market has its own, so being signed in to one says nothing about the other. */
  sessionCookie: string
  /** Only creators holding an invitation from staff may apply to list. */
  studioInviteOnly: boolean
  /** If both are set, an operations account with this login is ensured at boot. */
  admin?: { email: string; password: string }
  /**
   * How many reverse proxies sit in front of this server. Zero means the client address is the
   * socket's; otherwise it is read that many entries from the end of X-Forwarded-For.
   */
  trustProxy: number
  /** Host names this server answers API requests for; null means any. */
  allowedHosts: string[] | null
  startingCashCents: number
  takerFeeBps: number
  placementFeeBps: number
  marketCollarBps: number
  logLevel: 'debug' | 'info' | 'warn' | 'error' | 'silent'
  sim: { enabled: boolean; secondsPerDay: number; autoPause: boolean; seed: number }
}

/** What `loadConfig` returns: the settings shared by both markets, plus what only the site as a whole needs. */
export interface SiteConfig extends Config {
  /** The markets this server runs. */
  venues: VenueId[]
  /** A Postgres server for the demo market. Unset, the demo uses the embedded database. */
  demoDatabaseUrl?: string
  /** The demo market is rebuilt once it is this many market months old and nobody is in it. */
  demoWorldMonths: number
  /** The real market is open to the public. Off, the site offers the demo and the waiting list only. */
  realOpen: boolean
}

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']

function parseVenues(value: string | undefined): VenueId[] {
  if (value === undefined) return [...VENUE_IDS]
  const asked = value
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean)
  const unknown = asked.filter((v) => !(VENUE_IDS as string[]).includes(v))
  if (asked.length === 0 || unknown.length > 0) {
    throw new StartupError(`Invalid configuration:\n  VENUES: use "demo", "real" or "demo,real"${unknown.length ? ` (got "${unknown.join('", "')}")` : ''}`)
  }
  return VENUE_IDS.filter((v) => asked.includes(v))
}

/** `a.example, b.example` → host names; `*` → any. Unset: this machine only, except in production. */
function parseHosts(value: string | undefined, production: boolean): string[] | null {
  if (value === undefined) return production ? null : LOCAL_HOSTS
  const hosts = value
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
  return hosts.includes('*') ? null : hosts
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): SiteConfig {
  if (source === process.env && existsSync('.env')) process.loadEnvFile('.env')
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== ''))
  const parsed = schema.safeParse(cleaned)
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')
    throw new StartupError(`Invalid configuration:\n${problems}`)
  }
  const e = parsed.data
  if (e.DEMO_DATABASE_URL && e.DEMO_DATABASE_URL === e.DATABASE_URL) {
    throw new StartupError(
      'Invalid configuration:\n  DEMO_DATABASE_URL: the demo needs a database of its own. It is wiped and rebuilt as it ages, so it must never be the real market\'s.',
    )
  }
  return {
    env: e.NODE_ENV,
    // Hosting platforms hand us PORT; locally the API sits behind the Vite dev server.
    port: e.NODE_ENV === 'production' ? (e.PORT ?? e.API_PORT) : e.API_PORT,
    databaseUrl: e.DATABASE_URL,
    dbPoolMax: e.PG_POOL_MAX,
    dataDir: e.DATA_DIR,
    venues: parseVenues(e.VENUES),
    demoDatabaseUrl: e.DEMO_DATABASE_URL,
    demoWorldMonths: e.DEMO_WORLD_MONTHS,
    realOpen: e.REAL_MARKET_OPEN,
    // What follows describes a single market; venueConfig() turns it into the demo or the real one.
    venue: null,
    demoMode: true,
    // Anyone who can open the demo's operations desk can pause its market, so it stays shut unless asked for.
    demoOps: e.DEMO_OPS,
    open: true,
    invented: true,
    paperTopUps: e.PAPER_TOP_UPS,
    sessionCookie: 'cx_session',
    admin: e.ADMIN_EMAIL && e.ADMIN_PASSWORD ? { email: e.ADMIN_EMAIL.toLowerCase(), password: e.ADMIN_PASSWORD } : undefined,
    studioInviteOnly: e.STUDIO_INVITE_ONLY,
    trustProxy: e.TRUST_PROXY,
    allowedHosts: parseHosts(e.ALLOWED_HOSTS, e.NODE_ENV === 'production'),
    startingCashCents: e.STARTING_CASH_CENTS,
    takerFeeBps: e.TAKER_FEE_BPS,
    placementFeeBps: e.PLACEMENT_FEE_BPS,
    marketCollarBps: e.MARKET_COLLAR_BPS,
    logLevel: e.LOG_LEVEL,
    sim: {
      enabled: true,
      secondsPerDay: e.SIM_SECONDS_PER_DAY,
      autoPause: e.SIM_AUTOPAUSE,
      seed: e.WORLD_SEED,
    },
  }
}

/** The settings one of the two markets runs with. */
export function venueConfig(site: SiteConfig, id: VenueId): Config {
  const { venues: _venues, demoDatabaseUrl, demoWorldMonths: _months, realOpen, ...shared } = site
  // Each market gets its own folder. In memory (tests) there is nothing to split.
  const dataDir = site.dataDir === ':memory:' ? site.dataDir : join(site.dataDir, id)
  if (id === 'demo') {
    return {
      ...shared,
      venue: 'demo',
      databaseUrl: demoDatabaseUrl,
      dataDir,
      demoMode: true,
      // The demo is always open: it is what people play with while the real market is not.
      open: true,
      invented: true,
      sessionCookie: 'cx_demo',
      // The staff login and the invitation rule are the real market's. The demo reviews itself.
      admin: undefined,
      studioInviteOnly: false,
      sim: { ...site.sim, enabled: true },
    }
  }
  return {
    ...shared,
    venue: 'real',
    dataDir,
    demoMode: false,
    demoOps: false,
    open: realOpen,
    invented: false,
    sessionCookie: 'cx_real',
    // Real time, and no simulated traders: the clock is the wall clock and never pauses.
    sim: { ...site.sim, enabled: false, autoPause: false },
  }
}

/** A quiet, deterministic configuration for tests. */
export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    env: 'test',
    port: 0,
    dataDir: ':memory:',
    venue: null,
    demoMode: true,
    demoOps: true,
    open: true,
    invented: true,
    paperTopUps: true,
    sessionCookie: 'cx_session',
    studioInviteOnly: false,
    trustProxy: 0,
    allowedHosts: LOCAL_HOSTS,
    startingCashCents: 1_000_000,
    takerFeeBps: 50,
    placementFeeBps: 400,
    marketCollarBps: 500,
    logLevel: 'silent',
    sim: { enabled: false, secondsPerDay: 8, autoPause: false, seed: 7 },
    ...overrides,
  }
}
