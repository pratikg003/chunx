// ============================================================================
// SCHEDULER
//
// Decides which chunks a receiver requests, and from whom. Event-driven: the
// caller runs schedule() after every BITFIELD, HAVE, DONE, PIECE or REJECT,
// after a peer is added or removed, and on a regular tick (with expire()),
// and sends the actions it returns.
//
// - Rarest first: chunks held by the fewest connected peers go first, in
//   random order within a rarity level. Until we hold `randomFirst` chunks,
//   picks ignore rarity, so peers don't all start on the same chunks.
// - Window: picks come from the `windowChunks` chunks starting at the lowest
//   one we miss, so the store is written roughly front to back. A write far
//   past the end of what was written so far makes some filesystems (NTFS)
//   zero-fill the gap first: random picks across a multi-GB file stalled the
//   start for tens of seconds. Only when nothing in the window can be asked
//   does the rest of the file count.
// - Pipeline: each peer gets enough open requests to cover `pipelineMs` at
//   its measured throughput, at least minPipeline and at most maxPipeline
//   (or its cap, lowered by timeouts).
// - Peer choice: other receivers before the broadcaster (to keep its upload
//   low), then the lowest (open requests + 1) / throughput, ties at random.
// - Hashes: a chunk is asked of a non-broadcaster peer only once we hold its
//   hash (`canVerify`), so it can be checked the moment it arrives. The
//   broadcaster sends HASHES ahead of its own chunks on the same channel.
// - A (peer, chunk) pair is asked at most once while open or answered.
//   Exceptions: a chunk the verifier dropped (onDropped) may be asked again
//   at once; a REJECTed or timed-out pair after retryMs, or at once when any
//   peer leaves (the peer that got a seeded chunk may be the one that left).
// - Timeouts: expire() cancels requests a peer hasn't answered in time. The
//   limit scales with how fast that peer has been sending. A timeout halves
//   the peer's pipeline cap; each chunk it delivers raises the cap by one.
// - Bad chunks: onCorrupt() says when a peer has sent maxCorrupt of them,
//   so the caller can stop using it.
// - Endgame: once the chunks we still miss are no more than our open
//   requests, each is also asked of other holders. The first verified copy
//   cancels the rest (onReceived returns the CANCELs).
//
// Pure and synchronous; the caller passes the time in. The scheduler owns the
// RemotePeerStates it is given: what they hold must change only through
// applyBitfield/applyHave/applyDone, and requests only through this class.
// ============================================================================

import { randomInt } from './random'
import type { RemotePeerState } from './peerState'

/** The chunks we hold. A Bitfield fits. */
export interface ChunkSet {
  has(index: number): boolean
  readonly count: number
}

export interface SchedulerAction {
  type: 'REQUEST' | 'CANCEL'
  peerId: string
  index: number
}

export interface SchedulerTuning {
  minPipeline: number
  maxPipeline: number
  /** How much of a peer's throughput to keep requested ahead. */
  pipelineMs: number
  /** Pick at random, ignoring rarity, until we hold this many chunks. */
  randomFirst: number
  /** Chunks from the lowest missing one that picks come from (0: the whole file). */
  windowChunks: number
  /** Bad chunks from one peer before onCorrupt() says to stop using it. */
  maxCorrupt: number
  /** A REJECTed or timed-out pair may be asked again after this long. */
  retryMs: number
  /**
   * Request timeout: timeoutFactor × the time the peer's open requests
   * should take at its throughput, within [minTimeoutMs, maxTimeoutMs].
   */
  timeoutFactor: number
  minTimeoutMs: number
  maxTimeoutMs: number
  /** Request timeout for a peer that has sent us nothing recently. */
  initialTimeoutMs: number
}

export const SCHEDULER_DEFAULTS: SchedulerTuning = {
  minPipeline: 2,
  maxPipeline: 32,
  pipelineMs: 1000,
  randomFirst: 4,
  windowChunks: 1024,
  maxCorrupt: 3,
  retryMs: 2000,
  timeoutFactor: 4,
  minTimeoutMs: 3000,
  maxTimeoutMs: 30_000,
  initialTimeoutMs: 10_000,
}

export interface SchedulerOptions extends Partial<SchedulerTuning> {
  chunkCount: number
  chunkSize: number
  /** peerId of the broadcaster. */
  senderId: string
  /** Floats in [0, 1). Pass a seeded one (createRng) for deterministic runs. */
  random?: () => number
}

/** Per (peer, chunk) pair: never asked. */
const NEVER = 0
/** Requested: outstanding, answered, cancelled or corrupt. Never again. */
const ASKED = 1
/** REJECTed or timed out. Askable again after retryMs, or once a peer leaves. */
const RETRY = 2

interface Entry {
  state: RemotePeerState
  asked: Uint8Array
  /** When each RETRY pair becomes askable. */
  retryAt: Float64Array
  /** Pipeline cap, lowered by timeouts. */
  cap: number
}

/** A peer with room for more requests in this schedule() call. */
interface Slot {
  peerId: string
  entry: Entry
  isSender: boolean
  tput: number
  free: number
}

export class Scheduler {
  private readonly have: ChunkSet
  private readonly chunkCount: number
  private readonly chunkSize: number
  private readonly senderId: string
  private readonly random: () => number
  private readonly t: SchedulerTuning

  private readonly peers = new Map<string, Entry>()
  /** How many connected peers hold each chunk. */
  private readonly availability: Uint16Array
  /** How many of our requests for each chunk are outstanding. */
  private readonly requested: Uint16Array
  private outstanding = 0
  /** No chunk below this is missing (`have` only grows). */
  private low = 0
  /** RETRY pairs in the order they become askable (retryMs is fixed, so FIFO). */
  private retries: { peerId: string; index: number; at: number }[] = []
  private retryHead = 0

  constructor(have: ChunkSet, opts: SchedulerOptions) {
    this.have = have
    this.chunkCount = opts.chunkCount
    this.chunkSize = opts.chunkSize
    this.senderId = opts.senderId
    this.random = opts.random ?? Math.random
    const t = { ...SCHEDULER_DEFAULTS }
    for (const key of Object.keys(t) as (keyof SchedulerTuning)[]) {
      const v = opts[key]
      if (v !== undefined) t[key] = v
    }
    t.minPipeline = Math.max(1, t.minPipeline)
    t.maxPipeline = Math.max(t.minPipeline, t.maxPipeline)
    t.maxTimeoutMs = Math.max(t.minTimeoutMs, t.maxTimeoutMs)
    this.t = t
    this.availability = new Uint16Array(this.chunkCount)
    this.requested = new Uint16Array(this.chunkCount)
  }

  // --- Peers and what they hold ---------------------------------------------

  /** Adds a peer, counting whatever its state already holds. */
  addPeer(state: RemotePeerState) {
    if (this.peers.has(state.peerId)) return
    if (state.chunkCount !== this.chunkCount) throw new RangeError('peer state has another chunk count')
    this.peers.set(state.peerId, {
      state,
      asked: new Uint8Array(this.chunkCount),
      retryAt: new Float64Array(this.chunkCount),
      cap: this.t.maxPipeline,
    })
    for (let i = 0; i < this.chunkCount; i++) if (state.has(i)) this.availability[i]++
  }

  /**
   * Removes a peer. Returns the chunks we had requested from it, which are
   * now unrequested, and makes every other peer's REJECTed or timed-out
   * pairs askable at once.
   */
  removePeer(peerId: string): number[] {
    const entry = this.peers.get(peerId)
    if (!entry) return []
    this.peers.delete(peerId)
    const released = entry.state.clearRequests()
    for (const i of released) this.release(i)
    for (let i = 0; i < this.chunkCount; i++) if (entry.state.has(i)) this.availability[i]--
    for (const other of this.peers.values()) {
      const { asked } = other
      for (let i = 0; i < this.chunkCount; i++) if (asked[i] === RETRY) asked[i] = NEVER
    }
    return released
  }

  /** BITFIELD from a peer. Throws RangeError if malformed (nothing changes). */
  applyBitfield(peerId: string, bytes: Uint8Array) {
    const { state } = this.entry(peerId)
    const before = Array.from({ length: this.chunkCount }, (_, i) => state.has(i))
    state.applyBitfield(bytes)
    for (let i = 0; i < this.chunkCount; i++) {
      const now = state.has(i)
      if (now && !before[i]) this.availability[i]++
      else if (!now && before[i]) this.availability[i]--
    }
  }

  /** HAVE from a peer. Returns true if the chunk is new for them. */
  applyHave(peerId: string, index: number): boolean {
    const isNew = this.entry(peerId).state.applyHave(index)
    if (isNew) this.availability[index]++
    return isNew
  }

  /** DONE from a peer: it holds every chunk. */
  applyDone(peerId: string) {
    const { state } = this.entry(peerId)
    for (let i = 0; i < this.chunkCount; i++) if (!state.has(i)) this.availability[i]++
    state.applyDone()
  }

  // --- Deciding ---------------------------------------------------------------

  /** Our outstanding requests, across all peers. */
  get outstandingCount(): number {
    return this.outstanding
  }

  /** Outstanding requests for one chunk. */
  requestCount(index: number): number {
    return this.requested[index] ?? 0
  }

  /** Connected peers holding chunk `index`. */
  availabilityOf(index: number): number {
    return this.availability[index] ?? 0
  }

  get inEndgame(): boolean {
    const missing = this.chunkCount - this.have.count
    return missing > 0 && missing <= this.outstanding
  }

  /** How many open requests `peerId` should have, from its throughput and cap. */
  pipelineDepth(peerId: string, now: number): number {
    const entry = this.entry(peerId)
    return this.depthFor(entry, entry.state.throughput(now))
  }

  private depthFor(entry: Entry, throughput: number): number {
    const want = Math.ceil((throughput * this.t.pipelineMs) / 1000 / this.chunkSize)
    return Math.min(this.t.maxPipeline, Math.max(this.t.minPipeline, Math.min(entry.cap, want)))
  }

  /** How long a request to `peerId` may stay unanswered (see SchedulerTuning). */
  requestTimeout(peerId: string, now: number): number {
    return this.timeoutFor(this.entry(peerId), now)
  }

  private timeoutFor(entry: Entry, now: number): number {
    const tput = entry.state.throughput(now)
    if (tput <= 0) return this.t.initialTimeoutMs
    const expected = (entry.state.outstandingCount * this.chunkSize * 1000) / tput
    return Math.min(this.t.maxTimeoutMs, Math.max(this.t.minTimeoutMs, this.t.timeoutFactor * expected))
  }

  /**
   * Cancels every request that has waited longer than its peer's timeout.
   * Each such pair is askable again after retryMs (another holder is
   * usually asked first), and the peer's pipeline cap is halved. Returns
   * the CANCELs to send.
   */
  expire(now: number): SchedulerAction[] {
    const cancels: SchedulerAction[] = []
    for (const [peerId, entry] of this.peers) {
      if (entry.state.outstandingCount === 0) continue
      const expired = entry.state.expiredRequests(now, this.timeoutFor(entry, now))
      if (expired.length === 0) continue
      const depth = this.depthFor(entry, entry.state.throughput(now))
      for (const index of expired) {
        entry.state.cancelRequest(index)
        this.release(index)
        this.markRetry(peerId, entry, index, now)
        cancels.push({ type: 'CANCEL', peerId, index })
      }
      entry.cap = Math.max(this.t.minPipeline, Math.floor(depth / 2))
    }
    return cancels
  }

  /**
   * Missing chunks we can't get from anyone connected: nobody holds them,
   * or only receivers do and we lack the hash to check them. Zero while the
   * broadcaster is connected.
   */
  unrecoverable(canVerify: (index: number) => boolean): number {
    const sender = this.peers.get(this.senderId)?.state
    let n = 0
    for (let i = 0; i < this.chunkCount; i++) {
      if (this.have.has(i)) continue
      if (this.availability[i] === 0 || (!canVerify(i) && !sender?.has(i))) n++
    }
    return n
  }

  /**
   * Chooses new requests and records them on the peer states.
   * `canVerify(i)` says whether we already hold chunk i's hash.
   */
  schedule(now: number, canVerify: (index: number) => boolean): SchedulerAction[] {
    const actions: SchedulerAction[] = []
    this.releaseRetries(now)
    if (this.have.count >= this.chunkCount || this.peers.size === 0) return actions

    const slots: Slot[] = []
    let totalFree = 0
    for (const [peerId, entry] of this.peers) {
      const tput = entry.state.throughput(now)
      const free = this.depthFor(entry, tput) - entry.state.outstandingCount
      if (free <= 0) continue
      slots.push({ peerId, entry, isSender: peerId === this.senderId, tput, free })
      totalFree += free
    }
    if (totalFree === 0) return actions

    const request = (slot: Slot, index: number) => {
      slot.entry.state.addRequest(index, now)
      slot.entry.asked[index] = ASKED
      this.requested[index]++
      this.outstanding++
      slot.free--
      totalFree--
      actions.push({ type: 'REQUEST', peerId: slot.peerId, index })
    }

    // Normal phase: unrequested chunks, rarest first.
    for (const bucket of this.wantedBuckets(slots, canVerify)) {
      let left = bucket.length
      while (left > 0 && totalFree > 0) {
        const j = randomInt(this.random, left)
        const index = bucket[j]
        bucket[j] = bucket[--left]
        const slot = this.bestHolder(index, slots, canVerify)
        if (slot) request(slot, index)
      }
      if (totalFree === 0) return actions
    }

    // Endgame: ask more holders for chunks already requested.
    if (!this.inEndgame) return actions
    const pending: number[] = []
    for (let i = 0; i < this.chunkCount; i++) {
      if (this.requested[i] > 0 && !this.have.has(i) && this.anyEligible(i, slots, canVerify)) pending.push(i)
    }
    for (let k = pending.length - 1; k > 0; k--) {
      const j = randomInt(this.random, k + 1)
      ;[pending[k], pending[j]] = [pending[j], pending[k]]
    }
    let progress = true
    while (progress && totalFree > 0) {
      progress = false
      pending.sort((a, b) => this.requested[a] - this.requested[b])
      for (const index of pending) {
        if (totalFree === 0) break
        const slot = this.bestHolder(index, slots, canVerify)
        if (slot) {
          request(slot, index)
          progress = true
        }
      }
    }
    return actions
  }

  // --- Answers ----------------------------------------------------------------

  /**
   * We verified and stored chunk `index` from `from`. Returns a CANCEL for
   * every other peer we had asked for it.
   */
  onReceived(from: string, index: number, bytes: number, now: number): SchedulerAction[] {
    const entry = this.peers.get(from)
    if (entry) {
      if (entry.state.resolveRequest(index) !== undefined) this.release(index)
      entry.state.recordReceived(bytes, now)
      if (entry.cap < this.t.maxPipeline) entry.cap++
    }
    const cancels: SchedulerAction[] = []
    for (const [peerId, other] of this.peers) {
      if (peerId !== from && other.state.cancelRequest(index)) {
        this.release(index)
        cancels.push({ type: 'CANCEL', peerId, index })
      }
    }
    return cancels
  }

  /** REJECT from `from`. Askable again after retryMs, or once some peer leaves. */
  onRejected(from: string, index: number, now: number) {
    const entry = this.answered(from, index)
    if (entry) this.markRetry(from, entry, index, now)
  }

  /**
   * The chunk from `from` failed its hash check: never asked of them again.
   * Returns true once they have sent maxCorrupt bad chunks: stop using them.
   */
  onCorrupt(from: string, index: number): boolean {
    const entry = this.answered(from, index)
    if (!entry) return false
    entry.state.recordCorrupt()
    return entry.state.corruptCount >= this.t.maxCorrupt
  }

  /** The verifier dropped the chunk unchecked. It may be asked of them again. */
  onDropped(from: string, index: number) {
    const entry = this.answered(from, index)
    if (entry) entry.asked[index] = NEVER
  }

  // --- Internals --------------------------------------------------------------

  private entry(peerId: string): Entry {
    const entry = this.peers.get(peerId)
    if (!entry) throw new Error(`unknown peer ${peerId}`)
    return entry
  }

  /** Resolves our request to `from` for `index`, if there was one. */
  private answered(from: string, index: number): Entry | undefined {
    const entry = this.peers.get(from)
    if (entry && entry.state.resolveRequest(index) !== undefined) this.release(index)
    return entry
  }

  private release(index: number) {
    this.requested[index]--
    this.outstanding--
  }

  private markRetry(peerId: string, entry: Entry, index: number, now: number) {
    const at = now + this.t.retryMs
    entry.asked[index] = RETRY
    entry.retryAt[index] = at
    this.retries.push({ peerId, index, at })
  }

  /** RETRY pairs whose wait is over become askable. */
  private releaseRetries(now: number) {
    const q = this.retries
    while (this.retryHead < q.length && q[this.retryHead].at <= now) {
      const { peerId, index } = q[this.retryHead++]
      const entry = this.peers.get(peerId)
      // Skip pairs a peer leaving already released, or that were marked again later.
      if (entry && entry.asked[index] === RETRY && entry.retryAt[index] <= now) entry.asked[index] = NEVER
    }
    if (this.retryHead > 1024 && this.retryHead * 2 > q.length) {
      this.retries = q.slice(this.retryHead)
      this.retryHead = 0
    }
  }

  /**
   * Missing, unrequested chunks that some peer with a free slot may be asked
   * for, grouped by rarity, rarest first. Only the window from the lowest
   * missing chunk, unless nothing there may be asked.
   */
  private wantedBuckets(slots: Slot[], canVerify: (index: number) => boolean): number[][] {
    while (this.low < this.chunkCount && this.have.has(this.low)) this.low++
    const end = this.t.windowChunks > 0 ? Math.min(this.chunkCount, this.low + this.t.windowChunks) : this.chunkCount
    const buckets = this.bucketsIn(this.low, end, slots, canVerify)
    return buckets.length > 0 || end === this.chunkCount ? buckets : this.bucketsIn(end, this.chunkCount, slots, canVerify)
  }

  private bucketsIn(from: number, to: number, slots: Slot[], canVerify: (index: number) => boolean): number[][] {
    const merge = this.have.count < this.t.randomFirst
    const buckets: number[][] = []
    for (let i = from; i < to; i++) {
      const avail = this.availability[i]
      if (avail === 0 || this.requested[i] > 0 || this.have.has(i)) continue
      if (!this.anyEligible(i, slots, canVerify)) continue
      const level = merge ? 0 : avail
      ;(buckets[level] ??= []).push(i)
    }
    return buckets.filter((b) => b !== undefined)
  }

  /** May `slot`'s peer be asked for `index` now? */
  private eligible(slot: Slot, index: number, canVerify: (index: number) => boolean): boolean {
    const { state, asked } = slot.entry
    return slot.free > 0 && asked[index] === NEVER && state.has(index) && (slot.isSender || canVerify(index))
  }

  private anyEligible(index: number, slots: Slot[], canVerify: (index: number) => boolean): boolean {
    for (const slot of slots) if (this.eligible(slot, index, canVerify)) return true
    return false
  }

  /**
   * The best peer to ask for `index` now, or undefined if none may be asked:
   * receivers before the broadcaster, then the lowest
   * (open requests + 1) / throughput, ties at random.
   */
  private bestHolder(index: number, slots: Slot[], canVerify: (index: number) => boolean): Slot | undefined {
    let best: Slot | undefined
    let bestScore = Infinity
    let ties = 0
    for (const slot of slots) {
      if (!this.eligible(slot, index, canVerify)) continue
      const score = (slot.entry.state.outstandingCount + 1) / Math.max(slot.tput, 1)
      if (best) {
        if (slot.isSender !== best.isSender) {
          if (slot.isSender) continue
        } else if (score > bestScore) {
          continue
        } else if (score === bestScore) {
          if (randomInt(this.random, ++ties + 1) !== 0) continue
          best = slot
          continue
        }
      }
      best = slot
      bestScore = score
      ties = 0
    }
    return best
  }
}
