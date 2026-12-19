// PROTOTYPE (ticket 14): approval flow, variant C (focused sheet) chosen by the user on 2026-11-11.
import { useEffect, useState, type KeyboardEvent as KeyEv } from 'react'
import { t, tn } from '../../i18n/index.ts'
import type { MagusId } from '../../magi/types'
import type { ApprovalRequest, Resolution } from './approvalMock'
import './approvals.css'

export type ResolvedMap = Record<string, NonNullable<ApprovalRequest['resolved']>>
/** `only`: answer for these Magi only (a grouped request); unset = all of them. */
export type OnResolve = (id: string, as: Resolution, note?: string, only?: MagusId[]) => void
type NameOf = (id: MagusId) => string

const stateOf = (r: ApprovalRequest, res: ResolvedMap) => res[r.id] ?? r.resolved
const askers = (r: ApprovalRequest) => r.magi ?? [r.magus]

function Stamp({ s }: { s: NonNullable<ApprovalRequest['resolved']> }) {
  return (
    <span className={`ap-stamp ap-stamp--${s.as}`}>
      {t(`shell.approval.res.${s.as}`)} · {s.by === 'this device' ? t('shell.approval.youThisDevice') : t('shell.approval.resolvedOn', { by: s.by })} · {s.at}
      {s.note && <span className="ap-note"> · “{s.note}”</span>}
    </span>
  )
}

/** The SEC-03 fields: Magus, Ticket, reason, command/resource, impact, less risky alternative. */
function Fields({ r }: { r: ApprovalRequest }) {
  return (
    <dl className="ap-fields">
      <dt>{t('shell.approval.why')}</dt>
      <dd>{r.reason}</dd>
      <dt>{t('shell.approval.impact')}</dt>
      <dd>{r.impact}</dd>
      <dt>{t('shell.approval.safer')}</dt>
      <dd>{r.alternative}</dd>
    </dl>
  )
}

function Head({ r, name }: { r: ApprovalRequest; name: NameOf }) {
  return (
    <div className="ap-head">
      <b className="who">{askers(r).map(name).join(' · ')}</b> <span className="tag">{t('shell.approval.tag')}</span> <span className="ap-kind">{t(`shell.approval.kind-${r.kind}`)}</span>{' '}
      <span className="dim">
        {r.ticket} · {r.time}
      </span>
      {r.rule && <span className="ap-rule">{r.rule}</span>}
    </div>
  )
}

function Actions({ r, name, onResolve: resolveAll }: { r: ApprovalRequest; name: NameOf; onResolve: OnResolve }) {
  const [safer, setSafer] = useState(false)
  const [note, setNote] = useState(r.alternative)
  const all = askers(r)
  const [only, setOnly] = useState<MagusId[]>(all)
  const onResolve: OnResolve = (id, as, n) => resolveAll(id, as, n, only.length === all.length ? undefined : only)
  const pick = all.length > 1 && (
    <div className="ap-for" role="group" aria-label={t('shell.approval.answerFor')}>
      <span className="dim">{t('shell.approval.for')}</span>
      {all.map((m) => (
        <label key={m} className="ap-chip">
          <input type="checkbox" checked={only.includes(m)} onChange={(e) => setOnly((o) => (e.target.checked ? [...o, m] : o.filter((x) => x !== m)))} />
          {name(m)}
        </label>
      ))}
    </div>
  )
  if (safer)
    return (
      <form
        className="ap-safer"
        onSubmit={(e) => {
          e.preventDefault()
          onResolve(r.id, 'safer', note.trim() || r.alternative)
        }}
      >
        {pick}
        <label>
          {t('shell.approval.tell', { names: only.map(name).join(', ') })}
          <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} autoFocus />
        </label>
        <div className="ap-btns">
          <button type="submit" className="ap-btn ap-btn--safer" disabled={!only.length}>{t('shell.approval.sendSafer')}</button>
          <button type="button" className="ap-btn ap-btn--ghost" onClick={() => setSafer(false)}>{t('shell.approval.back')}</button>
        </div>
      </form>
    )
  const none = !only.length
  return (
    <>
    {pick}
    <div className="ap-btns">
      <button className="ap-btn ap-btn--ok" disabled={none} onClick={() => onResolve(r.id, 'approved')}>{t('shell.approval.approve')}</button>
      <button className="ap-btn ap-btn--no" disabled={none} onClick={() => onResolve(r.id, 'denied')}>{t('shell.approval.deny')}</button>
      <button className="ap-btn ap-btn--ghost" disabled={none} onClick={() => setSafer(true)}>{t('shell.approval.saferPath')}</button>
      {/* Auto-approval (ticket 14 addendum): never offered on requests that always ask. */}
      {!r.rule && (
        <button className="ap-btn ap-btn--ghost" disabled={none} onClick={() => onResolve(r.id, 'approved', `auto-approve ${r.kind === 'bash' ? 'commands' : r.kind} like this for ${r.ticket}`)}>
          {t('shell.approval.autoApprove', { ticket: r.ticket })}
        </button>
      )}
    </div>
    </>
  )
}

/* ---------- one-line marker in the stream ---------- */
/** `self`: drawn in the asking Magus's own tab, so its name is left out.
 *  `onOpen`: a pending marker opens its request in the sheet, even after "Later"; a resolved one is plain text (ticket 14, 2026-11-12). */
export function ApprovalMarker({ r, res, name, self, onOpen }: { r: ApprovalRequest; res: ResolvedMap; name: NameOf; self?: boolean; onOpen?: () => void }) {
  const s = stateOf(r, res)
  const open = !s && onOpen
  return (
    <p
      className={`ln ap-marker${s ? ' is-done' : ''}${open ? ' is-open' : ''}`}
      {...(open
        ? { role: 'button', tabIndex: 0, onClick: onOpen, onKeyDown: (e: KeyEv) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onOpen()) }
        : {})}
    >
      <span className={s ? 'dot dot--ok' : 'alert'} aria-hidden>{s ? '●' : '!'}</span> {!self && <b className="who">{askers(r).map(name).join(' · ')}</b>}{' '}
      <span className="call">{r.action}</span> {s ? <Stamp s={s} /> : <span className="dim">{t('shell.approval.openRequest')}</span>}
    </p>
  )
}

/* ---------- focused sheet, one request at a time, keyboard A / D / S ---------- */
/** `focus`: a card id asked for by a click on its marker; `n` changes on every click so the same marker can reopen it. */
export function ApprovalSheet({ items, res, name, onResolve, focus }: { items: ApprovalRequest[]; res: ResolvedMap; name: NameOf; onResolve: OnResolve; focus?: { id: string; n: number } | null }) {
  const pending = items.filter((r) => !stateOf(r, res))
  const [i, setI] = useState(0)
  const [hidden, setHidden] = useState(false)
  const [seen, setSeen] = useState(focus)
  if (focus !== seen) {
    setSeen(focus)
    const at = focus ? pending.findIndex((r) => r.id === focus.id) : -1
    if (at >= 0) {
      setI(at)
      setHidden(false)
    }
  }
  const idx = Math.min(i, Math.max(0, pending.length - 1))
  const r = pending[idx]

  useEffect(() => {
    if (!r || hidden) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, [contenteditable]')) return
      if (e.key === 'a') onResolve(r.id, 'approved')
      if (e.key === 'd') onResolve(r.id, 'denied')
      if (e.key === 'Escape') setHidden(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [r, hidden, onResolve])

  if (!r) return null
  if (hidden)
    return (
      <button className="ap-pill" onClick={() => setHidden(false)}>
        <span className="alert" aria-hidden>!</span> {tn('shell.approval.pending', pending.length)}
      </button>
    )
  return (
    <div className="ap-scrim" role="presentation" onClick={(e) => e.target === e.currentTarget && setHidden(true)}>
      <section className="ap-sheet" role="dialog" aria-modal="true" aria-label={t('shell.approval.dialog', { name: name(r.magus) })}>
        <div className="ap-sheet-top">
          <span>
            {t('shell.approval.request', { n: idx + 1, total: pending.length })}
          </span>
          <span className="ap-sheet-nav">
            <button className="ap-btn ap-btn--ghost" disabled={idx === 0} onClick={() => setI(idx - 1)} aria-label={t('shell.approval.prev')}>‹</button>
            <button className="ap-btn ap-btn--ghost" disabled={idx === pending.length - 1} onClick={() => setI(idx + 1)} aria-label={t('shell.approval.next')}>›</button>
            <button className="ap-btn ap-btn--ghost" onClick={() => setHidden(true)}>{t('shell.approval.later')}</button>
          </span>
        </div>
        <Head r={r} name={name} />
        <pre className="ap-action ap-action--big">{r.action}</pre>
        <Fields r={r} />
        <Actions key={r.id + askers(r).join()} r={r} name={name} onResolve={onResolve} />
        <p className="ap-keys dim">{t('shell.approval.keys')}</p>
      </section>
    </div>
  )
}
