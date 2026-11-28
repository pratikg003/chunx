// ============================================================================
// OPFS CHUNK STORE WORKER
//
// Owns one store's file, <root>/chunx-stores/<storeId>/data, through a sync
// access handle. Sync handles only exist in dedicated workers. Unlike
// createWritable() (whose data stays invisible until close), they allow
// random-position writes and reading back immediately, which a mesh receiver
// needs to pass chunks on. Chunk i lives at byte offset i * chunkSize.
//
// RPC: the main thread (opfs.ts) posts WorkerRequest; every request gets one
// WorkerResponse with the same id. Requests are handled strictly in order.
// ============================================================================

import type { WorkerRequest, WorkerResponse } from './opfsRpc'
import { STORES_DIR } from './opfsRpc'

// Minimal File System API surface (the webworker lib clashes with dom).
interface SyncAccessHandle {
  write(buffer: Uint8Array, options: { at: number }): number
  read(buffer: Uint8Array, options: { at: number }): number
  truncate(size: number): void
  flush(): void
  close(): void
}
interface WorkerFileHandle {
  createSyncAccessHandle(): Promise<SyncAccessHandle>
}
interface WorkerDirHandle {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<WorkerDirHandle>
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<WorkerFileHandle>
  removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void>
}
interface WorkerScope {
  onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null
  postMessage(msg: WorkerResponse, transfer?: Transferable[]): void
}

const scope = self as unknown as WorkerScope

let storeId: string | null = null
let chunkSize = 0
let handle: SyncAccessHandle | null = null

async function storesDir(): Promise<WorkerDirHandle> {
  const root = (await navigator.storage.getDirectory()) as unknown as WorkerDirHandle
  return root.getDirectoryHandle(STORES_DIR, { create: true })
}

function openHandle(): SyncAccessHandle {
  if (!handle) throw new Error('store file is not open')
  return handle
}

function closeHandle() {
  if (!handle) return
  handle.flush()
  handle.close()
  handle = null
}

async function run(req: WorkerRequest): Promise<{ value?: unknown; transfer?: Transferable[] }> {
  switch (req.op) {
    case 'init': {
      storeId = req.storeId
      chunkSize = req.chunkSize
      const dir = await (await storesDir()).getDirectoryHandle(storeId, { create: true })
      const file = await dir.getFileHandle('data', { create: true })
      handle = await file.createSyncAccessHandle()
      handle.truncate(0)
      return {}
    }
    case 'put': {
      const bytes = new Uint8Array(req.bytes)
      const written = openHandle().write(bytes, { at: req.index * chunkSize })
      if (written !== bytes.byteLength) throw new Error(`short write: ${written} of ${bytes.byteLength}`)
      return {}
    }
    case 'get': {
      const bytes = new Uint8Array(req.length)
      const read = openHandle().read(bytes, { at: req.index * chunkSize })
      if (read !== req.length) throw new Error(`short read: ${read} of ${req.length}`)
      return { value: bytes.buffer, transfer: [bytes.buffer] }
    }
    case 'close':
      closeHandle()
      return {}
    case 'remove': {
      try { closeHandle() } catch { handle = null }
      if (storeId) await (await storesDir()).removeEntry(storeId, { recursive: true })
      return {}
    }
  }
}

// Sync handle calls are synchronous, but init/remove await; chain every
// request so they run one at a time, in arrival order.
let queue: Promise<void> = Promise.resolve()

scope.onmessage = (e) => {
  const req = e.data
  queue = queue.then(async () => {
    try {
      const { value, transfer } = await run(req)
      scope.postMessage({ id: req.id, ok: true, value }, transfer)
    } catch (err) {
      const { name = 'Error', message = String(err) } = (err ?? {}) as Error
      scope.postMessage({ id: req.id, ok: false, error: { name, message } })
    }
  })
}
