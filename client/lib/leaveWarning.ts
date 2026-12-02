import type { BroadcastView } from '@/lib/swarm/session'

/**
 * Why leaving the session now would lose something, or null if it wouldn't:
 * a file still arriving or not yet saved, receivers finishing from our copy,
 * or a send the receivers can't yet finish without us.
 */
export function leaveWarning(view: BroadcastView): string | null {
  const t = view.transfer
  if (!t) return null
  if (t.role === 'send') {
    const waiting = t.done < t.receivers - t.left
    if (t.phase === 'sending' && waiting && (t.group.minCopies ?? 0) === 0) {
      return `The receivers don't hold every chunk of ${t.fileName} yet. If you leave now, they can't finish it.`
    }
    return null
  }
  switch (t.phase) {
    case 'preparing':
    case 'receiving':
      return `${t.fileName} is still arriving. Leaving stops it, and what has arrived so far is thrown away.`
    case 'complete':
      if (t.saving) return `${t.fileName} is still being saved. Leaving now leaves an incomplete file.`
      if (!t.saved) return `${t.fileName} has arrived but isn't saved. Leaving throws it away.`
      if (t.orphaned && t.serving) {
        return `The sender left, and the other receivers are finishing ${t.fileName} from your copy. If you leave, they may not be able to.`
      }
      return null
    default:
      return null
  }
}
