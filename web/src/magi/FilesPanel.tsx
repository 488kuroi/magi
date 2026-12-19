// The Conversation's uploaded files (spec 2026-12-02-docker-runtime §8): each file with its scope, size and a delete that asks first,
// in the page. The Conversation's and the private-exchange deletes are in their own views (deletes.ts, decision 12).
import { t } from '../i18n/index.ts'
import { Ask } from './Ask'
import { fmtSize } from './attachments'
import type { UploadedFile } from './live/useMagi'
import './panels.css'
import './files.css'

const up = (s: string) => s.toUpperCase()

export function FilesPanel({
  files,
  onDeleteFile,
  onClose,
}: {
  files: UploadedFile[]
  onDeleteFile: (id: string) => Promise<string | null>
  onClose: () => void
}) {
  return (
    <div className="sheet-backdrop sheet-backdrop--center" onClick={onClose}>
      <section className="sheet fp" role="dialog" aria-modal="true" aria-label={t('magi.files.title')} onClick={(e) => e.stopPropagation()}>
        <header className="sheet-head">
          <span className="sheet-kanji">資料</span>
          <h2>{t('magi.files.heading')}</h2>
          <button className="icon-btn" onClick={onClose} aria-label={t('magi.close')}>
            ✕
          </button>
        </header>
        {files.length === 0 ? (
          <p className="fp-empty">{t('magi.files.none')}</p>
        ) : (
          <ul className="fp-list">
            {files.map((f) => (
              <li key={f.id}>
                <span className="fp-name" title={f.path}>
                  {f.name}
                </span>
                <span className="fp-meta">
                  {f.scope === 'shared' ? t('magi.files.shared') : t('magi.files.only', { name: up(f.scope) })} · {fmtSize(f.size)}
                </span>
                <Ask label={t('magi.delete.yes')} question={t('magi.files.deleteAsk', { name: f.name })} yes={t('magi.files.deleteYes')} onYes={() => onDeleteFile(f.id)} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
