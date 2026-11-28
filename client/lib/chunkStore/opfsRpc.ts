// Messages between opfs.ts (main thread) and opfs.worker.ts. Types only, plus
// the shared directory name, so neither side pulls in the other's code.

/** OPFS directory holding one subdirectory per store. */
export const STORES_DIR = 'chunx-stores'

export type WorkerRequest = { id: number } & (
  | { op: 'init'; storeId: string; chunkSize: number }
  | { op: 'put'; index: number; bytes: ArrayBuffer }
  | { op: 'get'; index: number; length: number }
  | { op: 'close' }
  | { op: 'remove' }
)

/** Distributes over the union so each request keeps its own fields. */
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never
export type WorkerCall = WithoutId<WorkerRequest>

export type WorkerResponse =
  | { id: number; ok: true; value?: unknown }
  | { id: number; ok: false; error: { name: string; message: string } }
