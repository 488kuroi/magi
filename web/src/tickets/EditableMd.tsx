import { useState, type ReactNode } from 'react'
import { t } from '../i18n/index.ts'
import { Markdown } from '../magi/Markdown'
import { needsLossyConfirm, type Source } from './filter'
import { MdField } from './MdField'

/**
 * Text shown rendered, with Edit → textarea → Save / Cancel. A Jira text holding parts MAGI cannot write back
 * asks first: "Saving will drop what MAGI cannot convert back: <parts>." with Save anyway / Cancel.
 */
export function EditableMd({
  value,
  source,
  lossy = [],
  label,
  single,
  onSave,
  children,
  extra,
  upload,
}: {
  value: string
  source: Source
  lossy?: string[]
  label: string
  /** A one-line field (the title) instead of Markdown. */
  single?: boolean
  onSave: (text: string) => Promise<boolean>
  /** What is shown when not editing; defaults to the rendered Markdown. */
  children?: ReactNode
  /** Buttons shown next to Edit (e.g. a comment's Delete). */
  extra?: ReactNode
  /** When given, files can be pasted, dropped or attached into the text (see MdField). */
  upload?: (f: File) => Promise<string>
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const [warn, setWarn] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState(0)

  const save = async (force: boolean) => {
    if (draft === null) return
    if (!force && needsLossyConfirm(source, lossy)) return setWarn(true)
    setWarn(false)
    setBusy(true)
    const ok = await onSave(draft)
    setBusy(false)
    if (ok) setDraft(null)
  }

  if (draft === null)
    return (
      <div className="tk-editable">
        {children ?? (value.trim() ? <Markdown text={value} /> : <p className="tk-dim">{t('tickets.noDescription')}</p>)}
        <div className="tk-actions">
          <button type="button" className="tk-btn tk-btn--small" aria-label={t('tickets.editLabel', { label })} onClick={() => setDraft(value)}>
            {t('tickets.edit')}
          </button>
          {extra}
        </div>
      </div>
    )

  return (
    <div className="tk-editable is-editing">
      {single ? (
        <input className="tk-input" aria-label={label} value={draft} onChange={(e) => setDraft(e.target.value)} />
      ) : upload ? (
        <MdField value={draft} onChange={setDraft} upload={upload} label={label} onPending={setPending} />
      ) : (
        <textarea className="tk-input tk-textarea" aria-label={label} value={draft} rows={Math.min(24, Math.max(6, draft.split('\n').length + 1))} onChange={(e) => setDraft(e.target.value)} />
      )}
      {warn ? (
        <div className="tk-warn" role="alert">
          <span>{t('tickets.lossyWarn', { parts: lossy.join(', ') })}</span>
          <button type="button" className="tk-btn tk-btn--primary" disabled={busy || pending > 0} onClick={() => void save(true)}>
            {t('tickets.saveAnyway')}
          </button>
          <button type="button" className="tk-btn" onClick={() => setWarn(false)}>
            {t('tickets.cancel')}
          </button>
        </div>
      ) : (
        <div className="tk-actions">
          <button type="button" className="tk-btn tk-btn--primary" disabled={busy || pending > 0 || (single && !draft.trim())} onClick={() => void save(false)}>
            {busy ? t('tickets.saving') : t('tickets.save')}
          </button>
          <button type="button" className="tk-btn" disabled={busy} onClick={() => setDraft(null)}>
            {t('tickets.cancel')}
          </button>
        </div>
      )}
    </div>
  )
}
