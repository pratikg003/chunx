import { describe, expect, it } from 'vitest'
import { BUFFER_PAUSE_THRESHOLD } from '../transferConstants'
import { RemotePeerState } from './peerState'
import { Uploader, type UploadAction } from './uploader'

const idle = () => 0

function setup({
  chunkCount = 8,
  peers = ['a', 'b', 'c'],
  isBroadcaster = false,
  has = (() => true) as (index: number) => boolean,
} = {}) {
  const up = new Uploader({ chunkCount, has, isBroadcaster })
  const states = new Map(peers.map((id) => [id, new RemotePeerState(id, chunkCount)]))
  for (const s of states.values()) up.addPeer(s)
  return { up, states }
}

/** Calls next() until it returns null. */
function drain(up: Uploader, buffered: (peerId: string) => number = idle): UploadAction[] {
  const out: UploadAction[] = []
  for (let a = up.next(buffered); a; a = up.next(buffered)) out.push(a)
  return out
}

const piece = (peerId: string, index: number): UploadAction => ({ type: 'PIECE', peerId, index })
const reject = (peerId: string, index: number): UploadAction => ({ type: 'REJECT', peerId, index })

describe('Uploader', () => {
  it('serves peers round-robin, oldest request first within a peer', () => {
    const { up } = setup()
    for (const i of [0, 1, 2]) expect(up.onRequest('a', i)).toBe('queued')
    up.onRequest('b', 5)
    up.onRequest('c', 6)
    up.onRequest('c', 7)
    expect(up.queuedCount).toBe(6)
    expect(drain(up)).toEqual([piece('a', 0), piece('b', 5), piece('c', 6), piece('a', 1), piece('c', 7), piece('a', 2)])
    expect(up.next(idle)).toBeNull()
  })

  it('keeps its place in the rotation across calls', () => {
    const { up } = setup()
    up.onRequest('a', 0)
    up.onRequest('a', 1)
    up.onRequest('b', 2)
    expect(up.next(idle)).toEqual(piece('a', 0))
    up.onRequest('c', 3)
    expect(drain(up)).toEqual([piece('b', 2), piece('c', 3), piece('a', 1)])
  })

  it('skips peers whose channel is over the pause threshold', () => {
    const { up } = setup()
    up.onRequest('a', 0)
    up.onRequest('b', 1)
    const buffered = (id: string) => (id === 'a' ? BUFFER_PAUSE_THRESHOLD + 1 : BUFFER_PAUSE_THRESHOLD)
    expect(drain(up, buffered)).toEqual([piece('b', 1)])
    expect(up.queuedCount).toBe(1) // a's request waits for bufferedamountlow
    expect(drain(up)).toEqual([piece('a', 0)])
  })

  it('drops a cancelled request and ignores duplicates and unknown peers', () => {
    const { up } = setup()
    up.onRequest('a', 0)
    expect(up.onRequest('a', 0)).toBe('ignored')
    expect(up.onRequest('zz', 0)).toBe('ignored')
    expect(up.onRequest('a', 8)).toBe('ignored') // out of range
    up.onRequest('a', 1)
    expect(up.onCancel('a', 0)).toBe(true)
    expect(up.onCancel('a', 0)).toBe(false)
    expect(drain(up)).toEqual([piece('a', 1)])
  })

  it('rejects a request for a chunk we do not hold', () => {
    const { up } = setup({ has: (i) => i !== 3 })
    expect(up.onRequest('a', 3)).toBe('reject')
    expect(up.queuedCount).toBe(0)
  })

  it('forgets a removed peer and keeps rotating over the rest', () => {
    const { up } = setup()
    up.onRequest('a', 0)
    up.onRequest('b', 1)
    up.onRequest('c', 2)
    expect(up.next(idle)).toEqual(piece('a', 0))
    up.removePeer('b')
    expect(drain(up)).toEqual([piece('c', 2)])
  })

  describe('seeding (broadcaster)', () => {
    it('rejects chunks already sent until every chunk has gone out once', () => {
      const { up } = setup({ chunkCount: 3, isBroadcaster: true })
      expect(up.seeding).toBe(true)
      up.onRequest('a', 0)
      up.onRequest('b', 0) // queued before 0 went out
      up.onRequest('b', 1)
      expect(drain(up)).toEqual([piece('a', 0), reject('b', 0), piece('b', 1)])
      expect(up.onRequest('c', 1)).toBe('reject') // already sent: rejected at once
      up.onRequest('c', 2)
      expect(drain(up)).toEqual([piece('c', 2)])
      expect(up.seeding).toBe(false)
      expect(up.onRequest('c', 1)).toBe('queued') // seeding over: duplicates are served
      expect(drain(up)).toEqual([piece('c', 1)])
    })

    it('counts a chunk as unsent again when its only recipient leaves', () => {
      const { up, states } = setup({ chunkCount: 3, isBroadcaster: true })
      up.onRequest('a', 0)
      up.onRequest('a', 1)
      drain(up)
      states.get('b')!.applyHave(1) // b got 1 from a before a left
      up.removePeer('a')
      expect(up.onRequest('b', 1)).toBe('reject')
      expect(up.onRequest('b', 0)).toBe('queued')
      expect(drain(up)).toEqual([piece('b', 0)])
    })

    it('never seeds when not the broadcaster', () => {
      const { up } = setup({ chunkCount: 2 })
      expect(up.seeding).toBe(false)
      up.onRequest('a', 0)
      up.onRequest('b', 0)
      expect(drain(up)).toEqual([piece('a', 0), piece('b', 0)])
    })
  })
})
