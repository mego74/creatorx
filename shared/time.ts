/**
 * Market calendar helpers. The market runs on UTC days ("2026-11-30") and
 * monthly periods ("2026-11"); both are plain sortable strings.
 */

export const DAY_MS = 86_400_000

export const dayKey = (d: Date): string => d.toISOString().slice(0, 10)
export const periodKey = (d: Date): string => d.toISOString().slice(0, 7)
export const periodOfDay = (day: string): string => day.slice(0, 7)

export function dayStart(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`)
}

export function periodStart(period: string): Date {
  return new Date(`${period}-01T00:00:00.000Z`)
}

export function addDays(day: string, n: number): string {
  return dayKey(new Date(dayStart(day).getTime() + n * DAY_MS))
}

export function addMonths(period: string, n: number): string {
  const [y, m] = period.split('-').map(Number)
  const idx = y * 12 + (m - 1) + n
  const yy = Math.floor(idx / 12)
  const mm = (idx % 12) + 1
  return `${yy}-${String(mm).padStart(2, '0')}`
}

/** Whole months from period `a` to period `b` (b − a). */
export function monthsBetween(a: string, b: string): number {
  const [ay, am] = a.split('-').map(Number)
  const [by, bm] = b.split('-').map(Number)
  return (by - ay) * 12 + (bm - am)
}

export function daysInPeriod(period: string): number {
  const next = periodStart(addMonths(period, 1)).getTime()
  return Math.round((next - periodStart(period).getTime()) / DAY_MS)
}

export function monthIndex(period: string): number {
  return Number(period.slice(5, 7)) - 1
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function periodLabel(period: string, withYear = true): string {
  const m = MONTHS[monthIndex(period)]
  return withYear ? `${m} ${period.slice(0, 4)}` : m
}

export function dayLabel(day: string, withYear = false): string {
  const [y, m, d] = day.split('-').map(Number)
  return withYear ? `${MONTHS[m - 1]} ${d}, ${y}` : `${MONTHS[m - 1]} ${d}`
}

/** Periods from `from` to `to`, inclusive. */
export function periodRange(from: string, to: string): string[] {
  const n = monthsBetween(from, to)
  const out: string[] = []
  for (let i = 0; i <= n; i++) out.push(addMonths(from, i))
  return out
}
