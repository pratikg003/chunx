import { describe, expect, it } from 'vitest'
import { DOWNLOAD_CLEANUP_MS, DOWNLOAD_READ_RATE, downloadCleanupDelay } from './export'

describe('downloadCleanupDelay', () => {
  it('keeps a download at least 60 s, and longer the larger the file', () => {
    expect(downloadCleanupDelay(0)).toBe(DOWNLOAD_CLEANUP_MS)
    expect(downloadCleanupDelay(100 * 1024 * 1024)).toBe(DOWNLOAD_CLEANUP_MS)
    expect(downloadCleanupDelay(2 * 1024 ** 3)).toBe(Math.ceil((2 * 1024 ** 3 / DOWNLOAD_READ_RATE) * 1000))
    expect(downloadCleanupDelay(2 * 1024 ** 3)).toBeGreaterThan(200_000)
  })
})
