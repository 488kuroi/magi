import { request } from '../connectors/http.js'
import { isImage } from './image.js'
import { downloadFile, rawFetch } from './raw.js'
import type { CreateInput, FileIn, StatusOpt, TComment, TFile, TicketFull, TicketPatch, TicketRow, Tracker, TrackerOptions, TrackerQuery } from './types.js'

const FILE_HOST = 'uploads.linear.app'
const CLOSED = new Set(['completed', 'canceled', 'duplicate'])
const COUNT_CAP = 1000

type State = { id: string; name: string; type: string; position: number }

/** The user's own Linear operations for the Tickets page, with the Connector's API key. */
export function linearTracker(secret: { key: string }, opts: { timeoutMs?: number } = {}): Tracker {
  async function gql<T = Record<string, any>>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const r = (await request('Linear', 'https://api.linear.app/graphql', { method: 'POST', headers: { authorization: secret.key }, body: { query, variables } }, opts)) as {
      data?: T
      errors?: Array<{ message: string; extensions?: { userPresentableMessage?: string } }>
    }
    if (r.errors?.length) {
      const msg = r.errors.map((e) => e.extensions?.userPresentableMessage ?? e.message).join('; ')
      if (/authenticat/i.test(msg)) throw new Error('Linear refused the credentials')
      throw new Error(`Linear: ${msg}`)
    }
    return r.data as T
  }

  const issue = async (key: string): Promise<{ id: string; team: { id: string; states: { nodes: State[] } } }> =>
    (await gql(`query($id: String!) { issue(id: $id) { id team { id states { nodes { id name type position } } } } }`, { id: key })).issue

  const stateId = (states: State[], name: string): string => {
    const s = states.find((x) => x.name === name)
    if (!s) throw new Error(`Linear: no status "${name}" (have: ${states.map((x) => x.name).join(', ')})`)
    return s.id
  }

  /** fileUpload → PUT the bytes with Linear's headers → the asset URL (research ac-08 §2a). */
  async function upload(f: FileIn): Promise<string> {
    const bytes = Buffer.from(f.data, 'base64')
    const type = f.type || 'application/octet-stream'
    const r = (
      await gql(
        `mutation($ct: String!, $fn: String!, $size: Int!) { fileUpload(contentType: $ct, filename: $fn, size: $size) { success uploadFile { uploadUrl assetUrl headers { key value } } } }`,
        { ct: type, fn: f.name, size: bytes.length },
      )
    ).fileUpload
    if (!r?.success || !r.uploadFile) throw new Error('Linear: the upload was refused')
    const headers: Record<string, string> = { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000' }
    for (const h of r.uploadFile.headers as Array<{ key: string; value: string }>) headers[h.key] = h.value
    await rawFetch('Linear', r.uploadFile.uploadUrl, { method: 'PUT', headers, body: bytes })
    return r.uploadFile.assetUrl as string
  }

  const row = (i: any): TicketRow => ({
    source: 'linear',
    key: i.identifier,
    title: i.title,
    status: i.state.name,
    assignee: i.assignee?.name ?? null,
    updatedAt: new Date(i.updatedAt).toISOString(),
    url: i.url,
  })

  return {
    source: 'linear',
    fileHost: FILE_HOST,

    async options(): Promise<TrackerOptions> {
      const d = await gql(`{ viewer { id name } teams { nodes { key name states { nodes { id name type position } } } } }`)
      const statuses: StatusOpt[] = []
      for (const t of d.teams.nodes as Array<{ key: string; name: string; states: { nodes: State[] } }>) {
        for (const s of [...t.states.nodes].sort((a, b) => a.position - b.position)) {
          const opt = statuses.find((x) => x.name === s.name)
          if (opt) opt.ids.linear!.push(s.id)
          else statuses.push({ name: s.name, closed: CLOSED.has(s.type), ids: { linear: [s.id] } })
        }
      }
      return {
        projects: d.teams.nodes.map((t: { key: string; name: string }) => ({ id: `linear:${t.key}`, source: 'linear' as const, key: t.key, name: t.name })),
        statuses,
        me: d.viewer,
      }
    },

    async count(q: TrackerQuery) {
      let count = 0
      let after: string | null = null
      while (count < COUNT_CAP) {
        const r: any = (
          await gql(`query($f: IssueFilter, $a: String) { issues(first: 250, after: $a, filter: $f) { nodes { id } pageInfo { hasNextPage endCursor } } }`, {
            f: q,
            a: after,
          })
        ).issues
        count += r.nodes.length
        if (!r.pageInfo.hasNextPage) return { count, approximate: false }
        after = r.pageInfo.endCursor
      }
      return { count: COUNT_CAP, approximate: true }
    },

    async page(q: TrackerQuery, cursor: string | null, size: number) {
      const r = (
        await gql(
          `query($f: IssueFilter, $a: String, $n: Int!) { issues(first: $n, after: $a, filter: $f, orderBy: updatedAt) {
            nodes { identifier title url updatedAt state { name } assignee { name } } pageInfo { hasNextPage endCursor } } }`,
          { f: q, a: cursor, n: size },
        )
      ).issues
      return { rows: r.nodes.map(row), next: r.pageInfo.hasNextPage ? r.pageInfo.endCursor : null }
    },

    async get(key: string): Promise<TicketFull> {
      const d = await gql(
        `query($id: String!) {
          viewer { id }
          users(first: 250) { nodes { id name active isAssignable } }
          issue(id: $id) { identifier title description url updatedAt
            state { name } assignee { name } team { key name states { nodes { id name type position } } }
            parent { identifier title }
            attachments { nodes { id title url createdAt creator { name } metadata } }
            comments(first: 100) { nodes { id body createdAt editedAt user { id name } } } } }`,
        { id: key },
      )
      const i = d.issue
      const files: TFile[] = i.attachments.nodes.map((a: any) => ({
        id: a.id,
        name: a.title,
        size: typeof a.metadata?.size === 'number' ? a.metadata.size : null,
        author: a.creator?.name ?? null,
        createdAt: a.createdAt,
        url: a.url,
      }))
      const comments: TComment[] = [...i.comments.nodes]
        .sort((a: any, b: any) => a.createdAt.localeCompare(b.createdAt))
        .map((c: any) => ({
          id: c.id,
          author: c.user ? { id: c.user.id, name: c.user.name } : null,
          mine: c.user?.id === d.viewer.id,
          createdAt: c.createdAt,
          edited: !!c.editedAt,
          md: c.body ?? '',
          lossy: [],
        }))
      return {
        ...row(i),
        project: { key: i.team.key, name: i.team.name },
        md: i.description ?? '',
        lossy: [],
        files,
        comments,
        ...(i.parent ? { parent: { key: i.parent.identifier, title: i.parent.title } } : {}),
        statusChoices: [...(i.team.states.nodes as State[])].sort((a, b) => a.position - b.position).map((s) => s.name),
        assigneeChoices: d.users.nodes.filter((u: any) => u.active && u.isAssignable !== false).map((u: any) => ({ id: u.id, name: u.name })),
      }
    },

    async update(key: string, p: TicketPatch) {
      const input: Record<string, unknown> = {}
      if (p.title !== undefined) input.title = p.title
      if (p.md !== undefined) input.description = p.md
      if (p.assignee !== undefined) input.assigneeId = p.assignee
      const iss = await issue(key)
      if (p.status !== undefined) input.stateId = stateId(iss.team.states.nodes, p.status)
      if (!Object.keys(input).length) return
      await gql(`mutation($id: String!, $i: IssueUpdateInput!) { issueUpdate(id: $id, input: $i) { success } }`, { id: iss.id, i: input })
    },

    async create(c: CreateInput) {
      const t = (await gql(`query($k: String!) { teams(filter: { key: { eqIgnoreCase: $k } }) { nodes { id states { nodes { id name type position } } } } }`, { k: c.project })).teams
        .nodes[0]
      if (!t) throw new Error(`Linear: no team with key "${c.project}"`)
      const input: Record<string, unknown> = { teamId: t.id, title: c.title, description: c.md }
      if (c.status) input.stateId = stateId(t.states.nodes, c.status)
      if (c.assignee) input.assigneeId = c.assignee
      if (c.parent) input.parentId = (await issue(c.parent)).id
      const r = (await gql(`mutation($i: IssueCreateInput!) { issueCreate(input: $i) { issue { identifier } } }`, { i: input })).issueCreate.issue
      return r.identifier as string
    },

    async remove(key: string) {
      const { id } = await issue(key)
      await gql(`mutation($id: String!) { issueArchive(id: $id) { success } }`, { id })
    },

    async comment(key: string, md: string, files: FileIn[]) {
      const { id } = await issue(key)
      const links: string[] = []
      for (const f of files) links.push(`[${f.name}](${await upload(f)})`)
      const body = [md.trim(), links.join('\n')].filter(Boolean).join('\n\n')
      await gql(`mutation($i: CommentCreateInput!) { commentCreate(input: $i) { success } }`, { i: { issueId: id, body } })
    },

    async editComment(_key: string, id: string, md: string) {
      await gql(`mutation($id: String!, $i: CommentUpdateInput!) { commentUpdate(id: $id, input: $i) { success } }`, { id, i: { body: md } })
    },

    async deleteComment(_key: string, id: string) {
      await gql(`mutation($id: String!) { commentDelete(id: $id) { success } }`, { id })
    },

    /** An asset for use inside text, as Linear's own editor does: no Attachment record (gate probe 488-28). */
    async upload(_key: string, f: FileIn) {
      return { url: await upload(f), image: isImage(f) }
    },

    async attach(key: string, f: FileIn) {
      const { id } = await issue(key)
      const url = await upload(f)
      const size = Buffer.from(f.data, 'base64').length
      await gql(`mutation($i: AttachmentCreateInput!) { attachmentCreate(input: $i) { success } }`, {
        i: { issueId: id, url, title: f.name, metadata: { size, contentType: f.type } },
      })
    },

    async removeFile(_key: string, id: string) {
      await gql(`mutation($id: String!) { attachmentDelete(id: $id) { success } }`, { id })
    },

    download: (url: string) => downloadFile('Linear', url, { authorization: secret.key }),

    async commentAuthor(_key: string, id: string) {
      return ((await gql(`query($id: String!) { comment(id: $id) { user { id } } }`, { id })).comment?.user?.id as string | undefined) ?? null
    },
  }
}
