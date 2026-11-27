import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileReceiver } from './fileReceiver'

/** A chunk whose every byte is `marker`, so write order is easy to check. */
const chunk = (marker: number, size = 8) => new Uint8Array(size).fill(marker).buffer

const fileStart = (totalChunks: number, size = totalChunks * 8) => ({
  type: 'FILE_START',
  name: 'out.bin',
  size,
  mimeType: 'application/x-test',
  totalChunks,
})
const FILE_END = { type: 'FILE_END', name: 'out.bin' }

/** Slow fake FileSystemWritableFileStream that tracks concurrency. */
function slowWritable(delayMs = 10) {
  const log: string[] = []
  let inFlight = 0
  let maxInFlight = 0
  const writable = {
    async write(data: Uint8Array) {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, delayMs))
      log.push(`write:${data[0]}`)
      inFlight--
    },
    close: vi.fn(async () => { log.push('close') }),
    abort: vi.fn(async () => {}),
  }
  return { writable, log, maxInFlight: () => maxInFlight }
}

function installSavePicker(writable: object) {
  const picker = vi.fn(async () => ({ createWritable: async () => writable }))
  Object.defineProperty(window, 'showSaveFilePicker', { value: picker, configurable: true })
  return picker
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).showSaveFilePicker
  vi.restoreAllMocks()
})

describe('FileReceiver (native File System Access path)', () => {
  it('processes messages one at a time, in order, even when writes are slow', async () => {
    const { writable, log, maxInFlight } = slowWritable()
    installSavePicker(writable)
    const receiver = new FileReceiver()
    const onComplete = vi.fn()
    receiver.onReceiveComplete(onComplete)
    receiver.onIncomingFileReceived(() => {})

    await receiver.handleMessage(fileStart(5))
    await receiver.acceptFile()

    // Fire everything without waiting, as DataChannel onmessage would.
    const results = [1, 2, 3, 4, 5].map((m) => receiver.handleMessage(chunk(m)))
    results.push(receiver.handleMessage(FILE_END))
    expect(await Promise.all(results)).toEqual([true, true, true, true, true, true])

    expect(maxInFlight()).toBe(1)
    expect(log).toEqual(['write:1', 'write:2', 'write:3', 'write:4', 'write:5', 'close'])
    expect(onComplete).toHaveBeenCalledTimes(1)
    expect(onComplete).toHaveBeenCalledWith('out.bin')
  })

  it('buffers chunks that arrive before the user accepts, then flushes them in order', async () => {
    const { writable, log } = slowWritable(1)
    const picker = installSavePicker(writable)
    const receiver = new FileReceiver()
    const onComplete = vi.fn()
    const onIncoming = vi.fn()
    receiver.onReceiveComplete(onComplete)
    receiver.onIncomingFileReceived(onIncoming)

    await Promise.all([
      receiver.handleMessage(fileStart(3)),
      receiver.handleMessage(chunk(1)),
      receiver.handleMessage(chunk(2)),
      receiver.handleMessage(chunk(3)),
      receiver.handleMessage(FILE_END),
    ])
    expect(onIncoming).toHaveBeenCalledWith({ name: 'out.bin', size: 24, mimeType: 'application/x-test', totalChunks: 3 })
    expect(log).toEqual([])
    expect(onComplete).not.toHaveBeenCalled()

    await receiver.acceptFile()

    expect(picker).toHaveBeenCalledWith({ suggestedName: 'out.bin' })
    expect(log).toEqual(['write:1', 'write:2', 'write:3', 'close'])
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

})

describe('FileReceiver (blob fallback)', () => {
  it('assembles chunks in order and triggers a download on FILE_END', async () => {
    expect('showSaveFilePicker' in window).toBe(false)

    let blob: Blob | undefined
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => { blob = b as Blob; return 'blob:test' })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    let downloadName = ''
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloadName = this.download
    })

    const receiver = new FileReceiver()
    const onComplete = vi.fn()
    receiver.onReceiveComplete(onComplete)

    await Promise.all([
      receiver.handleMessage(fileStart(3)),
      receiver.handleMessage(chunk(1)),
      receiver.handleMessage(chunk(2)),
      receiver.handleMessage(chunk(3)),
      receiver.handleMessage(FILE_END),
    ])

    expect(blob).toBeDefined()
    expect(blob!.type).toBe('application/x-test')
    const bytes = new Uint8Array(await blob!.arrayBuffer())
    expect(bytes.length).toBe(24)
    expect([bytes[0], bytes[8], bytes[16]]).toEqual([1, 2, 3])
    expect(downloadName).toBe('out.bin')
    expect(onComplete).toHaveBeenCalledWith('out.bin')
  })
})
