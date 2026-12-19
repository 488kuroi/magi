// The services of the open Conversation (spec 2026-12-04-reachable-services §3, §6): name, owner, state, the address (a link to
// the service's port on this page's host, opening in a new tab with no opener and no Referer; a copy button for tcp), the buttons
// per owner and, for a merged service, its last output lines behind a "Log" toggle.
import { useEffect, useId, useRef, useState } from 'react'
import { t } from '../i18n/index.ts'
import { ApiLink } from '../shell/ApiLink'
import { Ask } from './Ask'
import { serviceAddress, serviceButtons, stateLabel, type Service, type ServiceOp } from './live/services'
import './files.css'
import './services.css'

type LogResult = { lines: string[] } | { error: string }

function Copy({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState<string | null>(null)
  // The "Copied" reset is cleared when the row goes (W-13): no state change after unmount.
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setDone(t('magi.copy.done'))
    } catch {
      setDone(t('magi.copy.failed'))
    }
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setDone(null), 1500)
  }
  return (
    <button type="button" className="fp-btn" aria-label={label} onClick={() => void copy()}>
      {done ?? t('magi.copy.button')}
    </button>
  )
}

function ServiceRow({ s, onAction, onLog }: { s: Service; onAction: (sid: string, op: ServiceOp) => Promise<string | null>; onLog: (sid: string) => Promise<LogResult> }) {
  const addr = serviceAddress(location, s)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [log, setLog] = useState<LogResult | null>(null)
  const [loading, setLoading] = useState(false)
  const logId = useId()
  // An open Log is read again when the service changes state (W-10: starting → failed kept the old lines).
  const open = log !== null
  useEffect(() => {
    if (!open) return
    let off = false
    // Closed meanwhile: it stays closed.
    void onLog(s.id).then((r) => !off && setLog((cur) => (cur === null ? null : r)))
    return () => {
      off = true
    }
    // Only a state change reloads it; opening it loads it in toggleLog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.state])
  const run = async (op: ServiceOp) => {
    setBusy(true)
    setError(null)
    setError(await onAction(s.id, op))
    setBusy(false)
  }
  const toggleLog = async () => {
    if (log) return setLog(null)
    if (loading) return
    setLoading(true)
    setLog(await onLog(s.id))
    setLoading(false)
  }
  return (
    <li className="svc">
      <span className="svc-name">{s.name}</span>
      <span className="svc-owner">{s.owner === 'merged' ? t('magi.service.merged') : s.owner.toUpperCase()}</span>
      <span className={`svc-state svc-state--${s.state}`}>{stateLabel(s.state)}</span>
      <span className="svc-addr">
        {addr.href ? (
          <ApiLink href={addr.href} name={s.name}>
            {addr.text}
          </ApiLink>
        ) : (
          <>
            <code>{addr.text}</code>
            {s.kind === 'tcp' && <Copy text={addr.text} label={t('magi.service.copyAddress', { name: s.name })} />}
          </>
        )}
      </span>
      <span className="svc-actions">
        {serviceButtons(s).map((b) =>
          b.op === 'release' ? (
            <Ask
              key={b.op}
              label={b.label}
              question={t(s.owner === 'merged' ? 'magi.service.removeAsk' : 'magi.service.releaseAsk', { name: s.name })}
              yes={b.label}
              onYes={() => onAction(s.id, b.op)}
            />
          ) : (
            <button key={b.op} type="button" className="fp-btn" aria-label={t('magi.service.actionLabel', { action: b.label, name: s.name })} disabled={busy || b.disabled} onClick={() => void run(b.op)}>
              {b.label}
            </button>
          ),
        )}
        {s.owner === 'merged' && (
          <button type="button" className="fp-btn" aria-label={t('magi.service.logOf', { name: s.name })} aria-expanded={!!log} aria-controls={logId} disabled={loading} onClick={() => void toggleLog()}>
            {t('magi.service.log')}
          </button>
        )}
      </span>
      {error && (
        <span className="fp-error" role="alert">
          {error}
        </span>
      )}
      {log && ('error' in log ? <span id={logId} className="fp-error" role="alert">{log.error}</span> : <pre id={logId} className="svc-log">{log.lines.length ? log.lines.join('\n') : t('magi.service.noOutput')}</pre>)}
    </li>
  )
}

export function ServicesCard({
  services,
  onAction,
  onLog,
}: {
  services: Service[]
  onAction: (sid: string, op: ServiceOp) => Promise<string | null>
  onLog: (sid: string) => Promise<LogResult>
}) {
  if (services.length === 0) return null
  return (
    <section className="svc-card" aria-label={t('magi.services.title')}>
      {/* fixes3: no title of its own: the Services page's <h1> is the one title, as on the other pages. */}
      <ul className="fp-list">
        {services.map((s) => (
          <ServiceRow key={s.id} s={s} onAction={onAction} onLog={onLog} />
        ))}
      </ul>
    </section>
  )
}
