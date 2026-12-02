// ============================================================================
// CHUNK STORE
//
// Where a receiver keeps the chunks of one file. Chunks can arrive in any
// order and can be read back (to pass them on to other peers in a mesh
// broadcast). Once every chunk is in, the file is exported to a handle the
// user picked or as a download; the store stays readable until abort().
//
// The store does not check chunk hashes: callers only put chunks that have
// already passed their hash check.
// ============================================================================

export interface ChunkStoreMeta {
  name: string
  size: number
  mimeType: string
  chunkSize: number
  chunkCount: number
}

/**
 * Minimal FileSystemFileHandle surface used for export. Pick it with
 * showSaveFilePicker() from a click handler; export can happen any time later.
 */
export interface ExportHandle {
  createWritable(): Promise<ExportWritable>
}

export interface ExportWritable {
  write(data: Blob): Promise<void>
  close(): Promise<void>
  abort(reason?: unknown): Promise<void>
}

export type ExportTarget =
  | { kind: 'handle'; handle: ExportHandle }
  | { kind: 'download' }

export interface ChunkStore {
  readonly kind: 'opfs' | 'memory'
  readonly meta: ChunkStoreMeta
  /** True when the memory fallback holds a large file; the UI should warn. */
  readonly largeFileWarning: boolean
  /** The file only just fits in the storage quota (set by createChunkStore). */
  lowSpaceWarning: boolean

  /**
   * Store chunk `index`. Throws ChunkStoreError if the index is out of range
   * or the length isn't the chunk's expected length. Storing a chunk that is
   * already held is a no-op.
   */
  put(index: number, bytes: Uint8Array): Promise<void>
  /** Read chunk `index` back. Throws ChunkStoreError if it isn't held. */
  get(index: number): Promise<Uint8Array>
  has(index: number): boolean
  /** ceil(chunkCount / 8) bytes; chunk i is bit (0x80 >> (i % 8)) of byte i >> 3. */
  bitfield(): Uint8Array
  isComplete(): boolean
  /**
   * Write the finished file out. Throws unless complete. The store is then
   * sealed: put() throws, but get()/has()/bitfield() keep working (to serve
   * other peers) and export() can run again, until abort() releases it.
   */
  export(target: ExportTarget): Promise<void>
  /**
   * Release the store and discard its data (also how an exported store is
   * freed). Idempotent; every later call except abort() throws.
   */
  abort(): Promise<void>
}

export class ChunkStoreError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ChunkStoreError'
  }
}

/** Throws unless `meta` describes a consistent file layout. */
export function validateMeta(meta: ChunkStoreMeta) {
  const ok =
    Number.isSafeInteger(meta.size) && meta.size >= 0 &&
    Number.isSafeInteger(meta.chunkSize) && meta.chunkSize > 0 &&
    meta.chunkCount === Math.ceil(meta.size / meta.chunkSize)
  if (!ok) throw new ChunkStoreError(`invalid chunk layout: ${JSON.stringify(meta)}`)
}

/** Length chunk `index` must have, or throws if the index is out of range. */
export function expectedChunkLength(meta: ChunkStoreMeta, index: number): number {
  if (!Number.isInteger(index) || index < 0 || index >= meta.chunkCount) {
    throw new ChunkStoreError(`chunk index ${index} out of range (0..${meta.chunkCount - 1})`)
  }
  return Math.min(meta.chunkSize, meta.size - index * meta.chunkSize)
}

/** Validates a put: index in range and exact length. */
export function checkChunk(meta: ChunkStoreMeta, index: number, bytes: Uint8Array) {
  const expected = expectedChunkLength(meta, index)
  if (bytes.byteLength !== expected) {
    throw new ChunkStoreError(`chunk ${index} has ${bytes.byteLength} bytes, expected ${expected}`)
  }
}
