import { request } from './http.js'
import { type Client, limit, opt, str, unknownOp } from './types.js'

/** Linear through its official GraphQL API with a personal API key (OAuth waits for ticket 06). */
export function linearClient(secret: { key: string }, opts: { timeoutMs?: number } = {}): Client {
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

  const issueId = async (identifier: string): Promise<{ id: string; team: { id: string; key: string } }> =>
    (await gql(`query($id: String!) { issue(id: $id) { id team { id key } } }`, { id: identifier })).issue

  const teamByKey = async (key: string): Promise<{ id: string; key: string; states: { nodes: Array<{ id: string; name: string; type: string }> } }> => {
    const t = (await gql(`query($k: String!) { teams(filter: { key: { eqIgnoreCase: $k } }) { nodes { id key states { nodes { id name type } } } } }`, { k: key })).teams.nodes[0]
    if (!t) throw new Error(`Linear: no team with key "${key}"`)
    return t
  }

  async function userId(who: string): Promise<string | null> {
    if (/^(none|nobody|unassign(ed)?)$/i.test(who)) return null
    const users: Array<{ id: string; name: string; displayName: string }> = (await gql(`{ users(first: 250) { nodes { id name displayName } } }`)).users.nodes
    const w = who.toLowerCase()
    const u = users.find((x) => x.id === who || x.name.toLowerCase() === w || x.displayName.toLowerCase() === w)
    if (!u) throw new Error(`Linear: no user "${who}" (see linear_list_users)`)
    return u.id
  }

  const ops: Record<string, (a: Record<string, unknown>) => Promise<string>> = {
    async list_teams() {
      const teams: Array<{ key: string; name: string }> = (await gql(`{ teams { nodes { key name } } }`)).teams.nodes
      return teams.map((t) => `${t.key} — ${t.name}`).join('\n') || 'no teams'
    },
    async list_issues(a) {
      const filter: Record<string, unknown> = {}
      const team = opt(a, 'team')
      const state = opt(a, 'state')
      const q = opt(a, 'query')
      if (team) filter.team = { key: { eqIgnoreCase: team } }
      if (state) filter.state = { name: { eqIgnoreCase: state } }
      if (q) filter.or = [{ title: { containsIgnoreCase: q } }, { description: { containsIgnoreCase: q } }]
      const nodes: Array<{ identifier: string; title: string; state: { name: string }; assignee: { name: string } | null }> = (
        await gql(`query($n: Int!, $f: IssueFilter) { issues(first: $n, filter: $f, orderBy: updatedAt) { nodes { identifier title state { name } assignee { name } } } }`, {
          n: limit(a),
          f: filter,
        })
      ).issues.nodes
      return nodes.map((i) => `${i.identifier} [${i.state.name}] ${i.title}${i.assignee ? ` · ${i.assignee.name}` : ''}`).join('\n') || 'no issues'
    },
    async get_issue(a) {
      const i = (
        await gql(
          `query($id: String!) { issue(id: $id) { identifier title description url priorityLabel state { name } assignee { name } creator { name }
            team { key } labels { nodes { name } } parent { identifier title }
            children { nodes { identifier title state { name } } }
            comments(first: 50) { nodes { id body createdAt user { name } } } } }`,
          { id: str(a, 'id') },
        )
      ).issue
      const lines = [
        `${i.identifier}: ${i.title}`,
        `State: ${i.state.name} · Team: ${i.team.key} · Priority: ${i.priorityLabel} · Assignee: ${i.assignee?.name ?? 'none'} · Created by: ${i.creator?.name ?? '?'}`,
        `Labels: ${i.labels.nodes.map((l: { name: string }) => l.name).join(', ') || 'none'}`,
        i.parent ? `Parent: ${i.parent.identifier} ${i.parent.title}` : '',
        `URL: ${i.url}`,
        '',
        'Description:',
        i.description || '(empty)',
      ]
      if (i.children.nodes.length) lines.push('', 'Sub-issues:', ...i.children.nodes.map((c: any) => `- ${c.identifier} [${c.state.name}] ${c.title}`))
      lines.push('', `Comments (${i.comments.nodes.length}):`)
      for (const c of [...i.comments.nodes].reverse()) lines.push(`- [${c.id}] ${c.user?.name ?? '?'} at ${c.createdAt}: ${c.body}`)
      return lines.filter((l, n) => l !== '' || n > 0).join('\n')
    },
    async list_states(a) {
      return (await teamByKey(str(a, 'team'))).states.nodes.map((s) => `${s.name} (${s.type})`).join('\n')
    },
    async list_users() {
      const users: Array<{ name: string; displayName: string; active: boolean }> = (await gql(`{ users(first: 250) { nodes { name displayName active } } }`)).users.nodes
      return users.filter((u) => u.active).map((u) => `${u.displayName} (${u.name})`).join('\n') || 'no users'
    },
    async comment(a) {
      const { id } = await issueId(str(a, 'id'))
      const r = (await gql(`mutation($i: CommentCreateInput!) { commentCreate(input: $i) { comment { id } } }`, { i: { issueId: id, body: str(a, 'body') } })).commentCreate
      return `comment ${r.comment.id} added to ${str(a, 'id')}`
    },
    async set_state(a) {
      const iss = (await gql(`query($id: String!) { issue(id: $id) { id team { states { nodes { id name } } } } }`, { id: str(a, 'id') })).issue
      const want = str(a, 'state').toLowerCase()
      const s = iss.team.states.nodes.find((x: { id: string; name: string }) => x.name.toLowerCase() === want || x.id === want)
      if (!s) throw new Error(`Linear: no state "${str(a, 'state')}" (have: ${iss.team.states.nodes.map((x: { name: string }) => x.name).join(', ')})`)
      await gql(`mutation($id: String!, $i: IssueUpdateInput!) { issueUpdate(id: $id, input: $i) { success } }`, { id: iss.id, i: { stateId: s.id } })
      return `${str(a, 'id')} → ${s.name}`
    },
    async update_issue(a) {
      const input: Record<string, string> = {}
      if (opt(a, 'title')) input.title = str(a, 'title')
      if (typeof a.description === 'string') input.description = a.description
      if (!Object.keys(input).length) throw new Error('nothing to change: give a title or a description')
      const { id } = await issueId(str(a, 'id'))
      await gql(`mutation($id: String!, $i: IssueUpdateInput!) { issueUpdate(id: $id, input: $i) { success } }`, { id, i: input })
      return `${str(a, 'id')} updated (${Object.keys(input).join(', ')})`
    },
    async create_issue(a) {
      const parent = opt(a, 'parent')
      const p = parent ? await issueId(parent) : null
      const teamId = opt(a, 'team') ? (await teamByKey(str(a, 'team'))).id : p?.team.id
      if (!teamId) throw new Error('missing "team" (or a "parent" to create a sub-issue)')
      const input: Record<string, unknown> = { teamId, title: str(a, 'title') }
      if (typeof a.description === 'string') input.description = a.description
      if (p) input.parentId = p.id
      const r = (await gql(`mutation($i: IssueCreateInput!) { issueCreate(input: $i) { issue { identifier url } } }`, { i: input })).issueCreate.issue
      return `created ${r.identifier}${parent ? ` under ${parent}` : ''} — ${r.url}`
    },
    async assign(a) {
      const { id } = await issueId(str(a, 'id'))
      const assigneeId = await userId(str(a, 'user'))
      await gql(`mutation($id: String!, $i: IssueUpdateInput!) { issueUpdate(id: $id, input: $i) { success } }`, { id, i: { assigneeId } })
      return assigneeId ? `${str(a, 'id')} assigned to ${str(a, 'user')}` : `${str(a, 'id')} unassigned`
    },
    async delete_issue(a) {
      const { id } = await issueId(str(a, 'id'))
      await gql(`mutation($id: String!) { issueArchive(id: $id) { success } }`, { id })
      return `${str(a, 'id')} archived`
    },
    async delete_comment(a) {
      await gql(`mutation($id: String!) { commentDelete(id: $id) { success } }`, { id: str(a, 'comment_id') })
      return `comment ${str(a, 'comment_id')} deleted`
    },
  }

  return {
    async verify() {
      const d = await gql(`{ organization { name urlKey } teams { nodes { key } } }`)
      return { workspace: d.organization.name, urlKey: d.organization.urlKey, teams: d.teams.nodes.map((t: { key: string }) => t.key) }
    },
    run: (op, args) => (ops[op] ?? (() => unknownOp('Linear', op)))(args),
  }
}
