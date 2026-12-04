import { serve } from '@hono/node-server'
import { loadConfig } from './config'
import { StartupError } from './errors'
import { configureLogger, log } from './logger'
import { startSite } from './site'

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

const site = await startSite(config).catch(refuseToStart)

if (config.venues.includes('real') && !config.admin) {
  log.warn('the real market has no operations account: nobody can read the waiting list or approve a creator. Set ADMIN_EMAIL and ADMIN_PASSWORD.')
}

const server = serve(
  { fetch: site.app.fetch, port: config.port, hostname: config.env === 'production' ? '0.0.0.0' : '127.0.0.1' },
  (info) => {
    log.info('CreatorX is up', {
      port: info.port,
      demo: site.venue('demo') ? `${site.venue('demo')!.platform.db.kind} database, 1 day ≈ ${config.sim.secondsPerDay}s` : 'off',
      real: site.venue('real')
        ? `${site.venue('real')!.platform.db.kind} database, real time, ${config.realOpen ? 'open' : 'not open yet: waiting list and staff only'}`
        : 'off',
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
    await site.stop()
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
