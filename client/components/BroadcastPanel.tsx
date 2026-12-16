import type { ReactNode } from 'react'
import { Copy, Gauge } from 'lucide-react'
import type { BroadcastView, GroupStats, ReceiveView, SendView } from '@/lib/swarm/session'
import { peerName } from '@/lib/peerName'
import { DropZone } from '@/components/DropZone'

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

interface Props {
  view: BroadcastView
  /** Some peer is connected. Without one there's nobody to send to, but a transfer's card still shows. */
  connected: boolean
  /** Sending is off (e.g. a verification code didn't match). */
  sendDisabled: boolean
  canSave: boolean
  onFile: (file: File) => void
  onCancel: () => void
  onDecline: () => void
  onSave: () => void
}

/** Pick a file to broadcast, and the state of the current broadcast. */
export function BroadcastPanel({ view, connected, sendDisabled, canSave, onFile, onCancel, onDecline, onSave }: Props) {
  const t = view.transfer
  const ownBusy = t?.role === 'send' && (t.phase === 'claiming' || t.phase === 'sending')
  // Finishing without the sender keeps serving the others, even once complete.
  const receiving = t?.role === 'receive' && (t.phase === 'preparing' || t.phase === 'receiving' || (t.orphaned && t.phase === 'complete'))
  const otherHolder = view.lockHolder && view.lockHolder !== view.selfId ? view.lockHolder : view.denied

  return (
    <>
      {otherHolder && (
        <p data-testid="broadcast-busy" className="mb-3 p-3 text-sm text-amber-300 bg-amber-950/30 border border-amber-900/50 rounded-xl">
          Broadcast in progress: <span className="font-medium">{peerName(otherHolder)}</span> is sending a file. You can
          send once it has finished.
        </p>
      )}

      {connected && <DropZone onFileSelected={onFile} disabled={sendDisabled || ownBusy || receiving || !!otherHolder} />}

      {t?.role === 'send' && <SendCard t={t} onCancel={onCancel} />}
      {t?.role === 'receive' && <ReceiveCard t={t} view={view} canSave={canSave} onDecline={onDecline} onSave={onSave} />}
    </>
  )
}

interface ProgressProps {
  label: ReactNode
  progress: number
  detail: string
  color: string
  group?: GroupStats
}

function Progress({ label, progress, detail, color, group }: ProgressProps) {
  return (
    <div className="mt-8 p-6 bg-neutral-800/40 border border-neutral-700/50 rounded-2xl" data-testid="broadcast-progress">
      <div className="flex justify-between items-end mb-3">
        <p className="text-sm font-medium text-neutral-300 truncate pr-4">{label}</p>
        <p className="text-xl font-bold text-white">{Math.floor(progress * 100)}%</p>
      </div>
      <div className="h-3 w-full bg-neutral-900 rounded-full overflow-hidden border border-neutral-800">
        <div className={`h-full transition-all duration-300 ease-out ${color}`} style={{ width: `${progress * 100}%` }} />
      </div>
      <p className="mt-2 text-xs text-neutral-500">{detail}</p>
      {group && <GroupLine group={group} />}
    </div>
  )
}

/** Throughput across the group, and how well spread the chunks are. */
function GroupLine({ group }: { group: GroupStats }) {
  return (
    <div data-testid="group-stats" className="mt-3 pt-3 border-t border-neutral-700/50 flex flex-wrap gap-x-5 gap-y-1 text-xs text-neutral-400">
      <span className="flex items-center gap-1.5" title="How fast the receivers are getting the file, all of them together">
        <Gauge className="w-3.5 h-3.5" />
        Group: <span className="text-neutral-200 font-medium">{formatBytes(group.rate)}/s</span>
      </span>
      {group.minCopies !== null && (
        <span
          data-testid="min-copies"
          className="flex items-center gap-1.5"
          title="The fewest receivers holding any one chunk. Once it's at least 1, the receivers can finish without the sender."
        >
          <Copy className="w-3.5 h-3.5" />
          Fewest copies of a chunk: <span className="text-neutral-200 font-medium">{group.minCopies}</span>
        </span>
      )}
    </div>
  )
}

function Result({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <div
      className={`mt-8 p-6 rounded-2xl text-center border ${ok ? 'bg-green-950/20 border-green-900/40' : 'bg-red-950/30 border-red-900/50'}`}
    >
      <p className={`font-semibold ${ok ? 'text-green-400' : 'text-red-400'}`}>{children}</p>
    </div>
  )
}

const BUTTON = 'px-4 py-2 text-sm font-semibold rounded-xl transition-colors'

function SendCard({ t, onCancel }: { t: SendView; onCancel: () => void }) {
  switch (t.phase) {
    case 'claiming':
      return <Progress label={`Starting broadcast of ${t.fileName}…`} progress={0} detail="Waiting for the broadcast lock" color="bg-blue-500" />
    case 'sending':
      return (
        <>
          <Progress
            label={<>Sending <span className="text-white font-semibold">{t.fileName}</span></>}
            progress={t.progress}
            detail={`${formatBytes(t.size)} · ${t.done} of ${plural(t.receivers, 'receiver')} done${t.left ? ` · ${t.left} left` : ''}`}
            color="bg-blue-500 shadow-[0_0_10px_rgba(59,130,246,0.6)]"
            group={t.group}
          />
          {(t.group.minCopies ?? 0) > 0 && t.done < t.receivers - t.left && (
            <p data-testid="sender-can-leave" className="mt-2 text-xs text-green-400">
              The receivers now hold every chunk between them, so they can finish even if you leave.
            </p>
          )}
          <button onClick={onCancel} className={`mt-3 ${BUTTON} text-neutral-200 bg-neutral-800 hover:bg-neutral-700`}>
            Cancel broadcast
          </button>
        </>
      )
    case 'sent':
      return (
        <Result ok={t.done > 0}>
          {t.done > 0
            ? `Successfully sent ${t.fileName} to ${plural(t.done, 'peer')}`
            : `Nobody received ${t.fileName}`}
          {t.left > 0 && ` (${t.left} declined or disconnected)`}
        </Result>
      )
    case 'cancelled':
      return <Result ok={false}>Broadcast of {t.fileName} cancelled</Result>
    case 'failed':
      return <Result ok={false}>Could not send {t.fileName}: {t.error}</Result>
  }
}

interface ReceiveProps {
  t: ReceiveView
  view: BroadcastView
  canSave: boolean
  onDecline: () => void
  onSave: () => void
}

function ReceiveCard({ t, view, canSave, onDecline, onSave }: ReceiveProps) {
  const sender = peerName(t.senderId)
  const removed = view.removed.filter((id) => t.members.some((m) => m.peerId === id))
  // Before the file is complete, the button only picks where it will go.
  const arrived = t.phase === 'complete'
  const saveButton = canSave && !t.saved && !t.saving && !t.saveChosen && (
    <button onClick={onSave} className={`${BUTTON} text-white bg-blue-600 hover:bg-blue-500`}>
      {t.saveError ? 'Retry save…' : arrived ? 'Save as…' : 'Choose where to save…'}
    </button>
  )
  const notes = (
    <>
      {view.discarded && (
        <p className="mt-2 text-xs text-amber-400" data-testid="discarded">
          Your unsaved copy of {view.discarded} was discarded when this broadcast started.
        </p>
      )}
      {t.orphaned && (t.phase === 'receiving' || t.phase === 'complete') && (
        <p
          className={`mt-2 text-xs ${t.phase === 'receiving' && t.stalled ? 'text-red-400' : 'text-amber-400'}`}
          data-testid="sender-left"
          data-stalled={t.stalled || undefined}
        >
          {t.phase === 'complete'
            ? `${sender}, the sender, left before the end; the file was finished with the other receivers.`
            : t.stalled
              ? `${sender}, the sender, left before every chunk reached the group. Some chunks aren't held by anyone still here, so the file can't be finished.`
              : `${sender}, the sender, left. The receivers hold every chunk you still need between them, so the file is being finished without them.`}
        </p>
      )}
      {removed.length > 0 && (
        <p className="mt-2 text-xs text-red-400" data-testid="peer-removed-note">
          Removed {removed.map(peerName).join(', ')} for sending chunks that failed their integrity check; those chunks
          were thrown away and fetched again from others.
        </p>
      )}
      {t.lowSpaceWarning && (t.phase === 'preparing' || t.phase === 'receiving') && (
        <p className="mt-2 text-xs text-amber-400" data-testid="low-space">
          Storage is nearly full: this file only just fits, so receiving it may still fail.
        </p>
      )}
      {t.memoryWarning && (
        <p className="mt-2 text-xs text-amber-400">This browser keeps the file in memory while it arrives; large files may slow it down.</p>
      )}
      {t.saveError && <p className="mt-2 text-xs text-red-400">Saving failed: {t.saveError}</p>}
    </>
  )

  switch (t.phase) {
    case 'preparing':
    case 'receiving':
      return (
        <>
          <Progress
            label={<>Receiving <span className="text-white font-semibold">{t.fileName}</span> from {sender}</>}
            progress={t.progress}
            detail={`${formatBytes(t.size)} · swarm of ${plural(t.peers, 'peer')}`}
            color="bg-green-500 shadow-[0_0_10px_rgba(34,197,94,0.6)]"
            group={t.group}
          />
          <div className="mt-3 flex gap-2">
            {saveButton}
            <button onClick={onDecline} className={`${BUTTON} text-neutral-200 bg-neutral-800 hover:bg-neutral-700`}>
              Decline
            </button>
          </div>
          {t.saveChosen && (
            <p className="mt-2 text-xs text-blue-300" data-testid="save-chosen">
              Save location chosen. The file is written there automatically once every chunk has arrived and been
              checked; until then it stays empty.
            </p>
          )}
          {notes}
        </>
      )
    case 'complete':
      return (
        <>
          {t.saved ? (
            <Result ok>Successfully downloaded {t.fileName}</Result>
          ) : t.saving ? (
            <Result ok>Saving {t.fileName}…</Result>
          ) : (
            <div className="mt-8 p-6 bg-blue-950/40 border border-blue-900/60 rounded-2xl text-center">
              <p className="mb-4 text-white font-semibold">{t.fileName} has arrived ({formatBytes(t.size)})</p>
              {saveButton}
              <p className="mt-3 text-xs text-neutral-400">
                Save it before anyone sends another file: a new broadcast replaces an unsaved one.
              </p>
            </div>
          )}
          {notes}
        </>
      )
    case 'ended':
      return (
        <Result ok={false}>
          {t.error ? `The broadcast of ${t.fileName} ended before it arrived` : `${sender} stopped broadcasting ${t.fileName} before it arrived`}
          {t.error && <span className="block mt-2 text-sm font-normal text-red-300">{t.error}</span>}
        </Result>
      )
    case 'declined':
      return <Result ok={false}>You declined {t.fileName}</Result>
    case 'failed':
      return <Result ok={false}>Receiving {t.fileName} failed: {t.error}</Result>
  }
}
