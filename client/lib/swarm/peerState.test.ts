import { describe, expect, it } from 'vitest'
import { RemotePeerState } from './peerState'

describe('RemotePeerState', () => {
  describe('bitfield', () => {
    it('starts empty and learns chunks from HAVE', () => {
      const p = new RemotePeerState('p', 10)
      expect(p.haveCount).toBe(0)
      expect(p.applyHave(9)).toBe(true)
      expect(p.applyHave(9)).toBe(false)
      expect(p.has(9)).toBe(true)
      expect(p.has(8)).toBe(false)
      expect(p.haveCount).toBe(1)
      expect(() => p.applyHave(10)).toThrow(RangeError)
    })

    it('replaces what it knows with a BITFIELD, and rejects a malformed one', () => {
      const p = new RemotePeerState('p', 10)
      p.applyHave(0)
      p.applyBitfield(new Uint8Array([0b0100_0000, 0b0100_0000]))
      expect([0, 1, 9].map((i) => p.has(i))).toEqual([false, true, true])
      expect(p.haveCount).toBe(2)

      expect(() => p.applyBitfield(new Uint8Array([0xff]))).toThrow(RangeError)
      expect(() => p.applyBitfield(new Uint8Array([0, 0b0010_0000]))).toThrow(RangeError)
      expect(p.haveCount).toBe(2) // unchanged after a rejected bitfield
    })

    it('holds everything after DONE', () => {
      const p = new RemotePeerState('p', 13)
      expect(p.isComplete()).toBe(false)
      p.applyDone()
      expect(p.isComplete()).toBe(true)
      expect(p.has(12)).toBe(true)
      expect(p.bitfieldBytes()).toEqual(new Uint8Array([0xff, 0b1111_1000]))
    })
  })

  describe('our requests to them', () => {
    it('tracks, resolves and cancels outstanding requests', () => {
      const p = new RemotePeerState('p', 10)
      p.addRequest(3, 100)
      p.addRequest(5, 200)
      expect(p.outstandingCount).toBe(2)
      expect(p.hasRequest(3)).toBe(true)
      expect(p.outstanding()).toEqual([3, 5])

      expect(p.resolveRequest(3)).toBe(100)
      expect(p.resolveRequest(3)).toBeUndefined()
      expect(p.cancelRequest(5)).toBe(true)
      expect(p.cancelRequest(5)).toBe(false)
      expect(p.outstandingCount).toBe(0)
    })

    it('lists expired requests without removing them', () => {
      const p = new RemotePeerState('p', 10)
      p.addRequest(1, 0)
      p.addRequest(2, 500)
      p.addRequest(3, 900)
      expect(p.expiredRequests(1000, 500)).toEqual([1, 2])
      expect(p.outstandingCount).toBe(3)
      expect(p.clearRequests()).toEqual([1, 2, 3])
      expect(p.outstandingCount).toBe(0)
    })
  })

  describe('their requests to us', () => {
    it('queues requests oldest first without duplicates, and drops cancelled ones', () => {
      const p = new RemotePeerState('p', 10)
      expect(p.addIncoming(4)).toBe(true)
      expect(p.addIncoming(2)).toBe(true)
      expect(p.addIncoming(4)).toBe(false)
      expect(p.addIncoming(7)).toBe(true)
      expect(p.incomingCount).toBe(3)

      expect(p.removeIncoming(2)).toBe(true)
      expect(p.removeIncoming(2)).toBe(false)
      expect(p.nextIncoming()).toBe(4)
      expect(p.nextIncoming()).toBe(7)
      expect(p.nextIncoming()).toBeUndefined()
      expect(p.incomingCount).toBe(0)
    })
  })

  describe('throughput and bad chunks', () => {
    it('averages received bytes over the sliding window', () => {
      const p = new RemotePeerState('p', 10, { throughputWindowMs: 1000 })
      expect(p.throughput(0)).toBe(0)
      p.recordReceived(1000, 100)
      p.recordReceived(3000, 600)
      expect(p.throughput(1100)).toBe(3000) // the sample at 100 has left the window
      expect(p.throughput(1599)).toBe(3000)
      expect(p.throughput(5000)).toBe(0)
    })

    it('divides by the elapsed time while warming up, at least 250 ms', () => {
      const p = new RemotePeerState('p', 10, { throughputWindowMs: 1000 })
      p.recordReceived(1000, 100)
      expect(p.throughput(100)).toBe(4000) // floor: 1000 bytes / 250 ms
      expect(p.throughput(350)).toBe(4000)
      p.recordReceived(1000, 600)
      expect(p.throughput(600)).toBe(4000) // 2000 bytes / 500 ms
      expect(p.throughput(1100)).toBe(1000) // full window: only the sample at 600 is left
    })

    it('counts corrupt chunks', () => {
      const p = new RemotePeerState('p', 10)
      p.recordCorrupt()
      p.recordCorrupt()
      expect(p.corruptCount).toBe(2)
    })
  })
})
