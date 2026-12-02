import { ChunkStoreError } from './types'

// ============================================================================
// STORAGE SPACE CHECK
//
// Before a receiver creates an OPFS store, it compares what the browser says
// this origin may still use (quota - usage) with the file's size. The
// estimate is approximate, so a file that only just fits gets a warning, and
// only a file clearly over the limit is refused. A large file that doesn't
// comfortably fit first asks for persistent storage, which raises the quota
// in some browsers (Firefox), then estimates again.
// ============================================================================

/** Below this much spare room after the file, receiving goes ahead with a warning. */
export const SPACE_MARGIN_BYTES = 256 * 1024 * 1024
/** Files at least this large ask for persistent storage when space is tight. */
export const PERSIST_MIN_BYTES = 1024 * 1024 * 1024
/** How long to wait for persist(): Firefox asks the user, who may ignore it. */
export const PERSIST_WAIT_MS = 15_000

/** The part of StorageManager the check uses. */
export interface StorageLike {
  estimate(): Promise<{ quota?: number; usage?: number }>
  persist?(): Promise<boolean>
  persisted?(): Promise<boolean>
}

export type SpaceCheck =
  /** Fits, or the browser can't tell. */
  | { kind: 'ok' }
  /** Fits, but with less than SPACE_MARGIN_BYTES to spare. */
  | { kind: 'low'; free: number }

/** Thrown when the file clearly doesn't fit. The message is meant for the user. */
export class InsufficientSpaceError extends ChunkStoreError {
  constructor(readonly needed: number, readonly free: number) {
    super(
      `Not enough storage space: the file needs ${formatGB(needed)}, but this browser can store only ` +
        `about ${formatGB(Math.max(0, free))} more. Free up disk space, then ask for it to be sent again.`,
    )
    this.name = 'InsufficientSpaceError'
  }
}

/** Free bytes per the estimate, or null if the browser doesn't say. */
async function freeBytes(storage: StorageLike): Promise<number | null> {
  try {
    const { quota, usage } = await storage.estimate()
    if (typeof quota !== 'number' || !Number.isFinite(quota)) return null
    return quota - (typeof usage === 'number' ? usage : 0)
  } catch {
    return null
  }
}

async function requestPersist(storage: StorageLike, waitMs: number): Promise<void> {
  if (!storage.persist) return
  try {
    if (await storage.persisted?.()) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      storage.persist(),
      new Promise((resolve) => (timer = setTimeout(resolve, waitMs))),
    ]).finally(() => clearTimeout(timer))
  } catch {
    // Not granted, or not allowed here: the estimate decides.
  }
}

/**
 * Checks that a file of `size` bytes fits in this origin's storage. Throws
 * InsufficientSpaceError if it clearly doesn't.
 */
export async function checkSpace(
  size: number,
  storage: StorageLike | undefined,
  opts: { persistWaitMs?: number } = {},
): Promise<SpaceCheck> {
  if (!storage) return { kind: 'ok' }
  let free = await freeBytes(storage)
  if (free === null) return { kind: 'ok' }
  if (free < size + SPACE_MARGIN_BYTES && size >= PERSIST_MIN_BYTES) {
    await requestPersist(storage, opts.persistWaitMs ?? PERSIST_WAIT_MS)
    free = (await freeBytes(storage)) ?? free
  }
  if (free < size) throw new InsufficientSpaceError(size, free)
  return free < size + SPACE_MARGIN_BYTES ? { kind: 'low', free } : { kind: 'ok' }
}

function formatGB(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.ceil(bytes / 1024 ** 2)} MB`
}
