import { describe, expect, it } from 'vitest'
import { RateMeter } from './rate'

describe('RateMeter', () => {
  it('is 0 with no samples', () => {
    expect(new RateMeter().rate(1000)).toBe(0)
  })

  it('divides by the time since the first sample (at least 1 s) until a window has passed', () => {
    const m = new RateMeter(3000)
    m.add(500, 0)
    expect(m.rate(200)).toBe(500)
    m.add(1500, 1500)
    expect(m.rate(2000)).toBe(1000)
  })

  it('forgets samples older than the window', () => {
    const m = new RateMeter(3000)
    for (let t = 0; t < 10_000; t += 10) m.add(10, t)
    // 300 samples of 10 bytes in the last 3 s.
    expect(m.rate(9_995)).toBeCloseTo(1000, -1)
    expect(m.rate(20_000)).toBe(0)
  })
})
