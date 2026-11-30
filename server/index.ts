import { serve } from '@hono/node-server'
import { loadConfig } from './config'
import { createApp } from './http/app'
import { hashPassword, pruneSessions } from './http/auth'
import { configureLogger, log } from './logger'
import { startPlatform } from './platform'

const config = loadConfig()
configureLogger(config.logLevel, config.env === 'production')

const platform = await startPlatform(config)
const { app, close } = createApp(platform)
await pruneSessions(platform.db)

if (config.admin) {
  // The way into the operations console when demo sign-ins are off.
  const passwordHash = await hashPassword(config.admin.password)
  await platform.ex.exec(async (tx) => {
    const existing = await tx.query('SELECT id FROM users WHERE email = $1', [config.admin!.email])
    if (existing.length > 0) {
      await tx.query(`UPDATE users SET role = 'admin', password_hash = $2 WHERE email = $1`, [config.admin!.email, passwordHash])
    } else {
      const { createUser } = await import('./domain/users')
      await createUser(tx, { email: config.admin!.email, displayName: 'Operations', passwordHash, role: 'admin' })
    }
  })
  log.info('operations account ready', { email: config.admin.email })
}

const server = serve(
  { fetch: app.fetch, port: config.port, hostname: config.env === 'production' ? '0.0.0.0' : '127.0.0.1' },
  (info) => {
    log.info('CreatorX is up', {
      port: info.port,
      db: platform.db.kind,
      demo: config.demoMode,
      market: config.sim.enabled ? `1 day ≈ ${config.sim.secondsPerDay}s` : 'real time',
    })
  },
)

let stopping = false
async function shutdown(signal: string, code = 0): Promise<void> {
  if (stopping) return
  stopping = true
  log.info('shutting down', { signal })
  // Stop taking requests, let the scheduler finish its tick, save the clock, close the database.
  const forced = setTimeout(() => process.exit(1), 10_000)
  forced.unref()
  try {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      // Open event streams never end on their own.
      ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
    })
    close()
    await platform.stop()
  } catch (err) {
    log.error('error during shutdown', { error: String(err) })
    code = 1
  }
  process.exit(code)
}

process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
// An exchange in an unknown state should stop, not limp on: fail loudly and let the supervisor restart it.
process.on('uncaughtException', (err) => {
  log.error('uncaught exception', { error: err.stack ?? err.message })
  void shutdown('uncaughtException', 1)
})
process.on('unhandledRejection', (reason) => {
  log.error('unhandled rejection', { error: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason) })
  void shutdown('unhandledRejection', 1)
})
