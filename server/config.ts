import { existsSync } from 'node:fs'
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
  DEMO_MODE: z.string().optional(),
  ADMIN_EMAIL: z.email().optional(),
  ADMIN_PASSWORD: z.string().min(12, 'use at least 12 characters').optional(),
  STUDIO_INVITE_ONLY: flag(false),
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  ALLOWED_HOSTS: z.string().optional(),
  STARTING_CASH_CENTS: z.coerce.number().int().min(0).default(1_000_000),
  TAKER_FEE_BPS: z.coerce.number().int().min(0).max(500).default(50),
  PLACEMENT_FEE_BPS: z.coerce.number().int().min(0).max(2000).default(400),
  MARKET_COLLAR_BPS: z.coerce.number().int().min(0).max(5000).default(500),
  SIM_ENABLED: flag(true),
  SIM_SECONDS_PER_DAY: z.coerce.number().positive().default(8),
  SIM_AUTOPAUSE: flag(true),
  WORLD_SEED: z.coerce.number().int().default(20261130),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
})

export interface Config {
  env: 'development' | 'test' | 'production'
  port: number
  databaseUrl?: string
  /** Connections in the pool when DATABASE_URL is set. */
  dbPoolMax?: number
  dataDir: string
  demoMode: boolean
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

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']

/** `a.example, b.example` → host names; `*` → any. Unset: this machine only, except in production. */
function parseHosts(value: string | undefined, production: boolean): string[] | null {
  if (value === undefined) return production ? null : LOCAL_HOSTS
  const hosts = value
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
  return hosts.includes('*') ? null : hosts
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  if (source === process.env && existsSync('.env')) process.loadEnvFile('.env')
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== ''))
  const parsed = schema.safeParse(cleaned)
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')
    throw new StartupError(`Invalid configuration:\n${problems}`)
  }
  const e = parsed.data
  return {
    env: e.NODE_ENV,
    // Hosting platforms hand us PORT; locally the API sits behind the Vite dev server.
    port: e.NODE_ENV === 'production' ? (e.PORT ?? e.API_PORT) : e.API_PORT,
    databaseUrl: e.DATABASE_URL,
    dbPoolMax: e.PG_POOL_MAX,
    dataDir: e.DATA_DIR,
    // One-click guest, demo and ops sign-ins are a demo convenience: on by default locally, off in production.
    demoMode: e.DEMO_MODE === undefined ? e.NODE_ENV !== 'production' : ['1', 'true', 'yes', 'on'].includes(e.DEMO_MODE.toLowerCase()),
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
      enabled: e.SIM_ENABLED,
      secondsPerDay: e.SIM_SECONDS_PER_DAY,
      autoPause: e.SIM_AUTOPAUSE,
      seed: e.WORLD_SEED,
    },
  }
}

/** A quiet, deterministic configuration for tests. */
export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    env: 'test',
    port: 0,
    dataDir: ':memory:',
    demoMode: true,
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
