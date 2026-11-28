import { MemoryChunkStore } from './memory'
import { OpfsChunkStore, type OpfsStoreOptions } from './opfs'
import type { ChunkStore, ChunkStoreMeta } from './types'

export * from './types'
export { Bitfield } from './bitfield'
export { MemoryChunkStore, MEMORY_WARN_BYTES, MEMORY_MAX_BYTES } from './memory'
export { OpfsChunkStore, sweepStaleStores, isOpfsSupported, DOWNLOAD_CLEANUP_MS } from './opfs'
export type { OpfsStoreOptions } from './opfs'

/**
 * Create a store for one incoming file: OPFS when it works here, otherwise
 * in memory. The memory store throws for files of MEMORY_MAX_BYTES or more
 * and sets largeFileWarning from MEMORY_WARN_BYTES.
 */
export async function createChunkStore(meta: ChunkStoreMeta, opts?: OpfsStoreOptions): Promise<ChunkStore> {
  try {
    return await OpfsChunkStore.create(meta, opts)
  } catch (err) {
    console.warn('[CHUNK STORE] OPFS unavailable, keeping chunks in memory:', err)
    return new MemoryChunkStore(meta)
  }
}
