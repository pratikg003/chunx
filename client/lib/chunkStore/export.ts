import type { ChunkStoreMeta, ExportTarget } from './types'

/** Shortest time a download keeps its OPFS file (and object URL) after it starts. */
export const DOWNLOAD_CLEANUP_MS = 60_000
/**
 * Slowest rate (bytes/s) we expect a browser to copy a download out of OPFS.
 * There is no "download finished" event, so a large file is kept for as long
 * as copying it at this rate would take.
 */
export const DOWNLOAD_READ_RATE = 10 * 1024 * 1024

/** How long a download of `size` bytes keeps its OPFS file: max(60 s, size at 10 MB/s). */
export function downloadCleanupDelay(size: number): number {
  return Math.max(DOWNLOAD_CLEANUP_MS, Math.ceil((size / DOWNLOAD_READ_RATE) * 1000))
}

/**
 * Write a finished file to its export target: stream it into the picked
 * handle, or trigger an <a download>.
 */
export async function exportBlob(blob: Blob, meta: ChunkStoreMeta, target: ExportTarget): Promise<void> {
  if (target.kind === 'handle') {
    const writable = await target.handle.createWritable()
    try {
      await writable.write(blob)
      await writable.close()
    } catch (err) {
      writable.abort().catch(() => {})
      throw err
    }
    return
  }

  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = meta.name
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  // Some browsers read the URL lazily: keep it as long as the store keeps the file.
  setTimeout(() => URL.revokeObjectURL(url), downloadCleanupDelay(meta.size))
}
