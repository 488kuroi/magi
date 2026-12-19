import { readdirSync, realpathSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify'
import type { Pool } from 'pg'
import { MAGI_ENTRIES } from './agents/catalog.js'
import { type LoginGate, registerAuth, sessionExpiry, type SetupToken } from './auth.js'
import { type AgentsDeps, registerAgents } from './agentsHttp.js'
import { ignoredKeys } from './agents/files.js'
import type { AgentKind, MagusId } from './agents/types.js'
import type { Client } from './connectors/types.js'
import type { Hub } from './hub.js'
import { type McpDeps, registerMcp } from './mcp.js'
import { registerMcps, type McpsDeps } from './mcps/http.js'
import type { Resolution, SentFile } from './runtime/conversation.js'
import { MAX_UPLOAD, type Scope, SCOPES, type Upload, type Uploads } from './runtime/uploads.js'
import { IDS } from './runtime/roles.js'
import { Projects } from './runtime/projects.js'
import { shareFolder } from './config.js'
import { deniedWhy } from './runtime/outsideFile.js'
import { type ProjectKind, reachableKind } from './runtime/folderStore.js'
import { addProject, createConversation, getConversation, getProject, listConversations, listProjects, projectName, removeProject, setStatus, setTitle } from './store/conversations.js'
import { type ConnectorStore, type Grant, type Grants, type Kind, KINDS } from './store/connectors.js'
import type { EventStore, StoredEvent } from './store/events.js'
import { AGENT_KINDS, type MagiConfig, type MagiConfigStore, NOT_INSTALLED_AGENT } from './store/magiConfig.js'
import { DEFAULT_LIMIT, listOperations, MAX_LIMIT, OP_KINDS, type OpKind, type OpLog, OperationLog } from './store/operations.js'
import { getService } from './store/services.js'
import { registerStatic } from './static.js'
import { registerTickets, type TicketDeps } from './tickets/http.js'
import { LinkError, registerTicketConversations, ticketLinker, ticketRef } from './tickets/conversations.js'
import { ticketNotices } from './tickets/notices.js'
import { ticketReview } from './tickets/review.js'
import type { Source } from './tickets/types.js'
import { createWatcher } from './tickets/watcher.js'
import { TICKET_HOLD } from './runtime/hold.js'
import { watchedTickets } from './store/conversationTickets.js'
import { ticketOf } from './store/conversationTickets.js'

export interface ConnectorDeps {
  store: ConnectorStore
  makeClient: (kind: Kind, secret: unknown) => Client
  tokens: McpDeps['tokens']
  runner: McpDeps['runner']
  /** Connectors or Grants changed: the open Conversation's Magi pick up their new tools at their next turn. */
  changed?: () => Promise<void>
  /** External MCP servers served on /mcp (Settings > MCPs). */
  ext?: McpDeps['ext']
  /** magi_declare calls: stored in the open Conversation (buildMcpApp sets it to Hub.declare). */
  declare?: McpDeps['declare']
  /** magi_request_file calls (buildMcpApp sets it to Hub.requestFile when a shared host folder is set). */
  requestFile?: McpDeps['requestFile']
  /** magi_open_port and magi_declare_service calls (buildMcpApp sets them to Hub.openPort / Hub.declareService when a port pool is set). */
  openPort?: McpDeps['openPort']
  declareService?: McpDeps['declareService']
  serviceBind?: McpDeps['serviceBind']
}
/** Settings > Magi (spec goal 3). */
export interface MagiConfigDeps {
  store: Pick<MagiConfigStore, 'get' | 'save'>
  /** MAGI's locked part per agent, as read-only text (agents/files.ts lockedKeys); never carries a token or a key. */
  locked: Record<AgentKind, string>
  /** Which agents can run now, and why not: every MAGI entry and every installed agent (config.ts agentsAvailable). */
  agents: () => Record<AgentKind, { available: boolean; why?: string }> | Promise<Record<AgentKind, { available: boolean; why?: string }>>
  /** The config was saved: the open Conversation's Magi take it at their next turn. */
  changed?: () => Promise<void>
}
export interface AppDeps { pool: Pool; store: EventStore; hub: Hub; projectId: string; connectors?: ConnectorDeps; tickets?: TicketDeps; magiConfig?: MagiConfigDeps; mcps?: McpsDeps; agents?: AgentsDeps
  /** Login throttling (auth.ts); tests pass one with short delays. */
  loginGate?: LoginGate
  /** Spec 2026-12-08-requirements-watcher: start the timer that reads the linked Tickets (main.ts; tests that look at it). */
  watch?: boolean
  /** S-53: while no password exists, the one-time token the setup needs (main.ts writes it to a 600 file and prints it). */
  setupToken?: SetupToken
  /** Review part 1 Minor 1: a new token when the password row is gone and none is held (auth.ts AuthOptions.newSetupToken). */
  newSetupToken?: () => SetupToken
  /** The web build (web/dist) the server serves itself (static.ts); unset or missing, no web route (development uses Vite). */
  webDir?: string
  /** The operations history (ticket 18); default: the `operations` table of `pool`. Tests pass a broken one. */
  ops?: OpLog
  /** The shared folder (MAGI_SHARE_DIR): the Projects page says git or plain folder only for known folders inside it. */
  shareDir?: string | null
  /** When the server started (the Info page); default: when buildApp ran. */
  startedAt?: Date }

const OFF: Grants = { melchior: 'off', balthasar: 'off', casper: 'off' }
const GRANTS: Grant[] = ['off', 'read', 'write']
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
/** The secret each service takes from the Connectors page, or null when a field is missing. */
function secretFrom(kind: Kind, b: Record<string, unknown>): Record<string, string> | null {
  if (kind === 'linear') return nonEmpty(b.key) ? { key: b.key.trim() } : null
  if (kind === 'jira') return nonEmpty(b.site) && nonEmpty(b.email) && nonEmpty(b.token) ? { site: b.site.trim(), email: b.email.trim(), token: b.token.trim() } : null
  return nonEmpty(b.token) ? { token: b.token.trim() } : null
}
const FIELDS: Record<Kind, string> = { linear: '{ key }', jira: '{ site, email, token }', notion: '{ token }' }
/** A Connector's name as the Operations page shows it. */
const CONNECTOR_NAME: Record<Kind, string> = { linear: 'Linear', jira: 'Jira', notion: 'Notion' }
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

const time = (iso: string) => new Date(iso).toTimeString().slice(0, 8)
const frame = (e: StoredEvent) => {
  const { at, ...rest } = e
  return `data: ${JSON.stringify({ t: time(at), ...rest })}\n\n`
}

const isTarget = (to: unknown): to is MagusId | 'all' => to === 'all' || IDS.includes(to as MagusId)
const isIds = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')
/** An upload as the page sees it: its original name, scope, size and the path the Magi are given. */
const fileView = (u: Upload, uploads: Uploads) => ({ id: u.id, name: u.name, scope: u.scope, size: u.size, createdAt: u.createdAt, path: uploads.pathFor(u) })
const RESOLUTIONS: Resolution[] = ['approved', 'denied', 'safer']
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** A CSP header value with `frame-ancestors 'none'`: added to the existing directives, replacing any frame-ancestors one. */
export function withFrameAncestorsNone(csp: unknown): string {
  const existing = (Array.isArray(csp) ? csp.join('; ') : typeof csp === 'string' ? csp : '')
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d !== '' && !/^frame-ancestors(\s|$)/i.test(d))
  return [...existing, "frame-ancestors 'none'"].join('; ')
}

export async function buildApp(d: AppDeps): Promise<FastifyInstance> {
  // An uploaded file travels as base64 in its own POST (a 20 MB file, MAX_UPLOAD, is about 27 MB).
  // No logger: request URLs are never logged, so the event stream's `?session=` page token (auth.ts) never reaches a log.
  const app = Fastify({ bodyLimit: 30 * 1024 * 1024, logger: false })
  const ops = d.ops ?? new OperationLog(d.pool)

  // No framing (spec 2026-12-04 §6b, ruling S10): a service page on a service port is the same site, so it could frame MAGI (the
  // frame has the cookie and MAGI's own storage, hence the page token) and trick the user into clicking an approval. Every response
  // the server sends, API, web files and refusals alike, says DENY; a route's own CSP (the attachment proxy's `sandbox`) is kept,
  // with frame-ancestors forced to 'none'. The event stream is hijacked (no onSend) and is not a framable document.
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('x-frame-options', 'DENY')
    reply.header('content-security-policy', withFrameAncestorsNone(reply.getHeader('content-security-policy')))
    return payload
  })
  loopbackOnly(app)
  // The API login (auth.ts): every /api route but the login's own needs a session cookie and its page token (X-Magi-Session, or
  // `?session=` on the event stream: spec 2026-12-04 §6b). /mcp is not here: its own listener and token (buildMcpApp, D-08).
  // An event stream never ends on its own: closing the server waits for open connections, so end the streams first.
  // S-55: each stream is kept with its session key; a logout ends that session's streams, and each ends when its session expires.
  const streams = new Map<import('node:http').ServerResponse, string | null>()
  registerAuth(app, d.pool, d.loginGate, {
    ops,
    setupToken: d.setupToken,
    ...(d.newSetupToken ? { newSetupToken: d.newSetupToken } : {}),
    loggedOut: (key) => {
      for (const [res, k] of streams) if (k === key) res.end()
    },
  })

  const known = async (id: string) => (await getConversation(d.pool, id)) !== null
  // Spec 2026-12-18-several-projects: the Project in use, shared with the Hub (main.ts) so a Conversation the Hub opens moves it for the
  // routes too; a Hub built without one (tests) gets this one, moved by the routes that open a Conversation.
  const projects = d.hub.projects ?? new Projects(d.pool, d.projectId, d.shareDir !== undefined ? { shareDir: d.shareDir } : {})
  /**
   * Sends the refusal and says true; false = go on. 404 for no such Conversation. With `needsProject` (a route that reads or writes the
   * Project's folder or repository), 409 when the Conversation's Project is not usable (its folder left the share): the reason says so.
   * A Conversation of another Project is not refused any more (spec 2026-12-18-several-projects): MAGI switches to its Project when it
   * is opened, and every route resolves the folder from the Conversation's own Project.
   */
  const refused = async (id: string, reply: FastifyReply, needsProject = false): Promise<boolean> => {
    const conv = await getConversation(d.pool, id)
    if (!conv) {
      reply.code(404).send({ error: 'unknown conversation' })
      return true
    }
    if (!needsProject) return false
    const why = await projects.usable(conv.projectId)
    if (!why) return false
    reply.code(409).send({ error: why })
    return true
  }

  app.addHook('preClose', async () => {
    for (const res of streams.keys()) res.end()
  })
  /** Ends `res` when the session `key` expires (re-checked at each timer: setTimeout holds at most ~24.8 days, a session 30). */
  const endAtExpiry = (res: import('node:http').ServerResponse, key: string) => {
    let timer: NodeJS.Timeout | undefined
    const check = async () => {
      const at = await sessionExpiry(d.pool, key).catch(() => null)
      if (!streams.has(res)) return
      const left = at ? at.getTime() - Date.now() : 0
      if (left <= 0) return void res.end()
      timer = setTimeout(() => void check(), Math.min(left, 2 ** 31 - 1))
      timer.unref?.()
    }
    res.on('close', () => clearTimeout(timer))
    void check()
  }

  // The Conversations of the Project in use (spec 2026-12-18-several-projects): opening one of another Project moves it.
  app.get('/api/conversations', async () => listConversations(d.pool, projects.inUse))

  // The Project in use: its id, name, folder and `kind` (git or plain folder, spec 2026-12-04-plain-folder-projects ruling 1; null where MAGI
  // does not look: a folder is read only inside the share, never through a link out of it or in a credential folder, Projects.kindOf).
  app.get('/api/project', async (_req, reply) => {
    const p = await getProject(d.pool, projects.inUse)
    if (!p) return reply.code(404).send({ error: 'unknown project' })
    return { id: p.id, name: p.name, folder: p.folder, kind: projects.kindOf(p) }
  })

  // The Projects page (spec 2026-12-18-several-projects): every Project, with its kind, folder, Conversation count and whether it is in use.
  const projectView = (p: { id: string; name: string; folder: string }, conversations: number) => ({ id: p.id, name: p.name, folder: p.folder, kind: projects.kindOf(p), conversations, inUse: p.id === projects.inUse })
  app.get('/api/projects', async () => (await listProjects(d.pool)).map((p) => projectView(p, p.conversations)))

  // "+ New Project": a folder inside the share, relative; the rules of MAGI_PROJECT_FOLDER (config.ts shareFolder) and no credential folder.
  const checkedShareFolder = (folder: unknown): { real: string } | { error: string } => {
    if (!d.shareDir) return { error: 'MAGI has no shared folder (MAGI_SHARE_DIR), so there is no folder to add as a Project' }
    if (typeof folder !== 'string' || folder.trim() === '') return { error: 'expected { folder: a path inside the shared folder, like my-repo or work/my-repo, name? }' }
    try {
      const real = shareFolder(d.shareDir, folder.trim(), 'The Project folder')
      const rel = relative(realpathSync(d.shareDir), real).split(sep).join('/')
      const why = deniedWhy(rel) ?? deniedWhy(folder.trim())
      if (why) return { error: `${folder.trim()} is in a credential folder (${why}): MAGI does not use it as a Project` }
      return { real }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  }
  app.get<{ Querystring: { path?: string } }>('/api/share/folders', async (req, reply) => {
    const path = (req.query?.path ?? '').trim()
    let dir: string
    if (path === '') {
      if (!d.shareDir) return reply.code(400).send({ error: 'MAGI has no shared folder (MAGI_SHARE_DIR)' })
      dir = realpathSync(d.shareDir)
    } else {
      const c = checkedShareFolder(path)
      if ('error' in c) return reply.code(400).send({ error: c.error })
      dir = c.real
    }
    // One level: each folder is listed only when MAGI may look at it (reachableKind: inside the share after links, not a credential one).
    const folders = readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.') && (e.isDirectory() || e.isSymbolicLink()))
      .map((e) => ({ name: e.name, path: path === '' ? e.name : `${path.replace(/\/+$/, '')}/${e.name}`, kind: reachableKind(join(dir, e.name), d.shareDir!) }))
      .filter((f): f is { name: string; path: string; kind: ProjectKind } => f.kind !== null)
      .sort((x, y) => x.name.localeCompare(y.name))
    return { path, folders }
  })

  app.post<{ Body: { folder?: unknown; name?: unknown } | undefined }>('/api/projects', async (req, reply) => {
    const { folder, name } = req.body ?? {}
    if (name !== undefined && (typeof name !== 'string' || name.trim().length > 100)) return reply.code(400).send({ error: 'name: expected text of at most 100 characters' })
    const c = checkedShareFolder(folder)
    if ('error' in c) return reply.code(400).send({ error: c.error })
    const p = await addProject(d.pool, c.real, (typeof name === 'string' && name.trim()) || projectName(c.real))
    if (!p) return reply.code(409).send({ error: `${String(folder).trim()} is a Project already` })
    await ops.record({ kind: 'conversation', outcome: 'ok', title: `Project added · ${p.name}`, by: 'user', details: [['Project', p.name], ['Folder', p.folder]] })
    return projectView(p, 0)
  })

  // "Open": MAGI is on that Project: its Conversations are listed and a new Conversation starts there. The Conversation open now keeps
  // running until another is opened (only opening a Conversation stops the Magi).
  app.post<{ Params: { id: string } }>('/api/projects/:id/open', async (req, reply) => {
    const p = await getProject(d.pool, req.params.id)
    if (!p) return reply.code(404).send({ error: 'unknown project' })
    const why = await projects.usable(p.id)
    if (why) return reply.code(409).send({ error: why })
    projects.use(p.id)
    return projectView(p, (await listProjects(d.pool)).find((x) => x.id === p.id)?.conversations ?? 0)
  })

  // "Remove": only a Project with no Conversations, and not the one in use; the row only, never the folder.
  app.delete<{ Params: { id: string } }>('/api/projects/:id', async (req, reply) => {
    const found = (await listProjects(d.pool)).find((x) => x.id === req.params.id)
    if (!found) return reply.code(404).send({ error: 'unknown project' })
    if (found.id === projects.inUse) return reply.code(409).send({ error: 'this is the Project in use: open another Project first' })
    if (found.conversations > 0) return reply.code(409).send({ error: `this Project has ${plural(found.conversations, 'conversation')}: delete ${found.conversations === 1 ? 'it' : 'them'} first; a Project with Conversations cannot be removed` })
    if (!(await removeProject(d.pool, found.id))) return reply.code(409).send({ error: 'this Project got a Conversation meanwhile: it was not removed' })
    await ops.record({ kind: 'conversation', outcome: 'ok', title: `Project removed · ${found.name}`, by: 'user', details: [['Project', found.name], ['Folder', found.folder], ['Folder untouched', 'yes']] })
    return reply.code(204).send()
  })

  // The Info page: only facts the server knows. No version (server/package.json has none), no paths, no environment. The database
  // line is a `select 1`; its error is not sent (it could name the host or the user).
  const startedAt = d.startedAt ?? new Date()
  app.get('/api/info', async () => {
    const p = await getProject(d.pool, projects.inUse)
    const database = await d.pool.query('select 1').then(() => true, () => false)
    return { startedAt: startedAt.toISOString(), uptimeSeconds: Math.floor((Date.now() - startedAt.getTime()) / 1000), project: p ? { name: p.name } : null, database }
  })

  // Spec 2026-12-08-ticket-to-conversation: the Ticket's requirements are read from the tracker before the Conversation exists.
  const ticketDeps = d.tickets
    ? { pool: d.pool, projectId: () => projects.inUse, connectors: d.tickets.store, trackerFor: d.tickets.trackerFor, store: d.store, ops, linked: (convId: string, text: string) => d.hub.ticketLinked(convId, text) }
    : null
  const linker = ticketDeps ? ticketLinker(ticketDeps) : null
  // Spec 2026-12-08-requirements-watcher: the notice of a changed Ticket (stored holds come back first), and the timer that reads it.
  const notices = ticketDeps
    ? ticketNotices({ pool: d.pool, store: d.store, ops, holds: d.hub.holds, review: (c, t) => d.hub.ticketReview(c, t), snapshotChanged: (c, t) => d.hub.ticketUpdated(c, t), canReview: (c) => d.hub.reviewRefusal(c) })
    : null
  if (notices) await notices.load()
  const watcher =
    notices && linker
      ? createWatcher({ list: () => watchedTickets(d.pool, projects.inUse), read: (ref) => linker.read(ref), observe: (c, t) => notices.observe(c, t), working: (c) => d.hub.isWorking(c) })
      : null
  if (watcher && d.watch) {
    watcher.start()
    app.addHook('onClose', async () => watcher.stop())
  }
  for (const answer of ['notify', 'ignore', 'confirm'] as const)
    app.post<{ Params: { id: string } }>(`/api/conversations/:id/ticket/${answer}`, async (req, reply) => {
      const { id } = req.params
      if (await refused(id, reply)) return reply
      if (!notices) return reply.code(400).send({ error: 'Tickets are not available' })
      const r = await notices[answer](id)
      return r ? reply.code(r.code).send({ error: r.error }) : { ok: true }
    })

  // `{ ticket: { source, key } }` (spec 2026-12-08): the new Conversation is linked to that Ticket and stays in standby; a tracker
  // read failure creates nothing and answers the tracker's error.
  app.post<{ Body: { ticket?: unknown; project?: unknown } | undefined }>('/api/conversations', async (req, reply) => {
    // Spec 2026-12-18-several-projects: the Project the user picked, else the Project in use.
    const wantedProject = req.body?.project
    if (wantedProject !== undefined && typeof wantedProject !== 'string') return reply.code(400).send({ error: 'expected { project?: a Project id, ticket? }' })
    const projectId = wantedProject ?? projects.inUse
    if (!(await getProject(d.pool, projectId))) return reply.code(404).send({ error: 'unknown project' })
    const unusable = await projects.usable(projectId)
    if (unusable) return reply.code(409).send({ error: unusable })
    const wanted = req.body?.ticket
    let ticket: Awaited<ReturnType<NonNullable<typeof linker>['read']>> | null = null
    if (wanted !== undefined) {
      if (!linker) return reply.code(400).send({ error: 'Tickets are not available' })
      try {
        ticket = await linker.read(ticketRef(wanted))
      } catch (err) {
        if (err instanceof LinkError) return reply.code(err.code).send({ error: err.message })
        throw err
      }
    }
    const { id } = await createConversation(d.pool, projectId)
    await ops.record({ kind: 'conversation', outcome: 'ok', title: 'Conversation created', by: 'user', details: [['Conversation', id]] })
    if (ticket) await linker!.link(id, ticket)
    return { id }
  })

  // The Conversation itself, with its Ticket (spec 2026-12-08): the home's tag and the Ticket panel's "Link to current conversation".
  app.get<{ Params: { id: string } }>('/api/conversations/:id', async (req, reply) => {
    const { id } = req.params
    if (await refused(id, reply)) return reply
    const conv = (await getConversation(d.pool, id))!
    const t = await ticketOf(d.pool, id)
    return { id, title: conv.title, status: conv.status, ticket: t ? { source: t.source, key: t.key, title: t.title, url: t.url } : null }
  })

  app.get<{ Params: { id: string } }>('/api/conversations/:id/events', async (req, reply) => {
    const { id } = req.params
    if (await refused(id, reply, true)) return reply
    reply.hijack()
    const res = reply.raw
    streams.set(res, req.magiSession)
    if (req.magiSession) endAtExpiry(res, req.magiSession)
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    // Subscribe before reading the history, then skip what was already sent: nothing is lost or doubled.
    let last = 0
    let replaying = true
    const early: StoredEvent[] = []
    const send = (e: StoredEvent) => {
      if (e.seq <= last) return
      res.write(frame(e))
      last = e.seq
    }
    const off = d.store.subscribe(id, (e) => (replaying ? early.push(e) : send(e)))
    // Service state changes (spec 2026-12-04-reachable-services §6): pushed live, never stored, so they carry no seq.
    const offService = d.hub.onService(id, (e) => void res.write(`data: ${JSON.stringify({ t: time(new Date().toISOString()), type: 'service', ...e })}\n\n`))
    req.raw.on('close', () => {
      off()
      offService()
      streams.delete(res)
    })
    try {
      await d.hub.open(id)
    } catch (err) {
      req.log.error(err)
    }
    for (const e of await d.store.list(id)) send(e)
    for (const e of early) send(e)
    replaying = false
  })

  app.post<{ Params: { id: string }; Body: { text?: unknown; to?: unknown; fileIds?: unknown; files?: unknown } }>('/api/conversations/:id/say', async (req, reply) => {
    const { id } = req.params
    if (await refused(id, reply, true)) return reply
    const conv = (await getConversation(d.pool, id))!
    const { text = '', to = 'all', fileIds = [], files = [] } = req.body ?? {}
    if (typeof text !== 'string' || !isTarget(to) || !isIds(fileIds))
      return reply.code(400).send({ error: 'expected { text: string, to: "all" | magus, fileIds: string[] }' })
    // Files are uploaded first (POST /files), then named here: the message carries their paths, never their bytes.
    if (!Array.isArray(files) || files.length) return reply.code(400).send({ error: 'files are uploaded first (POST /api/conversations/:id/files), then sent as fileIds' })
    let sent: SentFile[] = []
    if (fileIds.length) {
      const uploads = d.hub.uploads
      if (!uploads) return reply.code(400).send({ error: 'uploads are not available' })
      const found = await uploads.get(id, fileIds)
      if (found.length !== new Set(fileIds).size) return reply.code(400).send({ error: 'unknown file id for this conversation' })
      // A Magus-only file goes only to that Magus: never to all three, never to another Magus.
      const unreadable = found.filter((u) => u.scope !== 'shared' && u.scope !== to)
      if (unreadable.length)
        return reply.code(400).send({ error: `${unreadable.map((u) => `"${u.name}"`).join(', ')} can be read only by ${unreadable[0]!.scope.toUpperCase()}` })
      sent = found.map((u) => ({ name: u.name, size: u.size, path: uploads.pathFor(u) }))
    }
    if (!conv.title && text.trim()) await setTitle(d.pool, id, text.trim().slice(0, 60))
    // A question to an archived Conversation takes it back to the Active list: the work goes on there.
    if (conv.status === 'archived') await setStatus(d.pool, id, 'active')
    await (await d.hub.open(id)).say(text, to, sent)
    return reply.code(204).send()
  })

  for (const [op, status] of [['archive', 'archived'], ['unarchive', 'active']] as const) {
    app.post<{ Params: { id: string } }>(`/api/conversations/:id/${op}`, async (req, reply) => {
      const { id } = req.params
      if (await refused(id, reply)) return reply
      // fixes3, spec §4: Magi at work in the Conversation are interrupted first, whichever tab asked; a failed interrupt archives nothing.
      if (op === 'archive') {
        try {
          await d.hub.interruptForArchive(id)
        } catch (err) {
          req.log.error(err)
          return reply.code(500).send({ error: `the running turn could not be interrupted, so the Conversation was not archived: ${(err as Error).message}` })
        }
      }
      await setStatus(d.pool, id, status)
      const title = (await getConversation(d.pool, id))?.title
      await ops.record({ kind: 'conversation', outcome: 'ok', title: `Conversation ${op}d`, by: 'user', details: [['Conversation', id], ...(title ? [['Title', title] as [string, string]] : [])] })
      return reply.code(204).send()
    })
  }

  app.delete<{ Params: { id: string } }>('/api/conversations/:id', async (req, reply) => {
    const { id } = req.params
    const conv = await getConversation(d.pool, id)
    if (!conv) return reply.code(404).send({ error: 'unknown conversation' })
    const about: Array<[string, string]> = [['Conversation', id], ...(conv.title ? [['Title', conv.title] as [string, string]] : [])]
    try {
      await d.hub.deleteConversation(id)
    } catch (err) {
      req.log.error(err)
      await ops.record({ kind: 'conversation', outcome: 'failed', title: 'Conversation not deleted', by: 'user', details: [...about, ['Error', (err as Error).message]] })
      return reply.code(500).send({ error: `the Conversation could not be deleted: ${(err as Error).message}` })
    }
    await ops.record({ kind: 'conversation', outcome: 'ok', title: 'Conversation deleted', by: 'user', details: about })
    return reply.code(204).send()
  })

  app.delete<{ Params: { id: string; magus: string } }>('/api/conversations/:id/magi/:magus/private', async (req, reply) => {
    const { id, magus } = req.params
    if (!IDS.includes(magus as MagusId)) return reply.code(400).send({ error: 'unknown magus' })
    if (!(await known(id))) return reply.code(404).send({ error: 'unknown conversation' })
    const why = await d.hub.deletePrivate(id, magus as MagusId)
    const name = magus.toUpperCase()
    if (why) {
      await ops.record({ kind: 'conversation', outcome: 'warn', title: `Private data not deleted · ${name}`, by: 'user', details: [['Conversation', id], ['Magus', name], ['Why', why]] })
      return reply.code(409).send({ error: why })
    }
    await ops.record({ kind: 'conversation', outcome: 'ok', title: `Private data deleted · ${name}`, by: 'user', details: [['Conversation', id], ['Magus', name], ['Removed', 'its private turns, its own uploads and its saved session']] })
    return reply.code(204).send()
  })

  const uploads = d.hub.uploads
  if (uploads) {
    app.post<{ Params: { id: string }; Body: { name?: unknown; type?: unknown; data?: unknown; scope?: unknown } }>('/api/conversations/:id/files', async (req, reply) => {
      const { id } = req.params
      if (await refused(id, reply)) return reply
      const { name, type, data, scope = 'shared' } = req.body ?? {}
      if (typeof name !== 'string' || !name.trim() || name.length > 1000 || typeof type !== 'string' || typeof data !== 'string' || !SCOPES.includes(scope as Scope))
        return reply.code(400).send({ error: `expected { name: string, type: string, data: base64, scope: ${SCOPES.map((x) => `"${x}"`).join(' | ')} }` })
      const bytes = Buffer.from(data, 'base64')
      if (bytes.length > MAX_UPLOAD) return reply.code(413).send({ error: `the file is too large (${MAX_UPLOAD / 1024 / 1024} MB at most)` })
      return fileView(await uploads.save(id, scope as Scope, name, bytes), uploads)
    })

    app.get<{ Params: { id: string } }>('/api/conversations/:id/files', async (req, reply) => {
      const { id } = req.params
      if (!(await known(id))) return reply.code(404).send({ error: 'unknown conversation' })
      return (await uploads.list(id)).map((u) => fileView(u, uploads))
    })

    app.delete<{ Params: { id: string; fileId: string } }>('/api/conversations/:id/files/:fileId', async (req, reply) => {
      const { id, fileId } = req.params
      if (!(await known(id))) return reply.code(404).send({ error: 'unknown conversation' })
      if (!(await uploads.remove(id, fileId))) return reply.code(404).send({ error: 'unknown file' })
      return reply.code(204).send()
    })
  }

  // The services of a Conversation (spec 2026-12-04-reachable-services §6): the card's list, its buttons and the log.
  app.get<{ Params: { id: string } }>('/api/conversations/:id/services', async (req, reply) => {
    const { id } = req.params
    if (await refused(id, reply)) return reply
    return d.hub.services(id)
  })

  for (const op of ['stop', 'start', 'release'] as const)
    app.post<{ Params: { id: string; sid: string } }>(`/api/conversations/:id/services/:sid/${op}`, async (req, reply) => {
      const { id, sid } = req.params
      if (await refused(id, reply, op === 'start')) return reply
      // Read before the action: a release deletes the row.
      const row = await getService(d.pool, sid).catch(() => null)
      const r = await d.hub.serviceAction(id, sid, op)
      if (r === 'unknown') return reply.code(404).send({ error: 'unknown service' })
      if (r === 'magus') return reply.code(409).send({ error: "a Magus's own service runs in its clone: MAGI starts and stops only merged services (release frees its port)" })
      const about: Array<[string, string | number]> = [['Conversation', id], ...(row ? [['Service', row.name], ['Port', row.port]] as Array<[string, string | number]> : [])]
      const label = row?.name ?? sid
      // Task 5 review M4: a start the runner refuses before any spawn (an invalid declaration) is the request's fault, not MAGI's.
      if (typeof r === 'object') {
        await ops.record({ kind: 'service', outcome: 'failed', title: `Service start refused · ${label}`, by: 'user', details: [...about, ['Error', r.refused]] })
        return reply.code(400).send({ error: r.refused })
      }
      const done = { start: 'started', stop: 'stopped', release: 'removed' }[op]
      await ops.record({ kind: 'service', outcome: 'ok', title: `Service ${done} · ${label}`, by: 'user', details: about })
      return reply.code(204).send()
    })

  app.get<{ Params: { id: string; sid: string } }>('/api/conversations/:id/services/:sid/log', async (req, reply) => {
    if (await refused(req.params.id, reply)) return reply
    const lines = await d.hub.serviceLog(req.params.id, req.params.sid)
    if (!lines) return reply.code(404).send({ error: 'unknown service' })
    return { lines }
  })

  // S-07 "API": a plain-folder Conversation's merged changes, and Apply to folder with the merged sha the user saw.
  app.get<{ Params: { id: string } }>('/api/conversations/:id/folder-changes', async (req, reply) => {
    const { id } = req.params
    if (await refused(id, reply, true)) return reply
    return d.hub.folderChanges(id)
  })

  app.post<{ Params: { id: string }; Body: { sha?: unknown } }>('/api/conversations/:id/apply', async (req, reply) => {
    const { id } = req.params
    if (await refused(id, reply, true)) return reply
    const sha = req.body?.sha
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) return reply.code(400).send({ error: 'expected { sha: <the merged commit id> }' })
    let r: Awaited<ReturnType<Hub['applyFolder']>>
    const about: Array<[string, string]> = [['Conversation', id], ['Merged version', sha.slice(0, 12)]]
    try {
      r = await d.hub.applyFolder(id, sha)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      await ops.record({ kind: 'apply', outcome: 'failed', title: 'Apply to folder failed', by: 'user', details: [...about, ['Error', error]] })
      // Review m7: the page reads `error`; Fastify's own 500 would say only "Internal Server Error".
      return reply.code(500).send({ ok: false, conflicts: [], error })
    }
    if (r === 'git') return reply.code(409).send({ error: 'this Conversation works on a git Project: its result is the branch magi/<conversation>, nothing to apply' })
    if (r === 'held') return reply.code(409).send({ error: `${TICKET_HOLD}. Answer the Ticket notice above the console, then press Apply again.` })
    if (r === 'not-open') return reply.code(409).send({ error: 'another Conversation was opened while this Apply waited: nothing was written; press Apply again' })
    if (r.ok) await ops.record({ kind: 'apply', outcome: 'ok', title: `Applied to folder · ${plural(r.written, 'file')}`, by: 'user', details: [...about, ['Written', r.written]] })
    else if (r.stale) await ops.record({ kind: 'apply', outcome: 'warn', title: 'Apply to folder refused: the merged version changed', by: 'user', details: [...about, ['Written', 0]] })
    else if (r.error) await ops.record({ kind: 'apply', outcome: 'failed', title: 'Apply to folder failed', by: 'user', details: [...about, ['Error', r.error]] })
    else
      await ops.record({
        kind: 'apply',
        outcome: 'warn',
        title: `Apply to folder stopped · ${plural(r.conflicts.length, 'conflict')}`,
        by: 'user',
        details: [...about, ['Written', 0], ['Conflicts', r.conflicts.slice(0, 20).map((c) => `${c.path} (${c.why})`).join('; ') + (r.conflicts.length > 20 ? ` and ${r.conflicts.length - 20} more` : '')]],
      })
    return r
  })

  app.post<{ Params: { id: string }; Body: { ids?: unknown; as?: unknown; note?: unknown; auto?: unknown } }>(
    '/api/conversations/:id/approve',
    async (req, reply) => {
      const { id } = req.params
      if (await refused(id, reply, true)) return reply
      const { ids, as, note, auto } = req.body ?? {}
      if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string') || !RESOLUTIONS.includes(as as Resolution))
        return reply.code(400).send({ error: 'expected { ids: string[], as: "approved" | "denied" | "safer", note?, auto? }' })
      await (await d.hub.open(id)).approve(ids, as as Resolution, typeof note === 'string' ? note : undefined, auto === true)
      return reply.code(204).send()
    },
  )

  app.post<{ Params: { id: string }; Body: { on?: unknown } }>('/api/conversations/:id/auto', async (req, reply) => {
    const { id } = req.params
    if (await refused(id, reply, true)) return reply
    const on = req.body?.on
    if (typeof on !== 'boolean') return reply.code(400).send({ error: 'expected { on: boolean }' })
    await (await d.hub.open(id)).setAuto(on)
    return reply.code(204).send()
  })

  app.post<{ Params: { id: string }; Body: { magus?: unknown } }>('/api/conversations/:id/interrupt', async (req, reply) => {
    const { id } = req.params
    if (await refused(id, reply, true)) return reply
    const magus = req.body?.magus
    if (magus !== undefined && !IDS.includes(magus as MagusId)) return reply.code(400).send({ error: 'unknown magus' })
    await (await d.hub.open(id)).interrupt(magus as MagusId | undefined)
    return reply.code(204).send()
  })

  // Update 2026-12-19 (spec 2026-11-16-one-merged-version): "Retry merge" reruns only the merge and the publish of a turn that ended FAILED
  // because its merge failed. 409 with the reason when it does not apply (or something is running).
  app.post<{ Params: { id: string } }>('/api/conversations/:id/retry-merge', async (req, reply) => {
    const { id } = req.params
    if (await refused(id, reply, true)) return reply
    const r = await d.hub.retryMerge(id)
    return r.ok ? reply.code(204).send() : reply.code(409).send({ error: r.reason })
  })

  // The operations history (ticket 18): newest first, by pages; `before` is the `next` of the page before.
  app.get<{ Querystring: { kinds?: string; onlyProblems?: string; before?: string; limit?: string } }>('/api/operations', async (req, reply) => {
    const q = req.query ?? {}
    const kinds = q.kinds ? q.kinds.split(',').filter((k) => k !== '') : []
    const bad = kinds.find((k) => !OP_KINDS.includes(k as OpKind))
    if (bad !== undefined) return reply.code(400).send({ error: `unknown kind ${bad}: expected ${OP_KINDS.join(', ')}` })
    if (q.before !== undefined && !/^[1-9]\d{0,18}$/.test(q.before)) return reply.code(400).send({ error: 'before: expected the `next` of the previous page' })
    const limit = q.limit === undefined ? DEFAULT_LIMIT : /^\d{1,4}$/.test(q.limit) ? Number(q.limit) : NaN
    if (!(limit >= 1 && limit <= MAX_LIMIT)) return reply.code(400).send({ error: `limit: expected 1 to ${MAX_LIMIT}` })
    return listOperations(d.pool, { kinds: kinds as OpKind[], onlyProblems: q.onlyProblems === '1' || q.onlyProblems === 'true', ...(q.before !== undefined ? { before: q.before } : {}), limit })
  })

  if (d.connectors) registerConnectors(app, d.connectors, ops)
  const writes = d.tickets ? registerTickets(app, { ops, ...d.tickets, ...(watcher ? { changed: (source: Source, key: string) => watcher.checkTicket(source, key) } : {}) }) : null
  // Spec 2026-12-18-ticket-review-suggestion: after a publish, "ready for review"; the status changes only when the user presses Move.
  if (d.tickets && writes) {
    const review = ticketReview({ pool: d.pool, store: d.store, connectors: d.tickets.store, trackerFor: d.tickets.trackerFor, writes })
    d.hub.onPublished = async (convId, plain) => void (await review.suggest(convId, plain))
    app.get<{ Params: { id: string } }>('/api/conversations/:id/ticket/review', async (req, reply) => {
      if (await refused(req.params.id, reply)) return reply
      const r = await review.menu(req.params.id)
      return 'code' in r ? reply.code(r.code).send({ error: r.error }) : r
    })
    app.post<{ Params: { id: string }; Body: { status?: unknown } | undefined }>('/api/conversations/:id/ticket/review/move', async (req, reply) => {
      if (await refused(req.params.id, reply)) return reply
      const r = await review.move(req.params.id, req.body?.status)
      return r ? reply.code(r.code).send({ error: r.error }) : { ok: true }
    })
    app.post<{ Params: { id: string } }>('/api/conversations/:id/ticket/review/dismiss', async (req, reply) => {
      if (await refused(req.params.id, reply)) return reply
      const r = await review.dismiss(req.params.id)
      return r ? reply.code(r.code).send({ error: r.error }) : { ok: true }
    })
  }
  if (ticketDeps && linker) registerTicketConversations(app, ticketDeps, linker, refused)
  if (d.magiConfig) registerMagiConfig(app, d.magiConfig)
  if (d.mcps) registerMcps(app, { ops, ...d.mcps })
  if (d.agents) registerAgents(app, { ops, ...d.agents })
  // Last: the web files' catch-all (static.ts) matches only what no route above matches.
  if (d.webDir) registerStatic(app, d.webDir)

  return app
}

/** DNS rebinding: a hostile page can point its own name at 127.0.0.1; only loopback names may talk to MAGI (either listener). */
function loopbackOnly(app: FastifyInstance): void {
  app.addHook('onRequest', async (req, reply) => {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase()
    if (!LOOPBACK.has(host)) return reply.code(403).send({ error: 'forbidden host' })
  })
}

/**
 * MAGI's /mcp for the Magi, on its own listener (D-08): main.ts binds it to 127.0.0.1 on MAGI_MCP_PORT, never published, so the
 * container's firewall (docker/entrypoint.sh) can keep every Magus off the web port and its login. Only /mcp is served here; its
 * per-process token (mcp.ts) is the auth, as before.
 */
export async function buildMcpApp(d: Pick<AppDeps, 'hub'> & { connectors: ConnectorDeps }): Promise<FastifyInstance> {
  const app = Fastify({ bodyLimit: 1_048_576, logger: false })
  loopbackOnly(app)
  const c: ConnectorDeps = {
    declare: (ctx, args) => d.hub.declare(ctx, args),
    ...(d.hub.canRequestFiles ? { requestFile: (ctx, args) => d.hub.requestFile(ctx, args) } : {}),
    ...(d.hub.servicesOn ? { openPort: (ctx, args) => d.hub.openPort(ctx, args), declareService: (ctx, args) => d.hub.declareService(ctx, args), serviceBind: d.hub.serviceBind } : {}),
    ...d.connectors,
  }
  registerMcp(app, { tokens: c.tokens, grantsOf: async () => Object.fromEntries((await c.store.list()).map((v) => [v.kind, v.grants])), runner: c.runner, ext: c.ext, declare: c.declare, requestFile: c.requestFile, openPort: c.openPort, declareService: c.declareService, serviceBind: c.serviceBind })
  return app
}

/** Settings > Connectors. No response ever carries a secret: the store hands secrets only to the vendor clients. */
function registerConnectors(app: FastifyInstance, c: ConnectorDeps, ops: OpLog): void {

  const view = async (kind: Kind) => {
    const v = (await c.store.list()).find((x) => x.kind === kind)
    return v ? { kind, connected: true, usable: v.usable, account: v.account, grants: v.grants } : { kind, connected: false, usable: false, account: null, grants: OFF }
  }
  const kindOf = (k: string): Kind | null => (KINDS.includes(k as Kind) ? (k as Kind) : null)
  const connected = async (kind: Kind) => (await c.store.list()).some((x) => x.kind === kind)

  app.get('/api/connectors', async () => Promise.all(KINDS.map(view)))

  app.post<{ Params: { kind: string }; Body: Record<string, unknown> }>('/api/connectors/:kind', async (req, reply) => {
    const kind = kindOf(req.params.kind)
    if (!kind) return reply.code(404).send({ error: 'unknown connector' })
    const secret = secretFrom(kind, req.body ?? {})
    if (!secret) return reply.code(400).send({ error: `expected ${FIELDS[kind]}` })
    let account: Record<string, unknown>
    const name = CONNECTOR_NAME[kind]
    try {
      account = await c.makeClient(kind, secret).verify()
    } catch (err) {
      await ops.record({ kind: 'credential', outcome: 'failed', title: `Connector not added · ${name}`, by: 'user', details: [['Connector', name], ['Error', (err as Error).message]] })
      return reply.code(400).send({ error: (err as Error).message })
    }
    const was = await connected(kind)
    await c.store.save(kind, secret, account)
    await ops.record({ kind: 'credential', outcome: 'ok', title: `Connector ${was ? 'credentials replaced' : 'added'} · ${name}`, by: 'user', details: [['Connector', name]] })
    await c.changed?.()
    return view(kind)
  })

  app.post<{ Params: { kind: string } }>('/api/connectors/:kind/test', async (req, reply) => {
    const kind = kindOf(req.params.kind)
    if (!kind || !(await connected(kind))) return reply.code(404).send({ error: 'not connected' })
    const secret = await c.store.secret(kind)
    if (!secret) return reply.code(400).send({ error: 'the stored secret cannot be decrypted: connect again' })
    try {
      await c.store.setAccount(kind, await c.makeClient(kind, secret).verify())
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message })
    }
    return view(kind)
  })

  app.put<{ Params: { kind: string }; Body: Record<string, unknown> }>('/api/connectors/:kind/grants', async (req, reply) => {
    const kind = kindOf(req.params.kind)
    if (!kind || !(await connected(kind))) return reply.code(404).send({ error: 'not connected' })
    const b = req.body ?? {}
    if (!IDS.every((id) => GRANTS.includes(b[id] as Grant))) return reply.code(400).send({ error: 'expected { melchior, balthasar, casper }, each "off" | "read" | "write"' })
    await c.store.setGrants(kind, Object.fromEntries(IDS.map((id) => [id, b[id]])) as Grants)
    await c.changed?.()
    return reply.code(204).send()
  })

  app.delete<{ Params: { kind: string } }>('/api/connectors/:kind', async (req, reply) => {
    const kind = kindOf(req.params.kind)
    if (!kind) return reply.code(404).send({ error: 'unknown connector' })
    const was = await connected(kind)
    await c.store.remove(kind)
    if (was) await ops.record({ kind: 'credential', outcome: 'ok', title: `Connector removed · ${CONNECTOR_NAME[kind]}`, by: 'user', details: [['Connector', CONNECTOR_NAME[kind]]] })
    await c.changed?.()
    return reply.code(204).send()
  })
}

/** The shape errors of a PUT body, or the body as a MagiConfig. The text checks (JSON / TOML) are the store's. */
function magiConfigFrom(b: unknown): { ok: true; value: MagiConfig } | { ok: false; errors: string[] } {
  const errors: string[] = []
  const o = (b ?? {}) as Record<string, unknown>
  if (typeof o.general !== 'string') errors.push('general: expected a string')
  const magi = (typeof o.magi === 'object' && o.magi !== null ? o.magi : {}) as Record<string, unknown>
  for (const id of IDS) {
    const m = magi[id] as Record<string, unknown> | undefined
    if (!m || typeof m !== 'object') {
      errors.push(`${id}: missing`)
      continue
    }
    if (typeof m.agent !== 'string' || m.agent.trim() === '') errors.push(`${id} agent: ${NOT_INSTALLED_AGENT}`)
    // Empty = the agent's default model (Settings > Magi says so; an agent that lists no models, like Gemini, has only a text field).
    if (typeof m.model !== 'string') errors.push(`${id} model: expected a string`)
    if (typeof m.role !== 'string') errors.push(`${id} role: expected a string`)
    const adv = m.advanced as Record<string, unknown> | undefined
    if (!adv || typeof adv !== 'object' || !AGENT_KINDS.every((k) => typeof adv[k] === 'string'))
      errors.push(`${id} advanced: expected { ${AGENT_KINDS.join(', ')} }, each a string`)
  }
  // Spec 2026-12-09-synthesizer-any-agent: absent = the saved setting stays; null = none (Melchior's agent); else agent plus model.
  const sy = o.synthesizer as Record<string, unknown> | null | undefined
  if (sy !== undefined && sy !== null) {
    if (typeof sy !== 'object' || Array.isArray(sy)) errors.push('synthesizer: expected { agent, model } or null')
    else {
      if (typeof sy.agent !== 'string' || sy.agent.trim() === '') errors.push(`synthesizer agent: ${NOT_INSTALLED_AGENT}`)
      if (typeof sy.model !== 'string') errors.push('synthesizer model: expected a string')
    }
  }
  if (errors.length) return { ok: false, errors }
  const value: MagiConfig = {
    general: o.general as string,
    magi: Object.fromEntries(
      IDS.map((id) => {
        const m = magi[id] as { agent: AgentKind; model: string; role: string; advanced: Record<AgentKind, string> }
        return [id, { agent: m.agent, model: m.model, role: m.role, advanced: Object.fromEntries(AGENT_KINDS.map((k) => [k, m.advanced[k]])) as Record<AgentKind, string> }]
      }),
    ) as MagiConfig['magi'],
    ...(sy === undefined ? {} : { synthesizer: sy === null ? null : { agent: sy.agent as AgentKind, model: sy.model as string } }),
  }
  return { ok: true, value }
}

/** Settings > Magi. No response carries an API key: keys live only in the key files and the Magi's process env. */
function registerMagiConfig(app: FastifyInstance, c: MagiConfigDeps): void {
  app.get('/api/magi/config', async () => {
    const cfg = await c.store.get()
    // A stored text that no longer parses (edited by hand in the database) must not fail the page: it shows the text, an empty list and the error.
    const errors: string[] = []
    const ignored = Object.fromEntries(
      IDS.map((id) => [
        id,
        Object.fromEntries(
          AGENT_KINDS.map((k) => {
            try {
              return [k, ignoredKeys(MAGI_ENTRIES.find((e) => e.id === k)?.native ?? null, cfg.magi[id].advanced[k] ?? '')]
            } catch (err) {
              errors.push(`${id} ${k}: the saved text does not parse: ${(err as Error).message}`)
              return [k, []]
            }
          }),
        ),
      ]),
    ) as Record<MagusId, Record<AgentKind, string[]>>
    return { ...cfg, locked: c.locked, agents: await c.agents(), ignored, ...(errors.length ? { errors } : {}) }
  })

  app.put<{ Body: unknown }>('/api/magi/config', async (req, reply) => {
    const parsed = magiConfigFrom(req.body)
    if (!parsed.ok) return reply.code(400).send({ errors: parsed.errors })
    // A Magus may only be GIVEN an agent that can run now. One that already holds an unavailable agent keeps it (E3), so the other fields still save;
    // the runtime checks again before each start and reports that Magus then.
    // An id that is neither a MAGI entry nor installed is refused outright.
    const agents = await c.agents()
    const stored = await c.store.get()
    const off = IDS.flatMap((id) => {
      const kind = parsed.value.magi[id].agent
      if (stored.magi[id].agent === kind) return []
      const a = Object.hasOwn(agents, kind) ? agents[kind] : undefined
      if (!a) return [`${id} agent: ${NOT_INSTALLED_AGENT}`]
      return a.available ? [] : [`${id} agent: ${kind} is not available: ${a.why ?? 'unavailable'}`]
    })
    // The Synthesizer too may only be GIVEN an agent that can run now; one it already holds stays (as E3 for a Magus).
    const sy = parsed.value.synthesizer
    if (sy && sy.agent !== stored.synthesizer?.agent) {
      const a = Object.hasOwn(agents, sy.agent) ? agents[sy.agent] : undefined
      if (!a) off.push(`synthesizer agent: ${NOT_INSTALLED_AGENT}`)
      else if (!a.available) off.push(`synthesizer agent: ${sy.agent} is not available: ${a.why ?? 'unavailable'}`)
    }
    if (off.length) return reply.code(400).send({ errors: off })
    const r = await c.store.save(parsed.value)
    if (!r.ok) return reply.code(400).send({ errors: r.errors })
    await c.changed?.()
    return reply.code(204).send()
  })
}
