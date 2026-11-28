// ============================================================================
// UPLOADER
//
// Decides in what order we answer other peers' REQUESTs. Peers are served
// round-robin, one chunk each per turn, oldest request first within a peer
// (the FIFO is RemotePeerState's incoming queue). A peer whose DataChannel
// has more than BUFFER_PAUSE_THRESHOLD bytes buffered is skipped; the caller
// calls next() again on `bufferedamountlow`.
//
// Initial seeding (broadcaster only): until every chunk has gone out once, a
// request for a chunk we already sent to someone is answered with REJECT, so
// the requester fetches it from the peer that has it. That spreads distinct
// chunks across the receivers and keeps the broadcaster's upload near 1x. If
// the peer that got a chunk's first copy leaves and no other peer holds it,
// the chunk counts as unsent again.
//
// Pure and synchronous: the caller sends what next() returns.
// ============================================================================

import { BUFFER_PAUSE_THRESHOLD } from '../transferConstants'
import type { RemotePeerState } from './peerState'

export interface UploadAction {
  type: 'PIECE' | 'REJECT'
  peerId: string
  index: number
}

export type RequestResult =
  /** Waiting in that peer's queue for next(). */
  | 'queued'
  /** Send REJECT now: we don't hold it, or (seeding) it already went out. */
  | 'reject'
  /** Unknown peer, or that chunk is already queued for them. Nothing to send. */
  | 'ignored'

export class Uploader {
  private readonly peers = new Map<string, RemotePeerState>()
  private order: string[] = []
  private cursor = 0
  private readonly has: (index: number) => boolean
  private readonly chunkCount: number
  /** Broadcaster only: 1 for each chunk sent at least once. */
  private readonly sentOnce: Uint8Array | null
  private sentCount = 0
  /** Broadcaster only: peerId → chunks whose first copy went to that peer. */
  private readonly seededTo = new Map<string, number[]>()

  constructor({ chunkCount, has, isBroadcaster }: { chunkCount: number; has: (index: number) => boolean; isBroadcaster: boolean }) {
    this.chunkCount = chunkCount
    this.has = has
    this.sentOnce = isBroadcaster ? new Uint8Array(chunkCount) : null
  }

  addPeer(state: RemotePeerState) {
    if (this.peers.has(state.peerId)) return
    this.peers.set(state.peerId, state)
    this.order.push(state.peerId)
  }

  removePeer(peerId: string) {
    if (!this.peers.delete(peerId)) return
    for (const index of this.seededTo.get(peerId) ?? []) {
      if (![...this.peers.values()].some((p) => p.has(index))) {
        this.sentOnce![index] = 0
        this.sentCount--
      }
    }
    this.seededTo.delete(peerId)
    const at = this.order.indexOf(peerId)
    this.order.splice(at, 1)
    if (at < this.cursor) this.cursor--
    if (this.cursor >= this.order.length) this.cursor = 0
  }

  /** True while the broadcaster still has chunks it has never sent. */
  get seeding(): boolean {
    return this.sentOnce !== null && this.sentCount < this.chunkCount
  }

  /** Requests waiting across all peers. */
  get queuedCount(): number {
    let n = 0
    for (const p of this.peers.values()) n += p.incomingCount
    return n
  }

  /** REQUEST from `peerId` for chunk `index`. */
  onRequest(peerId: string, index: number): RequestResult {
    const peer = this.peers.get(peerId)
    if (!peer) return 'ignored'
    if (!Number.isInteger(index) || index < 0 || index >= this.chunkCount) return 'ignored'
    if (!this.has(index) || this.isSeededDuplicate(index)) return 'reject'
    return peer.addIncoming(index) ? 'queued' : 'ignored'
  }

  /** CANCEL from `peerId`. Returns true if the request was still queued. */
  onCancel(peerId: string, index: number): boolean {
    return this.peers.get(peerId)?.removeIncoming(index) ?? false
  }

  /**
   * The next message to send, or null if nothing can go out now: no queued
   * requests, or every peer with requests is over the pause threshold.
   * Call it in a loop until it returns null.
   */
  next(bufferedAmount: (peerId: string) => number): UploadAction | null {
    const n = this.order.length
    for (let step = 0; step < n; step++) {
      const at = (this.cursor + step) % n
      const peerId = this.order[at]
      const peer = this.peers.get(peerId)!
      if (peer.incomingCount === 0 || bufferedAmount(peerId) > BUFFER_PAUSE_THRESHOLD) continue

      const index = peer.nextIncoming()!
      this.cursor = (at + 1) % n
      if (!this.has(index) || this.isSeededDuplicate(index)) return { type: 'REJECT', peerId, index }
      if (this.sentOnce && !this.sentOnce[index]) {
        this.sentOnce[index] = 1
        this.sentCount++
        let list = this.seededTo.get(peerId)
        if (!list) this.seededTo.set(peerId, (list = []))
        list.push(index)
      }
      return { type: 'PIECE', peerId, index }
    }
    return null
  }

  private isSeededDuplicate(index: number): boolean {
    return this.seeding && this.sentOnce![index] === 1
  }
}
