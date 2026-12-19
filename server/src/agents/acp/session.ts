import type { AgentEvent } from '../types.js'
import { texts, type Dialect } from './dialects.js'

/**
 * One ACP connection's state → the adapter's events: the session, the running prompt's text and cost, the tool calls not shown yet,
 * and the permission requests MAGI still has to answer. Every text that leaves here went through `clean` (redaction).
 */
type Json = Record<string, any>
export type RequestId = string | number
export type PermissionOption = { optionId: string; kind: string }

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)
/** Every string inside a value, redacted. */
const deep = <T>(v: T, clean: (t: string) => string): T => {
  if (typeof v === 'string') return clean(v) as T
  if (Array.isArray(v)) return v.map((x) => deep(x, clean)) as T
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x, clean)])) as T
  return v
}

export class AcpSession {
  sessionId = ''
  /** session/load replays the old history as updates: dropped until the load answers. */
  replaying = false
  /** Open permission requests: MAGI's request id → the JSON-RPC id and the options offered. */
  readonly pending = new Map<string, { id: RequestId; options: PermissionOption[] }>()
  private buffer = ''
  private lastSay = ''
  private window: number | null = null
  /** The session's cumulative USD cost (usage_update.cost.amount), and its value when the turn began. */
  private sessionCost = 0
  private turnStartCost = 0
  private turnCost = 0
  /** A USD cost was reported during this turn. */
  private turnCosted = false
  private seen = new Set<string>()
  /**
   * Tool calls announced with an empty `rawInput` (Claude sends `{}` first and the input in later tool_call_updates): shown once their
   * input arrives, a permission request names them, or they end.
   */
  private deferred = new Map<string, Json>()

  constructor(
    private readonly dialect: Dialect,
    private readonly cwd: string,
    private readonly clean: (t: string) => string,
  ) {}

  /** A resume or load succeeded: the session's cost so far (stored by MAGI) is the baseline, so the next turn is charged only its own part. */
  resumedAt(cost: number) {
    this.sessionCost = cost
    this.turnStartCost = cost
  }

  turnBegins() {
    this.buffer = ''
    this.lastSay = ''
    this.turnStartCost = this.sessionCost
    this.turnCost = 0
    this.turnCosted = false
    this.seen.clear()
    this.deferred.clear()
  }

  private flush(): AgentEvent[] {
    const text = this.clean(this.buffer).trim()
    this.buffer = ''
    if (!text) return []
    this.lastSay = text
    return [{ kind: 'say', text }]
  }

  private show(id: string, u: Json): AgentEvent[] {
    this.deferred.delete(id)
    const t = this.dialect.toolOf(u, this.cwd)
    return [{ kind: 'tool-use', id, name: this.clean(t.name), input: deep(t.input, this.clean) }]
  }

  /** A tool call seen in an update or a permission request: shown now, kept until its input arrives, or merged into the kept one. */
  private observe(u: Json, ending = false): AgentEvent[] {
    const id = String(u.toolCallId ?? '')
    if (!id) return []
    const kept = this.deferred.get(id)
    if (kept) {
      const merged = { ...kept }
      for (const k of ['name', 'title', 'kind', 'locations', 'rawInput']) if (u[k] !== undefined) merged[k] = u[k]
      if (isObj(u.rawInput) && Object.keys(u.rawInput).length) return this.show(id, merged)
      if (ending) return this.show(id, merged)
      this.deferred.set(id, merged)
      return []
    }
    if (this.seen.has(id)) return []
    this.seen.add(id)
    if (isObj(u.rawInput) && !Object.keys(u.rawInput).length && !ending) {
      this.deferred.set(id, { ...u })
      return []
    }
    return this.show(id, u)
  }

  /** A `session/update` notification → events. */
  update(u: Json | undefined): AgentEvent[] {
    if (!u || this.replaying) return []
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text') this.buffer += String(u.content.text ?? '')
        return []
      case 'tool_call':
        return [...this.flush(), ...this.observe(u)]
      case 'tool_call_update': {
        const id = String(u.toolCallId ?? '')
        const ended = u.status === 'completed' || u.status === 'failed'
        const shown = this.deferred.has(id) ? this.observe(u, ended) : []
        if (!ended) return shown
        const text = texts(u.content) || (typeof u.rawOutput === 'string' ? u.rawOutput : '')
        return [...shown, { kind: 'tool-result', toolUseId: id, text: this.clean(text), ok: u.status === 'completed' }]
      }
      case 'usage_update': {
        if (typeof u.size === 'number') this.window = u.size
        const c = u.cost
        // The amount is the session's total so far; this turn's cost is what it grew since the turn began. USD only.
        if (isObj(c) && c.currency === 'USD' && typeof c.amount === 'number' && Number.isFinite(c.amount)) {
          // An amount below the baseline is a reset (the adapter restarted its total, or reports per turn): baseline 0, never a negative cost.
          if (c.amount < this.turnStartCost) this.turnStartCost = 0
          this.sessionCost = c.amount
          this.turnCost = c.amount - this.turnStartCost
          this.turnCosted = true
          return [{ kind: 'usage', contextTokens: num(u.used), costUsd: this.turnCost }]
        }
        return [{ kind: 'usage', contextTokens: num(u.used) }]
      }
    }
    return []
  }

  /** The `session/prompt` response → the buffered say, then the result. */
  promptDone(r: Json | undefined): AgentEvent[] {
    const out = this.flush()
    const stop = String(r?.stopReason ?? 'end_turn')
    this.pending.clear()
    return [...out, { kind: 'result', ok: stop === 'end_turn', subtype: stop, text: this.lastSay, costUsd: this.turnCost, ...(this.turnCosted ? { sessionCostUsd: this.sessionCost } : {}), contextWindow: this.window, sessionId: this.sessionId }]
  }

  /** A JSON-RPC error on `session/prompt` → the buffered say, then a failed result. */
  promptFailed(text: string): AgentEvent[] {
    const out = this.flush()
    this.pending.clear()
    return [...out, { kind: 'result', ok: false, subtype: 'error', text: this.clean(text), costUsd: this.turnCost, ...(this.turnCosted ? { sessionCostUsd: this.sessionCost } : {}), contextWindow: this.window, sessionId: this.sessionId }]
  }

  /** The tool call a permission request names, shown first if it was still waiting for its input. */
  toolOfRequest(p: Json | undefined): AgentEvent[] {
    const tc = p?.toolCall
    return isObj(tc) ? this.observe(tc) : []
  }

  /** A `session/request_permission` → its approval event (the request is now pending). */
  permission(id: RequestId, p: Json | undefined): AgentEvent {
    const requestId = String(id)
    const options: PermissionOption[] = Array.isArray(p?.options)
      ? p.options.filter((o: Json) => isObj(o) && typeof o.optionId === 'string' && typeof o.kind === 'string').map((o: Json) => ({ optionId: o.optionId, kind: o.kind }))
      : []
    this.pending.set(requestId, { id, options })
    const a = this.dialect.approvalOf(p?.toolCall, this.cwd)
    return { kind: 'approval', requestId, tool: a.tool, input: deep(a.input, this.clean) }
  }
}
