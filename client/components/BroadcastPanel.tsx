import type { ReactNode } from 'react'
import type { BroadcastView, ReceiveView, SendView } from '@/lib/swarm/session'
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
  /** Sending is off (e.g. a verification code didn't match). */
  sendDisabled: boolean
  canSave: boolean
  onFile: (file: File) => void
  onCancel: () => void
  onDecline: () => void
  onSave: () => void
}

/** Pick a file to broadcast, and the state of the current broadcast. */
export function BroadcastPanel({ view, sendDisabled, canSave, onFile, onCancel, onDecline, onSave }: Props) {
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

      <DropZone onFileSelected={onFile} disabled={sendDisabled || ownBusy || receiving || !!otherHolder} />

      {t?.role === 'send' && <SendCard t={t} onCancel={onCancel} />}
      {t?.role === 'receive' && <ReceiveCard t={t} canSave={canSave} onDecline={onDecline} onSave={onSave} />}
    </>
  )
}

function Progress({ label, progress, detail, color }: { label: ReactNode; progress: number; detail: string; color: string }) {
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
          />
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

function ReceiveCard({ t, canSave, onDecline, onSave }: { t: ReceiveView; canSave: boolean; onDecline: () => void; onSave: () => void }) {
  const saveButton = canSave && !t.saved && !t.saving && (
    <button onClick={onSave} className={`${BUTTON} text-white bg-blue-600 hover:bg-blue-500`}>
      {t.saveError ? 'Retry save…' : 'Save as…'}
    </button>
  )
  const notes = (
    <>
      {t.orphaned && (t.phase === 'receiving' || t.phase === 'complete') && (
        <p className="mt-2 text-xs text-amber-400" data-testid="sender-left">
          {peerName(t.senderId)} left{t.phase === 'receiving' ? '; finishing with the other receivers.' : ' before the end; the file was finished with the other receivers.'}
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
            label={<>Receiving <span className="text-white font-semibold">{t.fileName}</span> from {peerName(t.senderId)}</>}
            progress={t.progress}
            detail={`${formatBytes(t.size)} · swarm of ${plural(t.peers, 'peer')}`}
            color="bg-green-500 shadow-[0_0_10px_rgba(34,197,94,0.6)]"
          />
          <div className="mt-3 flex gap-2">
            {saveButton}
            <button onClick={onDecline} className={`${BUTTON} text-neutral-200 bg-neutral-800 hover:bg-neutral-700`}>
              Decline
            </button>
          </div>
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
            </div>
          )}
          {notes}
        </>
      )
    case 'ended':
      return (
        <Result ok={false}>
          The broadcast of {t.fileName} ended before it arrived
          {t.error && <span className="block mt-2 text-sm font-normal text-red-300">{t.error}</span>}
        </Result>
      )
    case 'declined':
      return <Result ok={false}>You declined {t.fileName}</Result>
    case 'failed':
      return <Result ok={false}>Receiving {t.fileName} failed: {t.error}</Result>
  }
}
