// The Conversations of this Project, from the MAGI server (W-01: the page was the ticket 15 prototype with made-up rows).
// Open goes to the home with `?c=<id>`, "+ New" posts a Conversation, Delete uses DELETE /api/conversations/:id, Archive (Active tab)
// POST /api/conversations/:id/archive through the caller (the server interrupts a Magus at work in it first, in any tab; useMagi:
// the home then forgets it if it was the open one), Unarchive (Archived tab) POST /api/conversations/:id/unarchive. Rename, Duplicate and Stop are not
// offered: the server has no route for them.
import { useCallback, useEffect, useState } from 'react'
import { t } from '../i18n/index.ts'
import { listProjects, type ProjectRow } from '../projects/projects'
import { createConversation, deleteConversation, unarchiveConversation, getProject, listConversations, matches, openHref, whenOf, type ConversationRow, type ProjectInfo } from './conversationsApi'
import './conversations.css'
import { noticeMark } from '../tickets/ticketNotice'

const open = (id: string) => location.assign(openHref(location.href, id))
const titleOf = (c: ConversationRow) => c.title || t('conversations.untitled')

/**
 * Delete, two steps, saying what goes. An active row also has Archive (one confirm step); an archived row has Unarchive (one step:
 * nothing is lost) beside it.
 */
function Actions(props: { c: ConversationRow; onArchive: (id: string) => Promise<string | null>; onDone: (why: string | null) => void; onArchived: (why: string | null) => void; onUnarchived: (why: string | null) => void }) {
  const { c, onDone, onArchived, onUnarchived } = props
  const [confirm, setConfirm] = useState<'delete' | 'archive' | null>(null)
  const [busy, setBusy] = useState(false)
  const act = async (fn: () => Promise<string | null>, then: (why: string | null) => void) => {
    setBusy(true)
    const why = await fn()
    setBusy(false)
    setConfirm(null)
    then(why)
  }
  if (confirm === 'archive')
    return (
      <div className="cv-confirm" role="alert">
        <span>{t('conversations.confirmArchive', { title: titleOf(c) })}</span>
        <span className="cv-btns">
          <button className="cv-btn cv-btn--primary" disabled={busy} onClick={() => void act(() => props.onArchive(c.id), onArchived)}>{t('conversations.archive')}</button>
          <button className="cv-btn" disabled={busy} onClick={() => setConfirm(null)}>{t('conversations.cancel')}</button>
        </span>
      </div>
    )
  if (confirm === 'delete')
    return (
      <div className="cv-confirm" role="alert">
        <span>{t('conversations.confirmDelete', { title: titleOf(c) })}</span>
        <span className="cv-btns">
          <button className="cv-btn cv-btn--danger" disabled={busy} onClick={() => void act(() => deleteConversation(c.id), onDone)}>{t('conversations.delete')}</button>
          <button className="cv-btn" disabled={busy} onClick={() => setConfirm(null)}>{t('conversations.cancel')}</button>
        </span>
      </div>
    )
  return (
    <div className="cv-btns">
      {c.status === 'active' ? (
        <button className="cv-btn" disabled={busy} onClick={() => setConfirm('archive')}>{t('conversations.archive')}</button>
      ) : (
        <button className="cv-btn" disabled={busy} onClick={() => void act(() => unarchiveConversation(c.id), onUnarchived)}>{t('conversations.unarchive')}</button>
      )}
      <button className="cv-btn cv-btn--danger-ghost" disabled={busy} onClick={() => setConfirm('delete')}>{t('conversations.delete')}</button>
    </div>
  )
}

export function ConversationsPage({ onArchive }: { onArchive: (id: string) => Promise<string | null> }) {
  const [rows, setRows] = useState<ConversationRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const [tab, setTab] = useState<'active' | 'archived'>('active')
  // The Project in use (its name is its folder's name unless renamed) and every Project, for the new Conversation's picker; null until read.
  const [project, setProject] = useState<ProjectInfo | null>(null)
  const [all, setAll] = useState<ProjectRow[]>([])
  const [pick, setPick] = useState<string | null>(null)
  useEffect(() => {
    let off = false
    void getProject().then((r) => !off && 'project' in r && setProject(r.project))
    void listProjects().then((r) => !off && r && setAll(r))
    return () => {
      off = true
    }
  }, [])
  const current = new URLSearchParams(location.search).get('c')

  const show = useCallback((r: Awaited<ReturnType<typeof listConversations>>) => {
    if ('error' in r) return setError(t('conversations.listError', { error: r.error }))
    setError(null)
    setRows(r.rows)
  }, [])
  const load = useCallback(() => listConversations().then(show), [show])
  useEffect(() => {
    let off = false
    void listConversations().then((r) => !off && show(r))
    return () => {
      off = true
    }
  }, [show])

  const create = async () => {
    const r = await createConversation(pick ?? project?.id)
    if ('error' in r) return setError(t('conversations.newError', { error: r.error }))
    open(r.id)
  }

  const list = rows ?? []
  const items = list.filter((c) => c.status === tab && matches(c, q))
  const count = (s: ConversationRow['status']) => list.filter((c) => c.status === s).length
  return (
    <main className="cv-page">
      <header className="cv-page-head">
        <h1>{t('conversations.title')}</h1>
        {project && (
          <span className="cv-proj" title={project.folder}>
            {t('conversations.project', { name: project.name })}
          </span>
        )}
        {all.length > 1 && (
          <select aria-label={t('conversations.projectPicker')} value={pick ?? project?.id ?? ''} onChange={(e) => setPick(e.target.value)}>
            {all.map((x) => (
              <option key={x.id} value={x.id}>{x.name}</option>
            ))}
          </select>
        )}
        <button className="cv-btn cv-btn--primary" onClick={() => void create()}>{t('conversations.new')}</button>
      </header>
      <div className="cv-page-tools">
        <input className="cv-search" type="search" placeholder={t('conversations.searchPlaceholder')} value={q} onChange={(e) => setQ(e.target.value)} aria-label={t('conversations.search')} />
        <div className="cv-tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'active'} onClick={() => setTab('active')}>{t('conversations.tab.active', { count: count('active') })}</button>
          <button role="tab" aria-selected={tab === 'archived'} onClick={() => setTab('archived')}>{t('conversations.tab.archived', { count: count('archived') })}</button>
        </div>
      </div>
      {error && <p className="cv-error" role="alert">{error}</p>}
      <ul className="cv-plist">
        {items.map((c) => (
          <li key={c.id} className={`cv-prow${current === c.id ? ' is-current' : ''}`}>
            <div className="cv-prow-top">
              <span className={`cv-badge cv-badge--${c.status}`}>{t(c.status === 'active' ? 'conversations.badge.active' : 'conversations.badge.archived')}</span>
              {c.ticket && <span className="cv-ticket" title={c.ticket.title}>{c.ticket.key}</span>}
              {noticeMark(c.notice) && <span className="cv-notice">{noticeMark(c.notice)}</span>}
              <button className="cv-prow-title" onClick={() => open(c.id)}>{titleOf(c)}</button>
              <span className="cv-when">{whenOf(c.updatedAt)}</span>
            </div>
            <p className="cv-preview">{c.lastLine || t('conversations.noMessages')}</p>
            <Actions
              c={c}
              onArchive={onArchive}
              onDone={(why) => (why ? setError(t('conversations.notDeleted', { why })) : void load())}
              onArchived={(why) => (why ? setError(t('conversations.notArchived', { why })) : void load())}
              onUnarchived={(why) => (why ? setError(t('conversations.notUnarchived', { why })) : void load())}
            />
          </li>
        ))}
        {rows !== null && !items.length && <li className="cv-empty">{t('conversations.empty')}</li>}
      </ul>
    </main>
  )
}
