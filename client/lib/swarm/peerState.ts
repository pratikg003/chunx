// ============================================================================
// REMOTE PEER STATE
//
// What we know about one other peer during a broadcast: which chunks it holds,
// the requests we've sent it that are still outstanding, the requests it has
// sent us, how fast it has been sending to us, and how many bad chunks it has
// sent. Pure bookkeeping: callers pass the current time in, and deciding what
// to request (2.5) or when to give up on a peer (2.7) happens elsewhere.
// ============================================================================

import { Bitfield } from '../chunkStore/bitfield'

/** Shortest span throughput() divides by while warming up. */
const WARMUP_FLOOR_MS = 250

export class RemotePeerState {
  private bits: Bitfield
  /** chunk index → time we sent the REQUEST, in insertion order. */
  private readonly outgoing = new Map<number, number>()
  /** Chunks this peer asked us for, oldest first, no duplicates. */
  private readonly incoming = new Set<number>()
  /** (time, bytes) of chunks received from this peer within the window. */
  private samples: { at: number; bytes: number }[] = []
  /** Time of the first chunk ever received from them, for the warm-up span. */
  private firstSampleAt: number | undefined
  private readonly throughputWindowMs: number
  private corrupt = 0

  constructor(
    readonly peerId: string,
    readonly chunkCount: number,
    { throughputWindowMs = 5000 }: { throughputWindowMs?: number } = {},
  ) {
    this.bits = new Bitfield(chunkCount)
    this.throughputWindowMs = throughputWindowMs
  }

  // --- What they have -------------------------------------------------------

  has(index: number): boolean {
    return this.bits.has(index)
  }

  /** Number of chunks they hold. */
  get haveCount(): number {
    return this.bits.count
  }

  isComplete(): boolean {
    return this.bits.isComplete()
  }

  /** Their bitfield as raw bytes (a copy). */
  bitfieldBytes(): Uint8Array {
    return this.bits.toBytes()
  }

  /** BITFIELD: replaces what we know. Throws RangeError if `bytes` is malformed. */
  applyBitfield(bytes: Uint8Array) {
    this.bits = Bitfield.fromBytes(this.chunkCount, bytes)
  }

  /** HAVE: returns true if the chunk is new to us. Throws RangeError if out of range. */
  applyHave(index: number): boolean {
    return this.bits.set(index)
  }

  /** DONE: they hold every chunk. */
  applyDone() {
    this.bits.fill()
  }

  // --- Our requests to them -------------------------------------------------

  addRequest(index: number, now: number) {
    this.outgoing.set(index, now)
  }

  hasRequest(index: number): boolean {
    return this.outgoing.has(index)
  }

  get outstandingCount(): number {
    return this.outgoing.size
  }

  /** Indices we've requested and not yet had answered, oldest first. */
  outstanding(): number[] {
    return [...this.outgoing.keys()]
  }

  /**
   * Their PIECE or REJECT answered our request. Returns when we sent it, or
   * undefined if we had no request outstanding for that chunk.
   */
  resolveRequest(index: number): number | undefined {
    const sentAt = this.outgoing.get(index)
    this.outgoing.delete(index)
    return sentAt
  }

  /** We sent CANCEL (or gave up). Returns true if a request was outstanding. */
  cancelRequest(index: number): boolean {
    return this.outgoing.delete(index)
  }

  /** Requests sent at least `timeoutMs` ago, oldest first. They stay outstanding. */
  expiredRequests(now: number, timeoutMs: number): number[] {
    const expired: number[] = []
    for (const [index, sentAt] of this.outgoing) {
      if (now - sentAt >= timeoutMs) expired.push(index)
    }
    return expired
  }

  /** Forget all our outstanding requests (e.g. the peer left). Returns them. */
  clearRequests(): number[] {
    const all = this.outstanding()
    this.outgoing.clear()
    return all
  }

  // --- Their requests to us -------------------------------------------------

  /** REQUEST from them. Returns false if that chunk is already queued. */
  addIncoming(index: number): boolean {
    if (this.incoming.has(index)) return false
    this.incoming.add(index)
    return true
  }

  /** CANCEL from them. Returns true if it was queued. */
  removeIncoming(index: number): boolean {
    return this.incoming.delete(index)
  }

  /** Takes their oldest queued request, or undefined if there is none. */
  nextIncoming(): number | undefined {
    const next = this.incoming.values().next()
    if (next.done) return undefined
    this.incoming.delete(next.value)
    return next.value
  }

  get incomingCount(): number {
    return this.incoming.size
  }

  // --- Throughput and bad chunks --------------------------------------------

  /** A chunk of `bytes` arrived from them at `now`. */
  recordReceived(bytes: number, now: number) {
    this.firstSampleAt ??= now
    this.samples.push({ at: now, bytes })
    this.prune(now)
  }

  /**
   * Bytes per second received from them over the last throughputWindowMs.
   * Until a full window has passed since their first chunk, it divides by the
   * time elapsed since then instead (at least WARMUP_FLOOR_MS), so a fresh
   * peer's rate isn't underestimated while the pipeline ramps up.
   */
  throughput(now: number): number {
    this.prune(now)
    if (this.firstSampleAt === undefined) return 0
    let total = 0
    for (const s of this.samples) total += s.bytes
    const span = Math.min(this.throughputWindowMs, Math.max(WARMUP_FLOOR_MS, now - this.firstSampleAt))
    return (total * 1000) / span
  }

  /** They sent a chunk that failed its hash check. */
  recordCorrupt() {
    this.corrupt++
  }

  get corruptCount(): number {
    return this.corrupt
  }

  private prune(now: number) {
    const cutoff = now - this.throughputWindowMs
    let drop = 0
    while (drop < this.samples.length && this.samples[drop].at <= cutoff) drop++
    if (drop > 0) this.samples = this.samples.slice(drop)
  }
}
