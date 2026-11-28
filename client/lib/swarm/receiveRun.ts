// ============================================================================
// RECEIVE RUN (a receiver's side of one broadcast)
//
// Starts on a MANIFEST from the broadcaster: creates the ChunkStore, then
// sends its BITFIELD to every connected peer. A peer joins this run's swarm
// when its BITFIELD for the transfer arrives (the broadcaster is in from the
// start). From then on:
//
// - Scheduler decides what to REQUEST, re-run after every event.
// - Each PIECE is hashed and checked by ChunkVerifier against the
//   broadcaster's HASHES before it is stored, announced (HAVE) or served.
//   A corrupt chunk is dropped and asked of another peer.
// - Uploader/PieceServer answer other receivers' REQUESTs from the store.
// - When every chunk is in: DONE to everyone, then export (a download right
//   away, or to the handle the user picks). The run keeps serving until the
//   broadcast ends (the lock is released), then releases the store once it
//   has been exported.
//
// LEAVE (decline, or a storage failure) tells every peer to drop us.
// ============================================================================

import { Bitfield } from '../chunkStore/bitfield'
import type { ChunkStore, ExportHandle, ExportTarget } from '../chunkStore/types'
import { RemotePeerState } from './peerState'
import { PieceServer } from './pieceServer'
import { encodeSwarmMessage, validateSwarmMessage, type SwarmManifest, type SwarmMessage } from './protocol'
import { countSent, type RunHost } from './runHost'
import { Scheduler } from './scheduler'
import { Uploader } from './uploader'
import { ChunkVerifier } from './verifier'

export type ReceivePhase =
  /** Creating the store. */
  | 'preparing'
  | 'receiving'
  /** Every chunk is in (and still served until the broadcast ends). */
  | 'complete'
  /** The broadcast ended (cancelled, or the sender left) before the file was complete. */
  | 'ended'
  | 'declined'
  /** Storage failed. */
  | 'failed'

/** Messages queued while the store is being created. */
const MAX_QUEUED = 4096

export class ReceiveRun {
  readonly role = 'receive' as const
  phase: ReceivePhase = 'preparing'
  error: string | null = null
  saved = false
  saving = false
  saveError: string | null = null

  private store: ChunkStore | null = null
  private broadcastOver = false
  private released = false
  private saveHandle: ExportHandle | null = null
  private readonly have: Bitfield
  private readonly peers = new Map<string, RemotePeerState>()
  private readonly gone = new Set<string>()
  private readonly inFlight = new Set<number>()
  private queue: [string, SwarmMessage][] | null = []
  private readonly verifier: ChunkVerifier
  private readonly scheduler: Scheduler
  private readonly uploader: Uploader
  private readonly server: PieceServer

  constructor(
    readonly manifest: SwarmManifest,
    readonly senderId: string,
    private readonly host: RunHost,
  ) {
    const { chunkCount, chunkSize, transferId } = manifest
    this.have = new Bitfield(chunkCount)
    this.verifier = new ChunkVerifier({ chunkCount, senderId })
    this.scheduler = new Scheduler(this.have, { chunkCount, chunkSize, senderId, random: host.random })
    this.uploader = new Uploader({ chunkCount, has: (i) => this.have.has(i), isBroadcaster: false })
    this.server = new PieceServer({
      transferId,
      meta: manifest,
      uploader: this.uploader,
      channel: (peerId) => host.channel(peerId),
      read: (index) => this.store!.get(index),
      onSent: (peerId, _index, bytes) => countSent(host.stats, peerId, bytes),
      onReject: () => host.stats.rejectsSent++,
    })
    this.addPeer(senderId)
  }

  get transferId(): string {
    return this.manifest.transferId
  }

  /** Still exchanging messages for this transfer. */
  get serving(): boolean {
    return !this.broadcastOver && (this.phase === 'preparing' || this.phase === 'receiving' || this.phase === 'complete')
  }

  get progress(): number {
    const { chunkCount } = this.manifest
    return chunkCount === 0 ? (this.phase === 'preparing' ? 0 : 1) : this.have.count / chunkCount
  }

  /** Peers in this run's swarm, the broadcaster included. */
  get peerCount(): number {
    return this.peers.size
  }

  get memoryWarning(): boolean {
    return this.store?.largeFileWarning ?? false
  }

  /** Creates the store, announces our BITFIELD and processes what queued meanwhile. */
  async init() {
    let store: ChunkStore
    try {
      store = await this.host.createStore(this.manifest)
    } catch (err) {
      this.fail(`could not create storage: ${(err as Error).message}`)
      return
    }
    if (!this.serving) {
      // Declined or ended while the store was being created.
      void store.abort()
      return
    }
    this.store = store
    this.phase = 'receiving'
    const bitfield = encodeSwarmMessage({ type: 'BITFIELD', transferId: this.transferId, bits: this.have.toBytes() })
    for (const peerId of this.host.connectedPeers()) this.host.channel(peerId)?.sendFrame(bitfield)

    const queued = this.queue ?? []
    this.queue = null
    for (const [from, msg] of queued) this.handleFrame(from, msg)
    if (this.have.isComplete()) this.complete()
    else this.schedule()
    this.host.changed()
  }

  handleFrame(from: string, msg: SwarmMessage) {
    if (!this.serving || this.gone.has(from)) return
    if (this.queue) {
      if (this.queue.length < MAX_QUEUED) this.queue.push([from, msg])
      return
    }
    const drop = validateSwarmMessage(msg, from, { manifest: this.manifest, senderId: this.senderId })
    if (drop) {
      console.warn(`[SWARM] Dropped a message from ${from}: ${drop}`)
      return
    }
    if (!this.peers.has(from)) {
      // A receiver joins our swarm with its BITFIELD; it sends nothing before that.
      if (msg.type !== 'BITFIELD') return
      this.addPeer(from)
    }

    try {
      switch (msg.type) {
        case 'BITFIELD':
          this.scheduler.applyBitfield(from, msg.bits)
          break
        case 'HAVE':
          this.scheduler.applyHave(from, msg.index)
          break
        case 'DONE':
          this.scheduler.applyDone(from)
          break
        case 'HASHES':
          for (const v of this.verifier.addHashes(from, msg.start, msg.hashes)) {
            if (v.ok) void this.accept(v.from, v.index, v.payload)
            else this.corrupt(v.from, v.index)
          }
          break
        case 'REJECT':
          this.scheduler.onRejected(from, msg.index)
          break
        case 'REQUEST':
          this.server.onRequest(from, msg.index)
          return
        case 'CANCEL':
          this.server.onCancel(from, msg.index)
          return
        case 'PIECE':
          void this.onPiece(from, msg.index, msg.payload)
          return
      }
    } catch (err) {
      console.warn(`[SWARM] Bad ${msg.type} from ${from}:`, err)
      return
    }
    this.schedule()
    this.host.changed()
  }

  /** `peerId` sent LEAVE or its channel closed. */
  peerGone(peerId: string) {
    if (!this.serving) return
    if (peerId === this.senderId) {
      // 2.6: the broadcast ends with its sender (2.7 lets the others finish).
      this.end()
      return
    }
    this.gone.add(peerId)
    if (!this.peers.delete(peerId)) return
    this.scheduler.removePeer(peerId)
    this.uploader.removePeer(peerId)
    this.schedule()
    this.host.changed()
  }

  pump() {
    this.server.pump()
  }

  /** The broadcast is over (lock released): stop serving, release what we can. */
  end() {
    if (!this.serving) return
    this.broadcastOver = true
    this.server.stop()
    this.queue = null
    if (this.phase === 'complete') {
      if (this.saved) this.release()
    } else {
      this.phase = 'ended'
      this.release()
    }
    this.host.changed()
  }

  /** The user doesn't want this file. */
  decline() {
    if (this.phase !== 'preparing' && this.phase !== 'receiving') return
    this.leave('declined')
  }

  /** Where to save the file; it is exported once complete (now, if it already is). */
  setSaveHandle(handle: ExportHandle) {
    this.saveHandle = handle
    this.saveError = null
    this.maybeExport()
    this.host.changed()
  }

  /** Leaving the session: stop and release the store, saved or not. */
  destroy() {
    this.broadcastOver = true
    this.server.stop()
    this.queue = null
    this.release()
  }

  // ---------------------------------------------------------------------------

  private addPeer(peerId: string) {
    const state = new RemotePeerState(peerId, this.manifest.chunkCount)
    this.peers.set(peerId, state)
    this.scheduler.addPeer(state)
    this.uploader.addPeer(state)
  }

  private async onPiece(from: string, index: number, payload: Uint8Array) {
    if (this.have.has(index) || this.inFlight.has(index)) {
      // An endgame duplicate. If the first copy is still being checked, our
      // request to `from` is answered without a verdict.
      if (!this.have.has(index)) this.scheduler.onDropped(from, index)
      return
    }
    this.inFlight.add(index)
    const digest = await this.host.sha256(payload)
    if (!this.serving) return
    switch (this.verifier.check(from, index, payload, digest)) {
      case 'ok':
        await this.accept(from, index, payload)
        break
      case 'corrupt':
        this.corrupt(from, index)
        break
      case 'dropped':
        this.inFlight.delete(index)
        this.scheduler.onDropped(from, index)
        this.schedule()
        break
      case 'held':
        // Stays in flight until its HASHES arrive.
        break
    }
  }

  private async accept(from: string, index: number, payload: Uint8Array) {
    try {
      await this.store!.put(index, payload)
    } catch (err) {
      if (this.serving) this.fail(`could not store chunk ${index}: ${(err as Error).message}`)
      return
    }
    this.inFlight.delete(index)
    if (!this.serving || this.phase !== 'receiving') return
    this.have.set(index)
    const { stats } = this.host
    stats.piecesReceived[from] = (stats.piecesReceived[from] ?? 0) + 1

    const now = this.host.now()
    for (const c of this.scheduler.onReceived(from, index, payload.byteLength, now)) this.sendIndex('CANCEL', c.peerId, index)
    for (const peerId of this.peers.keys()) this.sendIndex('HAVE', peerId, index)
    if (this.have.isComplete()) this.complete()
    else this.schedule()
    this.host.changed()
  }

  private corrupt(from: string, index: number) {
    this.inFlight.delete(index)
    this.host.stats.corrupt++
    console.warn(`[SWARM] Chunk ${index} from ${from} failed its hash check`)
    this.scheduler.onCorrupt(from, index)
    this.schedule()
  }

  private schedule() {
    if (!this.serving || this.phase !== 'receiving') return
    for (const a of this.scheduler.schedule(this.host.now(), (i) => this.verifier.hasHash(i))) {
      this.sendIndex(a.type, a.peerId, a.index)
    }
  }

  private sendIndex(type: 'REQUEST' | 'CANCEL' | 'HAVE', peerId: string, index: number) {
    this.host.channel(peerId)?.sendFrame(encodeSwarmMessage({ type, transferId: this.transferId, index }))
  }

  private complete() {
    this.phase = 'complete'
    const done = encodeSwarmMessage({ type: 'DONE', transferId: this.transferId })
    for (const peerId of this.peers.keys()) this.host.channel(peerId)?.sendFrame(done)
    this.maybeExport()
  }

  private maybeExport() {
    if (this.phase !== 'complete' || this.saving || this.saved || this.released || !this.store) return
    let target: ExportTarget
    if (this.saveHandle) target = { kind: 'handle', handle: this.saveHandle }
    else if (this.host.autoDownload) target = { kind: 'download' }
    else return // waiting for the user to pick where to save
    this.saving = true
    this.store
      .export(target)
      .then(
        () => {
          this.saved = true
        },
        (err) => {
          console.error('[SWARM] Export failed:', err)
          this.saveError = (err as Error).message
          this.saveHandle = null
        },
      )
      .finally(() => {
        this.saving = false
        if (this.saved && this.broadcastOver) this.release()
        this.host.changed()
      })
  }

  private leave(phase: 'declined' | 'failed') {
    const leave = { type: 'LEAVE', transferId: this.transferId } as const
    for (const peerId of this.host.connectedPeers()) this.host.channel(peerId)?.sendControl(leave)
    this.phase = phase
    this.broadcastOver = true
    this.server.stop()
    this.queue = null
    this.release()
    this.host.changed()
  }

  private fail(message: string) {
    console.error('[SWARM] Receiving failed:', message)
    this.error = message
    this.leave('failed')
  }

  private release() {
    if (this.released) return
    this.released = true
    void this.store?.abort()
  }
}
