import { useState } from 'react'
import { t } from '../i18n/index.ts'

/** The inline two-step confirmation: the button, then the question with the confirming button and Cancel. */
export function Confirm({ label, question, yes, onYes, disabled }: { label: string; question: string; yes: string; onYes: () => void; disabled?: boolean }) {
  const [asking, setAsking] = useState(false)
  if (!asking)
    return (
      <button type="button" className="tk-btn tk-btn--danger" disabled={disabled} onClick={() => setAsking(true)}>
        {label}
      </button>
    )
  return (
    <span className="tk-confirm" role="group" aria-label={question}>
      <span>{question}</span>
      <button
        type="button"
        className="tk-btn tk-btn--danger-solid"
        onClick={() => {
          setAsking(false)
          onYes()
        }}
      >
        {yes}
      </button>
      <button type="button" className="tk-btn" onClick={() => setAsking(false)}>
        {t('tickets.cancel')}
      </button>
    </span>
  )
}
