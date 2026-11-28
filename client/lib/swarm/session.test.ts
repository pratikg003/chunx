import { describe, expect, it, vi } from 'vitest'
import { MemoryChunkStore } from '../chunkStore/memory'
import type { ChunkStoreMeta, ExportHandle } from '../chunkStore/types'
import { FrameType, HEADER_SIZE } from '../frame'
import { CHUNK_SIZE } from '../transferConstants'
import type { ClientMessage, DataChannelControlMessage, ServerMessage } from '../types'
import type { SwarmChannel } from './channel'
import { createRng } from './random'
import { BroadcastSession, type ReceiveView, type SendView } from './session'

// An in-memory session: BroadcastSessions joined by fake channels (ordered,
// asynchronous, optionally delayed or tampering) and a fake lock server that
// behaves like signaling-server/src/relay.ts.

type Wire = DataChannelControlMessage | ArrayBuffer

interface ChannelOpts {
  delayMs?: number
  /** Rewrites each frame before it is delivered. */
  tamper?: (frame: Uint8Array) => void
}

class FakeChannel implements SwarmChannel {
  bufferedAmount = 0
  private drains = new Set<() => void>()
  constructor(private deliver: (msg: Wire) => void, private opts: ChannelOpts = {}) {}

  sendFrame(frame: ArrayBuffer) {
    const copy = new Uint8Array(frame.slice(0))
    this.opts.tamper?.(copy)
    this.later(() => this.deliver(copy.buffer))
  }

  sendControl(msg: DataChannelControlMessage) {
    const json = JSON.stringify(msg)
    this.later(() => this.deliver(JSON.parse(json)))
  }

  onDrain(cb: () => void) {
    this.drains.add(cb)
    return () => {
      this.drains.delete(cb)
    }
  }

  private later(fn: () => void) {
    setTimeout(fn, this.opts.delayMs ?? 0)
  }
}

/** Flips the first payload byte of every PIECE. */
const corruptPieces = (frame: Uint8Array) => {
  if (frame[1] === FrameType.CHUNK && frame.length > HEADER_SIZE) frame[HEADER_SIZE] ^= 0xff
}

class FakeLockServer {
  holder: string | null = null
  sessions = new Map<string, BroadcastSession>()

  handle(from: string, msg: ClientMessage) {
    setTimeout(() => {
      if (msg.type === 'BROADCAST_CLAIM') {
        if (this.holder === null) {
          this.holder = from
          this.send(from, { type: 'BROADCAST_GRANTED' })
          this.all({ type: 'BROADCAST_STATE', holder: from })
        } else if (this.holder === from) {
          this.send(from, { type: 'BROADCAST_GRANTED' })
        } else {
          this.send(from, { type: 'BROADCAST_DENIED', holder: this.holder })
        }
      } else if (msg.type === 'BROADCAST_RELEASE' && this.holder === from) {
        this.holder = null
        this.all({ type: 'BROADCAST_STATE', holder: null })
      }
    })
  }

  private send(to: string, msg: ServerMessage) {
    this.sessions.get(to)?.handleSignal(msg)
  }

  private all(msg: ServerMessage) {
    for (const id of this.sessions.keys()) this.send(id, msg)
  }
}

function fakeHandle() {
  const written: Blob[] = []
  const handle: ExportHandle = {
    createWritable: async () => ({
      write: async (b: Blob) => {
        written.push(b)
      },
      close: async () => {},
      abort: async () => {},
    }),
  }
  return { handle, written }
}

/** `n` members, every pair connected. Member 0 is usually the sender. */
function network(n: number, channelOpts: (from: string, to: string) => ChannelOpts = () => ({})) {
  const lock = new FakeLockServer()
  const ids = Array.from({ length: n }, (_, i) => `p${i}`)
  const stores = new Map<string, MemoryChunkStore[]>(ids.map((id) => [id, []]))
  const sessions = ids.map((id, i) => {
    const session = new BroadcastSession({
      sendSignal: (msg) => lock.handle(id, msg),
      createStore: async (meta: ChunkStoreMeta) => {
        const store = new MemoryChunkStore(meta)
        stores.get(id)!.push(store)
        return store
      },
      autoDownload: false,
      random: createRng(100 + i),
    })
    lock.sessions.set(id, session)
    session.handleSignal({ type: 'JOINED', peerId: id, peers: [], broadcastHolder: null })
    return session
  })
  for (const [a, from] of ids.entries()) {
    for (const [b, to] of ids.entries()) {
      if (a !== b) sessions[a].addPeer(to, new FakeChannel((msg) => sessions[b].handleMessage(from, msg), channelOpts(from, to)))
    }
  }
  return { lock, ids, sessions, stores }
}

function seededFile(size: number, name = 'payload.bin'): { file: File; bytes: Uint8Array } {
  const rng = createRng(size)
  const bytes = Uint8Array.from({ length: size }, () => Math.floor(rng() * 256))
  return { file: new File([bytes], name, { type: 'application/x-test' }), bytes }
}

const transfer = (s: BroadcastSession) => s.getView().transfer
const sendView = (s: BroadcastSession) => transfer(s) as SendView
const receiveView = (s: BroadcastSession) => transfer(s) as ReceiveView

/** Gives every receiver a save handle as soon as its run starts. */
async function saveAll(receivers: BroadcastSession[]) {
  return Promise.all(
    receivers.map(async (r) => {
      await vi.waitFor(() => expect(transfer(r)?.role).toBe('receive'))
      const h = fakeHandle()
      r.setSaveHandle(h.handle)
      return h
    }),
  )
}

async function bytesOf(blob: Blob) {
  return new Uint8Array(await blob.arrayBuffer())
}

const WAIT = { timeout: 5000 }

describe('BroadcastSession', () => {
  it('broadcasts to three receivers, who also trade chunks with each other', async () => {
    const { lock, sessions, stores } = network(4)
    const [sender, ...receivers] = sessions
    const { file, bytes } = seededFile(20 * CHUNK_SIZE + 777)

    // A receiver that is complete and saved keeps its store until the lock goes.
    const servedWhileHeld: boolean[] = []
    receivers.forEach((r, i) =>
      r.onChange((v) => {
        const t = v.transfer
        if (t?.role === 'receive' && t.saved && lock.holder !== null) servedWhileHeld[i] = stores.get(`p${i + 1}`)![0].isComplete()
      }),
    )

    sender.startBroadcast(file)
    const handles = await saveAll(receivers)

    await vi.waitFor(() => expect(sendView(sender).phase).toBe('sent'), WAIT)
    expect(sendView(sender)).toMatchObject({ receivers: 3, done: 3, left: 0, progress: 1 })
    await vi.waitFor(() => expect(lock.holder).toBeNull())

    for (const [i, r] of receivers.entries()) {
      expect(receiveView(r)).toMatchObject({ phase: 'complete', saved: true, progress: 1, senderId: 'p0', peers: 3 })
      expect(handles[i].written).toHaveLength(1)
      expect(await bytesOf(handles[i].written[0])).toEqual(bytes)
      // Released once the broadcast ended.
      await vi.waitFor(() => expect(stores.get(`p${i + 1}`)![0].isComplete()).toBe(false))
    }
    expect(servedWhileHeld.filter((x) => x !== undefined).every(Boolean)).toBe(true)

    const fromPeers = receivers.reduce((n, r) => {
      const { piecesReceived, senderId } = r.stats!
      return n + Object.entries(piecesReceived).reduce((m, [peer, c]) => m + (peer === senderId ? 0 : c), 0)
    }, 0)
    expect(fromPeers).toBeGreaterThan(0)
    // Less than one copy per receiver. (The fake network has no bandwidth
    // limit, so seeding ends almost at once; swarm/sim measures the real ratio.)
    expect(sender.stats!.bytesSent).toBeLessThan(3 * bytes.length)
  })

  it('handles a 1:1 broadcast and an empty file', async () => {
    for (const size of [3 * CHUNK_SIZE + 5, 0]) {
      const { lock, sessions } = network(2)
      const { file, bytes } = seededFile(size)
      sessions[0].startBroadcast(file)
      const [h] = await saveAll([sessions[1]])
      await vi.waitFor(() => expect(sendView(sessions[0]).phase).toBe('sent'), WAIT)
      await vi.waitFor(() => expect(receiveView(sessions[1]).saved).toBe(true))
      expect(await bytesOf(h.written[0])).toEqual(bytes)
      await vi.waitFor(() => expect(lock.holder).toBeNull())
    }
  })

  it('detects chunks a receiver changed before passing them on, and never stores them', async () => {
    const { sessions } = network(4, (from) => (from === 'p1' ? { tamper: corruptPieces } : {}))
    const [sender, , ...victims] = sessions
    const { file, bytes } = seededFile(24 * CHUNK_SIZE)
    sender.startBroadcast(file)
    const handles = await saveAll(sessions.slice(1))

    await vi.waitFor(() => expect(victims.reduce((n, v) => n + v.stats!.corrupt, 0)).toBeGreaterThan(0), WAIT)
    await new Promise((r) => setTimeout(r, 200))
    // A victim may not finish yet (2.7 handles a misbehaving peer), but
    // whatever it saved is the real file.
    for (const h of handles) for (const blob of h.written) expect(await bytesOf(blob)).toEqual(bytes)
    expect(sessions[1].stats!.corrupt).toBe(0)
  })

  it('denies a second broadcaster, who then receives the first broadcast', async () => {
    // A slow link to p2 keeps the broadcast running while we check.
    const { sessions } = network(3, (from, to) => (from === 'p0' && to === 'p2' ? { delayMs: 200 } : {}))
    const { file } = seededFile(2 * CHUNK_SIZE)
    sessions[0].startBroadcast(file)
    sessions[1].startBroadcast(seededFile(CHUNK_SIZE, 'other.bin').file)

    await vi.waitFor(() => expect(sessions[1].getView().denied).toBe('p0'))
    await vi.waitFor(() => expect(receiveView(sessions[1]).fileName).toBe('payload.bin'))
    expect(sessions[1].getView().lockHolder).toBe('p0')

    // With the lock held, a new attempt is refused locally.
    await vi.waitFor(() => expect(sessions[2].getView().lockHolder).toBe('p0'))
    sessions[2].startBroadcast(file)
    expect(sessions[2].getView().denied).toBe('p0')
  })

  it('lets a receiver decline: it leaves, and the broadcast finishes without it', async () => {
    const { lock, sessions, stores } = network(4)
    const [sender, a, decliner, c] = sessions
    const { file, bytes } = seededFile(16 * CHUNK_SIZE)
    sender.startBroadcast(file)
    await vi.waitFor(() => expect(transfer(decliner)?.role).toBe('receive'))
    decliner.decline()
    expect(receiveView(decliner).phase).toBe('declined')
    const handles = await saveAll([a, c])

    await vi.waitFor(() => expect(sendView(sender).phase).toBe('sent'), WAIT)
    expect(sendView(sender)).toMatchObject({ receivers: 3, done: 2, left: 1 })
    await vi.waitFor(() => expect(lock.holder).toBeNull())
    for (const h of handles) expect(await bytesOf(h.written[0])).toEqual(bytes)
    for (const s of stores.get('p2')!) expect(s.isComplete()).toBe(false)
  })

  it('ends every receiver when the sender cancels', async () => {
    const { lock, sessions, stores } = network(3)
    const { file } = seededFile(64 * CHUNK_SIZE)
    sessions[0].onChange((v) => {
      if (v.transfer?.role === 'send' && v.transfer.phase === 'sending') queueMicrotask(() => sessions[0].cancel())
    })
    sessions[0].startBroadcast(file)

    await vi.waitFor(() => expect(sendView(sessions[0]).phase).toBe('cancelled'))
    for (const r of sessions.slice(1)) await vi.waitFor(() => expect(receiveView(r).phase).toBe('ended'))
    await vi.waitFor(() => expect(lock.holder).toBeNull())
    for (const id of ['p1', 'p2']) for (const s of stores.get(id)!) expect(s.isComplete()).toBe(false)
  })

  it('replays frames that arrive before the MANIFEST', async () => {
    // The sender's channel to p1 is slow, so p2's BITFIELD reaches p1 first.
    const { sessions } = network(3, (from, to) => (from === 'p0' && to === 'p1' ? { delayMs: 30 } : {}))
    const { file, bytes } = seededFile(12 * CHUNK_SIZE)
    sessions[0].startBroadcast(file)
    const handles = await saveAll(sessions.slice(1))
    await vi.waitFor(() => expect(sendView(sessions[0]).phase).toBe('sent'), WAIT)
    expect(receiveView(sessions[1]).peers).toBe(2)
    expect(await bytesOf(handles[0].written[0])).toEqual(bytes)
  })

  it('fails the send when nobody is connected', async () => {
    const { lock, sessions } = network(1)
    sessions[0].startBroadcast(seededFile(10).file)
    await vi.waitFor(() => expect(sendView(sessions[0]).phase).toBe('failed'))
    await vi.waitFor(() => expect(lock.holder).toBeNull())
  })
})
