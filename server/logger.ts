type Level = 'debug' | 'info' | 'warn' | 'error'
const ORDER: Record<Level | 'silent', number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 }

let threshold = ORDER.info
let json = false

export function configureLogger(level: Level | 'silent', asJson: boolean): void {
  threshold = ORDER[level]
  json = asJson
}

function emit(level: Level, msg: string, fields?: Record<string, unknown>): void {
  if (ORDER[level] < threshold) return
  const out = level === 'error' || level === 'warn' ? console.error : console.log
  if (json) {
    out(JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields }))
    return
  }
  const time = new Date().toISOString().slice(11, 19)
  const extra = fields
    ? ' ' +
      Object.entries(fields)
        .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join(' ')
    : ''
  out(`${time} ${level.padEnd(5)} ${msg}${extra}`)
}

export const log = {
  debug: (msg: string, fields?: Record<string, unknown>) => emit('debug', msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => emit('info', msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => emit('warn', msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => emit('error', msg, fields),
}
