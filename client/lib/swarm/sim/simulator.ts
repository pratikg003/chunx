// ============================================================================
// BROADCAST SIMULATOR (tests only)
//
// Runs one broadcaster and n receivers in memory on a simulated clock, with
// the real Scheduler, Uploader and RemotePeerState. No bytes move: a PIECE
// carries only its length (and a flag if a tampering node changed it), and
// hash checks are modelled by which HASHES a receiver has seen.
//
// Network model, per node: an uplink at uploadBps that serves its channels
// round-robin, one message at a time; a one-way latency; and a FIFO downlink
// at downloadBps. Each directed channel stays in order. A channel's
// bufferedAmount is the bytes queued on it that haven't left the uplink, so
// the Uploader's pause threshold applies as it would on a real DataChannel.
//
// Churn (roadmap 2.7): nodes can leave (by time, by their own progress, or
// once every chunk exists somewhere among the receivers), join late, change
// speed, or tamper with the chunks they pass on. Receivers apply the same
// rules as ReceiveRun: request timeouts on a tick, dropping a peer after
// maxCorrupt bad chunks, and (once the broadcaster has gone) giving up when
// some chunk has been unrecoverable for settleMs.
//
// Everything is driven by a (time, seq) event heap and seeded RNGs, so a
// given seed always gives the same run.
// ============================================================================

import { Bitfield } from '../../chunkStore/bitfield'
import { HEADER_SIZE } from '../../frame'
import { BUFFER_RESUME_THRESHOLD, CHUNK_SIZE } from '../../transferConstants'
import { RemotePeerState } from '../peerState'
import { HASH_BYTES } from '../protocol'
import { createRng } from '../random'
import { Scheduler, type SchedulerTuning } from '../scheduler'
import { Uploader } from '../uploader'

export interface NodeSpec {
  /** Bytes per second. */
  uploadBps: number
  downloadBps: number
  /** One-way latency between this node and any other (the two are averaged). */
  latencyMs: number
}

/**
 * When an event fires: at a time; when the node reaches a share of the file
 * (for the broadcaster: the share of chunks it has sent at least once); or
 * once every chunk is held by at least one receiver.
 */
export type SimTrigger = { ms: number } | { progress: number } | 'covered'

export type SimEvent =
  /** Node `remove` ('sender', 'r0', 'j0', …) disconnects. */
  | { remove: string; at: SimTrigger }
  /** A new receiver (j0, j1, … in order) connects to every node still here. */
  | { join: NodeSpec | true; at: { ms: number } }
  /**
   * Node `node`'s network spec changes, or it stops (or resumes) answering
   * REQUESTs while staying connected, like a peer whose reads hang.
   */
  | { node: string; spec?: Partial<NodeSpec>; serving?: boolean; at: { ms: number } }

export interface SimOptions {
  seed: number
  chunkCount: number
  chunkSize?: number
  receivers: number
  sender?: NodeSpec
  /** Same spec for every receiver, or one per receiver index. */
  receiver?: NodeSpec | ((index: number) => NodeSpec)
  /** Chunks per HASHES run the broadcaster sends. */
  hashRun?: number
  events?: SimEvent[]
  /** Receivers (by id) that corrupt every chunk they pass on. */
  tamper?: string[]
  /** How often receivers run their timeouts. */
  tickMs?: number
  /** Without the broadcaster: give up once a chunk has been unrecoverable this long. */
  settleMs?: number
  maxTimeMs?: number
  scheduler?: Partial<SchedulerTuning>
}

export interface SimResult {
  /** Every receiver still connected holds every chunk, and none gave up. */
  finished: boolean
  /** When the last connected receiver finished (or the time the run stopped). */
  timeMs: number
  /** Per receiver id that finished. */
  finishMs: Record<string, number>
  /** Receivers that gave up after the broadcaster left: id → chunks nobody could give them. */
  failed: Record<string, number>
  /** "victim dropped tamperer" for every connection closed over bad chunks. */
  dropped: string[]
  /** Late joiners that arrived after the broadcaster left. */
  turnedAway: string[]
  /** PIECE payload bytes each node uploaded. */
  pieceBytes: Record<string, number>
  /** Broadcaster's PIECE bytes / file size. */
  senderUploadRatio: number
  requests: number
  cancels: number
  rejects: number
  /** Requests cancelled because they timed out. */
  timeouts: number
  /** Requests for a (peer, chunk) pair that had been asked before (after a REJECT, timeout or drop). */
  reasks: number
  /** PIECEs that failed their hash check. */
  corrupt: number
  /** PIECEs that arrived for a chunk the receiver already had. */
  duplicatePieces: number
  /** Invariant breaks. Empty in a correct run. */
  violations: string[]
}

export const SENDER_ID = 'sender'

const DEFAULT_SPEC: NodeSpec = { uploadBps: 10_000_000, downloadBps: 10_000_000, latencyMs: 25 }

type Msg =
  | { type: 'BITFIELD'; bits: Uint8Array }
  | { type: 'DONE' }
  | { type: 'HAVE' | 'REQUEST' | 'CANCEL' | 'REJECT'; index: number }
  | { type: 'PIECE'; index: number; length: number; corrupt: boolean }
  | { type: 'HASHES'; start: number; count: number }

function msgBytes(msg: Msg): number {
  switch (msg.type) {
    case 'BITFIELD':
      return HEADER_SIZE + msg.bits.byteLength
    case 'PIECE':
      return HEADER_SIZE + msg.length
    case 'HASHES':
      return HEADER_SIZE + msg.count * HASH_BYTES
    default:
      return HEADER_SIZE
  }
}

// --- Event heap -------------------------------------------------------------

interface Event {
  at: number
  seq: number
  run: () => void
}

class EventQueue {
  private heap: Event[] = []
  private seq = 0
  now = 0

  push(at: number, run: () => void) {
    const ev = { at, seq: this.seq++, run }
    const h = this.heap
    h.push(ev)
    let i = h.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (!before(h[i], h[p])) break
      ;[h[i], h[p]] = [h[p], h[i]]
      i = p
    }
  }

  pop(): Event | undefined {
    const h = this.heap
    if (h.length === 0) return undefined
    const top = h[0]
    const last = h.pop()!
    if (h.length > 0) {
      h[0] = last
      let i = 0
      for (;;) {
        const l = 2 * i + 1
        const r = l + 1
        let m = i
        if (l < h.length && before(h[l], h[m])) m = l
        if (r < h.length && before(h[r], h[m])) m = r
        if (m === i) break
        ;[h[i], h[m]] = [h[m], h[i]]
        i = m
      }
    }
    this.now = top.at
    return top
  }
}

function before(a: Event, b: Event): boolean {
  return a.at < b.at || (a.at === b.at && a.seq < b.seq)
}

// --- Nodes ------------------------------------------------------------------

interface Channel {
  queue: Msg[]
  buffered: number
}

class SimNode {
  readonly have: Bitfield
  /** Chunks whose hash this node holds. */
  readonly hashes: Bitfield
  readonly peers = new Map<string, RemotePeerState>()
  readonly uploader: Uploader
  readonly scheduler: Scheduler | null
  readonly channels = new Map<string, Channel>()
  private rr: string[] = []
  private rrCursor = 0
  private uplinkBusy = false
  downlinkFreeAt = 0
  alive = true
  /** False: REQUESTs queue up and are never answered. */
  serving = true
  finishedAt: number | undefined
  /** Gave up after the broadcaster left: chunks nobody could give us. */
  failed: number | undefined
  pieceBytes = 0
  /** Receiver: peerId → chunks ever requested of it. */
  private readonly askedOf = new Map<string, Set<number>>()
  /** Receiver: peerId → requests to it not yet answered or cancelled. */
  private readonly openAsks = new Map<string, Set<number>>()
  /** Receiver: peerId → chunks it sent us corrupted. */
  private readonly corruptFrom = new Map<string, Set<number>>()
  /** Receiver: the broadcaster has gone. */
  private orphaned = false
  private lostSince: number | undefined
  /** Broadcaster: HASHES runs already sent. */
  readonly hashRunsSent: Bitfield | null
  /** Broadcaster: chunks sent at least once. */
  readonly seeded: Bitfield | null

  constructor(
    readonly id: string,
    public spec: NodeSpec,
    readonly isSender: boolean,
    readonly tamper: boolean,
    private readonly sim: Simulation,
    random: () => number,
  ) {
    const { chunkCount, chunkSize } = sim
    this.have = new Bitfield(chunkCount)
    this.hashes = new Bitfield(chunkCount)
    if (isSender) {
      this.have.fill()
      this.hashes.fill()
    }
    this.hashRunsSent = isSender ? new Bitfield(Math.ceil(chunkCount / sim.hashRun)) : null
    this.seeded = isSender ? new Bitfield(chunkCount) : null
    this.uploader = new Uploader({ chunkCount, has: (i) => this.have.has(i), isBroadcaster: isSender })
    this.scheduler = isSender
      ? null
      : new Scheduler(this.have, { chunkCount, chunkSize, senderId: SENDER_ID, random, ...sim.schedulerOptions })
  }

  get done(): boolean {
    return this.finishedAt !== undefined || this.failed !== undefined
  }

  connect(peerId: string) {
    const state = new RemotePeerState(peerId, this.sim.chunkCount)
    this.peers.set(peerId, state)
    this.channels.set(peerId, { queue: [], buffered: 0 })
    this.rr.push(peerId)
    this.uploader.addPeer(state)
    this.scheduler?.addPeer(state)
    this.askedOf.set(peerId, new Set())
    this.openAsks.set(peerId, new Set())
    this.corruptFrom.set(peerId, new Set())
  }

  disconnect(peerId: string) {
    if (!this.peers.delete(peerId)) return
    this.channels.delete(peerId)
    const at = this.rr.indexOf(peerId)
    this.rr.splice(at, 1)
    if (at < this.rrCursor) this.rrCursor--
    if (this.rrCursor >= this.rr.length) this.rrCursor = 0
    this.uploader.removePeer(peerId)
    this.scheduler?.removePeer(peerId)
    this.openAsks.delete(peerId)
    if (peerId === SENDER_ID) this.orphaned = true
    this.runScheduler()
    this.pump()
  }

  /** Sends our bitfield to `peerId`, or to every peer. */
  announce(peerId?: string) {
    const to = peerId === undefined ? [...this.peers.keys()] : [peerId]
    for (const p of to) this.send(p, { type: 'BITFIELD', bits: this.have.toBytes() })
  }

  /** Receiver: starts the timeout tick. */
  startTicking() {
    const tick = () => {
      if (!this.alive || this.done) return
      this.tick()
      this.sim.events.push(this.sim.events.now + this.sim.tickMs, tick)
    }
    this.sim.events.push(this.sim.events.now + this.sim.tickMs, tick)
  }

  private tick() {
    const now = this.sim.events.now
    for (const c of this.scheduler!.expire(now)) {
      this.sim.stats.timeouts++
      this.sim.stats.cancels++
      this.openAsks.get(c.peerId)?.delete(c.index)
      this.send(c.peerId, { type: 'CANCEL', index: c.index })
    }
    this.runScheduler()
    if (!this.orphaned) return
    const lost = this.scheduler!.unrecoverable((i) => this.hashes.has(i))
    if (lost === 0) {
      this.lostSince = undefined
    } else if (this.lostSince === undefined) {
      this.lostSince = now
    } else if (now - this.lostSince >= this.sim.settleMs) {
      // ReceiveRun sends LEAVE and stops; the others drop us.
      this.failed = lost
      this.sim.remove(this.id)
    }
  }

  // --- Uplink ---------------------------------------------------------------

  send(to: string, msg: Msg) {
    const ch = this.channels.get(to)
    if (!ch || !this.alive) return
    ch.queue.push(msg)
    ch.buffered += msgBytes(msg)
    if (!this.uplinkBusy) this.transmitNext()
  }

  private transmitNext() {
    const n = this.rr.length
    for (let step = 0; step < n; step++) {
      const at = (this.rrCursor + step) % n
      const to = this.rr[at]
      const ch = this.channels.get(to)!
      if (ch.queue.length === 0) continue
      this.rrCursor = (at + 1) % n
      const msg = ch.queue.shift()!
      const bytes = msgBytes(msg)
      this.uplinkBusy = true
      this.sim.events.push(this.sim.events.now + (bytes * 1000) / this.spec.uploadBps, () => {
        this.uplinkBusy = false
        if (!this.alive) return
        const still = this.channels.get(to)
        if (still === ch) {
          const was = ch.buffered
          ch.buffered -= bytes
          this.sim.deliver(this, to, msg, bytes)
          if (was >= BUFFER_RESUME_THRESHOLD && ch.buffered < BUFFER_RESUME_THRESHOLD) this.pump()
        }
        this.transmitNext()
      })
      return
    }
  }

  // --- Uploading ------------------------------------------------------------

  /** Sends whatever the Uploader allows now. */
  pump() {
    if (!this.alive || !this.serving) return
    for (;;) {
      const action = this.uploader.next((peerId) => this.channels.get(peerId)?.buffered ?? Infinity)
      if (!action) return
      if (action.type === 'REJECT') {
        this.sim.stats.rejects++
        this.send(action.peerId, { type: 'REJECT', index: action.index })
        continue
      }
      if (this.isSender) {
        this.ensureHashes(action.index)
        if (this.seeded!.set(action.index)) this.sim.progressed(this)
      }
      const length = this.sim.chunkLength(action.index)
      this.pieceBytes += length
      this.send(action.peerId, { type: 'PIECE', index: action.index, length, corrupt: this.tamper })
    }
  }

  /** Broadcaster: a run's HASHES go to every receiver before any of its chunks. */
  private ensureHashes(index: number) {
    const run = Math.floor(index / this.sim.hashRun)
    if (!this.hashRunsSent!.set(run)) return
    for (const peerId of this.peers.keys()) this.sendHashes(peerId, run)
  }

  /** Broadcaster: HASHES for run `run`. */
  sendHashes(peerId: string, run: number) {
    const start = run * this.sim.hashRun
    const count = Math.min(this.sim.hashRun, this.sim.chunkCount - start)
    this.send(peerId, { type: 'HASHES', start, count })
  }

  // --- Requesting -----------------------------------------------------------

  runScheduler() {
    if (!this.scheduler || !this.alive || this.have.isComplete()) return
    const now = this.sim.events.now
    for (const action of this.scheduler.schedule(now, (i) => this.hashes.has(i))) {
      if (action.type === 'REQUEST') {
        this.sim.stats.requests++
        const open = this.openAsks.get(action.peerId)!
        if (open.has(action.index)) {
          this.sim.violations.push(`${this.id} asked ${action.peerId} again for chunk ${action.index} while a request was open`)
        }
        if (this.corruptFrom.get(action.peerId)!.has(action.index)) {
          this.sim.violations.push(`${this.id} asked ${action.peerId} again for chunk ${action.index} it had corrupted`)
        }
        const asked = this.askedOf.get(action.peerId)!
        if (asked.has(action.index)) this.sim.stats.reasks++
        asked.add(action.index)
        open.add(action.index)
      } else {
        this.sim.stats.cancels++
        this.openAsks.get(action.peerId)?.delete(action.index)
      }
      this.send(action.peerId, { type: action.type, index: action.index })
    }
  }

  // --- Receiving ------------------------------------------------------------

  receive(from: string, msg: Msg) {
    if (!this.alive || !this.peers.has(from)) return
    const now = this.sim.events.now
    switch (msg.type) {
      case 'REQUEST':
        if (this.uploader.onRequest(from, msg.index) === 'reject') {
          this.sim.stats.rejects++
          this.send(from, { type: 'REJECT', index: msg.index })
        }
        this.pump()
        return
      case 'CANCEL':
        this.uploader.onCancel(from, msg.index)
        return
    }
    if (!this.scheduler) {
      // The broadcaster only tracks what peers hold; it never requests.
      const state = this.peers.get(from)!
      if (msg.type === 'HAVE') state.applyHave(msg.index)
      else if (msg.type === 'DONE') state.applyDone()
      else if (msg.type === 'BITFIELD') state.applyBitfield(msg.bits)
      return
    }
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
        if (from !== SENDER_ID) {
          this.sim.violations.push(`${this.id} got HASHES from ${from}`)
          return
        }
        for (let i = msg.start; i < msg.start + msg.count; i++) this.hashes.set(i)
        break
      case 'REJECT':
        this.openAsks.get(from)?.delete(msg.index)
        this.scheduler.onRejected(from, msg.index, now)
        break
      case 'PIECE':
        this.openAsks.get(from)?.delete(msg.index)
        if (!this.onPiece(from, msg, now)) return
        break
    }
    this.runScheduler()
  }

  /** Returns false if `from` was dropped. */
  private onPiece(from: string, msg: Extract<Msg, { type: 'PIECE' }>, now: number): boolean {
    const { index, length } = msg
    if (this.have.has(index)) {
      this.sim.stats.duplicatePieces++
      this.peers.get(from)!.recordReceived(length, now)
      return true
    }
    if (!this.hashes.has(index)) {
      // The verifier would hold it; the scheduler's hash gating should prevent this.
      this.sim.violations.push(`${this.id} got chunk ${index} from ${from} before its hash`)
    }
    if (msg.corrupt) {
      this.sim.stats.corrupt++
      this.corruptFrom.get(from)!.add(index)
      if (this.scheduler!.onCorrupt(from, index)) {
        this.sim.dropped.push(`${this.id} dropped ${from}`)
        this.sim.disconnectPair(this.id, from)
        return false
      }
      return true
    }
    this.have.set(index)
    this.sim.held(index)
    for (const cancel of this.scheduler!.onReceived(from, index, length, now)) {
      this.sim.stats.cancels++
      this.openAsks.get(cancel.peerId)?.delete(index)
      this.send(cancel.peerId, { type: 'CANCEL', index })
    }
    for (const [peerId, state] of this.peers) {
      if (state.hasRequest(index)) this.sim.violations.push(`${this.id} still has a request to ${peerId} for ${index}`)
    }
    for (const peerId of this.peers.keys()) this.send(peerId, { type: 'HAVE', index })
    if (this.have.isComplete()) {
      this.finishedAt = now
      for (const peerId of this.peers.keys()) this.send(peerId, { type: 'DONE' })
    }
    this.sim.progressed(this)
    return true
  }
}

// --- Simulation ---------------------------------------------------------------

interface PendingTrigger {
  node: string
  at: { progress: number } | 'covered'
  fire: () => void
}

class Simulation {
  readonly events = new EventQueue()
  readonly chunkCount: number
  readonly chunkSize: number
  readonly size: number
  readonly hashRun: number
  readonly tickMs: number
  readonly settleMs: number
  readonly schedulerOptions: SimOptions['scheduler']
  readonly nodes = new Map<string, SimNode>()
  readonly violations: string[] = []
  readonly dropped: string[] = []
  readonly turnedAway: string[] = []
  readonly stats = { requests: 0, cancels: 0, rejects: 0, timeouts: 0, reasks: 0, corrupt: 0, duplicatePieces: 0 }
  /** Receivers holding each chunk (ever), for the 'covered' trigger. */
  private readonly copies: Uint8Array
  private covered = 0
  private triggers: PendingTrigger[] = []
  private joined = 0
  private seedRng: () => () => number = () => Math.random

  constructor(readonly opts: SimOptions) {
    this.chunkCount = opts.chunkCount
    this.chunkSize = opts.chunkSize ?? CHUNK_SIZE
    this.size = this.chunkCount * this.chunkSize
    this.hashRun = opts.hashRun ?? 64
    this.tickMs = opts.tickMs ?? 250
    this.settleMs = opts.settleMs ?? 3000
    this.schedulerOptions = opts.scheduler
    this.copies = new Uint8Array(this.chunkCount)
  }

  chunkLength(index: number): number {
    return Math.min(this.chunkSize, this.size - index * this.chunkSize)
  }

  deliver(from: SimNode, to: string, msg: Msg, bytes: number) {
    const dest = this.nodes.get(to)
    if (!dest || !dest.alive) return
    const arrive = this.events.now + (from.spec.latencyMs + dest.spec.latencyMs) / 2
    this.events.push(arrive, () => {
      const start = Math.max(this.events.now, dest.downlinkFreeAt)
      const done = start + (bytes * 1000) / dest.spec.downloadBps
      dest.downlinkFreeAt = done
      this.events.push(done, () => dest.receive(from.id, msg))
    })
  }

  remove(id: string) {
    const node = this.nodes.get(id)
    if (!node || !node.alive) return
    node.alive = false
    for (const other of this.nodes.values()) if (other.alive) other.disconnect(id)
  }

  /** `a` closes its connection to `b` (both sides see it). */
  disconnectPair(a: string, b: string) {
    this.nodes.get(a)?.disconnect(b)
    this.nodes.get(b)?.disconnect(a)
  }

  /** A receiver stored chunk `index`. */
  held(index: number) {
    if (this.copies[index]++ === 0) this.covered++
  }

  /** `node`'s progress changed: fire any trigger that is now due. */
  progressed(node: SimNode) {
    if (this.triggers.length === 0) return
    const share = node.isSender
      ? node.seeded!.count / Math.max(1, this.chunkCount)
      : node.have.count / Math.max(1, this.chunkCount)
    const due = this.triggers.filter((t) =>
      t.at === 'covered' ? this.covered >= this.chunkCount : t.node === node.id && share >= t.at.progress,
    )
    if (due.length === 0) return
    this.triggers = this.triggers.filter((t) => !due.includes(t))
    // Not inside the current handler: the node may be mid-update.
    for (const t of due) this.events.push(this.events.now, t.fire)
  }

  private addNode(id: string, spec: NodeSpec, isSender: boolean) {
    const node = new SimNode(id, spec, isSender, this.opts.tamper?.includes(id) ?? false, this, this.seedRng())
    this.nodes.set(id, node)
    return node
  }

  /** A late joiner: connects to everyone still here, if the broadcaster is. */
  private join(spec: NodeSpec) {
    const id = `j${this.joined++}`
    const sender = this.nodes.get(SENDER_ID)!
    if (!sender.alive) {
      // No trusted source of hashes: nobody sends it a MANIFEST.
      this.turnedAway.push(id)
      return
    }
    const node = this.addNode(id, spec, false)
    const others = [...this.nodes.values()].filter((n) => n.alive && n !== node)
    for (const other of others) {
      other.connect(id)
      node.connect(other.id)
    }
    // SendRun.addReceiver: MANIFEST, full BITFIELD, every HASHES run so far.
    sender.announce(id)
    for (let run = 0; run < sender.hashRunsSent!.size; run++) if (sender.hashRunsSent!.has(run)) sender.sendHashes(id, run)
    // ReceiveRun.peerConnected on the others, and the newcomer's init.
    for (const other of others) if (!other.isSender) other.announce(id)
    node.announce()
    node.startTicking()
  }

  private schedule(ev: SimEvent) {
    const fire = () => {
      if ('remove' in ev) this.remove(ev.remove)
      else if ('join' in ev) this.join(ev.join === true ? this.receiverSpec(-1) : ev.join)
      else {
        const node = this.nodes.get(ev.node)
        if (!node) return
        node.spec = { ...node.spec, ...ev.spec }
        if (ev.serving !== undefined) {
          node.serving = ev.serving
          node.pump()
        }
      }
    }
    const at = ev.at
    if (at !== 'covered' && 'ms' in at) this.events.push(at.ms, fire)
    else this.triggers.push({ node: 'remove' in ev ? ev.remove : '', at, fire })
  }

  private receiverSpec(i: number): NodeSpec {
    const { receiver } = this.opts
    return typeof receiver === 'function' ? receiver(i) : (receiver ?? DEFAULT_SPEC)
  }

  run(): SimResult {
    const { opts } = this
    const master = createRng(opts.seed)
    this.seedRng = () => createRng(Math.floor(master() * 2 ** 32))

    const ids = [SENDER_ID]
    this.addNode(SENDER_ID, opts.sender ?? DEFAULT_SPEC, true)
    for (let i = 0; i < opts.receivers; i++) {
      const id = `r${i}`
      ids.push(id)
      this.addNode(id, this.receiverSpec(i), false)
    }
    for (const a of ids) for (const b of ids) if (a !== b) this.nodes.get(a)!.connect(b)
    for (const node of this.nodes.values()) {
      node.announce()
      if (node.isSender) continue
      if (node.have.isComplete()) node.finishedAt = 0 // an empty file
      else node.startTicking()
    }
    for (const ev of opts.events ?? []) this.schedule(ev)

    const maxTimeMs = opts.maxTimeMs ?? 600_000
    const receivers = () => [...this.nodes.values()].filter((n) => !n.isSender)
    const pendingJoins = () => (opts.events ?? []).filter((e) => 'join' in e).length > this.joined
    const allDone = () => !pendingJoins() && receivers().every((n) => !n.alive || n.done)

    let ev: Event | undefined
    while (!allDone() && (ev = this.events.pop()) && ev.at <= maxTimeMs) ev.run()

    const finishMs: Record<string, number> = {}
    const failed: Record<string, number> = {}
    const pieceBytes: Record<string, number> = {}
    for (const node of this.nodes.values()) {
      pieceBytes[node.id] = node.pieceBytes
      if (node.finishedAt !== undefined) finishMs[node.id] = node.finishedAt
      if (node.failed !== undefined) failed[node.id] = node.failed
    }
    const live = receivers().filter((n) => n.alive)
    const finished = allDone() && Object.keys(failed).length === 0
    return {
      finished,
      timeMs: finished ? Math.max(0, ...live.map((n) => n.finishedAt!)) : this.events.now,
      finishMs,
      failed,
      dropped: this.dropped,
      turnedAway: this.turnedAway,
      pieceBytes,
      senderUploadRatio: this.size === 0 ? 0 : this.nodes.get(SENDER_ID)!.pieceBytes / this.size,
      ...this.stats,
      violations: this.violations,
    }
  }
}

export function runSimulation(opts: SimOptions): SimResult {
  return new Simulation(opts).run()
}
