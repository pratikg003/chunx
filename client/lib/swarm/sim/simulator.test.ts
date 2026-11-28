import { describe, expect, it } from 'vitest'
import { runSimulation, SENDER_ID, type SimOptions } from './simulator'

// 1024 chunks × 64 KiB = 64 MiB; every node 10 MB/s each way, 25 ms one-way.
const BASE: Omit<SimOptions, 'receivers'> = { seed: 1, chunkCount: 1024 }

describe('broadcast simulation', () => {
  it('1 sender and 3 equal receivers all finish, with the sender uploading at most 1.5x', () => {
    const r = runSimulation({ ...BASE, receivers: 3 })
    expect(r.violations).toEqual([])
    expect(r.finished).toBe(true)
    expect(Object.keys(r.finishMs).sort()).toEqual(['r0', 'r1', 'r2'])
    expect(r.senderUploadRatio).toBeLessThanOrEqual(1.5)
    // Receivers carry the rest: everyone uploaded something.
    for (const id of ['r0', 'r1', 'r2']) expect(r.pieceBytes[id]).toBeGreaterThan(0)
    // Nothing is slow here, so nothing should time out.
    expect(r.timeouts).toBe(0)
  })

  it('7 receivers take no more than 2x as long as 1', () => {
    const one = runSimulation({ ...BASE, receivers: 1 })
    const seven = runSimulation({ ...BASE, receivers: 7 })
    expect(one.violations).toEqual([])
    expect(seven.violations).toEqual([])
    expect(one.finished && seven.finished).toBe(true)
    console.log(
      `[sim] 1 receiver: ${one.timeMs.toFixed(0)} ms (sender ${one.senderUploadRatio.toFixed(2)}x); ` +
        `7 receivers: ${seven.timeMs.toFixed(0)} ms (sender ${seven.senderUploadRatio.toFixed(2)}x, ` +
        `${seven.duplicatePieces} duplicate pieces, ${seven.cancels} cancels)`,
    )
    expect(seven.timeMs).toBeLessThanOrEqual(2 * one.timeMs)
  })

  it('gives identical results for the same seed', () => {
    const opts: SimOptions = { ...BASE, chunkCount: 256, receivers: 3, seed: 7, events: [{ remove: 'r1', at: { progress: 0.5 } }] }
    const a = runSimulation(opts)
    const b = runSimulation(opts)
    expect(b).toEqual(a)
    const c = runSimulation({ ...opts, seed: 8 })
    expect(c).not.toEqual(a)
  })

  it.each([0.3, 0.9])('the others still finish when a receiver leaves at %d of the file', (progress) => {
    const r = runSimulation({ ...BASE, receivers: 3, events: [{ remove: 'r1', at: { progress } }] })
    expect(r.violations).toEqual([])
    expect(r.finished).toBe(true)
    expect(r.finishMs.r0).toBeDefined()
    expect(r.finishMs.r2).toBeDefined()
    expect(r.finishMs.r1).toBeUndefined()
  })

  it.each([500, 3500, 6000])('the others still finish when a receiver leaves at %i ms', (ms) => {
    const r = runSimulation({ ...BASE, receivers: 3, events: [{ remove: 'r1', at: { ms } }] })
    expect(r.violations).toEqual([])
    expect(r.finished).toBe(true)
    expect(r.finishMs.r0).toBeDefined()
    expect(r.finishMs.r2).toBeDefined()
  })

  it('receivers finish without the sender once every chunk exists among them', () => {
    const r = runSimulation({ ...BASE, receivers: 3, events: [{ remove: SENDER_ID, at: 'covered' }] })
    expect(r.violations).toEqual([])
    expect(r.finished).toBe(true)
    expect(Object.keys(r.finishMs).sort()).toEqual(['r0', 'r1', 'r2'])
    // It left before anyone was done: the receivers really finished on their own.
    expect(r.senderUploadRatio).toBeLessThan(1.5)
    expect(r.failed).toEqual({})
  })

  it('receivers give up, saying how much is lost, when the sender leaves before that', () => {
    const r = runSimulation({ ...BASE, receivers: 3, events: [{ remove: SENDER_ID, at: { progress: 0.5 } }] })
    expect(r.violations).toEqual([])
    expect(r.finished).toBe(false)
    expect(Object.keys(r.failed).sort()).toEqual(['r0', 'r1', 'r2'])
    // About half the file was never sent; every receiver misses at least that.
    for (const lost of Object.values(r.failed)) {
      expect(lost).toBeGreaterThanOrEqual(1024 * 0.4)
      expect(lost).toBeLessThan(1024)
    }
  })

  it('drops a receiver that tampers with the chunks it passes on, and the rest finish', () => {
    const r = runSimulation({ ...BASE, receivers: 4, tamper: ['r1'] })
    expect(r.violations).toEqual([])
    expect(r.finished).toBe(true)
    expect(r.dropped.sort()).toEqual(['r0 dropped r1', 'r2 dropped r1', 'r3 dropped r1'])
    // At most maxCorrupt (3) bad chunks per victim before the drop.
    expect(r.corrupt).toBeGreaterThan(0)
    expect(r.corrupt).toBeLessThanOrEqual(9)
    for (const id of ['r0', 'r2', 'r3']) expect(r.finishMs[id]).toBeDefined()
  })

  it('a peer that joins late catches up and finishes', () => {
    const r = runSimulation({ ...BASE, receivers: 3, events: [{ join: true, at: { ms: 2500 } }] })
    expect(r.violations).toEqual([])
    expect(r.finished).toBe(true)
    expect(Object.keys(r.finishMs).sort()).toEqual(['j0', 'r0', 'r1', 'r2'])
    expect(r.finishMs.j0).toBeGreaterThan(2500)
    expect(r.pieceBytes.j0).toBeGreaterThan(0) // it also passes chunks on
  })

  it('turns away a peer that joins after the sender left', () => {
    const r = runSimulation({
      ...BASE,
      receivers: 3,
      events: [
        { remove: SENDER_ID, at: 'covered' },
        { join: true, at: { ms: 8000 } },
      ],
    })
    expect(r.violations).toEqual([])
    expect(r.finished).toBe(true)
    expect(r.turnedAway).toEqual(['j0'])
  })

  it('times out requests to a peer that stops answering, and everyone still finishes', () => {
    // r0 stays connected but stops serving at 2 s, like a peer whose reads hang.
    // Timeouts are shortened so they fire within this ~9 s run.
    const stuck = (scheduler: SimOptions['scheduler']) =>
      runSimulation({ ...BASE, receivers: 3, scheduler, events: [{ node: 'r0', serving: false, at: { ms: 2000 } }] })
    const r = stuck({ minTimeoutMs: 500, initialTimeoutMs: 1500, maxTimeoutMs: 3000 })
    expect(r.violations).toEqual([])
    expect(r.finished).toBe(true)
    expect(r.timeouts).toBeGreaterThan(0)
    // Endgame alone also gets there; the timeouts must not make it slower.
    const never = stuck({ initialTimeoutMs: Infinity, minTimeoutMs: Infinity, maxTimeoutMs: Infinity })
    expect(never.timeouts).toBe(0)
    expect(r.timeMs).toBeLessThanOrEqual(never.timeMs)
  })

  it('finishes with one slow uploader, without losing the sender budget', () => {
    const r = runSimulation({
      ...BASE,
      receivers: 3,
      receiver: (i) => ({ uploadBps: i === 0 ? 1_000_000 : 10_000_000, downloadBps: 10_000_000, latencyMs: 25 }),
    })
    expect(r.violations).toEqual([])
    expect(r.finished).toBe(true)
    expect(r.senderUploadRatio).toBeLessThanOrEqual(1.5)
  })

  it('handles tiny and empty files', () => {
    for (const chunkCount of [0, 1, 3]) {
      const r = runSimulation({ ...BASE, chunkCount, receivers: 3 })
      expect(r.violations).toEqual([])
      expect(r.finished).toBe(true)
    }
    expect(runSimulation({ ...BASE, chunkCount: 0, receivers: 2 }).pieceBytes[SENDER_ID]).toBe(0)
  })
})
