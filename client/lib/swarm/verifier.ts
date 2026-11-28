// ============================================================================
// CHUNK VERIFIER
//
// A receiver checks every chunk against the SHA-256 the broadcaster sent it
// directly, because a chunk passed on by another receiver may have been
// changed. Hashes are accepted only from the broadcaster's peerId.
//
// Hashing is async (crypto.subtle), so the caller hashes each chunk with
// sha256() first and passes the digest in; everything here is synchronous.
// A chunk whose hash hasn't arrived yet is held, not stored or announced,
// until addHashes() releases it with a verdict.
// ============================================================================

import { HASH_BYTES } from './protocol'

/** SHA-256 digest of `bytes`. */
export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))
}

export type CheckResult =
  /** Matches its hash: store, announce and pass it on. */
  | 'ok'
  /** Doesn't match: drop it, request it elsewhere, count it against `from`. */
  | 'corrupt'
  /** Its hash isn't known yet: kept until addHashes() decides. */
  | 'held'
  /** Not kept: the hold is full or already has this chunk. Request it again later. */
  | 'dropped'

/** A held chunk that addHashes() could now check. */
export interface Verdict {
  index: number
  from: string
  payload: Uint8Array
  ok: boolean
}

interface Held {
  from: string
  payload: Uint8Array
  digest: Uint8Array
}

export class ChunkVerifier {
  private readonly hashes: (Uint8Array | undefined)[]
  private readonly held = new Map<number, Held>()
  private readonly chunkCount: number
  private readonly senderId: string
  private readonly maxHeld: number

  constructor({ chunkCount, senderId, maxHeld = 64 }: { chunkCount: number; senderId: string; maxHeld?: number }) {
    this.chunkCount = chunkCount
    this.senderId = senderId
    this.maxHeld = maxHeld
    this.hashes = new Array(chunkCount)
  }

  hasHash(index: number): boolean {
    return this.hashes[index] !== undefined
  }

  get heldCount(): number {
    return this.held.size
  }

  /**
   * Records hashes for chunks start…start+n-1. Ignored entirely unless `from`
   * is the broadcaster and the run is in range. The first hash for a chunk
   * wins. Returns a verdict for each held chunk whose hash just arrived.
   */
  addHashes(from: string, start: number, hashes: Uint8Array[]): Verdict[] {
    if (from !== this.senderId) return []
    if (!Number.isInteger(start) || start < 0 || start + hashes.length > this.chunkCount) return []
    if (hashes.some((h) => h.byteLength !== HASH_BYTES)) return []

    const verdicts: Verdict[] = []
    hashes.forEach((h, i) => {
      const index = start + i
      if (this.hashes[index]) return
      this.hashes[index] = h.slice()
      const held = this.held.get(index)
      if (held) {
        this.held.delete(index)
        verdicts.push({ index, from: held.from, payload: held.payload, ok: equal(held.digest, h) })
      }
    })
    return verdicts
  }

  /** Checks chunk `index` from peer `from`, whose SHA-256 is `digest`. */
  check(from: string, index: number, payload: Uint8Array, digest: Uint8Array): CheckResult {
    if (!Number.isInteger(index) || index < 0 || index >= this.chunkCount) return 'dropped'
    const expected = this.hashes[index]
    if (expected) return equal(digest, expected) ? 'ok' : 'corrupt'
    if (this.held.has(index) || this.held.size >= this.maxHeld) return 'dropped'
    this.held.set(index, { from, payload, digest })
    return 'held'
  }
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false
  return true
}
