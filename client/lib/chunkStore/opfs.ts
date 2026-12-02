import { newTransferId } from '../frame'
import { Bitfield } from './bitfield'
import { downloadCleanupDelay, exportBlob } from './export'
import { STORES_DIR, type WorkerCall, type WorkerResponse } from './opfsRpc'
import {
  ChunkStoreError,
  checkChunk,
  expectedChunkLength,
  validateMeta,
  type ChunkStore,
  type ChunkStoreMeta,
  type ExportTarget,
} from './types'

// ============================================================================
// OPFS CHUNK STORE
//
// Chunks go into one file in the Origin Private File System, written and
// read by a dedicated worker (opfs.worker.ts) through a sync access handle.
// The bitfield lives here on the main thread, so has()/bitfield() are sync.
//
// Each store holds the Web Lock `chunx-store:<id>` for as long as its
// directory exists. sweepStaleStores() deletes every store directory whose
// lock isn't held: leftovers from a crashed or closed tab. Stores in other
// open tabs keep their locks and survive.
// ============================================================================

const LOCK_PREFIX = 'chunx-store:'
const DATA_FILE = 'data'

export interface OpfsStoreOptions {
  /**
   * How long to keep the OPFS file after a download export starts, so the
   * browser can finish reading it. Defaults to downloadCleanupDelay(size).
   */
  downloadCleanupMs?: number
}

// Minimal directory-handle surface (async iteration isn't in the dom lib).
interface DirHandle {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<DirHandle>
  getFileHandle(name: string): Promise<{ getFile(): Promise<File> }>
  removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void>
  keys(): AsyncIterable<string>
}

async function storesDir(create: boolean): Promise<DirHandle | null> {
  const root = (await navigator.storage.getDirectory()) as unknown as DirHandle
  try {
    return await root.getDirectoryHandle(STORES_DIR, { create })
  } catch {
    return null
  }
}

/** True if this browser has the APIs the OPFS store needs on the main thread. */
export function isOpfsSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function' &&
    typeof navigator.locks?.request === 'function' &&
    typeof Worker !== 'undefined'
  )
}

/**
 * Delete store directories left behind by tabs that are gone. Returns how
 * many were removed. Errors on individual entries are ignored.
 */
export async function sweepStaleStores(): Promise<number> {
  const dir = await storesDir(false)
  if (!dir) return 0
  // List first, then query locks: a store creates its directory only after
  // taking its lock, so any directory listed here whose lock is free is stale.
  const names: string[] = []
  for await (const name of dir.keys()) names.push(name)
  const { held = [] } = await navigator.locks.query()
  const live = new Set(held.map((l) => l.name))

  let removed = 0
  for (const name of names) {
    if (live.has(LOCK_PREFIX + name)) continue
    try {
      await dir.removeEntry(name, { recursive: true })
      removed++
    } catch {
      // Still in use (e.g. an open sync handle) or already gone.
    }
  }
  return removed
}

/** Takes the lock and resolves with a function that releases it. */
function holdLock(name: string): Promise<() => void> {
  return new Promise((acquired, reject) => {
    navigator.locks
      .request(name, () => new Promise<void>((release) => acquired(release)))
      .catch(reject)
  })
}

type State = 'open' | 'sealed' | 'closed'

export class OpfsChunkStore implements ChunkStore {
  readonly kind = 'opfs'
  readonly largeFileWarning = false
  lowSpaceWarning = false
  private readonly bits: Bitfield
  private state: State = 'open'
  private sealedFile: File | null = null
  /** The worker is closing the file for the first export; reads wait for it. */
  private sealing: Promise<void> | null = null
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private cleanupTimer: ReturnType<typeof setTimeout> | null = null
  /** Date.now() of the last download export, which may still be reading the file. */
  private downloadStartedAt: number | null = null
  private destroyed: Promise<void> | null = null
  private workerBroken = false

  private constructor(
    readonly meta: ChunkStoreMeta,
    readonly id: string,
    private readonly worker: Worker,
    private readonly releaseLock: () => void,
    private readonly opts: OpfsStoreOptions,
  ) {
    this.bits = new Bitfield(meta.chunkCount)
    worker.onmessage = (e: MessageEvent<WorkerResponse>) => this.onResponse(e.data)
    worker.onerror = (e) => {
      e.preventDefault()
      this.workerBroken = true
      this.failAll(new ChunkStoreError(`store worker crashed: ${e.message}`))
    }
  }

  /**
   * Create a store. Throws if OPFS or sync access handles aren't usable here;
   * createChunkStore() then falls back to memory.
   */
  static async create(meta: ChunkStoreMeta, opts: OpfsStoreOptions = {}): Promise<OpfsChunkStore> {
    validateMeta(meta)
    if (!isOpfsSupported()) throw new ChunkStoreError('OPFS is not available')
    await sweepStaleStores()

    const id = newTransferId()
    const releaseLock = await holdLock(LOCK_PREFIX + id)
    let worker: Worker
    try {
      worker = new Worker(new URL('./opfs.worker.ts', import.meta.url), { type: 'module' })
    } catch (err) {
      releaseLock()
      throw err
    }
    const store = new OpfsChunkStore(meta, id, worker, releaseLock, opts)
    try {
      await store.call({ op: 'init', storeId: id, chunkSize: meta.chunkSize })
    } catch (err) {
      await store.destroy()
      throw err
    }
    return store
  }

  async put(index: number, bytes: Uint8Array): Promise<void> {
    this.assertState('open')
    checkChunk(this.meta, index, bytes)
    if (this.bits.has(index)) return
    // Copy so transferring the buffer doesn't detach the caller's bytes.
    const copy = bytes.slice()
    await this.call({ op: 'put', index, bytes: copy.buffer }, [copy.buffer])
    this.bits.set(index)
  }

  async get(index: number): Promise<Uint8Array> {
    if (this.isClosed()) throw new ChunkStoreError('store is closed')
    const length = expectedChunkLength(this.meta, index)
    if (!this.bits.has(index)) throw new ChunkStoreError(`chunk ${index} is not held`)
    // Once the worker has closed the file, only the sealed File can read it.
    if (this.sealing) await this.sealing
    if (this.isClosed()) throw new ChunkStoreError('store is closed')
    if (this.sealedFile) {
      const start = index * this.meta.chunkSize
      return new Uint8Array(await this.sealedFile.slice(start, start + length).arrayBuffer())
    }
    return new Uint8Array((await this.call({ op: 'get', index, length })) as ArrayBuffer)
  }

  has(index: number): boolean {
    return this.state !== 'closed' && this.bits.has(index)
  }

  bitfield(): Uint8Array {
    if (this.isClosed()) throw new ChunkStoreError('store is closed')
    return this.bits.toBytes()
  }

  isComplete(): boolean {
    return this.state !== 'closed' && this.bits.isComplete()
  }

  /**
   * Close the file and export it. The store stays sealed: chunks can still be
   * read (from the closed file) and export can run again, e.g. after a failed
   * handle export. abort() deletes it.
   */
  async export(target: ExportTarget): Promise<void> {
    if (this.isClosed()) throw new ChunkStoreError('store is closed')
    if (!this.bits.isComplete()) throw new ChunkStoreError('cannot export an incomplete file')

    if (this.state === 'open') {
      this.sealing ??= (async () => {
        try {
          await this.call({ op: 'close' })
          const dir = await (await storesDir(false))!.getDirectoryHandle(this.id)
          const file = await (await dir.getFileHandle(DATA_FILE)).getFile()
          if (this.state === 'open') {
            this.state = 'sealed'
            this.sealedFile = file
          }
        } finally {
          this.sealing = null
        }
      })()
      await this.sealing
      if (this.isClosed()) throw new ChunkStoreError('store is closed')
    }
    // A disk-backed slice: the file is never copied into memory.
    const blob = this.sealedFile!.slice(0, this.meta.size, this.meta.mimeType)
    await exportBlob(blob, this.meta, target)
    // The download reads the OPFS file asynchronously; abort() waits for it.
    if (target.kind === 'download') this.downloadStartedAt = Date.now()
  }

  /**
   * Close the store and delete its data. After a download export the file is
   * kept until downloadCleanupMs (by default scaled with the file size) after
   * that download started: the browser may still be copying it.
   */
  async abort(): Promise<void> {
    if (this.state === 'closed') return this.destroyed ?? undefined
    this.state = 'closed'
    this.sealedFile = null
    if (this.downloadStartedAt !== null) {
      const keep = this.opts.downloadCleanupMs ?? downloadCleanupDelay(this.meta.size)
      const delay = keep - (Date.now() - this.downloadStartedAt)
      if (delay > 0) {
        this.cleanupTimer = setTimeout(() => void this.destroy(), delay)
        return
      }
    }
    await this.destroy()
  }

  /** Delete the directory, stop the worker and release the lock. Idempotent. */
  private destroy(): Promise<void> {
    if (this.cleanupTimer) clearTimeout(this.cleanupTimer)
    this.cleanupTimer = null
    this.state = 'closed'
    this.sealedFile = null
    this.destroyed ??= (async () => {
      try {
        // A worker that failed to load never answers; the sweep handles it.
        if (!this.workerBroken) await this.call({ op: 'remove' })
      } catch (err) {
        // The next sweep removes whatever is left once the lock is released.
        console.warn('[CHUNK STORE] Removing store data failed:', err)
      }
      this.worker.terminate()
      this.failAll(new ChunkStoreError('store is closed'))
      this.releaseLock()
    })()
    return this.destroyed
  }

  // ---------------------------------------------------------------------------
  // Worker RPC
  // ---------------------------------------------------------------------------

  private call(req: WorkerCall, transfer: Transferable[] = []): Promise<unknown> {
    if (this.workerBroken) return Promise.reject(new ChunkStoreError('store worker crashed'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ ...req, id }, transfer)
    })
  }

  private onResponse(res: WorkerResponse) {
    const p = this.pending.get(res.id)
    if (!p) return
    this.pending.delete(res.id)
    if (res.ok) p.resolve(res.value)
    else p.reject(new ChunkStoreError(`${res.error.name}: ${res.error.message}`))
  }

  private failAll(err: Error) {
    for (const p of this.pending.values()) p.reject(err)
    this.pending.clear()
  }

  /** A method, so TypeScript doesn't narrow `state` across an await. */
  private isClosed(): boolean {
    return this.state === 'closed'
  }

  private assertState(expected: State) {
    if (this.state !== expected) throw new ChunkStoreError(`store is ${this.state}`)
  }
}
