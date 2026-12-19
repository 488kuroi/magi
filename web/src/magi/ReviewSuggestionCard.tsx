// Ticket review suggestion (spec 2026-12-18-ticket-review-suggestion): above the home console, "KAN-2 is ready for review" after a
// publish, with the Ticket's own statuses. MAGI changes nothing until Move is pressed.
import { useEffect, useState } from 'react'
import { t } from '../i18n/index.ts'
import { dismissReview, moveTicket, readMenu, reviewHead, type Review, type ReviewMenu } from '../tickets/reviewSuggestion'
import './files.css'
import './services.css'

export function ReviewSuggestionCard({ conv, review }: { conv: string; review: Review }) {
  const [menu, setMenu] = useState<ReviewMenu | null>(null)
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The menu is read again for every notice (a later publish replaces it): the Ticket's statuses may have changed.
  useEffect(() => {
    let live = true
    void readMenu(conv).then((m) => {
      if (!live) return
      if ('error' in m) setError(m.error)
      else {
        setError(null)
        setMenu(m)
        setStatus(m.preselected)
      }
    })
    return () => {
      live = false
    }
  }, [conv, review])
  const run = async (f: () => ReturnType<typeof dismissReview>) => {
    setBusy(true)
    setError(null)
    const r = await f()
    if ('error' in r) setError(r.error)
    setBusy(false)
  }
  return (
    <section className="svc-card review-suggestion" aria-label={t('magi.review.label')}>
      <h2 className="fp-head">{reviewHead(review)}</h2>
      <p className="svc-name">
        {t(review.folder ? 'magi.review.textFolder' : 'magi.review.textBranch')}
      </p>
      <span className="svc-actions">
        <label>
          {t('magi.review.status')}{' '}
          <select value={status} disabled={busy || !menu} onChange={(e) => setStatus(e.target.value)} aria-label={t('magi.review.status')}>
            {(menu?.choices ?? []).map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="fp-btn" disabled={busy || !menu || !status} onClick={() => void run(() => moveTicket(conv, status))}>
          {t('magi.review.move')}
        </button>
        <button type="button" className="fp-btn" disabled={busy} onClick={() => void run(() => dismissReview(conv))}>
          {t('magi.review.dismiss')}
        </button>
      </span>
      {error && (
        <p className="svc-name" role="status">
          {error}
        </p>
      )}
    </section>
  )
}
