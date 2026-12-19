// Apply to folder (server S-07): in a Conversation on a folder without git, the merged version is kept by MAGI. The card says how
// many files it changes; "Apply to folder" opens the list (A/M/D per path), then Apply or Cancel. A refusal lists the colliding paths
// and why; a stale list is read again. Once applied the button says "Applied".
import { useId, useState } from 'react'
import { t } from '../i18n/index.ts'
import { applyMessage, changeLine, changesSummary, folderButton, type ApplyResult, type FolderView } from './live/folderApply'
import './files.css'
import './services.css'

export function FolderCard({ view, onApply }: { view: FolderView | null; onApply: (sha: string) => Promise<ApplyResult> }) {
  const sha = view?.sha ?? null
  // The list is open, and a message shown, for the merged version they were made for: a new one (or another Conversation) closes
  // the list and drops the message, except "the merged version changed", which is about exactly that.
  const [openFor, setOpenFor] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<{ sha: string; m: ReturnType<typeof applyMessage>; stale: boolean } | null>(null)
  const listId = useId()
  const open = openFor !== null && openFor === sha
  const message = said && (said.sha === sha || said.stale) ? said.m : null
  const setOpen = (on: boolean) => setOpenFor(on ? sha : null)
  const setMessage = (m: ReturnType<typeof applyMessage> | null, stale = false) => setSaid(m && sha ? { sha, m, stale } : null)
  const button = folderButton(view)
  if (!view || !button.show) return message ? <FolderMessage message={message} /> : null
  const apply = async () => {
    if (!sha) return
    setBusy(true)
    const r = await onApply(sha)
    setMessage(applyMessage(r), !r.ok && r.stale === true)
    if (r.ok) setOpen(false)
    setBusy(false)
  }
  return (
    <section className="svc-card" aria-label={t('magi.folder.label')}>
      <h2 className="fp-head">{t('magi.folder.heading')}</h2>
      <p className="svc-name">{t('magi.folder.kept', { summary: changesSummary(view) })}</p>
      <span className="svc-actions">
        {!open && (
          <button type="button" className="fp-btn" disabled={button.disabled || busy} aria-expanded={open} aria-controls={listId} onClick={() => (setOpen(true), setMessage(null))}>
            {button.label}
          </button>
        )}
      </span>
      {open && (
        <div id={listId}>
          <pre className="svc-log">{view.changes.map(changeLine).join('\n')}</pre>
          <span className="svc-actions">
            <button type="button" className="fp-btn" disabled={busy} onClick={() => void apply()}>
              {t('magi.folder.applyConfirm')}
            </button>
            <button type="button" className="fp-btn" disabled={busy} onClick={() => setOpen(false)}>
              {t('magi.cancel')}
            </button>
          </span>
        </div>
      )}
      {message && <FolderMessage message={message} />}
    </section>
  )
}

function FolderMessage({ message }: { message: ReturnType<typeof applyMessage> }) {
  return (
    <div className={message.ok ? 'svc-name' : 'fp-error'} role={message.ok ? 'status' : 'alert'}>
      {message.text}
      {message.lines.length > 0 && (
        <ul>
          {message.lines.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      )}
    </div>
  )
}
