import type { Source, TicketFilter } from './types.js'

const ownProjects = (f: TicketFilter, source: Source): string[] | null =>
  f.projects === 'all'
    ? null
    : f.projects.filter((p) => p.startsWith(`${source}:`)).map((p) => p.slice(source.length + 1))

/**
 * The filter as a Linear IssueFilter. `statusIds` are the ids of the checked states (null = no state clause).
 * Only Linear team boxes apply; with none of them, every team.
 */
export function linearFilter(f: TicketFilter, me: string | null, statusIds: string[] | null): Record<string, unknown> {
  const q: Record<string, unknown> = {}
  const teams = ownProjects(f, 'linear')
  if (teams?.length) q.team = { key: { in: teams } }
  if (statusIds) q.state = { id: { in: statusIds } }
  const mine = { assignee: { id: { eq: me } } }
  const nobody = { assignee: { null: true } }
  if (f.mine && f.unassigned) q.or = [mine, nobody]
  else if (f.mine) Object.assign(q, mine)
  else if (f.unassigned) Object.assign(q, nobody)
  const text = f.text.trim()
  if (text) q.title = { containsIgnoreCase: text }
  return q
}

const jqlString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

/**
 * The filter as JQL. Statuses go by id, because a localized site names them differently from JQL.
 * Only Jira project boxes apply; with none of them, every project the token sees (Jira refuses unbounded JQL).
 */
export function jiraJql(f: TicketFilter, _me: string | null, statusIds: string[] | null, projects: string[]): string {
  const own = ownProjects(f, 'jira')
  const clauses = [`project in (${(own?.length ? own : projects).join(', ')})`]
  if (statusIds) clauses.push(`status in (${statusIds.join(', ')})`)
  if (f.mine && f.unassigned) clauses.push('(assignee = currentUser() OR assignee is EMPTY)')
  else if (f.mine) clauses.push('assignee = currentUser()')
  else if (f.unassigned) clauses.push('assignee is EMPTY')
  const text = f.text.trim()
  if (text) clauses.push(`summary ~ ${jqlString(text)}`)
  return `${clauses.join(' AND ')} ORDER BY updated DESC`
}

/** A Ticket key or tracker URL pasted in the search: `ABC-12`, `linear.app/<ws>/issue/<KEY>/…`, `…atlassian.net/browse/<KEY>`. */
export function parseTicketRef(text: string): { source?: Source; key: string } | null {
  const t = text.trim()
  let m = /linear\.app\/[^/\s]+\/issue\/([A-Za-z0-9]+-\d+)/i.exec(t)
  if (m) return { source: 'linear', key: m[1]!.toUpperCase() }
  m = /\.atlassian\.net\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)/i.exec(t)
  if (m) return { source: 'jira', key: m[1]!.toUpperCase() }
  m = /^([A-Za-z0-9]+-\d+)$/.exec(t)
  return m ? { key: m[1]!.toUpperCase() } : null
}
