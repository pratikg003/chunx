import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sendFile } from './fileSender'
import { decodeFrame, HEADER_SIZE } from './frame'
import { CHUNK_SIZE } from './transferConstants'
import type { SendProgress } from './types'

const PAUSE_THRESHOLD = 1024 * 1024
const RESUME_THRESHOLD = 256 * 1024

/** Minimal RTCDataChannel stand-in that simulates bufferedAmount. */
class FakeDataChannel {
  sent: Array<string | ArrayBuffer> = []
  bufferedAmount = 0
  bufferedAmountLowThreshold = 0
  onbufferedamountlow: (() => void) | null = null

  send(data: string | ArrayBuffer) {
    this.sent.push(data)
    if (typeof data !== 'string') this.bufferedAmount += data.byteLength
  }

  /** Simulate the network flushing the buffer. */
  drain() {
    this.bufferedAmount = 0
    this.onbufferedamountlow?.()
  }

  get chunks() {
    return this.sent.filter((m): m is ArrayBuffer => typeof m !== 'string')
  }

  get controls() {
    return this.sent.filter((m): m is string => typeof m === 'string').map((m) => JSON.parse(m))
  }
}

const asDC = (dc: FakeDataChannel) => dc as unknown as RTCDataChannel
const ID = '0123456789abcdef0123456789abcdef'
const makeFile = (size: number) => new File([new Uint8Array(size)], 'test.bin', { type: 'application/x-test' })

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('sendFile', () => {
  it('sends MANIFEST, one framed chunk per slice, then FILE_END', async () => {
    const dc = new FakeDataChannel()
    const progress: SendProgress[] = []
    const size = 2 * CHUNK_SIZE + 100
    const content = Uint8Array.from({ length: size }, (_, i) => (i * 7) & 0xff)
    const file = new File([content], 'test.bin', { type: 'application/x-test' })

    await sendFile({ dc: asDC(dc), file, transferId: ID, onProgress: (p) => progress.push(p) })

    expect(typeof dc.sent[0]).toBe('string')
    expect(typeof dc.sent.at(-1)).toBe('string')
    expect(dc.controls).toEqual([
      { type: 'MANIFEST', transferId: ID, name: 'test.bin', size, mimeType: 'application/x-test', chunkSize: CHUNK_SIZE, chunkCount: 3 },
      { type: 'FILE_END', transferId: ID },
    ])

    const frames = dc.chunks.map(decodeFrame)
    expect(dc.chunks.map((c) => c.byteLength)).toEqual([CHUNK_SIZE, CHUNK_SIZE, 100].map((n) => n + HEADER_SIZE))
    expect(frames.map((f) => f.transferId)).toEqual([ID, ID, ID])
    expect(frames.map((f) => f.chunkIndex)).toEqual([0, 1, 2])
    const reassembled = new Uint8Array(size)
    frames.forEach((f) => reassembled.set(f.payload, f.chunkIndex * CHUNK_SIZE))
    expect(reassembled).toEqual(content)
    expect(progress.at(-1)).toMatchObject({ percent: 100, chunksSent: 3, chunksTotal: 3 })
  })

  it('sends a MANIFEST with zero chunks for an empty file', async () => {
    const dc = new FakeDataChannel()
    await sendFile({ dc: asDC(dc), file: makeFile(0), transferId: ID, onProgress: () => {} })

    expect(dc.chunks).toHaveLength(0)
    expect(dc.controls.map((m) => [m.type, m.chunkCount])).toEqual([['MANIFEST', 0], ['FILE_END', undefined]])
  })

  it('pauses above the buffer limit and resumes when it drains', async () => {
    const dc = new FakeDataChannel()
    const totalChunks = 20
    let settled = false
    const done = sendFile({ dc: asDC(dc), file: makeFile(totalChunks * CHUNK_SIZE), transferId: ID, onProgress: () => {} })
      .finally(() => { settled = true })

    await vi.waitFor(() => expect(dc.onbufferedamountlow).not.toBeNull())

    // Frames are CHUNK_SIZE + header, so 16 of them already exceed 1 MB.
    const expectedBeforePause = Math.ceil((PAUSE_THRESHOLD + 1) / (CHUNK_SIZE + HEADER_SIZE))
    expect(dc.chunks).toHaveLength(expectedBeforePause)
    expect(dc.bufferedAmountLowThreshold).toBe(RESUME_THRESHOLD)

    // Stays paused while the buffer is full.
    await new Promise((r) => setTimeout(r, 30))
    expect(dc.chunks).toHaveLength(expectedBeforePause)
    expect(settled).toBe(false)

    dc.drain()
    await done

    expect(dc.chunks).toHaveLength(totalChunks)
    expect(dc.controls.at(-1)).toEqual({ type: 'FILE_END', transferId: ID })
  })

  it('stops sending when aborted', async () => {
    const dc = new FakeDataChannel()
    const controller = new AbortController()

    const result = sendFile({
      dc: asDC(dc),
      file: makeFile(10 * CHUNK_SIZE),
      transferId: ID,
      signal: controller.signal,
      onProgress: (p) => { if (p.chunksSent === 2) controller.abort() },
    })

    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(dc.chunks).toHaveLength(2)
    expect(dc.controls.map((m) => m.type)).toEqual(['MANIFEST'])
  })

  it('stops when aborted while paused on a full buffer', async () => {
    const dc = new FakeDataChannel()
    const controller = new AbortController()
    const result = sendFile({ dc: asDC(dc), file: makeFile(40 * CHUNK_SIZE), transferId: ID, signal: controller.signal, onProgress: () => {} })

    await vi.waitFor(() => expect(dc.onbufferedamountlow).not.toBeNull())
    const sentBeforeAbort = dc.chunks.length
    controller.abort()

    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(dc.chunks).toHaveLength(sentBeforeAbort)
    expect(dc.onbufferedamountlow).toBeNull()
    expect(dc.controls.map((m) => m.type)).toEqual(['MANIFEST'])
  })
})
