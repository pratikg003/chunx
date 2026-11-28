import type { ChunkStoreMeta, ExportTarget } from './types'

/** How long a download's object URL stays valid. */
const REVOKE_DELAY_MS = 10_000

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
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS)
}
