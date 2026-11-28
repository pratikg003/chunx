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

  it('never asks a peer twice for a chunk, except after a drop or (REJECTs) a peer leaving', () => {
    // Only chunk 0 is available, so there's no endgame. a is fastest, then b, then c.
    const { s, states } = setup(3, { a: [0], b: [0], c: [0] }, { minPipeline: 1, maxPipeline: 1 })
    setThroughput(states.get('a')!, 30)
    setThroughput(states.get('b')!, 20)
    setThroughput(states.get('c')!, 10)

    expect(s.schedule(NOW, all)).toEqual([req('a', 0)])
    s.onDropped('a', 0) // the verifier's hold was full: a may be asked again
    expect(s.schedule(NOW, all)).toEqual([req('a', 0)])
    s.onRejected('a', 0)
    expect(s.schedule(NOW, all)).toEqual([req('b', 0)])
    s.onRejected('b', 0)
    expect(s.schedule(NOW, all)).toEqual([req('c', 0)])
    s.onCorrupt('c', 0)
    expect(states.get('c')!.corruptCount).toBe(1)
    expect(s.schedule(NOW, all)).toEqual([]) // everyone has been asked
    expect(s.outstandingCount).toBe(0)

    s.removePeer('c') // REJECTs are forgotten when a peer leaves
    expect(s.schedule(NOW, all)).toEqual([req('a', 0)])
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
