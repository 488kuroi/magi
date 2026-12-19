// The Projects page, from the MAGI server only. Every Project MAGI knows (spec 2026-12-18-several-projects): kind, folder, Conversation
// count, Open (MAGI is on that Project: its Conversations are listed below and a new Conversation starts there) and Remove (only with no
// Conversations; the folder is never touched). "+ New Project" adds a folder of the shared folder, picked from a list or typed. Opening a
// Conversation of another Project switches MAGI to that Project, no restart. No Project-to-tracker link, no cloning, no folder outside the share.
import { useCallback, useEffect, useState } from 'react'
import { t } from '../i18n/index.ts'
import { tx } from '../i18n/rich.tsx'
import { createConversation, openHref, whenOf, type ConversationRow } from '../conversations/conversationsApi'
import { addProject, conversationsLabel, kindHint, kindLabel, loadProjects, openProject, removeProject, shareFolders, type ProjectKind, type ProjectRow } from './projects'
import './projects.css'

const open = (id: string) => location.assign(openHref(location.href, id))
const titleOf = (c: ConversationRow) => c.title || t('conversations.untitled')

function Kind({ kind }: { kind: ProjectKind | undefined }) {
  return (
    <span className={`pj-kind pj-kind--${kind ?? 'unknown'}`} title={kindHint(kind)}>
      {kindLabel(kind)}
    </span>
  )
}

/** "+ New Project": the share's folders one level at a time, or a relative path typed in; the name defaults to the folder's name. */
function NewProject({ onAdded, onError }: { onAdded: () => void; onError: (m: string) => void }) {
  const [path, setPath] = useState('')
  const [name, setName] = useState('')
  const [list, setList] = useState<{ path: string; folders: Array<{ name: string; path: string; kind: 'git' | 'folder' }> } | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const browse = useCallback(async (at: string) => {
    const r = await shareFolders(at)
    if ('error' in r) return setNote(r.error)
    setNote(null)
    setList(r)
  }, [])
  useEffect(() => void browse(''), [browse])
  const add = async () => {
    setBusy(true)
    const r = await addProject(path.trim(), name)
    setBusy(false)
    if ('error' in r) return setNote(r.error)
    onAdded()
  }
  const up = list && list.path.includes('/') ? list.path.slice(0, list.path.lastIndexOf('/')) : ''
  return (
    <section className="pj-card" aria-label={t('projects.new.title')}>
      <h3 className="pj-others-title">{t('projects.new.title')}</h3>
      <p className="pj-dim">{tx('projects.new.hint', { inside: <strong>{t('projects.new.insideShared')}</strong>, env: <code>MAGI_SHARE_DIR</code> })}</p>
      <div className="pj-pick">
        <span className="pj-folder">/{list?.path ?? ''}</span>
        {list && list.path !== '' && <button className="pj-btn" onClick={() => void browse(up)}>{t('projects.new.up')}</button>}
      </div>
      <ul className="pj-list">
        {list?.folders.map((f) => (
          <li key={f.path} className="pj-row">
            <span className="pj-row-top">
              <b>{f.name}</b>
              <Kind kind={f.kind} />
              <button className="pj-btn" onClick={() => void browse(f.path)}>{t('projects.new.browse')}</button>
              <button className="pj-btn" onClick={() => setPath(f.path)}>{t('projects.new.use')}</button>
            </span>
          </li>
        ))}
        {list && !list.folders.length && <li className="pj-dim pj-empty">{t('projects.new.noFolders')}</li>}
      </ul>
      <label className="pj-field">
        {t('projects.new.folder')}
        <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="my-repo" aria-label={t('projects.new.folderLabel')} />
      </label>
      <label className="pj-field">
        {t('projects.new.name')}
        <input value={name} onChange={(e) => setName(e.target.value)} aria-label={t('projects.new.nameLabel')} />
      </label>
      {note && <p className="pj-error" role="alert">{note}</p>}
      <div>
        <button className="pj-btn pj-btn--primary" disabled={busy || !path.trim()} onClick={() => void add().catch((e) => onError(String(e)))}>{t('projects.new.add')}</button>
      </div>
    </section>
  )
}

export function ProjectsPage() {
  const [data, setData] = useState<{ projects: ProjectRow[]; conversations: ConversationRow[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  // The Project a new Conversation starts in: the Project in use unless another is picked.
  const [target, setTarget] = useState<string | null>(null)

  const show = useCallback((r: Awaited<ReturnType<typeof loadProjects>>) => {
    if ('error' in r) return setError(r.error)
    setError(null)
    setData(r)
  }, [])
  const reload = useCallback(() => loadProjects().then(show), [show])
  useEffect(() => {
    let off = false
    void loadProjects().then((r) => !off && show(r))
    return () => {
      off = true
    }
  }, [show])

  const create = async (projectId: string) => {
    setBusy(true)
    const r = await createConversation(projectId)
    setBusy(false)
    if ('error' in r) return setError(t('conversations.newError', { error: r.error }))
    open(r.id)
  }
  const openIt = async (p: ProjectRow) => {
    const r = await openProject(p.id)
    if ('error' in r) return setError(t('projects.notOpened', { name: p.name, error: r.error }))
    setTarget(null)
    void reload()
  }
  const removeIt = async (p: ProjectRow) => {
    const why = await removeProject(p.id)
    if (why) return setError(t('projects.notRemoved', { name: p.name, why }))
    void reload()
  }

  if (!data)
    return (
      <main className="pj-page">
        <header className="pj-head">
          <h1>{t('projects.title')}</h1>
        </header>
        {error ? (
          <div className="pj-error" role="alert">
            <span>{error}</span>
            <button className="pj-btn" onClick={() => void reload()}>{t('projects.retry')}</button>
          </div>
        ) : (
          <p className="pj-dim">{t('projects.loading')}</p>
        )}
      </main>
    )

  const { projects, conversations } = data
  const p = projects.find((x) => x.inUse)
  const active = conversations.filter((c) => c.status === 'active')
  const archived = conversations.length - active.length
  const startIn = target ?? p?.id ?? ''
  return (
    <main className="pj-page">
      <header className="pj-head">
        <h1>{t('projects.title')}</h1>
        <button className="pj-btn pj-btn--primary" onClick={() => setAdding((v) => !v)}>{adding ? t('projects.close') : t('projects.newProject')}</button>
      </header>
      {error && (
        <p className="pj-error" role="alert">
          {error}
        </p>
      )}
      {adding && (
        <NewProject
          onAdded={() => {
            setAdding(false)
            void reload()
          }}
          onError={setError}
        />
      )}

      <ul className="pj-list" aria-label={t('projects.title')}>
        {projects.map((x) => (
          <li key={x.id} className="pj-row">
            <span className="pj-row-top">
              <b>{x.name}</b>
              <Kind kind={x.kind} />
              {x.inUse && <span className="pj-now">{t('projects.inUse')}</span>}
              <span className="pj-dim pj-count">{conversationsLabel(x.conversations)}</span>
              {!x.inUse && <button className="pj-btn" onClick={() => void openIt(x)}>{t('projects.open')}</button>}
              <button className="pj-btn" disabled={x.inUse || x.conversations > 0} title={x.inUse ? t('projects.removeTitle.inUse') : x.conversations > 0 ? t('projects.removeTitle.hasConversations') : t('projects.removeTitle.ok')} onClick={() => void removeIt(x)}>{t('projects.remove')}</button>
            </span>
            <span className="pj-folder">{x.folder}</span>
          </li>
        ))}
      </ul>

      {p && (
        <section className="pj-card" aria-label={t('projects.cardLabel', { name: p.name })}>
          <div className="pj-card-head">
            <h2>{p.name}</h2>
            <Kind kind={p.kind} />
          </div>
          <div className="pj-sub">
            <h3>{t('projects.conversationsHeading')}</h3>
            <select aria-label={t('conversations.projectPicker')} value={startIn} onChange={(e) => setTarget(e.target.value)}>
              {projects.map((x) => (
                <option key={x.id} value={x.id}>{x.name}</option>
              ))}
            </select>
            <button className="pj-btn pj-btn--primary" disabled={busy || !startIn} onClick={() => void create(startIn)}>{t('conversations.new')}</button>
          </div>
          <ul className="pj-convs">
            {active.map((c) => (
              <li key={c.id}>
                <button className="pj-conv" onClick={() => open(c.id)}>
                  <span className="pj-conv-title">{titleOf(c)}</span>
                  <span className="pj-dim pj-when">{whenOf(c.updatedAt)}</span>
                </button>
              </li>
            ))}
            {!active.length && <li className="pj-dim pj-empty">{t('projects.noActive')}</li>}
          </ul>
          {archived > 0 && <p className="pj-dim">{t('projects.archivedNote', { count: archived })}</p>}
        </section>
      )}
    </main>
  )
}
