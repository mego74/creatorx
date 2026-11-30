/**
 * One small database interface with two drivers behind it:
 *
 *   - embedded Postgres (PGlite) for local development and tests — no install, real Postgres semantics
 *   - a Postgres server (node-postgres) for production, selected by DATABASE_URL
 *
 * The SQL in this codebase is plain Postgres and runs unchanged on both.
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Config } from '../config'
import { StartupError } from '../errors'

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

const lockedDirs = new Set<string>()

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * The embedded database must only ever be open in one process: a second one
 * writing the same files would corrupt it. A lock file holding our pid guards
 * the directory; one left behind by a process that is gone is taken over.
 */
export function lockDataDir(dataDir: string): () => void {
  const dir = resolve(dataDir)
  const file = resolve(dir, 'creatorx.lock')
  const busy = (who: string) =>
    new StartupError(
      `${who} is already using the database in ${dir}. Stop it first, or point DATA_DIR at another folder. ` +
        `(If nothing else is running, delete ${file}.)`,
    )
  if (lockedDirs.has(dir)) throw busy('This process')
  mkdirSync(dir, { recursive: true })
  const create = (): boolean => {
    try {
      const fd = openSync(file, 'wx')
      writeFileSync(fd, String(process.pid))
      closeSync(fd)
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      return false
    }
  }
  if (!create()) {
    let owner = 0
    try {
      owner = Number(readFileSync(file, 'utf8').trim())
    } catch {
      owner = 0
    }
    const live = Number.isInteger(owner) && owner > 0 && owner !== process.pid && processAlive(owner)
    if (live) throw busy(`Another process (pid ${owner}), most likely another copy of CreatorX,`)
    try {
      unlinkSync(file)
    } catch {
      /* someone else removed it first */
    }
    if (!create()) throw busy('Another CreatorX process')
  }
  lockedDirs.add(dir)
  let released = false
  const release = () => {
    if (released) return
    released = true
    process.removeListener('exit', release)
    lockedDirs.delete(dir)
    try {
      unlinkSync(file)
    } catch {
      /* already gone */
    }
  }
  // A normal exit cleans up after itself; after a crash the stale-owner check above takes over.
  process.once('exit', release)
  return release
}

async function openEmbedded(dataDir: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite')
  const options = {
    // Do not wait on the engine's file-sync hook after every statement. Under Node that hook does
    // nothing either way: files are written through the operating system and never forced to disk,
    // so this database survives a crash of the process but not necessarily a power cut. It is the
    // development and demo driver; anything that matters should set DATABASE_URL.
    relaxedDurability: true,
    postgresqlconf: ['shared_buffers = 24MB', 'wal_buffers = 1MB', 'min_wal_size = 32MB', 'max_wal_size = 48MB'],
  }
  let pg: InstanceType<typeof PGlite>
  let unlock = () => {}
  try {
    if (dataDir === ':memory:') {
      pg = new PGlite(options)
    } else {
      unlock = lockDataDir(dataDir)
      const dir = resolve(dataDir, 'pg')
      mkdirSync(dir, { recursive: true })
      pg = new PGlite(dir, options)
    }
    await pg.waitReady
  } catch (err) {
    unlock()
    throw err
  }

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
    async close() {
      try {
        await pg.close()
      } finally {
        unlock()
      }
    },
  }
}

// ------------------------------------------------------------- postgres ----

/** Errors that mean the connection itself failed, as opposed to the statement. */
const CONNECTION_ERRORS = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', '57P01', '57P02', '57P03', '08003', '08006'])
const isConnectionError = (err: unknown): boolean => {
  const e = err as { code?: string; message?: string }
  return CONNECTION_ERRORS.has(e?.code ?? '') || /Connection terminated|connection.*closed/i.test(e?.message ?? '')
}

/**
 * A plain read that failed because its connection died is safe to send again on a fresh one.
 * Nothing else is: a write may already have been applied before the connection dropped.
 */
export const safeToRetry = (sql: string, err: unknown): boolean => /^\s*select\b/i.test(sql) && isConnectionError(err)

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
        // Inside a transaction nothing is retried: the whole command fails, and its idempotency
        // key makes the caller's own retry safe.
        if (!retryOnce || !safeToRetry(sql, err)) throw err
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
