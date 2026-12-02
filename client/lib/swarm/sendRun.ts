// ============================================================================
// SEND RUN (the broadcaster's side of one broadcast)
//
// The receivers are the peers whose channel was open when the lock was
// granted. Each gets the MANIFEST and a full BITFIELD, then the run only
// answers REQUESTs through an Uploader in seeding mode. Hashes are computed
// lazily, HASH_RUN chunks at a time: before the first chunk of a run goes to
// anyone, its HASHES go to every receiver (so on each ordered channel they
// precede any of that run's chunks, and a receiver can check a chunk passed
// on by another receiver as soon as it arrives).
//
// A peer whose channel opens mid-broadcast joins as a receiver (addReceiver):
// it gets the MANIFEST, the BITFIELD and every HASHES message sent so far.
//
// The run is finished when every receiver has sent DONE, LEAVE, or dropped
// its channel; the session then releases the broadcast lock.
//
// If the file can't be read any more (moved, changed, deleted, or its drive
// removed), the run fails: LEAVE with reason 'file-unreadable' to every
// receiver, and the lock is released. A read error that may pass is retried
// (the receiver asks again after a REJECT) until reads have kept failing for
// readFailMs.
// ============================================================================

import { Bitfield } from '../chunkStore/bitfield'
import { expectedChunkLength } from '../chunkStore/types'
import { newTransferId } from '../frame'
import { CHUNK_SIZE, MAX_MIME_LENGTH } from '../transferConstants'
import { RemotePeerState } from './peerState'
import { PieceServer } from './pieceServer'
import { encodeSwarmMessage, MAX_HASHES_PER_MESSAGE, type SwarmManifest, type SwarmMessage } from './protocol'
import { RateMeter } from './rate'
import { countSent, MIN_COPIES_EVERY_MS, type GroupStats, type MemberProgress, type RunHost } from './runHost'
import { Uploader } from './uploader'

/** Chunks hashed (and announced in one HASHES message) at a time. */
export const HASH_RUN = 64

export type SendPhase = 'sending' | 'sent' | 'cancelled' | 'failed'
type ReceiverStatus = 'receiving' | 'done' | 'left'

/** Errors that mean the file itself is gone or changed: retrying won't help. */
const PERMANENT_READ_ERRORS = new Set(['NotFoundError', 'NotReadableError', 'SecurityError', 'NotAllowedError'])

export function isPermanentReadError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && PERMANENT_READ_ERRORS.has((err as { name?: unknown }).name as string)
}

export class SendRun {
  readonly role = 'send' as const
  readonly manifest: SwarmManifest
  phase: SendPhase = 'sending'
  /** Why the run failed. */
  error: string | null = null
  private readonly states = new Map<string, RemotePeerState>()
  private readonly status = new Map<string, ReceiverStatus>()
  private readonly uploader: Uploader
  private readonly server: PieceServer
  private readonly hashRuns = new Map<number, Promise<void>>()
  /** HASHES frames already sent, by run, for late joiners. */
  private readonly hashFrames = new Map<number, ArrayBuffer>()
  /** Receivers still in that hold each chunk. */
  private readonly copies: Uint16Array
  private readonly fullBitfield: ArrayBuffer
  /** Chunks the receivers gain, from their HAVEs. */
  private readonly rate = new RateMeter()
  private minCopies: { at: number; covered: number; value: number | null } | null = null
  /** Since when file reads have failed without one succeeding. */
  private failingSince: number | null = null

  /** `onEnded` runs once when the run ends by itself (sent or failed): release the lock. */
  constructor(
    private readonly file: File,
    receivers: string[],
    private readonly host: RunHost,
    private readonly onEnded: () => void,
  ) {
    const chunkSize = CHUNK_SIZE
    this.manifest = {
      transferId: newTransferId(),
      name: file.name,
      size: file.size,
      mimeType: file.type && file.type.length <= MAX_MIME_LENGTH ? file.type : 'application/octet-stream',
      chunkSize,
      chunkCount: Math.ceil(file.size / chunkSize),
    }
    const { chunkCount } = this.manifest
    this.copies = new Uint16Array(chunkCount)
    const full = new Bitfield(chunkCount)
    full.fill()
    this.fullBitfield = encodeSwarmMessage({ type: 'BITFIELD', transferId: this.manifest.transferId, bits: full.toBytes() })
    this.uploader = new Uploader({ chunkCount, has: () => true, isBroadcaster: true })
    for (const peerId of receivers) this.addState(peerId)
    this.server = new PieceServer({
      transferId: this.manifest.transferId,
      meta: this.manifest,
      uploader: this.uploader,
      channel: (peerId) => host.channel(peerId),
      read: (index) => this.readPiece(index),
      onSent: (peerId, _index, bytes) => countSent(host.stats, peerId, bytes),
      onReject: () => host.stats.rejectsSent++,
    })
  }

  get transferId(): string {
    return this.manifest.transferId
  }

  /** Still exchanging messages for this transfer. */
  get serving(): boolean {
    return this.phase === 'sending'
  }

  /** Sends every receiver the MANIFEST and our (full) BITFIELD. */
  start() {
    for (const peerId of this.status.keys()) this.introduce(peerId)
    this.host.changed()
  }

  /**
   * A peer whose channel opened mid-broadcast: it becomes a receiver, and
   * gets every HASHES message sent so far (runs still being hashed reach it
   * when they finish, like everyone else).
   */
  addReceiver(peerId: string) {
    if (!this.serving || this.status.has(peerId)) return
    this.addState(peerId)
    this.introduce(peerId)
    const ch = this.host.channel(peerId)
    for (const run of [...this.hashFrames.keys()].sort((a, b) => a - b)) ch?.sendFrame(this.hashFrames.get(run)!)
    this.host.changed()
  }

  handleFrame(from: string, msg: SwarmMessage) {
    const state = this.states.get(from)
    if (!this.serving || !state || this.status.get(from) === 'left') return
    try {
      switch (msg.type) {
        case 'BITFIELD':
          this.uncount(state)
          try {
            state.applyBitfield(msg.bits)
          } finally {
            this.count(state)
          }
          break
        case 'HAVE':
          if (state.applyHave(msg.index)) {
            if (this.copies[msg.index]++ === 0) this.host.stats.covered++
            this.rate.add(expectedChunkLength(this.manifest, msg.index), this.host.now())
          }
          break
        case 'DONE':
          this.uncount(state)
          state.applyDone()
          this.count(state)
          this.status.set(from, 'done')
          this.checkFinished()
          break
        case 'REQUEST':
          this.server.onRequest(from, msg.index)
          return
        case 'CANCEL':
          this.server.onCancel(from, msg.index)
          return
        default:
          return
      }
    } catch (err) {
      console.warn(`[SWARM] Bad ${msg.type} from ${from}:`, err)
      return
    }
    this.host.changed()
  }

  /** `peerId` sent LEAVE or its channel closed. */
  peerGone(peerId: string) {
    const s = this.status.get(peerId)
    if (!this.serving || s === undefined || s === 'left') return
    this.status.set(peerId, 'left')
    this.uncount(this.states.get(peerId)!)
    this.uploader.removePeer(peerId)
    this.checkFinished()
    this.host.changed()
  }

  pump() {
    this.server.pump()
  }

  /**
   * Stop the broadcast. LEAVE from the broadcaster tells each receiver on
   * the same ordered channel as the MANIFEST, so it can't be missed the way
   * a BROADCAST_STATE racing a late MANIFEST could.
   */
  cancel() {
    if (!this.serving) return
    this.phase = 'cancelled'
    this.server.stop()
    const leave = { type: 'LEAVE', transferId: this.transferId } as const
    for (const [peerId, s] of this.status) if (s !== 'left') this.host.channel(peerId)?.sendControl(leave)
    this.host.changed()
  }

  destroy() {
    if (this.serving) this.phase = 'cancelled'
    this.server.stop()
  }

  /** Mean share of the file held by the receivers that are still in. */
  get progress(): number {
    const { chunkCount } = this.manifest
    let sum = 0
    let n = 0
    for (const [peerId, s] of this.status) {
      if (s === 'left') continue
      n++
      sum += s === 'done' || chunkCount === 0 ? 1 : this.states.get(peerId)!.haveCount / chunkCount
    }
    return n === 0 ? 1 : sum / n
  }

  get counts(): { receivers: number; done: number; left: number } {
    let done = 0
    let left = 0
    for (const s of this.status.values()) {
      if (s === 'done') done++
      else if (s === 'left') left++
    }
    return { receivers: this.status.size, done, left }
  }

  /** Each receiver's progress. */
  get members(): MemberProgress[] {
    const { chunkCount } = this.manifest
    return [...this.status].map(([peerId, status]) => ({
      peerId,
      status,
      progress: status === 'done' || chunkCount === 0 ? 1 : this.states.get(peerId)!.haveCount / chunkCount,
    }))
  }

  get group(): GroupStats {
    const now = this.host.now()
    const { covered } = this.host.stats
    const { chunkCount } = this.manifest
    const cache = this.minCopies
    if (!cache || cache.covered !== covered || now - cache.at >= MIN_COPIES_EVERY_MS) {
      let value: number | null = null
      if (chunkCount > 0 && [...this.status.values()].some((s) => s !== 'left')) {
        // Until every chunk is covered the answer is 0, without a scan.
        value = covered < chunkCount ? 0 : this.copies.reduce((min, n) => Math.min(min, n), Infinity)
      }
      this.minCopies = { at: now, covered, value }
    }
    return { rate: this.rate.rate(now), minCopies: this.minCopies!.value }
  }

  // ---------------------------------------------------------------------------

  private addState(peerId: string) {
    const state = new RemotePeerState(peerId, this.manifest.chunkCount)
    this.states.set(peerId, state)
    this.status.set(peerId, 'receiving')
    this.uploader.addPeer(state)
  }

  /** MANIFEST and our full BITFIELD. */
  private introduce(peerId: string) {
    const ch = this.host.channel(peerId)
    ch?.sendControl({ type: 'MANIFEST', ...this.manifest })
    ch?.sendFrame(this.fullBitfield)
  }

  /** Adds (or with uncount, removes) what `state` holds to the coverage count. */
  private count(state: RemotePeerState) {
    for (let i = 0; i < this.manifest.chunkCount; i++) {
      if (state.has(i) && this.copies[i]++ === 0) this.host.stats.covered++
    }
  }

  private uncount(state: RemotePeerState) {
    for (let i = 0; i < this.manifest.chunkCount; i++) {
      if (state.has(i) && --this.copies[i] === 0) this.host.stats.covered--
    }
  }

  private checkFinished() {
    if (!this.serving) return
    for (const s of this.status.values()) if (s === 'receiving') return
    this.phase = 'sent'
    this.server.stop()
    this.onEnded()
  }

  /** The file can't be read: tell the receivers why, and end. */
  private fail(message: string) {
    if (!this.serving) return
    console.error('[SWARM] Sending failed:', message)
    this.phase = 'failed'
    this.error = message
    this.server.stop()
    const leave = { type: 'LEAVE', transferId: this.transferId, reason: 'file-unreadable' } as const
    for (const [peerId, s] of this.status) if (s !== 'left') this.host.channel(peerId)?.sendControl(leave)
    this.onEnded()
    this.host.changed()
  }

  private async readPiece(index: number): Promise<Uint8Array> {
    await this.ensureHashes(Math.floor(index / HASH_RUN))
    const start = index * this.manifest.chunkSize
    return this.readRange(start, start + expectedChunkLength(this.manifest, index))
  }

  private async readRange(start: number, end: number): Promise<Uint8Array> {
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(await this.file.slice(start, end).arrayBuffer())
    } catch (err) {
      this.readFailed(err)
      throw err
    }
    this.failingSince = null
    return bytes
  }

  /** A permanent read error fails the run; others do once they last readFailMs. */
  private readFailed(err: unknown) {
    if (!this.serving) return
    const now = this.host.now()
    this.failingSince ??= now
    if (isPermanentReadError(err) || now - this.failingSince >= this.host.tuning.readFailMs) {
      this.fail(
        `${this.file.name} can no longer be read. It may have been moved, changed or deleted, ` +
          `or its drive removed. (${(err as Error)?.name ?? 'Error'})`,
      )
    } else {
      console.warn('[SWARM] Reading the file failed, will retry:', err)
    }
  }

  /**
   * Hashes run `run` and sends its HASHES to every receiver, once. A failed
   * run isn't cached: the next request for it tries again.
   */
  private ensureHashes(run: number): Promise<void> {
    let p = this.hashRuns.get(run)
    if (!p) {
      const hashing = this.hashRun(run)
      p = hashing
      this.hashRuns.set(run, hashing)
      hashing.catch(() => {
        if (this.hashRuns.get(run) === hashing) this.hashRuns.delete(run)
      })
    }
    return p
  }

  private async hashRun(run: number) {
    const { chunkSize, chunkCount, size } = this.manifest
    const first = run * HASH_RUN
    const count = Math.min(HASH_RUN, chunkCount - first, MAX_HASHES_PER_MESSAGE)
    const bytes = await this.readRange(first * chunkSize, Math.min(size, (first + count) * chunkSize))
    const hashes: Uint8Array[] = []
    for (let i = 0; i < count; i++) {
      hashes.push(await this.host.sha256(bytes.subarray(i * chunkSize, (i + 1) * chunkSize)))
    }
    if (!this.serving) return
    const frame = encodeSwarmMessage({ type: 'HASHES', transferId: this.transferId, start: first, hashes })
    this.hashFrames.set(run, frame)
    for (const [peerId, s] of this.status) if (s !== 'left') this.host.channel(peerId)?.sendFrame(frame)
  }
}
