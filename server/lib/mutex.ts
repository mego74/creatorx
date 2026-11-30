/** Runs async jobs strictly one after another, in arrival order. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve()
  private waiting = 0

  get depth(): number {
    return this.waiting
  }

  run<T>(job: () => Promise<T>): Promise<T> {
    this.waiting++
    const result = this.tail.then(job, job).finally(() => {
      this.waiting--
    }) as Promise<T>
    this.tail = result.catch(() => undefined)
    return result
  }
}
