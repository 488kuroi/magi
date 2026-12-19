import { useEffect, type ReactNode } from 'react'
import { t } from '../i18n/index.ts'
import type { MagusView } from './types'
import './panels.css'

/** Operational details of one Magus (mobile: opened from the details pin; desktop, update 2026-12-19: by a double-click on the Magus). Escape or Close closes it. */
export function MagusDetails({ magus, onClose, actions }: { magus: MagusView; onClose: () => void; /** Live: this Magus's own delete (deletes.ts). */ actions?: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const pct = magus.contextUsed === null ? null : Math.round(magus.contextUsed * 100)
  const rows: [string, string][] = [
    [t('magi.details.role'), t(`magi.role.${magus.id}`).toUpperCase()],
    [t('magi.details.agent'), magus.agent.toUpperCase()],
    [t('magi.details.provider'), magus.provider.toUpperCase()],
    [t('magi.details.model'), magus.model.toUpperCase()],
    [t('magi.details.status'), t(`magi.details.status.${magus.status}`)],
    [t('magi.details.context'), pct === null ? t('magi.details.contextNa') : `${pct}%`],
    [t('magi.details.tokens'), magus.tokens === null ? t('magi.na') : magus.tokens.toLocaleString('en-US')],
    [t('magi.details.checkpoint'), magus.lastCheckpoint ?? '—'],
    ...(magus.agreement === undefined ? [] : [[t('magi.details.agreement'), `${magus.agreement}%`] as [string, string]]),
  ]
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <section
        className={`sheet sheet--${magus.status}`}
        role="dialog"
        aria-modal="true"
        aria-label={t('magi.details.title', { name: magus.name })}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="sheet-head">
          <span className="sheet-kanji">詳細</span>
          <h2>
            {magus.name} • {magus.number}
          </h2>
          <button className="icon-btn" onClick={onClose} aria-label={t('magi.close')}>
            ✕
          </button>
        </header>
        {pct !== null && (
          <div className="ctx-bar" aria-hidden>
            <div style={{ width: `${pct}%` }} />
          </div>
        )}
        <dl className="kv">
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        {actions && <div className="sheet-actions">{actions}</div>}
      </section>
    </div>
  )
}
