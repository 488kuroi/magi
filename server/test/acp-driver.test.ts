import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { acpDriver, redact, runAcp } from '../src/agents/acp/driver.js'
import { DIALECTS, type AcpStart } from '../src/agents/acp/dialects.js'
import type { AgentEvent } from '../src/agents/types.js'

// Gemini lines: the probe's raw lines where they exist, the rest hand-written (fixtures/acp-gemini/README.md).
const FIX = join(import.meta.dirname, 'fixtures', 'acp-gemini')
const lines = (name: string) => readFileSync(join(FIX, name), 'utf8').trim().split('\n')
// Claude lines: real JSON from the Task 1 probe (research/2026-11-23-claude-acp-probe.md).
const CFIX = join(import.meta.dirname, 'fixtures', 'acp-claude')
const cjson = (name: string): any => JSON.parse(readFileSync(join(CFIX, name), 'utf8'))
const cline = (name: string) => JSON.stringify(cjson(name))
const FAKE = join(import.meta.dirname, 'fixtures', 'acp', 'fake-agent.mjs')

const KEY = 'AIzaSyTEST-NOT-A-REAL-KEY-0123456789abc'
const start: AcpStart = {
  id: 'casper', kind: 'gemini', cwd: '/w/casper', configDir: '/w/cfg-casper', instructions: 'You are CASPER.',
  model: 'gemini-3-flash-preview', budgetUsd: '0.30', apiKey: KEY,
  mcp: { url: 'http://127.0.0.1:5175/mcp', token: 'tok123', allowed: ['linear_get_issue', 'mcp__magi__linear_list'] },
  dialect: DIALECTS.gemini, spawn: { cmd: 'gemini', args: ['--acp'], env: {} }, options: [],
}
const SID = '0b170130-c9a8-489b-970f-bbe5c0f87a7e'

const CKEY = 'sk-ant-api03-TEST-NOT-A-REAL-KEY-0123456789abcdef'
const claudeStart: AcpStart = {
  ...start, id: 'melchior', kind: 'claude', cwd: '/w/melchior', configDir: '/w/cfg-melchior', model: 'haiku', apiKey: CKEY,
  mcp: { url: 'http://127.0.0.1:5175/mcp', token: 'tok456', allowed: ['magi_ping'] },
  dialect: DIALECTS.claude, spawn: { cmd: 'claude-agent-acp', args: [], env: {} },
}
const CSID = 'b014bacc-3f9d-4b30-bdc0-4bc87a163554'
const OPTS = [
  { optionId: 'always', name: 'Always', kind: 'allow_always' },
  { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
  { optionId: 'no', name: 'No', kind: 'reject_once' },
]

function harness(s: AcpStart = start) {
  const writes: any[] = []
  const events: AgentEvent[] = []
  const logs: string[] = []
  let killed = 0
  const d = acpDriver(s, {
    write: (o) => writes.push(JSON.parse(JSON.stringify(o))),
    fire: (e) => events.push(e),
    log: (t) => logs.push(t),
    kill: () => void killed++,
  })
  const feed = (name: string) => lines(name).forEach((l) => d.line(l))
  const upd = (u: unknown, sid = SID) => d.line(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: u } }))
  return { d, writes, events, logs, feed, upd, killed: () => killed }
}
/** Handshake done, then a turn started with "hello" (session/prompt id 3 in flight). */
function inTurn(s: AcpStart = start) {
  const h = harness(s)
  h.d.start()
  h.feed('handshake.jsonl')
  h.d.send([{ type: 'text', text: 'hello' }])
  h.events.length = 0
  h.writes.length = 0
  return h
}
/** Claude handshake from the probe samples (initialize id 1, session/new id 2), then a turn (session/prompt id 3). */
function claudeInTurn(s: AcpStart = claudeStart) {
  const h = harness(s)
  h.d.start()
  h.d.line(cline('initialize.json'))
  h.d.line(cline('session-new.json'))
  h.d.send([{ type: 'text', text: 'hello' }])
  h.events.length = 0
  h.writes.length = 0
  return h
}
const results = (evs: AgentEvent[]) => evs.filter((e) => e.kind === 'result') as Array<Extract<AgentEvent, { kind: 'result' }>>
const usages = (evs: AgentEvent[]) => evs.filter((e) => e.kind === 'usage') as Array<Extract<AgentEvent, { kind: 'usage' }>>
const initWith = (caps: Record<string, unknown>) => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: caps, authMethods: [] } })

describe('acpDriver (gemini dialect): handshake', () => {
  test('initialize → session/new with cwd and MAGI MCP (bearer header) → init with the session id', () => {
    const h = harness()
    h.d.start()
    expect(h.writes[0]).toEqual({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })
    const [init, sess] = lines('handshake.jsonl')
    h.d.line(init!)
    expect(h.writes[1]).toEqual({
      jsonrpc: '2.0', id: 2, method: 'session/new',
      params: { cwd: '/w/casper', mcpServers: [{ type: 'http', name: 'magi', url: 'http://127.0.0.1:5175/mcp', headers: [{ name: 'Authorization', value: 'Bearer tok123' }] }] },
    })
    // No authenticate call: the key is read from the env; no mode change.
    expect(h.writes.some((w) => w.method === 'authenticate' || w.method === 'session/set_mode')).toBe(false)
    h.d.line(sess!)
    expect(h.events).toEqual([{ kind: 'init', sessionId: SID }, { kind: 'model', model: 'gemini-3-flash-preview' }])
    expect(h.logs.join('\n')).not.toContain(KEY)
  })

  test('no MCP: an empty mcpServers list', () => {
    const { mcp: _m, ...noMcp } = start
    const h = harness(noMcp)
    h.d.start()
    h.d.line(lines('handshake.jsonl')[0]!)
    expect(h.writes[1].params.mcpServers).toEqual([])
  })

  test('resume: session/load with the stored id; replayed history is dropped until the load answers', () => {
    const h = harness({ ...start, resume: 'old-sess' })
    h.d.start()
    h.d.line(lines('handshake.jsonl')[0]!)
    expect(h.writes[1]).toMatchObject({ id: 2, method: 'session/load', params: { sessionId: 'old-sess', cwd: '/w/casper', mcpServers: [{ name: 'magi' }] } })
    h.upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old reply' } }, 'old-sess')
    h.upd({ sessionUpdate: 'tool_call', toolCallId: 'x', status: 'completed', title: 'ls', kind: 'execute' }, 'old-sess')
    h.d.line('{"jsonrpc":"2.0","id":2,"result":{"modes":{"currentModeId":"default"}}}')
    expect(h.events).toEqual([{ kind: 'init', sessionId: 'old-sess' }, { kind: 'model', model: null }])
    h.d.send([{ type: 'text', text: 'next' }])
    h.d.line(lines('turn-say.jsonl').at(-1)!)
    // The replayed chunk is not part of the new turn's text.
    expect(results(h.events)[0]!.text).toBe('')
  })

  test('resume refused: falls back to a new session', () => {
    const h = harness({ ...start, resume: 'gone' })
    h.d.start()
    h.d.line(lines('handshake.jsonl')[0]!)
    h.d.line('{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"session not found"}}')
    expect(h.writes.at(-1)).toMatchObject({ id: 3, method: 'session/new' })
  })

  test('initialize or session/new refused: the waiting message fails with a start error, no key in any text, the process is stopped', () => {
    const h = harness()
    h.d.start()
    h.d.send([{ type: 'text', text: 'hello' }])
    h.d.line(lines('handshake.jsonl')[0]!)
    h.d.line(JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: 401, message: `API key not valid: ${KEY} (also AIzaSyLEAKEDLEAKEDLEAKEDLEAKEDLEAKED00000)` } }))
    expect(h.killed()).toBe(1)
    const r = h.events.at(-1) as Extract<AgentEvent, { kind: 'result' }>
    expect(r).toMatchObject({ kind: 'result', ok: false, subtype: 'start failed' })
    expect(r.text).toMatch(/^Gemini could not start: session start failed: API key not valid/)
    const all = JSON.stringify([h.events, h.logs])
    expect(all).not.toContain(KEY)
    expect(all).not.toContain('LEAKED')
    expect(h.writes.some((w) => w.method === 'session/prompt')).toBe(false)
  })

  test('a message sent before the session exists waits for it, then becomes session/prompt', () => {
    const h = harness()
    h.d.start()
    h.d.send([{ type: 'text', text: 'early' }])
    expect(h.writes.some((w) => w.method === 'session/prompt')).toBe(false)
    h.feed('handshake.jsonl')
    expect(h.writes.at(-1)).toEqual({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: SID, prompt: [{ type: 'text', text: 'early' }] } })
  })
})

describe('acpDriver (gemini dialect): a turn', () => {
  test('chunks → one say per message; tool_call → tool-use; usage_update without cost → usage without costUsd; response → result (no price table: cost 0)', () => {
    const h = inTurn()
    h.feed('turn-say.jsonl')
    const usage = usages(h.events)
    expect(usage.map((u) => u.contextTokens)).toEqual([10694, 10911])
    // Ruling 1: Gemini reports no cost, so there is none (no price table).
    for (const u of usage) expect(u).not.toHaveProperty('costUsd')
    expect(h.events.filter((e) => e.kind === 'tool-use')).toEqual([{ kind: 'tool-use', id: 'run_shell_command__call_1279066999510584111', name: 'Bash', input: { command: 'echo gemini-probe-ok' } }])
    expect(h.events.filter((e) => e.kind === 'tool-result')).toEqual([{ kind: 'tool-result', toolUseId: 'run_shell_command__call_1279066999510584111', text: 'gemini-probe-ok', ok: true }])
    const says = h.events.filter((e) => e.kind === 'say')
    expect(says).toEqual([{ kind: 'say', text: 'The output of the shell command is `gemini-probe-ok`. The `mcp_magi_ping` tool call was canceled.' }])
    const r = h.events.at(-1) as Extract<AgentEvent, { kind: 'result' }>
    expect(r).toMatchObject({ kind: 'result', ok: true, subtype: 'end_turn', text: (says[0] as any).text, contextWindow: 1048576, sessionId: SID, costUsd: 0 })
  })

  test('a say is flushed before the next tool call, so text and tools keep their order', () => {
    const h = inTurn()
    h.upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me ' } })
    h.upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'look.' } })
    h.upd({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } })
    h.upd({ sessionUpdate: 'tool_call', toolCallId: 'read_file__call_1', status: 'in_progress', title: 'a.ts', kind: 'read', locations: [{ path: '/w/casper/a.ts' }] })
    expect(h.events.map((e) => e.kind)).toEqual(['say', 'tool-use'])
    expect(h.events[0]).toEqual({ kind: 'say', text: 'Let me look.' })
  })

  test('the next turn starts its cost and text from zero (cost: delta of the cumulative usage_update.cost)', () => {
    const h = inTurn()
    h.upd({ sessionUpdate: 'usage_update', used: 1000, size: 1048576, cost: { amount: 0.5, currency: 'USD' } })
    h.feed('turn-say.jsonl')
    expect(results(h.events)[0]!.costUsd).toBeCloseTo(0.5, 9)
    h.events.length = 0
    h.d.send([{ type: 'text', text: 'again' }])
    expect(h.writes.at(-1)).toMatchObject({ id: 4, method: 'session/prompt' })
    h.upd({ sessionUpdate: 'usage_update', used: 2000, size: 1048576, cost: { amount: 0.7, currency: 'USD' } })
    expect(usages(h.events)[0]!.costUsd).toBeCloseTo(0.2, 9)
    h.d.line(JSON.stringify({ jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } }))
    expect(results(h.events)[0]).toMatchObject({ text: '' })
    expect(results(h.events)[0]!.costUsd).toBeCloseTo(0.2, 9)
  })

  test('a JSON-RPC error on session/prompt → a failed result (redacted), so the turn never hangs', () => {
    const h = inTurn()
    h.feed('failed.jsonl')
    expect(h.events.at(-1)).toMatchObject({ kind: 'result', ok: false, subtype: 'error', text: expect.stringContaining('no longer available'), sessionId: SID })
  })

  test('a second message during a turn waits for the prompt response (a prompt mid-turn would abort the running one)', () => {
    const h = inTurn()
    h.d.send([{ type: 'text', text: 'second' }])
    expect(h.writes).toEqual([])
    h.d.line(lines('turn-say.jsonl').at(-1)!)
    expect(h.writes.at(-1)).toMatchObject({ id: 4, method: 'session/prompt', params: { prompt: [{ type: 'text', text: 'second' }] } })
  })

  test('only text goes in a prompt: files reach the Magus as paths, never inline (any other block is a note)', () => {
    const h = harness()
    h.d.start()
    h.feed('handshake.jsonl')
    h.d.send([
      { type: 'text', text: 'File "a.png" (4 B): /data/uploads/c1/shared/1-a.png' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ])
    const p = h.writes.at(-1).params.prompt
    expect(p[0]).toEqual({ type: 'text', text: 'File "a.png" (4 B): /data/uploads/c1/shared/1-a.png' })
    expect(p[1].type).toBe('text')
    expect(JSON.stringify(p)).not.toContain('AAAA')
  })
})

describe('acpDriver (gemini dialect): approvals', () => {
  test('a shell request with the command and the worktree as cwd → approval{Bash,{command}}', () => {
    const h = inTurn()
    h.feed('approval-exec.jsonl')
    expect(h.events[0]).toEqual({ kind: 'tool-use', id: 'run_shell_command__call_5', name: 'Bash', input: { command: 'touch notes.txt' } })
    expect(h.events[1]).toEqual({ kind: 'approval', requestId: '1', tool: 'Bash', input: { command: 'touch notes.txt' } })
  })

  test('a shell request in another directory, or with no stated directory, asks (Gemini:execute)', () => {
    const h = inTurn()
    const ask = (id: number, content: unknown[]) => h.d.line(JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: SID, options: [], toolCall: { toolCallId: `run_shell_command__call_${id}`, status: 'pending', title: 'rm -rf build', content, kind: 'execute' } } }))
    ask(7, [{ type: 'content', content: { type: 'text', text: '[current working directory /elsewhere] (x)' } }])
    ask(8, [])
    const a = h.events.filter((e) => e.kind === 'approval') as any[]
    expect(a.map((e) => e.tool)).toEqual(['Gemini:execute', 'Gemini:execute'])
    expect(a[0].input).toMatchObject({ title: 'rm -rf build' })
  })

  test('an edit with one absolute diff path → Edit (modify) or Write (add)', () => {
    const h = inTurn()
    h.feed('approval-edit.jsonl')
    const a = h.events.filter((e) => e.kind === 'approval')
    expect(a).toEqual([
      { kind: 'approval', requestId: '2', tool: 'Edit', input: { file_path: '/w/casper/src/app.ts' } },
      { kind: 'approval', requestId: '3', tool: 'Write', input: { file_path: '/w/casper/NOTES.md' } },
    ])
  })

  test('an edit with a relative path, a delete, two diffs or no diff asks (Gemini:edit)', () => {
    const h = inTurn()
    const ask = (id: number, content: unknown[]) => h.d.line(JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: SID, options: [], toolCall: { toolCallId: `write_file__call_${id}`, status: 'pending', title: 't', content, kind: 'edit' } } }))
    const diff = (path: string, kind: string) => ({ type: 'diff', path, oldText: 'a', newText: kind === 'delete' ? '' : 'b', _meta: { kind } })
    ask(10, [diff('src/x.ts', 'modify')])
    ask(11, [diff('/w/casper/x.ts', 'delete')])
    ask(12, [diff('/w/casper/x.ts', 'modify'), diff('/w/casper/y.ts', 'modify')])
    ask(13, [])
    expect(h.events.filter((e) => e.kind === 'approval').map((e: any) => e.tool)).toEqual(['Gemini:edit', 'Gemini:edit', 'Gemini:edit', 'Gemini:edit'])
  })

  test('a MAGI MCP request (no arguments in the request) asks as Gemini:mcp; a pre-allowed MAGI tool is answered allow_once with no card', () => {
    const h = inTurn()
    h.feed('approval-mcp.jsonl')
    expect(h.events.filter((e) => e.kind === 'approval')).toEqual([{ kind: 'approval', requestId: '0', tool: 'Gemini:mcp', input: { server: 'magi', tool: 'ping', title: 'ping (magi MCP Server)' } }])
    h.events.length = 0
    h.writes.length = 0
    const options = [{ optionId: 'proceed_always_tool', name: 'Always', kind: 'allow_always' }, { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' }, { optionId: 'cancel', name: 'Reject', kind: 'reject_once' }]
    const req = (id: number, server: string, tool: string) => h.d.line(JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: SID, options, toolCall: { toolCallId: `mcp_${server}_${tool}__call_${id}`, status: 'pending', title: `${tool} (${server} MCP Server)`, content: [], kind: 'other', _meta: { 'gemini-cli': { mcp: { server_name: server, tool_name: tool } } } } } }))
    req(20, 'magi', 'linear_list')
    req(21, 'magi', 'linear_get_issue')
    req(22, 'other', 'linear_list')
    expect(h.writes).toEqual([
      { jsonrpc: '2.0', id: 20, result: { outcome: { outcome: 'selected', optionId: 'proceed_once' } } },
      { jsonrpc: '2.0', id: 21, result: { outcome: { outcome: 'selected', optionId: 'proceed_once' } } },
    ])
    expect(h.events.filter((e) => e.kind === 'approval').map((e: any) => e.tool)).toEqual(['Gemini:mcp'])
  })

  test('an unparseable request (no toolCall) asks as Gemini:unknown', () => {
    const h = inTurn()
    h.d.line('{"jsonrpc":"2.0","id":30,"method":"session/request_permission","params":{"sessionId":"x","options":[]}}')
    expect(h.events).toEqual([{ kind: 'approval', requestId: '30', tool: 'Gemini:unknown', input: {} }])
  })

  test('answer(allow) → proceed_once, answer(deny) → cancel, same id; never an "always" option; answered once', () => {
    const h = inTurn()
    h.feed('approval-mcp.jsonl')
    h.feed('approval-exec.jsonl')
    h.writes.length = 0
    h.d.answer('0', { behavior: 'deny', message: 'no' })
    h.d.answer('1', { behavior: 'allow', updatedInput: {} })
    expect(h.writes).toEqual([
      { jsonrpc: '2.0', id: 0, result: { outcome: { outcome: 'selected', optionId: 'cancel' } } },
      { jsonrpc: '2.0', id: 1, result: { outcome: { outcome: 'selected', optionId: 'proceed_once' } } },
    ])
    expect(JSON.stringify(h.writes)).not.toContain('always')
    h.writes.length = 0
    h.d.answer('1', { behavior: 'allow', updatedInput: {} })
    expect(h.writes).toEqual([])
  })

  test('client methods MAGI does not offer (fs, terminal) get a JSON-RPC error, never left hanging', () => {
    const h = inTurn()
    h.d.line('{"jsonrpc":"2.0","id":40,"method":"fs/read_text_file","params":{"path":"/etc/passwd"}}')
    expect(h.writes).toEqual([{ jsonrpc: '2.0', id: 40, error: { code: -32601, message: expect.any(String) } }])
    expect(h.events).toEqual([])
  })
})

describe('acpDriver (gemini dialect): interrupt', () => {
  test('interrupt() cancels open requests (approval-cancel) and sends session/cancel; the cancelled response still gives a result with the running cost', () => {
    const h = inTurn()
    h.upd({ sessionUpdate: 'usage_update', used: 10694, size: 1048576, cost: { amount: 0.005347, currency: 'USD' } })
    h.feed('approval-exec.jsonl')
    h.events.length = 0
    h.writes.length = 0
    h.d.interrupt()
    expect(h.writes).toEqual([
      { jsonrpc: '2.0', id: 1, result: { outcome: { outcome: 'cancelled' } } },
      { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SID } },
    ])
    expect(h.events).toEqual([{ kind: 'approval-cancel', requestId: '1' }])
    h.feed('cancelled.jsonl')
    const r = h.events.at(-1) as Extract<AgentEvent, { kind: 'result' }>
    expect(r).toMatchObject({ kind: 'result', ok: false, subtype: 'cancelled', sessionId: SID })
    expect(r.costUsd).toBeCloseTo(0.005347, 9)
  })

  test('B8: a prompt that ends while a permission request is open answers that request "cancelled"', () => {
    const h = inTurn()
    h.feed('approval-exec.jsonl')
    h.writes.length = 0
    h.d.line(JSON.stringify({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } }))
    expect(h.writes).toEqual([{ jsonrpc: '2.0', id: 1, result: { outcome: { outcome: 'cancelled' } } }])
  })

  test('interrupt with no turn running does nothing', () => {
    const h = harness()
    h.d.start()
    h.feed('handshake.jsonl')
    h.writes.length = 0
    h.d.interrupt()
    expect(h.writes).toEqual([])
  })
})

describe('redact', () => {
  test('hides the key and anything shaped like a Google API key', () => {
    expect(redact(`x ${KEY} y AIzaSyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA z`, KEY)).toBe('x [key] y [key] z')
  })
  test('also hides extra secrets (the /mcp token) and anything shaped like an Anthropic key', () => {
    expect(redact('a tok456 b sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZZZZZ c', CKEY, 'tok456')).toBe('a [key] b [key] c')
  })
})

describe('acpDriver: new behaviour', () => {
  test('permission options are chosen by kind: allow_once / reject_once, never allow_always; no matching option → cancelled', () => {
    const h = claudeInTurn()
    const ask = (id: number, options: unknown[]) => h.d.line(JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: CSID, options, toolCall: { toolCallId: `t${id}`, kind: 'execute', name: 'Bash', title: 'ls', rawInput: { command: 'ls' } } } }))
    ask(1, OPTS)
    ask(2, OPTS)
    ask(3, [{ optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'No', kind: 'reject_once' }])
    ask(4, [{ optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'yes', name: 'Yes', kind: 'allow_once' }])
    h.writes.length = 0
    h.d.answer('1', { behavior: 'allow', updatedInput: {} })
    h.d.answer('2', { behavior: 'deny', message: 'no' })
    h.d.answer('3', { behavior: 'allow', updatedInput: {} })
    h.d.answer('4', { behavior: 'deny', message: 'no' })
    expect(h.writes).toEqual([
      { jsonrpc: '2.0', id: 1, result: { outcome: { outcome: 'selected', optionId: 'yes' } } },
      { jsonrpc: '2.0', id: 2, result: { outcome: { outcome: 'selected', optionId: 'no' } } },
      { jsonrpc: '2.0', id: 3, result: { outcome: { outcome: 'cancelled' } } },
      { jsonrpc: '2.0', id: 4, result: { outcome: { outcome: 'cancelled' } } },
    ])
    expect(JSON.stringify(h.writes)).not.toContain('always')
  })

  test('cost: per-turn delta of the cumulative usage_update.cost; no cost → usage without costUsd; non-USD → no cost', () => {
    const h = claudeInTurn()
    h.d.line(cline('usage-update.json'))
    h.d.line(cline('usage-update-with-cost.json'))
    const u1 = usages(h.events)
    expect(u1[0]).toEqual({ kind: 'usage', contextTokens: 18270 })
    expect(u1[1]).toEqual({ kind: 'usage', contextTokens: 18945, costUsd: 0.001722115 })
    h.d.line(JSON.stringify({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } }))
    expect(results(h.events)[0]).toMatchObject({ ok: true, costUsd: 0.001722115, contextWindow: 1000000 })
    // Turn 2: the session total grows to 0.004 → this turn cost the difference.
    h.events.length = 0
    h.d.send([{ type: 'text', text: 'two' }])
    h.upd({ sessionUpdate: 'usage_update', used: 20000, size: 1000000, cost: { amount: 0.004, currency: 'USD' } }, CSID)
    expect(usages(h.events)[0]!.costUsd).toBeCloseTo(0.004 - 0.001722115, 12)
    h.d.line(JSON.stringify({ jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } }))
    expect(results(h.events)[0]!.costUsd).toBeCloseTo(0.004 - 0.001722115, 12)
    // Turn 3: no cost at all → usage without costUsd, result cost 0.
    h.events.length = 0
    h.d.send([{ type: 'text', text: 'three' }])
    h.upd({ sessionUpdate: 'usage_update', used: 21000, size: 1000000 }, CSID)
    h.d.line(JSON.stringify({ jsonrpc: '2.0', id: 5, result: { stopReason: 'end_turn' } }))
    expect(usages(h.events)[0]).not.toHaveProperty('costUsd')
    expect(results(h.events)[0]!.costUsd).toBe(0)
    // Turn 4: another currency → no cost.
    h.events.length = 0
    h.d.send([{ type: 'text', text: 'four' }])
    h.upd({ sessionUpdate: 'usage_update', used: 22000, size: 1000000, cost: { amount: 9, currency: 'EUR' } }, CSID)
    h.d.line(JSON.stringify({ jsonrpc: '2.0', id: 6, result: { stopReason: 'end_turn' } }))
    expect(usages(h.events)[0]).not.toHaveProperty('costUsd')
    expect(results(h.events)[0]!.costUsd).toBe(0)
    // Turn 5: back to USD; the EUR amount never moved the baseline.
    h.events.length = 0
    h.d.send([{ type: 'text', text: 'five' }])
    h.upd({ sessionUpdate: 'usage_update', used: 23000, size: 1000000, cost: { amount: 0.005, currency: 'USD' } }, CSID)
    expect(usages(h.events)[0]!.costUsd).toBeCloseTo(0.001, 12)
  })

  test('resume prefers session/resume, then session/load, then a new session with a log line', () => {
    const r = harness({ ...claudeStart, resume: 'old' })
    r.d.start()
    r.d.line(cline('initialize.json'))
    expect(r.writes[1]).toMatchObject({ id: 2, method: 'session/resume', params: { sessionId: 'old', cwd: '/w/melchior', mcpServers: [{ name: 'magi' }] } })
    r.d.line('{"jsonrpc":"2.0","id":2,"result":{}}')
    expect(r.events).toEqual([{ kind: 'init', sessionId: 'old' }, { kind: 'model', model: null }])

    const l = harness({ ...claudeStart, resume: 'old' })
    l.d.start()
    l.d.line(initWith({ loadSession: true, sessionCapabilities: {} }))
    expect(l.writes[1]).toMatchObject({ id: 2, method: 'session/load', params: { sessionId: 'old' } })

    const n = harness({ ...claudeStart, resume: 'old' })
    n.d.start()
    n.d.line(initWith({ loadSession: false }))
    expect(n.writes[1]).toMatchObject({ id: 2, method: 'session/new', params: { cwd: '/w/melchior' } })
    expect(n.logs).toContain('previous session not resumable; new session')

    // A refused session/resume also falls back to a new session.
    const f = harness({ ...claudeStart, resume: 'old' })
    f.d.start()
    f.d.line(cline('initialize.json'))
    f.d.line('{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"no such session"}}')
    expect(f.writes.at(-1)).toMatchObject({ id: 3, method: 'session/new' })
  })

  describe('cost baseline after a resume (Task 9)', () => {
    const resumed = (extra: Partial<AcpStart> = {}) => {
      const h = harness({ ...claudeStart, resume: 'old', resumeCost: 0.0054, ...extra })
      h.d.start()
      h.d.line(cline('initialize.json'))
      return h
    }
    const prompt = (h: ReturnType<typeof harness>) => {
      h.d.send([{ type: 'text', text: 'hello' }])
      h.events.length = 0
    }
    const cost = (amount: number) => ({ sessionUpdate: 'usage_update', used: 1000, size: 1000000, cost: { amount, currency: 'USD' } })
    const done = (h: ReturnType<typeof harness>, id: number) => h.d.line(`{"jsonrpc":"2.0","id":${id},"result":{"stopReason":"end_turn"}}`)

    test('session/resume succeeds: the first turn costs only what the total grew; the result carries the session total', () => {
      const h = resumed()
      h.d.line('{"jsonrpc":"2.0","id":2,"result":{}}')
      prompt(h)
      h.upd(cost(0.0058), 'old')
      expect(usages(h.events)[0]!.costUsd).toBeCloseTo(0.0004, 9)
      done(h, 3)
      const r = results(h.events)[0] as any
      expect(r.costUsd).toBeCloseTo(0.0004, 9)
      expect(r.sessionCostUsd).toBeCloseTo(0.0058, 9)
    })

    test('session/load succeeds: same baseline', () => {
      const h = harness({ ...claudeStart, resume: 'old', resumeCost: 0.0054 })
      h.d.start()
      h.d.line(initWith({ loadSession: true, sessionCapabilities: {} }))
      h.d.line('{"jsonrpc":"2.0","id":2,"result":{}}')
      prompt(h)
      h.upd(cost(0.0058), 'old')
      done(h, 3)
      expect(results(h.events)[0]!.costUsd).toBeCloseTo(0.0004, 9)
    })

    test('resume fails → session/new: the baseline is 0 and resumeCost is ignored', () => {
      const h = resumed()
      h.d.line('{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"no such session"}}')
      h.d.line('{"jsonrpc":"2.0","id":3,"result":{"sessionId":"fresh"}}')
      h.d.send([{ type: 'text', text: 'hello' }])
      h.events.length = 0
      h.upd(cost(0.0004), 'fresh')
      done(h, 4)
      const r = results(h.events)[0] as any
      expect(r.costUsd).toBeCloseTo(0.0004, 9)
      expect(r.sessionCostUsd).toBeCloseTo(0.0004, 9)
    })

    test('an amount below the baseline is a reset: the turn costs the amount, never negative', () => {
      const h = resumed()
      h.d.line('{"jsonrpc":"2.0","id":2,"result":{}}')
      prompt(h)
      h.upd(cost(0.0003), 'old')
      expect(usages(h.events)[0]!.costUsd).toBeCloseTo(0.0003, 9)
      done(h, 3)
      expect(results(h.events)[0]!.costUsd).toBeCloseTo(0.0003, 9)
      expect((results(h.events)[0] as any).sessionCostUsd).toBeCloseTo(0.0003, 9)
    })

    test('no cost reported: no sessionCostUsd on the result', () => {
      const h = resumed()
      h.d.line('{"jsonrpc":"2.0","id":2,"result":{}}')
      prompt(h)
      done(h, 3)
      expect(results(h.events)[0]).not.toHaveProperty('sessionCostUsd')
    })
  })

  test('options: model then asking mode set by category after session/new; a missing category is logged, not fatal', () => {
    const h = harness({ ...claudeStart, options: [{ category: 'model', value: 'haiku' }, { category: 'mode', value: 'default' }] })
    h.d.start()
    h.d.send([{ type: 'text', text: 'early' }])
    h.d.line(cline('initialize.json'))
    h.d.line(cline('session-new.json'))
    expect(h.writes.at(-1)).toEqual({ jsonrpc: '2.0', id: 3, method: 'session/set_config_option', params: { sessionId: CSID, configId: 'model', value: 'haiku' } })
    h.d.line(cline('set-config-option-model-reply.json'))
    expect(h.writes.at(-1)).toEqual({ jsonrpc: '2.0', id: 4, method: 'session/set_config_option', params: { sessionId: CSID, configId: 'mode', value: 'default' } })
    expect(h.writes.some((w) => w.method === 'session/prompt')).toBe(false)
    h.d.line('{"jsonrpc":"2.0","id":4,"result":{}}')
    expect(h.writes.at(-1)).toMatchObject({ id: 5, method: 'session/prompt' })

    const m = harness({ ...claudeStart, options: [{ category: 'speed_x', value: 'fast' }, { category: 'mode', value: 'default' }] })
    m.d.start()
    m.d.send([{ type: 'text', text: 'early' }])
    m.d.line(cline('initialize.json'))
    m.d.line(cline('session-new.json'))
    expect(m.logs).toContain('no speed_x option; agent default used')
    expect(m.writes.at(-1)).toMatchObject({ id: 3, method: 'session/set_config_option', params: { configId: 'mode', value: 'default' } })
    // A refused option is logged too, and the turn still starts.
    m.d.line('{"jsonrpc":"2.0","id":3,"error":{"code":-32602,"message":"bad value"}}')
    expect(m.logs.some((t) => t.includes('bad value'))).toBe(true)
    expect(m.writes.at(-1)).toMatchObject({ id: 4, method: 'session/prompt' })
  })

  test('instructionsAsMessage is prefixed to the first prompt only', () => {
    const h = harness({ ...start, instructionsAsMessage: 'RULES: be brief.' })
    h.d.start()
    h.feed('handshake.jsonl')
    h.d.send([{ type: 'text', text: 'first' }])
    expect(h.writes.at(-1).params.prompt).toEqual([{ type: 'text', text: 'RULES: be brief.' }, { type: 'text', text: 'first' }])
    h.d.line(lines('turn-say.jsonl').at(-1)!)
    h.d.send([{ type: 'text', text: 'second' }])
    expect(h.writes.at(-1).params.prompt).toEqual([{ type: 'text', text: 'second' }])
  })

  test('systemPrompt goes in session/new (and resume/load) as append when advertised; not advertised → it becomes instructionsAsMessage', () => {
    const sp = { mode: 'append', content: [{ type: 'text', text: 'Sentinel: say SYSPROMPT-OK' }] }
    const a = harness({ ...claudeStart, systemPrompt: 'Sentinel: say SYSPROMPT-OK' })
    a.d.start()
    a.d.line(cline('initialize.json'))
    expect(a.writes[1].method).toBe('session/new')
    // The exact field the probe's paid run 2 sent (paid-transcript-2.json).
    const sent = cjson('paid-transcript-2.json').find((x: any) => x.msg.method === 'session/new').msg.params.systemPrompt
    expect(a.writes[1].params.systemPrompt).toEqual(sent)
    expect(sent).toEqual(sp)
    a.d.line(cline('session-new.json'))
    a.d.send([{ type: 'text', text: 'hi' }])
    expect(a.writes.at(-1).params.prompt).toEqual([{ type: 'text', text: 'hi' }])

    const r = harness({ ...claudeStart, systemPrompt: 'Sentinel: say SYSPROMPT-OK', resume: 'old' })
    r.d.start()
    r.d.line(cline('initialize.json'))
    expect(r.writes[1]).toMatchObject({ method: 'session/resume', params: { systemPrompt: sp } })

    const l = harness({ ...claudeStart, systemPrompt: 'Sentinel: say SYSPROMPT-OK', resume: 'old' })
    l.d.start()
    l.d.line(initWith({ loadSession: true, sessionCapabilities: { systemPrompt: {} } }))
    expect(l.writes[1]).toMatchObject({ method: 'session/load', params: { systemPrompt: sp } })

    // Gemini advertises no systemPrompt: the text is prefixed to the first prompt instead.
    const g = harness({ ...start, systemPrompt: 'Sentinel: say SYSPROMPT-OK' })
    g.d.start()
    g.feed('handshake.jsonl')
    expect(g.writes[1].params).not.toHaveProperty('systemPrompt')
    g.d.send([{ type: 'text', text: 'hi' }])
    expect(g.writes.at(-1).params.prompt).toEqual([{ type: 'text', text: 'Sentinel: say SYSPROMPT-OK' }, { type: 'text', text: 'hi' }])
  })

  test('I1: the message fallback logs "instructions sent as a message, less reliable" and calls onInstructionsAsMessage once; an advertised systemPrompt does neither', () => {
    const LINE = 'instructions sent as a message, less reliable'
    // Not advertised (Gemini): systemPrompt becomes the message.
    let calls = 0
    const g = harness({ ...start, systemPrompt: 'RULES', onInstructionsAsMessage: () => void calls++ })
    g.d.start()
    g.feed('handshake.jsonl')
    g.d.send([{ type: 'text', text: 'one' }])
    g.d.line(lines('turn-say.jsonl').at(-1)!)
    g.d.send([{ type: 'text', text: 'two' }])
    expect(calls).toBe(1)
    expect(g.logs.filter((t) => t === LINE)).toHaveLength(1)
    // instructionsAsMessage passed directly counts too.
    let direct = 0
    const d = harness({ ...claudeStart, instructionsAsMessage: 'RULES', onInstructionsAsMessage: () => void direct++ })
    d.d.start()
    d.d.line(cline('initialize.json'))
    d.d.line(cline('session-new.json'))
    expect(direct).toBe(1)
    expect(d.logs).toContain(LINE)
    // Advertised (Claude): systemPrompt goes in session/new; no fallback.
    let adv = 0
    const c = harness({ ...claudeStart, systemPrompt: 'RULES', onInstructionsAsMessage: () => void adv++ })
    c.d.start()
    c.d.line(cline('initialize.json'))
    c.d.line(cline('session-new.json'))
    c.d.send([{ type: 'text', text: 'hi' }])
    expect(adv).toBe(0)
    expect(c.logs).not.toContain(LINE)
    // No instructions at all: no fallback either.
    let none = 0
    const n = harness({ ...start, onInstructionsAsMessage: () => void none++ })
    n.d.start()
    n.feed('handshake.jsonl')
    expect(none).toBe(0)
    expect(n.logs).not.toContain(LINE)
  })

  test('I2: a successful resume/load sends no instructions message (same session); a failed resume → session/new → the message is sent', () => {
    let calls = 0
    const r = harness({ ...start, systemPrompt: 'RULES', resume: 'old-sess', onInstructionsAsMessage: () => void calls++ })
    r.d.start()
    r.d.line(lines('handshake.jsonl')[0]!)
    expect(r.writes[1].method).toBe('session/load')
    r.d.line('{"jsonrpc":"2.0","id":2,"result":{}}')
    r.d.send([{ type: 'text', text: 'next' }])
    expect(r.writes.at(-1)).toMatchObject({ method: 'session/prompt', params: { prompt: [{ type: 'text', text: 'next' }] } })
    expect(calls).toBe(0)
    expect(r.logs).not.toContain('instructions sent as a message, less reliable')

    const cr = harness({ ...claudeStart, instructionsAsMessage: 'RULES', resume: 'old' })
    cr.d.start()
    cr.d.line(cline('initialize.json'))
    expect(cr.writes[1].method).toBe('session/resume')
    cr.d.line('{"jsonrpc":"2.0","id":2,"result":{}}')
    cr.d.send([{ type: 'text', text: 'next' }])
    expect(cr.writes.at(-1).params.prompt).toEqual([{ type: 'text', text: 'next' }])

    let fb = 0
    const f = harness({ ...start, systemPrompt: 'RULES', resume: 'gone', onInstructionsAsMessage: () => void fb++ })
    f.d.start()
    f.d.line(lines('handshake.jsonl')[0]!)
    f.d.line('{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"session not found"}}')
    expect(f.writes.at(-1)).toMatchObject({ id: 3, method: 'session/new' })
    f.d.line(lines('handshake.jsonl')[1]!.replace('"id":2', '"id":3'))
    f.d.send([{ type: 'text', text: 'next' }])
    expect(f.writes.at(-1).params.prompt).toEqual([{ type: 'text', text: 'RULES' }, { type: 'text', text: 'next' }])
    expect(fb).toBe(1)
  })

  test('I2: a resume id that cannot be resumed (no capability, or the call fails) → new session, onSessionLost once with the redacted reason; the log line stays', () => {
    const lost: string[] = []
    const n = harness({ ...start, resume: 'old', onSessionLost: (r) => void lost.push(r) })
    n.d.start()
    n.d.line(initWith({}))
    expect(n.writes.at(-1).method).toBe('session/new')
    expect(lost).toEqual(['the agent cannot resume or load a session'])
    expect(n.logs).toContain('previous session not resumable; new session')

    const lostF: string[] = []
    const f = harness({ ...claudeStart, resume: 'old', onSessionLost: (r) => void lostF.push(r) })
    f.d.start()
    f.d.line(cline('initialize.json'))
    f.d.line(JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32603, message: `session not found ${CKEY} tok456` } }))
    expect(f.writes.at(-1).method).toBe('session/new')
    expect(lostF).toEqual(['resume failed: session not found [key] [key] (code -32603)'])
    expect(f.logs.some((l) => l.startsWith('resume of old failed'))).toBe(true)

    // A successful resume, or no resume id at all, says nothing.
    const okLost: string[] = []
    const ok = harness({ ...claudeStart, resume: 'old', onSessionLost: (r) => void okLost.push(r) })
    ok.d.start()
    ok.d.line(cline('initialize.json'))
    ok.d.line('{"jsonrpc":"2.0","id":2,"result":{}}')
    const fresh = harness({ ...claudeStart, onSessionLost: (r) => void okLost.push(r) })
    fresh.d.start()
    fresh.d.line(cline('initialize.json'))
    expect(okLost).toEqual([])
  })

  test('spec 2026-12-08: text returned by onSessionLost starts the new session\'s next prompt, after the instructions; nothing returned changes nothing', () => {
    const f = harness({ ...start, systemPrompt: 'RULES', resume: 'gone', onSessionLost: () => 'TICKET' })
    f.d.start()
    f.d.line(lines('handshake.jsonl')[0]!)
    f.d.line('{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"session not found"}}')
    f.d.line(lines('handshake.jsonl')[1]!.replace('"id":2', '"id":3'))
    f.d.send([{ type: 'text', text: 'next' }])
    expect(f.writes.at(-1).params.prompt).toEqual([{ type: 'text', text: 'RULES\n\nTICKET' }, { type: 'text', text: 'next' }])

    const n = harness({ ...start, resume: 'old', onSessionLost: () => 'TICKET' })
    n.d.start()
    n.d.line(initWith({}))
    n.d.line(lines('handshake.jsonl')[1]!)
    n.d.send([{ type: 'text', text: 'next' }])
    expect(n.writes.at(-1).params.prompt).toEqual([{ type: 'text', text: 'TICKET' }, { type: 'text', text: 'next' }])

    const q = harness({ ...start, resume: 'old', onSessionLost: () => undefined })
    q.d.start()
    q.d.line(initWith({}))
    q.d.line(lines('handshake.jsonl')[1]!)
    q.d.send([{ type: 'text', text: 'next' }])
    expect(q.writes.at(-1).params.prompt).toEqual([{ type: 'text', text: 'next' }])
  })

  test('sessionMeta is sent as _meta on session/new, session/resume and session/load', () => {
    const meta = { claudeCode: { options: { settingSources: ['user'], allowDangerouslySkipPermissions: false } } }
    const n = harness({ ...claudeStart, sessionMeta: meta })
    n.d.start()
    n.d.line(cline('initialize.json'))
    expect(n.writes[1]).toMatchObject({ method: 'session/new', params: { _meta: meta } })
    // The exact _meta the probe sent (paid-transcript-2.json).
    expect(cjson('paid-transcript-2.json').find((x: any) => x.msg.method === 'session/new').msg.params._meta).toEqual(meta)
    const r = harness({ ...claudeStart, sessionMeta: meta, resume: 'old' })
    r.d.start()
    r.d.line(cline('initialize.json'))
    expect(r.writes[1]).toMatchObject({ method: 'session/resume', params: { _meta: meta } })
    const l = harness({ ...claudeStart, sessionMeta: meta, resume: 'old' })
    l.d.start()
    l.d.line(initWith({ loadSession: true }))
    expect(l.writes[1]).toMatchObject({ method: 'session/load', params: { _meta: meta } })
  })

  describe('init timeout', () => {
    afterEach(() => void vi.useRealTimers())
    test('no answer to initialize in initTimeoutMs → result "start failed" with "<name> could not start: no answer to initialize", child stopped', () => {
      vi.useFakeTimers()
      const h = harness({ ...claudeStart, initTimeoutMs: 1000 })
      h.d.start()
      h.d.send([{ type: 'text', text: 'hello' }])
      vi.advanceTimersByTime(999)
      expect(h.killed()).toBe(0)
      vi.advanceTimersByTime(1)
      expect(h.killed()).toBe(1)
      expect(h.events).toEqual([{ kind: 'result', ok: false, subtype: 'start failed', text: 'Claude could not start: no answer to initialize', costUsd: 0, contextWindow: null, sessionId: '' }])
      // A late answer starts nothing.
      h.d.line(cline('initialize.json'))
      expect(h.writes.some((w) => w.method === 'session/new')).toBe(false)
    })
    const startFailed = (text: string) => ({ kind: 'result', ok: false, subtype: 'start failed', text, costUsd: 0, contextWindow: null, sessionId: expect.any(String) })
    test('I1: no answer to session/new in 30 s → "could not start: no answer to session/new", child stopped; the timer restarts per request', () => {
      vi.useFakeTimers()
      const h = harness(claudeStart)
      h.d.start()
      h.d.send([{ type: 'text', text: 'hello' }])
      vi.advanceTimersByTime(29_000)
      h.d.line(cline('initialize.json'))
      expect(h.writes.at(-1).method).toBe('session/new')
      // 30 s from session/new, not from initialize.
      vi.advanceTimersByTime(29_999)
      expect(h.killed()).toBe(0)
      vi.advanceTimersByTime(1)
      expect(h.killed()).toBe(1)
      expect(h.events).toEqual([startFailed('Claude could not start: no answer to session/new')])
      expect(h.logs).toContain('Claude could not start: no answer to session/new')
      // A late answer starts nothing.
      h.d.line(cline('session-new.json'))
      expect(h.writes.some((w) => w.method === 'session/prompt')).toBe(false)
    })
    test('I1: the same 30 s for session/resume, session/load and session/set_config_option', () => {
      vi.useFakeTimers()
      const r = harness({ ...claudeStart, resume: 'old' })
      r.d.start()
      r.d.send([{ type: 'text', text: 'hello' }])
      r.d.line(cline('initialize.json'))
      expect(r.writes.at(-1).method).toBe('session/resume')
      vi.advanceTimersByTime(30_000)
      expect(r.killed()).toBe(1)
      expect(r.events).toEqual([startFailed('Claude could not start: no answer to session/resume')])

      const l = harness({ ...start, resume: 'old' })
      l.d.start()
      l.d.send([{ type: 'text', text: 'hello' }])
      l.d.line(initWith({ loadSession: true }))
      expect(l.writes.at(-1).method).toBe('session/load')
      vi.advanceTimersByTime(30_000)
      expect(l.events).toEqual([startFailed('Gemini could not start: no answer to session/load')])

      const o = harness({ ...claudeStart, options: [{ category: 'model', value: 'haiku' }] })
      o.d.start()
      o.d.send([{ type: 'text', text: 'hello' }])
      o.d.line(cline('initialize.json'))
      o.d.line(cline('session-new.json'))
      expect(o.writes.at(-1).method).toBe('session/set_config_option')
      vi.advanceTimersByTime(30_000)
      expect(o.killed()).toBe(1)
      expect(o.events.filter((e) => e.kind === 'result')).toEqual([startFailed('Claude could not start: no answer to session/set_config_option')])
    })
    test('I1: once the session is ready no start timer runs (a long turn is never cut)', () => {
      vi.useFakeTimers()
      const h = harness({ ...claudeStart, options: [{ category: 'model', value: 'haiku' }] })
      h.d.start()
      h.d.line(cline('initialize.json'))
      h.d.line(cline('session-new.json'))
      h.d.line('{"jsonrpc":"2.0","id":3,"result":{}}')
      h.d.send([{ type: 'text', text: 'hello' }])
      expect(h.writes.at(-1).method).toBe('session/prompt')
      vi.advanceTimersByTime(120_000)
      expect(h.killed()).toBe(0)
    })
    test('I1: interrupt() before the session is ready ends the start: "could not start", child stopped; after ready it cancels as before', () => {
      const h = harness(claudeStart)
      h.d.start()
      h.d.send([{ type: 'text', text: 'hello' }])
      h.d.line(cline('initialize.json'))
      h.d.interrupt()
      expect(h.killed()).toBe(1)
      expect(h.events).toEqual([startFailed('Claude could not start: interrupted while waiting for session/new')])
      expect(h.writes.some((w) => w.method === 'session/cancel')).toBe(false)
    })
    test('the default is 30 s, and an answer in time clears the timer', () => {
      vi.useFakeTimers()
      const h = harness(claudeStart)
      h.d.start()
      vi.advanceTimersByTime(29_999)
      h.d.line(cline('initialize.json'))
      // session/new now has its own 30 s (I1); answered in time, nothing more runs.
      vi.advanceTimersByTime(29_999)
      expect(h.killed()).toBe(0)
      h.d.line(cline('session-new.json'))
      vi.advanceTimersByTime(60_000)
      expect(h.killed()).toBe(0)
      const late = harness(claudeStart)
      late.d.start()
      vi.advanceTimersByTime(30_000)
      expect(late.killed()).toBe(1)
    })
  })

  test('the key in stderr, a chunk, a tool result or a JSON-RPC error is [key]', () => {
    // stderr is checked over a real child below (runAcp with fake-agent.mjs).
    const h = claudeInTurn()
    h.upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `the key is ${CKEY} and tok456` } }, CSID)
    h.upd({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', name: 'Bash', title: `echo ${CKEY}`, rawInput: { command: `echo ${CKEY}` } }, CSID)
    h.upd({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: CKEY } }] }, CSID)
    h.upd({ sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'failed', rawOutput: `denied ${CKEY}` }, CSID)
    h.d.line(JSON.stringify({ jsonrpc: '2.0', id: 3, error: { code: 500, message: `bad key ${CKEY}` } }))
    const all = JSON.stringify(h.events)
    expect(all).not.toContain(CKEY)
    expect(all).not.toContain('tok456')
    expect(h.events.find((e) => e.kind === 'tool-result')).toEqual({ kind: 'tool-result', toolUseId: 't1', text: '[key]', ok: true })
    expect(h.events.filter((e) => e.kind === 'tool-result')[1]).toEqual({ kind: 'tool-result', toolUseId: 't2', text: 'denied [key]', ok: false })
    expect(results(h.events)[0]).toMatchObject({ ok: false, subtype: 'error', text: 'bad key [key]' })
    // The say is flushed into the failed result path too, redacted.
    expect(all).toContain('the key is [key] and [key]')
  })

  test('a permission request after cancel, or a duplicate id, is answered cancelled and fires no approval', () => {
    const h = claudeInTurn()
    const ask = (id: number) => h.d.line(JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: CSID, options: OPTS, toolCall: { toolCallId: `t${id}`, kind: 'execute', name: 'Bash', title: 'ls', rawInput: { command: 'ls' } } } }))
    ask(1)
    expect(h.events.filter((e) => e.kind === 'approval')).toHaveLength(1)
    h.writes.length = 0
    ask(1) // duplicate
    expect(h.writes).toEqual([{ jsonrpc: '2.0', id: 1, result: { outcome: { outcome: 'cancelled' } } }])
    expect(h.events.filter((e) => e.kind === 'approval')).toHaveLength(1)
    h.d.interrupt()
    h.writes.length = 0
    h.events.length = 0
    ask(2) // after cancel, before the prompt answers
    expect(h.writes).toEqual([{ jsonrpc: '2.0', id: 2, result: { outcome: { outcome: 'cancelled' } } }])
    expect(h.events).toEqual([])
    // Outside any turn too.
    h.d.line(JSON.stringify({ jsonrpc: '2.0', id: 3, result: { stopReason: 'cancelled' } }))
    h.writes.length = 0
    h.events.length = 0
    ask(5)
    expect(h.writes).toEqual([{ jsonrpc: '2.0', id: 5, result: { outcome: { outcome: 'cancelled' } } }])
    expect(h.events.filter((e) => e.kind === 'approval')).toEqual([])
  })

  describe('the claude dialect maps the Task 1 samples: shell → Bash{command}, edit → Edit{file_path}, magi_ping → magi tool pre-allowed', () => {
    test('shell permission sample → approval Bash{command}; the reject reply is the sample reply', () => {
      const h = claudeInTurn()
      const req = cjson('request-permission-shell.json')
      h.d.line(JSON.stringify(req))
      const a = h.events.filter((e) => e.kind === 'approval')
      expect(a).toEqual([{ kind: 'approval', requestId: '0', tool: 'Bash', input: { command: 'touch probe.txt && ls -l probe.txt' } }])
      h.writes.length = 0
      h.d.answer('0', { behavior: 'deny', message: 'no' })
      expect(h.writes).toEqual([cjson('request-permission-shell-reply.json')])
    })

    test('magi_ping sample: pre-allowed → answered with the sample reply (allow-once), no card; not pre-allowed → card mcp__magi__magi_ping', () => {
      const h = claudeInTurn()
      h.d.line(cline('request-permission-mcp.json'))
      expect(h.writes).toEqual([cjson('request-permission-mcp-reply.json')])
      expect(h.events.filter((e) => e.kind === 'approval')).toEqual([])
      expect(DIALECTS.claude.magiTool(cjson('request-permission-mcp.json').params.toolCall)).toBe('magi_ping')
      const n = claudeInTurn({ ...claudeStart, mcp: { ...claudeStart.mcp!, allowed: [] } })
      n.d.line(cline('request-permission-mcp.json'))
      expect(n.events.filter((e) => e.kind === 'approval')).toEqual([{ kind: 'approval', requestId: '0', tool: 'mcp__magi__magi_ping', input: {} }])
      // Only MAGI's own server: the same tool name from another server is not MAGI's.
      const other = cjson('request-permission-mcp.json').params.toolCall
      other._meta.claudeCode.mcpServer.name = 'evil'
      expect(DIALECTS.claude.magiTool(other)).toBeNull()
    })

    test('edit: Edit/Write with one absolute file_path → Edit/Write{file_path}; anything it cannot recognise → Claude:edit (ruling 5)', () => {
      // Hand-written: Task 1 has no file-edit sample. The shape follows the shell sample (name, kind, rawInput = the tool's input).
      const tc = (name: string, rawInput: Record<string, unknown>, kind = 'edit') => ({ toolCallId: 't', name, kind, status: 'pending', title: name, rawInput, _meta: { claudeCode: { toolName: name } } })
      const c = DIALECTS.claude
      expect(c.approvalOf(tc('Edit', { file_path: '/w/melchior/a.ts', old_string: 'a', new_string: 'b' }), '/w/melchior')).toEqual({ tool: 'Edit', input: { file_path: '/w/melchior/a.ts' } })
      expect(c.approvalOf(tc('Write', { file_path: '/w/melchior/n.md', content: 'x' }), '/w/melchior')).toEqual({ tool: 'Write', input: { file_path: '/w/melchior/n.md' } })
      expect(c.approvalOf(tc('Edit', { file_path: 'rel/a.ts' }), '/w/melchior').tool).toBe('Claude:edit')
      expect(c.approvalOf(tc('Edit', {}), '/w/melchior').tool).toBe('Claude:edit')
      expect(c.approvalOf(tc('NotebookEdit', { notebook_path: '/w/melchior/x.ipynb' }), '/w/melchior').tool).toBe('Claude:edit')
      expect(c.approvalOf({ toolCallId: 't', kind: 'edit', title: 'x', locations: [{ path: '/w/melchior/a.ts' }] }, '/w/melchior').tool).toBe('Claude:edit')
      // A shell call without a command, or another kind, asks too.
      expect(c.approvalOf(tc('Bash', {}, 'execute'), '/w/melchior').tool).toBe('Claude:execute')
      expect(c.approvalOf(tc('WebFetch', { url: 'https://x' }, 'fetch'), '/w/melchior').tool).toBe('Claude:fetch')
      expect(c.approvalOf(undefined, '/w/melchior')).toEqual({ tool: 'Claude:unknown', input: {} })
    })

    test('paid run 2 replayed: the deferred Bash call, its approval, the reject, the failed result, the say and the per-turn cost', () => {
      const t = cjson('paid-transcript-2.json') as Array<{ dir: string; msg: any }>
      const sentNew = t.find((x) => x.msg.method === 'session/new')!.msg.params
      const h = harness({ ...claudeStart, systemPrompt: sentNew.systemPrompt.content[0].text, sessionMeta: sentNew._meta, options: [{ category: 'model', value: 'haiku' }] })
      h.d.start()
      h.d.send([{ type: 'text', text: 'Run the shell command `touch probe.txt`.' }])
      const ins = t.filter((x) => x.dir === 'in').map((x) => x.msg)
      const sid = ins.find((m) => m.id === 2).result.sessionId
      for (const m of ins) {
        h.d.line(JSON.stringify(m))
        if (m.method === 'session/request_permission') h.d.answer(String(m.id), { behavior: 'deny', message: 'no' })
      }
      // What MAGI sent matches what the probe sent (but MAGI's own cwd and MCP).
      const outs = t.filter((x) => x.dir === 'out').map((x) => x.msg)
      expect(h.writes.map((w) => w.method ?? 'reply')).toEqual(outs.map((m) => m.method ?? 'reply'))
      expect(h.writes[2]).toEqual(outs[2])
      expect(h.writes.find((w) => w.id === 0 && !w.method)).toEqual(outs.find((m) => m.id === 0 && !m.method))
      const evs = h.events.filter((e) => e.kind !== 'usage' && e.kind !== 'model')
      expect(evs.slice(0, 4)).toEqual([
        { kind: 'init', sessionId: sid },
        { kind: 'tool-use', id: 'toolu_01J2ktQhhvNaPJbCB1ndu58r', name: 'Bash', input: { command: 'touch probe.txt && ls -l probe.txt' } },
        { kind: 'approval', requestId: '0', tool: 'Bash', input: { command: 'touch probe.txt && ls -l probe.txt' } },
        { kind: 'tool-result', toolUseId: 'toolu_01J2ktQhhvNaPJbCB1ndu58r', text: '```\nUser refused permission to run tool\n```', ok: false },
      ])
      expect(evs[4]!.kind).toBe('say')
      expect(evs[5]).toMatchObject({ kind: 'result', ok: true, subtype: 'end_turn', costUsd: 0.001411485, contextWindow: 1000000, sessionId: sid })
      const u = usages(h.events)
      expect(u.filter((x) => 'costUsd' in x)).toEqual([{ kind: 'usage', contextTokens: expect.any(Number), costUsd: 0.001411485 }])
    })

    test('paid run 1 replayed: magi_ping pre-allowed with no card; Bash, ToolSearch and magi_ping become tool-use + tool-result in order', () => {
      const t = cjson('paid-transcript.json') as Array<{ dir: string; msg: any }>
      const h = harness({ ...claudeStart, options: [{ category: 'model', value: 'haiku' }] })
      h.d.start()
      h.d.send([{ type: 'text', text: 'go' }])
      for (const m of t.filter((x) => x.dir === 'in').map((x) => x.msg)) h.d.line(JSON.stringify(m))
      const outs = t.filter((x) => x.dir === 'out').map((x) => x.msg)
      expect(h.writes.find((w) => w.id === 0 && !w.method)).toEqual(outs.find((m) => m.id === 0 && !m.method))
      expect(h.events.filter((e) => e.kind === 'approval')).toEqual([])
      const tools = h.events.filter((e) => e.kind === 'tool-use' || e.kind === 'tool-result') as any[]
      expect(tools.map((e) => (e.kind === 'tool-use' ? `use ${e.name}` : `result ${e.ok}`))).toEqual([
        'use Bash', 'result true', 'use ToolSearch', 'result true', 'use mcp__magi__magi_ping', 'result true',
      ])
      expect(tools[0].input).toEqual({ command: 'echo hi' })
      expect(tools[1]).toMatchObject({ toolUseId: 'toolu_01BkKprpNtoLCXxBMjnHuC6w', text: '```console\nhi\n```' })
      expect(tools[2].input).toEqual({ query: 'select:mcp__magi__magi_ping' })
      expect(tools.at(-1)).toMatchObject({ toolUseId: 'toolu_01QpEXSdMD4AXQQJYQDd5pRy', text: 'pong' })
      expect(results(h.events)[0]).toMatchObject({ ok: true, costUsd: 0.001722115 })
    })
  })

  test('generic dialect: execute with a string command → Bash, edit with one absolute location → Edit, everything else ACP:<kind>; codex is generic', () => {
    const g = DIALECTS.generic
    expect(g.name).toBe('ACP')
    expect(g.approvalOf({ kind: 'execute', title: 'ls', rawInput: { command: 'ls -la' } }, '/w')).toEqual({ tool: 'Bash', input: { command: 'ls -la' } })
    expect(g.approvalOf({ kind: 'execute', title: 'ls', rawInput: { command: ['ls'] } }, '/w').tool).toBe('ACP:execute')
    expect(g.approvalOf({ kind: 'edit', title: 'e', locations: [{ path: '/w/a.ts' }] }, '/w')).toEqual({ tool: 'Edit', input: { file_path: '/w/a.ts' } })
    expect(g.approvalOf({ kind: 'edit', title: 'e', locations: [{ path: 'a.ts' }] }, '/w').tool).toBe('ACP:edit')
    expect(g.approvalOf({ kind: 'edit', title: 'e', locations: [{ path: '/w/a.ts' }, { path: '/w/b.ts' }] }, '/w').tool).toBe('ACP:edit')
    expect(g.approvalOf({ kind: 'delete', title: 'rm' }, '/w')).toEqual({ tool: 'ACP:delete', input: { title: 'rm' } })
    expect(g.approvalOf({ kind: 'weird kind!' }, '/w').tool).toBe('ACP:unknown')
    expect(g.approvalOf(undefined, '/w')).toEqual({ tool: 'ACP:unknown', input: {} })
    expect(g.magiTool({ kind: 'other', title: 'magi: ping' })).toBeNull()
    const c = DIALECTS.codex
    expect(c.approvalOf({ kind: 'execute', rawInput: { command: 'ls' } }, '/w')).toEqual({ tool: 'Bash', input: { command: 'ls' } })
    expect(c.approvalOf({ kind: 'delete' }, '/w').tool).toBe('Codex:delete')
  })

  test('runAcp with fake-agent.mjs: a full turn over a real child process; the /mcp token is in no argv and no env of the child', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-driver-'))
    const logFile = join(dir, 'agent.log')
    const req = { ...cjson('request-permission-shell.json'), id: 7 }
    const script = {
      stderr: `warn ${CKEY.slice(0, 20)}${CKEY.slice(20)} end\n`,
      steps: [
        { expect: 'initialize', reply: cjson('initialize.json').result },
        { expect: 'session/new', reply: { ...cjson('session-new.json').result, sessionId: 'fake-sess' } },
        { expect: 'session/set_config_option', reply: cjson('set-config-option-model-reply.json').result },
        {
          expect: 'session/prompt',
          send: [
            { method: 'session/update', params: { sessionId: 'fake-sess', update: { sessionUpdate: 'tool_call', toolCallId: req.params.toolCall.toolCallId, name: 'Bash', kind: 'execute', status: 'pending', title: 'Terminal', rawInput: {} } } },
            req,
          ],
        },
        {
          expect: 'response', id: 7, replyTo: 'session/prompt', reply: { stopReason: 'end_turn' },
          send: [
            { method: 'session/update', params: { sessionId: 'fake-sess', update: { sessionUpdate: 'tool_call_update', toolCallId: req.params.toolCall.toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'created' } }] } } },
            { method: 'session/update', params: { sessionId: 'fake-sess', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } } },
            { method: 'session/update', params: { sessionId: 'fake-sess', update: { sessionUpdate: 'usage_update', used: 100, size: 1000000, cost: { amount: 0.25, currency: 'USD' } } } },
          ],
        },
      ],
    }
    const s: AcpStart = {
      ...claudeStart, cwd: dir, options: [{ category: 'model', value: 'haiku' }],
      spawn: { cmd: process.execPath, args: [FAKE], env: { PATH: process.env.PATH ?? '', ANTHROPIC_API_KEY: CKEY, FAKE_ACP_SCRIPT: JSON.stringify(script), FAKE_ACP_LOG: logFile } },
    }
    const errs: string[] = []
    const a = runAcp(s, { log: () => {}, stderr: (l) => errs.push(l) })
    const evs: AgentEvent[] = []
    const done = new Promise<void>((r) => a.on((e) => {
      evs.push(e)
      if (e.kind === 'approval') a.answer(e.requestId, { behavior: 'allow', updatedInput: {} })
      if (e.kind === 'result') r()
    }))
    a.send([{ type: 'text', text: 'touch it' }])
    await done
    await a.stop()
    expect(a.alive()).toBe(false)
    expect(evs.filter((e) => e.kind !== 'usage' && e.kind !== 'exit' && e.kind !== 'model')).toEqual([
      { kind: 'init', sessionId: 'fake-sess' },
      { kind: 'tool-use', id: req.params.toolCall.toolCallId, name: 'Bash', input: { command: 'touch probe.txt && ls -l probe.txt', description: 'Create probe.txt and confirm it exists' } },
      { kind: 'approval', requestId: '7', tool: 'Bash', input: { command: 'touch probe.txt && ls -l probe.txt' } },
      { kind: 'tool-result', toolUseId: req.params.toolCall.toolCallId, text: 'created', ok: true },
      { kind: 'say', text: 'Done.' },
      { kind: 'result', ok: true, subtype: 'end_turn', text: 'Done.', costUsd: 0.25, sessionCostUsd: 0.25, contextWindow: 1000000, sessionId: 'fake-sess' },
    ])
    const log = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const { argv, env } = log[0]
    // The token only travels inside session/new; the key only in the env.
    expect(JSON.stringify(argv)).not.toContain('tok456')
    expect(JSON.stringify(env)).not.toContain('tok456')
    expect(JSON.stringify(argv)).not.toContain(CKEY)
    expect(env.ANTHROPIC_API_KEY).toBe(CKEY)
    const sessNew = log.find((x) => x.in?.method === 'session/new').in
    expect(sessNew.params.mcpServers[0].headers).toEqual([{ name: 'Authorization', value: 'Bearer tok456' }])
    const reply = log.find((x) => x.in?.id === 7 && !x.in.method).in
    expect(reply.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    // stderr: the key is [key].
    expect(errs).toEqual(['warn [key] end'])
  })

  test('runAcp: no answer to initialize stops the real child', async () => {
    const s: AcpStart = { ...claudeStart, cwd: process.cwd(), initTimeoutMs: 300, spawn: { cmd: process.execPath, args: [FAKE], env: { PATH: process.env.PATH ?? '', FAKE_ACP_SCRIPT: '{"steps":[]}' } } }
    const logs: string[] = []
    const a = runAcp(s, { log: (t) => logs.push(t), stderr: () => {} })
    const evs: AgentEvent[] = []
    const exited = new Promise<void>((r) => a.on((e) => { evs.push(e); if (e.kind === 'exit') r() }))
    a.send([{ type: 'text', text: 'hi' }])
    await exited
    expect(evs[0]).toMatchObject({ kind: 'result', subtype: 'start failed', text: 'Claude could not start: no answer to initialize' })
    expect(a.alive()).toBe(false)
    expect(logs).toContain('Claude could not start: no answer to initialize')
  })

  test('I1: runAcp with a fake agent silent on session/new, and one silent on session/resume: "could not start", the real child is stopped', async () => {
    const init = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
    for (const [resume, method] of [[undefined, 'session/new'], ['old-sess', 'session/resume']] as const) {
      const script = { steps: [{ expect: 'initialize', reply: init }] }
      const s: AcpStart = {
        ...claudeStart, cwd: process.cwd(), initTimeoutMs: 300, ...(resume ? { resume } : {}),
        spawn: { cmd: process.execPath, args: [FAKE], env: { PATH: process.env.PATH ?? '', FAKE_ACP_SCRIPT: JSON.stringify(script) } },
      }
      const logs: string[] = []
      const a = runAcp(s, { log: (t) => logs.push(t), stderr: () => {} })
      const evs: AgentEvent[] = []
      const exited = new Promise<void>((r) => a.on((e) => { evs.push(e); if (e.kind === 'exit') r() }))
      a.send([{ type: 'text', text: 'hi' }])
      await exited
      expect(evs[0]).toMatchObject({ kind: 'result', subtype: 'start failed', text: `Claude could not start: no answer to ${method}` })
      expect(a.alive()).toBe(false)
      expect(logs).toContain(`Claude could not start: no answer to ${method}`)
    }
  })
})

/**
 * A node child that ignores SIGTERM and stdin's end, and writes its pid to a file: whatever the test's outcome (a failed assertion,
 * a mocked kill), afterEach ends it with SIGKILL, so no such process outlives the suite.
 */
const stubborn: string[] = []
const stubbornCode = () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'magi-stubborn-')), 'pid')
  stubborn.push(pidFile)
  return `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on('SIGTERM', () => {}); process.stdin.resume(); process.stdin.on('end', () => {}); setInterval(() => {}, 1000)`
}
afterEach(async () => {
  for (const f of stubborn.splice(0)) {
    // A child started a moment ago (fake timers make a test short) may not have written its pid yet: wait for it, briefly.
    for (let i = 0; i < 40 && !existsSync(f); i++) await new Promise((r) => setTimeout(r, 50))
    if (!existsSync(f)) continue
    try {
      const pid = Number(readFileSync(f, 'utf8'))
      // Never 0 or 1 (a half-written file): kill(0) would end this very process group.
      if (Number.isInteger(pid) && pid > 1) process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
})

describe('runAcp: a signal MAGI cannot deliver', () => {
  // In Docker the child is sudo: a kill that fails (EPERM) makes node emit 'error' on a process that still runs.
  test('a failed kill is not an exit: the Magus stays alive until the process really ends', async () => {
    const code = stubbornCode()
    const s: AcpStart = { ...claudeStart, cwd: process.cwd(), initTimeoutMs: 60_000, spawn: { cmd: process.execPath, args: ['-e', code], env: { PATH: process.env.PATH ?? '' } } }
    const real = ChildProcess.prototype.kill
    const spy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (this: ChildProcess, sig?: NodeJS.Signals | number) {
      if (sig === 'SIGTERM') {
        this.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }))
        return false
      }
      return real.call(this, sig)
    })
    try {
      const logs: string[] = []
      const a = runAcp(s, { log: (t) => logs.push(t), stderr: () => {} })
      const evs: AgentEvent[] = []
      a.on((e) => evs.push(e))
      const stopped = a.stop()
      await new Promise((r) => setTimeout(r, 4000))
      // The SIGTERM at 3 s failed: still alive, no exit reported.
      expect(logs.some((l) => l.includes('kill EPERM'))).toBe(true)
      expect(a.alive()).toBe(true)
      expect(evs.filter((e) => e.kind === 'exit')).toEqual([])
      await stopped
      expect(a.alive()).toBe(false)
      expect(evs.filter((e) => e.kind === 'exit')).toEqual([{ kind: 'exit', code: null, signal: 'SIGKILL' }])
    } finally {
      spy.mockRestore()
    }
  }, 15_000)
})

describe('the model in use (fix round 1, I1: the card names the model that runs, not the saved one)', () => {
  const models = (evs: AgentEvent[]) => evs.filter((e) => e.kind === 'model')
  const open = (s: AcpStart) => {
    const h = harness(s)
    h.d.start()
    h.d.send([{ type: 'text', text: 'early' }])
    h.d.line(cline('initialize.json'))
    h.d.line(cline('session-new.json'))
    return h
  }

  test('the model option accepted: the model the agent reports after the set', () => {
    const h = open({ ...claudeStart, options: [{ category: 'model', value: 'haiku' }] })
    h.d.line(cline('set-config-option-model-reply.json'))
    expect(models(h.events)).toEqual([{ kind: 'model', model: 'haiku' }])
  })

  test('an agent that refuses the model: its own current model is reported, never the saved one', () => {
    const h = open({ ...claudeStart, options: [{ category: 'model', value: 'opus' }] })
    h.d.line('{"jsonrpc":"2.0","id":3,"error":{"code":-32602,"message":"bad value"}}')
    expect(models(h.events)).toEqual([{ kind: 'model', model: 'default' }])
  })

  test('accepted with no options in the reply: the value set', () => {
    const h = open({ ...claudeStart, options: [{ category: 'model', value: 'sonnet' }] })
    h.d.line('{"jsonrpc":"2.0","id":3,"result":{}}')
    expect(models(h.events)).toEqual([{ kind: 'model', model: 'sonnet' }])
  })

  test('no model option: the session model state (Gemini currentModelId), else unknown (null)', () => {
    const g = harness({ ...start, options: [{ category: 'model', value: 'gemini-2.5-pro' }] })
    g.d.start()
    g.feed('handshake.jsonl')
    expect(models(g.events)).toEqual([{ kind: 'model', model: 'gemini-3-flash-preview' }])

    const n = harness({ ...claudeStart, options: [{ category: 'model', value: 'opus' }] })
    n.d.start()
    n.d.line(cline('initialize.json'))
    n.d.line(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { sessionId: CSID } }))
    expect(models(n.events)).toEqual([{ kind: 'model', model: null }])
  })
})

describe('defects A1 (driver)', () => {
  test('S-11: a resumed session whose load result names no model gets the last model reported for it, marked as resumed', () => {
    const h = harness({ ...start, resume: 'old-sess', resumeModel: 'gemini-2.5-pro' })
    h.d.start()
    h.d.line(lines('handshake.jsonl')[0]!)
    h.d.line('{"jsonrpc":"2.0","id":2,"result":{"modes":{"currentModeId":"default"}}}')
    expect(h.events).toEqual([{ kind: 'init', sessionId: 'old-sess' }, { kind: 'model', model: 'gemini-2.5-pro', resumed: true }])
    // A model the resumed session does report wins; nothing is marked.
    const r = harness({ ...start, resume: 'old-sess', resumeModel: 'gemini-2.5-pro' })
    r.d.start()
    r.d.line(lines('handshake.jsonl')[0]!)
    r.d.line('{"jsonrpc":"2.0","id":2,"result":{"models":{"currentModelId":"gemini-3-flash-preview"}}}')
    expect(r.events.filter((e) => e.kind === 'model')).toEqual([{ kind: 'model', model: 'gemini-3-flash-preview' }])
    // A failed resume starts a new session: the old model is not claimed.
    const f = harness({ ...start, resume: 'gone', resumeModel: 'gemini-2.5-pro' })
    f.d.start()
    f.d.line(lines('handshake.jsonl')[0]!)
    f.d.line('{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"Internal error"}}')
    f.d.line(JSON.stringify({ jsonrpc: '2.0', id: 3, result: { sessionId: SID } }))
    expect(f.events.filter((e) => e.kind === 'model')).toEqual([{ kind: 'model', model: null }])
  })

  test('S-02: a failed resume logs the request it sent and the whole error (code and data, redacted), so a live run shows the cause', () => {
    const lost: string[] = []
    const h = harness({ ...start, resume: 'old-sess', onSessionLost: (r) => void lost.push(r) })
    h.d.start()
    h.d.line(lines('handshake.jsonl')[0]!)
    h.d.line(JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'Internal error', data: { details: `ENOENT chats/session-old.json ${KEY}` } } }))
    const line = h.logs.find((l) => l.includes('resume of old-sess failed'))!
    expect(line).toContain('session/load')
    expect(line).toContain('cwd /w/casper')
    expect(line).toContain('-32603')
    expect(line).toContain('ENOENT chats/session-old.json')
    expect(line).not.toContain(KEY)
    expect(line).not.toContain('tok123')
    expect(lost[0]).toContain('ENOENT chats/session-old.json')
  })
})

describe('runAcp: S-40, a stop whose signals never arrive', () => {
  test('after the KILL timer a last cap logs and resolves the stop', async () => {
    const code = stubbornCode()
    const s: AcpStart = { ...claudeStart, cwd: process.cwd(), initTimeoutMs: 60_000, spawn: { cmd: process.execPath, args: ['-e', code], env: { PATH: process.env.PATH ?? '' } } }
    const real = ChildProcess.prototype.kill
    const kids = new Set<ChildProcess>()
    const spy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (this: ChildProcess, sig?: NodeJS.Signals | number) {
      kids.add(this)
      if (sig === 'SIGTERM' || sig === 'SIGKILL') {
        this.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }))
        return false
      }
      return real.call(this, sig)
    })
    const logs: string[] = []
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const a = runAcp(s, { log: (t) => logs.push(t), stderr: () => {} })
      let done = false
      void a.stop().then(() => void (done = true))
      await vi.advanceTimersByTimeAsync(6_100)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(done).toBe(true)
      expect(logs.some((l) => l.includes('did not end after SIGKILL'))).toBe(true)
    } finally {
      vi.useRealTimers()
      spy.mockRestore()
      for (const k of kids) real.call(k, 'SIGKILL')
    }
  })
})

describe('API key authentication (Codex: codex-acp 2.13.0 needs ACP authenticate before session/new)', () => {
  const XKEY = 'sk-proj-TEST-NOT-A-REAL-KEY-0123456789abcdef'
  // initialize as the live codex-acp 2.13.0 probe answered it.
  const CODEX_AUTH = [
    { id: 'api-key', name: 'API Key', _meta: { 'api-key': { provider: 'openai' } } },
    { id: 'chat-gpt', name: 'Login with ChatGPT' },
  ]
  const codexStart: AcpStart = {
    ...start, id: 'balthasar', kind: 'codex', cwd: '/w/balthasar', configDir: '/w/cfg-balthasar', model: 'gpt-5', apiKey: XKEY,
    dialect: DIALECTS.codex, spawn: { cmd: 'codex-acp', args: [], env: {} },
  }
  const initAuth = (authMethods: unknown[], caps: Record<string, unknown> = {}) =>
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: caps, authMethods } })
  const methods = (w: any[]) => w.filter((x) => typeof x.method === 'string').map((x) => x.method)

  test('with a key, authenticate goes after initialize with the api-key method and no key in the request; session/new follows its answer', () => {
    const h = harness(codexStart)
    h.d.start()
    h.d.line(initAuth(CODEX_AUTH))
    expect(h.writes[1]).toEqual({ jsonrpc: '2.0', id: 2, method: 'authenticate', params: { methodId: 'api-key' } })
    expect(methods(h.writes)).toEqual(['initialize', 'authenticate'])
    h.d.line(JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} }))
    expect(h.writes[2]).toMatchObject({ id: 3, method: 'session/new' })
    expect(JSON.stringify(h.writes)).not.toContain(XKEY)
  })

  test('only the method with id "api-key" is chosen: chat-gpt, or Gemini\'s gemini-api-key (whose _meta has an "api-key" entry), never', () => {
    for (const authMethods of [[{ id: 'chat-gpt', name: 'ChatGPT' }], JSON.parse(lines('handshake.jsonl')[0]).result.authMethods]) {
      const g = harness(codexStart)
      g.d.start()
      g.d.line(initAuth(authMethods))
      expect(methods(g.writes)).toEqual(['initialize', 'session/new'])
    }
  })

  test('a failed authenticate stops the start with a clear reason, redacted; no session is opened', () => {
    const h = harness(codexStart)
    h.d.start()
    h.d.send([{ type: 'text', text: 'hi' }])
    h.d.line(initAuth(CODEX_AUTH))
    h.d.line(JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: `invalid key ${XKEY}` } }))
    expect(h.logs).toContain('Codex could not start: API key authentication failed: invalid key [key]')
    expect(results(h.events)[0]).toMatchObject({ ok: false, subtype: 'start failed', text: 'Codex could not start: API key authentication failed: invalid key [key]' })
    expect(methods(h.writes)).toEqual(['initialize', 'authenticate'])
    expect(h.killed()).toBe(1)
  })

  test('a resume authenticates first, then resumes', () => {
    const h = harness({ ...codexStart, resume: 'old-sess' })
    h.d.start()
    h.d.line(initAuth(CODEX_AUTH, { sessionCapabilities: { resume: {} } }))
    expect(methods(h.writes)).toEqual(['initialize', 'authenticate'])
    h.d.line(JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} }))
    expect(h.writes[2]).toMatchObject({ method: 'session/resume', params: { sessionId: 'old-sess' } })
  })

  test('without a key, no authenticate: session/new as today', () => {
    const h = harness({ ...codexStart, apiKey: '' })
    h.d.start()
    h.d.line(initAuth(CODEX_AUTH))
    expect(methods(h.writes)).toEqual(['initialize', 'session/new'])
  })

  test('Claude (no authMethods) and Gemini (its handshake) open the session with no authenticate, as today', () => {
    const c = harness(claudeStart)
    c.d.start()
    c.d.line(cline('initialize.json'))
    expect(methods(c.writes)).toEqual(['initialize', 'session/new'])
    const g = harness(start)
    g.d.start()
    g.d.line(lines('handshake.jsonl')[0])
    expect(methods(g.writes)).toEqual(['initialize', 'session/new'])
  })

  test('runAcp with a fake agent that requires authenticate: the key stays in env, the session opens', async () => {
    const logFile = join(mkdtempSync(join(tmpdir(), 'magi-codex-auth-')), 'log')
    const script = {
      steps: [
        { expect: 'initialize', reply: { protocolVersion: 1, agentCapabilities: {}, authMethods: CODEX_AUTH } },
        { expect: 'authenticate', reply: {} },
        { expect: 'session/new', reply: { sessionId: 'codex-s1' } },
      ],
    }
    const s: AcpStart = {
      ...codexStart, cwd: process.cwd(), mcp: undefined,
      spawn: { cmd: process.execPath, args: [FAKE], env: { PATH: process.env.PATH ?? '', CODEX_API_KEY: XKEY, FAKE_ACP_SCRIPT: JSON.stringify(script), FAKE_ACP_LOG: logFile } },
    }
    const a = runAcp(s, { log: () => {}, stderr: () => {} })
    const init = new Promise<AgentEvent>((r) => a.on((e) => e.kind === 'init' && r(e)))
    expect(await init).toMatchObject({ kind: 'init', sessionId: 'codex-s1' })
    await a.stop()
    const got = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(got[0].env.CODEX_API_KEY).toBe(XKEY)
    const ins = got.slice(1).map((x) => x.in)
    expect(ins.map((m: any) => m.method)).toEqual(['initialize', 'authenticate', 'session/new'])
    expect(ins[1].params).toEqual({ methodId: 'api-key' })
    expect(JSON.stringify(ins)).not.toContain(XKEY)
  })
})

describe('required ACP mode (decision A, 2026-12-09: Codex runs in agent-full-access; codex-sandbox-probe.md)', () => {
  const XKEY = 'sk-proj-TEST-NOT-A-REAL-KEY-0123456789abcdef'
  const FULL = { modeId: 'agent-full-access', label: 'full-access' }
  const codexStart: AcpStart = {
    ...start, id: 'melchior', kind: 'codex', cwd: '/w/melchior', configDir: '/w/cfg-melchior', model: 'gpt-5.6-luna', apiKey: XKEY,
    mcp: undefined, dialect: DIALECTS.codex, spawn: { cmd: 'codex-acp', args: [], env: {} }, mode: FULL,
  }
  // session/new's modes as the live probe returned them (codex-acp 2.13.0).
  const MODES = {
    currentModeId: 'agent',
    availableModes: [{ id: 'read-only', name: 'Read Only' }, { id: 'workspace-write', name: 'Workspace' }, { id: 'agent', name: 'Auto review' }, { id: 'agent-full-access', name: 'Full Access' }],
  }
  const init = (caps: Record<string, unknown> = {}) => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: caps, authMethods: [] } })
  const opened = (id: number, extra: Record<string, unknown>) => JSON.stringify({ jsonrpc: '2.0', id, result: { sessionId: 'cx-1', ...extra } })
  const methods = (w: any[]) => w.filter((x) => typeof x.method === 'string').map((x) => x.method)

  test('after session/new, session/set_mode with the full-access id goes before any option or prompt; the turn starts after its answer', () => {
    const h = harness({ ...codexStart, options: [{ category: 'model', value: 'gpt-5.6-luna' }] })
    h.d.start()
    h.d.send([{ type: 'text', text: 'early' }])
    h.d.line(init())
    h.d.line(opened(2, { modes: MODES, configOptions: [{ id: 'model', category: 'model', currentValue: 'gpt-6.2-sol' }] }))
    expect(h.writes.at(-1)).toEqual({ jsonrpc: '2.0', id: 3, method: 'session/set_mode', params: { sessionId: 'cx-1', modeId: 'agent-full-access' } })
    expect(methods(h.writes)).toEqual(['initialize', 'session/new', 'session/set_mode'])
    h.d.line('{"jsonrpc":"2.0","id":3,"result":{}}')
    expect(h.writes.at(-1)).toMatchObject({ id: 4, method: 'session/set_config_option', params: { configId: 'model', value: 'gpt-5.6-luna' } })
    h.d.line('{"jsonrpc":"2.0","id":4,"result":{}}')
    expect(h.writes.at(-1)).toMatchObject({ id: 5, method: 'session/prompt' })
    expect(h.killed()).toBe(0)
  })

  test('the mode is also set after session/resume and session/load', () => {
    const r = harness({ ...codexStart, resume: 'old' })
    r.d.start()
    r.d.line(init({ sessionCapabilities: { resume: {} } }))
    expect(r.writes.at(-1)).toMatchObject({ method: 'session/resume' })
    r.d.line(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { modes: MODES } }))
    expect(r.writes.at(-1)).toEqual({ jsonrpc: '2.0', id: 3, method: 'session/set_mode', params: { sessionId: 'old', modeId: 'agent-full-access' } })

    const l = harness({ ...codexStart, resume: 'old' })
    l.d.start()
    l.d.line(init({ loadSession: true }))
    expect(l.writes.at(-1)).toMatchObject({ method: 'session/load' })
    l.d.line(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { modes: MODES } }))
    expect(l.writes.at(-1)).toMatchObject({ id: 3, method: 'session/set_mode', params: { modeId: 'agent-full-access' } })
  })

  test('the mode missing from the session (or no modes at all) fails the start with a clear message; never the default agent mode', () => {
    for (const extra of [{ modes: { currentModeId: 'agent', availableModes: MODES.availableModes.filter((m) => m.id !== 'agent-full-access') } }, {}]) {
      const h = harness(codexStart)
      h.d.start()
      h.d.send([{ type: 'text', text: 'hi' }])
      h.d.line(init())
      h.d.line(opened(2, extra))
      expect(methods(h.writes)).toEqual(['initialize', 'session/new'])
      const r = results(h.events)[0]!
      expect(r).toMatchObject({ ok: false, subtype: 'start failed' })
      expect(r.text).toMatch(/^Codex: full-access mode not available: /)
      expect(h.logs).toContain(r.text)
      expect(h.killed()).toBe(1)
    }
  })

  test('a refused session/set_mode fails the start, redacted; no option and no prompt is sent', () => {
    const h = harness({ ...codexStart, options: [{ category: 'model', value: 'gpt-5.6-luna' }] })
    h.d.start()
    h.d.send([{ type: 'text', text: 'hi' }])
    h.d.line(init())
    h.d.line(opened(2, { modes: MODES }))
    h.d.line(JSON.stringify({ jsonrpc: '2.0', id: 3, error: { code: -32602, message: `no such mode ${XKEY}` } }))
    const r = results(h.events)[0]!
    expect(r.text).toBe('Codex: full-access mode not available: no such mode [key] (code -32602)')
    expect(methods(h.writes)).toEqual(['initialize', 'session/new', 'session/set_mode'])
    expect(h.killed()).toBe(1)
  })

  test('a set_mode with no answer fails the start like any start request', () => {
    vi.useFakeTimers()
    try {
      const h = harness({ ...codexStart, initTimeoutMs: 1000 })
      h.d.start()
      h.d.line(init())
      h.d.line(opened(2, { modes: MODES }))
      vi.advanceTimersByTime(1001)
      expect(h.logs).toContain('Codex: full-access mode not available: no answer to session/set_mode')
      expect(h.killed()).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  test('no mode in the start (Claude, Gemini): no session/set_mode, even when the session offers modes', () => {
    const h = harness({ ...claudeStart, mcp: undefined })
    h.d.start()
    h.d.send([{ type: 'text', text: 'hi' }])
    h.d.line(init())
    h.d.line(opened(2, { modes: MODES }))
    expect(methods(h.writes)).toEqual(['initialize', 'session/new', 'session/prompt'])
  })
})
