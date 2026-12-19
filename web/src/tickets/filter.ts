// The Tickets page's filter rules. Types mirror server/src/tickets/types.ts.
export type Source = 'linear' | 'jira'
export const TRACKER_NAME: Record<Source, string> = { linear: 'Linear', jira: 'Jira' }

export interface TicketFilter {
  mine: boolean
  unassigned: boolean
  trackers: Source[] | 'all'
  /** `linear:<teamKey>` / `jira:<projectKey>`. */
  projects: string[] | 'all'
  /** Status names; 'open' = every non-closed status. */
  statuses: string[] | 'open'
  text: string
}

export interface Person {
  id: string
  name: string
}
export interface StatusOpt {
  name: string
  closed: boolean
  ids: Partial<Record<Source, string[]>>
}
export interface ProjectOpt {
  id: string
  source: Source
  key: string
  name: string
}
export interface FilterOptions {
  /** `error`: this tracker could not be read; it is left out of projects, statuses and me. */
  trackers: Array<{ source: Source; count: number; approximate: boolean; error?: string }>
  projects: ProjectOpt[]
  statuses: StatusOpt[]
  me: Partial<Record<Source, Person>>
}

export const DEFAULT_FILTER: TicketFilter = { mine: false, unassigned: false, trackers: 'all', projects: 'all', statuses: 'open', text: '' }

type Group = 'trackers' | 'projects' | 'statuses'

/**
 * Checks or unchecks one box. From 'all' / 'open', unchecking gives the explicit list minus that value;
 * a list that comes back to every value is 'all' again (statuses: 'open' when it equals the open names).
 */
export function toggle(f: TicketFilter, group: Group, value: string, all: string[], open: string[] = []): TicketFilter {
  const current: string[] = group === 'statuses' ? (f.statuses === 'open' ? open : f.statuses) : f[group] === 'all' ? all : (f[group] as string[])
  const next = current.includes(value) ? current.filter((v) => v !== value) : all.filter((v) => v === value || current.includes(v))
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((v) => b.includes(v))
  if (group === 'statuses') return { ...f, statuses: same(next, open) ? 'open' : next }
  if (group === 'trackers') return { ...f, trackers: same(next, all) ? 'all' : (next as Source[]) }
  return { ...f, projects: same(next, all) ? 'all' : next }
}

export function isChecked(f: TicketFilter, group: Group, value: string, opts: FilterOptions): boolean {
  if (group === 'statuses') return f.statuses === 'open' ? opts.statuses.some((s) => s.name === value && !s.closed) : f.statuses.includes(value)
  const v = f[group]
  return v === 'all' || (v as string[]).includes(value)
}

export const isDefault = (f: TicketFilter) => JSON.stringify(f) === JSON.stringify(DEFAULT_FILTER)

/** Jira text holding parts MAGI cannot write back must be confirmed before saving. */
export const needsLossyConfirm = (source: Source, lossy: string[]) => source === 'jira' && lossy.length > 0
