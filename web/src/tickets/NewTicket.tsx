import { useRef, useState } from 'react'
import { t } from '../i18n/index.ts'
import { TRACKER_NAME, type FilterOptions, type Source, type TicketFilter } from './filter'
import { isImageFile, swap } from './insert'
import { MdField } from './MdField'
import * as api from './ticketsApi'

/** Jira's usual issue types; the server answers with the project's real ones when the chosen type does not exist. */
const JIRA_TYPES = ['Task', 'Story', 'Bug', 'Epic']

/** The project the current filter points at: the single checked tracker project of that tracker, if exactly one. */
function defaultProject(f: TicketFilter, opts: FilterOptions, source: Source): string {
  const mine = opts.projects.filter((p) => p.source === source)
  const checked = f.projects === 'all' ? mine : mine.filter((p) => (f.projects as string[]).includes(p.id))
  return (checked.length === 1 ? checked[0] : mine[0])?.key ?? ''
}

/**
 * One form for both trackers, in the right-hand panel. Files put into the description wait as local previews
 * (`blob:`); after Create each is uploaded to the new Ticket and its snippet swapped for the real one, then the
 * description is written once. `onCreated` opens the Ticket; files that could not be added are handed on.
 */
export function NewTicket({ filter, opts, onCreated, onCancel }: { filter: TicketFilter; opts: FilterOptions; onCreated: (source: Source, key: string, uploadError: string | null) => void; onCancel: () => void }) {
  const connected = opts.trackers.map((x) => x.source)
  const single = filter.trackers !== 'all' && filter.trackers.length === 1 ? filter.trackers[0] : undefined
  const [source, setSource] = useState<Source>(single && connected.includes(single) ? single : (connected[0] ?? 'linear'))
  const [project, setProject] = useState(() => defaultProject(filter, opts, source))
  const [type, setType] = useState('Task')
  const [title, setTitle] = useState('')
  const [md, setMd] = useState('')
  const statuses = opts.statuses.filter((s) => s.ids[source]?.length).map((s) => s.name)
  // Linear: the team's first state. Jira: nothing sent, so Jira uses its workflow's first state.
  const [status, setStatus] = useState(source === 'linear' ? (statuses[0] ?? '') : '')
  const [assignee, setAssignee] = useState('')
  const [parent, setParent] = useState('')
  /** Local preview snippet → its file, for the files put into the description before the Ticket exists. */
  const local = useRef(new Map<string, File>())
  const [pending, setPending] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const tracker = TRACKER_NAME[source]
  const me = opts.me[source]

  const pick = (s: Source) => {
    setSource(s)
    setProject(defaultProject(filter, opts, s))
    const names = opts.statuses.filter((x) => x.ids[s]?.length).map((x) => x.name)
    setStatus(s === 'linear' ? (names[0] ?? '') : '')
    setAssignee('')
  }

  const submit = async () => {
    setBusy(true)
    setError(null)
    let key: string
    try {
      key = (
        await api.create({
          source,
          project,
          title: title.trim(),
          md: withoutLocal(md),
          ...(source === 'jira' && !parent.trim() ? { type } : {}),
          ...(status ? { status } : {}),
          assignee: assignee || null,
          ...(parent.trim() ? { parent: parent.trim() } : {}),
        })
      ).key
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
      return
    }
    const failed: string[] = []
    let text = md
    const used = [...local.current].filter(([snippet]) => text.includes(snippet))
    for (const [snippet, f] of used) {
      try {
        text = swap(text, snippet, (await api.upload(source, key, await api.fileIn(f))).md)
      } catch (e) {
        text = swap(text, snippet, null)
        failed.push(`${f.name}: ${(e as Error).message}`)
      }
    }
    if (used.length) {
      try {
        const r = await api.patch(source, key, { md: text })
        if (r?.notice) failed.push(r.notice)
      } catch (e) {
        failed.push(t('tickets.failDescription', { error: (e as Error).message }))
      }
    }
    for (const snippet of local.current.keys()) URL.revokeObjectURL(/\((blob:[^)]+)\)$/.exec(snippet)?.[1] ?? '')
    onCreated(source, key, failed.length ? t('tickets.createdNotAdded', { list: failed.join('; ') }) : null)
  }

  /** The description without the files still waiting for the Ticket to exist. */
  const withoutLocal = (text: string) => [...local.current.keys()].reduce((acc, snippet) => swap(acc, snippet, null), text)

  /** A file put into the description before Create: a local preview now, uploaded after Create. */
  const keepLocal = async (f: File) => {
    if (f.size > api.MAX_FILE) throw new Error(t('tickets.fileTooLarge'))
    const snippet = `${isImageFile(f) ? '!' : ''}[${f.name.replace(/[\\[\]]/g, '\\$&')}](${URL.createObjectURL(f)})`
    local.current.set(snippet, f)
    return snippet
  }

  if (!connected.length)
    return (
      <section className="tk-panel" aria-label={t('tickets.newTicket')}>
        <p className="tk-dim">{t('tickets.noTracker')}</p>
      </section>
    )

  return (
    <section className="tk-panel" aria-label={t('tickets.newTicket')}>
      <header className="tk-panel-head">
        <b className="tk-key">{t('tickets.newTicket')}</b>
        <button type="button" className="tk-btn tk-close" aria-label={t('tickets.closeNew')} onClick={onCancel}>
          ✕
        </button>
      </header>
      <form
        className="tk-form"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <div className="tk-seg" role="radiogroup" aria-label={t('tickets.tracker')}>
          {connected.map((s) => (
            <button key={s} type="button" role="radio" aria-checked={s === source} onClick={() => pick(s)}>
              {TRACKER_NAME[s]}
            </button>
          ))}
        </div>
        <label>
          <span>{source === 'linear' ? t('tickets.team') : t('tickets.project')}</span>
          <select className="tk-input" value={project} onChange={(e) => setProject(e.target.value)}>
            {opts.projects
              .filter((p) => p.source === source)
              .map((p) => (
                <option key={p.id} value={p.key}>
                  {p.name} ({p.key})
                </option>
              ))}
          </select>
        </label>
        {source === 'jira' && (
          <label>
            <span>{t('tickets.type')}</span>
            <select className="tk-input" value={parent.trim() ? '' : type} disabled={!!parent.trim()} onChange={(e) => setType(e.target.value)}>
              {parent.trim() && <option value="">{t('tickets.subtask')}</option>}
              {JIRA_TYPES.map((ty) => (
                <option key={ty}>{ty}</option>
              ))}
            </select>
          </label>
        )}
        <label>
          <span>{t('tickets.titleField')}</span>
          <input className="tk-input" required value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        {/* A div, not a label: the field holds its own "Attach files" label. */}
        <div className="tk-field">
          <span>{t('tickets.descriptionMd')}</span>
          <MdField value={md} onChange={setMd} upload={keepLocal} label={t('tickets.description')} rows={8} onPending={setPending} />
        </div>
        <div className="tk-controls">
          <label>
            <span>{t('tickets.status')}</span>
            <select className="tk-input" value={status} onChange={(e) => setStatus(e.target.value)}>
              {source === 'jira' && <option value="">{t('tickets.firstState')}</option>}
              {statuses.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
          <label>
            <span>{t('tickets.assignee')}</span>
            <select className="tk-input" value={assignee} onChange={(e) => setAssignee(e.target.value)}>
              <option value="">{t('tickets.nobody')}</option>
              {me && <option value={me.id}>{me.name}</option>}
            </select>
          </label>
          <label>
            <span>{t('tickets.parentOptional')}</span>
            <input className="tk-input" placeholder={`${project || 'KEY'}-123`} value={parent} onChange={(e) => setParent(e.target.value)} />
          </label>
        </div>
        {error && <p className="tk-err">{error}</p>}
        <div className="tk-actions">
          <button type="submit" className="tk-btn tk-btn--primary" disabled={busy || pending > 0 || !title.trim() || !project}>
            {busy ? t('tickets.creating') : t('tickets.createIn', { tracker })}
          </button>
          <button type="button" className="tk-btn" disabled={busy} onClick={onCancel}>
            {t('tickets.cancel')}
          </button>
        </div>
      </form>
    </section>
  )
}
