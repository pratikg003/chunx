import { describe, expect, it, vi } from 'vitest'
import { checkSpace, InsufficientSpaceError, PERSIST_MIN_BYTES, SPACE_MARGIN_BYTES, type StorageLike } from './space'

const MB = 1024 * 1024
const GB = 1024 * MB

function storage(quota: number | undefined, usage = 0, persistQuota?: number): StorageLike & { persists: number } {
  let persisted = false
  const s = {
    persists: 0,
    estimate: async () => ({ quota: persisted && persistQuota !== undefined ? persistQuota : quota, usage }),
    persist: async () => {
      s.persists++
      persisted = persistQuota !== undefined
      return persisted
    },
    persisted: async () => persisted,
  }
  return s
}

describe('checkSpace', () => {
  it('passes a file that fits with room to spare', async () => {
    expect(await checkSpace(100 * MB, storage(10 * GB, 2 * GB))).toEqual({ kind: 'ok' })
  })

  it('warns when the file only just fits, and refuses one that clearly does not', async () => {
    const free = 500 * MB
    const low = await checkSpace(free - SPACE_MARGIN_BYTES / 2, storage(free + 100 * MB, 100 * MB))
    expect(low).toEqual({ kind: 'low', free })
    await expect(checkSpace(free + 1, storage(free + 100 * MB, 100 * MB))).rejects.toThrow(InsufficientSpaceError)
    await expect(checkSpace(free + 1, storage(free))).rejects.toThrow(/needs 501 MB.*about 500 MB more/)
  })

  it('goes ahead when the browser gives no estimate', async () => {
    expect(await checkSpace(10 * GB, undefined)).toEqual({ kind: 'ok' })
    expect(await checkSpace(10 * GB, storage(undefined))).toEqual({ kind: 'ok' })
    const broken: StorageLike = { estimate: () => Promise.reject(new Error('nope')) }
    expect(await checkSpace(10 * GB, broken)).toEqual({ kind: 'ok' })
  })

  it('asks for persistent storage for a large file that does not fit, then estimates again', async () => {
    const s = storage(2 * GB, 0, 20 * GB)
    expect(await checkSpace(3 * GB, s)).toEqual({ kind: 'ok' })
    expect(s.persists).toBe(1)

    // Small files never prompt (Firefox asks the user).
    const small = storage(10 * MB, 0, 20 * GB)
    await expect(checkSpace(PERSIST_MIN_BYTES - 1, small)).rejects.toThrow(InsufficientSpaceError)
    expect(small.persists).toBe(0)

    // Not granted: still refused.
    const denied = storage(2 * GB)
    await expect(checkSpace(3 * GB, denied)).rejects.toThrow(InsufficientSpaceError)
    expect(denied.persists).toBe(1)
  })

  it('stops waiting for a persist prompt nobody answers', async () => {
    vi.useFakeTimers()
    try {
      const s: StorageLike = {
        estimate: async () => ({ quota: 2 * GB, usage: 0 }),
        persist: () => new Promise<boolean>(() => {}),
      }
      const check = checkSpace(3 * GB, s, { persistWaitMs: 1000 })
      const settled = expect(check).rejects.toThrow(InsufficientSpaceError)
      await vi.advanceTimersByTimeAsync(1000)
      await settled
    } finally {
      vi.useRealTimers()
    }
  })
})
