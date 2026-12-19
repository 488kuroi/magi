import type { MagusId } from '../agents/types.js'
import type { ConnectorStore, Grants, Kind } from '../store/connectors.js'
import { noOps, type OpEntry, type OpLog } from '../store/operations.js'
import { jiraClient, type JiraSecret } from './jira.js'
import { linearClient } from './linear.js'
import { notionClient } from './notion.js'
import type { Client } from './types.js'

/** read: any Grant but off · write and delete: the write Grant (delete also asks the user on every call). */
export type ToolLevel = 'read' | 'write' | 'delete'

export interface ToolDef {
  name: string
  service: Kind
  level: ToolLevel
  description: string
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] }
}

const S = (description: string) => ({ type: 'string', description })
const N = (description: string) => ({ type: 'integer', description })
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object' as const, properties, ...(required.length ? { required } : {}) })

const def = (service: Kind, level: ToolLevel, op: string, description: string, inputSchema: ToolDef['inputSchema']): ToolDef => ({
  name: `${service}_${op}`,
  service,
  level,
  description,
  inputSchema,
})

const LI = S('Issue identifier, e.g. 488-5')
const JK = S('Issue key, e.g. KAN-1')
const NP = S('Notion page id')

export const TOOLS: ToolDef[] = [
  def('linear', 'read', 'list_teams', 'List the Linear teams (key and name).', obj({})),
  def('linear', 'read', 'list_issues', 'List Linear issues, newest activity first, optionally by team key, state name or text in title/description.', obj({ team: S('Team key'), state: S('State name'), query: S('Text to find'), limit: N('Max issues, default 25') })),
  def('linear', 'read', 'get_issue', 'Read one Linear issue: title, state, assignee, labels, description (with acceptance criteria), parent, sub-issues and comments (with comment ids).', obj({ id: LI }, ['id'])),
  def('linear', 'read', 'list_states', "List a team's workflow states.", obj({ team: S('Team key') }, ['team'])),
  def('linear', 'read', 'list_users', 'List the active users of the Linear workspace.', obj({})),
  def('linear', 'write', 'comment', 'Add a comment (markdown) to a Linear issue.', obj({ id: LI, body: S('Comment text') }, ['id', 'body'])),
  def('linear', 'write', 'set_state', 'Move a Linear issue to another workflow state (by state name).', obj({ id: LI, state: S('State name, see linear_list_states') }, ['id', 'state'])),
  def('linear', 'write', 'update_issue', 'Change the title and/or the description (markdown, including acceptance criteria) of a Linear issue.', obj({ id: LI, title: S('New title'), description: S('New full description') }, ['id'])),
  def('linear', 'write', 'create_issue', 'Create a Linear issue in a team, or a sub-issue under a parent issue.', obj({ team: S('Team key (not needed with parent)'), parent: S('Parent issue identifier for a sub-issue'), title: S('Title'), description: S('Description (markdown)') }, ['title'])),
  def('linear', 'write', 'assign', 'Assign a Linear issue to a user (name or display name), or "none" to unassign.', obj({ id: LI, user: S('User name, or none') }, ['id', 'user'])),
  def('linear', 'delete', 'delete_issue', 'Archive a Linear issue. The user approves every call.', obj({ id: LI }, ['id'])),
  def('linear', 'delete', 'delete_comment', 'Delete a comment from a Linear issue (comment id from linear_get_issue). The user approves every call.', obj({ comment_id: S('Comment id') }, ['comment_id'])),

  def('jira', 'read', 'list_projects', 'List the Jira projects (key and name).', obj({})),
  def('jira', 'read', 'search', 'Search Jira issues with JQL. Queries without a project are limited to the visible projects. Status names in JQL are the untranslated ones (e.g. "In Progress").', obj({ jql: S('JQL, e.g. status = "In Progress" ORDER BY updated DESC'), limit: N('Max issues, default 25') })),
  def('jira', 'read', 'get_issue', 'Read one Jira issue: summary, type, status, assignee, description, parent, sub-tasks and comments (with comment ids).', obj({ key: JK }, ['key'])),
  def('jira', 'read', 'list_transitions', 'List the transitions available now for a Jira issue.', obj({ key: JK }, ['key'])),
  def('jira', 'read', 'list_users', 'List the users who can be assigned a Jira issue.', obj({ key: JK }, ['key'])),
  def('jira', 'write', 'comment', 'Add a plain-text comment to a Jira issue.', obj({ key: JK, body: S('Comment text') }, ['key', 'body'])),
  def('jira', 'write', 'transition', 'Move a Jira issue through a transition (by transition name, id, or target status name).', obj({ key: JK, transition: S('Transition, see jira_list_transitions') }, ['key', 'transition'])),
  def('jira', 'write', 'update_issue', 'Change the summary and/or the description (plain text) of a Jira issue.', obj({ key: JK, summary: S('New summary'), description: S('New full description') }, ['key'])),
  def('jira', 'write', 'create_issue', 'Create a Jira issue in a project (a Task unless a type is given), or a sub-task under a parent issue.', obj({ project: S('Project key (not needed with parent)'), parent: S('Parent issue key for a sub-task'), summary: S('Summary'), description: S('Description (plain text)'), type: S('Issue type name') }, ['summary'])),
  def('jira', 'write', 'assign', 'Assign a Jira issue to a user (display name or accountId), or "none" to unassign.', obj({ key: JK, user: S('Display name, accountId, or none') }, ['key', 'user'])),
  def('jira', 'delete', 'delete_issue', 'Delete a Jira issue. The user approves every call.', obj({ key: JK }, ['key'])),
  def('jira', 'delete', 'delete_comment', 'Delete a comment from a Jira issue. The user approves every call.', obj({ key: JK, comment_id: S('Comment id from jira_get_issue') }, ['key', 'comment_id'])),

  def('notion', 'read', 'search', 'Search the Notion pages and databases shared with MAGI, by title text.', obj({ query: S('Title text'), kind: S('page or database'), limit: N('Max results, default 25') })),
  def('notion', 'read', 'get_page', 'Read a Notion page: properties and content as plain text, each line ending with its block id.', obj({ id: NP }, ['id'])),
  def('notion', 'read', 'query_database', 'Read the rows of a Notion database, optionally those whose title contains a text.', obj({ id: S('Database id'), text: S('Text in the title column'), limit: N('Max rows, default 25') }, ['id'])),
  def('notion', 'read', 'list_comments', 'List the comments on a Notion page.', obj({ id: NP }, ['id'])),
  def('notion', 'write', 'create_page', 'Create a Notion page under a page, or a row in a database (parent = database id, with optional column values).', obj({ parent: S('Parent page id or database id'), title: S('Title'), content: S('Plain text; blank lines separate paragraphs'), properties: { type: 'object', description: 'Database columns: name → value' } }, ['parent', 'title'])),
  def('notion', 'write', 'update_page', "Change a Notion page's properties (e.g. a database row's columns).", obj({ id: NP, properties: { type: 'object', description: 'Property name → new value' } }, ['id', 'properties'])),
  def('notion', 'write', 'append_blocks', 'Add plain-text paragraphs at the end of a Notion page.', obj({ id: NP, text: S('Plain text; blank lines separate paragraphs') }, ['id', 'text'])),
  def('notion', 'write', 'update_block', "Replace the text of one Notion block (block id from notion_get_page).", obj({ id: S('Block id'), text: S('New text') }, ['id', 'text'])),
  def('notion', 'write', 'comment', 'Add a comment to a Notion page.', obj({ id: NP, text: S('Comment text') }, ['id', 'text'])),
  def('notion', 'delete', 'trash_page', 'Move a Notion page to the trash. The user approves every call.', obj({ id: NP }, ['id'])),
  def('notion', 'delete', 'delete_block', 'Delete one block from a Notion page. The user approves every call.', obj({ id: S('Block id') }, ['id'])),
]

const SERVICE: Record<Kind, string> = { linear: 'Linear', jira: 'Jira', notion: 'Notion' }

const allows = (grant: string | undefined, level: ToolLevel) => (level === 'read' ? grant === 'read' || grant === 'write' : grant === 'write')

/** The tools one Magus may see, from the Grants of the connected services. */
export function toolsFor(grants: Partial<Record<Kind, Grants>>, magus: MagusId): ToolDef[] {
  return TOOLS.filter((t) => allows(grants[t.service]?.[magus], t.level))
}

/** One Magus's access, for the note it gets when its tools change: "Linear: read, Notion: read". */
export function accessOf(grants: Partial<Record<Kind, Grants>>, magus: MagusId): string {
  const parts = (Object.keys(SERVICE) as Kind[]).filter((k) => grants[k]).map((k) => `${SERVICE[k]}: ${grants[k]![magus]}`)
  return parts.length ? parts.join(', ') : 'no Connector'
}

export function clientFor(kind: Kind, secret: unknown): Client {
  if (kind === 'linear') return linearClient(secret as { key: string })
  if (kind === 'jira') return jiraClient(secret as JiraSecret)
  return notionClient(secret as { token: string })
}

export interface CallCtx {
  conversationId: string
  magus: MagusId
}

/** Asks the user about one delete call, through a MAGI approval card; resolves when the card is answered or goes away. */
export type Confirm = (ctx: CallCtx, tool: ToolDef, args: Record<string, unknown>) => Promise<{ ok: boolean; message: string }>

const VERB: Record<string, string> = { delete_issue: 'Delete', delete_comment: 'Delete comment', trash_page: 'Trash', delete_block: 'Delete block' }

/** What the approval card shows for a connector call: the service and the target, never "the worktree". */
export function describeCall(tool: ToolDef, args: Record<string, unknown>): { action: string; impact: string } {
  const op = tool.name.slice(tool.service.length + 1)
  const svc = SERVICE[tool.service]
  const target = [args.key, args.id, args.comment_id].filter((v) => typeof v === 'string' && v).join(' · ') || JSON.stringify(args)
  const what = op === 'delete_issue' ? `${svc} issue` : op === 'trash_page' ? `${svc} page` : svc
  return {
    action: `${VERB[op] ?? op} ${what} ${target}`.replace(/\s+/g, ' ').trim(),
    impact: `${tool.description.replace(/ The user approves every call\.$/, '')} Acts in ${svc} through MAGI's ${svc} Connector, not in the worktree.`,
  }
}

/** A ticket write's row title in the Operations log ('ticket' kind): [what, done]; a failed or refused one reads "<what> not <done>".
 * Both the Magi's tools and the Tickets page's own writes (edit_comment, attach, upload, remove_attachment) are named here. */
const DONE: Record<string, [string, string]> = {
  comment: ['Comment', 'added'],
  edit_comment: ['Comment', 'edited'],
  delete_comment: ['Comment', 'deleted'],
  set_state: ['Status', 'changed'],
  transition: ['Status', 'changed'],
  assign: ['Assignee', 'changed'],
  update_issue: ['Issue', 'updated'],
  create_issue: ['Issue', 'created'],
  delete_issue: ['Issue', 'deleted'],
  attach: ['File', 'attached'],
  upload: ['File', 'uploaded'],
  remove_attachment: ['File', 'removed'],
  create_page: ['Page', 'created'],
  update_page: ['Page', 'updated'],
  append_blocks: ['Text', 'added'],
  update_block: ['Block', 'changed'],
  trash_page: ['Page', 'trashed'],
  delete_block: ['Block', 'deleted'],
}

/** A Notion id given as 32 hex digits, written as the UUID it is (so the log's redaction of long hex runs keeps it). */
export const asId = (v: string) => (/^[0-9a-f]{32}$/i.test(v) ? v.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5') : v)

/** One ticket write as the Operations log keeps it: identifiers only, never a body, a comment, a description or any other input value. */
export interface TicketWrite {
  service: Kind
  /** The tool's op (`comment`, `trash_page`…) or the Tickets page's own (`edit_comment`, `attach`…). */
  op: string
  /** 'user' or the Magus name. */
  by: string
  /** The Linear or Jira key shown in the title. */
  ticket?: string
  /** Identifier details, in order (ticket, comment, page, project…). */
  ids: Array<[string, string]>
  conversationId?: string
  /** refused: the Grant is off, or the user (or no one) answered the approval: warn, not failed. */
  result: { ok: true } | { ok: false; error: string; refused?: boolean }
}

export function ticketEntry(w: TicketWrite): OpEntry {
  const [what, done] = DONE[w.op] ?? ['Ticket', 'changed']
  // Linear archives an issue rather than deleting it (connectors/linear.ts, tickets/linear.ts).
  const verb = w.op === 'delete_issue' && w.service === 'linear' ? 'archived' : done
  const svc = SERVICE[w.service]
  const r = w.result
  return {
    kind: 'ticket',
    outcome: r.ok ? 'ok' : r.refused ? 'warn' : 'failed',
    title: `${what} ${r.ok ? verb : `not ${verb}`}${w.ticket ? ` · ${w.ticket}` : ''} (${svc})`,
    by: w.by,
    details: [
      ['Tracker', svc],
      ...w.ids.map(([k, v]) => [k, asId(v)] as [string, string]),
      ...(w.conversationId ? [['Conversation', w.conversationId] as [string, string]] : []),
      ...(r.ok ? [] : [[r.refused ? 'Why' : 'Error', r.error] as [string, string]]),
    ],
  }
}

/** The identifiers among a tool's arguments, labelled; everything else (body, text, title, description, state, user…) is left out. */
function toolIds(tool: ToolDef, op: string, args: Record<string, unknown>): Array<[string, string]> {
  const idLabel = tool.service === 'linear' ? 'Ticket' : op.includes('block') ? 'Block' : 'Page'
  const labels: Array<[string, string]> = [
    ['key', 'Ticket'],
    ['id', idLabel],
    ['comment_id', 'Comment'],
    ['team', 'Team'],
    ['project', 'Project'],
    ['parent', 'Parent'],
  ]
  return labels.flatMap(([arg, label]) => (typeof args[arg] === 'string' && args[arg] ? [[label, args[arg] as string] as [string, string]] : []))
}

/** Runs a tool for a Magus. The Grant is read again on every call, so a lowered Grant applies at once. Every call is logged. */
export class ToolRunner {
  constructor(
    private store: ConnectorStore,
    private makeClient: (kind: Kind, secret: unknown) => Client = clientFor,
    /** Without it, delete tools are refused: nothing deletes without the user's answer. */
    private confirm?: Confirm,
    /** Whether the Magus declared a danger for this very call (magi_declare): a read or write call then asks through `confirm` too (spec goal 5). */
    private declared?: (ctx: CallCtx, tool: ToolDef, args: Record<string, unknown>) => Promise<boolean>,
    /** The Operations log: every write and delete call gets a 'ticket' row (reads never do). */
    private ops: OpLog = noOps,
    /**
     * Spec 2026-12-08-requirements-watcher: while a Ticket notice of the Conversation waits for the user, a write or delete is refused
     * at once with this text (null: none waits). Never a wait: the user may answer after the MCP call's timeout.
     */
    private held?: (ctx: CallCtx) => string | null,
  ) {}

  async call(ctx: CallCtx, name: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; text: string }> {
    const { refused, ...result } = await this.attempt(ctx, name, args)
    await this.store.logCall({ ...ctx, actor: ctx.magus, tool: name, input: args, ok: result.ok, error: result.ok ? undefined : result.text })
    const tool = TOOLS.find((t) => t.name === name)
    if (tool && tool.level !== 'read') {
      const op = name.slice(tool.service.length + 1)
      const ticket = tool.service === 'jira' ? args.key : tool.service === 'linear' ? args.id : undefined
      const entry = ticketEntry({
        service: tool.service,
        op,
        by: ctx.magus.toUpperCase(),
        ...(typeof ticket === 'string' && ticket ? { ticket } : {}),
        ids: toolIds(tool, op, args),
        conversationId: ctx.conversationId,
        result: result.ok ? { ok: true } : { ok: false, error: result.text, refused },
      })
      // The tracker call already happened: a missing log row must not turn it into a failure.
      try {
        await this.ops.record(entry)
      } catch (err) {
        console.error(`[operations] not recorded (ticket: ${entry.title}): ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return result
  }

  /** `refused`: stopped by the Grant or the approval (no tracker call was made), as opposed to a tracker or connection failure. */
  private async attempt(ctx: CallCtx, name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string; refused?: boolean }> {
    const tool = TOOLS.find((t) => t.name === name)
    if (!tool) return { ok: false, text: `unknown tool "${name}"` }
    if (!allows((await this.store.grants(tool.service))[ctx.magus], tool.level)) return { ok: false, text: 'not granted to this Magus', refused: true }
    if (tool.level !== 'read') {
      const why = this.held?.(ctx)
      if (why) return { ok: false, text: why, refused: true }
    }
    // Read and write tools are pre-allowed in the agent, so a declared danger is honoured here, before the call runs.
    if (tool.level === 'delete' || (this.declared && (await this.declared(ctx, tool, args)))) {
      // Enforced here, not by Claude Code: a Magus calling /mcp directly still meets the card.
      if (!this.confirm) return { ok: false, text: 'deleting needs the user, and no one can be asked right now', refused: true }
      const answer = await this.confirm(ctx, tool, args)
      if (!answer.ok) return { ok: false, text: answer.message || 'The operator denied this.', refused: true }
    }
    const secret = await this.store.secret(tool.service)
    if (!secret) return { ok: false, text: `${SERVICE[tool.service]} is not connected (reconnect it in Settings > Connectors)` }
    try {
      return { ok: true, text: await this.makeClient(tool.service, secret).run(name.slice(tool.service.length + 1), args) }
    } catch (err) {
      return { ok: false, text: (err as Error).message }
    }
  }
}
