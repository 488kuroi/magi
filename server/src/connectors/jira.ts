import { request } from './http.js'
import { adfToText, textToAdf } from './text.js'
import { type Client, limit, opt, str, unknownOp } from './types.js'

export interface JiraSecret {
  site: string
  email: string
  token: string
}

/**
 * Jira refuses JQL with no restriction. When a query names no project, MAGI limits it to the projects
 * the token sees; a trailing ORDER BY stays outside the parentheses.
 */
export function boundJql(jql: string, projects: string[]): string {
  const q = jql.trim()
  if (/\bproject\b/i.test(q)) return q
  const scope = `project in (${projects.join(', ')})`
  const m = q.match(/^(.*?)(\s*\border\s+by\b.*)?$/is)!
  const where = m[1]!.trim()
  const order = m[2] ? ' ' + m[2].trim() : ''
  return (where ? `${scope} AND (${where})` : scope) + order
}

export const siteBase = (site: string) => (/^https?:\/\//.test(site) ? site : `https://${site}`).replace(/\/+$/, '')

/** Jira Cloud through REST v3 with Basic auth (account email + API token). */
export function jiraClient(secret: JiraSecret, opts: { timeoutMs?: number } = {}): Client {
  const base = siteBase(secret.site)
  const auth = 'Basic ' + Buffer.from(`${secret.email}:${secret.token}`).toString('base64')
  const api = (path: string, init: { method?: string; body?: unknown } = {}) =>
    request('Jira', `${base}/rest/api/3${path}`, { ...init, headers: { authorization: auth } }, opts) as Promise<any>
  const enc = encodeURIComponent

  let projectKeys: string[] | null = null
  const projects = async (): Promise<Array<{ key: string; name: string }>> => {
    const r = await api('/project/search?maxResults=100')
    projectKeys = r.values.map((p: { key: string }) => p.key)
    return r.values
  }

  const ops: Record<string, (a: Record<string, unknown>) => Promise<string>> = {
    async list_projects() {
      return (await projects()).map((p) => `${p.key} — ${p.name}`).join('\n') || 'no projects'
    },
    async search(a) {
      if (!projectKeys) await projects()
      const jql = boundJql(opt(a, 'jql') ?? 'order by updated DESC', projectKeys!)
      const r = await api(`/search/jql?jql=${enc(jql)}&maxResults=${limit(a)}&fields=summary,status,assignee,issuetype`)
      const rows = r.issues.map(
        (i: any) => `${i.key} [${i.fields.status.name}] ${i.fields.summary}${i.fields.assignee ? ` · ${i.fields.assignee.displayName}` : ''} (${i.fields.issuetype.name})`,
      )
      if (rows.length) return [`JQL: ${jql}`, ...rows].join('\n')
      // JQL matches Jira's untranslated status names; a localized site shows translated ones.
      let hint = ''
      if (/\bstatus\b/i.test(jql)) {
        const st = (await api('/status')) as Array<{ name: string; untranslatedName?: string }>
        const pairs = st.filter((s) => s.untranslatedName && s.untranslatedName !== s.name).map((s) => `"${s.name}" = "${s.untranslatedName}"`)
        if (pairs.length) hint = `\nJQL needs the untranslated status names: ${[...new Set(pairs)].join(', ')}`
      }
      return `JQL: ${jql}\nno issues${hint}`
    },
    async get_issue(a) {
      const i = await api(`/issue/${enc(str(a, 'key'))}?fields=summary,description,status,assignee,reporter,parent,subtasks,issuetype,priority,comment`)
      const f = i.fields
      const lines = [
        `${i.key}: ${f.summary}`,
        `Type: ${f.issuetype.name} · Status: ${f.status.name} · Priority: ${f.priority?.name ?? 'none'} · Assignee: ${f.assignee?.displayName ?? 'none'} · Reporter: ${f.reporter?.displayName ?? '?'}`,
        f.parent ? `Parent: ${f.parent.key} ${f.parent.fields?.summary ?? ''}` : '',
        `URL: ${base}/browse/${i.key}`,
        '',
        'Description:',
        adfToText(f.description) || '(empty)',
      ]
      if (f.subtasks?.length) lines.push('', 'Sub-tasks:', ...f.subtasks.map((s: any) => `- ${s.key} [${s.fields.status.name}] ${s.fields.summary}`))
      const comments = f.comment?.comments ?? []
      lines.push('', `Comments (${comments.length}):`)
      for (const c of comments) lines.push(`- [${c.id}] ${c.author?.displayName ?? '?'} at ${c.created}: ${adfToText(c.body)}`)
      return lines.join('\n')
    },
    async list_transitions(a) {
      const r = await api(`/issue/${enc(str(a, 'key'))}/transitions`)
      return r.transitions.map((t: any) => `${t.id}: ${t.name} → ${t.to.name}`).join('\n') || 'no transitions'
    },
    async list_users(a) {
      const r = await api(`/user/assignable/search?issueKey=${enc(str(a, 'key'))}&maxResults=100`)
      return r.map((u: any) => `${u.displayName} (accountId ${u.accountId})`).join('\n') || 'no assignable users'
    },
    async comment(a) {
      const r = await api(`/issue/${enc(str(a, 'key'))}/comment`, { method: 'POST', body: { body: textToAdf(str(a, 'body')) } })
      return `comment ${r.id} added to ${str(a, 'key')}`
    },
    async transition(a) {
      const key = str(a, 'key')
      const want = str(a, 'transition').toLowerCase()
      const ts = (await api(`/issue/${enc(key)}/transitions`)).transitions as Array<{ id: string; name: string; to: { name: string } }>
      const t = ts.find((x) => x.id === want || x.name.toLowerCase() === want || x.to.name.toLowerCase() === want)
      if (!t) throw new Error(`Jira: no transition "${str(a, 'transition')}" for ${key} (have: ${ts.map((x) => `${x.name} → ${x.to.name}`).join(', ')})`)
      await api(`/issue/${enc(key)}/transitions`, { method: 'POST', body: { transition: { id: t.id } } })
      return `${key} → ${t.to.name}`
    },
    async update_issue(a) {
      const fields: Record<string, unknown> = {}
      if (opt(a, 'summary')) fields.summary = str(a, 'summary')
      if (typeof a.description === 'string') fields.description = textToAdf(a.description)
      if (!Object.keys(fields).length) throw new Error('nothing to change: give a summary or a description')
      await api(`/issue/${enc(str(a, 'key'))}`, { method: 'PUT', body: { fields } })
      return `${str(a, 'key')} updated (${Object.keys(fields).join(', ')})`
    },
    async create_issue(a) {
      const parent = opt(a, 'parent')
      const project = opt(a, 'project') ?? parent?.split('-')[0]
      if (!project) throw new Error('missing "project" (or a "parent" to create a sub-task)')
      const meta = await api(`/issue/createmeta/${enc(project)}/issuetypes?maxResults=100`)
      const types = (meta.issueTypes ?? meta.values ?? []) as Array<{ id: string; name: string; subtask: boolean; hierarchyLevel?: number }>
      const wanted = opt(a, 'type')?.toLowerCase()
      // Default: a sub-task type under a parent, otherwise a standard issue (level 0, e.g. Task), never an Epic.
      const type = wanted
        ? types.find((t) => t.name.toLowerCase() === wanted)
        : parent
          ? types.find((t) => t.subtask)
          : (types.find((t) => !t.subtask && (t.hierarchyLevel ?? 0) === 0) ?? types.find((t) => !t.subtask))
      if (!type) throw new Error(`Jira: no issue type ${wanted ? `"${opt(a, 'type')}"` : parent ? 'for sub-tasks' : ''} in ${project} (have: ${types.map((t) => t.name).join(', ')})`)
      const fields: Record<string, unknown> = { project: { key: project }, summary: str(a, 'summary'), issuetype: { id: type.id } }
      if (typeof a.description === 'string') fields.description = textToAdf(a.description)
      if (parent) fields.parent = { key: parent }
      const r = await api('/issue', { method: 'POST', body: { fields } })
      return `created ${r.key} (${type.name})${parent ? ` under ${parent}` : ''} — ${base}/browse/${r.key}`
    },
    async assign(a) {
      const key = str(a, 'key')
      const who = str(a, 'user')
      let accountId: string | null = null
      if (!/^(none|nobody|unassign(ed)?)$/i.test(who)) {
        const users = (await api(`/user/assignable/search?issueKey=${enc(key)}&maxResults=100`)) as Array<{ accountId: string; displayName: string }>
        const u = users.find((x) => x.accountId === who || x.displayName.toLowerCase() === who.toLowerCase())
        if (!u) throw new Error(`Jira: no assignable user "${who}" for ${key} (see jira_list_users)`)
        accountId = u.accountId
      }
      await api(`/issue/${enc(key)}/assignee`, { method: 'PUT', body: { accountId } })
      return accountId ? `${key} assigned to ${who}` : `${key} unassigned`
    },
    async delete_issue(a) {
      await api(`/issue/${enc(str(a, 'key'))}?deleteSubtasks=false`, { method: 'DELETE' })
      return `${str(a, 'key')} deleted`
    },
    async delete_comment(a) {
      await api(`/issue/${enc(str(a, 'key'))}/comment/${enc(str(a, 'comment_id'))}`, { method: 'DELETE' })
      return `comment ${str(a, 'comment_id')} deleted from ${str(a, 'key')}`
    },
  }

  return {
    async verify() {
      await api('/myself')
      return { site: new URL(base).host, projects: (await projects()).map((p) => p.key) }
    },
    run: (op, args) => (ops[op] ?? (() => unknownOp('Jira', op)))(args),
  }
}
