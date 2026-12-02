import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionConnection, type ConnectionStatus, type SocketClientLike } from './sessionConnection'
import type { SocketStatus } from './signalingClient'
import type { ClientMessage, ServerMessage } from './types'

/** A SignalingClient stand-in the test opens and drops by hand. */
class FakeClient implements SocketClientLike {
  status: SocketStatus = 'connecting'
  sent: ClientMessage[] = []
  closed = false
  private messages = new Set<(msg: ServerMessage) => void>()
  private statuses = new Set<(s: SocketStatus) => void>()
  private opens = new Set<() => void>()

  send(msg: ClientMessage) {
    if (this.status !== 'open') return false
    this.sent.push(msg)
    return true
  }
  onMessage(h: (msg: ServerMessage) => void) { this.messages.add(h); return () => { this.messages.delete(h) } }
  onStatus(cb: (s: SocketStatus) => void) { this.statuses.add(cb); return () => { this.statuses.delete(cb) } }
  onOpen(cb: () => void) { this.opens.add(cb); return () => { this.opens.delete(cb) } }
  close() {
    this.closed = true
    this.set('closed')
  }

  open() {
    this.set('open')
    for (const cb of this.opens) cb()
  }
  drop() { this.set('reconnecting') }
  deliver(msg: ServerMessage) { for (const h of this.messages) h(msg) }
  private set(s: SocketStatus) {
    this.status = s
    for (const cb of this.statuses) cb(s)
  }
}

const JOINED: ServerMessage = { type: 'JOINED', peerId: 'me', resumeToken: 'secret', peers: [], broadcastHolder: null }
const OFFER: ClientMessage = { type: 'OFFER', to: 'peer', sdp: { type: 'offer', sdp: 'x' } }

let client: FakeClient
let holding: boolean
let statuses: ConnectionStatus[]
let received: ServerMessage[]
let conn: SessionConnection

beforeEach(() => {
  vi.useFakeTimers()
  client = new FakeClient()
  holding = false
  statuses = []
  received = []
  conn = new SessionConnection({ code: 'ABCDE', client, holding: () => holding })
  conn.onStatus((s) => statuses.push(s))
  conn.onMessage((m) => received.push(m))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('SessionConnection', () => {
  it('joins on the first socket and resumes as the same member on the next', () => {
    client.open()
    expect(client.sent).toEqual([{ type: 'JOIN_SESSION', code: 'ABCDE' }])
    client.deliver(JOINED)
    expect(conn.status).toBe('connected')
    expect(received).toEqual([JOINED])

    client.drop()
    expect(conn.status).toBe('reconnecting')
    holding = true
    client.open()
    expect(client.sent.at(-1)).toEqual({ type: 'RESUME_SESSION', code: 'ABCDE', peerId: 'me', resumeToken: 'secret', holding: true })
    client.deliver({ type: 'RESUMED', connect: [] })
    expect(conn.status).toBe('connected')
    expect(statuses).toEqual(['connected', 'reconnecting', 'connected'])
  })

  it('holds what is sent while out, and sends it after RESUMED', () => {
    conn.send(OFFER) // before JOINED
    client.open()
    expect(client.sent).toEqual([{ type: 'JOIN_SESSION', code: 'ABCDE' }])
    client.deliver(JOINED)
    expect(client.sent.at(-1)).toEqual(OFFER)

    client.drop()
    conn.send({ type: 'BROADCAST_RELEASE' })
    client.open()
    expect(client.sent.at(-1)?.type).toBe('RESUME_SESSION') // not the release yet
    client.deliver({ type: 'RESUMED', connect: [] })
    expect(client.sent.at(-1)).toEqual({ type: 'BROADCAST_RELEASE' })
  })

  it('says the server is unreachable after 10 s without getting back in', () => {
    client.open()
    client.deliver(JOINED)
    client.drop()
    vi.advanceTimersByTime(9_999)
    expect(conn.status).toBe('reconnecting')
    vi.advanceTimersByTime(1)
    expect(conn.status).toBe('unreachable')

    client.open()
    client.deliver({ type: 'RESUMED', connect: [] })
    expect(conn.status).toBe('connected')
    vi.advanceTimersByTime(60_000)
    expect(conn.status).toBe('connected')
  })

  it('is unreachable when the first connection never comes up either', () => {
    vi.advanceTimersByTime(10_000)
    expect(conn.status).toBe('unreachable')
  })

  it('is lost when the server refuses the resume, and stops the socket', () => {
    client.open()
    client.deliver(JOINED)
    client.drop()
    client.open()
    client.deliver({ type: 'RESUME_FAILED' })
    expect(conn.status).toBe('lost')
    expect(client.closed).toBe(true)
    expect(received.at(-1)).toEqual({ type: 'RESUME_FAILED' })
    conn.send(OFFER) // dropped
    expect(client.sent.filter((m) => m.type === 'OFFER')).toEqual([])
  })

  it('stops on an unknown or full session instead of joining again and again', () => {
    client.open()
    client.deliver({ type: 'SESSION_NOT_FOUND' })
    expect(conn.status).toBe('closed')
    expect(client.closed).toBe(true)
    expect(received).toEqual([{ type: 'SESSION_NOT_FOUND' }])
  })

  it('stops when the first join is rate-limited', () => {
    client.open()
    client.deliver({ type: 'RATE_LIMITED', retryAfterMs: 6000 })
    expect(conn.status).toBe('closed')
    expect(client.closed).toBe(true)
    expect(received).toEqual([{ type: 'RATE_LIMITED', retryAfterMs: 6000 }])
  })

  it('asks again after the wait when a resume is rate-limited, still a member meanwhile', () => {
    client.open()
    client.deliver(JOINED)
    client.drop()
    client.open()
    client.deliver({ type: 'RATE_LIMITED', retryAfterMs: 6000 })
    expect(conn.status).toBe('reconnecting')
    const resumes = () => client.sent.filter((m) => m.type === 'RESUME_SESSION').length
    expect(resumes()).toBe(1)
    vi.advanceTimersByTime(5_999)
    expect(resumes()).toBe(1)
    vi.advanceTimersByTime(1)
    expect(resumes()).toBe(2)
    client.deliver({ type: 'RESUMED', connect: [] })
    expect(conn.status).toBe('connected')
    expect(received.map((m) => m.type)).toEqual(['JOINED', 'RESUMED'])
  })
})
