/**
 * Bytes per second over a sliding window, for display. Until a full window
 * has passed it divides by the time since the first sample (at least 1 s),
 * so the first readings aren't understated.
 */
export class RateMeter {
  private readonly times: number[] = []
  private readonly sizes: number[] = []
  private head = 0
  private sum = 0
  private start: number | undefined

  constructor(private readonly windowMs = 3000) {}

  add(bytes: number, now: number) {
    this.start ??= now
    this.times.push(now)
    this.sizes.push(bytes)
    this.sum += bytes
    this.trim(now)
  }

  rate(now: number): number {
    if (this.start === undefined) return 0
    this.trim(now)
    const span = Math.min(this.windowMs, Math.max(1000, now - this.start))
    return (this.sum * 1000) / span
  }

  private trim(now: number) {
    const cutoff = now - this.windowMs
    while (this.head < this.times.length && this.times[this.head] <= cutoff) this.sum -= this.sizes[this.head++]
    if (this.head > 1024 && this.head * 2 > this.times.length) {
      this.times.splice(0, this.head)
      this.sizes.splice(0, this.head)
      this.head = 0
    }
  }
}
