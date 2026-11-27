import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CHUNK_SIZE, sendFile } from './fileSender'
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
const makeFile = (size: number) => new File([new Uint8Array(size)], 'test.bin', { type: 'application/x-test' })

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('sendFile', () => {
  it('sends FILE_START, correctly sized chunks, then FILE_END', async () => {
    const dc = new FakeDataChannel()
    const progress: SendProgress[] = []

    await sendFile({ dc: asDC(dc), file: makeFile(2 * CHUNK_SIZE + 100), onProgress: (p) => progress.push(p) })

    expect(typeof dc.sent[0]).toBe('string')
    expect(typeof dc.sent.at(-1)).toBe('string')
    expect(dc.controls).toEqual([
      { type: 'FILE_START', name: 'test.bin', size: 2 * CHUNK_SIZE + 100, mimeType: 'application/x-test', totalChunks: 3 },
      { type: 'FILE_END', name: 'test.bin' },
    ])
    expect(dc.chunks.map((c) => c.byteLength)).toEqual([CHUNK_SIZE, CHUNK_SIZE, 100])
    expect(progress.at(-1)).toMatchObject({ percent: 100, chunksSent: 3, chunksTotal: 3 })
  })

  it('pauses above the buffer limit and resumes when it drains', async () => {
    const dc = new FakeDataChannel()
    const totalChunks = 20
    let settled = false
    const done = sendFile({ dc: asDC(dc), file: makeFile(totalChunks * CHUNK_SIZE), onProgress: () => {} })
      .finally(() => { settled = true })

    await vi.waitFor(() => expect(dc.onbufferedamountlow).not.toBeNull())

    // 16 chunks = exactly 1 MB (not over the limit); the 17th pushes it over.
    const expectedBeforePause = Math.floor(PAUSE_THRESHOLD / CHUNK_SIZE) + 1
    expect(dc.chunks).toHaveLength(expectedBeforePause)
    expect(dc.bufferedAmountLowThreshold).toBe(RESUME_THRESHOLD)

    // Stays paused while the buffer is full.
    await new Promise((r) => setTimeout(r, 30))
    expect(dc.chunks).toHaveLength(expectedBeforePause)
    expect(settled).toBe(false)

    dc.drain()
    await done

    expect(dc.chunks).toHaveLength(totalChunks)
    expect(dc.controls.at(-1)).toEqual({ type: 'FILE_END', name: 'test.bin' })
  })

  it('stops sending when aborted', async () => {
    const dc = new FakeDataChannel()
    const controller = new AbortController()

    const result = sendFile({
      dc: asDC(dc),
      file: makeFile(10 * CHUNK_SIZE),
      signal: controller.signal,
      onProgress: (p) => { if (p.chunksSent === 2) controller.abort() },
    })

    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(dc.chunks).toHaveLength(2)
    expect(dc.controls.map((m) => m.type)).toEqual(['FILE_START'])
  })
})
