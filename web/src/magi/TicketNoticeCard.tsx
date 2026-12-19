// Requirements watcher (spec 2026-12-08-requirements-watcher): above the home console, "Ticket KAN-31 changed in Jira", the diff, and the
// answers: Notify the Magi or Ignore; after the review, Confirm update. Hard steps (merge, Apply, Connector writes, services) wait meanwhile.
import { useState } from 'react'
import { t } from '../i18n/index.ts'
import { answerNotice, diffRows, noticeHead, type Notice, type NoticeAnswer } from '../tickets/ticketNotice'
import './files.css'
import './services.css'

export function TicketNoticeCard({ conv, notice }: { conv: string; notice: Notice }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const answer = async (a: NoticeAnswer) => {
    setBusy(true)
    setError(null)
    const r = await answerNotice(conv, a)
    if ('error' in r) setError(r.error)
    setBusy(false)
  }
  const rows = diffRows(notice.diff)
  let field = ''
  const lines = rows.map((r) => {
    const head = r.field !== field ? `${(field = r.field)}:\n` : ''
    return `${head}${r.op === '…' ? '…' : `${r.op} ${r.text}`}`
  })
  return (
    <section className="svc-card ticket-notice" role="alert" aria-label={t('magi.notice.label')}>
      <h2 className="fp-head">{noticeHead(notice)}</h2>
      <p className="svc-name">
        {notice.state === 'pending'
          ? t('magi.notice.pending')
          : t('magi.notice.review')}
      </p>
      <pre className="svc-log">{lines.join('\n')}</pre>
      <span className="svc-actions">
        {notice.state === 'pending' ? (
          <>
            <button type="button" className="fp-btn" disabled={busy} onClick={() => void answer('notify')}>
              {t('magi.notice.notify')}
            </button>
            <button type="button" className="fp-btn" disabled={busy} onClick={() => void answer('ignore')}>
              {t('magi.notice.ignore')}
            </button>
          </>
        ) : (
          <button type="button" className="fp-btn" disabled={busy} onClick={() => void answer('confirm')}>
            {t('magi.notice.confirm')}
          </button>
        )}
      </span>
      {error && <p className="svc-name" role="status">{error}</p>}
    </section>
  )
}
