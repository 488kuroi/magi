// "Retry merge" (update 2026-12-19, spec 2026-11-16-one-merged-version): under a turn that ended FAILED because its merge failed.
// It reruns only the merge and the publish, with no new message; it costs the merging Magus's call.
import { t } from '../i18n/index.ts'
import './files.css'
import './services.css'

export function RetryMergeBar({ onRetry }: { onRetry: () => void }) {
  return (
    <section className="svc-card" aria-label={t('magi.retry.label')}>
      <p className="svc-name">{t('magi.retry.text')}</p>
      <span className="svc-actions">
        <button type="button" className="fp-btn" onClick={onRetry}>
          {t('magi.retry.button')}
        </button>
      </span>
    </section>
  )
}
