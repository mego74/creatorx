import { serve } from '@hono/node-server'
import { loadConfig } from './config'
import { StartupError } from './errors'
import { createApp } from './http/app'
import { ensureAdmin, pruneSessions } from './http/auth'
import { configureLogger, log } from './logger'
import { startPlatform } from './platform'

/** Something the person running this can fix (bad settings, the data folder already in use) is said plainly. */
function refuseToStart(err: unknown): never {
  if (err instanceof StartupError) console.error(`\nCreatorX did not start.\n${err.message}\n`)
  else console.error(err)
  process.exit(1)
}

const config = (() => {
  try {
    return loadConfig()
  } catch (err) {
    return refuseToStart(err)
  }
})()
configureLogger(config.logLevel, config.env === 'production')

const platform = await startPlatform(config).catch(refuseToStart)
const { app, close } = createApp(platform)
await pruneSessions(platform.db)

if (config.admin) {
  // The way into the operations console when demo sign-ins are off.
  const outcome = await ensureAdmin(platform.ex, config.admin)
  log.info('operations account ready', { email: config.admin.email, outcome })
  if (outcome === 'promoted') {
    log.warn('an account with the operations email already existed: it was taken over and its sessions were ended', {
      email: config.admin.email,
    })
  }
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
