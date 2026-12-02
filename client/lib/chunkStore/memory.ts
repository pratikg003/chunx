import { Bitfield } from './bitfield'
import { exportBlob } from './export'
import {
  ChunkStoreError,
  checkChunk,
  expectedChunkLength,
  validateMeta,
  type ChunkStore,
  type ChunkStoreMeta,
  type ExportTarget,
} from './types'

/** At or above this size the memory store sets largeFileWarning. */
export const MEMORY_WARN_BYTES = 500 * 1024 * 1024
/** At or above this size the memory store refuses the file. */
export const MEMORY_MAX_BYTES = 2 * 1024 * 1024 * 1024

/**
 * Fallback store that keeps every chunk in memory, for browsers or modes
 * without OPFS (e.g. some private-browsing windows).
 */
export class MemoryChunkStore implements ChunkStore {
  readonly kind = 'memory'
  readonly largeFileWarning: boolean
  lowSpaceWarning = false
  private readonly chunks: (Uint8Array | undefined)[]
  private readonly bits: Bitfield
  private closed = false
  /** Exported at least once: no more puts, reads still work until abort(). */
  private sealed = false

  constructor(readonly meta: ChunkStoreMeta) {
    validateMeta(meta)
    if (meta.size >= MEMORY_MAX_BYTES) {
      throw new ChunkStoreError(`file too large to receive in memory (${meta.size} bytes)`)
    }
    this.largeFileWarning = meta.size >= MEMORY_WARN_BYTES
    this.chunks = new Array(meta.chunkCount)
    this.bits = new Bitfield(meta.chunkCount)
  }

  async put(index: number, bytes: Uint8Array): Promise<void> {
    this.assertOpen()
    if (this.sealed) throw new ChunkStoreError('store is sealed')
    checkChunk(this.meta, index, bytes)
    if (this.bits.has(index)) return
    this.chunks[index] = bytes.slice()
    this.bits.set(index)
  }

  async get(index: number): Promise<Uint8Array> {
    this.assertOpen()
    expectedChunkLength(this.meta, index)
    const chunk = this.chunks[index]
    if (!chunk) throw new ChunkStoreError(`chunk ${index} is not held`)
    return chunk.slice()
  }

  has(index: number): boolean {
    return !this.closed && this.bits.has(index)
  }

  bitfield(): Uint8Array {
    this.assertOpen()
    return this.bits.toBytes()
  }

  isComplete(): boolean {
    return !this.closed && this.bits.isComplete()
  }

  async export(target: ExportTarget): Promise<void> {
    this.assertOpen()
    if (!this.bits.isComplete()) throw new ChunkStoreError('cannot export an incomplete file')
    const blob = new Blob(this.chunks as BlobPart[], { type: this.meta.mimeType })
    this.sealed = true
    await exportBlob(blob, this.meta, target)
  }

  async abort(): Promise<void> {
    this.release()
  }

  private release() {
    this.closed = true
    this.chunks.fill(undefined)
  }

  private assertOpen() {
    if (this.closed) throw new ChunkStoreError('store is closed')
  }
}
