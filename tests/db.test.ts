import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bus } from '../server/bus'
import { testConfig } from '../server/config'
import { lockDataDir, safeToRetry } from '../server/db'
import { Exchange } from '../server/exchange'
import { freshDb, testCtx } from './helpers'

/**
 * The guarantees that there is only ever one writer: one process per embedded
 * data directory, one command at a time per database, and no blind re-sending
 * of a statement that might already have been applied.
 */

describe('data directory lock', () => {
  let dir: string
  const lockFile = () => join(dir, 'creatorx.lock')
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'creatorx-lock-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('lets one opener in and refuses a second until the first lets go', () => {
    const release = lockDataDir(dir)
    expect(readFileSync(lockFile(), 'utf8')).toBe(String(process.pid))
    expect(() => lockDataDir(dir)).toThrow(/already using the database/)
    release()
    expect(existsSync(lockFile())).toBe(false)

    const second = lockDataDir(dir)
    release() // a handle that was already released cannot unlock someone else's lock
    expect(existsSync(lockFile())).toBe(true)
    second()
    expect(existsSync(lockFile())).toBe(false)
  })

  it('refuses a directory held by another running process, and leaves its lock alone', () => {
    writeFileSync(lockFile(), String(process.ppid))
    expect(() => lockDataDir(dir)).toThrow(new RegExp(`pid ${process.ppid}\\b.*already using the database`))
    expect(readFileSync(lockFile(), 'utf8')).toBe(String(process.ppid))
  })

  it('takes over a lock left behind by a process that is gone', () => {
    const gone = spawnSync(process.execPath, ['-e', '0']).pid
    writeFileSync(lockFile(), String(gone))
    const release = lockDataDir(dir)
    expect(readFileSync(lockFile(), 'utf8')).toBe(String(process.pid))
    release()
  })

  it('treats a lock file with no usable owner as stale', () => {
    for (const junk of ['', 'not a pid', '-1', '1.5', '99999999999999']) {
      writeFileSync(lockFile(), junk)
      lockDataDir(dir)()
      expect(existsSync(lockFile())).toBe(false)
    }
  })
})

describe('database driver', () => {
  it('re-sends only plain reads, and only when the connection itself failed', () => {
    const dropped = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    const rejected = Object.assign(new Error('duplicate key value'), { code: '23505' })
    expect(safeToRetry('SELECT 1', dropped)).toBe(true)
    expect(safeToRetry('\n  select * from users', new Error('Connection terminated unexpectedly'))).toBe(true)
    expect(safeToRetry('UPDATE users SET role = $1', dropped)).toBe(false)
    expect(safeToRetry('INSERT INTO sessions (token_hash) VALUES ($1)', dropped)).toBe(false)
    expect(safeToRetry('WITH gone AS (DELETE FROM sessions RETURNING 1) SELECT * FROM gone', dropped)).toBe(false)
    expect(safeToRetry('SELECT 1', rejected)).toBe(false)
  })

  it('every exchange command holds the database command lock until it ends', async () => {
    const db = await freshDb()
    const bus = new Bus()
    try {
      const ex = new Exchange(db, testCtx().clock, testConfig(), bus)
      const held = `SELECT COUNT(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted`
      expect(await ex.exec(async (tx) => (await tx.query(held))[0].n)).toBe(1)
      expect((await db.query(held))[0].n).toBe(0)
      // A command that fails lets go of it too.
      await expect(
        ex.exec(async () => {
          throw new Error('boom')
        }),
      ).rejects.toThrow('boom')
      expect((await db.query(held))[0].n).toBe(0)
      expect(ex.stats.commands).toBe(1)
    } finally {
      bus.close()
      await db.close()
    }
  })
})
