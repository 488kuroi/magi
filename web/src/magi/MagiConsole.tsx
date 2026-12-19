import { useEffect, useRef, useState, type ReactNode } from 'react'
import { t } from '../i18n/index.ts'
import { AttachmentPreview } from './AttachmentPreview'
import { Markdown } from './Markdown'
import type { ConsoleEntry } from './consoleMock'
import type { MagusId, MagusView } from './types'
import './console.css'

const SPIN = ['·', '✢', '✳', '✻', '✽', '✻', '✳', '✢']
type Filter = MagusId | 'all'

const fmtTokens = (n: number | null) => (n === null ? '—' : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))

/** Terminal-style stream where the Magi answer (unified view + per-Magus filter). */
export function MagiConsole({
  magi,
  entries,
  renderApproval,
}: {
  magi: MagusView[]
  entries: ConsoleEntry[]
  /** PROTOTYPE (ticket 14): how the active variant draws an approval entry in the stream; `tab` is the open console tab. */
  renderApproval?: (id: string, tab: Filter) => ReactNode
}) {
  const [filter, setFilter] = useState<Filter>('all')
  const [tick, setTick] = useState(0)
  // When each Magus started its current run, so the timer shows real elapsed time.
  const [since, setSince] = useState<Partial<Record<MagusId, number>>>({})
  const [now, setNow] = useState(() => Date.now())
  const bodyRef = useRef<HTMLDivElement>(null)
  const working = magi.filter((m) => m.status === 'working')

  const workingKey = working.map((m) => m.id).join(',')
  useEffect(() => {
    if (!workingKey) return
    const ids = workingKey.split(',') as MagusId[]
    const t = setInterval(() => {
      const t0 = Date.now()
      setTick((x) => x + 1)
      setNow(t0)
      setSince((s) => Object.fromEntries(ids.map((id) => [id, s[id] ?? t0])))
    }, 150)
    return () => clearInterval(t)
  }, [workingKey])

  // Also when the working strip appears or changes size: it takes its lines from the messages, which would hide the newest.
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight })
  }, [entries.length, filter, working.length])

  const name = (id: MagusId) => magi.find((m) => m.id === id)!.name
  const statusOf = (id: MagusId) => magi.find((m) => m.id === id)!.status
  const visible = entries.filter((e) => {
    if (e.only === 'tab' && filter === 'all') return false
    if (e.only === 'all' && filter !== 'all') return false
    if (filter === 'all') return true
    if (e.kind === 'say' || e.kind === 'ask' || e.kind === 'fail' || e.kind === 'tool' || e.kind === 'approval') return e.magus === filter
    if (e.kind === 'user') return e.to === 'all' || e.to === filter
    return true
  })

  return (
    <section className="term" aria-label={t('magi.console.label')}>
      <div className="term-tabs" role="tablist" aria-label={t('magi.console.showFrom')}>
        {(['all', ...magi.map((m) => m.id)] as Filter[]).map((f) => (
          <button key={f} role="tab" aria-selected={filter === f} className="term-tab" onClick={() => setFilter(f)}>
            {f === 'all' ? t('magi.all') : name(f)}
            {f !== 'all' && statusOf(f) === 'input' && (
              <span className="term-alert" role="img" aria-label={t('magi.console.needsInput')}>
                ●
              </span>
            )}
          </button>
        ))}
      </div>

      <div className="term-body" ref={bodyRef} role="log" aria-live="polite">
        {visible.map((e, i) => (
          <Line key={i} e={e} self={filter !== 'all'} name={name} statusOf={statusOf} renderApproval={renderApproval && ((id) => renderApproval(id, filter))} />
        ))}
      </div>

      {working.length > 0 && (
        <div className="term-status">
          {working.map((m, i) => {
            const secs = Math.max(0, Math.floor((now - (since[m.id] ?? now)) / 1000))
            return (
              <div key={m.id}>
                <span className="spin">{SPIN[(tick + i * 3) % SPIN.length]}</span> {t(`magi.verb.${m.id}`)}… <b>{m.name}</b>{' '}
                <span className="dim">
                  ({t('magi.console.elapsed', { m: Math.floor(secs / 60), s: secs % 60, tokens: fmtTokens(m.tokens) })})
                </span>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

function Line({
  e,
  self,
  name,
  statusOf,
  renderApproval,
}: {
  e: ConsoleEntry
  /** Drawn in a Magus's own tab: the speaker's name is left out. */
  self: boolean
  name: (id: MagusId) => string
  statusOf: (id: MagusId) => string
  renderApproval?: (id: string) => ReactNode
}) {
  switch (e.kind) {
    case 'system':
      return <p className="ln ln--sys">{e.text}</p>
    case 'user':
      return (
        <div className="ln ln--user">
          <p>
            <span className="prompt">❯</span> {e.to !== 'all' && <span className="to">@{name(e.to)} </span>}
            {e.text}
          </p>
          {e.files && e.files.length > 0 && (
            <div className="att-row">
              {e.files.map((a) => (
                <AttachmentPreview key={a.id} a={a} full />
              ))}
            </div>
          )}
        </div>
      )
    case 'say':
      return (
        <div className="ln ln--md">
          <span className={`dot dot--${statusOf(e.magus)}`}>●</span> {!self && <b className="who">{name(e.magus)}</b>} <Markdown text={e.text} />
        </div>
      )
    case 'ask':
      return (
        <p className="ln ln--ask">
          <span className="alert" aria-hidden>
            ?
          </span>{' '}
          {!self && <b className="who">{name(e.magus)}</b>} <span className="tag">{t('magi.status.inputTag')}</span> {e.text}
        </p>
      )
    case 'fail':
      return (
        <p className="ln ln--fail">
          <span className="dot dot--failed">●</span> {!self && <b className="who">{name(e.magus)}</b>} <span className="tag tag--fail">{t('magi.status.failed')}</span> {e.text}
        </p>
      )
    case 'tool':
      return (
        <div className="ln">
          <p>
            <span className={`dot ${e.ok ? 'dot--ok' : 'dot--err'}`}>●</span> {!self && <b className="who">{name(e.magus)}</b>} <span className="call">{e.call}</span>
          </p>
          <p className={`res${e.ok ? '' : ' res--err'}`}>⎿ {e.result}</p>
        </div>
      )
    case 'approval':
      return <>{renderApproval?.(e.id)}</>
    case 'synth':
      return (
        <div className="ln ln--synth ln--md">
          <b className="who">MAGI</b> <Markdown text={e.text} />
        </div>
      )
    case 'verdict':
      return <p className={`ln ln--verdict ${e.ok ? 'is-ok' : 'is-ko'}`}>{e.text}</p>
  }
}
