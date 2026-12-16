// ============================================================================
// RECEIVE RUN (a receiver's side of one broadcast)
//
// Starts on a MANIFEST from the broadcaster: creates the ChunkStore, then
// sends its BITFIELD to every connected peer (and later to every peer whose
// channel opens). A peer joins this run's swarm when its BITFIELD for the
// transfer arrives (the broadcaster is in from the start); if we hold chunks
// it hasn't seen announced, we answer with our own BITFIELD. From then on:
//
// - Scheduler decides what to REQUEST, re-run after every event and on a
//   tick that also cancels requests that timed out.
// - Each PIECE is hashed and checked by ChunkVerifier against the
//   broadcaster's HASHES before it is stored, announced (HAVE) or served.
//   A corrupt chunk is dropped and asked of another peer; a peer that sends
//   maxCorrupt of them is dropped from the swarm and disconnected.
// - Uploader/PieceServer answer other receivers' REQUESTs from the store.
// - When every chunk is in: DONE to everyone, then export (a download right
//   away, or to the handle the user picks). The run keeps serving until the
//   broadcast ends, then releases the store once it has been exported.
//
// The broadcast ends when the lock is released, or on LEAVE from the
// broadcaster (it cancelled). If the broadcaster's channel closes instead
// (it left), the run carries on with the other receivers ("orphaned"): it
// ignores the lock from then on, ends once it and every swarm peer are
// complete, and gives up (LEAVE, with an error) if some missing chunk has had
// no holder for settleMs.
//
// LEAVE (decline, a storage failure, or giving up) tells every peer to drop us.
// ============================================================================

import { Bitfield } from '../chunkStore/bitfield'
import { InsufficientSpaceError } from '../chunkStore/space'
import { expectedChunkLength, type ChunkStore, type ExportHandle, type ExportTarget } from '../chunkStore/types'
import { RemotePeerState } from './peerState'
import { PieceServer } from './pieceServer'
import { encodeSwarmMessage, validateSwarmMessage, type SwarmManifest, type SwarmMessage } from './protocol'
import { RateMeter } from './rate'
import { countSent, MIN_COPIES_EVERY_MS, type GroupStats, type MemberProgress, type RunHost } from './runHost'
import { Scheduler } from './scheduler'
import { Uploader } from './uploader'
import { ChunkVerifier } from './verifier'

export type ReceivePhase =
  /** Creating the store. */
  | 'preparing'
  | 'receiving'
  /** Every chunk is in (and still served until the broadcast ends). */
  | 'complete'
  /** The broadcast ended (cancelled, or the sender left too early) before the file was complete. */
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
  /** The broadcaster left; we are finishing with the other receivers. */
  orphaned = false

  private store: ChunkStore | null = null
  private broadcastOver = false
  private released = false
  private saveHandle: ExportHandle | null = null
  private readonly have: Bitfield
  private readonly peers = new Map<string, RemotePeerState>()
  private readonly gone = new Set<string>()
  /** Peers that left our swarm, and the share of the file they held. */
  private readonly leftAt = new Map<string, number>()
  /** Chunks the swarm gains: ours, and those in other receivers' HAVEs. */
  private readonly rate = new RateMeter()
  private minCopies: { at: number; value: number | null } | null = null
  private readonly inFlight = new Set<number>()
  /** peerId → how many chunks we held when we last sent it our BITFIELD. */
  private readonly bitfieldSent = new Map<string, number>()
  private queue: [string, SwarmMessage][] | null = []
  private stopTick: (() => void) | null = null
  /** Orphaned: since when some missing chunk has had no holder. */
  private lostSince: number | undefined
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
    this.scheduler = new Scheduler(this.have, {
      ...host.tuning.scheduler, chunkCount, chunkSize, senderId, random: host.random,
    })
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

  /** Peers in this run's swarm, the broadcaster included while it is here. */
  get peerCount(): number {
    return this.peers.size
  }

  /** Without the broadcaster: some missing chunk is held by nobody still here. */
  get stalled(): boolean {
    return this.lostSince !== undefined
  }

  /** The other members of our swarm, and those who left it. */
  get members(): MemberProgress[] {
    const out: MemberProgress[] = []
    for (const [peerId, state] of this.peers) {
      if (peerId === this.senderId) out.push({ peerId, progress: 1, status: 'sending' })
      else out.push({ peerId, progress: this.share(state), status: state.isComplete() ? 'done' : 'receiving' })
    }
    for (const [peerId, progress] of this.leftAt) out.push({ peerId, progress, status: 'left' })
    return out
  }

  get group(): GroupStats {
    const now = this.host.now()
    if (!this.minCopies || now - this.minCopies.at >= MIN_COPIES_EVERY_MS) {
      const receivers = [...this.peers].filter(([peerId]) => peerId !== this.senderId).map(([, s]) => s)
      let value: number | null = this.manifest.chunkCount === 0 ? null : Infinity
      for (let i = 0; i < this.manifest.chunkCount && value !== 0; i++) {
        let n = this.have.has(i) ? 1 : 0
        for (const s of receivers) if (s.has(i)) n++
        value = Math.min(value!, n)
      }
      this.minCopies = { at: now, value }
    }
    return { rate: this.rate.rate(now), minCopies: this.minCopies.value }
  }

  get memoryWarning(): boolean {
    return this.store?.largeFileWarning ?? false
  }

  get lowSpaceWarning(): boolean {
    return this.store?.lowSpaceWarning ?? false
  }

  /** Creates the store, announces our BITFIELD and processes what queued meanwhile. */
  async init() {
    let store: ChunkStore
    try {
      store = await this.host.createStore(this.manifest)
    } catch (err) {
      this.fail(err instanceof InsufficientSpaceError ? err.message : `could not create storage: ${(err as Error).message}`)
      return
    }
    if (!this.serving) {
      // Declined or ended while the store was being created.
      void store.abort()
      return
    }
    this.store = store
    this.phase = 'receiving'
    for (const peerId of this.host.connectedPeers()) this.sendBitfield(peerId)
    this.stopTick = this.host.every(this.host.tuning.tickMs, () => this.tick())

    const queued = this.queue ?? []
    this.queue = null
    for (const [from, msg] of queued) this.handleFrame(from, msg)
    if (this.have.isComplete()) this.complete()
    else this.schedule()
    this.checkOrphaned()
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
      // It may have missed HAVEs we sent before it was in our swarm.
      if (this.bitfieldSent.get(from) !== this.have.count) this.sendBitfield(from)
    }

    try {
      switch (msg.type) {
        case 'BITFIELD':
          this.scheduler.applyBitfield(from, msg.bits)
          break
        case 'HAVE':
          if (this.scheduler.applyHave(from, msg.index) && from !== this.senderId) {
            this.rate.add(expectedChunkLength(this.manifest, msg.index), this.host.now())
          }
          break
        case 'DONE':
          this.scheduler.applyDone(from)
          this.checkOrphaned()
          if (!this.serving) return
          break
        case 'HASHES':
          for (const v of this.verifier.addHashes(from, msg.start, msg.hashes)) {
            if (v.ok) void this.accept(v.from, v.index, v.payload)
            else this.corrupt(v.from, v.index)
          }
          break
        case 'REJECT':
          this.scheduler.onRejected(from, msg.index, this.host.now())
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

  /** A peer's channel opened while we run: offer it our BITFIELD. */
  peerConnected(peerId: string) {
    // Before init, init sends it. Without the broadcaster nobody can verify
    // for a newcomer, so it is turned away (it never gets a MANIFEST).
    if (!this.serving || this.queue || this.orphaned || this.gone.has(peerId)) return
    this.sendBitfield(peerId)
  }

  /**
   * LEAVE from `peerId`. From the broadcaster it means the broadcast is over:
   * cancelled, or (reason 'file-unreadable') its file couldn't be read.
   */
  peerLeft(peerId: string, reason?: unknown) {
    if (peerId !== this.senderId) {
      this.peerGone(peerId)
      return
    }
    if (reason === 'file-unreadable' && this.serving && this.phase !== 'complete') {
      this.error = "The sender's copy of the file can no longer be read (it may have been moved, changed or deleted), so the broadcast stopped"
    }
    this.end()
  }

  /** `peerId`'s channel closed (or it sent LEAVE). */
  peerGone(peerId: string) {
    if (!this.serving) return
    if (peerId === this.senderId && !this.orphaned) {
      console.warn('[SWARM] The broadcaster left; finishing with the other receivers')
      this.orphaned = true
    }
    if (!this.removeFromSwarm(peerId)) return
    this.schedule()
    this.checkOrphaned()
    this.host.changed()
  }

  pump() {
    this.server.pump()
  }

  /** The broadcast is over: stop serving, release what we can. */
  end() {
    if (!this.serving) return
    this.stop()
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

  /** A save location was picked and the file isn't written there yet. */
  get saveChosen(): boolean {
    return this.saveHandle !== null && !this.saved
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
    this.stop()
    this.release()
  }

  // ---------------------------------------------------------------------------

  private addPeer(peerId: string) {
    const state = new RemotePeerState(peerId, this.manifest.chunkCount)
    this.peers.set(peerId, state)
    this.scheduler.addPeer(state)
    this.uploader.addPeer(state)
  }

  /** Forgets `peerId` for the rest of the run. Returns false if it wasn't in the swarm. */
  private removeFromSwarm(peerId: string): boolean {
    this.gone.add(peerId)
    this.bitfieldSent.delete(peerId)
    const state = this.peers.get(peerId)
    if (!state) return false
    this.peers.delete(peerId)
    this.leftAt.set(peerId, peerId === this.senderId ? 1 : this.share(state))
    this.scheduler.removePeer(peerId)
    this.uploader.removePeer(peerId)
    return true
  }

  private share(state: RemotePeerState): number {
    const { chunkCount } = this.manifest
    return chunkCount === 0 || state.isComplete() ? 1 : state.haveCount / chunkCount
  }

  private sendBitfield(peerId: string) {
    const ch = this.host.channel(peerId)
    if (!ch) return
    ch.sendFrame(encodeSwarmMessage({ type: 'BITFIELD', transferId: this.transferId, bits: this.have.toBytes() }))
    this.bitfieldSent.set(peerId, this.have.count)
  }

  private tick() {
    if (!this.serving) return
    if (this.phase === 'receiving') {
      const cancels = this.scheduler.expire(this.host.now())
      for (const c of cancels) this.sendIndex('CANCEL', c.peerId, c.index)
      this.host.stats.timeouts += cancels.length
      this.schedule()
    }
    this.checkOrphaned()
  }

  /** Without the broadcaster: end once everyone is complete, or give up when chunks are lost. */
  private checkOrphaned() {
    if (!this.orphaned || !this.serving) return
    if (this.phase === 'complete') {
      for (const state of this.peers.values()) if (!state.isComplete()) return
      this.end()
      return
    }
    if (this.phase !== 'receiving') return
    const lost = this.scheduler.unrecoverable((i) => this.verifier.hasHash(i))
    const now = this.host.now()
    if (lost === 0) {
      this.lostSince = undefined
    } else if (this.lostSince === undefined) {
      this.lostSince = now
    } else if (now - this.lostSince >= this.host.tuning.settleMs) {
      const { chunkCount, chunkSize } = this.manifest
      this.error =
        `The sender left before every chunk reached the group: ${lost} of ${chunkCount} chunks ` +
        `(${formatMB(lost * chunkSize)}) aren't held by anyone still here, so the file can't be finished`
      console.warn(`[SWARM] ${this.error}`)
      this.leave('ended')
    }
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
    this.rate.add(payload.byteLength, now)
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
    const limit = this.scheduler.onCorrupt(from, index)
    if (limit && from !== this.senderId && this.peers.has(from)) {
      // The broadcaster's own chunks define the hashes; only receivers are dropped.
      console.warn(`[SWARM] Dropping ${from}: too many bad chunks`)
      this.host.stats.droppedPeers.push(from)
      this.removeFromSwarm(from)
      this.host.dropPeer(from, 'sent chunks that failed their hash check')
      this.host.changed()
    }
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
    this.checkOrphaned()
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

  private leave(phase: 'declined' | 'failed' | 'ended') {
    const leave = { type: 'LEAVE', transferId: this.transferId } as const
    for (const peerId of this.host.connectedPeers()) this.host.channel(peerId)?.sendControl(leave)
    this.phase = phase
    this.stop()
    this.release()
    this.host.changed()
  }

  private fail(message: string) {
    console.error('[SWARM] Receiving failed:', message)
    this.error = message
    this.leave('failed')
  }

  /** Stop exchanging messages for this transfer. */
  private stop() {
    this.broadcastOver = true
    this.server.stop()
    this.queue = null
    this.stopTick?.()
    this.stopTick = null
  }

  private release() {
    if (this.released) return
    this.released = true
    void this.store?.abort()
  }
}

function formatMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
