import { describe, expect, it } from 'vitest'
import { leaveWarning } from './leaveWarning'
import type { BroadcastView, ReceiveView, SendView } from './swarm/session'

const base: BroadcastView = { selfId: 'me', lockHolder: null, denied: null, removed: [], discarded: null, transfer: null }

function receive(over: Partial<ReceiveView>): BroadcastView {
  const t: ReceiveView = {
    role: 'receive', phase: 'receiving', fileName: 'a.bin', size: 1, progress: 0, senderId: 's', peers: 1,
    orphaned: false, serving: true, stalled: false, members: [], group: { rate: 0, minCopies: null },
    saved: false, saving: false, saveChosen: false, saveError: null, memoryWarning: false, lowSpaceWarning: false, error: null, ...over,
  }
  return { ...base, transfer: t }
}

function send(over: Partial<SendView>): BroadcastView {
  const t: SendView = {
    role: 'send', phase: 'sending', fileName: 'a.bin', size: 1, progress: 0, receivers: 2, done: 0, left: 0,
    members: [], group: { rate: 0, minCopies: 0 }, error: null, ...over,
  }
  return { ...base, transfer: t }
}

describe('leaveWarning', () => {
  it('is null with no transfer', () => {
    expect(leaveWarning(base)).toBeNull()
  })

  it('warns while a file is arriving', () => {
    expect(leaveWarning(receive({ phase: 'preparing' }))).toMatch(/still arriving/)
    expect(leaveWarning(receive({ phase: 'receiving' }))).toMatch(/still arriving/)
  })

  it('warns while a complete file is unsaved or being saved', () => {
    expect(leaveWarning(receive({ phase: 'complete', serving: false }))).toMatch(/isn't saved/)
    expect(leaveWarning(receive({ phase: 'complete', saving: true }))).toMatch(/being saved/)
  })

  it('warns a saved receiver only while others finish from its copy', () => {
    expect(leaveWarning(receive({ phase: 'complete', saved: true, orphaned: true, serving: true }))).toMatch(/from your copy/)
    expect(leaveWarning(receive({ phase: 'complete', saved: true, orphaned: true, serving: false }))).toBeNull()
    expect(leaveWarning(receive({ phase: 'complete', saved: true, orphaned: false, serving: true }))).toBeNull()
  })

  it('is null once a receive has ended', () => {
    for (const phase of ['ended', 'declined', 'failed'] as const) expect(leaveWarning(receive({ phase }))).toBeNull()
  })

  it('warns a sender only while the receivers need it', () => {
    expect(leaveWarning(send({}))).toMatch(/don't hold every chunk/)
    expect(leaveWarning(send({ group: { rate: 0, minCopies: null } }))).toMatch(/don't hold every chunk/)
    expect(leaveWarning(send({ group: { rate: 0, minCopies: 1 } }))).toBeNull()
    expect(leaveWarning(send({ done: 1, left: 1 }))).toBeNull()
    expect(leaveWarning(send({ phase: 'claiming' }))).toBeNull()
    expect(leaveWarning(send({ phase: 'sent' }))).toBeNull()
  })
})
