import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n/index.ts'
import { Markdown } from '../magi/Markdown'
import { insertBlock, placeholderFor, swap } from './insert'

let uploads = 0

/**
 * A Markdown textarea that takes files three ways — paste, drop, "Attach files" — and puts each one at the cursor
 * as its own paragraph: a placeholder first, the uploaded image or link when `upload` answers. Under the field a
 * rendered preview shows the images, since a textarea cannot.
 */
export function MdField({
  value,
  onChange,
  upload,
  label,
  rows,
  placeholder,
  onPending,
}: {
  value: string
  onChange: (text: string) => void
  /** Puts the file where it belongs and answers the Markdown to insert (`![name](url)` or `[name](url)`). */
  upload: (f: File) => Promise<string>
  label: string
  rows?: number
  placeholder?: string
  /** How many uploads are still running; the parent keeps Save off meanwhile. */
  onPending?: (n: number) => void
}) {
  const area = useRef<HTMLTextAreaElement>(null)
  // Uploads finish after later keystrokes: always swap into the newest text, never a stale copy.
  const latest = useRef(value)
  useEffect(() => {
    latest.current = value
  }, [value])
  const [pending, setPending] = useState(0)
  const [errors, setErrors] = useState<string[]>([])
  const caret = useRef<number | null>(null)
  // An upload that ends after the field closed (Cancel) must not reopen it.
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => onPending?.(pending), [pending, onPending])
  useEffect(() => {
    if (caret.current !== null && area.current) {
      area.current.setSelectionRange(caret.current, caret.current)
      caret.current = null
    }
  })

  const set = (text: string) => {
    if (!alive.current) return
    latest.current = text
    onChange(text)
  }

  const add = (files: File[]) => {
    if (!files.length) return
    const el = area.current
    let text = latest.current
    let start = el ? el.selectionStart : text.length
    let end = el ? el.selectionEnd : text.length
    const jobs: Array<{ f: File; ph: string }> = []
    for (const f of files) {
      const ph = placeholderFor(f.name, ++uploads)
      const r = insertBlock(text, start, end, ph)
      text = r.text
      start = end = r.cursor
      jobs.push({ f, ph })
    }
    caret.current = start
    set(text)
    setErrors([])
    setPending((n) => n + jobs.length)
    for (const { f, ph } of jobs) {
      upload(f)
        .then((md) => set(swap(latest.current, ph, md)))
        .catch((e: Error) => {
          set(swap(latest.current, ph, null))
          if (alive.current) setErrors((x) => [...x, t('tickets.uploadFailed', { name: f.name, error: e.message })])
        })
        .finally(() => alive.current && setPending((n) => n - 1))
    }
  }

  return (
    <div className="tk-mdfield">
      <textarea
        ref={area}
        className="tk-input tk-textarea"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        rows={rows ?? Math.min(24, Math.max(6, value.split('\n').length + 1))}
        onChange={(e) => set(e.target.value)}
        onPaste={(e) => {
          const files = [...e.clipboardData.files]
          if (!files.length) return
          e.preventDefault()
          add(files)
        }}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) e.preventDefault()
        }}
        onDrop={(e) => {
          const files = [...e.dataTransfer.files]
          if (!files.length) return
          e.preventDefault()
          add(files)
        }}
      />
      <div className="tk-actions">
        <label className="tk-btn tk-btn--small">
          {t('tickets.attachFiles')}
          <input
            type="file"
            multiple
            hidden
            onChange={(e) => {
              add([...(e.target.files ?? [])])
              e.target.value = ''
            }}
          />
        </label>
        {pending > 0 && <span className="tk-dim">{t('tickets.uploading', { count: pending })}</span>}
      </div>
      {errors.map((m) => (
        <p key={m} className="tk-err">
          {m}
        </p>
      ))}
      {value.includes('![') && (
        <div className="tk-preview" aria-label={t('tickets.preview', { label })}>
          <Markdown text={value} />
        </div>
      )}
    </div>
  )
}
