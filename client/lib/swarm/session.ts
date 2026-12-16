// ============================================================================
// BROADCAST SESSION
//
// Runs mesh broadcasts for one member of a session, without React. The
// session page feeds it signaling messages (handleSignal), open peer
// channels (addPeer/removePeer) and DataChannel messages (handleMessage),
// and renders the BroadcastView it emits.
//
// One broadcast at a time, enforced by the signaling server's lock:
// - Sending: startBroadcast() claims the lock; on GRANTED a SendRun goes to
//   every peer connected at that moment. When they are all done (or gone) the
//   lock is released.
// - Receiving: a MANIFEST from a peer starts a ReceiveRun (everyone receives
//   automatically; decline() leaves). The run ends when the lock is released,
//   unless the broadcaster left first: then the receivers finish among
//   themselves (see receiveRun.ts) and a new broadcast's MANIFEST is
//   answered with LEAVE until they are done.
// - A peer whose channel opens mid-broadcast joins it: the broadcaster sends
//   it the MANIFEST, receivers their BITFIELD.
//
// Frames for a transfer we don't know yet are buffered and replayed when its
// MANIFEST arrives: another receiver's BITFIELD can beat the broadcaster's
// MANIFEST, since they travel on different channels.
// Wire format: docs/specs/protocol.md.
// ============================================================================

import { createChunkStore } from '../chunkStore'
import type { ChunkStore, ChunkStoreMeta, ExportHandle } from '../chunkStore/types'
import type { ClientMessage, DataChannelControlMessage, ServerMessage } from '../types'
import type { SwarmChannel } from './channel'
import { MAX_FILE_SIZE, MAX_NAME_LENGTH } from '../transferConstants'
import { decodeSwarmMessage, readManifest, type SwarmMessage } from './protocol'
import { ReceiveRun, type ReceivePhase } from './receiveRun'
import { newStats, RUN_DEFAULTS, type BroadcastStats, type GroupStats, type MemberProgress, type RunHost, type RunTuning } from './runHost'
import { SendRun } from './sendRun'
import { sha256 } from './verifier'

/** Frames buffered while no transfer is running. */
const MAX_EARLY = 1024

export type { GroupStats, MemberProgress }

const NO_GROUP: GroupStats = { rate: 0, minCopies: null }

export type SendView = {
  role: 'send'
  phase: 'claiming' | 'sending' | 'sent' | 'cancelled' | 'failed'
  fileName: string
  size: number
  /** 0–1: mean share of the file the receivers hold. */
  progress: number
  receivers: number
  done: number
  /** Receivers that declined, failed or disconnected. */
  left: number
  /** Each receiver's progress. */
  members: MemberProgress[]
  group: GroupStats
  error: string | null
}

export type ReceiveView = {
  role: 'receive'
  phase: ReceivePhase
  fileName: string
  size: number
  progress: number
  senderId: string
  /** Peers in the swarm, the broadcaster included while it is here. */
  peers: number
  /** The broadcaster left; finishing with the other receivers. */
  orphaned: boolean
  /** Still exchanging chunks with the swarm (others may fetch from us). */
  serving: boolean
  /** Orphaned, and some missing chunk is held by nobody still here: it can't finish. */
  stalled: boolean
  /** The other members of our swarm (the broadcaster as `sending`), and those who left it. */
  members: MemberProgress[]
  group: GroupStats
  saved: boolean
  saving: boolean
  /** A save location was picked before the file was complete: it is written there once it is. */
  saveChosen: boolean
  saveError: string | null
  /** The memory fallback holds a large file. */
  memoryWarning: boolean
  /** The file only just fits in the browser's storage quota. */
  lowSpaceWarning: boolean
  error: string | null
}

export interface BroadcastView {
  selfId: string | null
  /** Who holds the broadcast lock. */
  lockHolder: string | null
  /** Our last claim was denied: the holder at that time. */
  denied: string | null
  /** Peers we disconnected for sending chunks that failed their hash check (this session). */
  removed: string[]
  /** A finished file we hadn't saved, discarded when the current broadcast arrived. */
  discarded: string | null
  transfer: SendView | ReceiveView | null
}

export interface BroadcastSessionOptions {
  /** Sends BROADCAST_CLAIM / BROADCAST_RELEASE to the signaling server. */
  sendSignal: (msg: ClientMessage) => void
  createStore?: (meta: ChunkStoreMeta) => Promise<ChunkStore>
  /** True when there's no save picker: export as a download on completion. */
  autoDownload?: boolean
  /** Close the connection to a peer that sent too many bad chunks. */
  dropPeer?: (peerId: string, reason: string) => void
  sha256?: (bytes: Uint8Array) => Promise<Uint8Array>
  now?: () => number
  random?: () => number
  /** Calls `fn` every `ms` until the returned function is called (default setInterval). */
  every?: (ms: number, fn: () => void) => () => void
  tuning?: Partial<RunTuning>
  /** A claim with no answer by then fails (default 10 s): the server may be unreachable. */
  claimTimeoutMs?: number
}

const CLAIM_TIMEOUT_MS = 10_000

function every(ms: number, fn: () => void): () => void {
  const id = setInterval(fn, ms)
  return () => clearInterval(id)
}

type Run = SendRun | ReceiveRun

export class BroadcastSession {
  private selfId: string | null = null
  private lockHolder: string | null = null
  private denied: string | null = null
  private readonly channels = new Map<string, { channel: SwarmChannel; off: () => void }>()
  private run: Run | null = null
  /** A file waiting for the lock, or a send that failed before it started. */
  private pending: { file: File; phase: 'claiming' | 'failed'; error: string | null } | null = null
  private early: { from: string; msg: SwarmMessage }[] = []
  private claimTimer: ReturnType<typeof setTimeout> | null = null
  private readonly listeners = new Set<(view: BroadcastView) => void>()
  private destroyed = false
  private readonly removed: string[] = []
  private discarded: string | null = null
  /** Counters for the current or last transfer. */
  stats: BroadcastStats | null = null

  constructor(private readonly opts: BroadcastSessionOptions) {}

  // --- Inputs -----------------------------------------------------------------

  handleSignal(msg: ServerMessage) {
    if (this.destroyed) return
    switch (msg.type) {
      case 'JOINED':
        this.selfId = msg.peerId
        this.lockHolder = msg.broadcastHolder
        break
      case 'BROADCAST_GRANTED':
        this.onGranted()
        break
      case 'BROADCAST_DENIED':
        if (this.pending?.phase !== 'claiming') return
        this.pending = null
        this.denied = msg.holder
        break
      case 'BROADCAST_STATE':
        this.lockHolder = msg.holder
        if (msg.holder === null) this.denied = null
        // A receiver finishing without its broadcaster ignores the lock.
        if (this.run instanceof ReceiveRun && this.run.serving && !this.run.orphaned && msg.holder !== this.run.senderId) {
          this.run.end()
        }
        break
      default:
        return
    }
    this.emit()
  }

  /** A peer's channel opened. */
  addPeer(peerId: string, channel: SwarmChannel) {
    if (this.destroyed) return
    this.channels.get(peerId)?.off()
    this.channels.set(peerId, { channel, off: channel.onDrain(() => this.run?.pump()) })
    const run = this.run
    if (run instanceof SendRun) run.addReceiver(peerId)
    else run?.peerConnected(peerId)
    this.emit()
  }

  /** A peer left, or its channel closed. */
  removePeer(peerId: string) {
    const entry = this.channels.get(peerId)
    if (!entry) return
    entry.off()
    this.channels.delete(peerId)
    this.early = this.early.filter((e) => e.from !== peerId)
    if (this.run?.serving) this.run.peerGone(peerId)
    this.emit()
  }

  handleMessage(from: string, msg: DataChannelControlMessage | ArrayBuffer) {
    if (this.destroyed) return
    if (msg instanceof ArrayBuffer) {
      let decoded: SwarmMessage
      try {
        decoded = decodeSwarmMessage(msg)
      } catch {
        return
      }
      const run = this.run
      if (run?.serving) {
        if (decoded.transferId === run.transferId) run.handleFrame(from, decoded)
      } else if (this.early.length < MAX_EARLY) {
        this.early.push({ from, msg: decoded })
      }
      return
    }
    if (typeof msg !== 'object' || msg === null) return
    if (msg.type === 'MANIFEST') {
      this.onManifest(from, msg)
    } else if (msg.type === 'LEAVE' && this.run?.serving && this.run.transferId === msg.transferId) {
      if (this.run instanceof ReceiveRun) this.run.peerLeft(from, msg.reason)
      else this.run.peerGone(from)
    }
  }

  // --- Actions ----------------------------------------------------------------

  /** Broadcast `file` to every connected peer. Claims the lock first. */
  startBroadcast(file: File) {
    if (this.destroyed || this.pending?.phase === 'claiming') return
    if (this.run instanceof SendRun && this.run.serving) return
    // Still finishing a broadcast whose sender left: others may need our chunks.
    if (this.run instanceof ReceiveRun && this.run.serving && this.run.orphaned) return
    // A MANIFEST can arrive before the BROADCAST_STATE naming its sender.
    const holder = this.lockHolder ?? (this.run?.serving ? (this.run as ReceiveRun).senderId : null)
    if (holder !== null && holder !== this.selfId) {
      this.denied = holder
      this.emit()
      return
    }
    // Receivers would drop a MANIFEST for it (readManifest): say so up front.
    const unsendable = file.size > MAX_FILE_SIZE ? `Files over ${MAX_FILE_SIZE / 1024 ** 3} GB can't be broadcast`
      : file.name.length > MAX_NAME_LENGTH ? `The file name is longer than ${MAX_NAME_LENGTH} characters`
        : null
    if (unsendable) {
      this.pending = { file, phase: 'failed', error: unsendable }
      this.denied = null
      this.emit()
      return
    }
    const pending = { file, phase: 'claiming' as const, error: null }
    this.pending = pending
    this.denied = null
    this.opts.sendSignal({ type: 'BROADCAST_CLAIM' })
    // Signaling may be down: don't wait for the answer forever. A grant that
    // comes later finds no claim and is given back (onGranted).
    if (this.claimTimer) clearTimeout(this.claimTimer)
    this.claimTimer = setTimeout(() => {
      this.claimTimer = null
      if (this.destroyed || this.pending !== pending) return
      this.pending = { file, phase: 'failed', error: "Couldn't reach the server to start the broadcast. Try again." }
      this.emit()
    }, this.opts.claimTimeoutMs ?? CLAIM_TIMEOUT_MS)
    this.emit()
  }

  /** We are sending a broadcast (and so hold the lock). */
  isBroadcasting(): boolean {
    return this.run instanceof SendRun && this.run.serving
  }

  /** Stop our broadcast (or our pending claim). */
  cancel() {
    if (this.pending?.phase === 'claiming') {
      this.pending = null
    } else if (this.run instanceof SendRun && this.run.serving) {
      this.run.cancel()
      this.opts.sendSignal({ type: 'BROADCAST_RELEASE' })
    } else {
      return
    }
    this.emit()
  }

  /** Stop receiving the current broadcast. */
  decline() {
    if (this.run instanceof ReceiveRun) this.run.decline()
  }

  /** Where to save the file being received (picked from a click handler). */
  setSaveHandle(handle: ExportHandle) {
    if (this.run instanceof ReceiveRun) this.run.setSaveHandle(handle)
  }

  onChange(cb: (view: BroadcastView) => void): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  getView(): BroadcastView {
    return {
      selfId: this.selfId, lockHolder: this.lockHolder, denied: this.denied,
      removed: [...this.removed], discarded: this.discarded, transfer: this.transferView(),
    }
  }

  /**
   * Leaving the session: stop everything and release any store. A running
   * broadcast's lock is not released here: the server frees it when our
   * socket closes, after PEER_LEFT, so receivers see that the broadcaster
   * left (and may finish without it) rather than a finished broadcast.
   */
  destroy() {
    if (this.destroyed) return
    this.run?.destroy()
    this.destroyed = true
    if (this.claimTimer) clearTimeout(this.claimTimer)
    for (const { off } of this.channels.values()) off()
    this.channels.clear()
    this.listeners.clear()
  }

  // --- Internals --------------------------------------------------------------

  private onGranted() {
    const pending = this.pending
    if (pending?.phase !== 'claiming') {
      // Cancelled while claiming (or a stray grant): give the lock back.
      if (!(this.run instanceof SendRun && this.run.serving)) this.opts.sendSignal({ type: 'BROADCAST_RELEASE' })
      return
    }
    const receivers = [...this.channels.keys()]
    if (receivers.length === 0) {
      this.pending = { ...pending, phase: 'failed', error: 'Nobody is connected to send to' }
      this.opts.sendSignal({ type: 'BROADCAST_RELEASE' })
      return
    }
    const host = this.host(this.selfId ?? '')
    let run: SendRun
    try {
      run = new SendRun(pending.file, receivers, host, () => this.opts.sendSignal({ type: 'BROADCAST_RELEASE' }))
    } catch (err) {
      this.pending = { ...pending, phase: 'failed', error: `Couldn't start the broadcast: ${(err as Error).message}` }
      this.opts.sendSignal({ type: 'BROADCAST_RELEASE' })
      return
    }
    this.pending = null
    this.run?.destroy()
    this.early = []
    host.stats.transferId = run.transferId
    this.stats = host.stats
    this.run = run
    run.start()
  }

  private onManifest(from: string, raw: unknown) {
    if (from === this.selfId) return
    const manifest = readManifest(raw)
    if (typeof manifest === 'string') {
      console.warn(`[BROADCAST] Dropping a MANIFEST from ${from}: ${manifest}`)
      return
    }
    if (this.run?.serving) {
      // One broadcast at a time. Finishing one whose sender left (the lock is
      // free), we tell the new broadcaster not to wait for us.
      if (this.run instanceof ReceiveRun && this.run.orphaned) {
        this.channels.get(from)?.channel.sendControl({ type: 'LEAVE', transferId: manifest.transferId })
      }
      return
    }
    if (this.lockHolder !== null && this.lockHolder !== from) return

    // Build the run before touching the current one: if the manifest still
    // trips something, it is dropped and nothing else changes.
    const host = this.host(from)
    let run: ReceiveRun
    try {
      run = new ReceiveRun(manifest, from, host)
    } catch (err) {
      console.warn(`[BROADCAST] Dropping a MANIFEST from ${from}:`, err)
      return
    }
    host.stats.transferId = manifest.transferId
    const prev = this.run
    this.discarded = prev instanceof ReceiveRun && prev.phase === 'complete' && !prev.saved ? prev.manifest.name : null
    prev?.destroy()
    this.stats = host.stats
    this.run = run
    const early = this.early
    this.early = []
    for (const e of early) if (e.msg.transferId === manifest.transferId) run.handleFrame(e.from, e.msg)
    void run.init()
    this.emit()
  }

  private host(senderId: string): RunHost {
    const stats = newStats('', senderId)
    const host: RunHost = {
      selfId: this.selfId ?? '',
      channel: (peerId) => this.channels.get(peerId)?.channel,
      connectedPeers: () => [...this.channels.keys()],
      now: this.opts.now ?? (() => performance.now()),
      random: this.opts.random ?? Math.random,
      sha256: this.opts.sha256 ?? sha256,
      createStore: this.opts.createStore ?? createChunkStore,
      every: this.opts.every ?? every,
      dropPeer: (peerId, reason) => {
        if (!this.removed.includes(peerId)) this.removed.push(peerId)
        this.opts.dropPeer?.(peerId, reason)
      },
      autoDownload: this.opts.autoDownload ?? true,
      tuning: { ...RUN_DEFAULTS, ...this.opts.tuning },
      stats,
      changed: () => this.emit(),
    }
    return host
  }

  private transferView(): SendView | ReceiveView | null {
    const p = this.pending
    if (p) {
      return {
        role: 'send', phase: p.phase, fileName: p.file.name, size: p.file.size,
        progress: 0, receivers: 0, done: 0, left: 0, members: [], group: NO_GROUP, error: p.error,
      }
    }
    const run = this.run
    if (!run) return null
    if (run instanceof SendRun) {
      return {
        role: 'send', phase: run.phase, fileName: run.manifest.name, size: run.manifest.size,
        progress: run.progress, ...run.counts, members: run.members, group: run.group, error: run.error,
      }
    }
    return {
      role: 'receive', phase: run.phase, fileName: run.manifest.name, size: run.manifest.size,
      progress: run.progress, senderId: run.senderId, peers: run.peerCount, orphaned: run.orphaned, serving: run.serving,
      stalled: run.stalled, members: run.members, group: run.group,
      saved: run.saved, saving: run.saving, saveChosen: run.saveChosen, saveError: run.saveError,
      memoryWarning: run.memoryWarning, lowSpaceWarning: run.lowSpaceWarning, error: run.error,
    }
  }

  private emit() {
    if (this.destroyed) return
    const view = this.getView()
    for (const cb of this.listeners) cb(view)
  }
}
