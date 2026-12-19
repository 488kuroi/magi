/** The trackers the Tickets page reads and writes (Notion is not a tracker). */
export type Source = 'linear' | 'jira'
export const SOURCES: Source[] = ['linear', 'jira']
export const TRACKER_NAME: Record<Source, string> = { linear: 'Linear', jira: 'Jira' }

/** The Tickets page's filter. OR inside a group, AND across groups. */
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

export const DEFAULT_FILTER: TicketFilter = { mine: false, unassigned: false, trackers: 'all', projects: 'all', statuses: 'open', text: '' }

export interface TicketRow {
  source: Source
  key: string
  title: string
  status: string
  assignee: string | null
  updatedAt: string
  url: string
}

export interface Person {
  id: string
  name: string
}

/** One status checkbox: a name merged across trackers and tracker projects, with each tracker's ids for it. */
export interface StatusOpt {
  name: string
  closed: boolean
  ids: Partial<Record<Source, string[]>>
}

export interface ProjectOpt {
  /** `linear:<teamKey>` / `jira:<projectKey>`. */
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

/** What one tracker contributes to the options. */
export interface TrackerOptions {
  projects: ProjectOpt[]
  statuses: StatusOpt[]
  me: Person
}

export interface TFile {
  id: string
  name: string
  size: number | null
  author: string | null
  createdAt: string
  /** MAGI proxy path for the tracker's own files, or the external link. */
  url: string
}

export interface TComment {
  id: string
  author: Person | null
  mine: boolean
  createdAt: string
  edited: boolean
  md: string
  lossy: string[]
}

export interface TicketFull extends TicketRow {
  project: { key: string; name: string }
  type?: string
  md: string
  lossy: string[]
  files: TFile[]
  comments: TComment[]
  parent?: { key: string; title: string }
  statusChoices: string[]
  assigneeChoices: Person[]
}

export interface CreateInput {
  source: Source
  /** Linear team key / Jira project key. */
  project: string
  type?: string
  title: string
  md: string
  status?: string
  assignee?: string | null
  parent?: string
}

export interface FileIn {
  name: string
  type: string
  /** base64 */
  data: string
}

export interface TicketPatch {
  title?: string
  md?: string
  status?: string
  /** Person id; null = nobody. */
  assignee?: string | null
}

/** What a write could not do as asked: images written as links because Jira's media id was not found. */
export interface WriteNote {
  linked: string[]
}

/** A query already translated for one tracker: Linear's filter object or Jira's JQL. */
export type TrackerQuery = Record<string, unknown> | string

export interface Tracker {
  source: Source
  options(): Promise<TrackerOptions>
  count(q: TrackerQuery): Promise<{ count: number; approximate: boolean }>
  page(q: TrackerQuery, cursor: string | null, size: number): Promise<{ rows: TicketRow[]; next: string | null }>
  get(key: string): Promise<TicketFull>
  update(key: string, p: TicketPatch): Promise<WriteNote | void>
  create(i: CreateInput): Promise<string>
  remove(key: string): Promise<void>
  comment(key: string, md: string, files: FileIn[]): Promise<WriteNote | void>
  editComment(key: string, id: string, md: string): Promise<WriteNote | void>
  deleteComment(key: string, id: string): Promise<void>
  attach(key: string, f: FileIn): Promise<void>
  /** Puts a file on the Ticket for use inside text; returns the tracker's own URL for it. */
  upload(key: string, f: FileIn): Promise<{ url: string; image: boolean }>
  removeFile(key: string, id: string): Promise<void>
  download(url: string): Promise<{ name: string; type: string; bytes: Buffer }>
  /** The comment author's id, or null when the comment has none. */
  commentAuthor(key: string, id: string): Promise<string | null>
  /** The host of the tracker's own files, for the proxy. */
  fileHost: string
}
