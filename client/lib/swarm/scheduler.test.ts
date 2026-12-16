import { describe, expect, it } from 'vitest'
import { Bitfield } from '../chunkStore/bitfield'
import { RemotePeerState } from './peerState'
import { createRng } from './random'
import { Scheduler, type SchedulerAction, type SchedulerOptions } from './scheduler'

const CHUNK = 1000
const NOW = 1000
const all = () => true

/**
 * A scheduler with the given peers. `holds` maps peerId → the chunks it
 * holds; 'S' is the broadcaster. Rarity-first from the start unless
 * `randomFirst` is set.
 */
function setup(chunkCount: number, holds: Record<string, number[] | 'all'>, opts: Partial<SchedulerOptions> = {}) {
  const have = new Bitfield(chunkCount)
  const s = new Scheduler(have, { chunkCount, chunkSize: CHUNK, senderId: 'S', random: createRng(1), randomFirst: 0, ...opts })
  const states = new Map<string, RemotePeerState>()
  for (const [peerId, chunks] of Object.entries(holds)) {
    const state = new RemotePeerState(peerId, chunkCount)
    states.set(peerId, state)
    s.addPeer(state)
    if (chunks === 'all') s.applyDone(peerId)
    else for (const i of chunks) s.applyHave(peerId, i)
  }
  return { s, have, states }
}

/** Gives a peer a measured throughput of `chunksPerSec` at time NOW. */
function setThroughput(state: RemotePeerState, chunksPerSec: number) {
  state.recordReceived(chunksPerSec * CHUNK, 0) // at NOW the warm-up span is 1000 ms
}

const req = (peerId: string, index: number): SchedulerAction => ({ type: 'REQUEST', peerId, index })
const cancel = (peerId: string, index: number): SchedulerAction => ({ type: 'CANCEL', peerId, index })
const sorted = (a: SchedulerAction[]) => [...a].sort((x, y) => x.index - y.index || (x.peerId < y.peerId ? -1 : x.peerId > y.peerId ? 1 : 0))

describe('Scheduler', () => {
  it('tracks how many peers hold each chunk', () => {
    const { s } = setup(10, { S: 'all', a: [1, 2] })
    expect([0, 1, 2].map((i) => s.availabilityOf(i))).toEqual([1, 2, 2])
    s.applyBitfield('a', new Uint8Array([0b0010_0000, 0])) // a now holds only chunk 2
    expect([1, 2].map((i) => s.availabilityOf(i))).toEqual([1, 2])
    expect(() => s.applyBitfield('a', new Uint8Array([0xff]))).toThrow(RangeError)
    expect(s.availabilityOf(2)).toBe(2) // unchanged by the rejected bitfield
    s.removePeer('a')
    expect(s.availabilityOf(2)).toBe(1)
  })

  it('requests the rarest chunks first, and from receivers before the broadcaster', () => {
    // Chunk 0 is held by 3 peers, 1 by 2, 2 and 3 only by S; 4 and 5 by nobody.
    const { s } = setup(6, { S: [0, 1, 2, 3], a: [0, 1], b: [0] }, { maxPipeline: 2 })
    expect(sorted(s.schedule(NOW, all))).toEqual([req('b', 0), req('a', 1), req('S', 2), req('S', 3)])
  })

  it('picks the first chunks at random, ignoring rarity', () => {
    // a holds 0-4 (common); only S holds 5-9 (rare). With one slot each, rarest
    // first never gives S a common chunk; random-first sometimes does.
    const sendersPick = (randomFirst: number) =>
      Array.from({ length: 20 }, (_, seed) => {
        const { s } = setup(10, { S: 'all', a: [0, 1, 2, 3, 4] }, { minPipeline: 1, maxPipeline: 1, randomFirst, random: createRng(seed) })
        return s.schedule(NOW, all).find((r) => r.peerId === 'S')!.index
      })
    expect(sendersPick(0).every((i) => i >= 5)).toBe(true)
    expect(sendersPick(4).some((i) => i < 5)).toBe(true)
  })

  it('picks only from the window after the lowest missing chunk, which slides as chunks arrive', () => {
    const { s, have, states } = setup(10_000, { S: 'all' }, { minPipeline: 8, maxPipeline: 8, windowChunks: 100, randomFirst: 4 })
    const first = s.schedule(NOW, all)
    expect(first).toHaveLength(8)
    expect(first.every((r) => r.index < 100)).toBe(true)

    // Chunks 0-149 arrive: the window moves to 150-249.
    for (const r of first) {
      states.get('S')!.resolveRequest(r.index)
      s.onReceived('S', r.index, CHUNK, NOW)
    }
    for (let i = 0; i < 150; i++) have.set(i)
    const next = s.schedule(NOW, all)
    expect(next).toHaveLength(8)
    expect(next.every((r) => r.index >= 150 && r.index < 250)).toBe(true)
  })

  it('looks past the window when nothing in it may be asked', () => {
    // Only receiver a is free to ask, and it holds nothing in the window (0-9)
    // whose hash we have: it is asked for chunks after the window instead.
    const { s } = setup(100, { a: [5, 50, 60] }, { windowChunks: 10 })
    expect(sorted(s.schedule(NOW, all))).toEqual([req('a', 5)])
    const { s: s2 } = setup(100, { a: [5, 50, 60] }, { windowChunks: 10 })
    expect(sorted(s2.schedule(NOW, (i) => i !== 5))).toEqual([req('a', 50), req('a', 60)])
  })

  it('keeps at least minPipeline requests open and grows with throughput up to maxPipeline', () => {
    const { s, states } = setup(100, { a: 'all', b: 'all', c: 'all' }, { minPipeline: 2, maxPipeline: 8, pipelineMs: 1000 })
    setThroughput(states.get('b')!, 5)
    setThroughput(states.get('c')!, 50)
    expect(['a', 'b', 'c'].map((p) => s.pipelineDepth(p, NOW))).toEqual([2, 5, 8])

    const counts: Record<string, number> = {}
    for (const r of s.schedule(NOW, all)) counts[r.peerId] = (counts[r.peerId] ?? 0) + 1
    expect(counts).toEqual({ a: 2, b: 5, c: 8 })
    expect(s.schedule(NOW, all)).toEqual([]) // every pipeline is full
    expect(s.outstandingCount).toBe(15)
  })

  it('prefers receivers, then better throughput and fewer open requests', () => {
    const { s, states } = setup(3, { S: 'all', a: 'all', b: 'all' }, { minPipeline: 1, maxPipeline: 1 })
    setThroughput(states.get('S')!, 100) // fastest, but the broadcaster
    setThroughput(states.get('b')!, 10)
    expect(s.schedule(NOW, all).map((r) => r.peerId)).toEqual(['b', 'a', 'S'])
  })

  it('asks other receivers only for chunks whose hash it holds', () => {
    const { s } = setup(2, { a: 'all' })
    expect(s.schedule(NOW, () => false)).toEqual([])
    expect(s.schedule(NOW, (i) => i === 1)).toEqual([req('a', 1)])

    // The broadcaster sends HASHES ahead of its own chunks, so it is always eligible.
    const withSender = setup(1, { S: 'all', a: 'all' })
    expect(withSender.s.schedule(NOW, () => false)).toEqual([req('S', 0)])
  })

  it('never asks a peer twice for a chunk, except after a drop, or (REJECTs) a peer leaving or retryMs', () => {
    // Only chunk 0 is available, so there's no endgame. a is fastest, then b, then c.
    const { s, states } = setup(3, { a: [0], b: [0], c: [0] }, { minPipeline: 1, maxPipeline: 1, retryMs: 500 })
    setThroughput(states.get('a')!, 30)
    setThroughput(states.get('b')!, 20)
    setThroughput(states.get('c')!, 10)

    expect(s.schedule(NOW, all)).toEqual([req('a', 0)])
    s.onDropped('a', 0) // the verifier's hold was full: a may be asked again
    expect(s.schedule(NOW, all)).toEqual([req('a', 0)])
    s.onRejected('a', 0, NOW)
    expect(s.schedule(NOW, all)).toEqual([req('b', 0)])
    s.onRejected('b', 0, NOW)
    expect(s.schedule(NOW, all)).toEqual([req('c', 0)])
    expect(s.onCorrupt('c', 0)).toBe(false)
    expect(states.get('c')!.corruptCount).toBe(1)
    expect(s.schedule(NOW, all)).toEqual([]) // everyone has been asked
    expect(s.outstandingCount).toBe(0)

    s.removePeer('c') // REJECTs are forgotten when a peer leaves
    expect(s.schedule(NOW, all)).toEqual([req('a', 0)])
    s.onRejected('a', 0, NOW)
    expect(s.schedule(NOW + 499, all)).toEqual([req('b', 0)])
    s.onRejected('b', 0, NOW + 499)
    expect(s.schedule(NOW + 499, all)).toEqual([])
    // ...and askable again once retryMs has passed.
    expect(s.schedule(NOW + 500, all)).toEqual([req('a', 0)])
  })

  it('cancels requests that time out, halves that peer\'s pipeline, and asks again after retryMs', () => {
    const { s, states } = setup(100, { a: 'all', b: 'all' }, {
      maxPipeline: 8, initialTimeoutMs: 10_000, minTimeoutMs: 1000, timeoutFactor: 4, retryMs: 2000,
    })
    const a = states.get('a')!
    a.recordReceived(8 * CHUNK, NOW - 1000) // 8 chunks/s over the 1 s warm-up span
    setThroughput(states.get('b')!, 8)
    expect(s.pipelineDepth('a', NOW)).toBe(8)
    expect(s.requestTimeout('a', NOW)).toBe(1000) // nothing open yet: the floor
    const first = s.schedule(NOW, all)
    expect(first.filter((r) => r.peerId === 'a')).toHaveLength(8)
    // 8 open chunks at 8 chunks/s should take 1 s; the timeout is 4×.
    expect(s.requestTimeout('a', NOW)).toBe(4000)

    expect(s.expire(NOW + 1000)).toEqual([])
    // b answers everything in time; a doesn't.
    for (const r of first) if (r.peerId === 'b') s.onReceived('b', r.index, CHUNK, NOW + 100)
    const cancels = s.expire(NOW + 30_000) // past any limit
    expect(cancels.map((c) => c.peerId)).toEqual(Array(8).fill('a'))
    expect(cancels.every((c) => c.type === 'CANCEL')).toBe(true)
    expect(a.outstandingCount).toBe(0)
    expect(s.pipelineDepth('a', NOW + 30_000)).toBeLessThanOrEqual(4)

    // The timed-out chunks go to b first; a gets them again only after retryMs.
    const timedOut = new Set(cancels.map((c) => c.index))
    const again = s.schedule(NOW + 30_000, all)
    expect(again.filter((r) => r.peerId === 'a' && timedOut.has(r.index))).toEqual([])
    expect(again.some((r) => r.peerId === 'b' && timedOut.has(r.index))).toBe(true)
  })

  it('uses initialTimeoutMs for a peer that has sent nothing, and raises a lowered cap as chunks arrive', () => {
    const { s, states } = setup(40, { a: 'all' }, { minPipeline: 2, maxPipeline: 4, initialTimeoutMs: 5000 })
    expect(s.requestTimeout('a', NOW)).toBe(5000)
    const reqs = s.schedule(NOW, all)
    expect(reqs).toHaveLength(2)
    expect(s.expire(NOW + 5000)).toHaveLength(2)
    expect(s.pipelineDepth('a', NOW + 5000)).toBe(2)
    const a = states.get('a')!
    // Fast chunks would allow 4, but the cap (2) only rises by one per chunk.
    for (const t of [1, 2]) {
      const [r] = s.schedule(NOW + 5000 + t, all)
      s.onReceived('a', r.index, 10 * CHUNK, NOW + 5000 + t)
    }
    expect(a.throughput(NOW + 5003)).toBeGreaterThan(4 * CHUNK)
    expect(s.pipelineDepth('a', NOW + 5003)).toBe(4)
  })

  it('says to stop using a peer once it has sent maxCorrupt bad chunks', () => {
    const { s } = setup(10, { a: 'all' }, { maxCorrupt: 3, minPipeline: 4, maxPipeline: 4 })
    const reqs = s.schedule(NOW, all)
    expect(reqs.map((r) => s.onCorrupt('a', r.index))).toEqual([false, false, true, true])
  })

  it('counts the chunks nobody connected can give us', () => {
    // 3 chunks: a holds 0 and 1 but we only have chunk 0's hash; nobody holds 2.
    const { s, have } = setup(3, { S: 'all', a: [0, 1] })
    const hashOf0 = (i: number) => i === 0
    expect(s.unrecoverable(hashOf0)).toBe(0) // the broadcaster has everything
    s.removePeer('S')
    expect(s.unrecoverable(hashOf0)).toBe(2)
    expect(s.unrecoverable(all)).toBe(1)
    have.set(2)
    expect(s.unrecoverable(all)).toBe(0)
  })

  it('enters endgame and cancels the other requests once a copy arrives', () => {
    const { s, have } = setup(2, { S: 'all', a: 'all', b: 'all' }, { minPipeline: 2, maxPipeline: 2 })
    const actions = s.schedule(NOW, all)
    expect(s.inEndgame).toBe(true)
    expect(actions).toHaveLength(6) // each chunk asked of all three
    expect([0, 1].map((i) => s.requestCount(i))).toEqual([3, 3])
    expect(actions.slice(0, 4).every((r) => r.peerId !== 'S')).toBe(true) // receivers first

    have.set(0)
    expect(sorted(s.onReceived('a', 0, CHUNK, NOW + 100))).toEqual([cancel('S', 0), cancel('b', 0)])
    expect(s.requestCount(0)).toBe(0)
    expect(s.outstandingCount).toBe(3)
  })

  it('stays out of endgame while missing chunks outnumber open requests', () => {
    const { s } = setup(10, { a: 'all' }, { maxPipeline: 2 })
    expect(s.schedule(NOW, all)).toHaveLength(2)
    expect(s.inEndgame).toBe(false)
  })

  it('releases the requests of a peer that leaves and asks someone else', () => {
    const { s } = setup(1, { S: 'all', a: 'all' })
    expect(s.schedule(NOW, all)).toEqual([req('a', 0), req('S', 0)]) // one chunk: endgame at once
    expect(s.removePeer('a')).toEqual([0])
    expect(s.outstandingCount).toBe(1)
    expect(s.schedule(NOW, all)).toEqual([])
  })

  it('does nothing once every chunk is held', () => {
    const { s, have } = setup(2, { S: 'all' })
    have.fill()
    expect(s.schedule(NOW, all)).toEqual([])
  })

  it('is deterministic for a given random seed', () => {
    const run = () => {
      const { s, have } = setup(64, { S: 'all', a: [1, 5, 9, 20], b: [5, 30, 31] }, { random: createRng(42), randomFirst: 4 })
      const log: SchedulerAction[] = []
      for (let t = 0; t < 20; t++) {
        const actions = s.schedule(NOW + t, all)
        log.push(...actions)
        const r = actions.find((a) => a.type === 'REQUEST')
        if (r && !have.has(r.index)) {
          have.set(r.index)
          log.push(...s.onReceived(r.peerId, r.index, CHUNK, NOW + t))
        }
      }
      return log
    }
    const first = run()
    expect(first.length).toBeGreaterThan(20)
    expect(run()).toEqual(first)
  })
})
