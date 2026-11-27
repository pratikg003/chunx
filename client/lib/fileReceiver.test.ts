import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileReceiver } from './fileReceiver'
import { encodeFrame } from './frame'

const ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const ID2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const CHUNK = 8

/**
 * Frame for chunk `index` whose every payload byte is `marker`, so write order
 * is easy to check. By default chunk i carries marker i + 1.
 */
const chunk = (marker: number, { index = marker - 1, size = CHUNK, id = ID } = {}) =>
  encodeFrame({ transferId: id, chunkIndex: index, payload: new Uint8Array(size).fill(marker) })

const manifest = (chunkCount: number, { size = chunkCount * CHUNK, id = ID } = {}) => ({
  type: 'MANIFEST',
  transferId: id,
  name: 'out.bin',
  size,
  mimeType: 'application/x-test',
  chunkSize: CHUNK,
  chunkCount,
})
const fileEnd = (id = ID) => ({ type: 'FILE_END', transferId: id })
const FILE_END = fileEnd()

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

    await receiver.handleMessage(manifest(5))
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
      receiver.handleMessage(manifest(3)),
      receiver.handleMessage(chunk(1)),
      receiver.handleMessage(chunk(2)),
      receiver.handleMessage(chunk(3)),
      receiver.handleMessage(FILE_END),
    ])
    expect(onIncoming).toHaveBeenCalledWith({ name: 'out.bin', size: 24, mimeType: 'application/x-test', chunkCount: 3 })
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
    await Promise.all([manifest(6), chunk(1), chunk(2), chunk(3)].map((m) => receiver.handleMessage(m)))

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
    const onCancelled = vi.fn()
    receiver.onReceiveComplete(onComplete)
    receiver.onIncomingFileReceived(() => {})
    receiver.onTransferCancelled(onCancelled)

    await receiver.handleMessage(manifest(3))
    await receiver.handleMessage(chunk(1))
    receiver.onReceiveProgress(onProgress)

    expect(await receiver.acceptFile()).toBe(false)
    expect(onCancelled).toHaveBeenCalledWith({ transferId: ID, fileName: 'out.bin', reason: 'declined' })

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

    await Promise.all([receiver.handleMessage(manifest(1)), receiver.handleMessage(chunk(1)), receiver.handleMessage(FILE_END)])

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

    await receiver.handleMessage(manifest(1))
    expect(await receiver.acceptFile()).toBe(false)
    await Promise.all([receiver.handleMessage(chunk(9, { index: 0 })), receiver.handleMessage(FILE_END)])

    const { writable, log } = slowWritable(1)
    installSavePicker(writable)
    await receiver.handleMessage(manifest(2, { id: ID2 }))
    expect(await receiver.acceptFile()).toBe(true)
    await Promise.all([
      receiver.handleMessage(chunk(1, { id: ID2 })),
      receiver.handleMessage(chunk(2, { id: ID2 })),
      receiver.handleMessage(fileEnd(ID2)),
    ])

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

    await Promise.all([receiver.handleMessage(manifest(1)), receiver.handleMessage(chunk(1)), receiver.handleMessage(FILE_END)])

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
      receiver.handleMessage(manifest(3)),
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

describe('FileReceiver (protocol v2 validation)', () => {
  function setup() {
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:test')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const receiver = new FileReceiver()
    const onComplete = vi.fn()
    const onCancelled = vi.fn()
    receiver.onReceiveComplete(onComplete)
    receiver.onTransferCancelled(onCancelled)
    return { receiver, onComplete, onCancelled, click }
  }

  const failedWith = { transferId: ID, fileName: 'out.bin', reason: 'failed' }

  it('fails the transfer on a chunk at an unexpected index', async () => {
    const { receiver, onComplete, onCancelled, click } = setup()

    await receiver.handleMessage(manifest(3))
    expect(await receiver.handleMessage(chunk(1))).toBe(true)
    expect(await receiver.handleMessage(chunk(3))).toBe(false) // index 2, expected 1
    await receiver.handleMessage(chunk(2))
    await receiver.handleMessage(FILE_END)

    expect(onCancelled).toHaveBeenCalledTimes(1)
    expect(onCancelled).toHaveBeenCalledWith(failedWith)
    expect(onComplete).not.toHaveBeenCalled()
    expect(click).not.toHaveBeenCalled()
  })

  it('fails the transfer on a chunk with the wrong length', async () => {
    const { receiver, onComplete, onCancelled } = setup()

    await receiver.handleMessage(manifest(2, { size: 12 })) // chunks of 8 and 4 bytes
    expect(await receiver.handleMessage(chunk(1))).toBe(true)
    expect(await receiver.handleMessage(chunk(2, { size: 8 }))).toBe(false)
    await receiver.handleMessage(FILE_END)

    expect(onCancelled).toHaveBeenCalledWith(failedWith)
    expect(onComplete).not.toHaveBeenCalled()
  })

  it('fails the transfer when FILE_END arrives before every chunk', async () => {
    const { receiver, onComplete, onCancelled, click } = setup()

    await Promise.all([manifest(3), chunk(1), chunk(2), FILE_END].map((m) => receiver.handleMessage(m)))

    expect(onCancelled).toHaveBeenCalledWith(failedWith)
    expect(onComplete).not.toHaveBeenCalled()
    expect(click).not.toHaveBeenCalled()
  })

  it('drops frames and FILE_END for another transfer without disturbing the current one', async () => {
    const { receiver, onComplete, onCancelled } = setup()
    let blob: Blob | undefined
    vi.mocked(URL.createObjectURL).mockImplementation((b) => { blob = b as Blob; return 'blob:test' })

    const results = await Promise.all([
      receiver.handleMessage(manifest(2)),
      receiver.handleMessage(chunk(1)),
      receiver.handleMessage(chunk(9, { index: 1, id: ID2 })),
      receiver.handleMessage(fileEnd(ID2)),
      receiver.handleMessage(chunk(2)),
      receiver.handleMessage(FILE_END),
    ])

    expect(results).toEqual([true, true, false, false, true, true])
    expect(onCancelled).not.toHaveBeenCalled()
    expect(onComplete).toHaveBeenCalledWith('out.bin')
    expect(Array.from(new Uint8Array(await blob!.arrayBuffer()))).toEqual([...Array(8).fill(1), ...Array(8).fill(2)])
  })

  it('drops malformed frames and frames that arrive before any MANIFEST', async () => {
    const { receiver, onCancelled } = setup()

    expect(await receiver.handleMessage(new ArrayBuffer(5))).toBe(false)
    expect(await receiver.handleMessage(chunk(1))).toBe(false)
    const badVersion = chunk(1)
    new Uint8Array(badVersion)[0] = 1
    await receiver.handleMessage(manifest(1))
    expect(await receiver.handleMessage(badVersion)).toBe(false)
    expect(onCancelled).not.toHaveBeenCalled()
  })

  it('ignores a malformed MANIFEST and the old FILE_START', async () => {
    const { receiver } = setup()

    expect(await receiver.handleMessage({ ...manifest(3), chunkCount: 4 })).toBe(false)
    expect(await receiver.handleMessage({ ...manifest(1), transferId: 'nope' })).toBe(false)
    expect(await receiver.handleMessage({ ...manifest(1), size: -1 })).toBe(false)
    expect(await receiver.handleMessage({ type: 'FILE_START', name: 'x', size: 1, totalChunks: 1 })).toBe(false)
  })

  it('completes a zero-byte file', async () => {
    const { receiver, onComplete, click } = setup()

    await Promise.all([manifest(0), FILE_END].map((m) => receiver.handleMessage(m)))

    expect(onComplete).toHaveBeenCalledWith('out.bin')
    expect(click).toHaveBeenCalledTimes(1)
  })

  it('aborts the native file when a transfer fails after accept', async () => {
    const { writable } = slowWritable(1)
    installSavePicker(writable)
    const { receiver, onCancelled, onComplete } = setup()
    receiver.onIncomingFileReceived(() => {})

    await receiver.handleMessage(manifest(2))
    expect(await receiver.acceptFile()).toBe(true)
    expect(await receiver.handleMessage(chunk(2))).toBe(false) // index 1, expected 0

    expect(writable.abort).toHaveBeenCalled()
    expect(writable.close).not.toHaveBeenCalled()
    expect(onCancelled).toHaveBeenCalledWith(failedWith)
    expect(onComplete).not.toHaveBeenCalled()
  })
})
