import { HELD_TOOL, Holds } from './runtime/hold.js'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Pool } from 'pg'
import type { AgentKind, AgentStart, MagusId, StartAgent } from './agents/types.js'
import { accessOf, type CallCtx, describeCall, TOOLS, toolsFor } from './connectors/tools.js'
import { DECLARE, DECLARE_SERVICE, type McpTokens, OPEN_PORT, REQUEST_FILE } from './mcp.js'
import type { ExtTool } from './mcps/client.js'
import { IDS } from './runtime/roles.js'
import type { Grants, Kind } from './store/connectors.js'
import { createRuntime, GONE, type MagusRunConfig, type Runtime, type StartNote } from './runtime/conversation.js'
import type { Synthesizer } from './runtime/synthesizer.js'
import type { Versions } from './runtime/versions.js'
import type { Workspace } from './runtime/workspace.js'
import type { EventStore, StoredEvent } from './store/events.js'
import { privateSeqs, saveSession, sessionCostsOf, sessionsOf } from './store/events.js'
import { deleteConversation, getConversation } from './store/conversations.js'
import { ticketHadOf, ticketOf, ticketText } from './store/conversationTickets.js'
import type { Uploads } from './runtime/uploads.js'
import type { Projects } from './runtime/projects.js'
import type { MagiConfigStore } from './store/magiConfig.js'
import { noOwnership, type Ownership } from './runtime/owner.js'
import { requestOutsideFile } from './runtime/outsideFile.js'
import { folderNoticeOf, inboxOf, removeTranscript, removeWorkspace, sourceOf } from './runtime/workspace.js'
import type { ApplyResult, FolderState } from './runtime/folderStore.js'
import { type ServiceRunner, type ServiceState, validCwd, validName } from './runtime/services.js'
import { branchOf, withPublishHook } from './runtime/versions.js'
import { noOps, type OpLog } from './store/operations.js'
import { dropReservation, dropReservations, getService, getServiceLog, lease, listServices, PoolFull, release, releaseAll, reserve, type ServiceDecl, type ServiceRow, setWanted, wantedMerged } from './store/services.js'

export interface HubDeps {
  pool: Pool
  /**
   * The Project in use and which Projects may run (runtime/projects.ts, spec 2026-12-18-several-projects). open() of a Conversation of
   * another Project switches to that Project: it refuses a Project that is not usable before it stops the open Conversation, and
   * makes the Conversation's Project the one in use once it is open. Absent (tests): no check, nothing switched.
   */
  projects?: Projects
  store: EventStore
  /** The start of each agent kind (agents/start.ts startFor). */
  startFor: (kind: AgentKind) => StartAgent
  /** A Magus's saved config, read live at every start of its turn (configFromStore). */
  configFor: (magus: MagusId) => Promise<MagusRunConfig>
  /** The API key per agent kind, read at each Magus start (config.ts readKeys: the page's key, else the key file); null = none. */
  keys: () => Record<AgentKind, string | null>
  /** Which agents can run now (config.ts agentsAvailable); the runtime refuses to start an unavailable one. Required: it fails closed. */
  available: () => Record<AgentKind, { available: boolean; why?: string }>
  dataDir: string
  /** Docker: locks each Magus's config folder when its files are written (runtime/owner.ts). */
  own?: Ownership
  synth: Synthesizer
  prepare: (convId: string) => Promise<Workspace>
  budgetUsd: string
  /** MAGI's MCP server for the Magi (Connectors). */
  mcp?: { url: string; tokens: McpTokens; grantsOf: () => Promise<Partial<Record<Kind, Grants>>> }
  /** External MCP servers: the hints of their tools, and which MCPs each Magus has on (Settings > MCPs). */
  ext?: { hintsOf(magus: MagusId, name: string): ExtTool['annotations'] | null | undefined; access(magus: MagusId): Promise<{ names: string[]; sig: string }> }
  /**
   * S-07 P18: a plain-folder Conversation's merged changes, read without opening it (runtime/workspace.ts folderStateOf); null = a git
   * Conversation. Absent: every Conversation is a git one.
   */
  folderState?: (convId: string) => Promise<FolderState | null>
  /**
   * Each Conversation's versions (spec 2026-11-16-one-merged-version); absent = no merged version. Async: the repository it reads is its
   * Conversation's own Project's (spec 2026-12-18-several-projects).
   */
  versionsFor?: (convId: string, ws: Workspace) => Versions | Promise<Versions>
  /** The external MCPs' secret values, redacted from stored events with the keys (ruling R1). */
  secrets?: () => string[]
  /** The user's shared host folder (config.ts shareDir): a Magus may ask for one file there (spec 2026-12-02 §7). Absent = no such tool. */
  shareDir?: string | null
  /** Uploaded files (runtime/uploads.ts): each Magus may read the shared folder and its own. Absent = no uploads. */
  uploads?: Uploads
  /** Removes a Conversation's work folder (runtime/workspace.ts removeWorkspace); default: as MAGI only (tests, the Mac). */
  removeWork?: (convId: string) => Promise<void>
  /** Removes a saved session's transcript from a Magus's config folder (S-63, runtime/workspace.ts); default: as MAGI only. */
  removeTranscript?: (magus: MagusId, cfgDir: string, sessionId: string) => Promise<void>
  /**
   * The services the Magi build (spec 2026-12-04-reachable-services): the port pool (config.servicePorts), the host written in text
   * addresses (config.serviceHost) and the runner that runs the merged services and probes every leased port. Absent = no pool: no
   * service tools, no service routes' content. `bind` (ruling S15, main.ts): the address a service listens on, as the rules and the
   * tool answers say it: 0.0.0.0 in the container, else (the default) 127.0.0.1.
   */
  services?: { ports: { first: number; last: number }; host: string; bind?: string; runner: Pick<ServiceRunner, 'watch' | 'start' | 'stop' | 'clean' | 'state' | 'log' | 'on' | 'forget' | 'busy' | 'source'> }
  /**
   * S-26: the service runner, passed whatever the pool setting: a Conversation deleted after the pool was switched off still has its
   * folder under /data/services removed.
   */
  serviceRunner?: Pick<ServiceRunner, 'clean'>
  /** The operations history (ticket 18): services published by a Magus or a merge, and runs that failed. Default: none. */
  ops?: OpLog
}

/** A service as the routes and the card show it (spec §6). */
export interface ServiceView {
  id: string
  owner: ServiceRow['owner']
  name: string
  kind: ServiceRow['kind']
  path: string
  port: number
  state: ServiceState
}

/** Task 5 review M5: how long a publish waits for the merged services' starts before the reply goes on. */
const PUBLISH_START_CAP = 5_000

/**
 * The refusal of magi_open_port in a three-Magi turn (spec 2026-12-04-reachable-services §4; update 2026-12-11: the other Magi do not
 * insist, so it says the service is declared and started by MAGI, and to stop trying other ways).
 */
const OPEN_PORT_THREE = [
  'In a three-Magi turn the merged result is served by MAGI, not by you.',
  'If the service is not declared yet, declare it with magi_declare_service (name, cwd, command).',
  'MAGI starts it itself: after the publish when files changed (for a single changer, after the vote passes), or, when no Magus changed a file, as soon as all answers are in; the reply gives its link once it runs.',
  'Stop trying other ways to open a port or to start it, and never give its address as live.',
].join(' ')

/** Update 2026-12-11 (no dead links): a declared address is never given as live by a Magus. */
const notLive = (address: string) => `Its address will be ${address} once MAGI reports it running; it is not live yet: never give it as live.`

/**
 * The MAGI tools pre-allowed in the agent: the Connector tools of the Magus's Grant, magi_declare (it never raises a card), with a
 * shared folder, magi_request_file (MAGI shows its own card, so the agent's would be a second one), and with a service port pool,
 * magi_open_port and magi_declare_service (they lease a port and store a declaration; nothing runs from the call). External MCP tools never are (spec goal 5).
 */
const allowedOf = (grants: Partial<Record<Kind, Grants>>, magus: MagusId, files = false, services = false): string[] => [
  `mcp__magi__${DECLARE}`,
  ...(files ? [`mcp__magi__${REQUEST_FILE}`] : []),
  ...(services ? [`mcp__magi__${OPEN_PORT}`, `mcp__magi__${DECLARE_SERVICE}`] : []),
  ...toolsFor(grants, magus).map((t) => `mcp__magi__${t.name}`),
]

/** The address the user opens, in text: `http://<host>:<port><path>` for http, `<host>:<port>` for tcp (spec §3). */
const addressOf = (host: string, row: Pick<ServiceRow, 'kind' | 'port' | 'path'>) => (row.kind === 'http' ? `http://${host}:${row.port}${row.path}` : `${host}:${row.port}`)

/** The name, kind and path of a service tool call, checked: the path starts with `/` (or is empty); or why the call is refused. */
function serviceInput(args: Record<string, unknown>): { name: string; kind: 'http' | 'tcp'; path: string } | string {
  const name = args.name
  if (typeof name !== 'string' || !validName(name)) return 'name must be a plain name: letters, digits, `.`, `_`, `-`, starting with a letter or digit'
  const kind = args.kind ?? 'http'
  if (kind !== 'http' && kind !== 'tcp') return 'kind must be `http` or `tcp`'
  const raw = args.path ?? ''
  if (typeof raw !== 'string' || raw.length > 200 || /[\s\\\0-\x1f\x7f]/.test(raw)) return 'path must be a URL path such as `/app`, without spaces'
  if (raw.includes('://')) return 'path must be a URL path such as `/app`, not a full address'
  const path = raw && !raw.startsWith('/') ? `/${raw}` : raw
  return { name, kind, path }
}

/** A Magus's start config from the saved Magus configuration: its agent, model, the general and role texts, and the advanced text of its agent. */
export function configFromStore(store: Pick<MagiConfigStore, 'get'>): (magus: MagusId) => Promise<MagusRunConfig> {
  return async (magus) => {
    const c = await store.get()
    const m = c.magi[magus]
    return { kind: m.agent, model: m.model, files: { general: c.general, role: m.role, advanced: m.advanced[m.agent] ?? '' } }
  }
}

/** Every message in the stored history, to one Magus or to all: the turn number of the last one (spec 2026-11-17-auto-mode). */
export function turnsOf(events: StoredEvent[]): number {
  return events.filter((e) => e.type === 'user').length
}

/** fixes3: the Magi a stored message went to (a message to all names all three): a Magus not named has had no turn here. */
export function magiWithTurns(events: StoredEvent[]): MagusId[] {
  const to = new Set(events.filter((e) => e.type === 'user').map((e) => e.to))
  return to.has('all') ? [...IDS] : IDS.filter((id) => to.has(id))
}

/** The turn of the last stored merge into magi/<conv> (a merge-done event), counted as turnsOf counts them; 0 = none (R1). */
export function lastMergeOf(events: StoredEvent[]): number {
  let n = 0
  let last = 0
  for (const e of events) {
    if (e.type === 'user') n++
    else if (e.type === 'merge-done') last = n
  }
  return last
}

/**
 * Update 2026-12-19 (spec 2026-11-16-one-merged-version): whether "Retry merge" applies, from the stored history alone. It does when the
 * last operation was a message to all three that ended FAILED because its merge failed (`merge-failed`, then `verdict` ok=false; a
 * retried merge that failed again counts too) and it is over. The answer carries what the rerun needs: that message's text and the
 * integrator the merge had (a failed retry names the one it used).
 */
export function mergeRetryOf(events: StoredEvent[]): { ok: true; question: string; integrator?: MagusId } | { ok: false; reason: string } {
  const start = events.findLastIndex((e) => e.type === 'user' || e.type === 'ticket-review')
  if (start < 0) return { ok: false, reason: 'there is no turn to retry' }
  const first = events[start]!
  if (first.type !== 'user' || first.to !== 'all') return { ok: false, reason: 'only the last turn, when it was a message to all three, can be retried' }
  const turn = events.slice(start + 1)
  // Over: the turn's own end, and after a retry's start its own end again (a retry runs as an operation of its own).
  if (turn.findLastIndex((e) => e.type === 'turn-end') < turn.findLastIndex((e) => e.type === 'merge-retry') || !turn.some((e) => e.type === 'turn-end')) return { ok: false, reason: 'a turn is running: wait for it to end' }
  let failed = false
  let verdict: boolean | null = null
  let integrator: MagusId | undefined
  for (const e of turn) {
    if (e.type === 'merge-failed') failed = true
    else if (e.type === 'merge-start' || e.type === 'merge-done') failed = false
    else if (e.type === 'merge-retry') {
      failed = false
      verdict = null
    } else if (e.type === 'verdict') verdict = e.ok === true
    if ((e.type === 'merge-scores' || e.type === 'merge-retry') && IDS.includes(e.integrator as MagusId)) integrator = e.integrator as MagusId
  }
  if (!failed || verdict !== false) return { ok: false, reason: 'the last turn did not end because its merge failed' }
  return { ok: true, question: String(first.text ?? ''), ...(integrator ? { integrator } : {}) }
}

/** S-11: the last model each Magus reported ('agent' lines with a model), with its agent kind. */
export function modelsOf(events: StoredEvent[]): Partial<Record<MagusId, { kind: string; model: string }>> {
  const out: Partial<Record<MagusId, { kind: string; model: string }>> = {}
  for (const e of events)
    if (e.type === 'agent' && IDS.includes(e.magus as MagusId) && typeof e.kind === 'string' && typeof e.model === 'string' && e.model)
      out[e.magus as MagusId] = { kind: e.kind, model: e.model }
  return out
}

/** S-04: the start notes already stored ({type:'system', note, about, kind}), so the runtime shows each once per Conversation. */
export function notesOf(events: StoredEvent[]): Array<{ magus: MagusId; kind: string; note: StartNote }> {
  const notes: StartNote[] = ['instructions-as-message', 'session-lost']
  return events
    .filter((e) => e.type === 'system' && notes.includes(e.note as StartNote) && IDS.includes(e.about as MagusId) && typeof e.kind === 'string')
    .map((e) => ({ magus: e.about as MagusId, kind: e.kind as string, note: e.note as StartNote }))
}

/** The Conversation's AUTO switch as last stored; on when it was never changed (spec 2026-11-17-auto-mode). */
export function autoOf(events: StoredEvent[]): boolean {
  const last = events.findLast((e) => e.type === 'auto')
  return last ? last.on !== false : true
}

/** What the stored history says about a turn MAGI was in the middle of when it stopped. */
export function leftOpen(events: StoredEvent[]): { unfinished: boolean; pendingApprovalIds: string[] } {
  // A Ticket review (spec 2026-12-08-requirements-watcher) starts an operation as a user message does.
  const lastUser = events.findLastIndex((e) => e.type === 'user' || e.type === 'ticket-review')
  const lastEnd = events.findLastIndex((e) => e.type === 'turn-end')
  const closed = new Set(events.filter((e) => e.type === 'approval-done' || e.type === 'approval-gone').map((e) => String(e.id)))
  const pendingApprovalIds = events.filter((e) => e.type === 'approval' && !closed.has(String(e.id))).map((e) => String(e.id))
  return { unfinished: lastUser > lastEnd, pendingApprovalIds }
}

/**
 * Holds at most one live Conversation runtime: three Magus processes cost 1–1.5 GB (ticket 03).
 * Opening another Conversation stops the current one's processes; they resume later with --resume.
 */
/** The start line of a plain-folder Conversation (S-07 "What the user sees"). */
export const FOLDER_START = 'MAGI keeps the versions of this folder; your folder is changed only when you press Apply.'

/** The open Conversation: its runtime, MAGI tokens, versions and (spec 2026-12-08) its linked Ticket's text, undefined until read. */
type Entry = { convId: string; runtime: Promise<Runtime>; tokens?: Partial<Record<MagusId, string>>; versions?: Versions; ticket?: string | null; rt?: Runtime }

export class Hub {
  private current: Entry | null = null
  /** Conversations being deleted: they are not opened again meanwhile. */
  private deleting = new Set<string>()
  /** The Conversation of each service the runner was told about: its `change` goes to that Conversation's stream. */
  private serviceConv = new Map<string, string>()
  /** `service` events per Conversation ({ id, state }), pushed live to its stream, never stored. */
  private serviceEvents = new EventEmitter()

  private readonly ops: OpLog
  /** Spec 2026-12-08-requirements-watcher: per Conversation, whether a Ticket notice waits (set by tickets/notices.ts). */
  readonly holds = new Holds()
  /**
   * Spec 2026-12-18-ticket-review-suggestion: a merged version was published in `convId` (`plain`: a folder without git, MAGI's own
   * version store). Set by http.ts; it never delays or fails the publish.
   */
  onPublished?: (convId: string, plain: boolean) => Promise<void>

  constructor(private d: HubDeps) {
    this.ops = d.ops ?? noOps
    this.serviceEvents.setMaxListeners(0)
    d.services?.runner.on('change', (id, state) => {
      const conv = this.serviceConv.get(id)
      if (conv) this.serviceEvents.emit(conv, { id, state })
      if (conv && state === 'failed') void this.serviceFailed(conv, id)
      // Update 2026-12-18: a service that failed is not started again with MAGI.
      if (state === 'failed') void setWanted(this.d.pool, id, false).catch((e) => console.error(`service ${id}: restart flag not cleared: ${e instanceof Error ? e.message : String(e)}`))
    })
  }

  /** A run MAGI started ended in `failed` (its export or command failed, or it exited early): one operations row, with its log's tail. */
  private async serviceFailed(convId: string, id: string): Promise<void> {
    const row = await getService(this.d.pool, id).catch(() => null)
    const tail = this.d.services?.runner.log(id).slice(-3).join(' | ') ?? ''
    await this.ops.record({
      kind: 'service',
      outcome: 'failed',
      title: `Service failed · ${row?.name ?? id}`,
      by: 'system',
      details: [['Conversation', convId], ...(row ? ([['Service', row.name], ['Port', row.port]] as Array<[string, string | number]>) : []), ...(tail ? ([['Last output', tail]] as Array<[string, string]>) : [])],
    })
  }

  /** Calls `fn` with `{ id, state }` whenever a service of the Conversation changes state; returns the unsubscribe. */
  onService(convId: string, fn: (e: { id: string; state: ServiceState }) => void): () => void {
    this.serviceEvents.on(convId, fn)
    return () => void this.serviceEvents.off(convId, fn)
  }

  open(convId: string): Promise<Runtime> {
    if (this.deleting.has(convId)) return Promise.reject(new Error('this Conversation is being deleted'))
    if (this.current?.convId === convId) return this.current.runtime
    const projects = this.d.projects
    if (!projects) return this.openNow(convId)
    // Spec 2026-12-18-several-projects: the Conversation's Project must be usable before anything is stopped; the check runs before the
    // entry is set (I2, mini-wave n1), so a refused Conversation is never `current`, not even briefly (an open started meanwhile would
    // take it as the one to stop, and the one really open would keep running).
    return this.projectRefusal(convId, projects).then((r) => {
      if (typeof r === 'string') throw new Error(r)
      // The Conversation's Project is the one MAGI runs on now.
      projects.use(r.projectId)
      return this.openChecked(convId)
    })
  }

  /** open() after the Project check: the same early answers again (they may have changed while the check waited). */
  private openChecked(convId: string): Promise<Runtime> {
    if (this.deleting.has(convId)) return Promise.reject(new Error('this Conversation is being deleted'))
    if (this.current?.convId === convId) return this.current.runtime
    return this.openNow(convId)
  }

  private openNow(convId: string): Promise<Runtime> {
    const previous = this.current?.runtime
    const prevId = this.current?.convId
    const entry: Entry = { convId, runtime: Promise.resolve(null as never) }
    const runtime = (async () => {
      if (previous) await (await previous.catch(() => null))?.stop()
      if (prevId) this.d.mcp?.tokens.revoke(prevId)
      // Spec §6, ruling S8: merged services keep running; the one-Magus ones went with their agents.
      if (prevId) await this.magusServicesGone(prevId).catch(() => {})
      const events = await this.d.store.list(convId)
      const workspace = await this.d.prepare(convId)
      await this.folderStart(convId, events)
      const uploads = this.d.uploads
      if (uploads) await uploads.prepare(convId)
      // A link made while this open ran already set it (ticketLinked): that one is kept.
      const linked = await ticketOf(this.d.pool, convId)
      if (entry.ticket === undefined) entry.ticket = linked ? ticketText(linked) : null
      const rt = createRuntime({
        convId,
        emit: async (ev) => void (await this.d.store.append(convId, ev)),
        startFor: this.d.startFor,
        configFor: this.d.configFor,
        keys: this.d.keys,
        available: this.d.available,
        dataDir: this.d.dataDir,
        ...(this.d.own ? { own: this.d.own } : {}),
        synth: this.d.synth,
        workspace,
        sessions: await sessionsOf(this.d.pool, convId),
        costs: await sessionCostsOf(this.d.pool, convId),
        saveSession: (magus, id, cost) => saveSession(this.d.pool, convId, magus, id, cost),
        budgetUsd: this.d.budgetUsd,
        ...leftOpen(events),
        ...((entry.versions = await this.hooked(convId, workspace)) ? { versions: entry.versions } : {}),
        turnNo: turnsOf(events),
        lastMerge: lastMergeOf(events),
        notesShown: notesOf(events),
        withTurns: magiWithTurns(events),
        ticket: () => entry.ticket ?? null,
        hold: { held: () => this.holds.state(convId) !== null, wait: () => this.holds.wait(convId), drop: (why: string) => this.holds.drop(convId, why) },
        ticketHad: ticketHadOf(events),
        lastModels: modelsOf(events),
        auto: autoOf(events),
        mcp: await this.mcpFor(convId, entry),
        extHints: (magus, name) => this.extToolHints(magus, name),
        ...(this.d.secrets ? { secrets: this.d.secrets } : {}),
        ...(this.d.services
          ? {
              servicePorts: { ...this.d.services.ports, bind: this.serviceBind },
              services: {
                publish: (decls: ServiceDecl[]) => this.publishServices(convId, decls),
                serve: (decls: ServiceDecl[]) => this.serveServices(convId, decls),
                list: (pending: ServiceDecl[]) => this.synthServices(convId, pending),
                drop: () => dropReservations(this.d.pool, convId),
                agentGone: (magus: MagusId) => void this.magusServicesGone(convId, magus).catch(() => {}),
              },
            }
          : {}),
        ...(uploads ? { readDirs: Object.fromEntries(IDS.map((id) => [id, uploads.readDirs(convId, id)])) } : {}),
      })
      // The Magi start asynchronously (their config is read first): the runtime is handed out once they did.
      await rt.flush()
      entry.rt = rt
      return rt
    })()
    entry.runtime = runtime
    this.current = entry
    runtime.catch(() => {
      if (this.current?.runtime === runtime) this.current = null
    })
    return runtime
  }

  /** The Conversation's versions, told to `onPublished` after each publish of the merged version. */
  private async hooked(convId: string, ws: Workspace): Promise<Versions | undefined> {
    const v = await this.d.versionsFor?.(convId, ws)
    return v && withPublishHook(v, () => this.onPublished?.(convId, !!v.folder), (e) => console.error(`[review suggestion] ${convId}: ${e instanceof Error ? e.message : String(e)}`))
  }

  /** A Ticket was linked to `convId` (spec 2026-12-08): if it is the open one, its Magi take the snapshot at their next prompt. */
  ticketLinked(convId: string, text: string): void {
    if (this.current?.convId === convId) this.current.ticket = text
  }

  /** Spec 2026-12-08-requirements-watcher, "Confirm update": the new snapshot's text, which each Magus of the open runtime gets again. */
  ticketUpdated(convId: string, text: string): void {
    if (this.current?.convId !== convId) return
    this.current.ticket = text
    this.current.rt?.ticketUpdated()
  }

  /** Spec 2026-12-08-requirements-watcher: whether a Magus is at work in `convId` now (the watcher checks it every 2 minutes then). */
  isWorking(convId: string): boolean {
    return this.current?.convId === convId && !!this.current.rt?.working()
  }

  /** Spec 2026-12-08-requirements-watcher: the immediate refusal of a Magus's Connector write or magi_open_port while a notice waits. */
  heldRefusal(convId: string): string | null {
    return this.holds.state(convId) ? HELD_TOOL : null
  }

  /**
   * Why "Notify the Magi" may not run for `convId` now, or null. Another Conversation is open: refused (409), so Notify never stops
   * it; the notice stays pending and the user opens this Conversation first. Nothing open: Notify opens this one.
   */
  reviewRefusal(convId: string): string | null {
    if (!this.current || this.current.convId === convId) return null
    return 'another Conversation is open: open this Conversation first, then press Notify the Magi (only the open Conversation runs its Magi)'
  }

  /** "Notify the Magi": the Conversation is opened if none is, its Magi at work are interrupted, and the review goes to all three. */
  async ticketReview(convId: string, text: string): Promise<void> {
    const why = this.reviewRefusal(convId)
    if (why) throw new Error(why)
    const runtime = await this.open(convId)
    await runtime.review(text)
  }

  /** Why `convId` may not be opened (unknown, or its Project is not usable, runtime/projects.ts), else its Project's id. */
  private async projectRefusal(convId: string, projects: Projects): Promise<string | { projectId: string }> {
    const conv = await getConversation(this.d.pool, convId)
    if (!conv) return 'unknown conversation'
    return (await projects.usable(conv.projectId)) ?? { projectId: conv.projectId }
  }

  async stop(): Promise<void> {
    const cur = this.current
    this.current = null
    if (cur) await (await cur.runtime.catch(() => null))?.stop()
    if (cur) this.d.mcp?.tokens.revoke(cur.convId)
    if (cur) await this.magusServicesGone(cur.convId).catch(() => {})
  }

  /** The Project in use and the usable Projects (http.ts shares it), when the Hub was given one. */
  get projects(): Projects | undefined {
    return this.d.projects
  }

  get uploads(): Uploads | undefined {
    return this.d.uploads
  }

  /**
   * Deletes a whole Conversation (spec decision 12): its agents stop first (each stop reaps that Magus's processes), then its work
   * folder, its uploads folder and its rows (events, sessions, uploads) go. A folder that cannot be removed fails the delete before
   * the rows are touched, so it can be tried again.
   */
  async deleteConversation(convId: string): Promise<void> {
    this.deleting.add(convId)
    try {
      if (this.current?.convId === convId) await this.stop()
      // Spec §6: its services stop, its folder under /data/services goes (as runner), then its leases.
      const s = this.d.services
      if (s) {
        const rows = await listServices(this.d.pool, convId)
        for (const row of rows) await this.runner(row, () => s.runner.stop(row.id))
        await s.runner.clean(convId)
        await releaseAll(this.d.pool, convId)
        for (const row of rows) {
          this.serviceConv.delete(row.id)
          s.runner.forget(row.id)
        }
      } else await this.d.serviceRunner?.clean(convId)
      await (this.d.removeWork ?? ((id: string) => removeWorkspace(this.d.dataDir, id)))(convId)
      await deleteConversation(this.d.pool, convId, this.d.dataDir)
    } finally {
      this.deleting.delete(convId)
    }
  }

  /**
   * fixes3, spec §4 (Archive): before a Conversation is archived, a turn running in it is interrupted exactly as POST /interrupt does
   * (every Magus at work). Only the open Conversation can have one: another is never opened for this. Throws when the interrupt fails.
   */
  async interruptForArchive(convId: string): Promise<void> {
    const cur = this.current
    if (cur?.convId !== convId) return
    // A runtime that failed to open runs nothing.
    const runtime = await cur.runtime.catch(() => null)
    if (runtime?.working()) await runtime.interrupt()
  }

  /**
   * Update 2026-12-19: "Retry merge". The stored history decides first whether it applies (mergeRetryOf), before any Conversation is
   * opened or stopped; then the Conversation is opened as a message would open it and the runtime reruns only the merge and the publish.
   */
  async retryMerge(convId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const r = mergeRetryOf(await this.d.store.list(convId))
    if (!r.ok) return r
    return (await this.open(convId)).retryMerge(r.question, r.integrator)
  }

  /**
   * Deletes one Magus's private exchange (spec decision 12, ruling 4): the turns addressed to it alone with its replies, its Magus-only
   * uploads, and its saved agent session, so its next turn opens a new session. Returns why it cannot be done now, or null when done.
   */
  async deletePrivate(convId: string, magus: MagusId): Promise<string | null> {
    if (this.deleting.has(convId)) return 'this Conversation is being deleted.'
    // S-60: the session saved before the forget; one saved while the Magus is being forgotten is its fresh one, and stays.
    const old = (await sessionsOf(this.d.pool, convId))[magus]
    const cur = this.current
    if (cur?.convId === convId) {
      const runtime = await cur.runtime.catch(() => null)
      if (runtime && !(await runtime.forget(magus)))
        return `${magus.toUpperCase()} is in a running or queued turn: interrupt it or wait for the turn to end, then delete.`
    }
    if (old !== undefined) {
      // S-63: the agent's own transcript of that session (readable to the Magus) goes too, before any row, so a failure can be retried.
      const cfg = join(this.d.dataDir, 'work', convId, `cfg-${magus}`)
      try {
        if (existsSync(cfg)) await (this.d.removeTranscript ?? (async (_m: MagusId, dir: string, id: string) => removeTranscript(dir, id)))(magus, cfg, old)
      } catch (e) {
        return `${magus.toUpperCase()}'s saved transcript could not be removed (${e instanceof Error ? e.message : String(e)}); try again.`
      }
      await this.d.pool.query('delete from native_sessions where conversation_id = $1 and magus = $2 and session_id = $3', [convId, magus, old])
    }
    await this.d.store.remove(convId, privateSeqs(await this.d.store.list(convId), magus))
    await this.d.uploads?.removeScope(convId, magus)
    await this.d.store.append(convId, { type: 'system', text: `${magus.toUpperCase()}: private exchange deleted; its next turn starts a new session.` })
    return null
  }

  /** A delete call from a Magus: the open Conversation shows a MAGI card and waits for the user. */
  async confirm(ctx: CallCtx, name: string, args: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
    const tool = TOOLS.find((t) => t.name === name)
    const cur = this.current
    if (!tool || !cur || cur.convId !== ctx.conversationId) return { ok: false, message: 'This Conversation is not open, so the user cannot be asked.' }
    const runtime = await cur.runtime.catch(() => null)
    if (!runtime) return { ok: false, message: 'This Conversation is not running, so the user cannot be asked.' }
    return runtime.confirm(ctx.magus, describeCall(tool, args), `mcp__magi__${name}`, args)
  }

  /** Whether the Magus declared a danger for this Connector call (it then asks through confirm, even for a pre-allowed read or write). */
  async dangerDeclared(ctx: CallCtx, name: string, args: Record<string, unknown>): Promise<boolean> {
    const cur = this.current
    if (!cur || cur.convId !== ctx.conversationId) return false
    const runtime = await cur.runtime.catch(() => null)
    return runtime?.dangerFor(ctx.magus, `mcp__magi__${name}`, args) ?? false
  }

  /** A `magi_declare` call from a Magus: stored in its open Conversation, bound to its next matching call (spec goal 5). */
  async declare(ctx: CallCtx, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
    const cur = this.current
    if (!cur || cur.convId !== ctx.conversationId) return { ok: false, text: 'Not stored: this Conversation is not open.' }
    const runtime = await cur.runtime.catch(() => null)
    if (!runtime || this.current !== cur) return { ok: false, text: 'Not stored: this Conversation is not running.' }
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
    const text = runtime.declare(ctx.magus, { call: str(args.call) ?? '', danger: str(args.danger), rule: str(args.rule) })
    return { ok: text.startsWith('Stored'), text }
  }

  /** Whether a Magus can ask for a file of the shared host folder (one is set). */
  get canRequestFiles(): boolean {
    return !!this.d.shareDir
  }

  /**
   * A `magi_request_file` call from a Magus (spec 2026-12-02-docker-runtime §7): a credential or a path outside the shared folder is
   * refused with no card; otherwise the open Conversation shows a MAGI card that always asks (a quoted rule never skips it), and an
   * approved file is copied into that Magus's inbox.
   */
  async requestFile(ctx: CallCtx, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
    const cur = this.current
    const runtime = cur && cur.convId === ctx.conversationId ? await cur.runtime.catch(() => null) : null
    if (!runtime) return { ok: false, text: 'refused: this Conversation is not open, so the user cannot be asked' }
    return requestOutsideFile(
      {
        shareDir: this.d.shareDir ?? null,
        inbox: inboxOf(this.d.dataDir, ctx.conversationId, ctx.magus),
        own: this.d.own ?? noOwnership,
        magus: ctx.magus,
        ask: async (card) => {
          if (this.current !== cur) return 'gone'
          const r = await runtime.confirm(ctx.magus, { ...card, alwaysAsk: true }, `mcp__magi__${REQUEST_FILE}`, args)
          // S-57: a card dropped unanswered (the Conversation switched or stopped) is not the user's refusal.
          if (!r.ok && (r.message === GONE || this.current !== cur)) return 'gone'
          return r.ok
        },
      },
      args,
    )
  }

  /** Whether MAGI has a service port pool: the service tools are served and pre-allowed. */
  get servicesOn(): boolean {
    return !!this.d.services
  }

  /** Ruling S15: the address a service listens on, as the rules and the tools say it (0.0.0.0 in the container, else 127.0.0.1). */
  get serviceBind(): string {
    return this.d.services?.bind ?? '127.0.0.1'
  }

  /**
   * A `magi_open_port` call (spec 2026-12-04-reachable-services §4): in a turn addressed to this Magus alone, a lease for
   * (Conversation, this Magus, name), the probe of its port, and the answer with the port, the user's address and where to listen
   * (ruling S15: 0.0.0.0 in the container, 127.0.0.1 outside Docker).
   * Refused in a three-Magi turn with the spec's text.
   */
  async openPort(ctx: CallCtx, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
    // Spec 2026-12-08-requirements-watcher: refused at once while a Ticket notice waits (no wait up to the MCP timeout).
    const held = this.heldRefusal(ctx.conversationId)
    if (held) return { ok: false, text: held }
    const s = this.d.services
    if (!s) return { ok: false, text: 'refused: MAGI has no service ports (MAGI_SERVICE_PORTS is empty)' }
    const runtime = await this.runtimeOf(ctx)
    if (!runtime) return { ok: false, text: 'refused: this Conversation is not open' }
    const role = runtime.serviceRole(ctx.magus)
    if (role.mode === 'three') return { ok: false, text: OPEN_PORT_THREE }
    if (role.mode !== 'one') return { ok: false, text: 'refused: magi_open_port works only in a turn addressed to you alone (one-Magus mode)' }
    const input = serviceInput(args)
    if (typeof input === 'string') return { ok: false, text: `refused: ${input}` }
    const row = await this.lease(s.ports, { conversationId: ctx.conversationId, owner: ctx.magus, ...input })
    if (typeof row === 'string') return { ok: false, text: row }
    try {
      this.runner(row, () => s.runner.watch(row))
    } catch (e) {
      return { ok: false, text: `refused: ${e instanceof Error ? e.message : String(e)}` }
    }
    await this.ops.record({
      kind: 'service',
      outcome: 'ok',
      title: `Service published · ${row.name}`,
      by: ctx.magus.toUpperCase(),
      details: [['Conversation', ctx.conversationId], ['Service', row.name], ['Port', row.port], ['Address', addressOf(s.host, row)], ['Runs', `in ${ctx.magus.toUpperCase()}'s own copy`]],
    })
    const bind = this.serviceBind
    return {
      ok: true,
      text: [
        `Port ${row.port} is leased for your service "${row.name}".`,
        `Listen on ${bind}:${row.port}: set HOST=${bind} PORT=${row.port} yourself, or pass the equivalent --host/--port options (MAGI sets nothing for you); ${
          bind === '0.0.0.0' ? "a service on 127.0.0.1 inside the container is unreachable from the user's computer." : "MAGI runs outside a container here: any other address would open it to the user's network."
        }`,
        `The user opens it at ${addressOf(s.host, row)}.`,
        'MAGI probes the port for 120 s and shows the user a service card once something listens; call this tool again to probe again.',
      ].join(' '),
    }
  }

  /**
   * A `magi_declare_service` call (spec §5, ruling S11): checked here, then kept by the runtime for this turn, from the integrator
   * during the merge or from any Magus during its three-Magi answer. Nothing is leased now (review M5): at the publish the merged
   * result's declarations become the merged leases and MAGI runs them; a full pool is refused at once.
   */
  async declareService(ctx: CallCtx, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
    const s = this.d.services
    if (!s) return { ok: false, text: 'refused: MAGI has no service ports (MAGI_SERVICE_PORTS is empty)' }
    const runtime = await this.runtimeOf(ctx)
    if (!runtime) return { ok: false, text: 'refused: this Conversation is not open' }
    // Review part 1 Minor 9 (S-21): "the result is no service", so an integrator can drop what it proposed in its answer.
    if (args.none === true) {
      if (args.name !== undefined || args.cwd !== undefined || args.command !== undefined) return { ok: false, text: 'refused: `none: true` goes alone, without name, cwd or command' }
      const r = runtime.declareNoService(ctx.magus)
      if (!r.ok) return r
      return {
        ok: true,
        text: r.as === 'merge'
          ? 'Declared: the merged result is no service. If this merge is published, MAGI runs no service declared in this turn (your earlier declarations of it are dropped).'
          : 'Stored: your answer is no service (your earlier proposals in this turn are dropped).',
      }
    }
    const input = serviceInput(args)
    if (typeof input === 'string') return { ok: false, text: `refused: ${input}` }
    const cwd = args.cwd
    if (typeof cwd !== 'string' || !validCwd(cwd)) return { ok: false, text: 'refused: cwd must be a folder relative to the repository root (`.` for the root), without `..` and not absolute' }
    const command = args.command
    if (typeof command !== 'string' || !command.trim()) return { ok: false, text: 'refused: command must be the shell command line that starts the service on $HOST:$PORT' }
    // Reserve before accept (Task 5 review): the port is reserved first (ruling S12), so the runtime never keeps a declaration the
    // Magus was told is refused; a refusal by the runtime drops the reservation this call made (a row that existed stays).
    // S-28: a call the runtime would refuse anyway gets its real reason, never the full pool's text.
    const would = runtime.declareService(ctx.magus, { ...input, cwd, command }, true)
    if (!would.ok) return would
    const key = { conversationId: ctx.conversationId, owner: 'merged' as const, name: input.name }
    let row: ServiceRow
    let fresh: boolean
    try {
      // S-27: whether this call made the row comes from inside reserve's lock, never from a read before it.
      ;({ row, inserted: fresh } = await reserve(this.d.pool, s.ports, { ...key, kind: input.kind, path: input.path }, (port) => s.runner.busy(port)))
    } catch (e) {
      return { ok: false, text: e instanceof PoolFull ? e.message : `refused: ${e instanceof Error ? e.message : String(e)}` }
    }
    const r = runtime.declareService(ctx.magus, { ...input, cwd, command })
    if (!r.ok) {
      if (fresh) await dropReservation(this.d.pool, row.id).catch(() => {})
      return r
    }
    // An existing merged service keeps its kind and path until the publish: the address it has now is the one it keeps.
    // Update 2026-12-11: the address is said, never as live; and when MAGI starts it.
    const where = notLive(addressOf(s.host, row.command === null ? { kind: input.kind, port: row.port, path: input.path } : row))
    return {
      ok: true,
      text: [
        r.as === 'merge'
          ? `Declared the merged service "${input.name}". If this merge is published, MAGI exports the merged branch and runs your command in ${cwd} with HOST=${this.serviceBind} and PORT=<its port>: MAGI starts it after the publish.`
          : `Stored as your proposal for the service "${input.name}" in this turn. MAGI starts it itself, running your command in ${cwd} with HOST=${this.serviceBind} and PORT=<its port>: if no Magus changed a file, as soon as all answers are in, from the current version (the last declaration of this name wins); if only you changed files, after the vote passes and your version is published; otherwise your proposal is dropped and the merge decides.`,
        where,
      ].join(' '),
    }
  }

  /** The Conversation's services with their state now (spec §6); [] without a pool. */
  async services(convId: string): Promise<ServiceView[]> {
    const s = this.d.services
    if (!s) return []
    // A reservation (no command, ruling S12) is not a service yet.
    return (await listServices(this.d.pool, convId)).filter((r) => r.owner !== 'merged' || r.command !== null).map((r) => ({ id: r.id, owner: r.owner, name: r.name, kind: r.kind, path: r.path, port: r.port, state: s.runner.state(r.id) }))
  }

  /**
   * A card button (spec §6). `stop`: ends the run (or the probe); `start`: a merged service again from the current branch head (a
   * Magus's own runs in its clone: 'magus'); `release`: stops it and frees its lease (for a merged one, its declaration too).
   * 'unknown' = no such service in this Conversation; `{ refused }` = the runner refused the start before any spawn (Task 5 review M4).
   */
  async serviceAction(convId: string, sid: string, op: 'stop' | 'start' | 'release'): Promise<'ok' | 'unknown' | 'magus' | { refused: string }> {
    const s = this.d.services
    const row = s ? await getService(this.d.pool, sid) : null
    if (!s || !row || row.conversationId !== convId || (row.owner === 'merged' && row.command === null)) return 'unknown'
    if (op === 'start' || op === 'stop') {
      // Review M1: a Magus's own service runs in its clone; a stop here would only end the probe.
      if (row.owner !== 'merged') return 'magus'
      if (op === 'stop') {
        // Update 2026-12-18: the user's Stop: the service is not started again with MAGI.
        await setWanted(this.d.pool, row.id, false)
        await this.runner(row, () => s.runner.stop(row.id))
      } else
        try {
          // Update 2026-12-11: the same source rule as the no-change serve (magi/<conv>, else the Project's HEAD).
          const from = await s.runner.source(convId)
          // Update 2026-12-18: with no branch, the Project's head holds none of a Magus's unpublished work, so the declared command
          // would run on code it was not written for. Refused, with what to do instead.
          if (from === 'HEAD') {
            const held = await this.unpublishedMagi(convId)
            if (held.length) throw new Error(`The Magi's work in this Conversation is not published yet (${held.map((id) => id.toUpperCase()).join(', ')}): send a turn to merge it, then press Start.`)
          }
          await setWanted(this.d.pool, row.id, true)
          await this.runner(row, () => s.runner.start(row, from))
        } catch (e) {
          await setWanted(this.d.pool, row.id, false).catch(() => {})
          return { refused: e instanceof Error ? e.message : String(e) }
        }
      return 'ok'
    }
    await this.runner(row, () => s.runner.stop(row.id))
    await release(this.d.pool, row.id)
    // Review M6: a released service is forgotten (S-23: by the runner too: its state and log).
    this.serviceConv.delete(row.id)
    s.runner.forget(row.id)
    return 'ok'
  }

  /**
   * S-07 "What the user sees": at a plain-folder Conversation's start, once, the line that MAGI keeps the folder's versions, plus what
   * the snapshot left out (credentials, ruling 5; nested repositories, ruling 7).
   */
  private async folderStart(convId: string, events: StoredEvent[]): Promise<void> {
    if (sourceOf(this.d.dataDir, convId) !== 'folder') return
    if (events.some((e) => e.type === 'system' && e.text === FOLDER_START)) return
    const say = (text: string) => this.d.store.append(convId, { type: 'system', text })
    await say(FOLDER_START)
    const n = folderNoticeOf(this.d.dataDir, convId)
    const list = (xs: string[]) => (xs.length > 20 ? `${xs.slice(0, 20).join(', ')} and ${xs.length - 20} more` : xs.join(', '))
    if (n?.credentials.length) await say(`MAGI left these files out of what the Magi see, as they look like credentials: ${list(n.credentials)}.`)
    if (n?.nested.length) await say(`MAGI left these folders out, as each holds its own git repository: ${list(n.nested)}.`)
  }

  /** Update 2026-12-18: the Magi whose copy differs from the last published version (the changer rule of 2026-12-11). */
  private async unpublishedMagi(convId: string): Promise<MagusId[]> {
    const v = await this.versionsOf(convId)
    const base = v ? await v.lastPublished().catch(() => null) : null
    if (!v || !base) return []
    const out: MagusId[] = []
    for (const id of IDS) if (await v.changed(id, base).catch(() => false)) out.push(id)
    return out
  }

  /** The open Conversation's versions, opening it first (as an approval does). */
  private async versionsOf(convId: string): Promise<Versions | undefined> {
    await this.open(convId)
    return this.current?.convId === convId ? this.current.versions : undefined
  }

  /** `GET /api/conversations/:id/folder-changes` (S-07 "API"): the merged version's changes for a plain folder; `git` otherwise. Read only. */
  async folderChanges(convId: string): Promise<({ kind: 'folder' } & FolderState) | { kind: 'git'; sha: null; changes: []; applied: false }> {
    // P18: never opens the Conversation (that would stop another Conversation's agents).
    const s = await this.d.folderState?.(convId)
    if (!s) return { kind: 'git', sha: null, changes: [], applied: false }
    return { kind: 'folder', ...s }
  }

  /**
   * `POST /api/conversations/:id/apply` (S-07 rulings 10-12): Apply to folder, in the Conversation's versions queue (after any publish).
   * A write is said in the Conversation (a system line and a `folder-applied` event the page keeps). `git`: not a plain-folder
   * Conversation; `not-open` (review m6): another open replaced this Conversation meanwhile, nothing was done.
   */
  async applyFolder(convId: string, sha: string): Promise<ApplyResult | 'git' | 'not-open' | 'held'> {
    // Spec 2026-12-08-requirements-watcher: Apply waits for the answer to the Ticket notice (refused now; pressed again after it).
    if (this.holds.state(convId)) return 'held'
    const v = await this.versionsOf(convId)
    if (!v) return this.current?.convId === convId ? 'git' : 'not-open'
    if (!v.folder) return 'git'
    const r = await v.folder.apply(sha)
    if (r.ok && r.written > 0) {
      await this.d.store.append(convId, { type: 'folder-applied', sha, written: r.written })
      await this.d.store.append(convId, { type: 'system', text: `Applied ${r.written} file${r.written === 1 ? '' : 's'} to the folder.` })
    }
    return r
  }

  /** The last output lines of a merged service (spec §6); null = no such service in this Conversation. */
  async serviceLog(convId: string, sid: string): Promise<string[] | null> {
    const s = this.d.services
    const row = s ? await getService(this.d.pool, sid) : null
    if (!s || !row || row.conversationId !== convId) return null
    // Update 2026-12-18: the runner's lines while it has any; else the ones stored (the log of before a MAGI restart).
    const live = s.runner.log(row.id)
    return live.length ? live : getServiceLog(this.d.pool, row.id)
  }

  /**
   * Update 2026-12-18 (replaces ruling S8): at MAGI's start, every merged service flagged wanted (MAGI was running it and the user did
   * not stop it) starts again from the runner's source rule, with its stored log. Each is recorded in Operations. A refused start
   * is recorded too and clears the flag; it never rejects, so it cannot stop MAGI from starting. One-Magus services do not restart.
   */
  async restartServices(): Promise<void> {
    const s = this.d.services
    if (!s) return
    const rows = await wantedMerged(this.d.pool).catch((e) => {
      console.error(`reading the services to restart failed: ${e instanceof Error ? e.message : String(e)}`)
      return [] as ServiceRow[]
    })
    await Promise.all(
      rows.map(async (row) => {
        try {
          const from = await s.runner.source(row.conversationId)
          const log = await getServiceLog(this.d.pool, row.id)
          await this.runner(row, () => s.runner.start(row, from, { log }))
          await this.ops.record({
            kind: 'service',
            outcome: 'ok',
            title: `Service restarted after MAGI restart · ${row.name}`,
            by: 'system',
            details: [['Conversation', row.conversationId], ['Service', row.name], ['Port', row.port], ['Address', addressOf(s.host, row)]],
          })
        } catch (e) {
          await setWanted(this.d.pool, row.id, false).catch(() => {})
          await this.ops.record({
            kind: 'service',
            outcome: 'failed',
            title: `Service restart failed · ${row.name}`,
            by: 'system',
            details: [['Conversation', row.conversationId], ['Service', row.name], ['Port', row.port], ['Error', e instanceof Error ? e.message : String(e)]],
          })
        }
      }),
    )
  }

  /** A runner call on `row`, its Conversation recorded first (its state changes go to that stream). */
  private runner<T>(row: ServiceRow, fn: () => T): T {
    this.serviceConv.set(row.id, row.conversationId)
    return fn()
  }

  /**
   * Spec §5: a three-Magi result was published. Its declarations become the merged leases (the last one per name wins), then every
   * merged service of the Conversation restarts from magi/<conv>. Returns the problems to show (a full pool, a refused start).
   */
  private async publishServices(convId: string, decls: ServiceDecl[]): Promise<string[]> {
    const s = this.d.services!
    const problems: string[] = []
    for (const d of decls) {
      const row = await this.lease(s.ports, { conversationId: convId, owner: 'merged', ...d }, true)
      if (typeof row === 'string') {
        problems.push(`MAGI could not keep the merged service "${d.name}": ${row}`)
        await this.ops.record({ kind: 'service', outcome: 'failed', title: `Service not published · ${d.name}`, by: 'system', details: [['Conversation', convId], ['Service', d.name], ['Error', row]] })
      } else
        await this.ops.record({
          kind: 'service',
          outcome: 'ok',
          title: `Service published · ${row.name}`,
          by: 'system',
          details: [['Conversation', convId], ['Service', row.name], ['Port', row.port], ['Address', addressOf(s.host, row)], ['Runs', 'the merged version, run by MAGI']],
        })
    }
    // The reservations not committed by this publish (other Magi's proposals) are dropped; the rest restart from the new head.
    await dropReservations(this.d.pool, convId)
    const rows = (await listServices(this.d.pool, convId)).filter((r) => r.owner === 'merged' && r.command !== null)
    await this.startMerged(convId, rows, branchOf(convId), problems)
    return [...problems]
  }

  /**
   * Update 2026-12-11: a three-Magi turn where no Magus changed a file declared services. Each declaration becomes a merged lease (as
   * at a publish) and only those services start, from the runner's source rule (magi/<conv>, or `HEAD`: the Project's head with no
   * branch yet), the same as the card's Start. A declared service already running with the same declaration is left running. Returns
   * the problems to show.
   */
  private async serveServices(convId: string, decls: ServiceDecl[]): Promise<string[]> {
    const s = this.d.services!
    const problems: string[] = []
    let from: string
    try {
      from = await s.runner.source(convId)
    } catch (e) {
      return [`MAGI could not start the declared services: ${e instanceof Error ? e.message : String(e)}`]
    }
    const before = new Map((await listServices(this.d.pool, convId)).filter((r) => r.owner === 'merged' && r.command !== null).map((r) => [r.name, r]))
    const rows: ServiceRow[] = []
    for (const d of decls) {
      const was = before.get(d.name)
      const row = await this.lease(s.ports, { conversationId: convId, owner: 'merged', ...d }, true)
      if (typeof row === 'string') {
        problems.push(`MAGI could not keep the merged service "${d.name}": ${row}`)
        await this.ops.record({ kind: 'service', outcome: 'failed', title: `Service not published · ${d.name}`, by: 'system', details: [['Conversation', convId], ['Service', d.name], ['Error', row]] })
        continue
      }
      const same = was && was.cwd === d.cwd && was.command === d.command && was.kind === d.kind && was.path === d.path
      if (same && s.runner.state(row.id) === 'running') continue
      rows.push(row)
      await this.ops.record({
        kind: 'service',
        outcome: 'ok',
        title: `Service published · ${row.name}`,
        by: 'system',
        details: [['Conversation', convId], ['Service', row.name], ['Port', row.port], ['Address', addressOf(s.host, row)], ['Runs', 'the current version (no file changed this turn), run by MAGI']],
      })
    }
    await this.startMerged(convId, rows, from, problems)
    return [...problems]
  }

  /** Starts merged services from `ref`; a refused start is a problem. Waits for the starts at most PUBLISH_START_CAP (Task 5 review M5). */
  private async startMerged(convId: string, rows: ServiceRow[], ref: string, problems: string[]): Promise<void> {
    const s = this.d.services!
    const starts = Promise.all(
      rows.map(async (r) => {
        try {
          // Update 2026-12-18: set before the start, so a run that fails at once (the change listener clears it) is not set again after.
          await setWanted(this.d.pool, r.id, true)
          await this.runner(r, () => s.runner.start(r, ref))
        } catch (e) {
          await setWanted(this.d.pool, r.id, false).catch(() => {})
          problems.push(`MAGI could not start the merged service "${r.name}": ${e instanceof Error ? e.message : String(e)}`)
          await this.ops.record({ kind: 'service', outcome: 'failed', title: `Service start refused · ${r.name}`, by: 'system', details: [['Conversation', convId], ['Service', r.name], ['Port', r.port], ['Error', e instanceof Error ? e.message : String(e)]] })
        }
      }),
    )
    // Task 5 review M5: the reply is not held for a slow halt plus export; the address is known and the state says `starting`.
    let cap: ReturnType<typeof setTimeout> | undefined
    await Promise.race([starts, new Promise<void>((r) => (cap = setTimeout(r, PUBLISH_START_CAP)))])
    clearTimeout(cap)
  }

  /**
   * The merged services as the Synthesizer gets them: name and state now. Update 2026-12-11 (no dead links): the text address
   * (MAGI_SERVICE_HOST) only for a running service; any other state comes with its reason (a failed one: its last output). A single
   * changer's pending reservation is `pending-vote`, with no address: it has never started.
   */
  private async synthServices(convId: string, pending: ServiceDecl[]): Promise<Array<{ name: string; state: string; address?: string; reason?: string }>> {
    const s = this.d.services!
    const names = new Set(pending.map((d) => d.name))
    return (await listServices(this.d.pool, convId))
      .filter((r) => r.owner === 'merged' && (r.command !== null || names.has(r.name)))
      .map((r) => {
        if (r.command === null) return { name: r.name, state: 'pending-vote', reason: 'it starts only if the reply vote passes' }
        const state = s.runner.state(r.id)
        if (state === 'running') return { name: r.name, state, address: addressOf(s.host, r) }
        return { name: r.name, state, reason: this.notRunning(r.id, state) }
      })
  }

  /** Why a merged service gives no link now (update 2026-12-11), for the Synthesizer. */
  private notRunning(id: string, state: ServiceState): string {
    switch (state) {
      case 'starting':
        return 'MAGI started it; its port does not answer yet'
      case 'not-listening':
        return 'MAGI started it, but nothing answers on its port'
      case 'failed': {
        const tail = (this.d.services?.runner.log(id) ?? []).slice(-3).join(' | ').replace(/\s+/g, ' ').trim().slice(0, 300)
        return tail ? `it stopped: ${tail}` : 'it stopped'
      }
      default:
        return 'it is not running; it starts after the next publish, or with Start on the Services card'
    }
  }

  /** One-Magus services go with their agent (spec §6): the probe ends and the card says stopped. All Magi, or only `magus`. */
  private async magusServicesGone(convId: string, magus?: MagusId): Promise<void> {
    const s = this.d.services
    if (!s) return
    for (const row of await listServices(this.d.pool, convId))
      if (row.owner !== 'merged' && (!magus || row.owner === magus)) await this.runner(row, () => s.runner.stop(row.id))
  }

  /** The open runtime of the call's Conversation, or null. */
  private async runtimeOf(ctx: CallCtx): Promise<Runtime | null> {
    const cur = this.current
    if (!cur || cur.convId !== ctx.conversationId) return null
    const runtime = await cur.runtime.catch(() => null)
    return runtime && this.current === cur ? runtime : null
  }

  /** A lease, or the text of why there is none (the pool is full); `forUser`: the user's text (titles), else a Magus's (short ids). */
  private async lease(ports: { first: number; last: number }, key: Parameters<typeof lease>[2], forUser = false): Promise<ServiceRow | string> {
    try {
      const runner = this.d.services?.runner
      return await lease(this.d.pool, ports, key, runner ? (port) => runner.busy(port) : undefined)
    } catch (e) {
      // A full pool, or a Conversation deleted during the call: a tool error the Magus reads, never a transport error (review M3).
      return e instanceof PoolFull ? (forUser ? e.userMessage : e.message) : `refused: ${e instanceof Error ? e.message : String(e)}`
    }
  }

  /**
   * The server's hints of an external MCP tool as that Magus was given it (`name` is `<mcpName>__<tool>`, without the `mcp__magi__` prefix), for the card decision.
   * undefined = not an external tool of this Magus; null = an external tool whose server gave no hints. Known once the Magus listed its tools.
   */
  extToolHints(magus: MagusId, name: string): ExtTool['annotations'] | null | undefined {
    return this.d.ext?.hintsOf(magus, name)
  }

  /** One token per Magus process; read and write tools of its Grant run without an approval card; delete tools ask through MAGI's own card (confirm). */
  private async mcpFor(convId: string, entry: { tokens?: Partial<Record<MagusId, string>> }): Promise<Partial<Record<MagusId, AgentStart['mcp']>> | undefined> {
    const m = this.d.mcp
    if (!m) return undefined
    const grants = await m.grantsOf()
    const out: Partial<Record<MagusId, AgentStart['mcp']>> = {}
    entry.tokens = {}
    for (const magus of IDS) {
      const allowed = allowedOf(grants, magus, this.canRequestFiles, this.servicesOn)
      const token = m.tokens.issue({ conversationId: convId, magus })
      entry.tokens[magus] = token
      const ext = (await this.d.ext?.access(magus))?.sig
      out[magus] = { url: m.url, token, allowed, ...(ext ? { ext } : {}) }
    }
    return out
  }

  /**
   * The Magus configuration was saved. Nothing runs now: each Magus reads its config at the start of its next turn and restarts
   * there if its kind, model or files changed, so a turn in progress keeps what it started with (spec goal 3).
   */
  async configChanged(): Promise<void> {}

  /** A Connector was connected or removed, a Grant changed, or an MCP was saved or deleted: the open Conversation's Magi get their new tools at their next turn (same tokens). */
  async grantsChanged(): Promise<void> {
    const m = this.d.mcp
    const cur = this.current
    if (!m || !cur?.tokens) return
    const runtime = await cur.runtime.catch(() => null)
    if (!runtime || this.current !== cur) return
    const grants = await m.grantsOf()
    const next: Parameters<Runtime['updateMcp']>[0] = {}
    for (const magus of IDS) {
      const token = cur.tokens[magus]
      if (!token) continue
      const ext = await this.d.ext?.access(magus)
      const access = ext ? `${accessOf(grants, magus)}; MCPs: ${ext.names.join(', ') || 'none'}` : accessOf(grants, magus)
      next[magus] = { mcp: { url: m.url, token, allowed: allowedOf(grants, magus, this.canRequestFiles, this.servicesOn), ...(ext?.sig ? { ext: ext.sig } : {}) }, access }
    }
    runtime.updateMcp(next)
  }
}
