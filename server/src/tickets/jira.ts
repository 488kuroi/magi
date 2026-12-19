import { adfToMarkdown, markdownToAdf } from '../connectors/adf.js'
import { request } from '../connectors/http.js'
import { type JiraSecret, siteBase } from '../connectors/jira.js'
import { imageSize, isImage } from './image.js'
import { hrefByMedia, type MediaInfo, mediaIdFromLocation, resolveMedia } from './jiraMedia.js'
import { isTrackerFile } from './links.js'
import { downloadFile, rawFetch } from './raw.js'
import type { WriteNote, CreateInput, FileIn, Person, StatusOpt, TComment, TFile, TicketFull, TicketPatch, TicketRow, Tracker, TrackerOptions, TrackerQuery } from './types.js'

/** Jira dates look like 2026-11-13T10:00:00.000+0100; ISO needs the colon in the offset. */
const iso = (d: string) => new Date(d.replace(/([+-]\d\d)(\d\d)$/, '$1:$2')).toISOString()

/** The user's own Jira operations for the Tickets page, with the Connector's email + API token. */
export function jiraTracker(secret: JiraSecret, opts: { timeoutMs?: number } = {}): Tracker {
  const base = siteBase(secret.site)
  const auth = 'Basic ' + Buffer.from(`${secret.email}:${secret.token}`).toString('base64')
  const api = (path: string, init: { method?: string; body?: unknown } = {}) =>
    request('Jira', `${base}/rest/api/3${path}`, { ...init, headers: { authorization: auth } }, opts) as Promise<any>
  const enc = encodeURIComponent

  let myself: Person | null = null
  const me = async (): Promise<Person> => {
    if (!myself) {
      const m = await api('/myself')
      myself = { id: m.accountId, name: m.displayName }
    }
    return myself
  }

  // ---- Images inside text (research/jira-inline-images-in-comments.md) ----
  const FILES = '/rest/api/3/attachment/content/'
  const contentUrl = (id: string) => `${base}${FILES}${id}`
  const fileHost = new URL(base).hostname
  /** Attachment id → media id and pixel size; a media id never changes, so this lives as long as the tracker. */
  const media = new Map<string, MediaInfo>()

  /** The attachment content URL redirects to `…/file/<media id>/…`; the credential goes only to Jira itself. */
  async function location(id: string): Promise<string | null> {
    const res = await rawFetch('Jira', contentUrl(id), { headers: { authorization: auth }, redirect: 'manual' })
    return res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
  }

  async function mediaId(id: string): Promise<string | null> {
    const hit = media.get(id)
    if (hit) return hit.id
    return mediaIdFromLocation(await location(id))
  }

  /** Media id and pixel size of an attachment, or null when Jira gives no media id. */
  async function info(id: string, bytes?: Buffer): Promise<MediaInfo | null> {
    const hit = media.get(id)
    if (hit) return hit
    const loc = await location(id)
    const mid = mediaIdFromLocation(loc)
    if (!mid) return null
    let size = bytes ? imageSize(bytes) : null
    if (!size && loc) {
      // The media host gets no credential (the Location carries its own token).
      const res = await rawFetch('Jira', new URL(loc, base).toString(), {})
      size = imageSize(Buffer.from(await res.arrayBuffer()))
    }
    const found = { id: mid, width: size?.width ?? null, height: size?.height ?? null }
    media.set(id, found)
    return found
  }

  const imageRef = (href: string) => (isTrackerFile(href, 'jira', fileHost) ? new URL(href).pathname.slice(FILES.length) : null)

  /** Markdown → ADF with images as media, keeping the layout of images already in `previous`. */
  const toAdf = (md: string, previous?: unknown) => resolveMedia(markdownToAdf(md, { imageRef }), (ref) => info(ref), contentUrl, previous)

  /** Media id → attachment URL for a Ticket's image attachments; only looked up when the text holds images. */
  async function mediaHrefs(atts: any[], docs: unknown[]): Promise<(id: string) => string | null> {
    if (!docs.some((d) => JSON.stringify(d ?? null).includes('"mediaSingle"'))) return () => null
    const images = atts.filter((a) => isImage({ name: String(a.filename ?? ''), type: String(a.mimeType ?? '') }))
    const ids = await Promise.all(images.map((a) => mediaId(String(a.id)).catch(() => null)))
    return hrefByMedia(images.map((a, n) => ({ id: String(a.id), mediaId: ids[n] ?? null })), contentUrl)
  }

  const row = (i: any): TicketRow => ({
    source: 'jira',
    key: i.key,
    title: i.fields.summary,
    status: i.fields.status?.name ?? '',
    assignee: i.fields.assignee?.displayName ?? null,
    updatedAt: iso(i.fields.updated),
    url: `${base}/browse/${i.key}`,
  })

  /** Runs the transition that leads to the status with that name (Jira has no direct status write). */
  async function moveTo(key: string, status: string) {
    const ts = (await api(`/issue/${enc(key)}/transitions`)).transitions as Array<{ id: string; to: { name: string } }>
    const t = ts.find((x) => x.to.name === status)
    if (!t) throw new Error(`Jira: ${key} cannot move to "${status}" (can go to: ${ts.map((x) => x.to.name).join(', ')})`)
    await api(`/issue/${enc(key)}/transitions`, { method: 'POST', body: { transition: { id: t.id } } })
  }

  async function upload(key: string, f: FileIn): Promise<{ id: string; content: string }> {
    const form = new FormData()
    form.append('file', new Blob([Buffer.from(f.data, 'base64')], { type: f.type || 'application/octet-stream' }), f.name)
    const res = await rawFetch('Jira', `${base}/rest/api/3/issue/${enc(key)}/attachments`, {
      method: 'POST',
      headers: { authorization: auth, accept: 'application/json', 'X-Atlassian-Token': 'no-check' },
      body: form,
    })
    const [a] = (await res.json()) as Array<{ id: string; content: string }>
    if (!a) throw new Error('Jira: the upload returned no attachment')
    return a
  }

  return {
    source: 'jira',
    fileHost,

    async options(): Promise<TrackerOptions> {
      const [m, projects, st] = await Promise.all([me(), api('/project/search?maxResults=100'), api('/status')])
      const statuses: StatusOpt[] = []
      for (const s of st as Array<{ id: string; name: string; statusCategory?: { key: string } }>) {
        const opt = statuses.find((x) => x.name === s.name)
        if (opt) {
          if (!opt.ids.jira!.includes(s.id)) opt.ids.jira!.push(s.id)
        } else statuses.push({ name: s.name, closed: s.statusCategory?.key === 'done', ids: { jira: [s.id] } })
      }
      return {
        projects: projects.values.map((p: { key: string; name: string }) => ({ id: `jira:${p.key}`, source: 'jira' as const, key: p.key, name: p.name })),
        statuses,
        me: m,
      }
    },

    async count(q: TrackerQuery) {
      const r = await api('/search/approximate-count', { method: 'POST', body: { jql: String(q).replace(/\s+ORDER BY.*$/i, '') } })
      return { count: Number(r.count) || 0, approximate: true }
    },

    async page(q: TrackerQuery, cursor: string | null, size: number) {
      const params = `jql=${enc(String(q))}&maxResults=${size}&fields=summary,status,assignee,updated${cursor ? `&nextPageToken=${enc(cursor)}` : ''}`
      const r = await api(`/search/jql?${params}`)
      return { rows: r.issues.map(row), next: r.isLast === false && r.nextPageToken ? r.nextPageToken : null }
    },

    async get(key: string): Promise<TicketFull> {
      const [m, i, tr, people] = await Promise.all([
        me(),
        api(`/issue/${enc(key)}?fields=summary,description,status,assignee,updated,project,issuetype,parent,attachment,comment`),
        api(`/issue/${enc(key)}/transitions`),
        api(`/user/assignable/search?issueKey=${enc(key)}&maxResults=100`),
      ])
      const f = i.fields
      const mediaHref = await mediaHrefs(f.attachment ?? [], [f.description, ...(f.comment?.comments ?? []).map((c: any) => c.body)])
      const desc = adfToMarkdown(f.description, { mediaHref })
      const files: TFile[] = (f.attachment ?? []).map((a: any) => ({
        id: String(a.id),
        name: a.filename,
        size: typeof a.size === 'number' ? a.size : null,
        author: a.author?.displayName ?? null,
        createdAt: iso(a.created),
        url: a.content,
      }))
      const comments: TComment[] = (f.comment?.comments ?? []).map((c: any) => {
        const body = adfToMarkdown(c.body, { mediaHref })
        return {
          id: String(c.id),
          author: c.author ? { id: c.author.accountId, name: c.author.displayName } : null,
          mine: c.author?.accountId === m.id,
          createdAt: iso(c.created),
          edited: c.updated !== c.created,
          md: body.md,
          lossy: body.lossy,
        }
      })
      const choices = [f.status.name, ...tr.transitions.map((t: any) => t.to.name as string)]
      return {
        ...row(i),
        project: { key: f.project.key, name: f.project.name },
        type: f.issuetype?.name,
        md: desc.md,
        lossy: desc.lossy,
        files,
        comments,
        ...(f.parent ? { parent: { key: f.parent.key, title: f.parent.fields?.summary ?? '' } } : {}),
        statusChoices: [...new Set(choices)],
        assigneeChoices: (people as any[]).filter((u) => u.accountType !== 'app').map((u) => ({ id: u.accountId, name: u.displayName })),
      }
    },

    async update(key: string, p: TicketPatch): Promise<WriteNote> {
      const fields: Record<string, unknown> = {}
      let linked: string[] = []
      if (p.title !== undefined) fields.summary = p.title
      if (p.md !== undefined) {
        const previous = (await api(`/issue/${enc(key)}?fields=description`)).fields?.description
        const r = await toAdf(p.md, previous)
        fields.description = r.doc
        linked = r.linked
      }
      if (Object.keys(fields).length) await api(`/issue/${enc(key)}`, { method: 'PUT', body: { fields } })
      if (p.assignee !== undefined) await api(`/issue/${enc(key)}/assignee`, { method: 'PUT', body: { accountId: p.assignee } })
      if (p.status !== undefined) {
        const cur = (await api(`/issue/${enc(key)}?fields=status`)).fields.status.name
        if (cur !== p.status) await moveTo(key, p.status)
      }
      return { linked }
    },

    async create(c: CreateInput) {
      const meta = await api(`/issue/createmeta/${enc(c.project)}/issuetypes?maxResults=100`)
      const types = (meta.issueTypes ?? meta.values ?? []) as Array<{ id: string; name: string; subtask: boolean; hierarchyLevel?: number }>
      // Default: a sub-task type under a parent, otherwise a standard issue (level 0, e.g. Task), never an Epic.
      const type = c.type
        ? types.find((t) => t.name === c.type)
        : c.parent
          ? types.find((t) => t.subtask)
          : (types.find((t) => t.name === 'Task') ?? types.find((t) => !t.subtask && (t.hierarchyLevel ?? 0) === 0))
      if (!type) throw new Error(`Jira: no issue type ${c.type ? `"${c.type}"` : ''} in ${c.project} (have: ${types.map((t) => t.name).join(', ')})`)
      const fields: Record<string, unknown> = { project: { key: c.project }, summary: c.title, issuetype: { id: type.id } }
      if (c.md.trim()) fields.description = markdownToAdf(c.md)
      if (c.parent) fields.parent = { key: c.parent }
      const r = await api('/issue', { method: 'POST', body: { fields } })
      const key = r.key as string
      if (c.assignee) await api(`/issue/${enc(key)}/assignee`, { method: 'PUT', body: { accountId: c.assignee } })
      if (c.status) {
        const cur = (await api(`/issue/${enc(key)}?fields=status`)).fields.status.name
        if (cur !== c.status) await moveTo(key, c.status)
      }
      return key
    },

    async remove(key: string) {
      await api(`/issue/${enc(key)}?deleteSubtasks=false`, { method: 'DELETE' })
    },

    async comment(key: string, md: string, files: FileIn[]): Promise<WriteNote> {
      const links: string[] = []
      for (const f of files) links.push(`[${f.name}](${(await upload(key, f)).content})`)
      const body = [md.trim(), links.join('\n')].filter(Boolean).join('\n\n')
      const r = await toAdf(body)
      await api(`/issue/${enc(key)}/comment`, { method: 'POST', body: { body: r.doc } })
      return { linked: r.linked }
    },

    async editComment(key: string, id: string, md: string): Promise<WriteNote> {
      const previous = (await api(`/issue/${enc(key)}/comment/${enc(id)}`)).body
      const r = await toAdf(md, previous)
      await api(`/issue/${enc(key)}/comment/${enc(id)}`, { method: 'PUT', body: { body: r.doc } })
      return { linked: r.linked }
    },

    async deleteComment(key: string, id: string) {
      await api(`/issue/${enc(key)}/comment/${enc(id)}`, { method: 'DELETE' })
    },

    async attach(key: string, f: FileIn) {
      await upload(key, f)
    },

    async upload(key: string, f: FileIn) {
      const a = await upload(key, f)
      const image = isImage(f)
      // Learn the media id now, while the bytes are at hand for the size; a failure here is retried at write time.
      if (image) await info(String(a.id), Buffer.from(f.data, 'base64')).catch(() => null)
      return { url: a.content, image }
    },

    async removeFile(_key: string, id: string) {
      await api(`/attachment/${enc(id)}`, { method: 'DELETE' })
    },

    download: (url: string) => downloadFile('Jira', url, { authorization: auth }),

    async commentAuthor(key: string, id: string) {
      return ((await api(`/issue/${enc(key)}/comment/${enc(id)}`)).author?.accountId as string | undefined) ?? null
    },
  }
}
