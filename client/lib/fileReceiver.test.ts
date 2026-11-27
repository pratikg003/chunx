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
  let signalFirstWrite = () => {}
  const firstWrite = new Promise<void>((r) => { signalFirstWrite = r })
  const writable = {
    async write(data: Uint8Array) {
      signalFirstWrite()
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, delayMs))
      log.push(`write:${data[0]}`)
      inFlight--
    },
    close: vi.fn(async () => { log.push('close') }),
    abort: vi.fn(async () => {}),
  }
  return { writable, log, firstWrite, maxInFlight: () => maxInFlight }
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

  it('keeps order when chunks keep arriving while buffered chunks are being flushed', async () => {
    const { writable, log, firstWrite, maxInFlight } = slowWritable(10)
    installSavePicker(writable)
    const receiver = new FileReceiver()
    const onComplete = vi.fn()
    receiver.onReceiveComplete(onComplete)
    receiver.onIncomingFileReceived(() => {})

    // User is slow to click Save: three chunks are buffered.
    await Promise.all([fileStart(6), chunk(1), chunk(2), chunk(3)].map((m) => receiver.handleMessage(m)))

    // User clicks Save; while the buffer is being flushed, the rest arrives.
    const accepted = receiver.acceptFile()
    await firstWrite
    const rest = [chunk(4), chunk(5), chunk(6), FILE_END].map((m) => receiver.handleMessage(m))

    expect(await accepted).toBe(true)
    await Promise.all(rest)

    expect(maxInFlight()).toBe(1)
    expect(log).toEqual(['write:1', 'write:2', 'write:3', 'write:4', 'write:5', 'write:6', 'close'])
    expect(onComplete).toHaveBeenCalledTimes(1)
  })
})

describe('FileReceiver (save picker cancelled or failing)', () => {
  function spyOnBlobDownload() {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:test')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    return { createObjectURL, click }
  }

  function installPicker(impl: () => Promise<unknown>) {
    Object.defineProperty(window, 'showSaveFilePicker', { value: vi.fn(impl), configurable: true })
  }

  it('declines the file when the user cancels the picker: nothing is saved', async () => {
    installPicker(async () => { throw new DOMException('The user aborted a request.', 'AbortError') })
    const download = spyOnBlobDownload()
    const receiver = new FileReceiver()
    const onComplete = vi.fn()
    const onProgress = vi.fn()
    receiver.onReceiveComplete(onComplete)
    receiver.onIncomingFileReceived(() => {})

    await receiver.handleMessage(fileStart(3))
    await receiver.handleMessage(chunk(1))
    receiver.onReceiveProgress(onProgress)

    expect(await receiver.acceptFile()).toBe(false)

    // Rest of the declined transfer is ignored.
    await Promise.all([receiver.handleMessage(chunk(2)), receiver.handleMessage(chunk(3)), receiver.handleMessage(FILE_END)])

    expect(onProgress).not.toHaveBeenCalled()
    expect(onComplete).not.toHaveBeenCalled()
    expect(download.createObjectURL).not.toHaveBeenCalled()
    expect(download.click).not.toHaveBeenCalled()
  })

  it('declines when cancelled after FILE_END already arrived', async () => {
    installPicker(async () => { throw new DOMException('cancelled', 'AbortError') })
    const download = spyOnBlobDownload()
    const receiver = new FileReceiver()
    const onComplete = vi.fn()
    receiver.onReceiveComplete(onComplete)
    receiver.onIncomingFileReceived(() => {})

    await Promise.all([receiver.handleMessage(fileStart(1)), receiver.handleMessage(chunk(1)), receiver.handleMessage(FILE_END)])

    expect(await receiver.acceptFile()).toBe(false)
    expect(onComplete).not.toHaveBeenCalled()
    expect(download.click).not.toHaveBeenCalled()
  })

  it('receives the next file normally after one was declined', async () => {
    installPicker(async () => { throw new DOMException('cancelled', 'AbortError') })
    const receiver = new FileReceiver()
    const onComplete = vi.fn()
    receiver.onReceiveComplete(onComplete)
    receiver.onIncomingFileReceived(() => {})

    await receiver.handleMessage(fileStart(1))
    expect(await receiver.acceptFile()).toBe(false)
    await Promise.all([receiver.handleMessage(chunk(9)), receiver.handleMessage(FILE_END)])

    const { writable, log } = slowWritable(1)
    installSavePicker(writable)
    await receiver.handleMessage(fileStart(2))
    expect(await receiver.acceptFile()).toBe(true)
    await Promise.all([receiver.handleMessage(chunk(1)), receiver.handleMessage(chunk(2)), receiver.handleMessage(FILE_END)])

    expect(log).toEqual(['write:1', 'write:2', 'close'])
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

  it('still falls back to a blob download when the picker fails for another reason', async () => {
    installPicker(async () => { throw new DOMException('not allowed', 'SecurityError') })
    const download = spyOnBlobDownload()
    const receiver = new FileReceiver()
    const onComplete = vi.fn()
    receiver.onReceiveComplete(onComplete)
    receiver.onIncomingFileReceived(() => {})

    await Promise.all([receiver.handleMessage(fileStart(1)), receiver.handleMessage(chunk(1)), receiver.handleMessage(FILE_END)])

    expect(await receiver.acceptFile()).toBe(true)
    expect(download.click).toHaveBeenCalledTimes(1)
    expect(onComplete).toHaveBeenCalledWith('out.bin')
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
