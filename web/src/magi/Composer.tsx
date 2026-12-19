import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n/index.ts'
import { toAttachment, type Attachment } from './attachments'
import { AttachmentPreview } from './AttachmentPreview'
import { sendMode } from './sendMode'
import { DEFAULT_SCOPE, type FileScope, type ScopeChoice, scopeChoices, scopeOf } from './fileScope'
import type { MagusId } from './types'
import './files.css'

// Minimal Web Speech API typing (Chrome/Safari expose it as webkitSpeechRecognition).
type Recognition = {
  lang: string
  continuous: boolean
  interimResults: boolean
  start(): void
  stop(): void
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null
  onend: (() => void) | null
  onerror: ((e: { error: string }) => void) | null
}
const SpeechRec = (globalThis as unknown as Record<string, (new () => Recognition) | undefined>).SpeechRecognition ??
  (globalThis as unknown as Record<string, (new () => Recognition) | undefined>).webkitSpeechRecognition

/**
 * Question field with attachments (+, drag and drop, paste) and dictation. Left of the field a 2×2 grid of square buttons
 * (+ attach, AUTO / STOP, NEW); right of it send above dictation.
 */
export function Composer({
  selectedName,
  selected = null,
  onSubmit,
  running = false,
  canStop = false,
  onStop,
  onNew,
  auto = true,
  onAuto,
}: {
  selectedName: string | null
  /** The Magus the message goes to alone (null = all three): its files may go to "This Magus only" or "Shared". */
  selected?: MagusId | null
  onSubmit: (text: string, files: Attachment[], scope: FileScope) => void
  /** A turn is running: what is sent now is queued until it ends. */
  running?: boolean
  /** Some Magus is at work, so STOP has something to stop. */
  canStop?: boolean
  /** STOP: interrupts the current turn of all Magi; they stay running. */
  onStop?: () => void
  /** NEW: a new Conversation on this Project, then opened; resolves to why not, or null. Off without it. */
  onNew?: () => Promise<string | null>
  /** Auto mode (spec 2026-11-17-auto-mode): local, reversible steps run without a card. Hidden without onAuto. */
  auto?: boolean
  onAuto?: (on: boolean) => void
}) {
  const [text, setText] = useState('')
  const [files, setFiles] = useState<Attachment[]>([])
  const [dragging, setDragging] = useState(false)
  const [scope, setScope] = useState<ScopeChoice>(DEFAULT_SCOPE)
  const choices = scopeChoices(selected)
  // Another Magus, or all three: the choice starts again from Shared.
  useEffect(() => setScope(DEFAULT_SCOPE), [selected])
  const [listening, setListening] = useState(false)
  const [micError, setMicError] = useState<string | null>(null)
  const [newError, setNewError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const recRef = useRef<Recognition | null>(null)
  const baseRef = useRef('')

  const add = async (list: FileList | File[]) => {
    const next = await Promise.all(Array.from(list).map(toAttachment))
    setFiles((f) => [...f, ...next])
  }
  const remove = (id: string) =>
    setFiles((f) => {
      const gone = f.find((a) => a.id === id)
      if (gone) URL.revokeObjectURL(gone.url)
      return f.filter((a) => a.id !== id)
    })

  // The whole page is a drop zone while the composer is mounted.
  useEffect(() => {
    let depth = 0
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files')
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return
      depth++
      setDragging(true)
    }
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return
      depth = Math.max(0, depth - 1)
      if (!depth) setDragging(false)
    }
    const over = (e: DragEvent) => hasFiles(e) && e.preventDefault()
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth = 0
      setDragging(false)
      if (e.dataTransfer?.files.length) void add(e.dataTransfer.files)
    }
    window.addEventListener('dragenter', enter)
    window.addEventListener('dragleave', leave)
    window.addEventListener('dragover', over)
    window.addEventListener('drop', drop)
    return () => {
      window.removeEventListener('dragenter', enter)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('dragover', over)
      window.removeEventListener('drop', drop)
    }
  }, [])

  useEffect(() => () => recRef.current?.stop(), [])

  const toggleMic = () => {
    if (listening) {
      recRef.current?.stop()
      return
    }
    if (!SpeechRec) {
      setMicError(t('magi.composer.micUnsupported'))
      return
    }
    const rec = new SpeechRec()
    rec.lang = navigator.language || 'it-IT'
    rec.continuous = true
    rec.interimResults = true
    baseRef.current = text ? `${text.trimEnd()} ` : ''
    let finalText = ''
    rec.onresult = (e) => {
      let interim = ''
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i]
        if (r.isFinal) finalText += r[0].transcript
        else interim += r[0].transcript
      }
      setText(baseRef.current + finalText + interim)
    }
    rec.onerror = (e) => setMicError(e.error === 'not-allowed' ? t('magi.composer.micDenied') : t('magi.composer.micError', { error: e.error }))
    rec.onend = () => setListening(false)
    recRef.current = rec
    setMicError(null)
    setListening(true)
    rec.start()
  }

  const mode = sendMode({ hasContent: !!text.trim() || files.length > 0, running })
  const createNew = async () => {
    if (!onNew) return
    setCreating(true)
    setNewError(null)
    const why = await onNew()
    setCreating(false)
    setNewError(why)
  }

  const submit = () => {
    const t = text.trim()
    if (!t && !files.length) return
    recRef.current?.stop()
    onSubmit(t, files, scopeOf(selected, scope)) // object URLs stay alive: the chat keeps showing the previews
    setText('')
    setFiles([])
    setScope(DEFAULT_SCOPE)
  }

  return (
    <form
      className="magi-fields"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      {files.length > 0 && (
        <div className="att-tray" aria-label={t('magi.composer.attachments')}>
          {files.map((a) => (
            <AttachmentPreview key={a.id} a={a} onRemove={() => remove(a.id)} />
          ))}
          {choices && (
            <span className="att-scope" role="radiogroup" aria-label={t('magi.composer.whoReads')}>
              {choices.map((c) => (
                <label key={c.value} className={`att-scope-opt${scope === c.value ? ' is-on' : ''}`}>
                  <input type="radio" name="file-scope" value={c.value} checked={scope === c.value} onChange={() => setScope(c.value)} />
                  {c.label}
                </label>
              ))}
            </span>
          )}
        </div>
      )}
      <div className={`field${selectedName ? ' field--priority' : ''}`}>
        <span className="composer">
          <span className="cmp-grid">
            <button type="button" className="cmp-btn cmp-sq cmp-attach" onClick={() => fileRef.current?.click()} aria-label={t('magi.composer.attach')} title={t('magi.composer.attach')}>
              +
            </button>
            {onAuto && (
              <button
                type="button"
                className={`cmp-btn cmp-sq cmp-auto${auto ? ' is-on' : ''}`}
                onClick={() => onAuto(!auto)}
                aria-pressed={auto}
                aria-label="AUTO"
                title={t(auto ? 'magi.composer.autoOn' : 'magi.composer.autoOff')}
              >
                AUTO
              </button>
            )}
            <button
              type="button"
              className="cmp-btn cmp-sq cmp-stop"
              onClick={onStop}
              disabled={!canStop || !onStop}
              aria-label={t('magi.composer.stop')}
              title={t('magi.composer.stopTitle')}
            >
              <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden>
                <rect x="5" y="5" width="14" height="14" fill="currentColor" />
              </svg>
            </button>
            <button
              type="button"
              className="cmp-btn cmp-sq cmp-new"
              onClick={() => void createNew()}
              disabled={!onNew || creating}
              aria-label={t('magi.composer.new')}
              title={t('magi.composer.newTitle')}
            >
              {t('magi.composer.newBtn')}
            </button>
          </span>
          <textarea
            name="question"
            aria-label={selectedName ? t('magi.composer.questionTo', { name: selectedName }) : t('magi.composer.question')}
            autoComplete="off"
            enterKeyHint="send"
            rows={3}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              // Enter sends, Shift+Enter starts a new line; Enter that confirms an IME composition does neither.
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                submit()
              }
            }}
            onPaste={(e) => {
              if (e.clipboardData.files.length) {
                e.preventDefault()
                void add(e.clipboardData.files)
              }
            }}
            // With the label gone, the field itself says who a priority question goes to.
            placeholder={listening ? t('magi.composer.listening') : selectedName ? `→ ${selectedName}` : ''}
          />
          <span className="cmp-side">
            {mode === 'queue' ? (
              <button type="submit" className="cmp-btn cmp-sq cmp-send cmp-queue" aria-label={t('magi.composer.queue')} title={t('magi.composer.queue')}>
                <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden>
                  <path d="M3 6h12M3 11h12M3 16h7M18 13v8M14 17h8" stroke="currentColor" strokeWidth="2.2" fill="none" />
                </svg>
              </button>
            ) : (
              <button type="submit" className="cmp-btn cmp-sq cmp-send" disabled={mode === 'idle'} aria-label={t('magi.composer.send')} title={t('magi.composer.send')}>
                ↵
              </button>
            )}
            <button
              type="button"
              className={`cmp-btn cmp-sq cmp-mic${listening ? ' is-on' : ''}`}
              onClick={toggleMic}
              aria-pressed={listening}
              aria-label={t(listening ? 'magi.composer.dictateStop' : 'magi.composer.dictate')}
              title={t(listening ? 'magi.composer.dictateStop' : 'magi.composer.dictate')}
            >
              <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden>
                <rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor" />
                <path d="M6 11a6 6 0 0 0 12 0M12 17v4M9 21h6" stroke="currentColor" strokeWidth="2" fill="none" />
              </svg>
            </button>
          </span>
        </span>
      </div>
      {micError && <p className="cmp-error">{micError}</p>}
      {newError && <p className="cmp-error" role="alert">{newError}</p>}
      <input ref={fileRef} type="file" multiple hidden onChange={(e) => e.target.files && void add(e.target.files).then(() => (e.target.value = ''))} />
      {dragging && (
        <div className="drop-overlay" aria-hidden>
          <span>{t('magi.composer.drop')} · 添付</span>
        </div>
      )}
    </form>
  )
}
