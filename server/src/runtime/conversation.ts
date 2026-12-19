import { createHash, randomUUID } from 'node:crypto'
import { join, resolve, sep } from 'node:path'
import { KEY_FILE, noKey } from '../config.js'
import { MAGI_ENTRIES } from '../agents/catalog.js'
import { renderInstructions, writeAgentFiles } from '../agents/files.js'
import type { Agent, AgentEvent, AgentKind, AgentStart, Content, MagusId, StartAgent } from '../agents/types.js'
import type { NewEvent } from '../store/events.js'
import type { ServiceDecl } from '../store/services.js'
import type { ExtTool } from '../mcps/client.js'
import { autoDecision, READ_TOOLS } from './autoPolicy.js'
import { TICKET_HOLD } from './hold.js'
import { pushesOrDeploys } from './shipsOut.js'
import { extDecision } from './extPolicy.js'
import { callMatches, quotes } from './ruleQuote.js'
import { IDS, RANK } from './roles.js'
import { SynthError, type Synthesizer } from './synthesizer.js'
import { bounded, checkAsk, filesOf, MERGE_ROUNDS, mergeAsk, mergeSummary, parseImprovements, parseScores, pickIntegrator, scoreAsk, type Improvement, type PeerScores, type VersionInfo } from './merge.js'
import { noOwnership, type Ownership } from './owner.js'
import { type FileRef, fileLine } from './uploads.js'
import { branchOf, type Versions } from './versions.js'
import { decisionsOf, parseVote, STOP_BELOW, voteAsk, type OperatorDecision } from './vote.js'

/** A file sent with a message: saved once by MAGI (runtime/uploads.ts), told to the Magus as its name, size and path. */
export type SentFile = FileRef
export type Resolution = 'approved' | 'denied' | 'safer'
/** What a Magus declares through `magi_declare` just before one call (spec goal 5). */
export interface Declaration {
  /** The exact action: the shell command text, or the tool name plus its main argument (see callMatches). */
  call: string
  /** Why the call is dangerous: it forces a card with this reason. */
  danger?: string
  /** One exact sentence of the Magus's specific file: in auto mode it skips a card MAGI's guards do not raise. */
  rule?: string
}

/** A Magus's saved configuration as one start uses it (Settings > Magi): the advanced text is the one of `kind`. */
export interface MagusRunConfig {
  kind: AgentKind
  model: string
  files: { general: string; role: string; advanced: string }
}

export interface RuntimeDeps {
  convId: string
  /** Persists and broadcasts one event; called in order, one at a time. */
  emit: (ev: NewEvent) => Promise<void>
  /** The start of each agent kind (agents/start.ts startFor): one ACP driver, set up from the kind's MAGI entry and install. */
  startFor: (kind: AgentKind) => StartAgent
  /** The Magus's saved configuration, read live at every start of its turn (spec goal 3). */
  configFor: (magus: MagusId) => Promise<MagusRunConfig>
  /** The API key per agent kind, read from the key files at each call (config.ts readKeys): a key added later is used at the next start. null = no key file, that agent cannot start. */
  keys: () => Record<AgentKind, string | null>
  /** Which agents can run now, and why not (config.ts agentsAvailable); an unavailable kind is never started. Required: with no answer a kind is refused, never started. */
  available: () => Record<AgentKind, { available: boolean; why?: string }>
  /** MAGI's data folder: the deny rules for its secrets point there. */
  dataDir: string
  /** Docker: each Magus's config folder is locked for it when its files are written (runtime/owner.ts). Default: none. */
  own?: Ownership
  synth: Synthesizer
  workspace: Record<MagusId, { cwd: string; configDir: string }>
  /** Last native session id per Magus, to resume (`<kind>:<id>` for any non-Claude agent, see sessionOf). */
  sessions: Record<string, string>
  /** The session's cumulative cost per Magus (stored with its session id), the baseline of a resumed session. */
  costs?: Record<string, number>
  /** Saves the session id; `cost` (the session's cumulative total) replaces the stored one, and without it a new id resets it to 0. */
  saveSession: (magus: MagusId, sessionId: string, cost?: number) => Promise<void>
  budgetUsd: string
  /** The stored history ends in the middle of a turn (MAGI stopped during it). */
  unfinished: boolean
  /** Approvals still pending in the stored history; their processes are gone. */
  pendingApprovalIds: string[]
  /** MAGI's tools per Magus (Connectors); absent = the Magus starts without them. */
  mcp?: Partial<Record<MagusId, AgentStart['mcp']>>
  /** Each Magus's versions and the merged version (spec 2026-11-16-one-merged-version); absent = no merge. */
  versions?: Versions
  /** Auto mode as stored for this Conversation (spec 2026-11-17-auto-mode); absent = on. */
  auto?: boolean
  /** Messages to all three already in the history: the next one is turn turnNo + 1. */
  turnNo?: number
  /** The turn of the last merge into magi/<conv> in the stored history (hub.ts lastMergeOf); absent or 0 = none (R1). */
  lastMerge?: number
  /** S-04: the start notes already in the stored history (hub.ts notesOf): each is shown once per Conversation, Magus and agent kind. */
  notesShown?: Array<{ magus: MagusId; kind: AgentKind; note: StartNote }>
  /**
   * fixes3: the Magi a message of the stored history went to (hub.ts magiWithTurns). A lost session of a Magus not named here, and
   * not prompted since, says nothing: it had no turn, so nothing is forgotten. Absent = not known: every lost session is said.
   */
  withTurns?: MagusId[]
  /**
   * The linked Ticket's requirements as the Magi get them (spec 2026-12-08-ticket-to-conversation; the Hub's, read at each message):
   * null = no Ticket. Sent with a Magus's first prompt after the link, as context, and again to a session that does not remember it.
   */
  ticket?: () => string | null
  /**
   * Spec 2026-12-08-requirements-watcher: the Conversation's hold while a Ticket notice waits for the user (Hub, runtime/hold.ts).
   * held(): a notice waits; wait(): resolves when it is answered, rejects when the waiting step is dropped; drop(why): drops the steps waiting now.
   */
  hold?: { held(): boolean; wait(): Promise<void>; drop(why: string): void }
  /** The Magi whose saved session already got the Ticket (hub.ts ticketHadOf: the stored `ticket-context` events). */
  ticketHad?: MagusId[]
  /** S-11: the last model each Magus reported, with its agent kind, in the stored history (hub.ts modelsOf). */
  lastModels?: Partial<Record<MagusId, { kind: AgentKind; model: string }>>
  /** The hints of an external MCP tool (`<mcpName>__<tool>`) as that Magus was given it: Hub.extToolHints. Absent = none known. */
  extHints?: (magus: MagusId, name: string) => ExtTool['annotations'] | null | undefined
  /** Secret values besides `keys` (the external MCPs' env and headers values), redacted from every stored event (ruling R1). */
  secrets?: () => string[]
  /** The upload folders each Magus may read (runtime/uploads.ts readDirs), declared at its session start where the agent supports it. */
  readDirs?: Partial<Record<MagusId, string[]>>
  /** The service port pool (config.servicePorts): the rules name it and the service tools (spec 2026-12-04-reachable-services §7). Absent = none. */
  servicePorts?: { first: number; last: number; bind?: string } | null
  /**
   * The Conversation's merged services (spec 2026-12-04-reachable-services §5, §6; the Hub's): absent = no port pool.
   * - `publish`: a three-Magi result was published: stores `decls` as merged declarations (a lease each), then (re)starts every merged
   *   service of the Conversation from magi/<conv>; resolves with the problems to show (a full pool, a refused start).
   * - `serve` (update 2026-12-11): a three-Magi turn where no Magus changed a file declared services: stores `decls` as merged
   *   declarations (a lease each) and starts those services from magi/<conv>, or `HEAD`, the Project's head, with no branch yet (the
   *   Hub's one source rule, also used by the card's Start); a declared service already running with the same declaration is left
   *   running. Resolves with the problems to show.
   * - `list`: the merged services as the Synthesizer gets them: name and state now; the address (MAGI_SERVICE_HOST) only for a running
   *   service, a reason for any other state (update 2026-12-11: no dead links); the reservations named in `pending` (a single changer's
   *   proposals waiting for the vote, ruling S12) as state `pending-vote`, with no address, other reservations not at all.
   * - `drop`: removes the reservations no publish committed (ruling S12).
   * - `agentGone`: a Magus's agent stopped: the one-Magus services it ran are gone with it.
   */
  services?: {
    publish(decls: ServiceDecl[]): Promise<string[]>
    serve?(decls: ServiceDecl[]): Promise<string[]>
    list(pending: ServiceDecl[]): Promise<Array<{ name: string; state: string; address?: string; reason?: string }>>
    drop(): Promise<void>
    agentGone?(magus: MagusId): void
  }
}

export interface Runtime {
  say(text: string, to: MagusId | 'all', files: SentFile[]): Promise<void>
  approve(ids: string[], as: Resolution, note?: string, auto?: boolean): Promise<void>
  /**
   * Shows a MAGI approval card for a call the server runs itself (a Connector delete); resolves with the user's answer, or a denial if the card goes away.
   * `args` are the call's arguments, matched against the Magus's declaration; in auto mode a quoted rule of its own skips the card,
   * unless `alwaysAsk` (a file outside the Project, spec 2026-12-02-docker-runtime §7). `reason`, when given, is the card's reason.
   */
  confirm(magus: MagusId, text: { action: string; impact: string; reason?: string; alwaysAsk?: boolean }, tool: string, args?: Record<string, unknown>): Promise<{ ok: boolean; message: string }>
  /** Stores the Magus's one pending declaration (`magi_declare`), replacing an older one; returns the text the tool answers. */
  declare(magus: MagusId, d: Declaration): string
  /** Whether the Magus's pending declaration declares a danger for this call (not used up: confirm uses it up). */
  dangerFor(magus: MagusId, tool: string, args: Record<string, unknown>): boolean
  /**
   * For the service tools (spec 2026-12-04-reachable-services §4, §5), read only: `mode` is 'one' while a turn addressed to this Magus
   * alone runs, 'three' while a turn to all three runs (answers, merge, vote), null otherwise; `integrator` is the Magus merging right now
   * (the merge stage of a merge round), null otherwise.
   */
  serviceRole(magus: MagusId): { mode: 'one' | 'three' | null; integrator: MagusId | null }
  /**
   * A `magi_declare_service` call (spec §5, ruling S11), its input already checked: the integrator's during the merge (`merge`), or any
   * addressed Magus's during its answer in a three-Magi turn (`proposal`). Nothing is leased here: at the publish the merged result
   * keeps the integrator's declarations, or with no merge the single changer's proposals (review M5); all others are dropped.
   * `dry` (S-28): only says whether it would be accepted, storing nothing (the Hub asks before it reserves a port).
   */
  declareService(magus: MagusId, d: ServiceDecl, dry?: boolean): { ok: true; as: 'merge' | 'proposal' } | { ok: false; text: string }
  /**
   * Review part 1 Minor 9 (S-21): `magi_declare_service` with `none`: the result is no service. From the integrator during the merge
   * it replaces its earlier declarations (the merge's and its answer's proposals); during a Magus's own three-Magi answer it clears its
   * proposals. Refused elsewhere, as declareService.
   */
  declareNoService(magus: MagusId): { ok: true; as: 'merge' | 'proposal' } | { ok: false; text: string }
  interrupt(magus?: MagusId): Promise<void>
  /**
   * "Notify the Magi" (spec 2026-12-08-requirements-watcher): the Magi at work are interrupted, the steps held now are dropped, and
   * `text` (the fixed instruction and the raw diff) goes to all three as the next operation, ahead of queued messages (a queued older
   * review is replaced). Their answers are the review: no Synthesizer, no vote, no merge.
   */
  review(text: string): Promise<void>
  /**
   * Update 2026-12-19: reruns only the merge and the publish of the last turn (the Hub checked in the stored history that it ended FAILED
   * because its merge failed). `question` is that turn's message; `prefer` the integrator the failed merge had, used while it still runs.
   * Refused, with the reason and nothing emitted, while an operation runs, without versions, or when fewer than two Magi hold unpublished changes.
   */
  retryMerge(question: string, prefer?: MagusId): Promise<{ ok: true } | { ok: false; reason: string }>
  /** "Confirm update" replaced the Ticket snapshot: each Magus gets the new text (deps.ticket) again with its next prompt, once. */
  ticketUpdated(): void
  /** fixes3: whether a Magus has a turn running now (the ones interrupt() reaches). */
  working(): boolean
  /** Auto mode on or off for this Conversation, from the next tool call on. */
  setAuto(on: boolean): Promise<void>
  /** New MAGI tools after a Connector or Grant change: each Magus whose tool list changed restarts at the start of its next turn and is told its new access. */
  updateMcp(next: Partial<Record<MagusId, { mcp: NonNullable<AgentStart['mcp']>; access: string }>>): void
  /**
   * Forgets a Magus's agent session (its private exchange is being deleted, spec decision 12): its process stops and its next turn
   * opens a new session, never a resume. false (nothing changed) while that Magus is at work or a running or queued operation involves it.
   */
  forget(magus: MagusId): Promise<boolean>
  /** Resolves once every queued event is persisted and no Synthesizer call is in flight. */
  flush(): Promise<void>
  stop(): Promise<void>
}

interface MagusState {
  agent: Agent
  /** What the running process started with: its agent kind and the signature of its model and files (null = never started). */
  kind: AgentKind | null
  sig: string
  wt: string
  busy: boolean
  interrupted: boolean
  tools: Map<string, string>
  auto: Set<string>
  lastSay: string
  cost: number
  /** Budget watch (every agent), per turn: the stop was ours. */
  budgetStopped: boolean
  /**
   * Usage seen this turn without a cost, and with one. "cost not available" is decided at turn end: the Claude adapter sends
   * costless usage updates mid-turn and its cost only in the last one (fixtures/acp-claude/paid-transcript*.json).
   */
  costlessUsage: boolean
  costedUsage: boolean
  /** The specific file the running process started with: the only text a quoted rule may come from (spec goal 5). */
  specific: string
}
interface Pending {
  magus: MagusId
  requestId: string
  tool: string
  input: Record<string, unknown>
  group: string
  key: string
  action: string
  /** Set for MAGI's own cards (confirm): the answer goes here instead of to the Magus process. */
  resolve?: (r: { ok: boolean; message: string }) => void
}
const DENIED = 'The operator denied this. Do not retry it; continue without it.'
/** The answer of an approval that went away unanswered (exported: the Hub tells a file card that went away from a refusal, S-57). */
export const GONE = 'The approval request went away before the operator answered; nothing was done.'
/** Delete tools of MAGI's Connectors are asked about every time (ticket 05). */
const isMagiDelete = (tool: string) => /^mcp__magi__\w+_(delete_\w+|trash_page)$/.test(tool)
/** An external MCP tool reaches the Magus as `mcp__magi__<mcpName>__<tool>`; MCP names never contain `__`, Connector tool names neither. */
const extName = (tool: string): string | null => {
  if (!tool.startsWith('mcp__magi__')) return null
  const rest = tool.slice('mcp__magi__'.length)
  return rest.includes('__') ? rest : null
}
interface Turn {
  question: string
  to: MagusId | 'all'
  targets: MagusId[]
  answers: Partial<Record<MagusId, string>>
  decisions: OperatorDecision[]
  /** Turn number among messages to all three. */
  n: number
  /** Each Magus's HEAD when the turn started; absent = no versions this turn. */
  start?: Partial<Record<MagusId, string>>
  /**
   * Update 2026-12-11: the Conversation's last published version when the turn started (magi/<conv>, else the Project's head as the
   * Conversation took it). A changer is a Magus whose copy differs from it; every version's diff is taken from it. Absent: unreadable,
   * and each Magus's start is used instead.
   */
  base?: string
  /** Update 2026-12-11: the Magi whose copy held unpublished work at the end of the turn; with no publish, the chat says so. */
  unpublished?: MagusId[]
  /** Update 2026-12-11: each recorded Magus's head after its answer, what a publish of this turn took into account. */
  heads?: Partial<Record<MagusId, string>>
  /** Update 2026-12-11: Magi whose unpublished work could not be carried onto magi/<conv>: their copy was kept, not merged this turn. */
  kept?: MagusId[]
  /** Magi whose answer ended ok (only they are snapshotted, only they vote). */
  ok: Set<MagusId>
  /** Why a Magus has no answer (failed, no credit, exited, interrupted): it abstains from the vote (ruling 18). */
  failed: Partial<Record<MagusId, string>>
  /** The user agreed, on the one-Magus card, that the only Magus left decides alone (user decision 2026-12-04). */
  alone?: boolean
  /** The Ticket review (spec 2026-12-08-requirements-watcher): the answers only, no merge, Synthesizer or vote. */
  review?: boolean
  /**
   * Cut by "Notify the Magi": the answers are on outdated requirements, so no merge, Synthesizer or vote follows (no model money on
   * them); the turn ends and the review starts. The user's own Interrupt never sets it.
   */
  cut?: boolean
  /**
   * Update 2026-12-19 (spec 2026-11-16-one-merged-version): "Retry merge" after a turn that ended FAILED because its merge failed. Not a
   * numbered turn: only the merge and the publish run again (no scoring, Synthesizer or reply vote), and it ends with its own verdict.
   */
  retry?: true
}
/** The merge between the answers and the MAGI reply (spec 2026-11-16-one-merged-version). */
interface Merge {
  t: Turn
  stage: 'score' | 'merge' | 'check'
  round: number
  changers: MagusId[]
  versions: Partial<Record<MagusId, VersionInfo>>
  integrator?: MagusId
  /** Who must answer in this stage, and what each answered (null = no answer). */
  targets: MagusId[]
  replies: Partial<Record<MagusId, string | null>>
  list: Improvement[]
  sha: string
  /** The last merged version the integrator recorded (its diff from where it started): its files go to the Synthesizer (Q3). */
  merged?: VersionInfo
  /** The operator interrupted the scoring: no integrator is started. */
  interrupted?: boolean
  /** The integrator's magi_declare_service calls in this merge, by name (the last call wins): committed only if it is published. */
  services: Map<string, ServiceDecl>
  /** Review part 1 Minor 9 (S-21): the integrator said during the merge that the result is no service (magi_declare_service none). */
  noService?: boolean
  /** S-08: the checkers dropped (failed or stopped) during a check, over all rounds. */
  abstained?: MagusId[]
}
/**
 * `failed` (2026-12-08): the turn ended blocked because the merge failed (a Magus failed or was interrupted, MAGI could not record or
 * publish), not because a Magus objected after reviewing: `failedMagi` names the Magus to blame, if any; `objectors` stays empty.
 */
interface Blocked { objectors: MagusId[]; reasons: Partial<Record<MagusId, string>>; failed?: MagusId[] }
/** S-04: the notes a (re)start may give, each shown once per Conversation, Magus and agent kind. */
export type StartNote = 'instructions-as-message' | 'session-lost'
/** `abstained`: a Magus with no answer (its turn or its scoring failed) has no vote; why, per Magus (user decision 2026-12-04, ruling 18). */
interface Vote { t: Turn; targets: MagusId[]; scores: Partial<Record<MagusId, { agreement: number; why: string } | null>>; abstained: Partial<Record<MagusId, string>> }

const short = (s: unknown, n = 140) => {
  const one = String(s ?? '').replace(/\s+/g, ' ').trim()
  return one.length > n ? one.slice(0, n) + '…' : one
}
/** Paths inside the Magus's own worktree are shown relative to it. */
const rel = (s: unknown, wt: string) => String(s ?? '').replaceAll(wt + '/', '').replaceAll(wt, '.')
const callOf = (name: string, input: Record<string, unknown> = {}, wt = '') => {
  const arg = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.description ?? ''
  return `${name}(${short(rel(arg, wt), 80)})`
}

/** Values shorter than this are not treated as secrets: replacing them would garble ordinary text (ruling R1). */
const MIN_SECRET = 8
/**
 * Ruling R1: every secret value in a text becomes `[key]`. A text cut by `short` (ending in `…`) whose last characters are the start
 * of a secret loses that start too, so no prefix of a key is left.
 */
export function redact(text: string, secrets: string[]): string {
  let out = text
  for (const v of secrets) out = out.replaceAll(v, '[key]')
  if (!out.endsWith('…')) return out
  const body = out.slice(0, -1)
  for (const v of secrets)
    for (let k = v.length - 1; k >= 4; k--)
      if (body.endsWith(v.slice(0, k))) return `${body.slice(0, -k)}[key]…`
  return out
}
const redactDeep = <T>(v: T, secrets: string[]): T =>
  (typeof v === 'string'
    ? redact(v, secrets)
    : Array.isArray(v)
      ? v.map((x) => redactDeep(x, secrets))
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x, secrets)]))
        : v) as T

/** Result subtypes of a turn that was interrupted on purpose (Codex 'interrupted', Gemini 'cancelled'). */
const PLAIN_STOPS = ['interrupted', 'cancelled']
const ASKS_FIRST = 'Not recognised as local and reversible: asks first. '
/** Why a step held by a Ticket notice is not done after "Notify the Magi". */
const REVIEW_DROP = 'Ticket changed, the Magi review it first'
/** Update 2026-12-11 (spec 2026-11-16-one-merged-version): a turn ended with no publish while a copy holds unpublished work. */
export const UNMERGED = "Unmerged changes from this turn remain in the Magi's copies; they will be merged at the next turn."
/** What a Magus's version is compared with and diffed from (update 2026-12-11): the last published version, else its own start. */
const sinceOf = (t: Turn, id: MagusId) => t.base ?? t.start![id]!

/** The behaviour of one Conversation: its three Magi, one operator turn at a time, the Synthesizer and the vote (ticket 08). */
export function createRuntime(deps: RuntimeDeps): Runtime {
  let chain: Promise<void> = Promise.resolve()
  const inflight = new Set<Promise<unknown>>()
  /** Every key this runtime has read, kept for redaction: a key replaced on disk can still sit in earlier output. Never logged. */
  const seenKeys = new Set<string>()
  const readKeys = () => {
    const keys = deps.keys()
    for (const v of Object.values(keys)) if (v) seenKeys.add(v)
    return keys
  }
  /** The keys read so far and the MCP secrets, longest first (a key that contains another is replaced whole). */
  const secrets = () =>
    [...[...seenKeys].filter((v) => v.length >= MIN_SECRET), ...(deps.secrets?.() ?? []).filter((v) => typeof v === 'string' && v.length >= 4)].sort((a, b) => b.length - a.length)
  /** Every event is redacted (ruling R1) before it is stored and broadcast: tool results, say text, answers, command lines. */
  const emit = (ev: NewEvent) => {
    const clean = redactDeep(ev, secrets())
    chain = chain.then(() => deps.emit(clean)).catch((err) => void process.stderr.write(`[${deps.convId}] event not stored: ${err?.message ?? err}\n`))
  }
  const track = (p: Promise<unknown>) => {
    const safe = p.catch((err) => void process.stderr.write(`[${deps.convId}] ${err?.message ?? err}\n`))
    inflight.add(safe)
    void safe.finally(() => inflight.delete(safe))
  }
  const flush = async () => {
    for (;;) {
      await Promise.all([...inflight])
      const c = chain
      await c
      // A tracked step that ended during the wait above may have emitted after it: its events are waited for too.
      if (!inflight.size && chain === c) return
    }
  }

  const sessions = { ...deps.sessions }
  const costs = { ...deps.costs }
  const magi = {} as Record<MagusId, MagusState>
  const approvals = new Map<string, Pending>()
  const groups = new Map<string, string>()
  let turn: Turn | null = null
  let vote: Vote | null = null
  /** An 'all' turn runs as one operation, answers → Synthesizer → vote → verdict: a finished Magus stays WAITING until the verdict. */
  let deliberating = false
  /** Set by stop(): the processes exit on purpose, which is not a failure. */
  let stopping = false
  /** Messages sent while an operation runs: each starts when the previous operation ends (user, 2026-11-12). */
  const queue: Array<{ text: string; to: MagusId | 'all'; files: SentFile[]; review?: true }> = []
  /** A Ticket review waits in the queue: a step that would wait on the hold is dropped instead (it would hold the review back). */
  const reviewQueued = () => queue.some((q) => q.review)
  /** Magi whose MAGI tools changed since their process started, with their new access (updateMcp). */
  const toolsChanged = new Map<MagusId, string>()
  let merge: Merge | null = null
  /** Auto mode (spec 2026-11-17-auto-mode): local, reversible steps run without a card. */
  let auto = deps.auto ?? true
  /** Auto-mode requests waiting on the ignored-path check (`<magus> <requestId>`). */
  const checking = new Set<string>()
  /** The single changed version is being published after the verdict: the turn is not over yet. */
  let publishing = false
  const running = () => turn !== null || vote !== null || merge !== null || deliberating || publishing
  /** A Magus that must answer the current scoring or check with JSON only: its text is not shown as say. */
  const quietReply = (id: MagusId) =>
    (vote?.targets.includes(id) && !(id in vote.scores)) || (merge !== null && merge.stage !== 'merge' && merge.targets.includes(id) && !(id in merge.replies))
  let turnCount = deps.turnNo ?? 0
  /** The turn of the last merge into magi/<conv>, for the Synthesizer's branch state (R1); 0 = none. */
  let lastMerge = deps.lastMerge ?? 0
  /** One Magus changed files: its version is published only if the reply vote passes. */
  let pendingPublish: { sha: string; magus: MagusId } | null = null
  const up = (id: MagusId) => id.toUpperCase()

  /** Ruling S11: each Magus's magi_declare_service proposals made during its answer to this three-Magi turn, by name. */
  const proposals = new Map<MagusId, Map<string, ServiceDecl>>()
  /** Update 2026-12-11: every valid proposal of this turn, in call order, so the last one per name wins across the Magi. */
  const proposalLog: Array<{ magus: MagusId; d: ServiceDecl }> = []

  /** Each Magus's one pending `magi_declare`: bound to its next matching call, dropped on match, when its turn ends and on stop. */
  const declared = new Map<MagusId, Declaration>()
  /** The Magus's declaration when it names this call (it is used up), else undefined. */
  const takeDeclared = (id: MagusId, tool: string, input: Record<string, unknown>): Declaration | undefined => {
    const d = declared.get(id)
    if (!d || !callMatches(d.call, tool, input, magi[id].wt)) return undefined
    declared.delete(id)
    return d
  }
  /** A valid quote: the stream line, and the sentence as shown. */
  const quoted = (id: MagusId, d: Declaration | undefined, call: string): boolean => {
    if (!d?.rule || !quotes(magi[id].specific, d.rule)) return false
    emit({ type: 'system', text: `${up(id)} ${call} authorised by its rule: "${d.rule.replace(/\s+/g, ' ').trim()}"` })
    return true
  }

  /** The operation running now (begin sets it, turnEnd clears it): whether it was a message to all three or to one Magus. */
  let current: Turn | null = null
  /**
   * Spec 2026-12-08-requirements-watcher: a hard step (a publish into the merged version, with its services) runs now, or once the
   * Ticket notice is answered. Not tracked while it waits: flush and say never wait for the user's answer. Dropped (Notify, or a review
   * already queued): `dropped` says why and closes the step.
   */
  const whenFree = (what: string, go: () => Promise<void>, dropped: (why: string) => void) => {
    const h = deps.hold
    if (!h?.held()) return track(go())
    if (reviewQueued()) return dropped(REVIEW_DROP)
    emit({ type: 'system', text: `MAGI holds ${what}: ${TICKET_HOLD}` })
    void h.wait().then(
      () => void (stopping || track(go())),
      (err: Error) => void (stopping || dropped(err.message)),
    )
  }

  /** The drop of an ended turn's reservations while the next queued message waits for it (Task 5 review R2); a message sent meanwhile queues. */
  let draining: Promise<void> | null = null
  /** Stops the Magi at work (one, or all): their turn ends with what they had. */
  const interruptMagi = (magus?: MagusId) => {
    const targets = (magus ? [magus] : IDS).filter((id) => magi[id].busy)
    for (const id of targets) {
      magi[id].interrupted = true
      magi[id].agent.interrupt()
    }
    if (targets.length && merge?.stage === 'score') merge.interrupted = true
    emit({ type: 'system', text: `interrupt sent to ${targets.map((x) => x.toUpperCase()).join(', ') || 'nobody (all idle)'}` })
  }

  /** Closes the current operation and starts the next queued message, if any. */
  const turnEnd = () => {
    declared.clear()
    proposals.clear()
    proposalLog.length = 0
    // Ruling S12: a reservation this turn did not commit frees its port.
    const drop = deps.services ? deps.services.drop() : null
    if (drop) track(drop)
    const ended = current
    current = null
    // Quick fix Q1: a three-Magi turn is over (answers, scores, merge, synthesis, vote): what each Magus left running dies. One Magus
    // alone keeps its processes: its clone is the result (they go when its agent stops, as before).
    if (ended?.to === 'all' && !stopping) for (const id of ended.targets) retire(id)
    // Update 2026-12-11: a turn that published nothing (FAILED, blocked, rejected, refused) while a copy holds unpublished work.
    if (ended?.unpublished?.length && lastMerge !== ended.n && !stopping) emit({ type: 'system', text: UNMERGED })
    emit({ type: 'turn-end' })
    const beginNext = () => {
      const next = queue.shift()
      if (next && !stopping) begin(next.text, next.to, next.files, next.review)
    }
    if (!drop || !queue.length || stopping) return beginNext()
    // Task 5 review R2: the next turn begins once the drop is done, so it never removes a reservation the new turn makes.
    const d: Promise<void> = drop
      .catch(() => {})
      .then(() => {
        if (draining === d) draining = null
        beginNext()
      })
    draining = d
    track(d)
  }

  /**
   * Quick fix Q1: kills every process the Magus left running (a dev server, a watcher) by stopping its agent: the stop reaps its Linux
   * user (agents/start.ts reaping → magi-reap). magi-reap is `kill -1` as the Magus, so it would kill the agent too, and no process
   * tree can be spared safely (a server started by a tool is the agent's own descendant): the agent is stopped on purpose instead and
   * its next turn starts it again on the same session (readyNow resumes it). Queued on `readying`, so that start waits for this stop.
   */
  const retire = (id: MagusId) => {
    const p = (readying[id] ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const m = magi[id]
        // An agent that already exited was reaped then.
        if (stopping || !m.agent.alive()) return
        const old = m.agent
        // Detached first, as in forget(): its exit is not a failure. Its kind, session and cost are kept for the resume.
        magi[id] = { ...m, agent: offline(id), busy: false, interrupted: false, tools: new Map(), lastSay: '' }
        await old.stop()
        deps.services?.agentGone?.(id)
      })
    readying[id] = p
    track(p)
  }

  /** Sessions of any non-Claude agent are stored as `<kind>:<id>`, so a Magus switched to another agent never resumes a foreign session. */
  const saveSession = (id: MagusId, sessionId: string, cost?: number) => {
    const kind = magi[id]?.kind ?? 'claude'
    const stored = kind === 'claude' ? sessionId : `${kind}:${sessionId}`
    if (!sessionId) return
    const changed = sessions[id] !== stored
    if (!changed && (cost === undefined || costs[id] === cost)) return
    // A new session id starts its total from 0 (a resume that fell back to session/new), unless the result brings one.
    const total = cost ?? (changed ? 0 : costs[id])
    sessions[id] = stored
    costs[id] = total
    track(deps.saveSession(id, stored, cost ?? (changed ? 0 : undefined)))
  }
  /**
   * fixes3: a session is saved only once a prompt was sent in it. Every Magus starts when the Conversation opens and its agent reports a
   * new session at once ('init'); saving that one stored a session the agent never kept (no turn in it), whose resume failed later
   * ("Resource not found") with a note that the Magus forgot turns it never had. Per started agent: its session id not saved yet, and
   * whether a prompt went to it.
   */
  const unsaved = new WeakMap<Agent, { sessionId?: string; prompted: boolean }>()
  /** The Magi whose current session has the Ticket's requirements (spec 2026-12-08-ticket-to-conversation). */
  const ticketHad = new Set<MagusId>(deps.ticketHad ?? [])
  /** The started agents whose first prompt already carries the Ticket: a lost resume found after it was queued adds nothing. */
  const ticketQueued = new WeakSet<Agent>()
  /** fixes3: the Magi with a turn in this Conversation (stored history, then each prompt sent here). */
  const withTurns = deps.withTurns ? new Set<MagusId>(deps.withTurns) : null
  const sessionOf = (id: MagusId, kind: AgentKind): string | undefined => {
    const s = sessions[id]
    if (!s) return undefined
    // Agent ids are [A-Za-z0-9._-] (agents/install.ts); a Claude session id has no colon.
    const m = /^([A-Za-z0-9._-]+):(.+)$/.exec(s)
    return (m ? m[1] : 'claude') === kind ? (m ? m[2] : s) : undefined
  }

  const dropApproval = (aid: string, gone: boolean) => {
    const a = approvals.get(aid)
    if (!a) return
    approvals.delete(aid)
    if (![...approvals.values()].some((x) => x.key === a.key)) groups.delete(a.key)
    if (gone) {
      a.resolve?.({ ok: false, message: GONE })
      emit({ type: 'approval-gone', id: aid })
    }
  }

  /** A turn cut by Notify ends here, whatever stage it reached: nothing merged, synthesised, voted or published. */
  const endCut = () => {
    vote = null
    merge = null
    pendingPublish = null
    emit({ type: 'system', text: 'MAGI stopped this turn for the Ticket review: no merge, synthesis or vote.' })
    endDeliberation(true)
  }

  const endDeliberation = (idle: boolean) => {
    deliberating = false
    if (idle) for (const id of IDS) emit({ type: 'status', magus: id, status: 'idle', ifWaiting: true })
    turnEnd()
  }

  /**
   * Records a Magus's final answer to the current turn, or its score in the current vote. `voteText` null = no answer at all
   * (failed, exited, interrupted), with `why` when known: in the vote that Magus abstains. An answer that is not a valid score still objects.
   */
  const settle = (id: MagusId, answer: string, voteText: string | null, why?: string) => {
    if (turn?.targets.includes(id) && !(id in turn.answers)) {
      turn.answers[id] = answer
      if (voteText === null) turn.failed[id] = why ?? answer
      if (turn.targets.every((x) => x in turn!.answers)) finishTurn(turn)
    } else if (merge?.targets.includes(id) && !(id in merge.replies)) {
      merge.replies[id] = voteText
      if (merge.targets.every((x) => x in merge!.replies)) advanceMerge(merge)
    } else if (vote?.targets.includes(id) && !(id in vote.scores)) {
      const v = voteText === null ? null : parseVote(voteText)
      vote.scores[id] = v
      if (voteText === null) {
        vote.abstained[id] = `its scoring failed: ${why ?? 'no answer'}`
        emit({ type: 'vote', magus: id, agreement: null, why: `Abstains: ${vote.abstained[id]}`, abstained: true })
      } else emit({ type: 'vote', magus: id, agreement: v?.agreement ?? null, why: v?.why ?? 'No valid score.' })
      if (vote.targets.every((x) => x in vote!.scores)) finishVote(vote)
    }
  }

  const sayTo = (id: MagusId, content: Content, quiet = false) => {
    const m = magi[id]
    m.busy = true
    m.budgetStopped = false
    m.costlessUsage = false
    m.costedUsage = false
    if (!quiet) emit({ type: 'status', magus: id, status: 'working' })
    const u = unsaved.get(m.agent)
    if (u?.sessionId) saveSession(id, u.sessionId)
    unsaved.set(m.agent, { prompted: true })
    withTurns?.add(id)
    m.agent.send(content)
  }

  function onEvent(id: MagusId, ev: AgentEvent) {
    const m = magi[id]
    const wt = m.wt
    switch (ev.kind) {
      case 'init':
        if (unsaved.get(m.agent)?.prompted) saveSession(id, ev.sessionId)
        else unsaved.set(m.agent, { sessionId: ev.sessionId, prompted: false })
        return
      case 'model':
        // The model the agent reports it runs (never the saved value it may have refused): null = it does not say.
        if (m.kind === null) return
        if (ev.model) lastModels[id] = { kind: m.kind, model: ev.model }
        emit({ type: 'agent', magus: id, kind: m.kind, name: agentName(m.kind), model: ev.model, ...(ev.resumed ? { resumed: true } : {}) })
        return
      case 'say':
        m.lastSay = ev.text
        // A vote answer is raw JSON: it reaches the console as the 'vote' event only.
        if (!quietReply(id)) emit({ type: 'say', magus: id, text: ev.text })
        return
      case 'tool-use':
        m.tools.set(ev.id, callOf(ev.name, ev.input, wt))
        return
      case 'usage':
        emit({ type: 'usage', magus: id, contextTokens: ev.contextTokens })
        // MAGI watches every agent's per-turn total itself (no agent has a budget flag under ACP). Claude reports its cost only at
        // the end of a turn, so for Claude the stop lands as the turn ends. No cost: the Magus still runs (spec decision 4).
        if (m.kind !== null && m.busy) {
          if (ev.costUsd === undefined) m.costlessUsage = true
          else m.costedUsage = true
        }
        if (m.kind !== null && m.busy && !m.budgetStopped && ev.costUsd !== undefined) {
          const budget = Number(deps.budgetUsd)
          if (ev.costUsd >= budget) {
            m.budgetStopped = true
            m.interrupted = true
            emit({ type: 'fail', magus: id, text: `Turn ended: budget reached (${ev.costUsd.toFixed(2)} of ${budget.toFixed(2)} USD)` })
            m.agent.interrupt()
          }
        }
        return
      case 'tool-result':
        emit({ type: 'tool', magus: id, call: m.tools.get(ev.toolUseId) ?? 'Tool', result: short(rel(ev.text, wt), 160) || '(no output)', ok: ev.ok })
        return
      case 'approval': {
        const { tool, input } = ev
        const decl = takeDeclared(id, tool, input)
        // Spec 2026-12-08-requirements-watcher: while a Ticket notice waits, a push or deploy always shows a card, whatever the mode or rule.
        if (deps.hold?.held() && tool === 'Bash' && pushesOrDeploys(String(input.command ?? ''))) return ask(id, ev, auto ? ASKS_FIRST : '', TICKET_HOLD)
        if (auto) {
          // Auto mode: the list decides; "always allow" from manual mode is not consulted (spec 2026-11-17-auto-mode).
          const allow = () => m.agent.answer(ev.requestId, { behavior: 'allow', updatedInput: input })
          // Spec goal 5, in this order: MAGI's guards; a declared danger; a quoted rule of the Magus's specific file; an external tool's hints and name; the auto list.
          const ext = extName(tool)
          const d = ext === null ? autoDecision(tool, input, wt, deps.dataDir) : null
          if (d && !d.allow && d.guard) return ask(id, ev, ASKS_FIRST, decl?.danger)
          if (decl?.danger) return ask(id, ev, ASKS_FIRST, decl.danger)
          if (quoted(id, decl, callOf(tool, input, wt))) return allow()
          if (ext !== null) {
            // Hints not known (the Magus has not listed its tools since an MCP was saved): asks, never the name alone.
            const hints = deps.extHints?.(id, ext)
            return hints !== undefined && extDecision(ext, hints) === 'pass' ? allow() : ask(id, ev, ASKS_FIRST)
          }
          if (!d) return ask(id, ev, ASKS_FIRST)
          const v = deps.versions
          // With no safe version to go back to, only reads run without a card.
          if (!d.allow || (!v && !READ_TOOLS.includes(tool))) return ask(id, ev, ASKS_FIRST)
          if (!d.writes.length || !v) return allow()
          // A request cancelled, a turn that ended or a stop while git answers: the request is gone, nothing to do.
          const key = `${id} ${ev.requestId}`
          checking.add(key)
          const settle = (ignored: boolean) => {
            if (!checking.delete(key) || stopping || !m.busy) return
            if (ignored) ask(id, ev, ASKS_FIRST)
            else allow()
          }
          track(v.ignored(id, d.writes).then(settle, () => settle(true)))
          return
        }
        // Manual mode asks every step; a quoted rule never skips a card here, a declared danger always shows one.
        if (decl?.danger) return ask(id, ev, '', decl.danger)
        if (m.auto.has(tool)) {
          m.agent.answer(ev.requestId, { behavior: 'allow', updatedInput: input })
          turn?.decisions.push({ magus: id, action: callOf(tool, input, wt), as: 'auto-approved' })
          emit({ type: 'system', text: `${id.toUpperCase()} auto-approved ${callOf(tool, input, wt)}` })
          return
        }
        return ask(id, ev)
      }
      case 'approval-cancel':
        checking.delete(`${id} ${ev.requestId}`)
        for (const [aid, a] of approvals) if (a.magus === id && a.requestId === ev.requestId) dropApproval(aid, true)
        return
      case 'result': {
        m.busy = false
        declared.delete(id)
        m.cost = ev.costUsd || m.cost
        saveSession(id, ev.sessionId, ev.sessionCostUsd)
        for (const [aid, a] of approvals) if (a.magus === id) dropApproval(aid, true)
        emit({ type: 'result', magus: id, ok: ev.ok, subtype: ev.subtype, cost: m.cost, contextWindow: ev.contextWindow })
        // Once per turn, at its end: the agent reported usage but no usage of this turn carried a cost (spec decision 4).
        if (m.costlessUsage && !m.costedUsage) emit({ type: 'system', text: `${up(id)} cost not available` })
        m.costlessUsage = false
        m.costedUsage = false
        const stopped = m.interrupted
        m.interrupted = false
        if (stopped) {
          // A stop by the budget watch already showed its own fail line.
          if (!m.budgetStopped) emit({ type: 'system', text: `${id.toUpperCase()} interrupted by the operator` })
          // After a budget stop, a result that is not the plain interrupt is the real reason the turn ended: shown, not hidden behind the budget line.
          else if (!ev.ok && !PLAIN_STOPS.includes(ev.subtype)) emit({ type: 'system', text: `${id.toUpperCase()} ended with ${ev.subtype} after the budget stop${ev.text ? ` · ${short(ev.text)}` : ''}` })
        } else if (!ev.ok) emit({ type: 'fail', magus: id, text: `Turn ended: ${ev.subtype}${ev.text ? ` · ${short(ev.text)}` : ''}` })
        const others = IDS.filter((x) => x !== id && magi[x].busy)
        emit({ type: 'status', magus: id, status: !ev.ok && !stopped ? 'failed' : others.length || deliberating ? 'waiting' : 'idle' })
        if (!others.length && !deliberating) for (const x of IDS) if (x !== id) emit({ type: 'status', magus: x, status: 'idle', ifWaiting: true })
        const answer = stopped ? '(interrupted by the operator, no answer)' : !ev.ok ? `(failed: ${ev.subtype}, no answer)` : ev.text
        if (ev.ok && !stopped && turn?.targets.includes(id) && !(id in turn.answers)) turn.ok.add(id)
        const why = stopped ? 'interrupted by the operator' : `failed: ${ev.subtype}${ev.text ? ` · ${short(ev.text)}` : ''}`
        settle(id, answer, stopped || !ev.ok ? null : ev.text, stopped || !ev.ok ? why : undefined)
        return
      }
      case 'exit':
        m.busy = false
        declared.delete(id)
        // Task 5 review M9: an agent that exits on its own takes its one-Magus services with it.
        deps.services?.agentGone?.(id)
        for (const [aid, a] of approvals) if (a.magus === id) dropApproval(aid, true)
        emit({ type: 'status', magus: id, status: 'offline' })
        emit({ type: 'fail', magus: id, text: `Process exited (code ${ev.code ?? '—'}${ev.signal ? `, ${ev.signal}` : ''}).` })
        settle(id, '(failed: process exited, no answer)', null, `process exited (code ${ev.code ?? '—'}${ev.signal ? `, ${ev.signal}` : ''})`)
        return
    }
  }

  /** The approval card for a tool call; `prefix` says why auto mode asks; `danger` (declared by the Magus) replaces the reason. */
  function ask(id: MagusId, ev: Extract<AgentEvent, { kind: 'approval' }>, prefix = '', danger?: string) {
    const m = magi[id]
    const wt = m.wt
    const { tool, input } = ev
    const aid = randomUUID()
    // Same request = what the operator approves is identical (paths taken relative to each worktree):
    // the command text for Bash (timeouts and descriptions differ between Magi), the full input otherwise.
    const { description: _d, ...same } = input
    const key = tool + rel(tool === 'Bash' ? String(input.command ?? '').trim() : JSON.stringify(same), wt)
    if (!groups.has(key)) groups.set(key, `grp-${randomUUID()}`)
    const group = groups.get(key)!
    const action = String(input.command ?? (input.file_path ? `${tool} ${rel(input.file_path, wt)}` : callOf(tool, input, wt)))
    approvals.set(aid, { magus: id, requestId: ev.requestId, tool, input, group, key, action })
    emit({
      type: 'approval',
      id: aid,
      magus: id,
      tool,
      group,
      action,
      reason: danger ?? input.description ?? (m.lastSay || 'The agent gave no reason.'),
      impact: prefix + impactOf(tool, input, wt),
      alternative: 'Not provided by the agent.',
    })
    emit({ type: 'status', magus: id, status: 'input' })
  }

  /** What the card says the call acts on: only a path inside the worktree is said to be in it. */
  function impactOf(tool: string, input: Record<string, unknown>, wt: string): string {
    if (tool === 'Bash') return "Runs a shell command in the Magus's own worktree."
    const p = input.file_path ?? input.notebook_path ?? input.path
    if (typeof p !== 'string' || !p)
      return `${tool} on ${short(JSON.stringify(input), 100)}${tool.startsWith('mcp__magi__') ? ", through MAGI's MCP server, not in the worktree" : ''}.`
    const full = resolve(wt, p)
    if (full === resolve(wt) || full.startsWith(resolve(wt) + sep)) return `${tool} on ${short(rel(full, wt), 100)} in the Magus's own worktree.`
    return `${tool} on ${short(full, 100)}, outside the Magus's worktree.`
  }

  /** No process: what a Magus holds before its first start, after a failed start, or while its old process stops. */
  const offline = (id: MagusId): Agent => ({ id, alive: () => false, send() {}, interrupt() {}, answer() {}, stop: async () => {}, on() {} })

  /**
   * Reads the Magus's saved config, writes its native files into its config folder, and (re)starts its process
   * when the kind, the model or the files differ from what the running one started with, when it is not running, or when forced.
   * It resumes the native session only when the kind is unchanged. Throws with the Magus and the agent named.
   */
  function ready(id: MagusId, force: boolean): Promise<void> {
    // One at a time per Magus: two starts at once would leave an orphan process.
    const p = (readying[id] ?? Promise.resolve()).catch(() => {}).then(() => readyNow(id, force))
    readying[id] = p
    return p
  }
  const readying: Partial<Record<MagusId, Promise<void>>> = {}
  /** S-04: the start notes shown in this Conversation (`<magus>:<kind>:<note>`), the stored ones included. */
  const notesShown = new Set((deps.notesShown ?? []).map((n) => `${n.magus}:${n.kind}:${n.note}`))
  /** S-11: the last model each Magus's agent reported (a resumed session that names none still runs it, as far as MAGI knows). */
  const lastModels: Partial<Record<MagusId, { kind: AgentKind; model: string }>> = { ...(deps.lastModels ?? {}) }
  /** The agent kind last named on each Magus's card (fix: wrong agent label). */
  const shownKind: Partial<Record<MagusId, AgentKind>> = {}
  const agentName = (kind: AgentKind) => MAGI_ENTRIES.find((e) => e.id === kind)?.name ?? kind
  /** The agent line without a model: the model is not known until the started process reports it. */
  const announce = (id: MagusId, kind: AgentKind) => {
    shownKind[id] = kind
    emit({ type: 'agent', magus: id, kind, name: agentName(kind) })
  }
  async function readyNow(id: MagusId, force: boolean): Promise<void> {
    let kind: AgentKind | undefined
    try {
      const cfg = await deps.configFor(id)
      kind = cfg.kind
      // MAGI itself stopped: nothing starts and nothing is reported (the Magus's processes are going away on purpose).
      if (stopping) return
      // The card names the agent this Magus is set to run, before anything can refuse it (fix round 1, I2): no model yet, the started
      // process reports the one it runs ('model' event, I1). Once per change of agent, and again at each (re)start below.
      let announced = false
      if (shownKind[id] !== cfg.kind) {
        announce(id, cfg.kind)
        announced = true
      }
      // Availability fails closed: no check, or no answer for this kind, means it is not available.
      const can = deps.available()[cfg.kind]
      if (!can?.available) throw new Error(can?.why ?? 'unavailable')
      const ws = deps.workspace[id]
      const mcp = deps.mcp?.[id]
      const sig = createHash('sha256').update(JSON.stringify([cfg.kind, cfg.model, cfg.files.general, cfg.files.role, cfg.files.advanced])).digest('hex')
      const cur = magi[id]
      // Same files as the running process started with: nothing to write, nothing to restart.
      if (!force && cur.agent.alive() && cur.kind === cfg.kind && cur.sig === sig) return
      // A restart (a new model, files or tools): the model shown is unknown again until the new process reports it.
      if (!announced) announce(id, cfg.kind)
      // The native files are still written (the settings locks); an agent with no native route gets none.
      const native = MAGI_ENTRIES.find((e) => e.id === cfg.kind)?.native ?? null
      writeAgentFiles(native, ws.configDir, { ...cfg.files, ports: deps.servicePorts ?? null }, { mcp: { url: mcp?.url ?? '', token: mcp?.token ?? '' }, dataDir: deps.dataDir, worktree: ws.cwd }, { own: deps.own ?? noOwnership, id })
      const apiKey = readKeys()[cfg.kind]
      if (!apiKey) throw new Error(noKey(join(deps.dataDir, KEY_FILE[cfg.kind] ?? `<the ${cfg.kind} key file>`)))
      // The old process is idle (no turn is running here): detach it first, so its exit is not read as a failure.
      const old = cur.agent
      const wasAlive = old.alive()
      cur.agent = offline(id)
      await old.stop()
      if (wasAlive) deps.services?.agentGone?.(id)
      if (stopping) return
      // Called by the driver once per session start when the instructions go as a message; a replaced process says nothing.
      let started: Agent | undefined
      const startKind = cfg.kind
      // S-04: each note once per Conversation, Magus and agent kind (Q1 restarts every Magus after every three-Magi turn).
      const noteOnce = (note: StartNote, text: string) => {
        const key = `${id}:${startKind}:${note}`
        if (!started || magi[id].agent !== started || stopping || notesShown.has(key)) return
        notesShown.add(key)
        emit({ type: 'system', text, note, about: id, kind: startKind })
      }
      const onInstructionsAsMessage = () => noteOnce('instructions-as-message', `${up(id)} instructions sent as a message, less reliable`)
      // Called by the driver when the saved session could not be resumed and a new one started (spec goal 1, resume row).
      // fixes3: a Magus with no turn here loses nothing: the new session starts silently (the driver still logs why).
      // Spec 2026-12-08: the new session does not remember the Ticket either: its text goes back to the driver, before the next prompt.
      const onSessionLost = (reason: string): string | undefined => {
        const ticket = ticketHad.has(id) && !(started && ticketQueued.has(started)) ? (deps.ticket?.() ?? undefined) : undefined
        if (withTurns === null || withTurns.has(id))
          noteOnce('session-lost', `${up(id)}: the earlier session could not be resumed (${short(reason, 200)}); this Magus does not remember the previous turns.`)
        return ticket
      }
      // A session started without a resume does not have the Ticket: the runtime sends it with the next prompt.
      if (!sessionOf(id, cfg.kind)) ticketHad.delete(id)
      const agent = deps.startFor(cfg.kind)({
        id,
        kind: cfg.kind,
        cwd: ws.cwd,
        configDir: ws.configDir,
        instructions: renderInstructions(cfg.files.general, cfg.files.role, deps.servicePorts ?? null),
        model: cfg.model,
        budgetUsd: deps.budgetUsd,
        apiKey,
        ...(sessionOf(id, cfg.kind) ? { resume: sessionOf(id, cfg.kind), resumeCost: costs[id] ?? 0 } : {}),
        ...(sessionOf(id, cfg.kind) && lastModels[id]?.kind === cfg.kind ? { resumeModel: lastModels[id]!.model } : {}),
        ...(mcp ? { mcp } : {}),
        ...(deps.readDirs?.[id]?.length ? { readDirs: deps.readDirs[id] } : {}),
        onInstructionsAsMessage,
        onSessionLost,
      })
      started = agent
      magi[id] = { ...cur, agent, kind: cfg.kind, sig, busy: false, interrupted: false, tools: new Map(), lastSay: '', specific: cfg.files.role }
      agent.on((ev) => {
        if (magi[id].agent === agent && !stopping) onEvent(id, ev)
      })
    } catch (err) {
      if (stopping) return
      throw new Error(`${up(id)}${kind ? ` (${kind})` : ''} could not start: ${short((err as Error)?.message ?? err, 200)}`)
    }
  }

  function finishTurn(t: Turn) {
    turn = null
    if (t.review) {
      // The Ticket review: the answers are shown as they are; nothing is merged, synthesised or voted.
      for (const id of t.targets) emit({ type: 'reply', magus: id, text: t.answers[id], review: true })
      return endDeliberation(true)
    }
    if (t.to !== 'all') {
      const id = t.to
      emit({ type: 'reply', magus: id, text: t.answers[id] })
      const v = deps.versions
      const start = t.start?.[id]
      if (!v || !start || stopping) return turnEnd()
      // Update 2026-12-11: the Magus's own version is what gets published, so its change is what its copy holds beyond the last
      // published version, whatever turn made it.
      const base = t.base ?? start
      // A Magus alone: its result goes to the merged version (spec 2026-11-17-auto-mode, goal 3).
      publishing = true
      const closeTurn = () => {
        publishing = false
        if (!stopping) turnEnd()
      }
      if (!t.ok.has(id)) {
        // Failed: nothing is recorded or published; work it committed earlier is still unpublished (the notice).
        track(
          (async () => {
            if (await v.changed(id, base).catch(() => false)) t.unpublished = [id]
            closeTurn()
          })(),
        )
        return
      }
      whenFree(
        `${up(id)}'s version`,
        async () => {
          try {
            const head = await v.snapshot(id, `MAGI: ${up(id)} answer, turn ${t.n}`)
            if (!stopping && (await v.changed(id, base))) {
              t.unpublished = [id]
              const pub = await v.published()
              if (pub && !(await v.contains(id, pub)))
                emit({ type: 'system', text: `MAGI did not publish ${up(id)}'s version: its branch no longer contains ${plainFolder() ? 'the merged version' : branchOf(deps.convId)}. The work stays in its worktree.` })
              else if (!stopping) {
                await v.publish(head)
                await considerHeads({ [id]: head })
                // stop() already closed the turn: no MERGE line after it. S-13: lastMerge only with the stored merge-done.
                if (!stopping) {
                  lastMerge = t.n
                  emit({ type: 'merge-done', branch: branchOf(deps.convId), single: true, alone: true, magus: id, applied: 0, rejected: 0, ...folderMark() })
                }
              }
            }
          } catch (err) {
            emit({ type: 'system', text: `MAGI could not publish ${up(id)}'s version: ${short((err as Error)?.message ?? err)}` })
          }
          closeTurn()
        },
        (why) => {
          emit({ type: 'system', text: `MAGI did not publish ${up(id)}'s version: ${why}. The work stays in its worktree.` })
          closeTurn()
        },
      )
      return
    }
    if (t.cut) return endCut()
    // Only one Magus answered: the user decides whether it goes on alone, before any merge or vote (user decision 2026-12-04).
    const left = t.targets.filter((id) => t.ok.has(id) && magi[id].agent.alive())
    if (left.length === 1 && !t.alone) {
      const others = Object.fromEntries(t.targets.filter((id) => id !== left[0]).map((id) => [id, t.failed[id] ?? 'its process is no longer running']))
      return askAlone(t, left[0], others, () => deliberate(t))
    }
    deliberate(t)
  }

  /**
   * Update 2026-12-11: the Magi whose copy holds unpublished work, for the notice: the changers, the kept copies, and any Magus not
   * recorded (failed) whose committed head differs from the last published version (no snapshot of a failed Magus, as before).
   */
  async function unpublishedOf(t: Turn, changers: MagusId[], recorded: boolean): Promise<MagusId[]> {
    const v = deps.versions
    const out = [...changers, ...(t.kept ?? []).filter((id) => !changers.includes(id))]
    if (!v || !recorded || !t.base) return out
    for (const id of t.targets.filter((x) => !(x in (t.heads ?? {})) && !out.includes(x))) if (await v.changed(id, t.base).catch(() => false)) out.push(id)
    return out
  }

  /** An 'all' turn after the answers: the merge of the versions (when two or more changed files), then the Synthesizer and the vote. */
  function deliberate(t: Turn) {
    if (deps.versions && t.start) {
      const v = deps.versions
      const start = t.start
      track(
        (async () => {
          const changers: MagusId[] = []
          const heads: Partial<Record<MagusId, string>> = {}
          let recorded = true
          try {
            // Update 2026-12-11: a changer is a Magus whose copy differs from the last published version, not one that changed files
            // in this turn: work left by a FAILED or unpublished turn is merged now. The snapshot respects .gitignore, so ignored build
            // output (node_modules, dist) never counts: the same rule as the merge.
            // A kept copy does not build on the merged version: its diff would undo it, so it is not merged this turn.
            for (const id of t.targets.filter((x) => t.ok.has(x))) {
              heads[id] = await v.snapshot(id, `MAGI: ${up(id)} answer, turn ${t.n}`)
              if (start[id] && !t.kept?.includes(id) && (await v.changed(id, sinceOf(t, id)))) changers.push(id)
            }
            t.heads = heads
          } catch (err) {
            emit({ type: 'system', text: `MAGI could not record the Magi's versions: ${short((err as Error)?.message ?? err)}` })
            changers.length = 0
            recorded = false
          }
          // For the notice only: a Magus that failed is not recorded, but work it committed earlier is still unpublished.
          t.unpublished = await unpublishedOf(t, changers, recorded)
          if (stopping) return
          if (t.cut) return endCut()
          if (changers.length === 1) pendingPublish = { sha: heads[changers[0]]!, magus: changers[0] }
          if (changers.length >= 2) return startMerge(t, changers, heads)
          // Update 2026-12-11: no copy differs from the last published version, so there is nothing to publish: the declared services
          // start now, before the Synthesizer (as after a published merge), so the reply carries their real state.
          if (!changers.length && recorded && !t.kept?.length) {
            await serveUnchanged()
            if (stopping) return
            if (t.cut) return endCut()
          }
          synthesize(t, '')
        })(),
      )
      return
    }
    synthesize(t, '')
  }

  /** Several Magi changed files: each live Magus scores the others' versions (spec, step 2). */
  async function startMerge(t: Turn, changers: MagusId[], heads: Partial<Record<MagusId, string>>) {
    const v = deps.versions!
    const versions: Partial<Record<MagusId, VersionInfo>> = {}
    try {
      for (const id of changers) versions[id] = { magus: id, branch: `magus/${id}-${deps.convId}`, commit: heads[id]!, diff: await v.diff(id, sinceOf(t, id)) }
    } catch (err) {
      return mergeFailed(t, `MAGI could not read the versions: ${short((err as Error)?.message ?? err)}`)
    }
    // S-09: a Magus whose answer failed does not score (a wasted paid call).
    const canScore = (id: MagusId) => t.ok.has(id) && magi[id].agent.alive()
    // Review Focus 2: each scorer gets the other changers' commits in its own clone first (a cut diff says "git show <commit>").
    for (const id of t.targets.filter(canScore)) await shareTo(id, changers)
    if (stopping || turn !== null || !deliberating) return
    const scorers = t.targets.filter(canScore)
    merge = { t, stage: 'score', round: 0, changers, versions, targets: scorers, replies: {}, list: [], sha: '', services: new Map() }
    emit({ type: 'merge-start', changers })
    if (!scorers.length) return advanceMerge(merge)
    for (const id of scorers) sayTo(id, [{ type: 'text', text: scoreAsk(t.question, changers.filter((x) => x !== id).map((x) => versions[x]!)) }], true)
  }

  /** Moves the merge on once everyone it waited for has answered. */
  function advanceMerge(mg: Merge) {
    if (mg.t.cut) return endCut()
    if (mg.stage === 'score') {
      if (mg.interrupted) return mergeFailed(mg.t, 'interrupted by the operator.')
      const peer: PeerScores = {}
      for (const s of mg.targets) {
        const r = parseScores(mg.replies[s], mg.changers.filter((x) => x !== s))
        peer[s] = r ? Object.fromEntries(Object.entries(r).map(([k, x]) => [k, x!.score])) : null
      }
      const live = mg.changers.filter((id) => magi[id].agent.alive())
      if (!live.length) return mergeFailed(mg.t, 'no Magus that changed files is still running.')
      mg.integrator = pickIntegrator(live, peer)
      const totals = Object.fromEntries(mg.changers.map((id) => [id, IDS.filter((s) => s !== id).reduce((a, s) => a + (peer[s]?.[id] ?? 0), 0)]))
      emit({ type: 'merge-scores', integrator: mg.integrator, totals })
      return runMerge(mg, 1, [])
    }
    if (mg.stage === 'merge') {
      const who = mg.integrator!
      const reply = mg.replies[who]
      if (reply === null || reply === undefined) return mergeFailed(mg.t, `${up(who)} failed or was interrupted while merging.`, who)
      const list = parseImprovements(reply)
      if (!list) return mergeFailed(mg.t, `${up(who)} gave no valid list of improvements.`, who)
      mg.list = list
      track(
        (async () => {
          const v = deps.versions!
          let merged: VersionInfo
          try {
            mg.sha = await v.snapshot(who, `MAGI: merged version, turn ${mg.t.n}, round ${mg.round}`)
            merged = { magus: who, branch: `magus/${who}-${deps.convId}`, commit: mg.sha, diff: await v.diff(who, sinceOf(mg.t, who)) }
          } catch (err) {
            return mergeFailed(mg.t, `MAGI could not record the merged version: ${short((err as Error)?.message ?? err)}`, who)
          }
          if (merge !== mg) return
          mg.merged = merged
          const checkers = mg.changers.filter((id) => id !== who && magi[id].agent.alive())
          // Each checker gets the merged commit in its own clone before its ask.
          for (const id of checkers) await shareTo(id, [who])
          if (merge !== mg) return
          mg.stage = 'check'
          mg.targets = checkers
          mg.replies = {}
          if (!checkers.length) return mergeDone(mg)
          // Review M4: the declared services are part of what the checkers judge.
          for (const id of checkers) sayTo(id, [{ type: 'text', text: checkAsk(merged, mg.versions[id]!, list, declsOf(mg), { question: mg.t.question, round: mg.round }) }], true)
        })(),
      )
      return
    }
    // check
    const reasons: Partial<Record<MagusId, string>> = {}
    const objectors: MagusId[] = []
    for (const id of mg.targets) {
      const reply = mg.replies[id]
      // Spec step 4: a checker that fails or stops during the check is dropped, not counted as an objection.
      if (reply === null || reply === undefined) {
        emit({ type: 'merge-dropped', magus: id })
        if (!(mg.abstained ??= []).includes(id)) mg.abstained.push(id)
        continue
      }
      const s = reply == null ? null : parseVote(reply)
      emit({ type: 'merge-check', magus: id, agreement: s?.agreement ?? null, why: s?.why ?? 'No valid score.' })
      if (!s || s.agreement < STOP_BELOW) {
        objectors.push(id)
        reasons[id] = s?.why ?? 'No valid score.'
      }
    }
    if (!objectors.length) return mergeDone(mg)
    if (mg.round < MERGE_ROUNDS) return runMerge(mg, mg.round + 1, objectors.map((id) => ({ magus: id, why: reasons[id]! })))
    merge = null
    if (deps.services) track(deps.services.drop())
    // S-08: a checker dropped during a check is named too.
    const abstained = mg.abstained ?? []
    emit({ type: 'merge-blocked', objectors, reasons, ...(abstained.length ? { abstained } : {}) })
    const absent = abstained.length ? `; ${abstained.map(up).join(', ')} abstained (failed or stopped during a check)` : ''
    // A retried merge has no Synthesizer: it ends blocked with its own verdict.
    if (mg.t.retry) return endBlocked(mg.t, { objectors, reasons })
    synthesize(mg.t, mergeSummary({ blocked: `${objectors.map(up).join(', ')} object after ${MERGE_ROUNDS} rounds: ${objectors.map((id) => reasons[id]).join('; ')}${absent}` }), { objectors, reasons })
  }

  /** The integrator merges (again, with the objections after a failed check). */
  function runMerge(mg: Merge, round: number, objections: Array<{ magus: MagusId; why: string }>) {
    const who = mg.integrator!
    if (!magi[who].agent.alive()) return mergeFailed(mg.t, `${up(who)} is no longer running.`, who)
    mg.stage = 'merge'
    mg.round = round
    mg.targets = [who]
    mg.replies = {}
    emit({ type: 'merge-round', round, integrator: who })
    const others = mg.changers.filter((x) => x !== who).map((x) => mg.versions[x]!)
    track(
      (async () => {
        // The integrator reads the other versions with git show: their commits go into its own clone first.
        await shareTo(who, mg.changers)
        if (merge !== mg || stopping) return
        // S-49: checked again after the share, which takes time: the ask never goes to a dead agent.
        if (!magi[who].agent.alive()) return mergeFailed(mg.t, `${up(who)} is no longer running.`, who)
        sayTo(who, [{ type: 'text', text: mergeAsk(mg.t.question, mg.versions[who]!, others, objections, !!deps.servicePorts) }])
      })(),
    )
  }

  /** Brings the `from` Magi's commits into `to`'s clone; a failure is said and the ask still goes out (it holds the diffs). */
  async function shareTo(to: MagusId, from: MagusId[]) {
    const peers = from.filter((x) => x !== to)
    if (!peers.length || !deps.versions) return
    try {
      await deps.versions.share(to, peers)
    } catch (err) {
      emit({ type: 'system', text: `MAGI could not give ${up(to)} the other Magi's commits: ${short((err as Error)?.message ?? err)}` })
    }
  }

  function mergeDone(mg: Merge) {
    whenFree(
      'the merged version',
      async () => {
        if (merge !== mg || stopping) return
        try {
          await deps.versions!.publish(mg.sha)
        } catch (err) {
          return mergeFailed(mg.t, `MAGI could not publish the merged version: ${short((err as Error)?.message ?? err)}`)
        }
        if (merge !== mg) return
        merge = null
        await considerHeads({ ...mg.t.heads, [mg.integrator!]: mg.sha })
        const applied = mg.list.filter((i) => i.status === 'applied').length
        const branch = branchOf(deps.convId)
        lastMerge = mg.t.n
        emit({ type: 'merge-done', branch, single: false, applied, rejected: mg.list.length - applied, ...folderMark() })
        // Spec §5: after the publish and before the Synthesizer, the integrator's declarations and every merged service.
        await startServices(declsOf(mg))
        if (stopping) return
        if (mg.t.retry) return endRetried(mg.t)
        synthesize(mg.t, mergeSummary({ branch, folder: plainFolder(), integrator: mg.integrator!, list: mg.list, files: filesOf(mg.merged?.diff ?? '') }))
      },
      (why) => void (merge === mg && mergeFailed(mg.t, `MAGI did not publish the merged version: ${why}`)),
    )
  }

  /**
   * The merged result's declarations: the integrator's during the merge; none then (S-21), the ones it made during its own answer (an
   * integrator that declared there and skipped the re-ask must not lose its service).
   */
  function declsOf(mg: Merge): ServiceDecl[] {
    if (mg.services.size) return [...mg.services.values()]
    // Minor 9: an explicit "no service" during the merge is an answer, not a missing one.
    if (mg.noService) return []
    return [...(proposals.get(mg.integrator!)?.values() ?? [])]
  }

  /** A three-Magi result was published: its declarations are committed and every merged service restarts; problems are said. */
  async function startServices(decls: ServiceDecl[]) {
    const s = deps.services
    if (!s) return
    try {
      for (const p of await s.publish(decls)) emit({ type: 'system', text: p })
    } catch (err) {
      emit({ type: 'system', text: `MAGI could not start the merged services: ${short((err as Error)?.message ?? err)}` })
    }
  }

  /**
   * Update 2026-12-11: a three-Magi turn where no Magus changed a file. The services declared during the answers (the last valid
   * declaration per name, across the Magi) start as merged services from the Conversation's branch head, or the Project's head (`HEAD`)
   * when there is no branch yet: the Hub picks the source. Problems are said. Nothing declared: nothing runs.
   */
  async function serveUnchanged() {
    const s = deps.services
    if (!s?.serve || !proposalLog.length) return
    const last = new Map<string, ServiceDecl>()
    for (const { d } of proposalLog) {
      last.delete(d.name)
      last.set(d.name, d)
    }
    try {
      for (const p of await s.serve([...last.values()])) emit({ type: 'system', text: p })
    } catch (err) {
      emit({ type: 'system', text: `MAGI could not start the declared services: ${short((err as Error)?.message ?? err)}` })
    }
  }

  /** Update 2026-12-11: a publish took these heads into account; a failed record is said, the publish stands. */
  async function considerHeads(heads: Partial<Record<MagusId, string>>) {
    try {
      await deps.versions!.consider(heads)
    } catch (err) {
      emit({ type: 'system', text: `MAGI could not record which versions the publish took into account: ${short((err as Error)?.message ?? err)}` })
    }
  }

  /** No merged version: the reply still comes, then the turn ends blocked. */
  function mergeFailed(t: Turn, text: string, who?: MagusId) {
    if (stopping) return
    merge = null
    if (deps.services) track(deps.services.drop())
    emit({ type: 'merge-failed', text })
    const blocked: Blocked = { objectors: [], reasons: who ? { [who]: text } : {}, failed: who ? [who] : [] }
    // A retried merge has no Synthesizer (it would cost a call for a reply already given): the same FAILED verdict, at once.
    if (t.retry) return endBlocked(t, blocked)
    synthesize(t, mergeSummary({ blocked: text }), blocked)
  }

  /** A retried merge was published: every Magus passes, and the verdict says it was a retry (no reply vote ran). */
  function endRetried(t: Turn) {
    deliberating = false
    for (const id of t.targets) emit({ type: 'status', magus: id, status: 'pass' })
    emit({ type: 'verdict', ok: true, objectors: [], retried: true })
    turnEnd()
  }

  /** Update 2026-12-19: see Runtime.retryMerge. */
  async function retryMerge(question: string, prefer?: MagusId): Promise<{ ok: true } | { ok: false; reason: string }> {
    const v = deps.versions
    if (stopping) return { ok: false, reason: 'this Conversation is stopped' }
    if (!v) return { ok: false, reason: 'this Conversation has no versions: there is no merge to retry' }
    if (running() || draining || queue.length || approvals.size) return { ok: false, reason: 'a turn is running: wait for it to end' }
    // Claimed now, before any await: a message sent while the merge reruns queues behind it.
    deliberating = true
    const t: Turn = { question, to: 'all', targets: IDS, answers: {}, decisions: [], n: turnCount, ok: new Set(), failed: {}, retry: true }
    current = t
    vote = null
    pendingPublish = null
    proposals.clear()
    proposalLog.length = 0
    const refuse = (reason: string) => {
      deliberating = false
      current = null
      const next = queue.shift()
      if (next && !stopping) begin(next.text, next.to, next.files, next.review)
      return { ok: false as const, reason }
    }
    const changers: MagusId[] = []
    try {
      await prepareVersions(t, v)
      if (!t.start) return refuse("MAGI could not read the Magi's versions")
      t.heads = { ...t.start }
      // The same rule as a turn: a changer is a Magus whose copy differs from the last published version (a kept copy is left out).
      for (const id of IDS) if (!t.kept?.includes(id) && (await v.changed(id, sinceOf(t, id)))) changers.push(id)
    } catch (err) {
      return refuse(`MAGI could not read the Magi's versions: ${short((err as Error)?.message ?? err)}`)
    }
    if (stopping) return refuse('this Conversation is stopped')
    if (changers.length < 2) return refuse('fewer than two Magi hold unpublished changes: there is nothing to merge')
    // Only the Magi that take part are started (the ones of a closed turn are gone).
    await Promise.all(
      changers.map((id) =>
        ready(id, false).catch((err: Error) => {
          if (stopping) return
          emit({ type: 'start-failed', magus: id, text: err.message })
          emit({ type: 'status', magus: id, status: 'offline' })
        }),
      ),
    )
    if (stopping) return { ok: true }
    const live = changers.filter((id) => magi[id].agent.alive())
    const integrator = live.length ? (prefer && live.includes(prefer) ? prefer : pickIntegrator(live, {})) : undefined
    emit({ type: 'merge-retry', changers, ...(integrator ? { integrator } : {}) })
    if (!integrator) {
      merge = { t, stage: 'score', round: 0, changers, versions: {}, targets: [], replies: {}, list: [], sha: '', services: new Map() }
      mergeFailed(t, 'no Magus that changed files is still running.')
      return { ok: true }
    }
    const versions: Partial<Record<MagusId, VersionInfo>> = {}
    merge = { t, stage: 'score', round: 0, changers, versions, targets: [], replies: {}, list: [], sha: '', services: new Map(), integrator }
    try {
      for (const id of changers) versions[id] = { magus: id, branch: `magus/${id}-${deps.convId}`, commit: t.heads![id]!, diff: await v.diff(id, sinceOf(t, id)) }
    } catch (err) {
      mergeFailed(t, `MAGI could not read the versions: ${short((err as Error)?.message ?? err)}`)
      return { ok: true }
    }
    if (stopping || merge?.t !== t) return { ok: true }
    runMerge(merge, 1, [])
    return { ok: true }
  }

  function endBlocked(t: Turn, b: Blocked) {
    deliberating = false
    for (const id of t.targets) emit({ type: 'status', magus: id, status: b.failed?.includes(id) ? 'failed' : b.objectors.includes(id) ? 'blocked' : 'pass' })
    const failed = b.failed ? { failed: true, failedAt: 'merge', failedMagi: b.failed } : {}
    emit({ type: 'verdict', ok: false, objectors: b.objectors, ...failed, reasons: b.reasons })
    turnEnd()
  }

  /** A plain-folder Conversation (S-07): MAGI keeps its merged version in its store and the user takes it with Apply. */
  function plainFolder(): boolean {
    return !!deps.versions?.folder
  }
  /** Marks a merge-done of a plain-folder Conversation, so the page shows Apply instead of a branch name (Task 3). */
  function folderMark(): { folder?: true } {
    return plainFolder() ? { folder: true } : {}
  }

  /**
   * The Conversation's merged result as it stands on magi/<conv> now, for the Synthesizer, every 'all' turn, merge or not (R1, user
   * 2026-12-04: a turn that merged nothing got a reply with no branch facts, built on the Magi's disagreeing claims). Never fails: a
   * branch that cannot be read is said so. Empty without versions (no merge at all).
   */
  async function branchState(t: Turn): Promise<string> {
    const v = deps.versions
    if (!v) return ''
    const branch = branchOf(deps.convId)
    // S-07 ruling 15: a plain folder has no branch for the user; the same facts are said as "the merged version" and its Apply.
    const plain = plainFolder()
    const it = plain ? 'the merged version' : 'the branch'
    const lines: string[] = []
    let exists = false
    try {
      const s = await v.merged()
      exists = s.exists
      // S-14: the user may delete the branch after a merge: never "nothing has been merged" next to "last merge in turn N".
      if (plain) {
        if (!s.exists) lines.push('Nothing has been merged in this Conversation yet. MAGI keeps the merged version itself; the folder changes only when the user presses Apply.')
        else {
          const applied = await v.folder!.changes().then((f) => f.applied, () => null)
          lines.push(`MAGI keeps the merged version of this folder; applied to the folder: ${applied === null ? 'not known' : applied ? 'yes' : 'no'}.`)
          lines.push(s.top.length ? 'Top-level folders and files it changes from the folder as this Conversation began:' : 'It changes nothing from the folder as this Conversation began.')
          lines.push(...bounded(s.top, (k) => `… and ${k} more`))
        }
      } else if (!s.exists && lastMerge) lines.push(`Branch ${branch} was removed after the merge in turn ${lastMerge}.`)
      else if (!s.exists) lines.push(`Branch ${branch} does not exist yet: nothing has been merged in this Conversation.`)
      else {
        lines.push(`Branch ${branch} exists.`)
        lines.push(s.top.length ? "Top-level folders and files it changes from the Project's base:" : "It changes nothing from the Project's base.")
        lines.push(...bounded(s.top, (k) => `… and ${k} more`))
      }
    } catch (err) {
      lines.push(plain ? `MAGI could not read the merged version: ${short((err as Error)?.message ?? err)}` : `MAGI could not read branch ${branch}: ${short((err as Error)?.message ?? err)}`)
    }
    if (lastMerge && exists) lines.push(`The last merge into it was in turn ${lastMerge}${lastMerge === t.n ? ' (this turn)' : ''}.`)
    else if (exists) lines.push('The turn of the last merge into it is not known.')
    if (lastMerge !== t.n) {
      if (pendingPublish) {
        const who = pendingPublish.magus
        // S-12: the Synthesizer is told <branch_state> is right: without this it may say the single changer's work is absent.
        lines.push(`${up(who)}'s copy differs from the last published version (changes from this turn, or from an earlier turn that were never published): its version goes to ${plain ? 'the merged version' : 'this branch'} only if the reply vote passes. Describe ${up(who)}'s work as pending the vote, not as absent.`)
        try {
          const since = t.base ?? t.start?.[who]
          if (since) lines.push(`<pending_files magus="${up(who)}">`, ...bounded(filesOf(await v.diff(who, since)), (k) => `… and ${k} more files`), '</pending_files>')
        } catch (err) {
          lines.push(`MAGI could not read ${up(who)}'s files: ${short((err as Error)?.message ?? err)}`)
        }
      } else if (exists) lines.push(`This turn (turn ${t.n}) merged nothing: ${it} is as the last merge left it.`)
    }
    return ['', '<branch_state>', ...lines, '</branch_state>'].join('\n')
  }

  /**
   * The Conversation's merged services for the Synthesizer (spec §5): name, address and state now, plus, with a single changer, its
   * proposals that start only if the vote passes. Empty without a service pool or with nothing to list.
   */
  async function servicesBlock(): Promise<string> {
    const s = deps.services
    if (!s) return ''
    const attr = (v: string) => String(v).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
    const lines: string[] = []
    // Ruling S12: a single changer's proposals have their port reserved already; they start only if the vote passes.
    const pending = pendingPublish ? [...(proposals.get(pendingPublish.magus)?.values() ?? [])] : []
    try {
      // Update 2026-12-11 (no dead links): an address only for a running service; any other state comes with its reason.
      for (const r of await s.list(pending))
        lines.push(`<service name="${attr(r.name)}" state="${attr(r.state)}"${r.address ? ` address="${attr(r.address)}"` : ''}${r.reason ? ` reason="${attr(r.reason)}"` : ''}/>`)
    } catch (err) {
      lines.push(`MAGI could not read the services: ${short((err as Error)?.message ?? err)}`)
    }
    return lines.length ? ['', '<services>', ...lines, '</services>'].join('\n') : ''
  }

  /** The MAGI reply from the final answers (plus the merge outcome, when there is one). */
  function synthesize(t: Turn, merge: string, blocked?: Blocked) {
    if (t.cut) return endCut()
    emit({ type: 'synth-start' })
    const answers = t.targets.map((id) => `<answer magus="${id.toUpperCase()}" role="${RANK[id]}">\n${t.answers[id]}\n</answer>`).join('\n') + decisionsOf(t.decisions)
    track(
      (async () => {
        const input = answers + merge + (await branchState(t)) + (await servicesBlock())
        return { input, r: await deps.synth(t.question, input) }
      })().then(
        ({ input, r }) => {
          emit({ type: 'synth', text: r.text || '(empty synthesis)', model: r.model, cost: r.costUsd ?? 0 })
          // Spec 2026-12-09-synthesizer-any-agent: an agent that reports no cost (Codex) is said, as for the Magi.
          if (r.costUsd === null) emit({ type: 'system', text: 'Synthesizer cost not available' })
          if (t.cut) endCut()
          else if (blocked) endBlocked(t, blocked)
          else if (r.text) startVote(t, r.text, input)
          else endDeliberation(true)
        },
        (err) => {
          // The notice names the agent the Synthesizer ran on (spec 2026-12-09-synthesizer-any-agent).
          const who = err instanceof SynthError ? ` (${err.agent})` : ''
          emit({ type: 'system', text: `Synthesizer failed${who}: ${short(err?.message ?? err)}` })
          if (blocked) endBlocked(t, blocked)
          else endDeliberation(true)
        },
      ),
    )
  }

  /**
   * Only `who` can still decide: a card asks the user whether it goes on alone, in auto mode too (it is the user's call, like a file
   * outside the Project). Yes → `go` (that Magus decides alone, the result is PARTIAL); no or no answer → the turn ends, nothing merged.
   */
  function askAlone(t: Turn, who: MagusId, others: Partial<Record<MagusId, string>>, go: () => void) {
    const why = `Only ${up(who)} is working; the others are not (${IDS.filter((id) => id in others).map((id) => `${up(id)}: ${others[id]}`).join('; ')}).`
    // Not tracked: flush() must not wait for the user's answer (the card is in the stream once flushed).
    void card(who, { action: 'Continue with only one Magus?', reason: why, impact: `Yes: ${up(who)} decides alone and the answer is PARTIAL (1/3). No: MAGI stops here and merges nothing.`, alwaysAsk: true }, 'magi_one_magus')
      .then((r) => {
        if (stopping) return
        emit({ type: 'status', magus: who, status: 'waiting' })
        if (r.ok) {
          t.alone = true
          return go()
        }
        vote = null
        pendingPublish = null
        const end = () => {
          deliberating = false
          emit({ type: 'status', magus: who, status: 'idle' })
          emit({ type: 'verdict', ok: false, objectors: [], abstained: others, declined: who })
          turnEnd()
        }
        // Update 2026-12-11: refused before the versions were recorded: the one Magus left is recorded now, so the notice can say
        // whether a copy holds unpublished work. Still deliberating meanwhile, so a new message queues.
        if (t.unpublished || !deps.versions || !t.start) return end()
        track(
          (async () => {
            let recorded = true
            const changers: MagusId[] = []
            try {
              const heads: Partial<Record<MagusId, string>> = {}
              for (const id of t.targets.filter((x) => t.ok.has(x))) {
                heads[id] = await deps.versions!.snapshot(id, `MAGI: ${up(id)} answer, turn ${t.n}`)
                if (!t.kept?.includes(id) && (await deps.versions!.changed(id, sinceOf(t, id)))) changers.push(id)
              }
              t.heads = heads
            } catch {
              recorded = false
            }
            t.unpublished = await unpublishedOf(t, changers, recorded)
            if (!stopping) end()
          })(),
        )
      })
      .catch((err) => {
        process.stderr.write(`[${deps.convId}] ${err?.message ?? err}\n`)
        // S-10: never left deliberating until the next stop: said, reset, and the turn ends.
        if (stopping) return
        emit({ type: 'system', text: `MAGI could not go on with ${up(who)} alone: ${short(err?.message ?? err)}` })
        deliberating = false
        vote = null
        pendingPublish = null
        turnEnd()
      })
  }

  /** Only the Magi that answered vote; the others abstain with their reason (ruling 18). Nobody answered: no vote, no merge. */
  function startVote(t: Turn, reply: string, answers: string) {
    if (t.cut) return endCut()
    const targets = t.targets.filter((id) => t.ok.has(id) && magi[id].agent.alive())
    const abstained: Partial<Record<MagusId, string>> = {}
    for (const id of t.targets) if (!targets.includes(id)) abstained[id] = t.failed[id] ?? 'its process is no longer running'
    vote = { t, targets, scores: {}, abstained }
    if (!targets.length) return finishVote(vote)
    emit({ type: 'vote-start' })
    // Each Magus sees the answers the reply was merged from, so it judges the merge, not what it cannot see.
    // Scoring is part of the same operation: the Magi stay WAITING, not WORKING again.
    for (const id of targets) sayTo(id, [{ type: 'text', text: voteAsk(answers, reply) }], true)
  }

  function finishVote(v: Vote) {
    if (v.t.cut) return endCut()
    // A Magus that cannot vote by itself (no credit, error, interrupted) does not count (user decision 2026-12-04).
    const voters = v.targets.filter((id) => !(id in v.abstained))
    // One vote left: the user decides whether it decides alone; the vote stays open meanwhile.
    if (voters.length === 1 && !v.t.alone) {
      const others = Object.fromEntries(IDS.filter((id) => id in v.abstained).map((id) => [id, v.abstained[id]!]))
      return askAlone(v.t, voters[0], others, () => vote === v && finishVote(v))
    }
    vote = null
    deliberating = false
    const objectors = voters.filter((id) => !v.scores[id] || v.scores[id]!.agreement < STOP_BELOW)
    const ok = voters.length > 0 && !objectors.length
    for (const id of voters) emit({ type: 'status', magus: id, status: objectors.includes(id) ? 'blocked' : 'pass' })
    const abstained = IDS.filter((id) => id in v.abstained)
    // Fewer than three voted: a PARTIAL answer, the trio's decision is missing. Nobody voted: no vote, no merge.
    emit({
      type: 'verdict',
      ok,
      objectors,
      ...(abstained.length ? { abstained: Object.fromEntries(abstained.map((id) => [id, v.abstained[id]!])) } : {}),
      ...(abstained.length && voters.length ? { partial: true } : {}),
      // 2026-12-08: nobody could vote because every Magus failed its turn: a failure, not a rejection.
      ...(!voters.length && abstained.length ? { failed: true, failedAt: 'turn', failedMagi: abstained } : {}),
    })
    const single = pendingPublish
    pendingPublish = null
    if (single && ok && deps.versions) {
      const versions = deps.versions
      // Ruling S11: with no merge, the single changer's own proposals become the merged declarations; the others' are dropped.
      const decls = [...(proposals.get(single.magus)?.values() ?? [])]
      publishing = true
      const closeTurn = () => {
        // A message sent meanwhile was queued: it starts now, after the publish (stop() already closed the turn).
        publishing = false
        if (!stopping) turnEnd()
      }
      whenFree(
        `${up(single.magus)}'s version`,
        async () => {
          try {
            if (!stopping) {
              await versions.publish(single.sha)
              await considerHeads({ ...v.t.heads, [single.magus]: single.sha })
              // S-13: lastMerge only with the stored merge-done.
              if (!stopping) {
                lastMerge = v.t.n
                emit({ type: 'merge-done', branch: branchOf(deps.convId), single: true, magus: single.magus, applied: 0, rejected: 0, ...folderMark() })
              }
              if (!stopping) await startServices(decls)
            }
          } catch (err) {
            emit({ type: 'system', text: `MAGI could not publish ${up(single.magus)}'s version: ${short((err as Error)?.message ?? err)}` })
          }
          closeTurn()
        },
        (why) => {
          emit({ type: 'system', text: `MAGI did not publish ${up(single.magus)}'s version: ${why}.` })
          closeTurn()
        },
      )
      return
    }
    turnEnd()
  }

  /**
   * The message → content: the text, then one text block with a line per file (name, size, path). The file itself is never put in the
   * prompt: the Magus reads it with its own tools, whatever its format, and a read it cannot do shows as its own error (spec §8).
   */
  function contentOf(text: string, files: SentFile[]): Content {
    const blocks: Content = []
    if (text) blocks.push({ type: 'text', text })
    if (files.length) blocks.push({ type: 'text', text: files.map(fileLine).join('\n') })
    return blocks
  }

  function begin(text: string, to: MagusId | 'all', files: SentFile[], review?: boolean) {
    // The Ticket review is MAGI's message, not the user's, and not a numbered turn.
    if (review) emit({ type: 'ticket-review', text })
    else emit({ type: 'user', to, text, files: files.map((f) => f.name) })
    const content = contentOf(text, files)
    const targets = to === 'all' ? IDS : [to]
    const t: Turn = { question: text, to, targets, answers: {}, decisions: [], n: review ? turnCount : ++turnCount, ok: new Set(), failed: {}, ...(review ? { review: true } : {}) }
    turn = t
    current = t
    vote = null
    pendingPublish = null
    proposals.clear()
    proposalLog.length = 0
    deliberating = to === 'all' && !review
    track(
      (async () => {
        // Spec 2026-12-09-synthesizer-any-agent: a three-Magi turn says before it starts when the Synthesizer cannot answer.
        if (deliberating && deps.synth.check) {
          const no = await deps.synth.check().catch((err) => ({ agent: 'Synthesizer', why: short((err as Error)?.message ?? err) }))
          if (no && !stopping && turn === t)
            emit({ type: 'system', text: `Synthesizer (${no.agent}) cannot answer: ${no.why}. Choose another agent on Settings > Magi, or set its key on Settings > Agents.` })
        }
        const notes: Partial<Record<MagusId, string>> = {}
        const failed: Partial<Record<MagusId, string>> = {}
        // Each addressed Magus takes its current config (spec goal 3) and MAGI tools: it restarts here when either changed.
        // No turn is running here, so the old process is idle.
        await Promise.all(
          targets.map(async (id) => {
            const access = toolsChanged.get(id)
            toolsChanged.delete(id)
            try {
              await ready(id, access !== undefined)
              if (access !== undefined)
                notes[id] = `MAGI: your Connector access changed since your last answer. It is now: ${access}. Your MAGI tools were reloaded, so look for them again before saying what you can or cannot reach.`
            } catch (err) {
              failed[id] = (err as Error).message
              // A newer change that arrived while this start failed wins over the one this turn took.
              if (access !== undefined && !toolsChanged.has(id)) toolsChanged.set(id, access)
            }
          }),
        )
        if (stopping || turn !== t) return
        // Every turn, one Magus or all three, starts from the merged version (specs 2026-11-16 and 2026-11-17).
        if (deps.versions && !review) await prepareVersions(t, deps.versions)
        if (stopping || turn !== t) return
        for (const id of targets) {
          const why = failed[id]
          if (why === undefined) continue
          // S-05: named per Magus, so the page drops it once that Magus starts.
          emit({ type: 'start-failed', magus: id, text: why })
          emit({ type: 'status', magus: id, status: 'failed' })
          settle(id, `(failed: ${why}, no answer)`, null, why)
        }
        if (stopping || turn !== t) return
        const ticket = deps.ticket?.() ?? null
        for (const id of targets) {
          if (failed[id] !== undefined) continue
          // Spec 2026-12-08: the Ticket's requirements, once per session, as their own block before the user's words.
          const withTicket = ticket && !ticketHad.has(id) ? [{ type: 'text' as const, text: ticket }, ...content] : content
          if (withTicket !== content) {
            ticketHad.add(id)
            ticketQueued.add(magi[id].agent)
            emit({ type: 'ticket-context', magus: id })
          }
          sayTo(id, notes[id] ? [{ type: 'text', text: notes[id]! }, ...withTicket] : withTicket)
        }
      })(),
    )
  }

  async function prepareVersions(t: Turn, v: Versions) {
    const targets = t.targets
    try {
      // The last agreed merged version is where every Magus starts (user, 2026-11-16); nothing is lost: pending work is committed and the old head tagged.
      const merged = await v.published()
      const start: Partial<Record<MagusId, string>> = {}
      for (const id of targets) {
        // Work left by messages to one Magus is committed first, so it is not counted as this turn's change.
        await v.snapshot(id, `MAGI: ${up(id)} work before turn ${t.n}`)
        if (merged && !(await v.contains(id, merged))) {
          const tag = `magus/${id}-${deps.convId}-turn-${t.n}`
          // Update 2026-12-11: unpublished work in the copy is carried onto the merged version, or the copy is kept as it was.
          if ((await v.rebase(id, merged, tag, `MAGI: ${up(id)} work before turn ${t.n}`)) === 'kept') {
            ;(t.kept ??= []).push(id)
            emit({ type: 'system', text: `MAGI could not carry ${up(id)}'s unpublished work onto the merged version: both change the same lines. Its copy is kept as it was (also tagged ${tag}) and is not merged this turn.` })
          }
        }
        start[id] = await v.head(id)
      }
      t.start = start
      // Update 2026-12-11: what each copy is compared with at the end of the turn. A copy reset above to magi/<conv> holds nothing
      // beyond it, so work already published is never counted again.
      t.base = (await v.lastPublished()) ?? undefined
    } catch (err) {
      emit({ type: 'system', text: `MAGI could not prepare the Magi's versions, so this turn has no merged version: ${short((err as Error)?.message ?? err)}` })
    }
  }

  /** MAGI's own card (a Connector delete, a file outside the Project, the one-Magus question): resolves with the user's answer. */
  function card(magus: MagusId, text: { action: string; impact: string; reason?: string; alwaysAsk?: boolean }, tool: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; message: string }> {
    return new Promise((resolve) => {
      if (stopping) return resolve({ ok: false, message: GONE })
      const decl = takeDeclared(magus, tool, args)
      // A Connector card is not one of MAGI's guards: in auto mode a quoted rule skips it, unless a danger was declared (spec goal 5).
      if (!text.alwaysAsk && auto && !decl?.danger && quoted(magus, decl, text.action)) return resolve({ ok: true, message: '' })
      const aid = randomUUID()
      const key = `${tool} ${randomUUID()}` // never grouped: each delete is its own decision
      const group = `grp-${randomUUID()}`
      approvals.set(aid, { magus, requestId: aid, tool, input: {}, group, key, action: text.action, resolve })
      emit({ type: 'approval', id: aid, magus, tool, group, action: text.action, reason: text.reason ?? decl?.danger ?? (magi[magus].lastSay || 'The agent gave no reason.'), impact: text.impact, alternative: 'Not provided by the agent.' })
      emit({ type: 'status', magus, status: 'input' })
    })
  }

  if (deps.unfinished) emit({ type: 'system', text: 'MAGI restarted: the last turn was cut off.' })
  for (const aid of deps.pendingApprovalIds) emit({ type: 'approval-gone', id: aid })
  // The cut-off turn is now closed for good, so the next open does not report it again.
  if (deps.unfinished || deps.pendingApprovalIds.length) emit({ type: 'turn-end' })
  for (const id of IDS) {
    magi[id] = { agent: offline(id), kind: null, sig: '', wt: deps.workspace[id].cwd, busy: false, interrupted: false, tools: new Map(), auto: new Set(), lastSay: '', cost: 0, budgetStopped: false, costlessUsage: false, costedUsage: false, specific: '' }
    emit({ type: 'status', magus: id, status: 'idle' })
    // A Magus that cannot start now says why; its next turn tries again.
    track(
      ready(id, false).catch((err) => {
        if (stopping) return
        emit({ type: 'start-failed', magus: id, text: (err as Error).message })
        emit({ type: 'status', magus: id, status: 'offline' })
      }),
    )
  }

  return {
    async say(text, to, files) {
      if (running() || draining) {
        queue.push({ text, to, files })
        emit({ type: 'queued', to, text, files: files.map((f) => f.name) })
      } else begin(text, to, files)
      await flush()
    },
    async approve(ids, as, note, auto) {
      // One answer can cover the same request from several Magi.
      for (const aid of ids) {
        const a = approvals.get(aid)
        if (!a) continue
        dropApproval(aid, false)
        const m = magi[a.magus]
        const message = as === 'safer' ? `The operator asks you to take this safer path instead: ${note}` : DENIED
        if (a.resolve) a.resolve(as === 'approved' ? { ok: true, message: '' } : { ok: false, message })
        else if (as === 'approved') {
          if (auto && !isMagiDelete(a.tool)) m.auto.add(a.tool)
          m.agent.answer(a.requestId, { behavior: 'allow', updatedInput: a.input })
        } else m.agent.answer(a.requestId, { behavior: 'deny', message })
        turn?.decisions.push({ magus: a.magus, action: a.action, as: as === 'safer' ? `denied, safer path asked: ${note}` : as })
        emit({ type: 'approval-done', id: aid, as, note })
        if (![...approvals.values()].some((x) => x.magus === a.magus)) emit({ type: 'status', magus: a.magus, status: 'working' })
      }
      await flush()
    },
    confirm: card,
    serviceRole(magus) {
      if (stopping) return { mode: null, integrator: null }
      const mode = deliberating || turn?.to === 'all' ? 'three' : turn?.to === magus ? 'one' : null
      const integrator = merge?.stage === 'merge' && merge.integrator ? merge.integrator : null
      return { mode, integrator }
    },
    declareService(magus, d, dry = false) {
      if (stopping) return { ok: false, text: 'refused: this Conversation is not running' }
      if (merge?.stage === 'merge' && merge.integrator === magus) {
        if (!dry) {
          merge.services.set(d.name, d)
          merge.noService = false
        }
        return { ok: true, as: 'merge' }
      }
      if (deliberating && turn?.to === 'all' && turn.targets.includes(magus) && !(magus in turn.answers)) {
        if (dry) return { ok: true, as: 'proposal' }
        let mine = proposals.get(magus)
        if (!mine) proposals.set(magus, (mine = new Map()))
        mine.set(d.name, d)
        proposalLog.push({ magus, d })
        return { ok: true, as: 'proposal' }
      }
      if (turn?.to === magus) return { ok: false, text: 'refused: in a turn addressed to you alone (one-Magus mode) call magi_open_port instead' }
      const who = merge?.stage === 'merge' ? merge.integrator : undefined
      return {
        ok: false,
        text: `refused: magi_declare_service works only in a three-Magi turn, during your own answer or, as the integrator, during the merge${who ? ` (the integrator now is ${up(who)})` : ''}`,
      }
    },
    declareNoService(magus) {
      // The same places as declareService (its refusals included), checked with a placeholder that is never stored.
      const would = this.declareService(magus, { name: '-', kind: 'http', path: '', cwd: '.', command: '-' }, true)
      if (!would.ok) return would
      if (would.as === 'merge' && merge) {
        merge.services.clear()
        merge.noService = true
      } else {
        proposals.delete(magus)
        // Update 2026-12-11: its earlier proposals are no longer valid declarations.
        for (let i = proposalLog.length - 1; i >= 0; i--) if (proposalLog[i]!.magus === magus) proposalLog.splice(i, 1)
      }
      return would
    },
    dangerFor(magus, tool, args) {
      const d = declared.get(magus)
      return !stopping && !!d?.danger && callMatches(d.call, tool, args, magi[magus].wt)
    },
    declare(magus, d) {
      if (stopping) return 'Not stored: this Conversation is not running.'
      const call = String(d.call ?? '').trim()
      if (!call) return 'Not stored: `call` must be the exact action you are about to take.'
      const replaced = declared.has(magus)
      const decl: Declaration = { call, ...(d.danger?.trim() ? { danger: d.danger.trim() } : {}), ...(d.rule?.trim() ? { rule: d.rule.trim() } : {}) }
      declared.set(magus, decl)
      const parts = [`Stored${replaced ? ' (it replaces your previous declaration)' : ''}: MAGI applies it to your next call that is exactly "${call}".`]
      if (decl.danger) parts.push('The user sees a card with your reason before it runs.')
      else if (decl.rule) {
        parts.push(
          quotes(magi[magus].specific, decl.rule)
            ? 'The rule you quoted is a sentence of your specific rules: in auto mode it skips the card, except for MAGI\'s own guards.'
            : 'The rule you quoted is not a sentence of your specific rules, so it will not skip the card.',
        )
      }
      parts.push('It is dropped at the end of this turn.')
      return parts.join(' ')
    },
    async setAuto(on) {
      if (on !== auto) {
        auto = on
        emit({ type: 'auto', on })
      }
      await flush()
    },
    async interrupt(magus) {
      interruptMagi(magus)
      await flush()
    },
    ticketUpdated() {
      ticketHad.clear()
    },
    async review(text) {
      if (stopping) return
      const older = queue.findIndex((q) => q.review)
      if (older >= 0) queue.splice(older, 1)
      queue.unshift({ text, to: 'all', files: [], review: true })
      // The running operation is cut: what is left of it (merge, Synthesizer, vote, publish) does not run.
      if (current && !current.review) current.cut = true
      interruptMagi()
      deps.hold?.drop(REVIEW_DROP)
      if (!running() && !draining) {
        const next = queue.shift()!
        begin(next.text, next.to, next.files, true)
      }
      await flush()
    },
    retryMerge,
    working: () => IDS.some((id) => magi[id].busy),
    updateMcp(next) {
      const key = (m: AgentStart['mcp']) => JSON.stringify([[...(m?.allowed ?? [])].sort(), m?.ext ?? ''])
      for (const id of IDS) {
        const n = next[id]
        if (!n || key(n.mcp) === key(deps.mcp?.[id])) continue
        deps.mcp = { ...deps.mcp, [id]: n.mcp }
        toolsChanged.set(id, n.access)
      }
    },
    async forget(id) {
      if (stopping) return true
      // A start in progress settles first, so the process it makes is the one stopped here.
      await (readying[id] ?? Promise.resolve()).catch(() => {})
      const m = magi[id]
      // turn null while running: the vote, the merge or a publish of an 'all' turn, which involves every Magus.
      const involved = m.busy || (running() && (turn === null || turn.targets.includes(id))) || queue.some((q) => q.to === id || q.to === 'all')
      if (involved || stopping) return stopping
      delete sessions[id]
      delete costs[id]
      declared.delete(id)
      const old = m.agent
      const wasAlive = old.alive()
      // Detached first: its exit is not a failure, and nothing it still says is stored. The next turn starts it again (ready).
      magi[id] = { ...m, agent: offline(id), kind: null, sig: '', busy: false, interrupted: false, tools: new Map(), lastSay: '', specific: '' }
      await old.stop()
      if (wasAlive) deps.services?.agentGone?.(id)
      await flush()
      return true
    },
    flush,
    async stop() {
      // Open tabs keep showing this Conversation: tell them it stopped, and close what was in flight.
      const midTurn = turn !== null || vote !== null || merge !== null || deliberating || publishing || approvals.size > 0
      if (midTurn) emit({ type: 'system', text: 'MAGI paused this Conversation: another Conversation was opened, or MAGI stopped.' })
      for (const aid of [...approvals.keys()]) dropApproval(aid, true)
      for (const id of IDS) emit({ type: 'status', magus: id, status: 'offline' })
      if (queue.length) emit({ type: 'system', text: `${queue.length} queued message${queue.length > 1 ? 's were' : ' was'} not sent.` })
      queue.length = 0
      if (midTurn) emit({ type: 'turn-end' })
      turn = null
      vote = null
      merge = null
      pendingPublish = null
      deliberating = false
      declared.clear()
      proposals.clear()
      proposalLog.length = 0
      if (deps.services) track(deps.services.drop())
      stopping = true
      await Promise.all(IDS.map((id) => magi[id].agent.stop()))
      await flush()
    },
  }
}
