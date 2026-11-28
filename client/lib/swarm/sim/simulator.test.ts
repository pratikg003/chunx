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
    const a = runSimulation({ ...BASE, chunkCount: 256, receivers: 3, seed: 7 })
    const b = runSimulation({ ...BASE, chunkCount: 256, receivers: 3, seed: 7 })
    expect(b).toEqual(a)
    const c = runSimulation({ ...BASE, chunkCount: 256, receivers: 3, seed: 8 })
    expect(c).not.toEqual(a)
  })

  it.each([500, 3500, 6000])('the others still finish when a receiver leaves at %i ms', (atMs) => {
    const r = runSimulation({ ...BASE, receivers: 3, remove: { receiver: 1, atMs } })
    expect(r.violations).toEqual([])
    expect(r.finished).toBe(true)
    expect(r.finishMs.r0).toBeDefined()
    expect(r.finishMs.r2).toBeDefined()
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
