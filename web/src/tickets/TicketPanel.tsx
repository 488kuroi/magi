import { useCallback, useEffect, useRef, useState } from 'react'
import { t as tl } from '../i18n/index.ts'
import { Markdown } from '../magi/Markdown'
import { ApiLink } from '../shell/ApiLink'
import { Confirm } from './Confirm'
import { EditableMd } from './EditableMd'
import { MdField } from './MdField'
import { latest } from './order'
import { TRACKER_NAME, type Source } from './filter'
import * as api from './ticketsApi'
import type { TicketFull } from './ticketsApi'
import { openHref } from '../conversations/conversationsApi'
import { canLinkCurrent, conversationsOfTicket, linkConversation, newConversationFor, type TicketConversation, type TicketLink } from './ticketLink'

const hhmm = () => new Date().toTimeString().slice(0, 5)
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const size = (n: number | null) => (n === null ? '' : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

/** A tracker error shown next to the action that caused it. */
const Err = ({ text }: { text?: string }) => (text ? <p className="tk-err">{text}</p> : null)

/**
 * The open Ticket, in full, over the list. Every write goes to the tracker at once, then the Ticket is read again
 * and the list row updated through `onRow` (`null` when the Ticket was deleted).
 */
export function TicketPanel({
  source,
  ticketKey,
  notice,
  onClose,
  onRow,
  home,
}: {
  source: Source
  ticketKey: string
  /** Shown next to + Attach when the files picked at creation could not be uploaded. */
  notice?: string | null
  onClose: () => void
  onRow: (t: TicketFull | null) => void
  /** The Conversation open on the home and its Ticket (spec 2026-12-08-ticket-to-conversation). */
  home: { conv: string | null; ticket: TicketLink | null }
}) {
  const tracker = TRACKER_NAME[source]
  const [t, setT] = useState<TicketFull | null>(null)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [errs, setErrs] = useState<Record<string, string>>(notice ? { attach: notice } : {})
  const [busy, setBusy] = useState<string | null>(null)
  const [comment, setComment] = useState('')
  const [uploading, setUploading] = useState(0)

  // Reads can overlap (two quick writes); only the newest one may show its Ticket.
  const take = useRef(latest())
  /** Reads the Ticket again; null when a newer read has started meanwhile. */
  const reload = useCallback(async () => {
    const current = take.current()
    const full = await api.get(source, ticketKey)
    if (!current()) return null
    setT(full)
    return full
  }, [source, ticketKey])

  // Spec 2026-12-08: this Ticket's Conversations, read again after a link.
  const [convs, setConvs] = useState<TicketConversation[]>([])
  const loadConvs = useCallback(async () => {
    const r = await conversationsOfTicket(source, ticketKey)
    if ('rows' in r) setConvs(r.rows)
    else setErrs((e) => ({ ...e, conversation: r.error }))
  }, [source, ticketKey])
  useEffect(() => void loadConvs(), [loadConvs])
  /** "New conversation": linked to this Ticket, in standby, opened on the home. */
  const newConversation = async () => {
    setBusy('conversation')
    setErrs((e) => ({ ...e, conversation: '' }))
    const r = await newConversationFor(source, ticketKey)
    if ('id' in r) return location.assign(openHref(location.href, r.id))
    setErrs((e) => ({ ...e, conversation: r.error }))
    setBusy(null)
  }
  /** "Link to current conversation": the Conversation open on the home gains this Ticket. */
  const linkCurrent = async () => {
    if (!home.conv) return
    setBusy('conversation')
    setErrs((e) => ({ ...e, conversation: '' }))
    const r = await linkConversation(home.conv, source, ticketKey)
    if ('error' in r) setErrs((e) => ({ ...e, conversation: r.error }))
    else await loadConvs()
    setBusy(null)
  }

  // The page keys the panel by source:key, so a new Ticket always starts from fresh state.
  useEffect(() => {
    reload().catch((e: Error) => setLoadErr(e.message))
  }, [reload])

  /** Runs one write; on success shows the Saved line and reads the Ticket again. Returns whether it worked. */
  const write = async (action: string, fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(action)
    setErrs((e) => ({ ...e, [action]: '' }))
    try {
      const r = await fn()
      setSaved(tl('tickets.savedTo', { tracker, time: hhmm() }))
      setNote(r && typeof r === 'object' && typeof (r as { notice?: unknown }).notice === 'string' ? (r as { notice: string }).notice : null)
      try {
        const full = await reload()
        if (full) onRow(full)
      } catch (e) {
        setLoadErr((e as Error).message)
      }
      return true
    } catch (e) {
      setErrs((x) => ({ ...x, [action]: (e as Error).message }))
      return false
    } finally {
      setBusy(null)
    }
  }

  /** A file pasted, dropped or attached into this Ticket's text: uploaded at once, answered as Markdown. */
  const upload = useCallback(async (f: File) => (await api.upload(source, ticketKey, await api.fileIn(f))).md, [source, ticketKey])

  const removeTicket = async () => {
    setBusy('delete')
    try {
      await api.remove(source, ticketKey)
      onRow(null)
      onClose()
    } catch (e) {
      setErrs((x) => ({ ...x, delete: (e as Error).message }))
      setBusy(null)
    }
  }

  const head = (
    <header className="tk-panel-head">
      <span className={`tk-src tk-src--${source}`}>{tracker}</span>
      <b className="tk-key">{ticketKey}</b>
      {t && <span className="tk-dim">{t.project.name}</span>}
      {t && (
        <a className="tk-ext" href={t.url} target="_blank" rel="noreferrer noopener">
          {tl('tickets.openIn', { tracker })} ↗
        </a>
      )}
      <button type="button" className="tk-btn tk-close" aria-label={tl('tickets.closeTicket')} onClick={onClose}>
        ✕
      </button>
    </header>
  )

  if (!t)
    return (
      <section className="tk-panel" aria-label={tl('tickets.ticketAria', { key: ticketKey })}>
        {head}
        {loadErr ? <p className="tk-err">{loadErr}</p> : <p className="tk-dim">{tl('tickets.loadingKey', { key: ticketKey })}</p>}
      </section>
    )

  const assigneeId = t.assignee === null ? '' : (t.assigneeChoices.find((p) => p.name === t.assignee)?.id ?? '?')

  return (
    <section className="tk-panel" aria-label={tl('tickets.ticketAria', { key: ticketKey })}>
      {head}
      <div className="tk-controls">
        <label>
          <span>{tl('tickets.status')}</span>
          <select className="tk-input" value={t.status} disabled={busy === 'status'} onChange={(e) => void write('status', () => api.patch(source, ticketKey, { status: e.target.value }))}>
            {t.statusChoices.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <label>
          <span>{tl('tickets.assignee')}</span>
          <select
            className="tk-input"
            value={assigneeId}
            disabled={busy === 'assignee'}
            onChange={(e) => void write('assignee', () => api.patch(source, ticketKey, { assignee: e.target.value || null }))}
          >
            <option value="">{tl('tickets.nobody')}</option>
            {assigneeId === '?' && (
              <option value="?" disabled>
                {t.assignee}
              </option>
            )}
            {t.assigneeChoices.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        {t.type && <span className="tk-dim">{t.type}</span>}
        {t.parent && (
          <a className="tk-dim" href={`#/tickets/${source}/${encodeURIComponent(t.parent.key)}`}>
            {tl('tickets.parent', { key: t.parent.key })}
          </a>
        )}
      </div>
      <Err text={errs.status || errs.assignee} />
      {saved && (
        <p className="tk-saved" role="status">
          {saved}
        </p>
      )}
      {note && <p className="tk-warn">{note}</p>}

      <div className="tk-conv" aria-label={tl('tickets.conversations')}>
        <button type="button" className="tk-btn tk-btn--primary" disabled={!!busy} onClick={() => void newConversation()}>
          {tl('tickets.newConversation')}
        </button>
        {canLinkCurrent(home) && (
          <button type="button" className="tk-btn" disabled={!!busy} onClick={() => void linkCurrent()}>
            {tl('tickets.linkCurrent')}
          </button>
        )}
        {convs.map((c) => (
          <a key={c.id} className="tk-conv-link" href={openHref(location.href, c.id)}>
            → {c.title || tl('tickets.newConversation')}
          </a>
        ))}
      </div>
      <Err text={errs.conversation} />

      <EditableMd value={t.title} source={source} label={tl('tickets.label.title')} single onSave={(title) => write('title', () => api.patch(source, ticketKey, { title }))}>
        <h2 className="tk-ttl">{t.title}</h2>
      </EditableMd>
      <Err text={errs.title} />

      <h3>{tl('tickets.description')}</h3>
      <EditableMd value={t.md} source={source} lossy={t.lossy} label={tl('tickets.label.description')} upload={upload} onSave={(md) => write('md', () => api.patch(source, ticketKey, { md }))} />
      <Err text={errs.md} />

      <h3>{tl('tickets.attachments')}</h3>
      <ul className="tk-files">
        {t.files.map((f) => (
          <li key={f.id}>
            {/* /api/tickets/:source/file?url=…: fetched with the page token (spec 2026-12-04 §6b), not a plain link. */}
            <ApiLink href={f.url} name={f.name}>
              {f.name}
            </ApiLink>
            <span className="tk-dim">{[size(f.size), f.author, when(f.createdAt)].filter(Boolean).join(' · ')}</span>
            <Confirm label={tl('tickets.remove')} question={tl('tickets.removeQ', { name: f.name, tracker })} yes={tl('tickets.remove')} disabled={!!busy} onYes={() => void write(`file:${f.id}`, () => api.removeFile(source, ticketKey, f.id))} />
            <Err text={errs[`file:${f.id}`]} />
          </li>
        ))}
        {!t.files.length && <li className="tk-dim">{tl('tickets.noAttachments')}</li>}
      </ul>
      <label className="tk-btn tk-attach">
        {busy === 'attach' ? tl('tickets.attaching') : tl('tickets.attach')}
        <input
          type="file"
          multiple
          hidden
          disabled={!!busy}
          onChange={(e) => {
            const picked = [...(e.target.files ?? [])]
            e.target.value = ''
            if (picked.length) void write('attach', async () => {
              for (const f of picked) await api.attach(source, ticketKey, await api.fileIn(f))
            })
          }}
        />
      </label>
      <Err text={errs.attach} />

      <h3>{tl('tickets.comments')}</h3>
      <ol className="tk-comments">
        {t.comments.map((c) => (
          <li key={c.id}>
            <div className="tk-comment-head">
              <b>{c.author?.name ?? tl('tickets.someone')}</b>
              <span className="tk-dim">
                {c.edited ? tl('tickets.edited', { when: when(c.createdAt) }) : when(c.createdAt)}
              </span>
            </div>
            {c.mine ? (
              <EditableMd
                value={c.md}
                source={source}
                lossy={c.lossy}
                label={tl('tickets.label.comment')}
                upload={upload}
                onSave={(md) => write(`comment:${c.id}`, () => api.editComment(source, ticketKey, c.id, md))}
                extra={
                  <Confirm label={tl('tickets.delete')} question={tl('tickets.deleteCommentQ', { tracker })} yes={tl('tickets.delete')} disabled={!!busy} onYes={() => void write(`comment:${c.id}`, () => api.deleteComment(source, ticketKey, c.id))} />
                }
              />
            ) : (
              <Markdown text={c.md} />
            )}
            <Err text={errs[`comment:${c.id}`]} />
          </li>
        ))}
        {!t.comments.length && <li className="tk-dim">{tl('tickets.noComments')}</li>}
      </ol>
      <form
        className="tk-new-comment"
        onSubmit={(e) => {
          e.preventDefault()
          void write('comment', () => api.comment(source, ticketKey, comment, [])).then((ok) => {
            if (ok) setComment('')
          })
        }}
      >
        <MdField value={comment} onChange={setComment} upload={upload} label={tl('tickets.newComment')} rows={3} placeholder={tl('tickets.commentPlaceholder')} onPending={setUploading} />
        <div className="tk-actions">
          <button type="submit" className="tk-btn tk-btn--primary" disabled={busy === 'comment' || uploading > 0 || !comment.trim()}>
            {busy === 'comment' ? tl('tickets.sending') : tl('tickets.comment')}
          </button>
        </div>
        <Err text={errs.comment} />
      </form>

      <footer className="tk-panel-foot">
        <Confirm
          label={tl('tickets.deleteTicket')}
          question={source === 'linear' ? tl('tickets.archiveQ', { key: ticketKey }) : tl('tickets.deleteTicketQ', { key: ticketKey })}
          yes={source === 'linear' ? tl('tickets.archive') : tl('tickets.delete')}
          disabled={!!busy}
          onYes={() => void removeTicket()}
        />
        <Err text={errs.delete} />
      </footer>
    </section>
  )
}
