import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Agent, AgentEvent, Content, Decision } from '../types.js'
import type { AcpStart } from './dialects.js'
import { AcpSession, type PermissionOption, type RequestId } from './session.js'

export type { AcpStart, Dialect } from './dialects.js'
export { DIALECTS } from './dialects.js'

/**
 * The one ACP driver (spec 2026-11-23-acp-agents, goal 1): JSON-RPC 2.0 over the agent's stdin/stdout, for every agent, with the
 * agent's own reading of tool calls in its dialect. It produces the existing Agent interface and AgentEvent events.
 */
type Json = Record<string, any>
const MCP_PREFIX = 'mcp__magi__'
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)
/** A JSON-RPC error as one bounded line: its message, code and data (S-02: "Internal error" alone says nothing). */
const errorText = (e: Json): string => {
  const data = e?.data === undefined ? '' : `, data ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}`
  const t = `${String(e?.message ?? 'error')} (code ${String(e?.code ?? '?')}${data})`
  return t.length > 1_000 ? `${t.slice(0, 1_000)}…` : t
}

/**
 * Removes the key and the other secrets given (MAGI's /mcp token), and anything shaped like a Google or Anthropic API key,
 * from text MAGI shows or logs.
 */
export const redact = (text: string, key: string, ...more: string[]): string => {
  let t = text
  for (const s of [key, ...more]) if (s) t = t.split(s).join('[key]')
  return t.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[key]').replace(/sk-ant-[0-9A-Za-z_-]{20,}/g, '[key]')
}

/**
 * The ACP auth method MAGI uses when it has the agent's key: the one with id "api-key" (codex-acp 2.13.0). Never an interactive login
 * (chat-gpt, oauth-…), and not Gemini's "gemini-api-key", which Gemini does not need (it reads its key from env with no authenticate).
 * The request carries only the method id: the agent reads the key from its env (CODEX_API_KEY), so the key is never in a JSON message.
 */
export function apiKeyMethod(result: unknown): string | null {
  const methods = isObj(result) && Array.isArray(result.authMethods) ? result.authMethods : []
  return methods.some((m: unknown) => isObj(m) && m.id === 'api-key') ? 'api-key' : null
}

export interface DriverIo {
  write: (obj: unknown) => void
  fire: (e: AgentEvent) => void
  log: (text: string) => void
  /** Ends the child: its exit event tells MAGI the Magus could not start. */
  kill: () => void
}

/**
 * Content blocks → ACP prompt blocks. MAGI sends only text: a file reaches the Magus as a line with its path (runtime/uploads.ts),
 * never inline; any other block is a note.
 */
function promptOf(content: Content, agent: string): Json[] {
  return content.map((b: Json) => {
    if (b.type === 'text') return { type: 'text', text: String(b.text ?? '') }
    return { type: 'text', text: `(${b.type}${b.title ? ` ${b.title}` : ''} not passed: ${agent} gets files as paths)` }
  })
}

/** The first offered option of that kind. Never an `allow_always`: it would skip later cards. */
const pick = (options: PermissionOption[], kind: 'allow_once' | 'reject_once'): string | null => options.find((o) => o.kind === kind)?.optionId ?? null
const optionsOf = (p: Json | undefined): PermissionOption[] =>
  Array.isArray(p?.options) ? p.options.filter((o: Json) => isObj(o) && typeof o.optionId === 'string' && typeof o.kind === 'string') : []

/** The protocol side of a Magus, without the process: handshake, session new / resume / load, required mode, options, one prompt at a time, approvals, cancel. */
export function acpDriver(s: AcpStart, io: DriverIo) {
  const name = s.dialect.name
  const clean = (t: string) => redact(t, s.apiKey, ...(s.mcp?.token ? [s.mcp.token] : []))
  const session = new AcpSession(s.dialect, s.cwd, clean)
  const allowed = new Set((s.mcp?.allowed ?? []).map((t) => (t.startsWith(MCP_PREFIX) ? t.slice(MCP_PREFIX.length) : t)))
  let nextId = 0
  const calls = new Map<number, string>()
  const write = (o: Json) => io.write({ jsonrpc: '2.0', ...o })
  const call = (method: string, params: unknown) => {
    const id = ++nextId
    calls.set(id, method)
    write({ id, method, params })
  }
  /** The start-phase request waiting for its answer (initialize, session/new, …), or null once the session is ready. */
  let waitingFor: string | null = null
  /**
   * A request sent before the session is ready: each one has the same limit (initTimeoutMs, default 30 s). Without an answer the
   * start fails naming it, and the child is stopped (otherwise the Magus would stay "working" for ever).
   */
  const startCall = (method: string, params: unknown) => {
    clearTimeout(timer)
    waitingFor = method
    call(method, params)
    timer = setTimeout(() => (method === 'session/set_mode' ? modeFail(`no answer to ${method}`) : fatal(`no answer to ${method}`)), s.initTimeoutMs ?? 30_000)
  }
  const queue: Content[] = []
  let ready = false
  let turnRunning = false
  /** interrupt() was called and the prompt has not answered yet: new permission requests are refused. */
  let cancelling = false
  /** fatal() ran: nothing more is sent or read. */
  let dead = false
  let timer: ReturnType<typeof setTimeout> | undefined
  /** Text prefixed to the first prompt: instructionsAsMessage, and the systemPrompt when the agent does not advertise it. */
  let prefix = s.instructionsAsMessage ?? ''
  let systemPromptOk = false
  /** The agent advertises `sessionCapabilities.additionalDirectories` (ACP): the readable upload folders go in the session request. */
  let addDirsOk = false
  let configOptions: Json[] = []
  const toSet: Array<{ category: string; value: string }> = []
  /** The option whose set is in flight; a model the agent accepted without sending its options back; the session's model state (`models.currentModelId`). */
  let setting: { category: string; value: string } | null = null
  let acceptedModel: string | null = null
  let sessionModel: string | null = null
  /** The session in use is the resumed one (S-11). */
  let resumed = false

  // MAGI's MCP travels in the session request: the token never touches disk, argv or env. Headers are {name,value} pairs (ACP schema).
  const mcpServers = s.mcp ? [{ type: 'http', name: 'magi', url: s.mcp.url, headers: [{ name: 'Authorization', value: `Bearer ${s.mcp.token}` }] }] : []
  const extras = (): Json => ({
    ...(systemPromptOk && s.systemPrompt ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: s.systemPrompt }] } } : {}),
    ...(s.sessionMeta ? { _meta: s.sessionMeta } : {}),
    ...(addDirsOk && s.readDirs?.length ? { additionalDirectories: s.readDirs } : {}),
  })
  /** A lost session's text for its next prompt (spec 2026-12-08: the linked Ticket's requirements), after the instructions. */
  const lost = (text: string | void) => {
    if (text) prefix = [prefix, text].filter(Boolean).join('\n\n')
  }
  const newSession = () => startCall('session/new', { cwd: s.cwd, mcpServers, ...extras() })
  /** What follows initialize (and authenticate, when it is sent): a new session, or the earlier one resumed or loaded. */
  let afterAuth: () => void = () => {}
  const openSession = (caps: Json, sc: Json) => {
    if (!s.resume) return newSession()
    const params = { sessionId: s.resume, cwd: s.cwd, mcpServers, ...extras() }
    if (sc.resume !== undefined && sc.resume !== null) return startCall('session/resume', params)
    if (caps.loadSession === true) {
      session.replaying = true
      return startCall('session/load', params)
    }
    io.log('previous session not resumable; new session')
    lost(s.onSessionLost?.('the agent cannot resume or load a session'))
    return newSession()
  }
  const next = () => {
    if (!ready || dead || turnRunning || !queue.length) return
    turnRunning = true
    cancelling = false
    session.turnBegins()
    const prompt = promptOf(queue.shift()!, name)
    if (prefix) {
      prompt.unshift({ type: 'text', text: prefix })
      prefix = ''
    }
    call('session/prompt', { sessionId: session.sessionId, prompt })
  }
  /** The required mode (s.mode) cannot be set: the start fails; the agent's default mode is never kept (decision A, 2026-12-09). */
  const modeFail = (why: string) => fatal(`${name}: ${s.mode?.label ?? 'required'} mode not available: ${why}`, true)
  /** s.mode first, from the modes the session returned (new, resume or load); then the options. */
  const setMode = (result: Json | undefined) => {
    if (!s.mode) return nextOption()
    const modes: unknown[] = isObj(result?.modes) && Array.isArray(result.modes.availableModes) ? result.modes.availableModes : []
    const ids = modes.filter((m): m is Json => isObj(m) && typeof m.id === 'string').map((m) => String(m.id))
    if (!ids.includes(s.mode.modeId)) return modeFail(ids.length ? `the agent offers ${ids.join(', ')}, not ${s.mode.modeId}` : `the session returned no modes (${s.mode.modeId} needed)`)
    startCall('session/set_mode', { sessionId: session.sessionId, modeId: s.mode.modeId })
  }
  /** Options in order (the model), each after the previous one answered; then the first prompt may go. */
  const nextOption = () => {
    while (toSet.length) {
      const o = toSet.shift()!
      const c = configOptions.find((x) => isObj(x) && x.category === o.category && typeof x.id === 'string')
      if (!c) {
        io.log(clean(`no ${o.category} option; agent default used`))
        continue
      }
      setting = o
      startCall('session/set_config_option', { sessionId: session.sessionId, configId: c.id, value: o.value })
      return
    }
    setting = null
    // The model in use as the agent reports it (fix round 1, I1): a refused or missing model option leaves the agent's own.
    const mc = configOptions.find((x) => isObj(x) && x.category === 'model')
    const current = mc && typeof mc.currentValue === 'string' && mc.currentValue ? mc.currentValue : null
    const model = acceptedModel ?? current ?? sessionModel
    // S-11: a resumed session that names no model still runs the earlier one, as far as MAGI knows: said, marked as resumed.
    if (model === null && resumed && s.resumeModel) io.fire({ kind: 'model', model: s.resumeModel, resumed: true })
    else io.fire({ kind: 'model', model })
    clearTimeout(timer)
    waitingFor = null
    ready = true
    next()
  }
  const opened = (sessionId: string, result: Json | undefined) => {
    session.sessionId = sessionId
    io.fire({ kind: 'init', sessionId })
    configOptions = Array.isArray(result?.configOptions) ? result.configOptions : []
    const cm = isObj(result?.models) ? result.models.currentModelId : undefined
    sessionModel = typeof cm === 'string' && cm ? cm : null
    acceptedModel = null
    toSet.push(...s.options)
    setMode(result)
  }
  const reply = (id: RequestId, optionId: string | null) =>
    write({ id, result: { outcome: optionId === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } } })
  /** A turn that ends with a permission request still open: the request is answered "cancelled", so the agent does not wait on it. */
  const cancelOpen = () => {
    for (const p of session.pending.values()) reply(p.id, null)
  }
  const turnEnds = (events: AgentEvent[]) => {
    turnRunning = false
    cancelling = false
    events.forEach(io.fire)
    next()
  }

  function response(id: number, msg: Json) {
    const method = calls.get(id)
    calls.delete(id)
    const err = msg.error ? String(msg.error.message ?? 'error') : null
    // The awaited start request answered: its timer stops (the next start request starts its own).
    if (method !== undefined && method === waitingFor) {
      clearTimeout(timer)
      waitingFor = null
    }
    switch (method) {
      case 'initialize': {
        if (err) return fatal(`initialize failed: ${err}`)
        const caps: Json = isObj(msg.result?.agentCapabilities) ? msg.result.agentCapabilities : {}
        const sc: Json = isObj(caps.sessionCapabilities) ? caps.sessionCapabilities : {}
        systemPromptOk = sc.systemPrompt !== undefined && sc.systemPrompt !== null
        addDirsOk = sc.additionalDirectories !== undefined && sc.additionalDirectories !== null
        if (s.systemPrompt && !systemPromptOk) prefix = [s.systemPrompt, prefix].filter(Boolean).join('\n\n')
        afterAuth = () => openSession(caps, sc)
        const methodId = s.apiKey ? apiKeyMethod(msg.result) : null
        if (methodId) return startCall('authenticate', { methodId })
        return afterAuth()
      }
      case 'authenticate':
        if (err) return fatal(`API key authentication failed: ${err}`)
        return afterAuth()
      case 'session/resume':
      case 'session/load':
        session.replaying = false
        if (err) {
          // S-02: the request (without the MCP header) and the whole error, so a live run shows why the resume failed.
          const why = errorText(msg.error)
          io.log(clean(`resume of ${s.resume} failed (${why}); request: ${method} cwd ${s.cwd}, mcpServers [${mcpServers.map((m) => m.name).join(', ')}], extras [${Object.keys(extras()).join(', ')}]; starting a new session`))
          lost(s.onSessionLost?.(clean(`resume failed: ${why}`)))
          return newSession()
        }
        // The same session: its history already holds the instructions message, so it is not sent again.
        prefix = ''
        resumed = true
        session.resumedAt(s.resumeCost ?? 0)
        return opened(s.resume!, msg.result)
      case 'session/new': {
        const sid = msg.result?.sessionId
        if (err || !sid) return fatal(`session start failed: ${err ?? 'no session id'}`)
        if (prefix) {
          io.log('instructions sent as a message, less reliable')
          s.onInstructionsAsMessage?.()
        }
        return opened(String(sid), msg.result)
      }
      case 'session/set_mode':
        if (msg.error) return modeFail(errorText(msg.error))
        return nextOption()
      case 'session/set_config_option':
        if (err) io.log(clean(`session/set_config_option failed: ${err}`))
        else if (Array.isArray(msg.result?.configOptions)) configOptions = msg.result.configOptions
        // Accepted, but the agent sent no options back: the value set is the one in use.
        else if (setting?.category === 'model') acceptedModel = setting.value
        return nextOption()
      case 'session/prompt':
        cancelOpen()
        if (err) return turnEnds(session.promptFailed(err))
        return turnEnds(session.promptDone(msg.result))
      default:
        if (err) io.log(clean(`${method ?? 'request'} failed: ${err}`))
    }
  }
  /** The process cannot serve: a waiting message fails with the reason (a start error), then the child is stopped. */
  function fatal(reason: string, whole = false) {
    if (dead) return
    dead = true
    clearTimeout(timer)
    const text = whole ? clean(reason) : `${name} could not start: ${clean(reason)}`
    io.log(text)
    if (queue.length) {
      queue.length = 0
      io.fire({ kind: 'result', ok: false, subtype: 'start failed', text, costUsd: 0, contextWindow: null, sessionId: s.resume ?? '' })
    }
    io.kill()
  }

  return {
    start() {
      startCall('initialize', { protocolVersion: 1, clientCapabilities: {} })
    },
    /** The child is gone: no timer may fire after it. */
    close() {
      clearTimeout(timer)
    },
    line(line: string) {
      if (dead) return
      let msg: Json
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (!isObj(msg)) return
      const hasId = typeof msg.id === 'number' || typeof msg.id === 'string'
      if (typeof msg.method === 'string' && hasId) {
        if (msg.method !== 'session/request_permission') {
          // MAGI offers no fs/terminal methods: refused, never left hanging.
          write({ id: msg.id, error: { code: -32601, message: `MAGI does not handle ${msg.method}` } })
          return
        }
        const rid = String(msg.id)
        // Outside a turn, after a cancel, or a reused id: answered "cancelled", no card.
        if (!turnRunning || cancelling || session.pending.has(rid)) return reply(msg.id, null)
        session.toolOfRequest(msg.params).forEach(io.fire)
        // A pre-allowed MAGI tool runs without a card, like Claude's --allowedTools (MAGI's server still asks on deletes).
        const m = s.dialect.magiTool(msg.params?.toolCall)
        if (m && allowed.has(m)) return reply(msg.id, pick(optionsOf(msg.params), 'allow_once'))
        io.fire(session.permission(msg.id, msg.params))
        return
      }
      if (typeof msg.method === 'string') {
        if (msg.method === 'session/update') session.update(msg.params?.update).forEach(io.fire)
        return
      }
      if (typeof msg.id === 'number') response(msg.id, msg)
    },
    send(content: Content) {
      queue.push(content)
      next()
    },
    interrupt() {
      if (dead) return
      // Before the session is ready there is no turn to cancel: the start itself ends, as when a start request gets no answer.
      if (!ready) return fatal(`interrupted while waiting for ${waitingFor ?? 'the session'}`)
      if (!turnRunning) return
      // Open permission requests are answered "cancelled" first (otherwise the agent keeps waiting on them), then the prompt is cancelled.
      for (const [rid, p] of session.pending) {
        reply(p.id, null)
        io.fire({ kind: 'approval-cancel', requestId: rid })
      }
      session.pending.clear()
      cancelling = true
      write({ method: 'session/cancel', params: { sessionId: session.sessionId } })
    },
    answer(requestId: string, d: Decision) {
      const p = session.pending.get(requestId)
      if (p === undefined) return
      session.pending.delete(requestId)
      // updatedInput and the deny message have no field in ACP.
      reply(p.id, pick(p.options, d.behavior === 'allow' ? 'allow_once' : 'reject_once'))
    },
  }
}

/** Where a Magus process writes MAGI's log lines and its own stderr lines (already redacted). Tests inject their own. */
export interface ProcessOut { log: (text: string) => void; stderr: (line: string) => void }

/** The child process behind an ACP Agent. Whatever happens to the child, MAGI keeps running (same rules as the old stream-json driver). */
export function runAcp(s: AcpStart, out?: ProcessOut): Agent {
  const id = s.id
  const clean = (t: string) => redact(t, s.apiKey, ...(s.mcp?.token ? [s.mcp.token] : []))
  const log = out?.log ?? ((text: string) => void process.stderr.write(`[${id}] ${text}\n`))
  const errLine = out?.stderr ?? ((line: string) => void process.stderr.write(`[${id}] ${line}\n`))
  // Keys reach the child only through spawn.env (the MAGI entry's variable); the /mcp token only through session/new.
  const child = spawn(s.spawn.cmd, s.spawn.args, { cwd: s.cwd, env: s.spawn.env, stdio: ['pipe', 'pipe', 'pipe'] })
  const listeners: Array<(e: AgentEvent) => void> = []
  const fire = (e: AgentEvent) => listeners.forEach((fn) => fn(e))
  let exited = false
  const write = (obj: unknown) => {
    if (!exited && child.stdin.writable) child.stdin.write(JSON.stringify(obj) + '\n')
  }
  const driver = acpDriver(s, { write, fire, log, kill: () => void child.kill('SIGTERM') })
  const ended = new Promise<void>((resolve) => {
    const end = (code: number | null, signal: string | null) => {
      if (exited) return
      exited = true
      driver.close()
      resolve()
      fire({ kind: 'exit', code, signal })
    }
    child.on('exit', end)
    child.on('error', (err) => {
      log(clean(`process error: ${err.message}`))
      // Only a process that never started is over here. A failed kill (in Docker the child is sudo) also lands here while the
      // process still runs: it is not an exit; the stop's next step, or the real 'exit', ends it.
      if (child.pid === undefined) end(null, null)
    })
  })
  child.stdin.on('error', (err) => log(clean(`stdin: ${err.message}`)))
  // Redacted per whole line: a key split across two chunks is still caught.
  createInterface({ input: child.stderr }).on('line', (l) => errLine(clean(l)))
  createInterface({ input: child.stdout }).on('line', (l) => driver.line(l))
  driver.start()

  return {
    id,
    alive: () => !exited,
    send: (content) => driver.send(content),
    interrupt: () => driver.interrupt(),
    answer: (requestId, d) => driver.answer(requestId, d),
    async stop() {
      if (exited) return
      child.stdin.end()
      const term = setTimeout(() => child.kill('SIGTERM'), 3000)
      const kill = setTimeout(() => child.kill('SIGKILL'), 6000)
      // S-40: neither signal may arrive (a failed kill): a last cap, so a stop never waits for ever.
      let cap: ReturnType<typeof setTimeout> | undefined
      const capped = new Promise<void>((resolve) => {
        cap = setTimeout(() => {
          log(`process ${child.pid ?? '?'} did not end after SIGKILL; the stop goes on without it`)
          resolve()
        }, 16_000)
      })
      await Promise.race([ended, capped])
      clearTimeout(term)
      clearTimeout(kill)
      clearTimeout(cap)
    },
    on: (fn) => void listeners.push(fn),
  }
}
