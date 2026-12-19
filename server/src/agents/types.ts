/** The AgentAdapter contract approved in ticket 03 (research/adapter-spike-claude-stream-json.md); every agent now runs through the ACP driver (agents/acp). */
import type { AgentKind } from './catalog.js'

export type { AgentKind } from './catalog.js'
export type MagusId = 'melchior' | 'balthasar' | 'casper'
/** Who an agent process runs for: a Magus, or the Synthesizer (spec 2026-12-09-synthesizer-any-agent; its own Linux user `synth`). */
export type RunId = MagusId | 'synth'

export type ContentBlock = { type: 'text'; text: string } | { type: 'image' | 'document'; [k: string]: unknown }
export type Content = ContentBlock[]

export type AgentEvent =
  | { kind: 'init'; sessionId: string }
  | { kind: 'say'; text: string }
  | { kind: 'tool-use'; id: string; name: string; input: Record<string, unknown> }
  | { kind: 'tool-result'; toolUseId: string; text: string; ok: boolean }
  | { kind: 'usage'; contextTokens: number; /** Total cost so far in this turn (cumulative, like the result's); absent when the agent reports no cost. */ costUsd?: number }
  | { kind: 'approval'; requestId: string; tool: string; input: Record<string, unknown> }
  | { kind: 'approval-cancel'; requestId: string }
  | { kind: 'result'; ok: boolean; subtype: string; text: string; costUsd: number; contextWindow: number | null; sessionId: string; /** The session's cumulative cost after the turn, when the agent reported one (`costUsd` is this turn's part). */ sessionCostUsd?: number }
  | { kind: 'exit'; code: number | null; signal: string | null }
  /** Once per session start, when the options are set: the model the agent runs as it reports it, never the requested value unless it accepted it; null = it does not say. */
  | { kind: 'model'; model: string | null; /** S-11: the resumed session named no model: this is the last one reported for it. */ resumed?: true }

export type Decision = { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string }

export interface Agent {
  readonly id: RunId
  alive(): boolean
  send(content: Content): void
  interrupt(): void
  answer(requestId: string, d: Decision): void
  stop(): Promise<void>
  on(fn: (e: AgentEvent) => void): void
}

export interface AgentStart {
  id: RunId
  /** The agent this Magus runs on (Settings > Magi): a MAGI entry id or an installed agent id. */
  kind: AgentKind
  cwd: string
  /** The Magus's own config folder, where MAGI wrote its native files (agents/files.ts). */
  configDir: string
  /** The rendered instruction text (specific rules, then general rules). Sent as the ACP systemPrompt, or as the first message (agents/start.ts). */
  instructions: string
  model: string
  budgetUsd: string
  apiKey: string
  resume?: string
  /** The session's cumulative cost stored with `resume`: the baseline when the resume succeeds (ignored after a fallback to a new session). */
  resumeCost?: number
  /** S-11: the last model reported for the session in `resume`: shown (marked as resumed) when the resumed session names none. */
  resumeModel?: string
  /**
   * MAGI's own MCP server for this process: its per-process token and the tools that run without an approval card.
   * The token travels only inside ACP session/new (agents/acp/driver.ts), never in argv or env.
   */
  mcp?: { url: string; token: string; allowed: string[]; /** Signature of the external MCPs this Magus has on: a change restarts it at its next turn (never a secret). */ ext?: string }
  /**
   * Folders the Magus may read besides its clone (the Conversation's upload folders, runtime/uploads.ts). Sent as ACP
   * `additionalDirectories` in session/new, resume and load when the agent advertises `sessionCapabilities.additionalDirectories`;
   * otherwise not sent, and Linux permissions alone decide what the Magus can read.
   */
  readDirs?: string[]
  /** Called once per session start when the instructions go as a message: the Conversation shows "<MAGUS> instructions sent as a message, less reliable". */
  onInstructionsAsMessage?: () => void
  /**
   * Called once when `resume` was given but the session could not be resumed (the agent cannot resume or load, or the call
   * failed) and a new session started, with the reason already redacted: the Conversation shows that the Magus does not remember
   * the previous turns.
   */
  /** May return text the new session's next prompt starts with (the linked Ticket's requirements, which it does not remember). */
  onSessionLost?: (reason: string) => string | void
}

export type StartAgent = (s: AgentStart) => Agent
