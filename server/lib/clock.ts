import { DAY_MS } from '../../shared/time'

/** Business time. Everything that stamps or schedules goes through a Clock, never Date.now(). */
export interface Clock {
  now(): Date
}

export class ManualClock implements Clock {
  private t: number
  constructor(start: Date | string) {
    this.t = new Date(start).getTime()
  }
  now(): Date {
    return new Date(this.t)
  }
  set(d: Date | string): void {
    this.t = new Date(d).getTime()
  }
  advanceDays(n: number): void {
    this.t += n * DAY_MS
  }
}

export interface ClockState {
  simTime: string
  secondsPerDay: number
  paused: boolean
}

/**
 * The market clock. It can run faster than real time (one market day every
 * `secondsPerDay` real seconds) and can be paused; `secondsPerDay = 86400` is real time.
 */
export class SimClock implements Clock {
  private simAnchor: number
  private realAnchor: number
  private secondsPerDay: number
  private paused = true

  constructor(start: Date, secondsPerDay: number) {
    this.simAnchor = start.getTime()
    this.realAnchor = Date.now()
    this.secondsPerDay = secondsPerDay
  }

  private get rate(): number {
    return DAY_MS / (this.secondsPerDay * 1000)
  }

  now(): Date {
    if (this.paused) return new Date(this.simAnchor)
    return new Date(this.simAnchor + (Date.now() - this.realAnchor) * this.rate)
  }

  private reanchor(): void {
    this.simAnchor = this.now().getTime()
    this.realAnchor = Date.now()
  }

  get isPaused(): boolean {
    return this.paused
  }

  pause(): void {
    if (this.paused) return
    this.reanchor()
    this.paused = true
  }

  resume(): void {
    if (!this.paused) return
    this.realAnchor = Date.now()
    this.paused = false
  }

  setSecondsPerDay(seconds: number): void {
    this.reanchor()
    this.secondsPerDay = seconds
  }

  /** Move the clock to a specific moment (used when the calendar has fallen behind the clock). */
  jumpTo(t: Date): void {
    this.simAnchor = t.getTime()
    this.realAnchor = Date.now()
  }

  /**
   * Forget `realMs` of real time. Used when the process was suspended (a
   * closed laptop lid, a frozen VM): nobody could trade during it, so market
   * time must not have passed either.
   */
  skip(realMs: number): void {
    if (this.paused || !(realMs > 0)) return
    this.realAnchor = Math.min(Date.now(), this.realAnchor + realMs)
  }

  state(): ClockState {
    return { simTime: this.now().toISOString(), secondsPerDay: this.secondsPerDay, paused: this.paused }
  }
}
