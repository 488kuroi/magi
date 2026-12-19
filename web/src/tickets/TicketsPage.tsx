import { useCallback, useEffect, useRef, useState } from 'react'
import { t } from '../i18n/index.ts'
import { go } from '../route'
import { FilterColumn } from './FilterColumn'
import { NewTicket } from './NewTicket'
import { serial } from './order'
import { TicketPanel } from './TicketPanel'
import { TRACKER_NAME, type FilterOptions, type Source, type TicketFilter } from './filter'
import * as api from './ticketsApi'
import type { TicketFull, TicketRow } from './ticketsApi'
import type { TicketLink } from './ticketLink'
import './tickets.css'

/**
 * The Tickets page: the saved filters on the left, every connected tracker's Tickets on the right, newest first.
 * An open Ticket (#/tickets/<source>/<key>) covers the filter column; its row stays visible and highlighted.
 */
export function TicketsPage({ open, create, home }: { open?: { source: Source; key: string }; create?: boolean; /** The Conversation open on the home and its Ticket (spec 2026-12-08). */ home: { conv: string | null; ticket: TicketLink | null } }) {
  const [filter, setFilter] = useState<TicketFilter | null>(null)
  const [opts, setOpts] = useState<FilterOptions | null>(null)
  const [rows, setRows] = useState<TicketRow[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Trackers that could not be listed; the others' rows are still shown. */
  const [trackerErrors, setTrackerErrors] = useState<Array<{ source: Source; error: string }>>([])
  const [search, setSearch] = useState('')
  const [sheet, setSheet] = useState(false)
  /** An upload that failed while creating a Ticket, shown in that Ticket's panel. */
  const [notice, setNotice] = useState<{ source: Source; key: string; text: string } | null>(null)
  // Only the newest request may write the list: an older answer arriving late is dropped.
  const seq = useRef(0)
  // Filter saves go out one after another, so the last change is the one the server keeps.
  const saves = useRef(serial())

  const load = useCallback(async (f: TicketFilter) => {
    const n = ++seq.current
    setBusy(true)
    setError(null)
    setRows([])
    setCursor(null)
    setTrackerErrors([])
    const [o, l] = await Promise.allSettled([api.options(f), api.list(f, null)])
    if (n !== seq.current) return
    if (o.status === 'fulfilled') setOpts(o.value)
    if (l.status === 'fulfilled') {
      setRows(l.value.rows)
      setCursor(l.value.cursor)
      setTrackerErrors(l.value.errors ?? [])
    }
    const err = [o, l].find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined
    if (err) setError((err.reason as Error).message)
    setBusy(false)
  }, [])

  useEffect(() => {
    api
      .getFilter()
      .then((f) => {
        setFilter(f)
        setSearch(f.text)
        return load(f)
      })
      .catch((e: Error) => setError(e.message))
  }, [load])

  /** Every change is saved on the server, then the list reloads from the first page. */
  const apply = (f: TicketFilter) => {
    setFilter(f)
    setSearch(f.text)
    saves.current(() => api.saveFilter(f)).catch((e: Error) => setError(t('tickets.filtersNotSaved', { error: e.message })))
    void load(f)
  }

  const more = async () => {
    if (!filter || !cursor) return
    const n = seq.current
    setBusy(true)
    try {
      const l = await api.list(filter, cursor)
      if (n !== seq.current) return
      setRows((r) => [...r, ...l.rows])
      setCursor(l.cursor)
      setTrackerErrors(l.errors ?? [])
    } catch (e) {
      if (n === seq.current) setError((e as Error).message)
    } finally {
      if (n === seq.current) setBusy(false)
    }
  }

  /** A pasted key or URL opens that Ticket; any other text filters titles and keys. */
  const submitSearch = async () => {
    if (!filter) return
    const text = search.trim()
    if (text) {
      const ref = await api.resolveRef(text).catch(() => null)
      if (ref) return go({ name: 'tickets', open: ref })
    }
    if (text !== filter.text) apply({ ...filter, text })
  }

  /** After a write in the panel the row shows the Ticket as read again; a deleted Ticket leaves the list. */
  const onRow = (src: Source, key: string) => (tk: TicketFull | null) =>
    setRows((rs) =>
      tk === null
        ? rs.filter((r) => !(r.source === src && r.key === key))
        : rs.map((r) => (r.source === src && r.key === key ? { ...r, title: tk.title, status: tk.status, assignee: tk.assignee, updatedAt: tk.updatedAt } : r)),
    )

  const shown = opts?.trackers.filter((x) => filter && (filter.trackers === 'all' || filter.trackers.includes(x.source))) ?? []
  const total = shown.reduce((s, x) => s + x.count, 0)
  const about = shown.some((x) => x.approximate)

  return (
    <main className="tk-page">
      <header className="tk-head">
        <h1>{t('tickets.title')}</h1>
        <button type="button" className="tk-btn tk-btn--primary" onClick={() => go({ name: 'tickets', create: true })}>
          {t('tickets.newBtn')}
        </button>
      </header>
      <form
        className="tk-search"
        onSubmit={(e) => {
          e.preventDefault()
          void submitSearch()
        }}
      >
        <input
          className="tk-input"
          type="search"
          placeholder={t('tickets.searchPlaceholder')}
          aria-label={t('tickets.search')}
          value={search}
          onChange={(e) => {
            setSearch(e.target.value)
            // Clearing the field drops the text filter at once.
            if (!e.target.value && filter?.text) apply({ ...filter, text: '' })
          }}
        />
        <button type="button" className="tk-btn tk-filters-btn" aria-expanded={sheet} onClick={() => setSheet(true)}>
          {t('tickets.filters')}
        </button>
      </form>
      <div className={`tk-split${open || create ? ' has-panel' : ''}`}>
        <aside className={`tk-col${sheet ? ' is-open' : ''}`} aria-label={t('tickets.filters')}>
          <div className="tk-sheet-head">
            <b>{t('tickets.filters')}</b>
            <button type="button" className="tk-btn" onClick={() => setSheet(false)}>
              {t('tickets.done')}
            </button>
          </div>
          {filter && <FilterColumn filter={filter} opts={opts} onChange={apply} />}
        </aside>
        <section className="tk-list" aria-busy={busy}>
          {error && <p className="tk-err">{error}</p>}
          {trackerErrors.map((e) => (
            <p key={e.source} className="tk-err">
              {e.error}
            </p>
          ))}
          {rows.length > 0 && (
            <div className="tk-rows" role="list">
              {rows.map((r) => (
                <a
                  key={`${r.source}:${r.key}`}
                  role="listitem"
                  className={`tk-row${open?.source === r.source && open.key === r.key ? ' is-active' : ''}`}
                  aria-current={open?.source === r.source && open.key === r.key ? 'true' : undefined}
                  href={`#/tickets/${r.source}/${encodeURIComponent(r.key)}`}>
                  <span className={`tk-src tk-src--${r.source}`}>{TRACKER_NAME[r.source]}</span>
                  <span className="tk-key">{r.key}</span>
                  <span className="tk-title">{r.title}</span>
                  <span className="tk-status">{r.status}</span>
                  <span className="tk-assignee">{r.assignee ?? t('tickets.nobody')}</span>
                </a>
              ))}
            </div>
          )}
          {!busy && !error && !rows.length && <p className="tk-dim">{t('tickets.noMatch')}</p>}
          <footer className="tk-foot">
            {opts && (
              <span>
                {t(about ? 'tickets.footerAbout' : 'tickets.footer', { total, shown: rows.length })}
              </span>
            )}
            {busy && <span className="tk-dim">{t('tickets.loading')}</span>}
            {cursor && !busy && (
              <button type="button" className="tk-btn" onClick={() => void more()}>
                {t('tickets.loadMore')}
              </button>
            )}
          </footer>
        </section>
        {open && (
          <TicketPanel
            key={`${open.source}:${open.key}`}
            source={open.source}
            ticketKey={open.key}
            notice={notice && notice.source === open.source && notice.key === open.key ? notice.text : null}
            onClose={() => go({ name: 'tickets' })}
            onRow={onRow(open.source, open.key)}
            home={home}
          />
        )}
        {create && !open && filter && opts && (
          <NewTicket
            filter={filter}
            opts={opts}
            onCancel={() => go({ name: 'tickets' })}
            onCreated={(source, key, uploadError) => {
              setNotice(uploadError ? { source, key, text: uploadError } : null)
              go({ name: 'tickets', open: { source, key } })
              if (filter) void load(filter)
            }}
          />
        )}
      </div>
    </main>
  )
}
