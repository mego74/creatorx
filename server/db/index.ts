/**
 * One small database interface with two drivers behind it:
 *
 *   - embedded Postgres (PGlite) for local development and tests — no install, real Postgres semantics
 *   - a Postgres server (node-postgres) for production, selected by DATABASE_URL
 *
 * The SQL in this codebase is plain Postgres and runs unchanged on both.
 */
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Config } from '../config'

export type Row = Record<string, any>

export interface Queryable {
  query<T = Row>(sql: string, params?: unknown[]): Promise<T[]>
  /** Run one or more statements with no parameters (migrations, DDL). */
  exec(sql: string): Promise<void>
}

/** A handle that only exists inside a transaction. Functions that must be atomic take a Tx. */
export interface Tx extends Queryable {
  readonly isTx: true
}

export interface Db extends Queryable {
  readonly kind: 'embedded' | 'postgres'
  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T>
  close(): Promise<void>
}

const clean = (params?: unknown[]): unknown[] => (params ? params.map((p) => (p === undefined ? null : p)) : [])

export async function one<T = Row>(q: Queryable, sql: string, params?: unknown[]): Promise<T> {
  const rows = await q.query<T>(sql, params)
  if (rows.length !== 1) throw new Error(`expected exactly one row, got ${rows.length}: ${sql.slice(0, 80)}`)
  return rows[0]
}

export async function maybeOne<T = Row>(q: Queryable, sql: string, params?: unknown[]): Promise<T | null> {
  const rows = await q.query<T>(sql, params)
  return rows[0] ?? null
}

/** Multi-row INSERT. `suffix` is appended verbatim (e.g. an ON CONFLICT clause). */
export async function insertMany(
  q: Queryable,
  table: string,
  columns: string[],
  rows: unknown[][],
  suffix = '',
): Promise<void> {
  const perChunk = Math.max(1, Math.floor(20000 / columns.length))
  for (let start = 0; start < rows.length; start += perChunk) {
    const chunk = rows.slice(start, start + perChunk)
    const params: unknown[] = []
    const tuples = chunk.map((row) => {
      if (row.length !== columns.length) throw new Error(`insertMany(${table}): row width mismatch`)
      return `(${row.map((v) => `$${params.push(v)}`).join(',')})`
    })
    await q.query(`INSERT INTO ${table} (${columns.join(',')}) VALUES ${tuples.join(',')} ${suffix}`, params)
  }
}

// ------------------------------------------------------------- embedded ----

async function openEmbedded(dataDir: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite')
  const options = {
    // Favour speed over fsync-on-every-commit: this driver is for local use.
    relaxedDurability: true,
    postgresqlconf: ['shared_buffers = 24MB', 'wal_buffers = 1MB', 'min_wal_size = 32MB', 'max_wal_size = 48MB'],
  }
  let pg: InstanceType<typeof PGlite>
  if (dataDir === ':memory:') {
    pg = new PGlite(options)
  } else {
    const dir = resolve(dataDir, 'pg')
    mkdirSync(dir, { recursive: true })
    pg = new PGlite(dir, options)
  }
  await pg.waitReady

  const wrap = (h: { query: Function; exec: Function }): Queryable => ({
    async query<T = Row>(sql: string, params?: unknown[]): Promise<T[]> {
      return (await h.query(sql, clean(params))).rows as T[]
    },
    async exec(sql: string): Promise<void> {
      await h.exec(sql)
    },
  })

  return {
    kind: 'embedded',
    ...wrap(pg),
    tx: <T>(fn: (tx: Tx) => Promise<T>) => pg.transaction((t) => fn({ isTx: true, ...wrap(t) })) as Promise<T>,
    close: () => pg.close(),
  }
}

// ------------------------------------------------------------- postgres ----

/** Errors that mean the connection itself failed, as opposed to the statement. */
const CONNECTION_ERRORS = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', '57P01', '57P02', '57P03', '08003', '08006'])
const isConnectionError = (err: unknown): boolean => {
  const e = err as { code?: string; message?: string }
  return CONNECTION_ERRORS.has(e?.code ?? '') || /Connection terminated|connection.*closed/i.test(e?.message ?? '')
}

async function openPostgres(url: string, poolMax: number): Promise<Db> {
  const { default: pg } = await import('pg')
  const { log } = await import('../logger')
  // BIGINT comes back as a string by default; every BIGINT here is cents or a count and fits a double.
  pg.types.setTypeParser(20, (v: string) => Number(v))
  const pool = new pg.Pool({ connectionString: url, max: poolMax })
  // An idle connection can die at any time (server restart, network). Without a listener that would crash the process.
  pool.on('error', (err) => log.warn('database connection lost; the pool will replace it', { error: err.message }))
  await pool.query('SELECT 1')

  type Handle = { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> }
  const wrap = (h: Handle, retryOnce: boolean): Queryable => {
    const run = async (sql: string, params?: any[]) => {
      try {
        return await h.query(sql, params)
      } catch (err) {
        // Outside a transaction a statement that never reached the server is safe to send again on a
        // fresh connection. Inside one it is not: the whole command fails and its idempotency key
        // makes the caller's retry safe.
        if (!retryOnce || !isConnectionError(err)) throw err
        return h.query(sql, params)
      }
    }
    return {
      async query<T = Row>(sql: string, params?: unknown[]): Promise<T[]> {
        return (await run(sql, clean(params))).rows as T[]
      },
      async exec(sql: string): Promise<void> {
        await run(sql)
      },
    }
  }

  return {
    kind: 'postgres',
    ...wrap(pool, true),
    async tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      const client = await pool.connect()
      let unusable = false
      try {
        await client.query('BEGIN')
        const result = await fn({ isTx: true, ...wrap(client, false) })
        await client.query('COMMIT')
        return result
      } catch (err) {
        try {
          await client.query('ROLLBACK')
        } catch {
          unusable = true // could not roll back: this connection must not go back into the pool
        }
        throw err
      } finally {
        client.release(unusable || undefined)
      }
    },
    close: () => pool.end(),
  }
}

export async function openDb(config: Pick<Config, 'databaseUrl' | 'dataDir' | 'dbPoolMax'>): Promise<Db> {
  return config.databaseUrl ? openPostgres(config.databaseUrl, config.dbPoolMax ?? 10) : openEmbedded(config.dataDir)
}
