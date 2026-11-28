// ============================================================================
// BROADCAST SIMULATOR (tests only)
//
// Runs one broadcaster and n receivers in memory on a simulated clock, with
// the real Scheduler, Uploader and RemotePeerState. No bytes move: a PIECE
// carries only its length, and hash checks are modelled by which HASHES a
// receiver has seen.
//
// Network model, per node: an uplink at uploadBps that serves its channels
// round-robin, one message at a time; a one-way latency; and a FIFO downlink
// at downloadBps. Each directed channel stays in order. A channel's
// bufferedAmount is the bytes queued on it that haven't left the uplink, so
// the Uploader's pause threshold applies as it would on a real DataChannel.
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
import { Scheduler, type SchedulerOptions } from '../scheduler'
import { Uploader } from '../uploader'

export interface NodeSpec {
  /** Bytes per second. */
  uploadBps: number
  downloadBps: number
  /** One-way latency between this node and any other (the two are averaged). */
  latencyMs: number
}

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
  /** Disconnect receiver `receiver` (0-based) at `atMs`. */
  remove?: { receiver: number; atMs: number }
  maxTimeMs?: number
  scheduler?: Partial<Pick<SchedulerOptions, 'minPipeline' | 'maxPipeline' | 'pipelineMs' | 'randomFirst'>>
}

export interface SimResult {
  /** Every receiver still connected holds every chunk. */
  finished: boolean
  /** When the last connected receiver finished (or the time the run stopped). */
  timeMs: number
  /** Per receiver id that finished. */
  finishMs: Record<string, number>
  /** PIECE payload bytes each node uploaded. */
  pieceBytes: Record<string, number>
  /** Broadcaster's PIECE bytes / file size. */
  senderUploadRatio: number
  requests: number
  cancels: number
  rejects: number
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
  | { type: 'PIECE'; index: number; length: number }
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
  finishedAt: number | undefined
  pieceBytes = 0
  /** Receiver: peerId → chunks ever requested of it (for the never-twice check). */
  readonly askedOf = new Map<string, Set<number>>()
  /** Broadcaster: HASHES runs already sent. */
  private hashRunsSent: Bitfield | null

  constructor(
    readonly id: string,
    readonly spec: NodeSpec,
    readonly isSender: boolean,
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
    this.uploader = new Uploader({ chunkCount, has: (i) => this.have.has(i), isBroadcaster: isSender })
    this.scheduler = isSender
      ? null
      : new Scheduler(this.have, { chunkCount, chunkSize, senderId: SENDER_ID, random, ...sim.schedulerOptions })
  }

  connect(peerId: string) {
    const state = new RemotePeerState(peerId, this.sim.chunkCount)
    this.peers.set(peerId, state)
    this.channels.set(peerId, { queue: [], buffered: 0 })
    this.rr.push(peerId)
    this.uploader.addPeer(state)
    this.scheduler?.addPeer(state)
    this.askedOf.set(peerId, new Set())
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
    this.runScheduler()
    this.pump()
  }

  /** Sends our bitfield to every peer, as on joining. */
  announce() {
    for (const peerId of this.peers.keys()) this.send(peerId, { type: 'BITFIELD', bits: this.have.toBytes() })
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
    if (!this.alive) return
    for (;;) {
      const action = this.uploader.next((peerId) => this.channels.get(peerId)?.buffered ?? Infinity)
      if (!action) return
      if (action.type === 'REJECT') {
        this.sim.stats.rejects++
        this.send(action.peerId, { type: 'REJECT', index: action.index })
        continue
      }
      if (this.isSender) this.ensureHashes(action.index)
      const length = this.sim.chunkLength(action.index)
      this.pieceBytes += length
      this.send(action.peerId, { type: 'PIECE', index: action.index, length })
    }
  }

  /** Broadcaster: a run's HASHES go to every receiver before any of its chunks. */
  private ensureHashes(index: number) {
    const run = Math.floor(index / this.sim.hashRun)
    if (!this.hashRunsSent!.set(run)) return
    const start = run * this.sim.hashRun
    const count = Math.min(this.sim.hashRun, this.sim.chunkCount - start)
    for (const peerId of this.peers.keys()) this.send(peerId, { type: 'HASHES', start, count })
  }

  // --- Requesting -----------------------------------------------------------

  runScheduler() {
    if (!this.scheduler || !this.alive || this.have.isComplete()) return
    const now = this.sim.events.now
    for (const action of this.scheduler.schedule(now, (i) => this.hashes.has(i))) {
      if (action.type === 'REQUEST') {
        this.sim.stats.requests++
        const asked = this.askedOf.get(action.peerId)!
        if (asked.has(action.index) && !this.sim.churned) {
          this.sim.violations.push(`${this.id} asked ${action.peerId} twice for chunk ${action.index}`)
        }
        asked.add(action.index)
      } else {
        this.sim.stats.cancels++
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
        this.scheduler.onRejected(from, msg.index)
        break
      case 'PIECE':
        this.onPiece(from, msg.index, msg.length, now)
        break
    }
    this.runScheduler()
  }

  private onPiece(from: string, index: number, length: number, now: number) {
    if (this.have.has(index)) {
      this.sim.stats.duplicatePieces++
      this.peers.get(from)!.recordReceived(length, now)
      return
    }
    if (!this.hashes.has(index)) {
      // The verifier would hold it; the scheduler's hash gating should prevent this.
      this.sim.violations.push(`${this.id} got chunk ${index} from ${from} before its hash`)
    }
    this.have.set(index)
    for (const cancel of this.scheduler!.onReceived(from, index, length, now)) {
      this.sim.stats.cancels++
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
  }
}

// --- Simulation ---------------------------------------------------------------

class Simulation {
  readonly events = new EventQueue()
  readonly chunkCount: number
  readonly chunkSize: number
  readonly size: number
  readonly hashRun: number
  readonly schedulerOptions: SimOptions['scheduler']
  readonly nodes = new Map<string, SimNode>()
  readonly violations: string[] = []
  readonly stats = { requests: 0, cancels: 0, rejects: 0, duplicatePieces: 0 }
  churned = false

  constructor(readonly opts: SimOptions) {
    this.chunkCount = opts.chunkCount
    this.chunkSize = opts.chunkSize ?? CHUNK_SIZE
    this.size = this.chunkCount * this.chunkSize
    this.hashRun = opts.hashRun ?? 64
    this.schedulerOptions = opts.scheduler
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
    this.churned = true
    for (const other of this.nodes.values()) if (other.alive) other.disconnect(id)
  }

  run(): SimResult {
    const { opts } = this
    const master = createRng(opts.seed)
    const seedRng = () => createRng(Math.floor(master() * 2 ** 32))
    const receiverSpec = (i: number) =>
      typeof opts.receiver === 'function' ? opts.receiver(i) : (opts.receiver ?? DEFAULT_SPEC)

    const ids = [SENDER_ID]
    this.nodes.set(SENDER_ID, new SimNode(SENDER_ID, opts.sender ?? DEFAULT_SPEC, true, this, seedRng()))
    for (let i = 0; i < opts.receivers; i++) {
      const id = `r${i}`
      ids.push(id)
      this.nodes.set(id, new SimNode(id, receiverSpec(i), false, this, seedRng()))
    }
    for (const a of ids) for (const b of ids) if (a !== b) this.nodes.get(a)!.connect(b)
    for (const node of this.nodes.values()) {
      node.announce()
      if (!node.isSender && node.have.isComplete()) node.finishedAt = 0 // an empty file
    }

    if (opts.remove) {
      const id = `r${opts.remove.receiver}`
      this.events.push(opts.remove.atMs, () => this.remove(id))
    }

    const maxTimeMs = opts.maxTimeMs ?? 600_000
    const receivers = () => [...this.nodes.values()].filter((n) => !n.isSender && n.alive)
    const allDone = () => receivers().every((n) => n.finishedAt !== undefined)

    let ev: Event | undefined
    while (!allDone() && (ev = this.events.pop()) && ev.at <= maxTimeMs) ev.run()

    const finished = allDone()
    const finishMs: Record<string, number> = {}
    const pieceBytes: Record<string, number> = {}
    for (const node of this.nodes.values()) {
      pieceBytes[node.id] = node.pieceBytes
      if (node.finishedAt !== undefined) finishMs[node.id] = node.finishedAt
    }
    const live = receivers()
    return {
      finished,
      timeMs: finished ? Math.max(0, ...live.map((n) => n.finishedAt!)) : this.events.now,
      finishMs,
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
