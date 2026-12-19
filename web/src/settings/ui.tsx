// Shared building blocks for settings pages, in the style of the Magus details sheet.
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import './settings.css'

export type Accent = 'cyan' | 'pass' | 'red' | 'grey' | 'orange'

export function Page({ title, lead, children }: { title: string; lead?: string; children: ReactNode }) {
  return (
    <div className="spage">
      <header className="spage-head">
        <h1>{title}</h1>
        {lead && <p>{lead}</p>}
      </header>
      {children}
    </div>
  )
}

export function Panel(props: { title: string; wordmark?: boolean; accent?: Accent; status?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className={`panel panel--${props.accent ?? 'cyan'}`}>
      <header className="panel-head">
        <h2 className={props.wordmark ? 'wordmark' : undefined}>{props.title}</h2>
        {props.status}
        {props.actions && <div className="panel-actions">{props.actions}</div>}
      </header>
      {props.children}
    </section>
  )
}

export function KV({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="kv">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  )
}

export function Status({ level, children }: { level: 'ok' | 'warn' | 'err' | 'off'; children: ReactNode }) {
  return <span className={`status status--${level}`}>{children}</span>
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="sfield">
      <span className="sfield-label">{label}</span>
      {children}
      {hint && <span className="sfield-hint">{hint}</span>}
    </label>
  )
}

export interface Option {
  value: string
  label: string
  disabled?: boolean
}

/**
 * Themed select. Replaces the native <select>, whose OS popup cannot be styled.
 * Not wrapped in <label> (a label would re-open it on every option click).
 */
export function SelectField(props: { label: string; hint?: string; options: Option[]; defaultValue: string; onChange?: (v: string) => void }) {
  const id = useId()
  const [value, setValue] = useState(props.defaultValue)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(() => Math.max(0, props.options.findIndex((o) => o.value === props.defaultValue)))
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const current = props.options.find((o) => o.value === value)

  useEffect(() => {
    if (!open) return
    // Keep the open list on screen near the bottom of the viewport.
    list.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  const pick = (i: number) => {
    const o = props.options[i]
    if (!o || o.disabled) return
    setValue(o.value)
    setActive(i)
    setOpen(false)
    props.onChange?.(o.value)
  }

  const move = (delta: number) => {
    let i = active
    for (let n = 0; n < props.options.length; n++) {
      i = (i + delta + props.options.length) % props.options.length
      if (!props.options[i].disabled) break
    }
    setActive(i)
  }

  const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) setOpen(true)
      else move(e.key === 'ArrowDown' ? 1 : -1)
    } else if ((e.key === 'Enter' || e.key === ' ') && open) {
      e.preventDefault()
      pick(active)
    } else if (e.key === 'Escape') {
      setOpen(false)
    }
  }

  return (
    <div className="sfield" ref={root}>
      <span className="sfield-label" id={`${id}-label`}>
        {props.label}
      </span>
      <div className="sselect">
        <button
          type="button"
          className={`sselect-btn${open ? ' is-open' : ''}`}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-labelledby={`${id}-label ${id}-value`}
          onClick={() => setOpen((o) => !o)}
          onKeyDown={onKey}
        >
          <span id={`${id}-value`}>{current?.label}</span>
          <span className="sselect-caret" aria-hidden>
            ▾
          </span>
        </button>
        {open && (
          <ul ref={list} className="sselect-list" role="listbox" aria-labelledby={`${id}-label`}>
            {props.options.map((o, i) => (
              <li
                key={o.value}
                role="option"
                aria-selected={o.value === value}
                aria-disabled={o.disabled}
                className={`${i === active ? 'is-active' : ''}${o.disabled ? ' is-disabled' : ''}`}
                onMouseEnter={() => !o.disabled && setActive(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(i)}
              >
                <span className="sselect-mark" aria-hidden>
                  {o.value === value ? '■' : ''}
                </span>
                {o.label}
              </li>
            ))}
          </ul>
        )}
      </div>
      {props.hint && <span className="sfield-hint">{props.hint}</span>}
    </div>
  )
}

/** Square toggle cell, echoing the defrag cells. */
export function Toggle(props: { label: string; checked: boolean; onChange?: (v: boolean) => void; locked?: string }) {
  return (
    <label className={`toggle${props.locked ? ' is-locked' : ''}`} title={props.locked}>
      <input
        type="checkbox"
        checked={props.checked}
        disabled={!!props.locked}
        onChange={(e) => props.onChange?.(e.target.checked)}
      />
      <span className="toggle-cell" aria-hidden />
      <span>{props.label}</span>
      {props.locked && <small>{props.locked}</small>}
    </label>
  )
}

export function Btn(props: { children: ReactNode; primary?: boolean; danger?: boolean; disabled?: boolean; title?: string; onClick?: () => void }) {
  return (
    <button
      type="button"
      className={`sbtn${props.primary ? ' sbtn--primary' : ''}${props.danger ? ' sbtn--danger' : ''}`}
      disabled={props.disabled}
      title={props.title}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  )
}
