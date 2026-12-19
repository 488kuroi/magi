// The in-page two-step delete: the button, then the question with the confirming button and Cancel; the refusal, if any, under it.
import { useState } from 'react'
import { t } from '../i18n/index.ts'
import './files.css'

/** A delete button, then the question with the confirming button and Cancel; the refusal, if any, under it. */
export function Ask({ label, question, yes, onYes }: { label: string; question: string; yes: string; onYes: () => Promise<string | null> }) {
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async () => {
    setBusy(true)
    setError(null)
    const why = await onYes()
    setBusy(false)
    setAsking(false)
    setError(why)
  }
  return (
    <span className="fp-ask">
      {!asking ? (
        <button type="button" className="fp-btn fp-btn--danger" onClick={() => setAsking(true)}>
          {label}
        </button>
      ) : (
        <span className="fp-confirm" role="group" aria-label={question}>
          <span>{question}</span>
          <button type="button" className="fp-btn fp-btn--danger-solid" disabled={busy} onClick={() => void run()}>
            {yes}
          </button>
          <button type="button" className="fp-btn" disabled={busy} onClick={() => setAsking(false)}>
            {t('magi.cancel')}
          </button>
        </span>
      )}
      {error && <span className="fp-error" role="alert">{error}</span>}
    </span>
  )
}

