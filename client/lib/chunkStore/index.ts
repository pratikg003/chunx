import { MemoryChunkStore } from './memory'
import { isOpfsSupported, OpfsChunkStore, sweepStaleStores, type OpfsStoreOptions } from './opfs'
import { checkSpace, type StorageLike } from './space'
import type { ChunkStore, ChunkStoreMeta } from './types'

export * from './types'
export { Bitfield } from './bitfield'
export { MemoryChunkStore, MEMORY_WARN_BYTES, MEMORY_MAX_BYTES } from './memory'
export { OpfsChunkStore, sweepStaleStores, isOpfsSupported } from './opfs'
export { DOWNLOAD_CLEANUP_MS, DOWNLOAD_READ_RATE, downloadCleanupDelay } from './export'
export type { OpfsStoreOptions } from './opfs'
export { checkSpace, InsufficientSpaceError, SPACE_MARGIN_BYTES } from './space'
export type { StorageLike, SpaceCheck } from './space'

export interface CreateStoreOptions extends OpfsStoreOptions {
  /** Defaults to navigator.storage. */
  storage?: StorageLike
}

/**
 * Create a store for one incoming file: OPFS when it works here, otherwise
 * in memory. The memory store throws for files of MEMORY_MAX_BYTES or more
 * and sets largeFileWarning from MEMORY_WARN_BYTES.
 *
 * Where OPFS is available the file must fit in the origin's storage quota
 * first: InsufficientSpaceError if it clearly doesn't (no memory fallback,
 * since the download would need the disk space anyway), lowSpaceWarning if
 * it only just does.
 */
export async function createChunkStore(meta: ChunkStoreMeta, opts: CreateStoreOptions = {}): Promise<ChunkStore> {
  let lowSpace = false
  if (isOpfsSupported()) {
    // Stale stores count against the quota: clear them before estimating.
    await sweepStaleStores().catch(() => 0)
    const space = await checkSpace(meta.size, opts.storage ?? navigator.storage)
    lowSpace = space.kind === 'low'
  }
  let store: ChunkStore
  try {
    store = await OpfsChunkStore.create(meta, opts)
  } catch (err) {
    console.warn('[CHUNK STORE] OPFS unavailable, keeping chunks in memory:', err)
    store = new MemoryChunkStore(meta)
  }
  store.lowSpaceWarning = lowSpace
  return store
}
