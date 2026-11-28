import { afterEach, describe, expect, it, vi } from 'vitest'
import { MEMORY_MAX_BYTES, MEMORY_WARN_BYTES, MemoryChunkStore } from './memory'
import { ChunkStoreError, type ChunkStoreMeta, type ExportHandle } from './types'

const CHUNK = 8

/** 4 chunks of 8 bytes, the last one partial (5 bytes). */
function meta(overrides: Partial<ChunkStoreMeta> = {}): ChunkStoreMeta {
  const size = overrides.size ?? 3 * CHUNK + 5
  return {
    name: 'out.bin',
    size,
    mimeType: 'application/x-test',
    chunkSize: CHUNK,
    chunkCount: Math.ceil(size / (overrides.chunkSize ?? CHUNK)),
    ...overrides,
  }
}

/** The whole file: byte k is k (mod 256). */
const fileBytes = (size: number) => Uint8Array.from({ length: size }, (_, k) => k & 0xff)
const chunkOf = (file: Uint8Array, i: number) => file.slice(i * CHUNK, (i + 1) * CHUNK)

function fakeHandle() {
  const written: Blob[] = []
  const writable = {
    write: vi.fn(async (b: Blob) => { written.push(b) }),
    close: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
  }
  const handle: ExportHandle = { createWritable: vi.fn(async () => writable) }
  return { handle, writable, written }
}

async function filledStore() {
  const m = meta()
  const file = fileBytes(m.size)
  const store = new MemoryChunkStore(m)
  for (const i of [2, 0, 3, 1]) await store.put(i, chunkOf(file, i))
  return { store, file }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('MemoryChunkStore', () => {
  it('accepts chunks out of order and reads them back', async () => {
    const m = meta()
    const file = fileBytes(m.size)
    const store = new MemoryChunkStore(m)
    expect(store.kind).toBe('memory')

    await store.put(3, chunkOf(file, 3))
    await store.put(1, chunkOf(file, 1))
    expect(store.has(3)).toBe(true)
    expect(store.has(0)).toBe(false)
    expect(await store.get(3)).toEqual(chunkOf(file, 3))
    expect(await store.get(1)).toEqual(chunkOf(file, 1))
    await expect(store.get(0)).rejects.toThrow(ChunkStoreError)
  })

  it('reports the bitfield and completeness', async () => {
    const m = meta({ size: 9 * CHUNK + 1 }) // 10 chunks -> 2 bytes
    const store = new MemoryChunkStore(m)
    const file = fileBytes(m.size)
    expect(store.bitfield()).toEqual(new Uint8Array([0, 0]))

    await store.put(9, chunkOf(file, 9))
    await store.put(0, chunkOf(file, 0))
    expect(store.bitfield()).toEqual(new Uint8Array([0b1000_0000, 0b0100_0000]))
    expect(store.isComplete()).toBe(false)

    for (let i = 1; i < 9; i++) await store.put(i, chunkOf(file, i))
    expect(store.bitfield()).toEqual(new Uint8Array([0xff, 0b1100_0000]))
    expect(store.isComplete()).toBe(true)
  })

  it('ignores a duplicate put and keeps the first copy', async () => {
    const store = new MemoryChunkStore(meta())
    const first = new Uint8Array(CHUNK).fill(1)
    await store.put(0, first)
    first.fill(9) // the store keeps its own copy
    await store.put(0, new Uint8Array(CHUNK).fill(2))
    expect(await store.get(0)).toEqual(new Uint8Array(CHUNK).fill(1))
  })

  it('rejects out-of-range indexes and wrong lengths, including the partial last chunk', async () => {
    const store = new MemoryChunkStore(meta())
    await expect(store.put(-1, new Uint8Array(CHUNK))).rejects.toThrow(ChunkStoreError)
    await expect(store.put(4, new Uint8Array(CHUNK))).rejects.toThrow(ChunkStoreError)
    await expect(store.put(0.5, new Uint8Array(CHUNK))).rejects.toThrow(ChunkStoreError)
    await expect(store.put(0, new Uint8Array(CHUNK - 1))).rejects.toThrow(/expected 8/)
    await expect(store.put(3, new Uint8Array(CHUNK))).rejects.toThrow(/expected 5/)
    await store.put(3, new Uint8Array(5))
    expect(store.bitfield()).toEqual(new Uint8Array([0b0001_0000]))
  })

  it('rejects an inconsistent layout', () => {
    expect(() => new MemoryChunkStore(meta({ chunkCount: 3 }))).toThrow(ChunkStoreError)
    expect(() => new MemoryChunkStore(meta({ chunkSize: 0 }))).toThrow(ChunkStoreError)
  })

  it('handles an empty file', async () => {
    const store = new MemoryChunkStore(meta({ size: 0, chunkCount: 0 }))
    expect(store.isComplete()).toBe(true)
    const { handle, written } = fakeHandle()
    await store.export({ kind: 'handle', handle })
    expect(written[0].size).toBe(0)
  })

  it('exports the assembled bytes to a picked handle, then stays readable until abort', async () => {
    const { store, file } = await filledStore()
    const { handle, writable, written } = fakeHandle()
    await store.export({ kind: 'handle', handle })

    expect(written).toHaveLength(1)
    expect(written[0].type).toBe('application/x-test')
    expect(new Uint8Array(await written[0].arrayBuffer())).toEqual(file)
    expect(writable.close).toHaveBeenCalledOnce()

    // Sealed: reads keep working for other peers, writes don't.
    expect(store.has(0)).toBe(true)
    expect(store.isComplete()).toBe(true)
    expect(await store.get(0)).toEqual(file.subarray(0, CHUNK))
    await expect(store.put(0, new Uint8Array(CHUNK))).rejects.toThrow(ChunkStoreError)

    await store.abort()
    expect(() => store.bitfield()).toThrow(ChunkStoreError)
    expect(store.has(0)).toBe(false)
  })

  it('aborts the writable and stays exportable if writing fails', async () => {
    const { store, file } = await filledStore()
    const bad = fakeHandle()
    bad.writable.write.mockRejectedValueOnce(new Error('disk full'))
    await expect(store.export({ kind: 'handle', handle: bad.handle })).rejects.toThrow('disk full')
    expect(bad.writable.abort).toHaveBeenCalledOnce()

    const good = fakeHandle()
    await store.export({ kind: 'handle', handle: good.handle })
    expect(new Uint8Array(await good.written[0].arrayBuffer())).toEqual(file)
  })

  it('exports as a download', async () => {
    const { store, file } = await filledStore()
    let blob: Blob | undefined
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => { blob = b as Blob; return 'blob:test' })
    let downloadName = ''
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloadName = this.download
    })

    await store.export({ kind: 'download' })
    expect(downloadName).toBe('out.bin')
    expect(new Uint8Array(await blob!.arrayBuffer())).toEqual(file)
  })

  it('refuses to export an incomplete file', async () => {
    const store = new MemoryChunkStore(meta())
    await store.put(0, new Uint8Array(CHUNK))
    await expect(store.export({ kind: 'download' })).rejects.toThrow(/incomplete/)
  })

  it('makes every call except abort throw after abort', async () => {
    const { store } = await filledStore()
    await store.abort()
    await store.abort()
    expect(store.has(0)).toBe(false)
    expect(store.isComplete()).toBe(false)
    expect(() => store.bitfield()).toThrow(ChunkStoreError)
    await expect(store.get(0)).rejects.toThrow(ChunkStoreError)
    await expect(store.put(0, new Uint8Array(CHUNK))).rejects.toThrow(ChunkStoreError)
    await expect(store.export({ kind: 'download' })).rejects.toThrow(ChunkStoreError)
  })

  it('warns for large files and refuses huge ones', () => {
    const big = (size: number) => meta({ size, chunkSize: 64 * 1024, chunkCount: Math.ceil(size / (64 * 1024)) })
    expect(new MemoryChunkStore(big(MEMORY_WARN_BYTES - 1)).largeFileWarning).toBe(false)
    expect(new MemoryChunkStore(big(MEMORY_WARN_BYTES)).largeFileWarning).toBe(true)
    expect(new MemoryChunkStore(big(MEMORY_MAX_BYTES - 1)).largeFileWarning).toBe(true)
    expect(() => new MemoryChunkStore(big(MEMORY_MAX_BYTES))).toThrow(/too large/)
  })
})
