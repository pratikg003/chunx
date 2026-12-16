import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryChunkStore } from '../chunkStore/memory'
import { checkSpace, type StorageLike } from '../chunkStore/space'
import type { ChunkStoreMeta, ExportHandle } from '../chunkStore/types'
import { FrameType, HEADER_SIZE } from '../frame'
import { CHUNK_SIZE, MAX_FILE_SIZE } from '../transferConstants'
import type { ClientMessage, DataChannelControlMessage, ServerMessage } from '../types'
import type { SwarmChannel } from './channel'
import { createRng } from './random'
import type { RunTuning } from './runHost'
import { HASH_RUN } from './sendRun'
import { BroadcastSession, type ReceiveView, type SendView } from './session'

// An in-memory session: BroadcastSessions joined by fake channels (ordered,
// asynchronous, optionally delayed or tampering) and a fake lock server that
// behaves like signaling-server/src/relay.ts.

type Wire = DataChannelControlMessage | ArrayBuffer

interface ChannelOpts {
  delayMs?: number
  /** Rewrites each frame before it is delivered. */
  tamper?: (frame: Uint8Array) => void
  /** Frames it returns true for are swallowed (a peer that stops answering). */
  swallow?: (frame: Uint8Array) => boolean
}

class FakeChannel implements SwarmChannel {
  bufferedAmount = 0
  closed = false
  private drains = new Set<() => void>()
  constructor(private deliver: (msg: Wire) => void, private opts: ChannelOpts = {}) {}

  sendFrame(frame: ArrayBuffer) {
    if (this.closed) return
    const copy = new Uint8Array(frame.slice(0))
    if (this.opts.swallow?.(copy)) return
    this.opts.tamper?.(copy)
    this.later(() => this.deliver(copy.buffer))
  }

  sendControl(msg: DataChannelControlMessage) {
    if (this.closed) return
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
    setTimeout(() => {
      if (!this.closed) fn()
    }, this.opts.delayMs ?? 0)
  }
}

/** A PIECE frame (frame type CHUNK). */
const isPiece = (frame: Uint8Array) => frame[1] === FrameType.CHUNK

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

  /** `id`'s socket closed: like relay.ts, PEER_LEFT then (if it held the lock) the release. */
  left(id: string) {
    this.sessions.delete(id)
    this.all({ type: 'PEER_LEFT', peerId: id })
    if (this.holder === id) {
      this.holder = null
      this.all({ type: 'BROADCAST_STATE', holder: null })
    }
  }

  private send(to: string, msg: ServerMessage) {
    this.sessions.get(to)?.handleSignal(msg)
  }

  private all(msg: ServerMessage) {
    for (const id of this.sessions.keys()) this.send(id, msg)
  }
}

/** Short timeouts, so the churn tests run in well under a second. */
const FAST = {
  tickMs: 20,
  settleMs: 200,
  scheduler: { minTimeoutMs: 100, initialTimeoutMs: 300, maxTimeoutMs: 500, retryMs: 50 },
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

/** Every session of the current test, destroyed afterwards (their ticks are intervals). */
const live: BroadcastSession[] = []
afterEach(() => {
  for (const s of live.splice(0)) s.destroy()
})

interface NetworkOpts {
  /** Members that aren't in the session yet; join() adds them. */
  late?: string[]
  tuning?: Partial<RunTuning>
  /** What each member's storage estimate says (checked before its store is made). */
  storage?: (id: string) => StorageLike | undefined
}

/**
 * `n` members, every pair connected. Member 0 is usually the sender.
 * A member that drops a peer (bad chunks) closes the channel both ways.
 */
function network(n: number, channelOpts: (from: string, to: string) => ChannelOpts = () => ({}), netOpts: NetworkOpts = {}) {
  const lock = new FakeLockServer()
  const ids = Array.from({ length: n }, (_, i) => `p${i}`)
  const stores = new Map<string, MemoryChunkStore[]>(ids.map((id) => [id, []]))
  const channels = new Map<string, FakeChannel>()
  const drops: [string, string][] = []
  const present = new Set<string>()
  const index = (id: string) => ids.indexOf(id)

  const sessions: BroadcastSession[] = ids.map((id, i) =>
    new BroadcastSession({
      sendSignal: (msg) => lock.handle(id, msg),
      createStore: async (meta: ChunkStoreMeta) => {
        await checkSpace(meta.size, netOpts.storage?.(id))
        const store = new MemoryChunkStore(meta)
        stores.get(id)!.push(store)
        return store
      },
      dropPeer: (peerId) => {
        drops.push([id, peerId])
        disconnect(id, peerId)
      },
      autoDownload: false,
      random: createRng(100 + i),
      tuning: netOpts.tuning ?? FAST,
    }),
  )

  const connect = (from: string, to: string) => {
    const ch = new FakeChannel((msg) => sessions[index(to)].handleMessage(from, msg), channelOpts(from, to))
    channels.set(`${from}>${to}`, ch)
    sessions[index(from)].addPeer(to, ch)
  }
  /** The channel between a and b closes, both ways. */
  function disconnect(a: string, b: string) {
    for (const key of [`${a}>${b}`, `${b}>${a}`]) {
      const ch = channels.get(key)
      if (ch) ch.closed = true
    }
    sessions[index(a)].removePeer(b)
    sessions[index(b)].removePeer(a)
  }
  const join = (id: string) => {
    present.add(id)
    lock.sessions.set(id, sessions[index(id)])
    sessions[index(id)].handleSignal({ type: 'JOINED', peerId: id, resumeToken: 'token', peers: [], broadcastHolder: lock.holder })
    for (const other of present) {
      if (other === id) continue
      connect(id, other)
      connect(other, id)
    }
  }
  /** `id` closes its page: every channel goes, then the server tells the rest. */
  const leave = (id: string) => {
    sessions[index(id)].destroy()
    present.delete(id)
    for (const other of present) disconnect(id, other)
    lock.left(id)
  }

  for (const id of ids) if (!netOpts.late?.includes(id)) join(id)
  live.push(...sessions)
  return { lock, ids, sessions, stores, drops, join, leave, disconnect }
}

function seededFile(size: number, name = 'payload.bin'): { file: File; bytes: Uint8Array } {
  const rng = createRng(size)
  const bytes = Uint8Array.from({ length: size }, () => Math.floor(rng() * 256))
  return { file: new File([bytes], name, { type: 'application/x-test' }), bytes }
}

/**
 * `file`, but reads fail when `fault(start, readNumber)` returns an error.
 * SendRun only uses name, size, type and slice().arrayBuffer().
 */
function faultyFile(file: File, fault: (start: number, n: number) => Error | null) {
  const reads = { total: 0, failed: 0 }
  const faulty = {
    name: file.name,
    size: file.size,
    type: file.type,
    slice(start = 0, end = file.size) {
      const n = ++reads.total
      const err = fault(start, n)
      if (!err) return file.slice(start, end)
      reads.failed++
      return { arrayBuffer: () => Promise.reject(err) } as Blob
    },
  } as File
  return { file: faulty, reads }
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

/** Compares a saved file with the original (toEqual on megabytes blocks for seconds). */
async function sameBytes(blob: Blob, bytes: Uint8Array) {
  return Buffer.from(await blob.arrayBuffer()).equals(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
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
    expect(sendView(sender).members).toEqual(['p1', 'p2', 'p3'].map((peerId) => ({ peerId, progress: 1, status: 'done' })))
    expect(sendView(sender).group.rate).toBeGreaterThan(0)
    // The fewest-copies scan is throttled, so it can lag for a moment.
    await vi.waitFor(() => expect(sendView(sender).group.minCopies).toBe(3), WAIT)
    await vi.waitFor(() => expect(lock.holder).toBeNull())

    for (const [i, r] of receivers.entries()) {
      expect(receiveView(r)).toMatchObject({ phase: 'complete', saved: true, progress: 1, senderId: 'p0', peers: 3 })
      const others = ['p1', 'p2', 'p3'].filter((id) => id !== `p${i + 1}`)
      expect(receiveView(r).members).toEqual(
        expect.arrayContaining([
          { peerId: 'p0', progress: 1, status: 'sending' },
          ...others.map((peerId) => ({ peerId, progress: 1, status: 'done' })),
        ]),
      )
      await vi.waitFor(() => expect(receiveView(r).group.minCopies).toBe(3), WAIT)
      expect(handles[i].written).toHaveLength(1)
      expect(await sameBytes(handles[i].written[0], bytes)).toBe(true)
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
      expect(await sameBytes(h.written[0], bytes)).toBe(true)
      await vi.waitFor(() => expect(lock.holder).toBeNull())
    }
  })

  it('drops a receiver that changes the chunks it passes on; everyone still gets the real file', async () => {
    const { lock, sessions, drops } = network(4, (from) => (from === 'p1' ? { tamper: corruptPieces } : {}))
    const [sender, tamperer, ...victims] = sessions
    const { file, bytes } = seededFile(48 * CHUNK_SIZE)
    sender.startBroadcast(file)
    const handles = await saveAll(sessions.slice(1))

    await vi.waitFor(() => expect(sendView(sender).phase).toBe('sent'), WAIT)
    expect(sendView(sender)).toMatchObject({ receivers: 3, done: 3, left: 0 })
    await vi.waitFor(() => expect(lock.holder).toBeNull())
    // Each victim gave up on p1 after 3 bad chunks, and stored none of them.
    expect(drops.sort()).toEqual([['p2', 'p1'], ['p3', 'p1']])
    for (const v of victims) {
      expect(v.stats!.corrupt).toBeGreaterThanOrEqual(3) // plus any still being hashed at the drop
      expect(v.stats!.droppedPeers).toEqual(['p1'])
      expect(v.getView().removed).toEqual(['p1'])
      expect(receiveView(v).members).toContainEqual(expect.objectContaining({ peerId: 'p1', status: 'left' }))
    }
    expect(sender.getView().removed).toEqual([])
    for (const h of handles) expect(await sameBytes(h.written[0], bytes)).toBe(true)
    expect(tamperer.stats!.corrupt).toBe(0)
  })

  it('the others finish when a receiver leaves mid-broadcast', async () => {
    // Slow links between receivers keep the broadcast running long enough.
    const { lock, sessions, leave } = network(4, (from, to) => (from !== 'p0' && to !== 'p0' ? { delayMs: 5 } : {}))
    const [sender, a, quitter, c] = sessions
    const { file, bytes } = seededFile(40 * CHUNK_SIZE)
    let progressAtLeave = -1
    quitter.onChange((v) => {
      if (progressAtLeave < 0 && v.transfer?.role === 'receive' && v.transfer.progress >= 0.3) {
        progressAtLeave = v.transfer.progress
        queueMicrotask(() => leave('p2'))
      }
    })
    sender.startBroadcast(file)
    const handles = await saveAll([a, c])

    await vi.waitFor(() => expect(sendView(sender).phase).toBe('sent'), WAIT)
    expect(progressAtLeave).toBeLessThan(1)
    expect(sendView(sender)).toMatchObject({ receivers: 3, done: 2, left: 1 })
    await vi.waitFor(() => expect(lock.holder).toBeNull())
    for (const h of handles) expect(await sameBytes(h.written[0], bytes)).toBe(true)
  })

  it('receivers finish without the sender once every chunk exists among them', async () => {
    const { lock, sessions, stores, leave } = network(4, (from, to) => (from !== 'p0' && to !== 'p0' ? { delayMs: 10 } : {}))
    const [sender, ...receivers] = sessions
    const { file, bytes } = seededFile(48 * CHUNK_SIZE)
    const chunkCount = 48
    let progressAtLeave: number[] = []
    sender.onChange(() => {
      if (progressAtLeave.length === 0 && sender.stats?.covered === chunkCount) {
        progressAtLeave = receivers.map((r) => receiveView(r).progress)
        queueMicrotask(() => leave('p0'))
      }
    })
    sender.startBroadcast(file)
    const handles = await saveAll(receivers)

    await vi.waitFor(() => expect(progressAtLeave).toHaveLength(3), WAIT)
    // The sender really left before they were done.
    expect(progressAtLeave.some((p) => p < 1)).toBe(true)
    await vi.waitFor(() => expect(lock.holder).toBeNull())
    for (const [i, r] of receivers.entries()) {
      await vi.waitFor(() => expect(receiveView(r)).toMatchObject({ phase: 'complete', saved: true, orphaned: true }), WAIT)
      expect(await sameBytes(handles[i].written[0], bytes)).toBe(true)
    }
    // Once everyone is complete they stop serving and release their stores.
    for (const id of ['p1', 'p2', 'p3']) await vi.waitFor(() => expect(stores.get(id)![0].isComplete()).toBe(false), WAIT)
  })

  it('receivers give up with a clear error when the sender leaves before every chunk is out', async () => {
    const { sessions, leave } = network(3, (from) => (from === 'p0' ? { delayMs: 5 } : {}))
    const [sender, ...receivers] = sessions
    const { file } = seededFile(64 * CHUNK_SIZE)
    let left = false
    const stalled = new Set<number>()
    receivers.forEach((r, i) =>
      r.onChange((v) => {
        if (v.transfer?.role === 'receive' && v.transfer.orphaned && v.transfer.stalled) stalled.add(i)
      }),
    )
    sender.onChange(() => {
      const sent = Object.values(sender.stats?.piecesSent ?? {}).reduce((n, x) => n + x, 0)
      if (!left && sent >= 4) {
        left = true
        queueMicrotask(() => leave('p0'))
      }
    })
    sender.startBroadcast(file)
    await saveAll(receivers)

    for (const r of receivers) {
      await vi.waitFor(() => expect(receiveView(r).phase).toBe('ended'), WAIT)
      expect(receiveView(r).error).toMatch(/^The sender left before every chunk reached the group: \d+ of 64 chunks .* can't be finished$/)
    }
    // Before giving up, the view said it couldn't finish.
    expect(stalled.size).toBe(2)
  })

  it('a peer that connects mid-broadcast joins it and finishes', async () => {
    const { sessions, join } = network(4, (from, to) => (from !== 'p0' && to !== 'p0' ? { delayMs: 5 } : {}), { late: ['p3'] })
    const [sender, a, b, late] = sessions
    const { file, bytes } = seededFile(40 * CHUNK_SIZE)
    let joinedAt = -1
    a.onChange((v) => {
      if (joinedAt < 0 && v.transfer?.role === 'receive' && v.transfer.progress >= 0.3) {
        joinedAt = v.transfer.progress
        queueMicrotask(() => join('p3'))
      }
    })
    sender.startBroadcast(file)
    const handles = await saveAll([a, b, late])

    await vi.waitFor(() => expect(sendView(sender).phase).toBe('sent'), WAIT)
    expect(joinedAt).toBeLessThan(1)
    expect(sendView(sender)).toMatchObject({ receivers: 3, done: 3, left: 0 })
    // Its DONE ends the broadcast; the export finishes just after.
    await vi.waitFor(() => expect(receiveView(late)).toMatchObject({ phase: 'complete', saved: true, peers: 3 }))
    for (const h of handles) expect(await sameBytes(h.written[0], bytes)).toBe(true)
    // It also traded with the other receivers, not only the sender.
    const { piecesReceived } = late.stats!
    expect(Object.keys(piecesReceived).some((p) => p !== 'p0')).toBe(true)
  })

  it('times out requests to a peer that stops sending chunks, and gets them elsewhere', async () => {
    // p1 receives fine but never delivers a PIECE to anyone. Small pipelines and
    // many chunks keep the transfer longer than the timeout; otherwise the
    // endgame gets p1's chunks elsewhere and cancels the requests first.
    const tuning = { ...FAST, scheduler: { ...FAST.scheduler, minTimeoutMs: 20, initialTimeoutMs: 40, maxTimeoutMs: 80, maxPipeline: 2 } }
    const { sessions } = network(4, (from) => (from === 'p1' ? { swallow: isPiece } : { delayMs: 2 }), { tuning })
    const [sender, , ...others] = sessions
    const { file, bytes } = seededFile(128 * CHUNK_SIZE)
    sender.startBroadcast(file)
    const handles = await saveAll(sessions.slice(1))

    await vi.waitFor(() => expect(sendView(sender).phase).toBe('sent'), WAIT)
    expect(others.reduce((n, s) => n + s.stats!.timeouts, 0)).toBeGreaterThan(0)
    for (const h of handles) expect(await sameBytes(h.written[0], bytes)).toBe(true)
  }, 15_000)

  it('turns away a peer that arrives after the sender left, and answers its broadcast with LEAVE', async () => {
    const { lock, sessions, leave, join } = network(
      4,
      (from, to) => (from !== 'p0' && to !== 'p0' ? { delayMs: 20 } : {}),
      { late: ['p3'] },
    )
    const [sender, a, b, newcomer] = sessions
    const { file, bytes } = seededFile(32 * CHUNK_SIZE)
    let gone = false
    sender.onChange(() => {
      if (!gone && sender.stats?.covered === 32) {
        gone = true
        queueMicrotask(() => {
          leave('p0')
          join('p3')
        })
      }
    })
    sender.startBroadcast(file)
    const handles = await saveAll([a, b])
    await vi.waitFor(() => expect(gone && receiveView(a).orphaned && receiveView(b).orphaned).toBe(true), WAIT)

    // Nobody sends the newcomer the old broadcast.
    expect(transfer(newcomer)).toBeNull()
    // a can't start a broadcast while the others may still need its chunks.
    a.startBroadcast(seededFile(10, 'mine.bin').file)
    expect(receiveView(a).fileName).toBe('payload.bin')
    // The newcomer can (the lock is free), but a and b are busy: they LEAVE it.
    newcomer.startBroadcast(seededFile(CHUNK_SIZE, 'new.bin').file)
    await vi.waitFor(() => expect(sendView(newcomer)).toMatchObject({ phase: 'sent', receivers: 2, done: 0, left: 2 }), WAIT)
    await vi.waitFor(() => expect(lock.holder).toBeNull())

    // ...and still finish the first one.
    for (const [i, r] of [a, b].entries()) {
      await vi.waitFor(() => expect(receiveView(r)).toMatchObject({ phase: 'complete', saved: true }), WAIT)
      expect(await sameBytes(handles[i].written[0], bytes)).toBe(true)
    }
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
    // Decline the moment the run starts (the fake network could finish first).
    const off = decliner.onChange((v) => {
      if (v.transfer?.role === 'receive') {
        off()
        decliner.decline()
      }
    })
    sender.startBroadcast(file)
    await vi.waitFor(() => expect(receiveView(decliner)?.phase).toBe('declined'))
    const handles = await saveAll([a, c])

    await vi.waitFor(() => expect(sendView(sender).phase).toBe('sent'), WAIT)
    expect(sendView(sender)).toMatchObject({ receivers: 3, done: 2, left: 1 })
    await vi.waitFor(() => expect(lock.holder).toBeNull())
    for (const h of handles) expect(await sameBytes(h.written[0], bytes)).toBe(true)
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

  it('says when a new broadcast discards a finished file that was never saved', async () => {
    const { lock, sessions } = network(2)
    const [sender, receiver] = sessions
    const send = async (name: string) => {
      sender.startBroadcast(seededFile(2 * CHUNK_SIZE, name).file)
      await vi.waitFor(() => expect(receiveView(receiver)?.fileName).toBe(name))
      await vi.waitFor(() => expect(lock.holder).toBeNull(), WAIT)
    }

    await send('first.bin')
    expect(receiveView(receiver)).toMatchObject({ phase: 'complete', saved: false })
    expect(receiver.getView().discarded).toBeNull()
    await send('second.bin')
    expect(receiver.getView().discarded).toBe('first.bin')

    receiver.setSaveHandle(fakeHandle().handle)
    await vi.waitFor(() => expect(receiveView(receiver).saved).toBe(true))
    await send('third.bin')
    expect(receiver.getView().discarded).toBeNull()
  })

  it('says a save location picked mid-transfer is used once the file is complete', async () => {
    const { sessions } = network(2, (from) => (from === 'p0' ? { delayMs: 5 } : {}))
    const [sender, receiver] = sessions
    const { file, bytes } = seededFile(16 * CHUNK_SIZE)
    sender.startBroadcast(file)
    await vi.waitFor(() => expect(receiveView(receiver)?.phase).toBe('receiving'))

    const h = fakeHandle()
    receiver.setSaveHandle(h.handle)
    expect(receiveView(receiver)).toMatchObject({ phase: 'receiving', saveChosen: true, saved: false })
    expect(h.written).toHaveLength(0)

    await vi.waitFor(() => expect(receiveView(receiver).saved).toBe(true), WAIT)
    expect(receiveView(receiver).saveChosen).toBe(false)
    expect(await sameBytes(new Blob(h.written), bytes)).toBe(true)
  })

  it('replays frames that arrive before the MANIFEST', async () => {
    // The sender's channel to p1 is slow, so p2's BITFIELD reaches p1 first.
    const { sessions } = network(3, (from, to) => (from === 'p0' && to === 'p1' ? { delayMs: 30 } : {}))
    const { file, bytes } = seededFile(12 * CHUNK_SIZE)
    sessions[0].startBroadcast(file)
    const handles = await saveAll(sessions.slice(1))
    await vi.waitFor(() => expect(sendView(sessions[0]).phase).toBe('sent'), WAIT)
    expect(receiveView(sessions[1]).peers).toBe(2)
    expect(await sameBytes(handles[0].written[0], bytes)).toBe(true)
  })

  it('fails a claim the server never answers, and gives back a grant that comes too late', async () => {
    const sent: ClientMessage[] = []
    const session = new BroadcastSession({ sendSignal: (m) => sent.push(m), claimTimeoutMs: 50 })
    live.push(session)
    session.handleSignal({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: [], broadcastHolder: null })
    session.startBroadcast(seededFile(10).file)
    expect(sent).toEqual([{ type: 'BROADCAST_CLAIM' }])
    expect(sendView(session).phase).toBe('claiming')

    await vi.waitFor(() => expect(sendView(session).phase).toBe('failed'))
    expect(sendView(session).error).toMatch(/reach the server/)
    expect(session.isBroadcasting()).toBe(false)

    session.handleSignal({ type: 'BROADCAST_GRANTED' })
    expect(sent.at(-1)).toEqual({ type: 'BROADCAST_RELEASE' })
  })

  it('fails the send when nobody is connected', async () => {
    const { lock, sessions } = network(1)
    sessions[0].startBroadcast(seededFile(10).file)
    await vi.waitFor(() => expect(sendView(sessions[0]).phase).toBe('failed'))
    await vi.waitFor(() => expect(lock.holder).toBeNull())
  })

  it('drops an oversized or odd-chunk-size MANIFEST without allocating per-chunk state', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { sessions, stores } = network(2)
      const [sender, receiver] = sessions
      const transferId = '00112233445566778899aabbccddeeff'
      const base = { type: 'MANIFEST', transferId, name: 'x', mimeType: '' } as const
      // 2^50 one-byte chunks: a bitfield and scheduler arrays that size if accepted.
      receiver.handleMessage('p0', { ...base, size: 2 ** 50, chunkSize: 1, chunkCount: 2 ** 50 })
      receiver.handleMessage('p0', { ...base, size: MAX_FILE_SIZE + CHUNK_SIZE, chunkSize: CHUNK_SIZE, chunkCount: MAX_FILE_SIZE / CHUNK_SIZE + 1 })
      expect(transfer(receiver)).toBeNull()
      expect(stores.get('p1')).toEqual([])
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
        expect.stringMatching(/Dropping a MANIFEST from p0: chunkSize 1/),
        expect.stringMatching(/Dropping a MANIFEST from p0: size .* is over/),
      ])

      // A real broadcast still goes through afterwards.
      const { file, bytes } = seededFile(3 * CHUNK_SIZE)
      sender.startBroadcast(file)
      const [h] = await saveAll([receiver])
      await vi.waitFor(() => expect(sendView(sender).phase).toBe('sent'), WAIT)
      expect(await sameBytes(h.written[0], bytes)).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('refuses to send a file over the size limit without claiming the lock', () => {
    const sent: ClientMessage[] = []
    const session = new BroadcastSession({ sendSignal: (m) => sent.push(m) })
    live.push(session)
    session.handleSignal({ type: 'JOINED', peerId: 'me', resumeToken: 'token', peers: [], broadcastHolder: null })
    session.startBroadcast({ name: 'huge.bin', size: MAX_FILE_SIZE + 1, type: '' } as File)
    expect(sent).toEqual([])
    expect(sendView(session)).toMatchObject({ phase: 'failed', error: expect.stringMatching(/over 64 GB/) })
  })

  it('fails the broadcast when the file becomes unreadable, and tells the receivers why', async () => {
    const { lock, sessions, stores } = network(3)
    const { file } = seededFile((2 * HASH_RUN + 5) * CHUNK_SIZE)
    // The first hash run reads fine; then the file is gone.
    const { file: faulty, reads } = faultyFile(file, (start) =>
      start >= HASH_RUN * CHUNK_SIZE ? new DOMException('The file was changed', 'NotReadableError') : null,
    )
    sessions[0].startBroadcast(faulty)

    await vi.waitFor(() => expect(sendView(sessions[0]).phase).toBe('failed'), WAIT)
    expect(sendView(sessions[0]).error).toMatch(/payload\.bin can no longer be read.*NotReadableError/)
    expect(reads.failed).toBe(1) // permanent: failed at once, not retried
    await vi.waitFor(() => expect(lock.holder).toBeNull())
    for (const r of sessions.slice(1)) {
      await vi.waitFor(() => expect(receiveView(r).phase).toBe('ended'))
      expect(receiveView(r).error).toMatch(/sender's copy of the file can no longer be read/)
    }
    for (const id of ['p1', 'p2']) for (const s of stores.get(id)!) expect(s.isComplete()).toBe(false)
  })

  it('retries a read that fails for a moment, and the broadcast still finishes', async () => {
    const { lock, sessions } = network(3)
    const { file, bytes } = seededFile((HASH_RUN + 9) * CHUNK_SIZE + 3)
    const { file: flaky, reads } = faultyFile(file, (_start, n) => (n <= 3 ? new Error('busy') : null))
    sessions[0].startBroadcast(flaky)
    const handles = await saveAll(sessions.slice(1))

    await vi.waitFor(() => expect(sendView(sessions[0]).phase).toBe('sent'), WAIT)
    expect(reads.failed).toBe(3)
    await vi.waitFor(() => expect(lock.holder).toBeNull())
    for (const h of handles) expect(await sameBytes(h.written[0], bytes)).toBe(true)
  })

  it('gives up once reads keep failing for readFailMs', async () => {
    const { lock, sessions } = network(2, undefined, { tuning: { ...FAST, readFailMs: 150 } })
    const { file } = seededFile(4 * CHUNK_SIZE)
    const { file: broken, reads } = faultyFile(file, () => new Error('busy'))
    sessions[0].startBroadcast(broken)

    await vi.waitFor(() => expect(sendView(sessions[0]).phase).toBe('failed'), WAIT)
    expect(reads.failed).toBeGreaterThan(1) // the receiver asked again after each REJECT
    expect(sendView(sessions[0]).error).toMatch(/can no longer be read/)
    await vi.waitFor(() => expect(receiveView(sessions[1]).phase).toBe('ended'))
    await vi.waitFor(() => expect(lock.holder).toBeNull())
  })

  it('a receiver without the storage space fails before requesting anything; the rest finish', async () => {
    const size = 16 * CHUNK_SIZE
    const { lock, sessions, stores } = network(3, undefined, {
      storage: (id) => (id === 'p1' ? { estimate: async () => ({ quota: size + 10, usage: size }) } : undefined),
    })
    const { file, bytes } = seededFile(size)
    sessions[0].startBroadcast(file)
    const [h] = await saveAll([sessions[2]])

    await vi.waitFor(() => expect(receiveView(sessions[1]).phase).toBe('failed'))
    expect(receiveView(sessions[1]).error).toMatch(/^Not enough storage space: the file needs 1 MB/)
    await vi.waitFor(() => expect(sendView(sessions[0]).phase).toBe('sent'), WAIT)
    expect(sendView(sessions[0])).toMatchObject({ receivers: 2, done: 1, left: 1 })
    expect(stores.get('p1')).toEqual([])
    // Nothing went to p1, which never asked; p2 got the file.
    expect(sessions[0].stats!.piecesSent.p1).toBeUndefined()
    expect(sessions[2].stats!.piecesSent.p1).toBeUndefined()
    expect(await sameBytes(h.written[0], bytes)).toBe(true)
    await vi.waitFor(() => expect(lock.holder).toBeNull())
  })
})
