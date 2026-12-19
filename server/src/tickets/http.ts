import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Pool } from 'pg'
import { ticketEntry, type TicketWrite } from '../connectors/tools.js'
import type { ConnectorStore } from '../store/connectors.js'
import { noOps, type OpLog } from '../store/operations.js'
import { getTicketFilter, setTicketFilter } from '../store/ticketFilters.js'
import { fromProxy, isTrackerFile, toProxy } from './links.js'
import { type Cursor, decodeCursor, encodeCursor, mergePage } from './merge.js'
import { jiraJql, linearFilter, parseTicketRef } from './query.js'
import {
  DEFAULT_FILTER,
  type FileIn,
  type FilterOptions,
  SOURCES,
  type Source,
  type StatusOpt,
  type TicketFilter,
  type TicketFull,
  type TicketPatch,
  type TicketRow,
  TRACKER_NAME,
  type WriteNote,
  type Tracker,
  type TrackerOptions,
  type TrackerQuery,
} from './types.js'

export interface TicketDeps {
  pool: Pool
  store: ConnectorStore
  trackerFor: (kind: Source, secret: unknown) => Tracker
  /** The Operations log: every write gets a 'ticket' row by the user (identifiers only). */
  ops?: OpLog
  /** Spec 2026-12-08-requirements-watcher: a Ticket the user just changed from the Ticket view is read again for its linked Conversations. */
  changed?: (source: Source, key: string) => Promise<void>
}

const PAGE = 25
const MAX_FILE = 25 * 1024 * 1024
const UPLOAD_LIMIT = 36 * 1024 * 1024
const OPTIONS_TTL = 5 * 60_000
/** Types a browser shows without running anything; everything else is served as a download in a sandbox. */
const INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain'])
const KEY = /^[A-Za-z0-9]+-\d+$/

class HttpError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message)
  }
}

const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')
export function isFilter(x: unknown): x is TicketFilter {
  if (!x || typeof x !== 'object') return false
  const f = x as Record<string, unknown>
  return (
    typeof f.mine === 'boolean' &&
    typeof f.unassigned === 'boolean' &&
    typeof f.text === 'string' &&
    (f.trackers === 'all' || (isStrList(f.trackers) && f.trackers.every((s) => SOURCES.includes(s as Source)))) &&
    (f.projects === 'all' || (isStrList(f.projects) && f.projects.every((p) => /^(linear|jira):.+$/.test(p)))) &&
    (f.statuses === 'open' || isStrList(f.statuses))
  )
}

const isFileIn = (f: unknown): f is FileIn =>
  !!f && typeof f === 'object' && ['name', 'type', 'data'].every((k) => typeof (f as Record<string, unknown>)[k] === 'string') && (f as FileIn).name.trim() !== ''

/** A file's size, refusing one above the limit. */
function sizeOf(f: FileIn): number {
  const size = Buffer.byteLength(f.data, 'base64')
  if (size > MAX_FILE) throw new HttpError(413, 'File too large: 25 MB at most per file')
  return size
}

/** Statuses merged by name across trackers; a name closed anywhere counts as closed. */
export function mergeStatuses(per: TrackerOptions[]): StatusOpt[] {
  const out: StatusOpt[] = []
  for (const o of per) {
    for (const s of o.statuses) {
      const m = out.find((x) => x.name === s.name)
      if (!m) {
        out.push({ name: s.name, closed: s.closed, ids: structuredClone(s.ids) })
        continue
      }
      m.closed ||= s.closed
      for (const src of SOURCES) if (s.ids[src]) m.ids[src] = [...(m.ids[src] ?? []), ...s.ids[src]!]
    }
  }
  return out
}

/**
 * The Tickets page's writes, for the review suggestion's Move (spec 2026-12-18): the same path as the page's own, so the tracker call,
 * the Connector log and the Operations row are the same. A failure throws an Error with the tracker's own text.
 */
export interface TicketWrites {
  setStatus(source: Source, key: string, status: string): Promise<void>
  addComment(source: Source, key: string, md: string): Promise<void>
}

/** The user's own tracker operations (spec 2026-11-13 "Tickets page"): no Grants, no approval cards, every write logged as the user. */
export function registerTickets(app: FastifyInstance, d: TicketDeps): TicketWrites {
  const trackers = new Map<Source, { secret: string; t: Tracker }>()
  const optionsCache = new Map<Source, { at: number; o: TrackerOptions }>()

  const connected = async (): Promise<Source[]> => {
    const list = await d.store.list()
    return SOURCES.filter((s) => list.some((c) => c.kind === s && c.usable))
  }

  async function tracker(source: Source): Promise<Tracker> {
    const secret = await d.store.secret(source)
    if (!secret) throw new HttpError(404, `${TRACKER_NAME[source]} is not connected`)
    const json = JSON.stringify(secret)
    const hit = trackers.get(source)
    if (hit && hit.secret === json) return hit.t
    const t = d.trackerFor(source, secret)
    trackers.set(source, { secret: json, t })
    optionsCache.delete(source)
    return t
  }

  async function options(source: Source, fresh = false): Promise<TrackerOptions> {
    const t = await tracker(source)
    const hit = optionsCache.get(source)
    if (hit && !fresh && Date.now() - hit.at < OPTIONS_TTL) return hit.o
    const o = await t.options()
    optionsCache.set(source, { at: Date.now(), o })
    return o
  }

  /** The tracker's query for this filter, or null when the filter leaves that tracker out. */
  function queryFor(source: Source, f0: TicketFilter, o: TrackerOptions, statuses: StatusOpt[]): TrackerQuery | null {
    // A saved project the tracker no longer has is dropped, so the query names only projects it knows.
    const f = f0.projects === 'all' ? f0 : { ...f0, projects: f0.projects.filter((p) => !p.startsWith(`${source}:`) || o.projects.some((x) => x.id === p)) }
    if (f.projects !== 'all' && !f.projects.some((p) => p.startsWith(`${source}:`))) return null
    const chosen = f.statuses === 'open' ? statuses.filter((s) => !s.closed) : statuses.filter((s) => (f.statuses as string[]).includes(s.name))
    const ids = chosen.flatMap((s) => s.ids[source] ?? [])
    if (!ids.length) return null
    return source === 'linear'
      ? linearFilter(f, o.me.id, ids)
      : jiraJql(
          f,
          o.me.id,
          ids,
          o.projects.map((p) => p.key),
        )
  }

  const included = (f: TicketFilter, s: Source) => f.trackers === 'all' || f.trackers.includes(s)

  function parseFilter(raw: unknown): TicketFilter {
    if (raw === undefined) return DEFAULT_FILTER
    let f: unknown
    try {
      f = JSON.parse(String(raw))
    } catch {
      throw new HttpError(400, 'bad filter')
    }
    if (!isFilter(f)) throw new HttpError(400, 'bad filter')
    return f
  }

  const sourceOf = (s: string): Source => {
    if (!SOURCES.includes(s as Source)) throw new HttpError(404, 'unknown tracker')
    return s as Source
  }
  const keyOf = (k: string): string => {
    if (!KEY.test(k)) throw new HttpError(400, 'bad ticket key')
    return k.toUpperCase()
  }

  const proxied = (t: Tracker, full: TicketFull): TicketFull => {
    const link = (u: string) => (isTrackerFile(u, t.source, t.fileHost) ? `/api/tickets/${t.source}/file?url=${encodeURIComponent(u)}` : u)
    return {
      ...full,
      md: toProxy(full.md, t.source, t.fileHost),
      files: full.files.map((f) => ({ ...f, url: link(f.url) })),
      comments: full.comments.map((c) => ({ ...c, md: toProxy(c.md, t.source, t.fileHost) })),
    }
  }

  const ops = d.ops ?? noOps
  const FIELD: Record<string, string> = { title: 'title', md: 'description', status: 'status', assignee: 'assignee' }

  /** The write's 'ticket' row in the Operations log: the ticket key and the other identifiers, never a text, a title or a file name. */
  async function record(source: Source, op: string, input: Record<string, unknown>, result: TicketWrite['result'], created?: string): Promise<void> {
    const key = created ?? (typeof input.key === 'string' ? input.key : undefined)
    const changed = op === 'update_issue' ? Object.keys(input).filter((k) => k in FIELD) : []
    // A patch of the status alone, or of the assignee alone, reads as such; any other patch names the fields it changed.
    const titleOp = changed.length === 1 && changed[0] === 'status' ? 'set_state' : changed.length === 1 && changed[0] === 'assignee' ? 'assign' : op
    const ids: Array<[string, string]> = []
    if (key) ids.push(['Ticket', key])
    if (typeof input.id === 'string') ids.push([op.includes('comment') ? 'Comment' : 'File', input.id])
    if (typeof input.project === 'string') ids.push(['Project', input.project])
    if (typeof input.parent === 'string' && input.parent) ids.push(['Parent', input.parent])
    if (titleOp === 'update_issue' && changed.length) ids.push(['Changed', changed.map((k) => FIELD[k]).join(', ')])
    const entry = ticketEntry({ service: source, op: titleOp, by: 'user', ...(key ? { ticket: key } : {}), ids, result })
    // The tracker call already happened: a missing log row must not turn it into a failure.
    try {
      await ops.record(entry)
    } catch (err) {
      console.error(`[operations] not recorded (ticket: ${entry.title}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** Runs one write against the tracker and logs it as the user's; a tracker failure becomes 502 with its own text. */
  async function write<T>(source: Source, op: string, input: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
    try {
      const r = await run()
      await d.store.logCall({ actor: 'user', tool: `${source}_${op}`, input, ok: true })
      await record(source, op, input, { ok: true }, op === 'create_issue' && typeof r === 'string' ? r : undefined)
      // The write is done: a failed re-read is only logged (the watcher reads the Ticket again at its next check).
      if (d.changed && typeof input.key === 'string') await d.changed(source, input.key).catch((e) => console.warn(`Ticket ${input.key}: ${(e as Error).message}`))
      return r
    } catch (err) {
      if (err instanceof HttpError) throw err
      const msg = (err as Error).message
      await d.store.logCall({ actor: 'user', tool: `${source}_${op}`, input, ok: false, error: msg })
      await record(source, op, input, { ok: false, error: msg })
      throw new HttpError(502, msg)
    }
  }

  /** 204, or 200 with a notice when some images could only be written as links. */
  const done = (reply: FastifyReply, note: WriteNote | void) =>
    note && note.linked.length
      ? reply.code(200).send({ notice: `Shown as a link in ${TRACKER_NAME.jira} (inline image not available): ${note.linked.join(', ')}.` })
      : reply.code(204).send()

  /** The comment must be the Connector account's own. */
  async function ownComment(source: Source, t: Tracker, key: string, id: string) {
    let author: string | null
    try {
      author = await t.commentAuthor(key, id)
    } catch (err) {
      throw new HttpError(502, (err as Error).message)
    }
    if (author !== (await options(source)).me.id) throw new HttpError(403, 'Only your own comments can be edited or deleted')
  }

  const fail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof HttpError) return reply.code(err.code).send({ error: err.message })
    return reply.code(502).send({ error: (err as Error).message })
  }

  app.get('/api/tickets/filter', async () => (await getTicketFilter(d.pool)) ?? DEFAULT_FILTER)

  app.put<{ Body: unknown }>('/api/tickets/filter', async (req, reply) => {
    if (!isFilter(req.body)) return reply.code(400).send({ error: 'bad filter' })
    const { mine, unassigned, trackers, projects, statuses, text } = req.body
    await setTicketFilter(d.pool, { mine, unassigned, trackers, projects, statuses, text })
    return reply.code(204).send()
  })

  app.get<{ Querystring: { filter?: string } }>('/api/tickets/options', async (req, reply) => {
    try {
      const f = parseFilter(req.query.filter)
      const sources = await connected()
      // One tracker failing (revoked token, refused query) leaves the others working; its error is shown on its box.
      const settled = await Promise.allSettled(sources.map((s) => options(s, true)))
      const ok = sources.flatMap((s, i) => (settled[i]!.status === 'fulfilled' ? [{ s, o: (settled[i] as PromiseFulfilledResult<TrackerOptions>).value }] : []))
      const statuses = mergeStatuses(ok.map((x) => x.o))
      const counts = await Promise.all(
        sources.map(async (s, i) => {
          const r = settled[i]!
          if (r.status === 'rejected') return { source: s, count: 0, approximate: false, error: (r.reason as Error).message }
          try {
            const q = queryFor(s, f, r.value, statuses)
            return { source: s, ...(q === null ? { count: 0, approximate: false } : await (await tracker(s)).count(q)) }
          } catch (err) {
            return { source: s, count: 0, approximate: false, error: (err as Error).message }
          }
        }),
      )
      const out: FilterOptions = {
        trackers: counts,
        projects: ok.flatMap((x) => x.o.projects),
        statuses,
        me: Object.fromEntries(ok.map((x) => [x.s, x.o.me])),
      }
      return out
    } catch (err) {
      return fail(reply, err)
    }
  })

  app.get<{ Querystring: { filter?: string; cursor?: string } }>('/api/tickets', async (req, reply) => {
    try {
      const f = parseFilter(req.query.filter)
      const from: Cursor = decodeCursor(req.query.cursor)
      const all = await connected()
      const settled = await Promise.allSettled(all.map((s) => options(s)))
      const opts = new Map(all.flatMap((s, i) => (settled[i]!.status === 'fulfilled' ? [[s, (settled[i] as PromiseFulfilledResult<TrackerOptions>).value] as const] : [])))
      const statuses = mergeStatuses([...opts.values()])
      const pages: Partial<Record<Source, { rows: TicketRow[]; next: string | null }>> = {}
      // A tracker that fails is left out of this page and named in `errors`; the others still list.
      const errors: Array<{ source: Source; error: string }> = []
      await Promise.all(
        all
          .filter((s) => included(f, s))
          .map(async (s) => {
            const c = from[s]
            if (c === 'done') return
            try {
              const o = opts.get(s)
              if (!o) throw (settled[all.indexOf(s)] as PromiseRejectedResult).reason
              const q = queryFor(s, f, o, statuses)
              if (q === null) return
              pages[s] = await (await tracker(s)).page(q, c?.token ?? null, PAGE)
            } catch (err) {
              errors.push({ source: s, error: (err as Error).message })
            }
          }),
      )
      const r = mergePage(
        pages,
        from,
        PAGE,
        errors.map((e) => e.source),
      )
      return { rows: r.rows, cursor: r.next ? encodeCursor(r.next) : null, ...(errors.length ? { errors } : {}) }
    } catch (err) {
      return fail(reply, err)
    }
  })

  app.get<{ Querystring: { text?: string } }>('/api/tickets/ref', async (req, reply) => {
    const ref = parseTicketRef(req.query.text ?? '')
    if (!ref) return reply.code(404).send({ error: 'not a Ticket key' })
    const sources = ref.source ? [ref.source] : await connected()
    const prefix = ref.key.split('-')[0]!
    // Trackers that have a project with this key come first.
    const owns = new Map<Source, boolean>()
    for (const s of sources) owns.set(s, (await options(s).catch(() => null))?.projects.some((p) => p.key.toUpperCase() === prefix) ?? false)
    const ranked = [...sources].sort((a, b) => Number(owns.get(b)) - Number(owns.get(a)))
    for (const s of ranked) {
      try {
        await (await tracker(s)).get(ref.key)
        return { source: s, key: ref.key }
      } catch {
        /* try the next tracker */
      }
    }
    return reply.code(404).send({ error: `No Ticket ${ref.key}` })
  })

  app.get<{ Params: { source: string }; Querystring: { url?: string } }>('/api/tickets/:source/file', async (req, reply) => {
    try {
      const source = sourceOf(req.params.source)
      const t = await tracker(source)
      const url = req.query.url ?? ''
      if (!isTrackerFile(url, source, t.fileHost)) return reply.code(400).send({ error: `not a ${TRACKER_NAME[source]} file` })
      const file = await t.download(url)
      const safe = INLINE.has(file.type.split(';')[0]!.trim().toLowerCase())
      reply.header('x-content-type-options', 'nosniff')
      reply.header('content-disposition', `${safe ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`)
      if (!safe) reply.header('content-security-policy', 'sandbox')
      return reply.type(safe ? file.type : 'application/octet-stream').send(file.bytes)
    } catch (err) {
      return fail(reply, err)
    }
  })

  app.get<{ Params: { source: string; key: string } }>('/api/tickets/:source/:key', async (req, reply) => {
    try {
      const source = sourceOf(req.params.source)
      const t = await tracker(source)
      return proxied(t, await t.get(keyOf(req.params.key)))
    } catch (err) {
      return fail(reply, err)
    }
  })

  app.patch<{ Params: { source: string; key: string }; Body: Record<string, unknown> }>('/api/tickets/:source/:key', async (req, reply) => {
    try {
      const source = sourceOf(req.params.source)
      const key = keyOf(req.params.key)
      const b = req.body ?? {}
      const p: TicketPatch = {}
      for (const k of ['title', 'md', 'status'] as const) {
        if (b[k] === undefined) continue
        if (typeof b[k] !== 'string') throw new HttpError(400, `${k} must be text`)
        p[k] = k === 'md' ? fromProxy(b[k] as string) : (b[k] as string)
      }
      if (p.title !== undefined && !p.title.trim()) throw new HttpError(400, 'the title cannot be empty')
      if (b.assignee !== undefined) {
        if (b.assignee !== null && typeof b.assignee !== 'string') throw new HttpError(400, 'assignee must be a person id or null')
        p.assignee = b.assignee as string | null
      }
      const t = await tracker(source)
      return done(reply, await write(source, 'update_issue', { key, ...p }, () => t.update(key, p)))
    } catch (err) {
      return fail(reply, err)
    }
  })

  app.post<{ Body: Record<string, unknown> }>('/api/tickets', async (req, reply) => {
    try {
      const b = req.body ?? {}
      const source = sourceOf(String(b.source))
      const str = (k: string, required = false): string | undefined => {
        const v = b[k]
        if (v === undefined || v === null || v === '') {
          if (required) throw new HttpError(400, `${k} is required`)
          return undefined
        }
        if (typeof v !== 'string') throw new HttpError(400, `${k} must be text`)
        return v
      }
      const title = str('title', true)!.trim()
      if (!title) throw new HttpError(400, 'title is required')
      const input = {
        source,
        project: str('project', true)!,
        title,
        md: fromProxy(str('md') ?? ''),
        type: str('type'),
        status: str('status'),
        assignee: str('assignee') ?? null,
        parent: str('parent')?.trim().toUpperCase(),
      }
      const t = await tracker(source)
      const key = await write(source, 'create_issue', { ...input }, () => t.create(input))
      return { key }
    } catch (err) {
      return fail(reply, err)
    }
  })

  app.delete<{ Params: { source: string; key: string } }>('/api/tickets/:source/:key', async (req, reply) => {
    try {
      const source = sourceOf(req.params.source)
      const key = keyOf(req.params.key)
      const t = await tracker(source)
      await write(source, 'delete_issue', { key }, () => t.remove(key))
      return reply.code(204).send()
    } catch (err) {
      return fail(reply, err)
    }
  })

  app.post<{ Params: { source: string; key: string }; Body: Record<string, unknown> }>(
    '/api/tickets/:source/:key/comments',
    { bodyLimit: UPLOAD_LIMIT },
    async (req, reply) => {
      try {
        const source = sourceOf(req.params.source)
        const key = keyOf(req.params.key)
        const b = req.body ?? {}
        const md = typeof b.md === 'string' ? fromProxy(b.md) : ''
        const files = b.files === undefined ? [] : b.files
        if (!Array.isArray(files) || !files.every(isFileIn)) throw new HttpError(400, 'files must be [{ name, type, data }]')
        if (!md.trim() && !files.length) throw new HttpError(400, 'the comment is empty')
        const sizes = files.map(sizeOf)
        const t = await tracker(source)
        return done(reply, await write(source, 'comment', { key, md, files: files.map((f, i) => ({ name: f.name, type: f.type, size: sizes[i] })) }, () => t.comment(key, md, files)))
      } catch (err) {
        return fail(reply, err)
      }
    },
  )

  app.patch<{ Params: { source: string; key: string; id: string }; Body: Record<string, unknown> }>('/api/tickets/:source/:key/comments/:id', async (req, reply) => {
    try {
      const source = sourceOf(req.params.source)
      const key = keyOf(req.params.key)
      const md = req.body?.md
      if (typeof md !== 'string' || !md.trim()) throw new HttpError(400, 'the comment is empty')
      const t = await tracker(source)
      await ownComment(source, t, key, req.params.id)
      return done(reply, await write(source, 'edit_comment', { key, id: req.params.id, md }, () => t.editComment(key, req.params.id, fromProxy(md))))
    } catch (err) {
      return fail(reply, err)
    }
  })

  app.delete<{ Params: { source: string; key: string; id: string } }>('/api/tickets/:source/:key/comments/:id', async (req, reply) => {
    try {
      const source = sourceOf(req.params.source)
      const key = keyOf(req.params.key)
      const t = await tracker(source)
      await ownComment(source, t, key, req.params.id)
      await write(source, 'delete_comment', { key, id: req.params.id }, () => t.deleteComment(key, req.params.id))
      return reply.code(204).send()
    } catch (err) {
      return fail(reply, err)
    }
  })

  app.post<{ Params: { source: string; key: string }; Body: unknown }>('/api/tickets/:source/:key/files', { bodyLimit: UPLOAD_LIMIT }, async (req, reply) => {
    try {
      const source = sourceOf(req.params.source)
      const key = keyOf(req.params.key)
      if (!isFileIn(req.body)) throw new HttpError(400, 'expected { name, type, data }')
      const f = req.body
      const size = sizeOf(f)
      const t = await tracker(source)
      await write(source, 'attach', { key, name: f.name, type: f.type, size }, () => t.attach(key, f))
      return reply.code(204).send()
    } catch (err) {
      return fail(reply, err)
    }
  })

  // A file for use inside text: put on the Ticket now, answered with the Markdown to insert at the cursor.
  app.post<{ Params: { source: string; key: string }; Body: unknown }>('/api/tickets/:source/:key/uploads', { bodyLimit: UPLOAD_LIMIT }, async (req, reply) => {
    try {
      const source = sourceOf(req.params.source)
      const key = keyOf(req.params.key)
      if (!isFileIn(req.body)) throw new HttpError(400, 'expected { name, type, data }')
      const f = req.body
      const size = sizeOf(f)
      const t = await tracker(source)
      const up = await write(source, 'upload', { key, name: f.name, type: f.type, size }, () => t.upload(key, f))
      const label = f.name.replace(/[\\[\]]/g, '\\$&')
      return { md: toProxy(`${up.image ? '!' : ''}[${label}](${up.url})`, source, t.fileHost) }
    } catch (err) {
      return fail(reply, err)
    }
  })

  app.delete<{ Params: { source: string; key: string; id: string } }>('/api/tickets/:source/:key/files/:id', async (req, reply) => {
    try {
      const source = sourceOf(req.params.source)
      const key = keyOf(req.params.key)
      const t = await tracker(source)
      await write(source, 'remove_attachment', { key, id: req.params.id }, () => t.removeFile(key, req.params.id))
      return reply.code(204).send()
    } catch (err) {
      return fail(reply, err)
    }
  })

  return {
    async setStatus(source, key, status) {
      const t = await tracker(source)
      await write(source, 'update_issue', { key, status }, () => t.update(key, { status }))
    },
    async addComment(source, key, md) {
      const t = await tracker(source)
      await write(source, 'comment', { key, md, files: [] }, () => t.comment(key, md, []))
    },
  }
}
