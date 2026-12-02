import type { ClientMessage, ServerMessage } from './types'

/**
 * The signaling WebSocket. Unless created with `reconnect: false`, it
 * reconnects after an unexpected close, with backoff: 0.5 s doubling to 10 s,
 * each delay varied by ±20% so a restarted server isn't hit by every client
 * at once. A socket that hears nothing (not even the server's 30 s PING) for
 * `silenceMs` is treated as dead too. What to send on each new connection is
 * up to the caller (`onOpen`); see sessionConnection.ts.
 */

export type SocketStatus = 'connecting' | 'open' | 'reconnecting' | 'closed'

type MessageHandler = (msg: ServerMessage) => void

/** The parts of `WebSocket` the client uses. */
export interface SocketLike {
  readonly readyState: number
  onopen: ((ev: Event) => void) | null
  onmessage: ((ev: MessageEvent) => void) | null
  onerror: ((ev: Event) => void) | null
  onclose: ((ev: CloseEvent) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(id: unknown): void
}

export interface SignalingClientOptions {
  /** Reconnect after an unexpected close (default true). */
  reconnect?: boolean
  createSocket?: (url: string) => SocketLike
  timers?: Timers
  random?: () => number
  /** Silence after which the socket counts as dead (default 70 s, a bit over two PINGs). */
  silenceMs?: number
}

const OPEN = 1
/**
 * Close codes. The server lets a member go at once on 1000 (and on 1001,
 * which the browser sends when the page goes away); on any other code it
 * holds the member's place in case it comes back.
 */
const CLOSE_LEAVING = 1000
const CLOSE_RECONNECTING = 4000
const BACKOFF_MIN_MS = 500
const BACKOFF_MAX_MS = 10_000
const JITTER = 0.2

const browserTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
}

/** Delay before reconnect attempt `attempt` (0-based), given a random number in [0, 1). */
export function backoffDelay(attempt: number, random: number): number {
  const base = Math.min(BACKOFF_MIN_MS * 2 ** attempt, BACKOFF_MAX_MS)
  return Math.round(base * (1 - JITTER + 2 * JITTER * random))
}

export class SignalingClient {
  private ws: SocketLike | null = null
  private handlers = new Set<MessageHandler>()
  private statusListeners = new Set<(status: SocketStatus) => void>()
  private openListeners = new Set<() => void>()
  private _status: SocketStatus = 'connecting'
  private attempt = 0
  private retryTimer: unknown = null
  private silenceTimer: unknown = null
  private readonly reconnect: boolean
  private readonly createSocket: (url: string) => SocketLike
  private readonly timers: Timers
  private readonly random: () => number
  private readonly silenceMs: number

  constructor(private url: string, opts: SignalingClientOptions = {}) {
    this.reconnect = opts.reconnect ?? true
    this.createSocket = opts.createSocket ?? ((u) => new WebSocket(u))
    this.timers = opts.timers ?? browserTimers
    this.random = opts.random ?? Math.random
    this.silenceMs = opts.silenceMs ?? 70_000
    this.connect()
  }

  get status(): SocketStatus { return this._status }

  /** Sends now if the socket is open. Returns false (and drops `msg`) otherwise. */
  send(msg: ClientMessage): boolean {
    if (this._status !== 'open' || this.ws?.readyState !== OPEN) return false
    this.ws.send(JSON.stringify(msg))
    return true
  }

  onMessage(handler: MessageHandler): () => void {
    this.handlers.add(handler)
    return () => { this.handlers.delete(handler) }
  }

  /** Called with every status change. */
  onStatus(cb: (status: SocketStatus) => void): () => void {
    this.statusListeners.add(cb)
    return () => { this.statusListeners.delete(cb) }
  }

  /** Called each time a socket opens, the first one included. */
  onOpen(cb: () => void): () => void {
    this.openListeners.add(cb)
    return () => { this.openListeners.delete(cb) }
  }

  /** Closes for good: no reconnect. The server treats it as leaving. */
  close() {
    if (this._status === 'closed') return
    this.timers.clearTimeout(this.retryTimer)
    this.drop(CLOSE_LEAVING)
    this.setStatus('closed')
  }

  // ---------------------------------------------------------------------------

  private connect() {
    let ws: SocketLike
    try {
      ws = this.createSocket(this.url)
    } catch (err) {
      console.error('[SIGNALING] Could not open a WebSocket:', err)
      this.lost()
      return
    }
    this.ws = ws

    ws.onopen = () => {
      if (this.ws !== ws) return
      this.attempt = 0
      this.heard()
      this.setStatus('open')
      for (const cb of this.openListeners) cb()
    }

    ws.onmessage = (event) => {
      if (this.ws !== ws) return
      this.heard()
      let msg: ServerMessage
      try {
        msg = JSON.parse(event.data as string) as ServerMessage
      } catch {
        return // ignore malformed messages
      }
      if (!msg || typeof msg !== 'object') return
      // Auto-reply to server PING to keep connection alive
      if (msg.type === 'PING') {
        this.send({ type: 'PONG' })
        return
      }
      for (const h of this.handlers) h(msg)
    }

    ws.onerror = () => {
      // A close event follows; that is where we react.
    }

    ws.onclose = () => {
      if (this.ws !== ws) return
      this.lost()
    }
  }

  /** The current socket is gone: try again later, or stop. */
  private lost() {
    this.drop()
    if (this._status === 'closed') return
    if (!this.reconnect) {
      this.setStatus('closed')
      return
    }
    this.setStatus('reconnecting')
    const delay = backoffDelay(this.attempt++, this.random())
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null
      if (this._status !== 'closed') this.connect()
    }, delay)
  }

  /** Detaches and closes the current socket, if any. */
  private drop(code = CLOSE_RECONNECTING) {
    this.timers.clearTimeout(this.silenceTimer)
    this.silenceTimer = null
    const ws = this.ws
    this.ws = null
    if (!ws) return
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
    try {
      ws.close(code)
    } catch {
      // already closed
    }
  }

  /** Something arrived: restart the silence timer. */
  private heard() {
    this.timers.clearTimeout(this.silenceTimer)
    const ws = this.ws
    this.silenceTimer = this.timers.setTimeout(() => {
      if (this.ws !== ws) return
      console.warn('[SIGNALING] No word from the server; reconnecting')
      this.lost()
    }, this.silenceMs)
  }

  private setStatus(status: SocketStatus) {
    if (this._status === status) return
    this._status = status
    for (const cb of this.statusListeners) cb(status)
  }
}
