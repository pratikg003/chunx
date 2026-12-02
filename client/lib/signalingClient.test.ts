import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { backoffDelay, SignalingClient, type SocketLike, type SocketStatus } from './signalingClient'

class FakeSocket implements SocketLike {
  readyState = 0
  sent: unknown[] = []
  closed = false
  onopen: ((ev: Event) => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  onerror: ((ev: Event) => void) | null = null
  onclose: ((ev: CloseEvent) => void) | null = null
  send(data: string) { this.sent.push(JSON.parse(data)) }
  closeCode: number | undefined
  close(code?: number) {
    this.closed = true
    this.closeCode = code
  }

  open() {
    this.readyState = 1
    this.onopen?.(new Event('open'))
  }
  receive(msg: object) { this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent) }
  drop() {
    this.readyState = 3
    this.onclose?.({} as CloseEvent)
  }
}

let sockets: FakeSocket[]
let statuses: SocketStatus[]

function client(opts: { reconnect?: boolean; random?: () => number } = {}) {
  const c = new SignalingClient('ws://test', {
    createSocket: () => {
      const ws = new FakeSocket()
      sockets.push(ws)
      return ws
    },
    random: opts.random ?? (() => 0.5),
    reconnect: opts.reconnect,
  })
  c.onStatus((s) => statuses.push(s))
  return c
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  sockets = []
  statuses = []
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('backoffDelay', () => {
  it('doubles from 0.5 s to a 10 s cap, varied by ±20%', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((n) => backoffDelay(n, 0.5))).toEqual([500, 1000, 2000, 4000, 8000, 10000, 10000])
    expect(backoffDelay(0, 0)).toBe(400)
    expect(backoffDelay(0, 0.999999)).toBe(600)
    expect(backoffDelay(10, 0)).toBe(8000)
  })
})

describe('SignalingClient', () => {
  it('sends only while open and answers PING with PONG', () => {
    const c = client()
    const handler = vi.fn()
    c.onMessage(handler)
    expect(c.send({ type: 'CREATE_SESSION' })).toBe(false)
    sockets[0].open()
    expect(c.status).toBe('open')
    expect(c.send({ type: 'CREATE_SESSION' })).toBe(true)

    sockets[0].receive({ type: 'PING' })
    sockets[0].receive({ type: 'SESSION_CREATED', code: 'ABCDE' })
    expect(sockets[0].sent).toEqual([{ type: 'CREATE_SESSION' }, { type: 'PONG' }])
    expect(handler).toHaveBeenCalledExactlyOnceWith({ type: 'SESSION_CREATED', code: 'ABCDE' })
  })

  it('reconnects after an unexpected close, backing off and resetting once connected', () => {
    const c = client()
    const opened = vi.fn()
    c.onOpen(opened)
    sockets[0].open()
    sockets[0].drop()
    expect(c.status).toBe('reconnecting')

    vi.advanceTimersByTime(499)
    expect(sockets).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(sockets).toHaveLength(2)

    // Failed attempts wait longer each time.
    sockets[1].drop()
    vi.advanceTimersByTime(999)
    expect(sockets).toHaveLength(2)
    vi.advanceTimersByTime(1)
    expect(sockets).toHaveLength(3)

    sockets[2].open()
    expect(opened).toHaveBeenCalledTimes(2)
    expect(statuses).toEqual(['open', 'reconnecting', 'open'])

    // Connected again: the next loss starts from 0.5 s.
    sockets[2].drop()
    vi.advanceTimersByTime(500)
    expect(sockets).toHaveLength(4)
  })

  it('stops for good on close(), and ignores the old socket', () => {
    const c = client()
    sockets[0].open()
    c.close()
    expect(sockets[0].closed).toBe(true)
    expect(sockets[0].closeCode).toBe(1000) // the server lets us go at once
    expect(c.status).toBe('closed')
    sockets[0].drop()
    vi.advanceTimersByTime(60_000)
    expect(sockets).toHaveLength(1)
    expect(c.send({ type: 'PONG' })).toBe(false)
  })

  it('close() during a backoff cancels the retry', () => {
    const c = client()
    sockets[0].drop()
    c.close()
    vi.advanceTimersByTime(60_000)
    expect(sockets).toHaveLength(1)
  })

  it('without reconnect, a close is final', () => {
    const c = client({ reconnect: false })
    sockets[0].drop()
    expect(c.status).toBe('closed')
    vi.advanceTimersByTime(60_000)
    expect(sockets).toHaveLength(1)
  })

  it('treats a socket that hears nothing for 70 s as dead', () => {
    const c = client()
    sockets[0].open()
    vi.advanceTimersByTime(60_000)
    sockets[0].receive({ type: 'PING' }) // anything resets the clock
    vi.advanceTimersByTime(69_999)
    expect(c.status).toBe('open')
    vi.advanceTimersByTime(1)
    expect(c.status).toBe('reconnecting')
    expect(sockets[0].closed).toBe(true)
    expect(sockets[0].closeCode).toBe(4000) // not 1000: the server should hold our place
    vi.advanceTimersByTime(500)
    expect(sockets).toHaveLength(2)
  })
})
