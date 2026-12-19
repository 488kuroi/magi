import { isAbsolute, resolve } from 'node:path'
import type { AgentStart } from '../types.js'

/**
 * How one agent describes its tool calls over ACP. ACP gives a tool call a `kind`, a `title` and (some agents) a `rawInput`,
 * not Claude's tool names, so each agent needs its own reading. Auto mode (runtime/autoPolicy.ts) only understands
 * `Bash {command}` and `Edit`/`Write {file_path}`; everything a dialect cannot read for certain is `<name>:<kind>`, which asks
 * (ruling C1 refuses any name with a colon). Spec 2026-11-23-acp-agents, goal 5.
 */
export interface Dialect {
  /** Prefix of synthetic tool names that always ask, e.g. 'Claude', 'Gemini', 'ACP'. */
  name: string
  approvalOf(tc: Record<string, any> | undefined, cwd: string): { tool: string; input: Record<string, unknown> }
  toolOf(u: Record<string, any>, cwd: string): { name: string; input: Record<string, unknown> }
  /** MAGI's own MCP tool behind a tool call, or null. */
  magiTool(tc: Record<string, any> | undefined): string | null
}

export interface AcpStart extends AgentStart {
  dialect: Dialect
  spawn: { cmd: string; args: string[]; env: Record<string, string> }
  /** Sent once before the first prompt, prefixed to it, when the agent has no native instruction file. */
  instructionsAsMessage?: string
  /** Sent in session/new as `systemPrompt: {mode:'append', content:[{type:'text', text}]}` when initialize advertises `sessionCapabilities.systemPrompt`; otherwise it becomes instructionsAsMessage. */
  systemPrompt?: string
  /** Extra `_meta` for session/new (and session/resume / session/load), from the MAGI entry. */
  sessionMeta?: Record<string, unknown>
  /** Config options to set after session/new, resume or load, in order (the model). */
  options: Array<{ category: string; value: string }>
  /**
   * The ACP session mode MAGI requires (the MAGI entry's askMode): set with session/set_mode after session/new, resume or load, before
   * any option or prompt. Absent from the session's modes, or refused: the start fails ("<agent>: <label> mode not available: …").
   */
  mode?: { modeId: string; label: string }
  initTimeoutMs?: number // default 30000
  /**
   * Called once when a new session starts and the instructions go as a message (instructionsAsMessage, or systemPrompt not
   * advertised), so the Conversation can warn "instructions sent as a message, less reliable". Not called after a resume or load.
   */
  onInstructionsAsMessage?: () => void
}

type Json = Record<string, any>

const TOOL_NAME = /^[A-Za-z0-9_-]+$/
const MAGI_PREFIX = 'mcp__magi__'
const kindOf = (tc: Json) => (typeof tc.kind === 'string' && TOOL_NAME.test(tc.kind) ? tc.kind : 'unknown')
const titleOf = (tc: Json) => (typeof tc.title === 'string' ? tc.title : '')
const rawOf = (tc: Json): Json => (tc.rawInput && typeof tc.rawInput === 'object' && !Array.isArray(tc.rawInput) ? tc.rawInput : {})
const pathsOf = (tc: Json): string[] => (Array.isArray(tc.locations) ? tc.locations.map((l: Json) => String(l?.path ?? '')).filter(Boolean) : [])
/** The text of ACP `content` blocks of type "content"/"text", joined by lines. */
export const texts = (content: unknown): string =>
  Array.isArray(content)
    ? content.map((c: Json) => (c?.type === 'content' && c.content?.type === 'text' ? String(c.content.text ?? '') : '')).filter(Boolean).join('\n')
    : ''

/**
 * The generic reading, for agents MAGI has not probed: `execute` with a string `rawInput.command` → Bash, `edit` with exactly one
 * absolute path in `locations` → Edit. Everything else is `<name>:<kind>`.
 */
export function genericDialect(name: string): Dialect {
  const approvalOf: Dialect['approvalOf'] = (tc) => {
    if (!tc || typeof tc !== 'object') return { tool: `${name}:unknown`, input: {} }
    const kind = kindOf(tc)
    const command = rawOf(tc).command
    if (kind === 'execute' && typeof command === 'string' && command) return { tool: 'Bash', input: { command } }
    const paths = pathsOf(tc)
    if (kind === 'edit' && paths.length === 1 && isAbsolute(paths[0]!)) return { tool: 'Edit', input: { file_path: resolve(paths[0]!) } }
    return { tool: `${name}:${kind}`, input: { title: titleOf(tc) } }
  }
  return {
    name,
    approvalOf,
    toolOf(u, cwd) {
      const a = approvalOf(u, cwd)
      if (!a.tool.startsWith(`${name}:`)) return { name: a.tool, input: a.input }
      const paths = pathsOf(u)
      const title = titleOf(u)
      return { name: title || kindOf(u), input: { title, ...(paths.length ? { paths } : {}) } }
    },
    magiTool: () => null,
  }
}

// ---- Gemini CLI 0.70.0 (`gemini --acp`): research/2026-11-19-gemini-adapter-probe.md and the bundle's ACP code ----

const SHELL_CALL = /^run_shell_command__/
/** The shell tool's explanation text starts with the directory the command runs in. */
const CWD_TEXT = /^\[current working directory ([^\]]+)\]/

/** The MCP tool a Gemini permission request is for, from `_meta['gemini-cli'].mcp` (the request carries no arguments). */
const geminiMcp = (tc: Json | undefined): { server: string; tool: string } | null => {
  const m = tc?._meta?.['gemini-cli']?.mcp
  return m && typeof m.server_name === 'string' && typeof m.tool_name === 'string' ? { server: m.server_name, tool: m.tool_name } : null
}

const gemini: Dialect = {
  name: 'Gemini',
  /**
   * Bash / Edit / Write only when the request carries the exact command (and the worktree as its directory) or one absolute path.
   * Anything else, MCP tools included (Gemini sends no arguments), is `Gemini:<kind>`, which asks.
   */
  approvalOf(tc, cwd) {
    if (!tc || typeof tc !== 'object') return { tool: 'Gemini:unknown', input: {} }
    const kind = kindOf(tc)
    const title = titleOf(tc)
    const id = String(tc.toolCallId ?? '')
    const mcp = geminiMcp(tc)
    if (mcp) return { tool: 'Gemini:mcp', input: { server: mcp.server, tool: mcp.tool, title } }
    if (kind === 'execute' && SHELL_CALL.test(id) && title) {
      const dir = CWD_TEXT.exec(texts(tc.content))?.[1]
      if (dir && isAbsolute(dir) && resolve(dir) === resolve(cwd)) return { tool: 'Bash', input: { command: title } }
      return { tool: 'Gemini:execute', input: { title, ...(dir ? { cwd: dir } : {}) } }
    }
    if (kind === 'edit') {
      const diffs: Json[] = Array.isArray(tc.content) ? tc.content.filter((c: Json) => c?.type === 'diff') : []
      const one = diffs.length === 1 ? diffs[0]! : null
      const change = one?._meta?.kind
      if (one && typeof one.path === 'string' && isAbsolute(one.path)) {
        if (change === 'add') return { tool: 'Write', input: { file_path: resolve(one.path) } }
        if (change === 'modify') return { tool: 'Edit', input: { file_path: resolve(one.path) } }
      }
      return { tool: 'Gemini:edit', input: { title, paths: diffs.map((d) => String(d.path ?? '')), changes: diffs.map((d) => String(d._meta?.kind ?? 'unknown')) } }
    }
    return { tool: `Gemini:${kind}`, input: { title } }
  },
  /** The tool-use shown in the stream: named like the approval when it can be, else after Gemini's call id (`<tool>__call_<n>`). */
  toolOf(u, cwd) {
    const id = String(u.toolCallId ?? '')
    const title = titleOf(u)
    if (SHELL_CALL.test(id)) return { name: 'Bash', input: { command: title } }
    const a = gemini.approvalOf(u, cwd)
    if (!a.tool.startsWith('Gemini:')) return { name: a.tool, input: a.input }
    const prefix = id.split('__call_')[0] ?? ''
    const mcp = /^mcp_magi_(.+)$/.exec(prefix)
    if (mcp) return { name: `${MAGI_PREFIX}${mcp[1]}`, input: {} }
    const paths = pathsOf(u)
    return { name: prefix && TOOL_NAME.test(prefix) ? prefix : title || 'tool', input: { title, ...(paths.length ? { paths } : {}) } }
  },
  magiTool(tc) {
    const m = geminiMcp(tc)
    return m && m.server === 'magi' ? m.tool : null
  },
}

// ---- Claude Code through @agentclientprotocol/claude-agent-acp 0.110.0: research/2026-11-23-claude-acp-probe.md ----

const CLAUDE_EDITS = new Set(['Edit', 'Write', 'MultiEdit'])
/** Claude's own tool name: `name` (sampled on every tool_call and permission request), else `_meta.claudeCode.toolName`. */
const claudeName = (tc: Json): string => {
  const n = typeof tc.name === 'string' ? tc.name : tc._meta?.claudeCode?.toolName
  return typeof n === 'string' && TOOL_NAME.test(n) ? n : ''
}

const claude: Dialect = {
  name: 'Claude',
  /**
   * Samples (fixtures/acp-claude): a shell request is `{ name: "Bash", kind: "execute", rawInput: { command, description } }`; a MAGI MCP
   * request is `{ name: "mcp__magi__<tool>", kind: "other", rawInput: <args>, _meta.claudeCode.mcpServer.name: "magi" }`.
   * There is no file-edit sample (ruling 5): only Claude's Edit/Write/MultiEdit with one absolute `rawInput.file_path` is read;
   * any other edit is `Claude:edit`, which asks.
   */
  approvalOf(tc) {
    if (!tc || typeof tc !== 'object') return { tool: 'Claude:unknown', input: {} }
    const kind = kindOf(tc)
    const name = claudeName(tc)
    const raw = rawOf(tc)
    if (kind === 'execute' && name === 'Bash' && typeof raw.command === 'string' && raw.command) return { tool: 'Bash', input: { command: raw.command } }
    if (kind === 'edit' && CLAUDE_EDITS.has(name) && typeof raw.file_path === 'string' && isAbsolute(raw.file_path)) {
      return { tool: name, input: { file_path: resolve(raw.file_path) } }
    }
    if (claude.magiTool(tc)) return { tool: name, input: raw }
    return { tool: `Claude:${kind}`, input: { title: titleOf(tc), ...(name ? { name } : {}) } }
  },
  /** The stream shows Claude's own tool name and input, as the old stream-json driver did. */
  toolOf(u) {
    const name = claudeName(u)
    if (name) return { name, input: rawOf(u) }
    return { name: titleOf(u) || kindOf(u), input: { title: titleOf(u) } }
  },
  magiTool(tc) {
    if (!tc || typeof tc !== 'object') return null
    const name = claudeName(tc)
    if (!name.startsWith(MAGI_PREFIX) || name.length === MAGI_PREFIX.length) return null
    // When the adapter names the server, it must be MAGI's.
    const server = tc._meta?.claudeCode?.mcpServer?.name
    if (server !== undefined && server !== 'magi') return null
    return name.slice(MAGI_PREFIX.length)
  },
}

const generic = genericDialect('ACP')

export const DIALECTS: Record<'claude' | 'codex' | 'gemini' | 'generic', Dialect> = {
  claude,
  // Generic until the Codex probe (spec goal 6); its synthetic names say Codex.
  codex: genericDialect('Codex'),
  gemini,
  generic,
}
