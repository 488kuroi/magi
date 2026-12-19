import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { MAGI_ENTRIES } from '../src/agents/catalog.js'
import { directLauncher, type Launcher, type RunAs } from '../src/agents/launch.js'
import { startSynth } from '../src/agents/start.js'
import type { Agent, AgentEvent, Decision } from '../src/agents/types.js'
import type { InstalledAgent } from '../src/store/agents.js'
import { agentSynthesizer, SynthError, synthFolders, SYNTH_SYSTEM, type AgentSynthDeps, type SynthSession } from '../src/runtime/synthesizer.js'
import { noOwnership } from '../src/runtime/owner.js'

/**
 * Spec 2026-12-09-synthesizer-any-agent: the Synthesizer is an ACP agent session, one per merge, with the agent and model chosen on
 * Settings > Magi (default: Melchior's), no MCP, an empty working folder of its own, every permission request refused without a card.
 */
class FakeAgent implements Agent {
  readonly id = 'synth' as const
  fns: Array<(e: AgentEvent) => void> = []
  sent: unknown[] = []
  answers: Array<[string, Decision]> = []
  stopped = false
  constructor(private readonly script: (a: FakeAgent) => void) {}
  alive = () => !this.stopped
  send = (c: unknown) => {
    this.sent.push(c)
    queueMicrotask(() => this.script(this))
  }
  interrupt = () => {}
  answer = (id: string, d: Decision) => void this.answers.push([id, d])
  stop = async () => void (this.stopped = true)
  on = (fn: (e: AgentEvent) => void) => void this.fns.push(fn)
  fire = (e: AgentEvent) => this.fns.forEach((fn) => fn(e))
}

const KEYS: Record<string, string | null> = { claude: 'sk-ant-SYNTH-0123456789abcdefghij', codex: 'sk-openai-SYNTH-0123', gemini: null }
const ok = (text: string, cost?: number): AgentEvent => ({ kind: 'result', ok: true, subtype: 'end_turn', text, costUsd: cost ?? 0, contextWindow: null, sessionId: 's', ...(cost !== undefined ? { sessionCostUsd: cost } : {}) })

function harness(over: Partial<AgentSynthDeps> = {}, script: (a: FakeAgent) => void = (a) => a.fire(ok('merged reply', 0.01))) {
  const starts: Array<{ kind: string; s: SynthSession }> = []
  const agents: FakeAgent[] = []
  const folders: Array<{ cwd: string; configDir: string; removed: boolean }> = []
  const deps: AgentSynthDeps = {
    settings: async () => ({ agent: 'codex', model: 'gpt-5.4-mini' }),
    available: () => ({ claude: { available: true }, codex: { available: true }, gemini: { available: false, why: 'no key: set it on Settings > Agents, or put it in /k/gemini.key' } }),
    keys: () => KEYS,
    nameOf: (k) => MAGI_ENTRIES.find((e) => e.id === k)?.name ?? k,
    start: (kind) => (s) => {
      starts.push({ kind, s })
      const a = new FakeAgent(script)
      agents.push(a)
      return a
    },
    folder: () => {
      const dir = mkdtempSync(join(tmpdir(), 'magi-synth-'))
      const f = { cwd: join(dir, 'work'), configDir: join(dir, 'config'), removed: false }
      mkdirSync(f.cwd)
      mkdirSync(f.configDir)
      folders.push(f)
      return { cwd: f.cwd, configDir: f.configDir, remove: () => void (f.removed = true) }
    },
    ...over,
  }
  return { synth: agentSynthesizer(deps), starts, agents, folders }
}

describe('the Synthesizer runs as an ACP agent session, one per merge', () => {
  test('it starts the chosen agent with the chosen model, the Synthesizer instructions and the question with the answers; then it closes', async () => {
    const h = harness()
    const r = await h.synth('the question', '<answer magus="MELCHIOR">a</answer>')
    expect(r).toEqual({ text: 'merged reply', model: 'gpt-5.4-mini', costUsd: 0.01 })
    expect(h.starts).toHaveLength(1)
    const { kind, s } = h.starts[0]!
    expect(kind).toBe('codex')
    expect(s.model).toBe('gpt-5.4-mini')
    expect(s.instructions).toBe(SYNTH_SYSTEM)
    expect(s.apiKey).toBe(KEYS.codex)
    expect(h.agents[0]!.sent).toEqual([[{ type: 'text', text: '<question>\nthe question\n</question>\n<answer magus="MELCHIOR">a</answer>' }]])
    expect(h.agents[0]!.stopped).toBe(true)
    expect(h.folders[0]!.removed).toBe(true)
  })

  test('no MCP and an empty working folder of its own, apart from its config folder; a new session and folder for each merge', async () => {
    const h = harness()
    await h.synth('q1', '<a/>')
    await h.synth('q2', '<a/>')
    expect(h.starts).toHaveLength(2)
    expect(h.agents[0]).not.toBe(h.agents[1])
    for (const { s } of h.starts) {
      expect('mcp' in s).toBe(false)
      expect(s.cwd).not.toBe(s.configDir)
    }
    expect(h.starts[0]!.s.cwd).not.toBe(h.starts[1]!.s.cwd)
    expect(h.folders.every((f) => f.removed)).toBe(true)
  })

  test('the model the agent reports is the one returned', async () => {
    const h = harness({}, (a) => {
      a.fire({ kind: 'model', model: 'gpt-5.5' })
      a.fire(ok('r'))
    })
    expect((await h.synth('q', '<a/>')).model).toBe('gpt-5.5')
  })

  test('every permission request is refused at once, without a card (no event leaves the Synthesizer)', async () => {
    const h = harness({}, (a) => {
      a.fire({ kind: 'approval', requestId: '7', tool: 'Bash', input: { command: 'cat /etc/passwd' } })
      a.fire({ kind: 'approval', requestId: '8', tool: 'Codex:edit', input: {} })
      a.fire(ok('r'))
    })
    await h.synth('q', '<a/>')
    expect(h.agents[0]!.answers.map(([id, d]) => [id, d.behavior])).toEqual([['7', 'deny'], ['8', 'deny']])
  })

  test('cost: the agent\'s cost when it reports one; null ("Synthesizer cost not available") when it does not (Codex)', async () => {
    expect((await harness({}, (a) => a.fire(ok('r', 0.02))).synth('q', '<a/>')).costUsd).toBe(0.02)
    expect((await harness({}, (a) => a.fire(ok('r'))).synth('q', '<a/>')).costUsd).toBeNull()
  })
})

describe('errors name the agent (the FAILED · synthesizer notice)', () => {
  test('a failed turn rejects with a SynthError naming the agent and carrying the vendor message', async () => {
    const h = harness({}, (a) => a.fire({ kind: 'result', ok: false, subtype: 'error', text: '401 invalid api key', costUsd: 0, contextWindow: null, sessionId: 's' }))
    const err = await h.synth('q', '<a/>').catch((e) => e)
    expect(err).toBeInstanceOf(SynthError)
    expect(err.agent).toBe('Codex')
    expect(err.message).toBe('Turn ended: error · 401 invalid api key')
    expect(h.agents[0]!.stopped).toBe(true)
    expect(h.folders[0]!.removed).toBe(true)
  })

  test('an agent process that exits before answering rejects, naming the agent', async () => {
    const err = await harness({}, (a) => a.fire({ kind: 'exit', code: 1, signal: null })).synth('q', '<a/>').catch((e) => e)
    expect(err).toBeInstanceOf(SynthError)
    expect(err.agent).toBe('Codex')
    expect(err.message).toBe('Process exited (code 1).')
  })

  test('an agent that cannot run here (not installed, no key) is refused before anything starts, naming the agent and why', async () => {
    const h = harness({ settings: async () => ({ agent: 'gemini', model: '' }) })
    const err = await h.synth('q', '<a/>').catch((e) => e)
    expect(err).toBeInstanceOf(SynthError)
    expect(err.agent).toBe('Gemini CLI')
    expect(err.message).toBe('no key: set it on Settings > Agents, or put it in /k/gemini.key')
    expect(h.starts).toEqual([])
    expect(h.folders).toEqual([])
  })

  test('no answer in time: rejects naming the agent, and the session is closed', async () => {
    const h = harness({ timeoutMs: 50 }, () => {})
    const err = await h.synth('q', '<a/>').catch((e) => e)
    expect(err).toBeInstanceOf(SynthError)
    expect(err.message).toMatch(/no answer/)
    expect(h.agents[0]!.stopped).toBe(true)
  })
})

describe('the pre-turn check: agent installed and key present', () => {
  test('null when the chosen agent can run; else the agent and why', async () => {
    expect(await harness().synth.check!()).toBeNull()
    expect(await harness({ settings: async () => ({ agent: 'gemini', model: '' }) }).synth.check!()).toEqual({ agent: 'Gemini CLI', why: 'no key: set it on Settings > Agents, or put it in /k/gemini.key' })
    expect(await harness({ settings: async () => ({ agent: 'grok', model: '' }), available: () => ({}) }).synth.check!()).toEqual({ agent: 'grok', why: 'unavailable' })
  })
})

describe('synthFolders: an empty folder of its own per merge, under <dataDir>/synth, handed to the synth user', () => {
  test('a fresh empty working folder and a config folder, opened with own.synthDir; remove() takes the whole run folder', () => {
    const data = mkdtempSync(join(tmpdir(), 'magi-synth-data-'))
    const opened: string[] = []
    const make = synthFolders(data, { ...noOwnership, synthDir: (p) => void opened.push(p) })
    const a = make()
    const b = make()
    expect(a.cwd).not.toBe(b.cwd)
    expect(a.cwd.startsWith(join(data, 'synth') + '/')).toBe(true)
    expect(readdirSync(a.cwd)).toEqual([])
    expect(existsSync(a.configDir)).toBe(true)
    expect(opened).toHaveLength(2)
    expect(a.cwd.startsWith(opened[0]! + '/') && a.configDir.startsWith(opened[0]! + '/')).toBe(true)
    a.remove()
    expect(existsSync(opened[0]!)).toBe(false)
    expect(existsSync(b.cwd)).toBe(true)
  })
})

describe('end to end over a real child (fake ACP agent as Codex): its own user, only its key, authenticate and the full-access mode', () => {
  const FAKE = join(import.meta.dirname, 'fixtures', 'acp', 'fake-agent.mjs')
  test('the Codex Synthesizer authenticates, sets agent-full-access, sends no MCP, refuses a permission request, and runs as synth', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magi-synth-e2e-'))
    const logFile = join(dir, 'agent.log')
    const req = { jsonrpc: '2.0', id: 9, method: 'session/request_permission', params: { sessionId: 'syn', toolCall: { toolCallId: 'c1', kind: 'execute', title: 'ls', rawInput: { command: 'ls /' } }, options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }] } }
    const script = {
      steps: [
        { expect: 'initialize', reply: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { systemPrompt: {} } }, authMethods: [{ id: 'api-key', name: 'API key' }, { id: 'chat-gpt', name: 'ChatGPT' }] } },
        { expect: 'authenticate', reply: {} },
        { expect: 'session/new', reply: { sessionId: 'syn', modes: { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }, { id: 'agent-full-access', name: 'Full Access' }] }, configOptions: [{ id: 'model', category: 'model', currentValue: 'gpt-5.4-mini' }] } },
        { expect: 'session/set_mode', reply: {} },
        { expect: 'session/set_config_option', reply: {} },
        { expect: 'session/prompt', send: [req] },
        {
          expect: 'response', id: 9, replyTo: 'session/prompt', reply: { stopReason: 'end_turn' },
          send: [{ method: 'session/update', params: { sessionId: 'syn', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MAGI says: merged.' } } } }],
        },
      ],
    }
    const ran: RunAs[] = []
    const reaped: RunAs[] = []
    // The test launcher stands in for sudo + magi-launch: it records the user, and adds the fake agent's script to the env.
    const launcher: Launcher = {
      wrap: (as, sp) => (ran.push(as), { ...sp, env: { ...sp.env, FAKE_ACP_SCRIPT: JSON.stringify(script), FAKE_ACP_LOG: logFile } }),
      reap: async (as) => void reaped.push(as),
    }
    const codex = MAGI_ENTRIES.find((e) => e.id === 'codex')!
    const inst: InstalledAgent = { id: 'codex', version: '1', source: 'registry', status: 'installed', command: process.execPath, args: [FAKE], keyFile: 'openai.key', keyEnv: 'CODEX_API_KEY', models: null }
    const synth = agentSynthesizer({
      settings: async () => ({ agent: 'codex', model: 'gpt-5.5' }),
      available: () => ({ codex: { available: true } }),
      keys: () => KEYS,
      nameOf: () => 'Codex',
      start: (kind) => startSynth(kind, { entry: codex, installed: inst, launcher }),
      folder: synthFolders(join(dir, 'data'), noOwnership),
    })
    const r = await synth('q', '<a/>')
    expect(r).toEqual({ text: 'MAGI says: merged.', model: 'gpt-5.5', costUsd: null })
    expect(ran).toEqual(['synth'])
    expect(reaped).toEqual(['synth'])
    const log = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const env = log[0].env as Record<string, string>
    // Only its own agent's key, in its environment; never in a message.
    expect(env.CODEX_API_KEY).toBe(KEYS.codex)
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(Object.values(env)).not.toContain(KEYS.claude)
    const ins = log.slice(1).map((x: { in: { method?: string; params?: Record<string, unknown>; id?: number; result?: unknown } }) => x.in)
    expect(ins.filter((m) => m.method).map((m) => m.method)).toEqual(['initialize', 'authenticate', 'session/new', 'session/set_mode', 'session/set_config_option', 'session/prompt'])
    expect(ins.find((m) => m.method === 'authenticate')!.params).toEqual({ methodId: 'api-key' })
    expect(ins.find((m) => m.method === 'session/set_mode')!.params).toMatchObject({ modeId: 'agent-full-access' })
    const sn = ins.find((m) => m.method === 'session/new')!.params as { cwd: string; mcpServers: unknown[]; systemPrompt?: unknown }
    expect(sn.mcpServers).toEqual([])
    expect(sn.cwd.startsWith(join(dir, 'data', 'synth') + '/')).toBe(true)
    expect(JSON.stringify(sn.systemPrompt)).toContain('You are the Synthesizer of MAGI')
    expect(ins.find((m) => m.id === 9 && !m.method)!.result).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } })
    expect(JSON.stringify(ins)).not.toContain(KEYS.codex)
    // The run folder is gone afterwards.
    expect(readdirSync(join(dir, 'data', 'synth'))).toEqual([])
  }, 15000)
})

// Quick fix Q3 (user, 2026-12-04): the counter-app reply gave three folders, three ways to run it and three container URLs.
describe('with a merged version the reply describes that one result', () => {
  test('one way to run the merged version, not each Magus\'s own, and no container address', () => {
    expect(SYNTH_SYSTEM).toContain('When the <merge_result> lists <merged_files>, the result is that ONE merged version')
    expect(SYNTH_SYSTEM).toMatch(/describe it: the branch, its folder and files/)
    expect(SYNTH_SYSTEM).toMatch(/give ONE way to run it, with the commands the operator runs on their own computer/)
    expect(SYNTH_SYSTEM).toMatch(/never each Magus's own folder, steps or way to run it/)
    expect(SYNTH_SYSTEM).toMatch(/never an address or port from inside the Magi's containers/)
    // Without a merged version (one answer, or none merged) the reply is written as before.
    expect(SYNTH_SYSTEM).toMatch(/Without <merged_files>, write the reply from the answers as above/)
  })
})

// R1 (user, 2026-12-04): turn 3 merged nothing and the reply said it had no details about the branch.
describe('the reply describes the merged branch as it stands, every turn', () => {
  test('<branch_state> is the merged result now, whether or not this turn merged; competing versions are named', () => {
    expect(SYNTH_SYSTEM).toContain('<branch_state>')
    expect(SYNTH_SYSTEM).toMatch(/whether or not this turn merged anything/)
    expect(SYNTH_SYSTEM).toMatch(/describe the merged result as it stands on the branch/)
    expect(SYNTH_SYSTEM).toMatch(/not from the Magi's claims/)
    expect(SYNTH_SYSTEM).toMatch(/several competing versions of the same thing.*say so plainly and name them/)
  })

  test('S-12: a version pending the reply vote is described as pending, never as absent', () => {
    expect(SYNTH_SYSTEM).toMatch(/<pending_files>.*describe that Magus's work as pending the vote, never as absent/)
  })
})

// Task 5 of the reachable services (spec 2026-12-04-reachable-services §5): the merged services, with their real addresses.
describe('the reply gives the merged services as links', () => {
  test('<services>: a running service\'s http address as a link; the only exception to the container-address rule', () => {
    expect(SYNTH_SYSTEM).toContain('<services>')
    expect(SYNTH_SYSTEM).toMatch(/write each http:\/\/ address as a Markdown link/)
    expect(SYNTH_SYSTEM).toMatch(/the addresses in <services> are the only exception/)
  })

  // Update 2026-12-11 (spec 2026-12-04-reachable-services): no dead links.
  test('update 2026-12-11: a link only for a running service; starting or failed is said with its reason; none for one that never started', () => {
    expect(SYNTH_SYSTEM).toMatch(/only a running service has an address in <services>/)
    expect(SYNTH_SYSTEM).toMatch(/For a service in any other state \(starting, not-listening, failed, stopped, pending-vote\), give no address and no link: say its state and the reason <services> gives/)
    expect(SYNTH_SYSTEM).toMatch(/Never take a service address or port from the Magi's answers: a Magus may give one that is not live/)
    expect(SYNTH_SYSTEM).toMatch(/the Services card in MAGI shows the link once it runs/)
    // The old rules that gave a link before the service ran are gone.
    expect(SYNTH_SYSTEM).not.toMatch(/state pending-vote: give its address as a link too/)
    expect(SYNTH_SYSTEM).not.toMatch(/Say that a service may still be starting/)
  })
})

// Review m8 (S-07 ruling 15): a plain folder has no branch for the operator.
describe('a plain-folder Conversation is described without a branch', () => {
  test('when <branch_state> says MAGI keeps the merged version of the folder, the reply names no branch and no git command', () => {
    expect(SYNTH_SYSTEM).toMatch(/When <branch_state> says MAGI keeps the merged version \(of this folder, or itself.*there is no branch for the operator.*call it the merged version, never a branch.*Apply.*no git command/)
    expect(SYNTH_SYSTEM).toMatch(/this comes before every rule above that names a branch/)
  })
})
