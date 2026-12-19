import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'

// The fake worktrees (/w/<id>) have no .git/config; their remotes are `origin` and `staging` (the real reader: git-remotes.test.ts).
vi.mock('../src/runtime/gitRemotes.js', () => ({ remoteNames: () => ['origin', 'staging'] }))
import type { Agent, AgentEvent, AgentKind, AgentStart, Content, Decision, MagusId, StartAgent } from '../src/agents/types.js'
import { DEFAULT_GENERAL, DEFAULT_ROLES } from '../src/config/defaults.js'
import { reaping } from '../src/agents/start.js'
import { createRuntime, type MagusRunConfig, type RuntimeDeps, UNMERGED } from '../src/runtime/conversation.js'
import { SynthError } from '../src/runtime/synthesizer.js'
import { MERGE_ROUNDS } from '../src/runtime/merge.js'
import type { RebaseResult, Versions } from '../src/runtime/versions.js'
import { type McpEntry, secretValues } from '../src/store/mcps.js'
import type { ServiceDecl } from '../src/store/services.js'
import { privateSeqs } from '../src/store/events.js'
import { Holds, TICKET_HOLD } from '../src/runtime/hold.js'

const IDS: MagusId[] = ['melchior', 'balthasar', 'casper']

class FakeAgent implements Agent {
  sent: Content[] = []
  answers: Array<{ requestId: string; d: Decision }> = []
  interrupts = 0
  dead = false
  private fns: Array<(e: AgentEvent) => void> = []
  constructor(readonly id: MagusId, readonly start: AgentStart) {}
  alive = () => !this.dead
  send = (c: Content) => void this.sent.push(c)
  interrupt = () => void this.interrupts++
  answer = (requestId: string, d: Decision) => void this.answers.push({ requestId, d })
  stop = async () => {}
  on = (fn: (e: AgentEvent) => void) => void this.fns.push(fn)
  fire(e: AgentEvent) {
    if (e.kind === 'exit') this.dead = true
    this.fns.forEach((fn) => fn(e))
  }
}

type Ev = { type: string; magus?: string; [k: string]: unknown }

function setup(over: Partial<RuntimeDeps> = {}, synthText = 'MAGI says: add subtracts.') {
  const events: Ev[] = []
  const starts: AgentStart[] = []
  const agents = {} as Record<MagusId, FakeAgent>
  const synthCalls: Array<{ question: string; answersXml: string }> = []
  const saved: Array<[string, string]> = []
  const root = mkdtempSync(join(tmpdir(), 'magi-rt-'))
  const cfgs = Object.fromEntries(
    IDS.map((id) => [id, { kind: 'claude', model: 'haiku', files: { general: DEFAULT_GENERAL, role: DEFAULT_ROLES[id], advanced: '' } }]),
  ) as Record<MagusId, MagusRunConfig>
  const startedBy: AgentKind[] = []
  const fake = (kind: AgentKind): StartAgent => (s) => {
    starts.push(s)
    startedBy.push(kind)
    agents[s.id] = new FakeAgent(s.id, s)
    return agents[s.id]
  }
  const rt = createRuntime({
    convId: 'c1',
    emit: async (ev) => void events.push(ev as Ev),
    startFor: fake,
    configFor: async (id) => structuredClone(cfgs[id]),
    keys: () => ({ claude: 'k', codex: 'k-openai', gemini: null }),
    available: () => ({ claude: { available: true }, codex: { available: true }, gemini: { available: true } }),
    dataDir: root,
    synth: async (question, answersXml) => {
      synthCalls.push({ question, answersXml })
      return { text: synthText, model: 'claude-haiku-5-5', costUsd: 0.001 }
    },
    workspace: Object.fromEntries(IDS.map((id) => [id, { cwd: `/w/${id}`, configDir: join(root, `cfg-${id}`) }])) as RuntimeDeps['workspace'],
    sessions: {},
    saveSession: async (m, s) => void saved.push([m, s]),
    budgetUsd: '0.30',
    unfinished: false,
    pendingApprovalIds: [],
    ...over,
  })
  const result = (id: MagusId, text: string, ok = true) =>
    agents[id].fire({ kind: 'result', ok, subtype: ok ? 'success' : 'error_during_execution', text, costUsd: 0.01, contextWindow: 200000, sessionId: `s-${id}` })
  const statuses = (id: MagusId) => events.filter((e) => e.type === 'status' && e.magus === id).map((e) => e.status)
  const types = () => events.map((e) => e.type)
  return { rt, events, starts, agents, synthCalls, saved, result, statuses, types, cfgs, startedBy, root }
}

async function runAll(h: ReturnType<typeof setup>, scores: Record<MagusId, string>) {
  await h.rt.say('Does add work?', 'all', [])
  for (const id of IDS) h.result(id, `${id} answer`)
  await h.rt.flush()
  for (const id of IDS) h.result(id, scores[id])
  await h.rt.flush()
}

describe('conversation runtime', () => {
  test('Task 9: the session total of a result is stored with the session; a later start with a resume id gets it as resumeCost', async () => {
    const saves: Array<[string, string, number | undefined]> = []
    const h = setup({ saveSession: async (m, s, c) => void saves.push([m, s, c]) })
    await h.rt.flush()
    await h.rt.say('hi', 'casper', [])
    h.agents.casper.fire({ kind: 'result', ok: true, subtype: 'end_turn', text: 'a', costUsd: 0.0004, sessionCostUsd: 0.0058, contextWindow: 1, sessionId: 's-casper' })
    await h.rt.flush()
    expect(saves.at(-1)).toEqual(['casper', 's-casper', 0.0058])
    const r = setup({ sessions: { casper: 'old' }, costs: { casper: 0.0058 } })
    await r.rt.flush()
    expect(r.starts.find((s) => s.id === 'casper')).toMatchObject({ resume: 'old', resumeCost: 0.0058 })
    expect(r.starts.find((s) => s.id === 'melchior')!.resumeCost).toBeUndefined()
  })

  test('Task 9: a new session id (resume fell back) resets the stored total; a stored total of another agent is not passed', async () => {
    const saves: Array<[string, string, number | undefined]> = []
    const h = setup({ sessions: { casper: 'old' }, costs: { casper: 0.5 }, saveSession: async (m, s, c) => void saves.push([m, s, c]) })
    await h.rt.flush()
    // fixes3: a session is saved once a prompt went to it.
    await h.rt.say('q', 'casper', [])
    h.agents.casper.fire({ kind: 'init', sessionId: 'fresh' })
    await h.rt.flush()
    expect(saves.at(-1)).toEqual(['casper', 'fresh', 0])
    const k = setup({ sessions: { casper: 'codex:x' }, costs: { casper: 0.5 } })
    await k.rt.flush()
    expect(k.starts.find((s) => s.id === 'casper')!.resumeCost).toBeUndefined()
  })

  test('starts one agent per Magus with role, model, budget and its own worktree', async () => {
    const h = setup()
    await h.rt.flush()
    expect(h.starts.map((s) => s.id)).toEqual(IDS)
    expect(h.starts[2]).toMatchObject({ kind: 'claude', cwd: '/w/casper', configDir: join(h.root, 'cfg-casper'), model: 'haiku', budgetUsd: '0.30', apiKey: 'k' })
    expect(h.starts[2].instructions).toContain('CASPER')
  })

  test('all-turn: answers → synth → vote → verdict ok', async () => {
    const h = setup()
    await runAll(h, { melchior: '{"agreement": 90, "why": "fine"}', balthasar: '{"agreement": 70, "why": "ok"}', casper: '{"agreement": 100, "why": "yes"}' })
    const t = h.types()
    expect(t.indexOf('user')).toBeLessThan(t.indexOf('synth-start'))
    expect(t.indexOf('synth-start')).toBeLessThan(t.indexOf('synth'))
    expect(t.indexOf('synth')).toBeLessThan(t.indexOf('vote-start'))
    expect(h.events.filter((e) => e.type === 'vote').map((e) => e.agreement)).toEqual([90, 70, 100])
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ type: 'verdict', ok: true, objectors: [] })
    for (const id of IDS) expect(h.statuses(id).at(-1)).toBe('pass')
    expect(h.synthCalls[0].question).toBe('Does add work?')
    expect(h.synthCalls[0].answersXml).toContain('<answer magus="CASPER" role="Requirements & QA">\ncasper answer\n</answer>')
  })

  test('a finished Magus waits, and scoring never puts it back to working', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    h.result('casper', 'a')
    await h.rt.flush()
    expect(h.statuses('casper').at(-1)).toBe('waiting')
    h.result('melchior', 'a')
    h.result('balthasar', 'a')
    await h.rt.flush()
    const afterVoteStart = h.events.slice(h.events.findIndex((e) => e.type === 'vote-start'))
    expect(afterVoteStart.filter((e) => e.type === 'status' && e.status === 'working')).toEqual([])
    const afterUser = h.events.slice(h.events.findIndex((e) => e.type === 'user'))
    expect(afterUser.filter((e) => e.type === 'status' && e.magus === 'casper').map((e) => e.status)).not.toContain('idle')
  })

  test('one score below 50 blocks and names the objector', async () => {
    const h = setup()
    await runAll(h, { melchior: '{"agreement": 90, "why": "a"}', balthasar: '{"agreement": 50, "why": "b"}', casper: '{"agreement": 49, "why": "c"}' })
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ type: 'verdict', ok: false, objectors: ['casper'] })
    expect(h.statuses('casper').at(-1)).toBe('blocked')
    expect(h.statuses('balthasar').at(-1)).toBe('pass')
  })

  test('invalid vote JSON counts as no score and blocks', async () => {
    const h = setup()
    await runAll(h, { melchior: 'I agree', balthasar: '{"agreement": 80, "why": "b"}', casper: '{"agreement": 80, "why": "c"}' })
    expect(h.events.find((e) => e.type === 'vote' && e.magus === 'melchior')).toMatchObject({ agreement: null, why: 'No valid score.' })
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ type: 'verdict', ok: false, objectors: ['melchior'] })
  })

  test('vote text is not shown as say', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    h.agents.casper.fire({ kind: 'say', text: '{"agreement": 80, "why": "c"}' })
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'say' && String(e.text).includes('agreement'))).toEqual([])
  })

  test('message to one magus emits reply, no synth', async () => {
    const h = setup()
    await h.rt.say('only you', 'casper', [])
    expect(h.agents.casper.sent).toHaveLength(1)
    expect(h.agents.melchior.sent).toHaveLength(0)
    h.result('casper', 'my answer')
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'reply')).toMatchObject({ magus: 'casper', text: 'my answer' })
    expect(h.types()).not.toContain('synth-start')
    expect(h.statuses('casper').at(-1)).toBe('idle')
  })

  test('identical Bash from two magi share a group; worktree paths are made relative first', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    h.agents.melchior.fire({ kind: 'approval', requestId: 'r1', tool: 'Bash', input: { command: 'cat /w/melchior/add.js', description: 'read it' } })
    h.agents.balthasar.fire({ kind: 'approval', requestId: 'r2', tool: 'Bash', input: { command: 'cat /w/balthasar/add.js', timeout: 5 } })
    h.agents.casper.fire({ kind: 'approval', requestId: 'r3', tool: 'Bash', input: { command: 'rm -rf x' } })
    await h.rt.flush()
    const ap = h.events.filter((e) => e.type === 'approval')
    expect(ap[0].group).toBe(ap[1].group)
    expect(ap[2].group).not.toBe(ap[0].group)
    expect(ap[0]).toMatchObject({ magus: 'melchior', tool: 'Bash', action: 'cat /w/melchior/add.js', reason: 'read it', alternative: 'Not provided by the agent.' })
    expect(h.statuses('melchior').at(-1)).toBe('input')
  })

  test('approve answers the agent, marks it done and resumes working', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    h.agents.casper.fire({ kind: 'approval', requestId: 'r1', tool: 'Bash', input: { command: 'node --test .' } })
    await h.rt.flush()
    const id = String(h.events.find((e) => e.type === 'approval')!.id)
    await h.rt.approve([id], 'approved')
    expect(h.agents.casper.answers).toEqual([{ requestId: 'r1', d: { behavior: 'allow', updatedInput: { command: 'node --test .' } } }])
    expect(h.events.find((e) => e.type === 'approval-done')).toMatchObject({ id, as: 'approved' })
    expect(h.statuses('casper').at(-1)).toBe('working')
  })

  test('safer path is a deny carrying the operator note', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    h.agents.casper.fire({ kind: 'approval', requestId: 'r1', tool: 'Bash', input: { command: 'rm -rf build' } })
    await h.rt.flush()
    const id = String(h.events.find((e) => e.type === 'approval')!.id)
    await h.rt.approve([id], 'safer', 'use git clean -n first')
    expect(h.agents.casper.answers[0].d).toEqual({ behavior: 'deny', message: 'The operator asks you to take this safer path instead: use git clean -n first' })
  })

  test('partial approval reaches the synthesizer as operator decisions', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    h.agents.melchior.fire({ kind: 'approval', requestId: 'r1', tool: 'Bash', input: { command: 'node --test .' } })
    h.agents.casper.fire({ kind: 'approval', requestId: 'r2', tool: 'Bash', input: { command: 'node --test .' } })
    await h.rt.flush()
    const [a, b] = h.events.filter((e) => e.type === 'approval').map((e) => String(e.id))
    await h.rt.approve([a], 'approved')
    await h.rt.approve([b], 'denied')
    for (const id of IDS) h.result(id, 'x')
    await h.rt.flush()
    expect(h.synthCalls[0].answersXml).toContain('<operator_decisions>\nnode --test .: approved for MELCHIOR; denied for CASPER\n</operator_decisions>')
  })

  test('auto-approve: the next request for the same tool is allowed without an approval event', async () => {
    const h = setup({ auto: false }) // manual mode: "always allow" (spec 2026-11-17-auto-mode)
    await h.rt.say('q', 'all', [])
    h.agents.casper.fire({ kind: 'approval', requestId: 'r1', tool: 'Bash', input: { command: 'ls' } })
    await h.rt.flush()
    const id = String(h.events.find((e) => e.type === 'approval')!.id)
    await h.rt.approve([id], 'approved', 'auto-approve Bash', true)
    h.agents.casper.fire({ kind: 'approval', requestId: 'r2', tool: 'Bash', input: { command: 'pwd' } })
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'approval')).toHaveLength(1)
    expect(h.agents.casper.answers[1]).toEqual({ requestId: 'r2', d: { behavior: 'allow', updatedInput: { command: 'pwd' } } })
  })

  test('a MAGI connector tool (delete) is never auto-approved: it asks every time', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    const tool = 'mcp__magi__linear_delete_issue'
    h.agents.melchior.fire({ kind: 'approval', requestId: 'r1', tool, input: { id: '488-6' } })
    await h.rt.flush()
    const id = String(h.events.find((e) => e.type === 'approval')!.id)
    await h.rt.approve([id], 'approved', undefined, true)
    h.agents.melchior.fire({ kind: 'approval', requestId: 'r2', tool, input: { id: '488-5' } })
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'approval')).toHaveLength(2)
    expect(h.agents.melchior.answers).toHaveLength(1)
  })

  test('confirm: a MAGI card that names the service and target, resolved by the operator', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    const p = h.rt.confirm('melchior', { action: 'Delete Linear issue 488-6', impact: 'Archives Linear issue 488-6 in Linear, outside the worktree.' }, 'mcp__magi__linear_delete_issue')
    await h.rt.flush()
    const card = h.events.find((e) => e.type === 'approval')!
    expect(card).toMatchObject({ magus: 'melchior', action: 'Delete Linear issue 488-6', impact: 'Archives Linear issue 488-6 in Linear, outside the worktree.' })
    await h.rt.approve([String(card.id)], 'denied')
    expect(await p).toEqual({ ok: false, message: 'The operator denied this. Do not retry it; continue without it.' })
    const q = h.rt.confirm('melchior', { action: 'Delete Linear issue 488-6', impact: 'x' }, 'mcp__magi__linear_delete_issue')
    await h.rt.flush()
    await h.rt.approve([String(h.events.filter((e) => e.type === 'approval')[1]!.id)], 'approved', undefined, true)
    expect(await q).toEqual({ ok: true, message: '' })
    expect(h.agents.melchior.answers).toEqual([])
  })

  test('confirm: a card that goes away unanswered (the Magus finishes) is a denial', async () => {
    const h = setup()
    await h.rt.say('q', 'casper', [])
    const p = h.rt.confirm('casper', { action: 'Delete Notion page x', impact: 'y' }, 'mcp__magi__notion_trash_page')
    await h.rt.flush()
    h.result('casper', 'done')
    expect((await p).ok).toBe(false)
  })

  test('a MAGI write tool may be always-allowed; a delete tool never', async () => {
    const h = setup({ auto: false }) // manual mode: "always allow" (spec 2026-11-17-auto-mode)
    await h.rt.say('q', 'all', [])
    h.agents.melchior.fire({ kind: 'approval', requestId: 'r1', tool: 'mcp__magi__linear_comment', input: { id: '488-5', body: 'a' } })
    await h.rt.flush()
    await h.rt.approve([String(h.events.find((e) => e.type === 'approval')!.id)], 'approved', undefined, true)
    h.agents.melchior.fire({ kind: 'approval', requestId: 'r2', tool: 'mcp__magi__linear_comment', input: { id: '488-5', body: 'b' } })
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'approval')).toHaveLength(1)
  })

  test('each Magus starts with its own MAGI tools spec', async () => {
    const mcp = (id: string) => ({ url: 'http://x/mcp', token: `t-${id}`, allowed: [] })
    const h = setup({ mcp: { melchior: mcp('melchior'), balthasar: mcp('balthasar'), casper: mcp('casper') } })
    await h.rt.flush()
    expect(h.starts.map((s) => s.mcp?.token)).toEqual(['t-melchior', 't-balthasar', 't-casper'])
  })

  // Live run 2026-11-13 (seq 880–896): Notion read was granted to BALTHASAR while the Conversation was open;
  // its process kept the tools it started with and answered "no Notion tools found".
  describe('a Grant change reaches the Magus at its next turn', () => {
    const spec = (id: string, allowed: string[] = []) => ({ url: 'http://x/mcp', token: `t-${id}`, allowed })
    const opened = () => setup({ mcp: { melchior: spec('melchior', ['mcp__magi__notion_search']), balthasar: spec('balthasar'), casper: spec('casper') } })

    test('a Magus whose tools changed restarts with the new list, resuming its session, and is told what changed', async () => {
      const h = opened()
      await runAll(h, { melchior: '{"agreement": 90}', balthasar: '{"agreement": 90}', casper: '{"agreement": 90}' })
      const old = h.agents.balthasar
      h.rt.updateMcp({
        melchior: { mcp: spec('melchior', ['mcp__magi__notion_search']), access: 'Notion: read' },
        balthasar: { mcp: spec('balthasar', ['mcp__magi__notion_search']), access: 'Notion: read' },
        casper: { mcp: spec('casper'), access: 'Notion: off' },
      })
      await h.rt.say('list my Notion items', 'all', [])
      // Quick fix Q1: after a three-Magi turn every agent was stopped (its leftover processes reaped), so all three start again here.
      const restarts = h.starts.slice(3)
      expect(restarts.map((s) => s.id).sort()).toEqual(['balthasar', 'casper', 'melchior'])
      const b = restarts.find((s) => s.id === 'balthasar')!
      expect(b.mcp?.allowed).toEqual(['mcp__magi__notion_search'])
      expect(b.resume).toBe('s-balthasar')
      expect(h.agents.balthasar).not.toBe(old)
      const first = h.agents.balthasar.sent[0][0] as { type: string; text: string }
      expect(first.text).toContain('MAGI: your Connector access changed since your last answer. It is now: Notion: read.')
      expect(JSON.stringify(h.agents.balthasar.sent[0])).toContain('list my Notion items')
      expect(JSON.stringify(h.agents.melchior.sent.at(-1))).not.toContain('Connector access changed')
    })

    test('an external MCP turned on (same allowed list) restarts that Magus and the note names it', async () => {
      const h = opened()
      await h.rt.flush()
      h.rt.updateMcp({ balthasar: { mcp: { ...spec('balthasar'), ext: 'abc123' }, access: 'Notion: off; MCPs: fs' } })
      await h.rt.say('q', 'all', [])
      expect(h.starts.slice(3).map((s) => s.id)).toEqual(['balthasar'])
      expect(JSON.stringify(h.agents.balthasar.sent[0])).toContain('MCPs: fs')
    })

    test('the old process is stopped', async () => {
      const h = opened()
      await h.rt.flush()
      let stopped = 0
      h.agents.balthasar.stop = async () => void stopped++
      h.rt.updateMcp({ balthasar: { mcp: spec('balthasar', ['mcp__magi__notion_search']), access: 'Notion: read' } })
      await h.rt.say('q', 'all', [])
      expect(stopped).toBe(1)
    })

    test('no change, no restart and no note', async () => {
      const h = opened()
      h.rt.updateMcp({ balthasar: { mcp: spec('balthasar'), access: 'Notion: off' } })
      await h.rt.say('q', 'all', [])
      expect(h.starts).toHaveLength(3)
      expect(JSON.stringify(h.agents.balthasar.sent)).not.toContain('Connector access changed')
    })

    test('a Magus not addressed in the next turn gets the change at the turn that addresses it', async () => {
      const h = opened()
      h.rt.updateMcp({ balthasar: { mcp: spec('balthasar', ['mcp__magi__notion_search']), access: 'Notion: read' } })
      await h.rt.say('q', 'casper', [])
      expect(h.starts).toHaveLength(3)
      h.result('casper', 'done')
      await h.rt.flush()
      await h.rt.say('q2', 'balthasar', [])
      expect(h.starts.slice(3).map((s) => s.id)).toEqual(['balthasar'])
      expect(JSON.stringify(h.agents.balthasar.sent[0])).toContain('Connector access changed')
    })
  })

  test('a turn that ends drops its pending approvals as gone', async () => {
    const h = setup()
    await h.rt.say('q', 'casper', [])
    h.agents.casper.fire({ kind: 'approval', requestId: 'r1', tool: 'Bash', input: { command: 'ls' } })
    h.result('casper', 'done')
    await h.rt.flush()
    expect(h.types()).toContain('approval-gone')
  })

  test('interrupt: the interrupted magus answer reads as interrupted', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    await h.rt.interrupt('casper')
    expect(h.agents.casper.interrupts).toBe(1)
    expect(h.agents.melchior.interrupts).toBe(0)
    h.result('casper', '', false)
    h.result('melchior', 'a')
    h.result('balthasar', 'b')
    await h.rt.flush()
    expect(h.synthCalls[0].answersXml).toContain('(interrupted by the operator, no answer)')
    expect(h.events.some((e) => e.type === 'system' && e.text === 'CASPER interrupted by the operator')).toBe(true)
  })

  test('sessions are saved on init and result', async () => {
    const h = setup()
    await h.rt.flush()
    h.agents.casper.fire({ kind: 'init', sessionId: 'abc' })
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'x')
    await h.rt.flush()
    expect(h.saved).toEqual([['casper', 'abc'], ['casper', 's-casper']])
  })

  test('attachments reach the Magus as one line per file with its path, never inline', async () => {
    const h = setup()
    await h.rt.say('see', 'casper', [
      { name: 'a.png', size: 3, path: '/data/uploads/c1/casper/1-a.png' },
      { name: 'n.txt', size: 2048, path: '/data/uploads/c1/shared/2-n.txt' },
      { name: 'x.zip', size: 3 * 1024 * 1024, path: '/data/uploads/c1/shared/3-x.zip' },
    ])
    expect(h.agents.casper.sent[0]).toEqual([
      { type: 'text', text: 'see' },
      {
        type: 'text',
        text: 'File "a.png" (3 B): /data/uploads/c1/casper/1-a.png\nFile "n.txt" (2.0 KB): /data/uploads/c1/shared/2-n.txt\nFile "x.zip" (3.0 MB): /data/uploads/c1/shared/3-x.zip',
      },
    ])
    expect(h.events.find((e) => e.type === 'user')).toMatchObject({ to: 'casper', text: 'see', files: ['a.png', 'n.txt', 'x.zip'] })
  })

  test('restart closes an unfinished turn', async () => {
    const h = setup({ unfinished: true, pendingApprovalIds: ['a1', 'a2'], sessions: { casper: 'old' } })
    await h.rt.flush()
    // The cut-off turn is closed for good: the next open must not report it again.
    expect(h.types().slice(0, 4)).toEqual(['system', 'approval-gone', 'approval-gone', 'turn-end'])
    expect(h.events.find((e) => e.type === 'system')).toMatchObject({ text: 'MAGI restarted: the last turn was cut off.' })
    expect(h.events.filter((e) => e.type === 'approval-gone').map((e) => e.id)).toEqual(['a1', 'a2'])
    expect(h.starts.find((s) => s.id === 'casper')!.resume).toBe('old')
    await h.rt.say('again', 'casper', [])
    expect(h.agents.casper.sent).toHaveLength(1)
  })

  test('a magus that dies mid-turn: offline + fail, and the turn finishes with the others', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    h.agents.casper.fire({ kind: 'exit', code: 1, signal: null })
    h.result('melchior', 'a')
    h.result('balthasar', 'b')
    await h.rt.flush()
    expect(h.statuses('casper')).toContain('offline')
    expect(h.events.some((e) => e.type === 'fail' && e.magus === 'casper')).toBe(true)
    expect(h.synthCalls).toHaveLength(1)
    expect(h.synthCalls[0].answersXml).toContain('(failed: process exited, no answer)')
  })

  test('every finished operation ends with turn-end: reply, verdict, failed synthesis', async () => {
    const one = setup()
    await one.rt.say('q', 'casper', [])
    one.result('casper', 'x')
    await one.rt.flush()
    expect(one.events.at(-1)).toEqual({ type: 'turn-end' })

    const all = setup()
    await runAll(all, { melchior: '{"agreement": 90}', balthasar: '{"agreement": 90}', casper: '{"agreement": 90}' })
    expect(all.events.at(-1)).toEqual({ type: 'turn-end' })
    expect(all.events.filter((e) => e.type === 'turn-end')).toHaveLength(1)

    const failing = setup({ synth: async () => Promise.reject(new Error('overloaded')) })
    await failing.rt.say('q', 'all', [])
    for (const id of IDS) failing.result(id, 'a')
    await failing.rt.flush()
    expect(failing.types().slice(-2)).toEqual(['status', 'turn-end'])
    expect(failing.events.some((e) => e.type === 'system' && String(e.text).startsWith('Synthesizer failed'))).toBe(true)
  })

  test('a failing session save is logged, not an unhandled rejection, and flush still resolves', async () => {
    const h = setup({ saveSession: async () => Promise.reject(new Error('db down')) })
    await h.rt.say('q', 'casper', [])
    h.agents.casper.fire({ kind: 'init', sessionId: 'x' })
    await expect(h.rt.flush()).resolves.toBeUndefined()
  })

  test('stopping in the middle of a turn tells the open tabs and closes the turn', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    h.agents.casper.fire({ kind: 'approval', requestId: 'r1', tool: 'Bash', input: { command: 'ls' } })
    await h.rt.flush()
    const before = h.events.length
    await h.rt.stop()
    const after = h.events.slice(before)
    expect(after[0]).toMatchObject({ type: 'system', text: 'MAGI paused this Conversation: another Conversation was opened, or MAGI stopped.' })
    expect(after.some((e) => e.type === 'approval-gone')).toBe(true)
    expect(after.filter((e) => e.type === 'status').map((e) => e.status)).toEqual(['offline', 'offline', 'offline'])
    expect(after.at(-1)).toEqual({ type: 'turn-end' })
  })

  test('stopping the runtime on purpose records no failure', async () => {
    const h = setup()
    await h.rt.flush()
    for (const id of IDS) h.agents[id].stop = async () => h.agents[id].fire({ kind: 'exit', code: 0, signal: null })
    await h.rt.flush()
    const before = h.events.length
    await h.rt.stop()
    expect(h.events.slice(before).filter((e) => e.type === 'fail')).toEqual([])
  })

  test('a say during a running turn is queued and sent when the turn ends', async () => {
    const h = setup()
    await h.rt.say('first', 'casper', [])
    await h.rt.say('second', 'all', [])
    expect(h.events.filter((e) => e.type === 'user').map((e) => e.text)).toEqual(['first'])
    expect(h.events.findLast((e) => e.type === 'queued')).toMatchObject({ type: 'queued', to: 'all', text: 'second' })
    expect(h.agents.melchior.sent).toHaveLength(0)
    h.result('casper', 'casper answer')
    await h.rt.flush()
    const t = h.types()
    expect(t.indexOf('reply')).toBeLessThan(t.lastIndexOf('user'))
    expect(h.events.findLast((e) => e.type === 'user')).toMatchObject({ to: 'all', text: 'second' })
    for (const id of IDS) expect(h.agents[id].sent.length).toBeGreaterThan(0)
  })

  test('queued messages wait for the whole deliberation, not just the answers', async () => {
    const h = setup()
    await h.rt.say('first', 'all', [])
    await h.rt.say('second', 'casper', [])
    for (const id of IDS) h.result(id, `${id} answer`)
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'user')).toHaveLength(1)
    for (const id of IDS) h.result(id, '{"agreement": 90, "why": "ok"}')
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'user')).toMatchObject({ to: 'casper', text: 'second' })
  })

  test('stopping with queued messages says they were not sent', async () => {
    const h = setup()
    await h.rt.say('first', 'casper', [])
    await h.rt.say('second', 'all', [])
    await h.rt.say('third', 'all', [])
    await h.rt.stop()
    expect(h.events.some((e) => e.type === 'system' && e.text === '2 queued messages were not sent.')).toBe(true)
    expect(h.events.filter((e) => e.type === 'user')).toHaveLength(1)
  })

  test('dead magus is restarted on next say with its last session', async () => {
    const h = setup()
    // fixes3: the session is saved once a prompt went to it; the process then dies in the middle of that turn.
    await h.rt.say('q0', 'casper', [])
    h.agents.casper.fire({ kind: 'init', sessionId: 's9' })
    h.agents.casper.fire({ kind: 'exit', code: 1, signal: null })
    await h.rt.flush()
    await h.rt.say('q', 'casper', [])
    const casperStarts = h.starts.filter((s) => s.id === 'casper')
    expect(casperStarts).toHaveLength(2)
    expect(casperStarts[1].resume).toBe('s9')
    expect(h.agents.casper.sent).toHaveLength(1)
  })
})

class FakeVersions implements Versions {
  calls: string[] = []
  heads: Record<string, string> = { melchior: 's-melchior', balthasar: 's-balthasar', casper: 's-casper' }
  changers = new Set<MagusId>()
  pub: string | null = null
  inside = new Set<MagusId>()
  n = 0
  async head(id: MagusId) {
    this.calls.push(`head ${id}`)
    return this.heads[id]
  }
  async snapshot(id: MagusId, message: string) {
    this.calls.push(`snapshot ${id} ${message}`)
    if (message.includes('work before')) return this.heads[id]
    this.heads[id] = `${id}-${++this.n}`
    return this.heads[id]
  }
  /** The Project's head as the Conversation took it (update 2026-12-11). */
  base = 'base-0'
  /** Magi whose copy holds work from an earlier turn that was never published: it differs only from the last published version. */
  stranded = new Set<MagusId>()
  async changed(id: MagusId, since: string) {
    this.calls.push(`changed ${id} ${since}`)
    return this.changers.has(id) || (this.stranded.has(id) && since === (this.pub ?? this.base))
  }
  async lastPublished() {
    return this.pub ?? this.base
  }
  async diff(id: MagusId, since: string) {
    this.calls.push(`diff ${id} ${since}`)
    return `+diff of ${id} since ${since}`
  }
  async published() {
    return this.pub
  }
  async publish(sha: string) {
    this.calls.push(`publish ${sha}`)
    this.pub = sha
  }
  async contains(id: MagusId, sha: string) {
    return this.inside.has(id) || this.heads[id] === sha
  }
  /** Update 2026-12-11: what each rebase does with the copy's unpublished work (default: nothing to carry, reset). */
  rebaseResult: Partial<Record<MagusId, RebaseResult>> = {}
  async rebase(id: MagusId, sha: string, tag: string, message: string): Promise<RebaseResult> {
    this.calls.push(`rebase ${id} ${sha} ${tag} ${message}`)
    const r = this.rebaseResult[id] ?? 'reset'
    if (r === 'reset') this.heads[id] = sha
    if (r === 'replayed') {
      this.heads[id] = `${sha}+${id}`
      this.inside.add(id)
    }
    return r
  }
  async consider(heads: Partial<Record<MagusId, string>>) {
    this.calls.push(`consider ${Object.entries(heads).map(([k, x]) => `${k}=${x}`).join(' ')}`)
  }
  ignoredPaths = new Set<string>()
  async ignored(_id: MagusId, paths: string[]) {
    return paths.some((p) => this.ignoredPaths.has(p))
  }
  /** Called at each share, before it resolves (a test looks at what the Magus was sent so far). */
  onShare: (to: MagusId) => void = () => {}
  shareFails = false
  state: { exists: boolean; top: string[] } = { exists: false, top: [] }
  mergedFails = false
  folder?: Versions['folder']
  async merged() {
    if (this.mergedFails) throw new Error('git failed')
    return this.state
  }
  async share(to: MagusId, from: MagusId[]) {
    this.calls.push(`share ${to} ${from.join(',')}`)
    this.onShare(to)
    if (this.shareFails) throw new Error('bundle refused')
  }
}

const VOTE = (n: number) => `{"agreement": ${n}, "why": "r"}`

describe('merged version: snapshots and one version', () => {
  test('without versions an all-turn has no merge events', async () => {
    const h = setup()
    await runAll(h, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    expect(h.types().filter((t) => t.startsWith('merge'))).toEqual([])
  })

  test('start commits are recorded per Magus at the start of an all-turn; each copy is compared with the last published version (update 2026-12-11)', async () => {
    const v = new FakeVersions()
    v.heads.casper = 'other-base'
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) expect(v.calls).toContain(`head ${id}`)
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    expect(v.calls).toContain('changed casper base-0')
    expect(v.calls).toContain('changed melchior base-0')
    expect(v.calls).not.toContain('changed casper other-base')
  })

  test('update 2026-12-11 (live case): work stranded by a FAILED turn is merged by a later turn where nobody changed anything; the diffs are from the last published version', async () => {
    const v = new FakeVersions()
    for (const id of IDS) v.stranded.add(id)
    const h = setup({ versions: v })
    await h.rt.say('avviala', 'all', [])
    for (const id of IDS) h.result(id, 'the app is already there')
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'merge-start')).toEqual({ type: 'merge-start', changers: ['melchior', 'balthasar', 'casper'] })
    expect(lastText(h.agents.melchior)).toContain('+diff of balthasar since base-0')
  })

  test('update 2026-12-11: a copy that does not contain magi/<conv> has its unpublished work carried onto it, and it counts', async () => {
    const v = new FakeVersions()
    v.pub = 'm1'
    v.inside = new Set(['melchior', 'balthasar'])
    v.rebaseResult.casper = 'replayed'
    v.stranded.add('casper')
    const h = setup({ versions: v, turnNo: 3 })
    await runAll(h, { melchior: VOTE(80), balthasar: VOTE(80), casper: VOTE(80) })
    expect(v.calls).toContain('rebase casper m1 magus/casper-c1-turn-4 MAGI: CASPER work before turn 4')
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([`publish ${v.heads.casper}`])
    expect(h.events.some((e) => e.type === 'system' && String(e.text).includes('carried'))).toBe(false)
  })

  test('update 2026-12-11: unpublished work that cannot be carried keeps the copy, is not merged this turn, and is said', async () => {
    const v = new FakeVersions()
    v.pub = 'm1'
    v.inside = new Set(['melchior', 'balthasar'])
    v.rebaseResult.casper = 'kept'
    v.stranded.add('casper')
    v.changers.add('casper')
    const h = setup({ versions: v, turnNo: 3 })
    await runAll(h, { melchior: VOTE(80), balthasar: VOTE(80), casper: VOTE(80) })
    expect(h.events.find((e) => e.type === 'system' && String(e.text).startsWith('MAGI could not carry'))).toEqual({
      type: 'system',
      text: "MAGI could not carry CASPER's unpublished work onto the merged version: both change the same lines. Its copy is kept as it was (also tagged magus/casper-c1-turn-4) and is not merged this turn.",
    })
    expect(h.types()).not.toContain('merge-start')
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
    expect(h.events.filter((e) => e.type === 'system' && e.text === UNMERGED)).toHaveLength(1)
  })

  test('update 2026-12-11: each publish records the heads it took into account (a merge, a single changer, a Magus alone)', async () => {
    const { h, v } = await toMerge()
    h.result('casper', LIST)
    await h.rt.flush()
    h.result('melchior', VOTE(80))
    await h.rt.flush()
    expect(v.calls.filter((c) => c.startsWith('consider'))).toEqual([`consider melchior=melchior-1 balthasar=balthasar-2 casper=${v.pub}`])
    const v2 = new FakeVersions()
    v2.changers.add('casper')
    const h2 = setup({ versions: v2 })
    await runAll(h2, { melchior: VOTE(80), balthasar: VOTE(80), casper: VOTE(80) })
    expect(v2.calls.filter((c) => c.startsWith('consider'))).toEqual(['consider melchior=melchior-1 balthasar=balthasar-2 casper=casper-3'])
    const v3 = new FakeVersions()
    v3.changers.add('casper')
    const h3 = setup({ versions: v3 })
    await h3.rt.say('q', 'casper', [])
    h3.result('casper', 'done')
    await h3.rt.flush()
    expect(v3.calls.filter((c) => c.startsWith('consider'))).toEqual([`consider casper=${v3.heads.casper}`])
  })

  test('update 2026-12-11: one stranded copy is the single changer, published after the vote', async () => {
    const v = new FakeVersions()
    v.pub = 'm1'
    v.inside = new Set(IDS)
    v.stranded.add('casper')
    const h = setup({ versions: v })
    await runAll(h, { melchior: VOTE(80), balthasar: VOTE(80), casper: VOTE(80) })
    expect(v.calls).toContain('diff casper m1')
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([`publish ${v.heads.casper}`])
    expect(h.events.find((e) => e.type === 'merge-done')).toMatchObject({ single: true, magus: 'casper' })
    expect(h.events.some((e) => e.type === 'system' && String(e.text).startsWith('Unmerged changes'))).toBe(false)
  })

  test('update 2026-12-11: a turn that ends FAILED or unpublished while a copy holds unpublished work says so; a clean turn does not', async () => {
    const NOTICE = "Unmerged changes from this turn remain in the Magi's copies; they will be merged at the next turn."
    const notices = (h: ReturnType<typeof setup>) => h.events.filter((e) => e.type === 'system' && e.text === NOTICE)
    // The live case: the Synthesizer fails (no credit), so no vote and no publish.
    const v = new FakeVersions()
    v.changers.add('casper')
    const failing = setup({ versions: v, synth: async () => Promise.reject(new Error('Credit balance is too low')) })
    await failing.rt.say('build it', 'all', [])
    for (const id of IDS) failing.result(id, 'a')
    await failing.rt.flush()
    expect(notices(failing)).toHaveLength(1)
    const t = failing.types()
    expect(t.lastIndexOf('system')).toBeLessThan(t.lastIndexOf('turn-end'))
    // The reply vote rejects the single changer's version: not published.
    const v2 = new FakeVersions()
    v2.stranded.add('melchior')
    const rejected = setup({ versions: v2 })
    await runAll(rejected, { melchior: VOTE(80), balthasar: VOTE(20), casper: VOTE(80) })
    expect(notices(rejected)).toHaveLength(1)
    // Every Magus failed its turn (a FAILED verdict): a copy that committed work earlier is still seen.
    const v3 = new FakeVersions()
    v3.stranded.add('balthasar')
    const allFailed = setup({ versions: v3 })
    await allFailed.rt.say('q', 'all', [])
    for (const id of IDS) allFailed.result(id, 'no credit', false)
    await allFailed.rt.flush()
    expect(allFailed.events.findLast((e) => e.type === 'verdict')).toMatchObject({ failed: true })
    expect(notices(allFailed)).toHaveLength(1)
    // Published, or nothing unpublished: no notice.
    const v4 = new FakeVersions()
    v4.changers.add('casper')
    const ok = setup({ versions: v4 })
    await runAll(ok, { melchior: VOTE(80), balthasar: VOTE(80), casper: VOTE(80) })
    expect(notices(ok)).toHaveLength(0)
    const clean = setup({ versions: new FakeVersions(), synth: async () => Promise.reject(new Error('Credit balance is too low')) })
    await clean.rt.say('q', 'all', [])
    for (const id of IDS) clean.result(id, 'a')
    await clean.rt.flush()
    expect(notices(clean)).toHaveLength(0)
  })

  test('each answer is snapshotted with "MAGI: <MAGUS> answer, turn <n>"', async () => {
    const v = new FakeVersions()
    const h = setup({ versions: v, turnNo: 4 })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    expect(v.calls.filter((c) => c.startsWith('snapshot') && c.includes('answer'))).toEqual(['snapshot melchior MAGI: MELCHIOR answer, turn 5', 'snapshot balthasar MAGI: BALTHASAR answer, turn 5', 'snapshot casper MAGI: CASPER answer, turn 5'])
  })

  test('the Magi get the message only after the start commits are recorded', async () => {
    const v = new FakeVersions()
    let sentBeforeHead = false
    const h = setup({ versions: v })
    const head = v.head.bind(v)
    v.head = async (id) => {
      if (h.agents[id].sent.length) sentBeforeHead = true
      return head(id)
    }
    await h.rt.say('q', 'all', [])
    expect(sentBeforeHead).toBe(false)
    for (const id of IDS) expect(h.agents[id].sent).toHaveLength(1)
  })

  test('no changers: synth and vote as today, nothing published', async () => {
    const v = new FakeVersions()
    const h = setup({ versions: v })
    await runAll(h, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    expect(h.synthCalls).toHaveLength(1)
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: true })
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
    expect(h.types().filter((t) => t.startsWith('merge'))).toEqual([])
  })

  test('one changer: published only after the reply vote passes', async () => {
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v })
    await runAll(h, { melchior: VOTE(80), balthasar: VOTE(80), casper: VOTE(80) })
    expect(v.calls).toContain('publish casper-3')
    expect(h.events.find((e) => e.type === 'merge-done')).toEqual({ type: 'merge-done', branch: 'magi/c1', single: true, magus: 'casper', applied: 0, rejected: 0 })
    const t = h.types()
    expect(t.indexOf('verdict')).toBeLessThan(t.indexOf('merge-done'))
    expect(t.at(-1)).toBe('turn-end')

    const v2 = new FakeVersions()
    v2.changers.add('casper')
    const blocked = setup({ versions: v2 })
    await runAll(blocked, { melchior: VOTE(80), balthasar: VOTE(20), casper: VOTE(80) })
    expect(v2.calls.filter((c) => c.startsWith('publish'))).toEqual([])
  })

  test('a Magus that failed is not snapshotted and is not a changer', async () => {
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    h.result('casper', 'boom', false)
    h.result('melchior', 'a')
    h.result('balthasar', 'b')
    await h.rt.flush()
    expect(v.calls.some((c) => c.startsWith('snapshot casper') && c.includes('answer'))).toBe(false)
    for (const id of IDS) h.result(id, VOTE(90))
    await h.rt.flush()
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
  })

  test('next all-turn rebases a Magus whose head does not contain magi/<conv>', async () => {
    const v = new FakeVersions()
    v.pub = 'm1'
    v.inside.add('melchior')
    v.inside.add('casper')
    const h = setup({ versions: v, turnNo: 1 })
    await h.rt.say('q', 'all', [])
    expect(v.calls.filter((c) => c.startsWith('rebase'))).toEqual(['rebase balthasar m1 magus/balthasar-c1-turn-2 MAGI: BALTHASAR work before turn 2'])
    // The start commit of the moved Magus is the merged version.
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    expect(v.calls).toContain('changed balthasar m1')

    const none = new FakeVersions()
    const h2 = setup({ versions: none })
    await h2.rt.say('q', 'all', [])
    expect(none.calls.filter((c) => c.startsWith('rebase'))).toEqual([])
  })

  test('a git error while preparing the turn is reported and the Magi still get the message', async () => {
    const v = new FakeVersions()
    v.head = async () => Promise.reject(new Error('not a git repository'))
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    expect(h.events.some((e) => e.type === 'system' && String(e.text).includes('not a git repository'))).toBe(true)
    for (const id of IDS) expect(h.agents[id].sent).toHaveLength(1)
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    for (const id of IDS) h.result(id, VOTE(90))
    await h.rt.flush()
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
  })
})

const lastText = (a: FakeAgent) => {
  const c = a.sent.at(-1) as Array<{ type: string; text?: string }>
  return c.map((b) => b.text ?? '').join('\n')
}
const scores = (o: Partial<Record<MagusId, number>>) => JSON.stringify({ scores: Object.fromEntries(Object.entries(o).map(([k, n]) => [k, { score: n, why: `w-${k}` }])) })
const LIST = JSON.stringify({ improvements: [
  { from: 'melchior', what: 'zero case', status: 'applied', why: '' },
  { from: 'melchior', what: 'NaN case', status: 'rejected', why: 'never happens' },
] })

/** Two changers (melchior, casper); casper's version is scored best, so CASPER merges. */
async function toMerge(over: Partial<RuntimeDeps> = {}) {
  const v = new FakeVersions()
  v.changers.add('melchior')
  v.changers.add('casper')
  const h = setup({ versions: v, ...over })
  await h.rt.say('Add cases', 'all', [])
  for (const id of IDS) h.result(id, `${id} answer`)
  await h.rt.flush()
  h.result('melchior', scores({ casper: 90 }))
  h.result('balthasar', scores({ melchior: 60, casper: 70 }))
  h.result('casper', scores({ melchior: 50 }))
  await h.rt.flush()
  return { h, v }
}

describe('merged version: scores, merge and check', () => {
  test('share is called for each scorer with the changers before scoreAsk, and for the integrator before mergeAsk', async () => {
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    // What each Magus had been sent when MAGI handed it the others' commits.
    const sentAtShare: string[] = []
    const h = setup({ versions: v })
    v.onShare = (to) => void sentAtShare.push(`${to} ${h.agents[to].sent.length}`)
    await h.rt.say('Add cases', 'all', [])
    for (const id of IDS) h.result(id, `${id} answer`)
    await h.rt.flush()
    // Each scorer gets the changers other than itself, before its score ask (one message so far: the question).
    expect(v.calls.filter((c) => c.startsWith('share'))).toEqual(['share melchior casper', 'share balthasar melchior,casper', 'share casper melchior'])
    expect(sentAtShare).toEqual(['melchior 1', 'balthasar 1', 'casper 1'])
    for (const id of IDS) expect(lastText(h.agents[id])).toContain('"scores"')
    h.result('melchior', scores({ casper: 90 }))
    h.result('balthasar', scores({ melchior: 60, casper: 70 }))
    h.result('casper', scores({ melchior: 50 }))
    await h.rt.flush()
    // The integrator (casper) gets the other changers' commits before its merge ask.
    expect(v.calls.filter((c) => c.startsWith('share')).slice(3)).toEqual(['share casper melchior'])
    expect(sentAtShare[3]).toBe('casper 2')
    expect(lastText(h.agents.casper)).toContain('You are merging')
    // The checker (melchior) gets the merged commit before its check ask (its diff may be cut: "read the rest with git show").
    h.result('casper', LIST)
    await h.rt.flush()
    expect(v.calls.filter((c) => c.startsWith('share')).slice(4)).toEqual(['share melchior casper'])
    expect(sentAtShare[4]).toBe('melchior 2')
    expect(lastText(h.agents.melchior)).toContain('"agreement"')
  })

  test('S-49: an integrator that died during the share gets no merge ask: the merge fails at once', async () => {
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('Add cases', 'all', [])
    for (const id of IDS) h.result(id, `${id} answer`)
    await h.rt.flush()
    // casper's process is gone by the time its share ends (its exit event not yet seen).
    v.onShare = (to) => {
      if (to === 'casper') h.agents.casper.dead = true
    }
    h.result('melchior', scores({ casper: 90 }))
    h.result('balthasar', scores({ melchior: 60, casper: 70 }))
    h.result('casper', scores({ melchior: 50 }))
    await h.rt.flush()
    expect(lastText(h.agents.casper)).not.toContain('You are merging')
    expect(h.events.find((e) => e.type === 'merge-failed')).toMatchObject({ text: expect.stringContaining('CASPER is no longer running.') })
  })

  test('a failed share is reported and the ask still goes out', async () => {
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    v.shareFails = true
    const h = setup({ versions: v })
    await h.rt.say('Add cases', 'all', [])
    for (const id of IDS) h.result(id, `${id} answer`)
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'system').map((e) => e.text)).toContain("MAGI could not give MELCHIOR the other Magi's commits: bundle refused")
    for (const id of IDS) expect(lastText(h.agents[id])).toContain('"scores"')
  })

  test('two changers: every live Magus scores the others, the best-scored merges', async () => {
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('Add cases', 'all', [])
    for (const id of IDS) h.result(id, `${id} answer`)
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'merge-start')).toEqual({ type: 'merge-start', changers: ['melchior', 'casper'] })
    expect(lastText(h.agents.melchior)).toContain('magus="CASPER"')
    expect(lastText(h.agents.melchior)).not.toContain('magus="MELCHIOR"')
    expect(lastText(h.agents.balthasar)).toContain('magus="MELCHIOR"')
    expect(lastText(h.agents.balthasar)).toContain('magus="CASPER"')
    const before = h.events.length
    h.agents.melchior.fire({ kind: 'say', text: scores({ casper: 90 }) })
    h.result('melchior', scores({ casper: 90 }))
    h.result('balthasar', scores({ melchior: 60, casper: 70 }))
    h.result('casper', scores({ melchior: 50 }))
    await h.rt.flush()
    const after = h.events.slice(before)
    expect(after.filter((e) => e.type === 'say')).toEqual([])
    expect(after.find((e) => e.type === 'merge-scores')).toEqual({ type: 'merge-scores', integrator: 'casper', totals: { melchior: 110, casper: 160 } })
    expect(after.find((e) => e.type === 'merge-round')).toEqual({ type: 'merge-round', round: 1, integrator: 'casper' })
    expect(lastText(h.agents.casper)).toContain('You are merging')
    expect(h.statuses('casper').at(-1)).toBe('working')
    // Scoring kept the Magi waiting.
    expect(h.events.slice(h.events.findIndex((e) => e.type === 'merge-start'), h.events.findIndex((e) => e.type === 'merge-round')).filter((e) => e.type === 'status' && e.status === 'working')).toEqual([])
  })

  test('a non-changer cannot integrate even with the best scores', async () => {
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    h.result('melchior', scores({ casper: 10 }))
    h.result('balthasar', scores({ melchior: 10, casper: 10 }))
    h.result('casper', scores({ melchior: 10 }))
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'merge-scores')).toMatchObject({ integrator: 'melchior' })
  })

  test('agreed check publishes the merged commit and reaches the Synthesizer with the summary', async () => {
    const { h, v } = await toMerge()
    h.result('casper', LIST)
    await h.rt.flush()
    expect(v.calls).toContain('snapshot casper MAGI: merged version, turn 1, round 1')
    expect(lastText(h.agents.melchior)).toContain('zero case')
    expect(lastText(h.agents.melchior)).toContain('"agreement"')
    expect(h.agents.balthasar.sent).toHaveLength(2) // not a checker: it changed nothing
    h.result('melchior', VOTE(80))
    await h.rt.flush()
    const merged = v.heads.casper
    expect(v.calls).toContain(`publish ${merged}`)
    expect(h.events.find((e) => e.type === 'merge-check')).toEqual({ type: 'merge-check', magus: 'melchior', agreement: 80, why: 'r' })
    expect(h.events.find((e) => e.type === 'merge-done')).toEqual({ type: 'merge-done', branch: 'magi/c1', single: false, applied: 1, rejected: 1 })
    expect(h.synthCalls[0].answersXml).toContain('<merge_result>')
    expect(h.synthCalls[0].answersXml).toContain('1 applied, 1 rejected')
    const t = h.types()
    expect(t.indexOf('merge-done')).toBeLessThan(t.indexOf('synth-start'))
    for (const id of IDS) h.result(id, VOTE(90))
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: true })
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
  })

  // Quick fix Q3: the Synthesizer gets the merged result's facts (branch, files, applied/rejected), not just the three answers.
  test('with a merge, the Synthesizer input carries the merged files and the improvements; without one, no merged files', async () => {
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    v.diff = async (id) => `diff --git a/counter-app/src/App.jsx b/counter-app/src/App.jsx\n+${id}\ndiff --git a/counter-app/package.json b/counter-app/package.json\n+x`
    const h = setup({ versions: v })
    await h.rt.say('make a small React counter app', 'all', [])
    for (const id of IDS) h.result(id, `${id}: run npm run dev, open http://127.0.0.1:517${IDS.indexOf(id)}`)
    await h.rt.flush()
    h.result('melchior', scores({ casper: 90 }))
    h.result('balthasar', scores({ melchior: 60, casper: 70 }))
    h.result('casper', scores({ melchior: 50 }))
    await h.rt.flush()
    h.result('casper', LIST)
    await h.rt.flush()
    h.result('melchior', VOTE(80))
    await h.rt.flush()
    const x = h.synthCalls[0].answersXml
    expect(x).toContain('CASPER merged the versions on branch magi/c1: 1 applied, 1 rejected.')
    expect(x).toContain('<merged_files>\ncounter-app/src/App.jsx\ncounter-app/package.json\n</merged_files>')
    expect(x).toContain('- from MELCHIOR: NaN case — rejected (never happens)')

    const none = setup({ versions: new FakeVersions() })
    await runAll(none, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    expect(none.synthCalls[0].answersXml).not.toContain('<merged_files>')
  })

  // R1 (user, 2026-12-04): turn 3 changed no files, so no merge; the reply said it had no details about the branch and relied on the
  // Magi's disagreeing claims (counter-app vs contatore).
  test('a turn without a merge: the Synthesizer still gets the branch, its top-level folders and the last merge\'s turn', async () => {
    const v = new FakeVersions()
    v.pub = 's-casper'
    v.state = { exists: true, top: ['contatore/', 'counter-app/'] }
    const h = setup({ versions: v, turnNo: 2, lastMerge: 2 })
    await runAll(h, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    const x = h.synthCalls[0].answersXml
    expect(x).toContain('<branch_state>')
    expect(x).toContain('Branch magi/c1 exists.')
    expect(x).toContain("Top-level folders and files it changes from the Project's base:\ncontatore/\ncounter-app/")
    expect(x).toContain('The last merge into it was in turn 2.')
    expect(x).toContain('This turn (turn 3) merged nothing: the branch is as the last merge left it.')
    expect(x).toContain('</branch_state>')
    expect(x).not.toContain('<merged_files>')
  })

  test('the branch state with no branch yet, and when it cannot be read; none without versions', async () => {
    const none = setup({ versions: new FakeVersions() })
    await runAll(none, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    expect(none.synthCalls[0].answersXml).toContain('Branch magi/c1 does not exist yet: nothing has been merged in this Conversation.')

    const bad = new FakeVersions()
    bad.mergedFails = true
    const b = setup({ versions: bad })
    await runAll(b, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    expect(b.synthCalls[0].answersXml).toContain('MAGI could not read branch magi/c1: git failed')

    const plain = setup()
    await runAll(plain, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    expect(plain.synthCalls[0].answersXml).not.toContain('<branch_state>')
  })

  // S-07 ruling 15: a git-less user is never told to check out a branch.
  test('branch_state words for a plain folder', async () => {
    let applied = false
    const plainVersions = (exists: boolean) => {
      const v = new FakeVersions()
      v.state = { exists, top: exists ? ['app/'] : [] }
      if (exists) v.pub = 's-casper'
      v.folder = { changes: async () => ({ sha: exists ? 's-casper' : null, changes: [], applied }), apply: async () => ({ ok: true, written: 0 }) }
      return v
    }
    const h = setup({ versions: plainVersions(true), turnNo: 2, lastMerge: 2 })
    await runAll(h, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    const x = h.synthCalls[0].answersXml
    expect(x).toContain('<branch_state>')
    expect(x).not.toContain('Branch magi/')
    expect(x).not.toContain('magi/c1')
    expect(x).toContain('MAGI keeps the merged version of this folder; applied to the folder: no.')
    expect(x).toContain('Top-level folders and files it changes from the folder as this Conversation began:\napp/')
    expect(x).toContain('This turn (turn 3) merged nothing: the merged version is as the last merge left it.')

    applied = true
    const yes = setup({ versions: plainVersions(true), turnNo: 2, lastMerge: 2 })
    await runAll(yes, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    expect(yes.synthCalls[0].answersXml).toContain('applied to the folder: yes.')

    const none = setup({ versions: plainVersions(false) })
    await runAll(none, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    const n = none.synthCalls[0].answersXml
    expect(n).not.toContain('Branch magi/')
    expect(n).toContain('Nothing has been merged in this Conversation yet. MAGI keeps the merged version itself; the folder changes only when the user presses Apply.')
  })

  test('a turn with a merge: the merged facts as before plus the branch state, the last merge being this turn', async () => {
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    v.state = { exists: true, top: ['counter-app/'] }
    const h = setup({ versions: v })
    await h.rt.say('make a small React counter app', 'all', [])
    for (const id of IDS) h.result(id, `${id} answer`)
    await h.rt.flush()
    h.result('melchior', scores({ casper: 90 }))
    h.result('balthasar', scores({ melchior: 60, casper: 70 }))
    h.result('casper', scores({ melchior: 50 }))
    await h.rt.flush()
    h.result('casper', LIST)
    await h.rt.flush()
    h.result('melchior', VOTE(80))
    await h.rt.flush()
    const x = h.synthCalls[0].answersXml
    expect(x).toContain('CASPER merged the versions on branch magi/c1')
    expect(x).toContain("Top-level folders and files it changes from the Project's base:\ncounter-app/")
    expect(x).toContain('The last merge into it was in turn 1 (this turn).')
    expect(x).not.toContain('merged nothing')
    expect(x.indexOf('<branch_state>')).toBeGreaterThan(x.indexOf('</merge_result>'))
  })

  test('one Magus changed files: the branch state says its version goes to the branch only if the vote passes', async () => {
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v })
    await runAll(h, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    expect(h.synthCalls[0].answersXml).toContain("CASPER's copy differs from the last published version (changes from this turn, or from an earlier turn that were never published): its version goes to this branch only if the reply vote passes.")
  })

  test('an objection sends the integrator back with the reasons, up to 3 rounds', async () => {
    const { h, v } = await toMerge()
    h.result('casper', LIST)
    await h.rt.flush()
    h.result('melchior', '{"agreement": 20, "why": "my zero case is missing"}')
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'merge-round')).toEqual({ type: 'merge-round', round: 2, integrator: 'casper' })
    expect(lastText(h.agents.casper)).toContain('my zero case is missing')
    h.result('casper', LIST)
    await h.rt.flush()
    expect(v.calls).toContain('snapshot casper MAGI: merged version, turn 1, round 2')
    h.result('melchior', VOTE(80))
    await h.rt.flush()
    expect(v.calls.filter((c) => c.startsWith('publish'))).toHaveLength(1)
  })

  test('three rounds without agreement: merge-blocked, Synthesizer told, no reply vote, verdict blocked with the reasons', async () => {
    const { h, v } = await toMerge()
    for (let r = 1; r <= 3; r++) {
      h.result('casper', LIST)
      await h.rt.flush()
      h.result('melchior', '{"agreement": 10, "why": "still missing"}')
      await h.rt.flush()
    }
    expect(h.events.filter((e) => e.type === 'merge-round')).toHaveLength(3)
    expect(h.events.find((e) => e.type === 'merge-blocked')).toEqual({ type: 'merge-blocked', objectors: ['melchior'], reasons: { melchior: 'still missing' } })
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
    expect(h.synthCalls[0].answersXml).toContain('no merged version')
    expect(h.types()).not.toContain('vote-start')
    expect(h.events.findLast((e) => e.type === 'verdict')).toEqual({ type: 'verdict', ok: false, objectors: ['melchior'], reasons: { melchior: 'still missing' } })
    expect(h.statuses('melchior').at(-1)).toBe('blocked')
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
  })

  test('integrator failure blocks the turn and publishes nothing', async () => {
    const { h, v } = await toMerge()
    h.result('casper', 'boom', false)
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'merge-failed')).toMatchObject({ type: 'merge-failed' })
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
    expect(h.synthCalls).toHaveLength(1)
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: false })
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })

    const bad = await toMerge()
    bad.h.result('casper', 'I merged it all, trust me')
    await bad.h.rt.flush()
    expect(bad.h.events.find((e) => e.type === 'merge-failed')).toMatchObject({ text: 'CASPER gave no valid list of improvements.' })
  })

  test('a checker that dies is dropped, not counted as an objection', async () => {
    const { h, v } = await toMerge()
    h.result('casper', LIST)
    await h.rt.flush()
    h.agents.melchior.fire({ kind: 'exit', code: 1, signal: null })
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'merge-dropped')).toEqual({ type: 'merge-dropped', magus: 'melchior' })
    expect(v.calls.filter((c) => c.startsWith('publish'))).toHaveLength(1)
    expect(h.types()).not.toContain('merge-blocked')
  })

  test('invalid peer scores count as 0, so the tie order picks the integrator', async () => {
    const v = new FakeVersions()
    v.changers.add('balthasar')
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    for (const id of IDS) h.result(id, 'no json')
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'merge-scores')).toMatchObject({ integrator: 'balthasar' })
  })

  test('no live changer left after scoring: merge-failed', async () => {
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    h.agents.melchior.fire({ kind: 'exit', code: 1, signal: null })
    h.agents.casper.fire({ kind: 'exit', code: 1, signal: null })
    h.result('balthasar', scores({ melchior: 50, casper: 50 }))
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'merge-failed')).toBeTruthy()
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: false })
  })

  test('stop during the merge closes the turn and publishes nothing', async () => {
    const { h, v } = await toMerge()
    await h.rt.stop()
    h.result('casper', LIST)
    await h.rt.flush()
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
    expect(h.synthCalls).toHaveLength(0)
  })

  test('a queued message waits for the merge to finish', async () => {
    const { h } = await toMerge()
    await h.rt.say('next', 'casper', [])
    expect(h.events.findLast((e) => e.type === 'queued')).toMatchObject({ text: 'next' })
    h.result('casper', LIST)
    await h.rt.flush()
    h.result('melchior', VOTE(80))
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'user')).toHaveLength(1)
    for (const id of IDS) h.result(id, VOTE(90))
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'user')).toMatchObject({ to: 'casper', text: 'next' })
  })
})

// Spec 2026-12-04-reachable-services §4, §5: the service tools ask the runtime the mode of the turn and who integrates now.
describe('serviceRole: the mode of the turn and the integrator of the merge', () => {
  test('no turn: no mode; a turn to one Magus: one-Magus mode for that Magus only', async () => {
    const h = setup()
    await h.rt.flush()
    expect(h.rt.serviceRole('casper')).toEqual({ mode: null, integrator: null })
    await h.rt.say('serve it', 'casper', [])
    expect(h.rt.serviceRole('casper')).toEqual({ mode: 'one', integrator: null })
    expect(h.rt.serviceRole('melchior')).toEqual({ mode: null, integrator: null })
    h.result('casper', 'done')
    await h.rt.flush()
    expect(h.rt.serviceRole('casper')).toEqual({ mode: null, integrator: null })
  })

  test('a turn to all: three-Magi mode for every Magus; the integrator is named only while it merges', async () => {
    const { h } = await toMerge()
    for (const id of IDS) expect(h.rt.serviceRole(id)).toEqual({ mode: 'three', integrator: 'casper' })
    h.result('casper', LIST)
    await h.rt.flush()
    // The check: the merge is recorded, the integrator no longer merges.
    expect(h.rt.serviceRole('casper')).toEqual({ mode: 'three', integrator: null })
    h.result('melchior', '{"agreement": 20, "why": "missing"}')
    await h.rt.flush()
    // Round 2: merging again.
    expect(h.rt.serviceRole('casper')).toEqual({ mode: 'three', integrator: 'casper' })
  })

  // Review I1/I2: the rules name the pool only when there is one, in the start instructions and in the written CLAUDE.md alike.
  test('servicePorts reach the instructions and CLAUDE.md; without them no service rule', async () => {
    const h = setup({ servicePorts: { first: 5180, last: 5181 } })
    await h.rt.flush()
    expect(h.starts.find((s) => s.id === 'casper')!.instructions).toContain("MAGI's service ports, 5180-5181")
    expect(readFileSync(join(h.root, 'cfg-casper', 'CLAUDE.md'), 'utf8')).toContain("MAGI's service ports, 5180-5181")
    const off = setup()
    await off.rt.flush()
    expect(off.starts.find((s) => s.id === 'casper')!.instructions).not.toContain('magi_open_port')
    expect(readFileSync(join(off.root, 'cfg-casper', 'CLAUDE.md'), 'utf8')).not.toContain('magi_open_port')
  })

  test('the merge ask tells the integrator to declare the service only with a port pool', async () => {
    const on = await toMerge({ servicePorts: { first: 5180, last: 5181 } })
    expect(lastText(on.h.agents.casper)).toContain('You are merging')
    expect(lastText(on.h.agents.casper)).toContain('call magi_declare_service')
    const off = await toMerge()
    expect(lastText(off.h.agents.casper)).toContain('You are merging')
    expect(lastText(off.h.agents.casper)).not.toContain('magi_declare_service')
  })

  test('the answers of a turn to all, before any merge: three-Magi mode, no integrator', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    expect(h.rt.serviceRole('melchior')).toEqual({ mode: 'three', integrator: null })
  })
})

describe('merged version: final review fixes', () => {
  test('pending work is committed before the start commit is recorded', async () => {
    const v = new FakeVersions()
    const h = setup({ versions: v, turnNo: 2 })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) {
      const snap = v.calls.indexOf(`snapshot ${id} MAGI: ${id.toUpperCase()} work before turn 3`)
      expect(snap).toBeGreaterThanOrEqual(0)
      expect(snap).toBeLessThan(v.calls.indexOf(`head ${id}`))
    }
  })

  test('a message sent while the single version is published waits for the publish', async () => {
    const v = new FakeVersions()
    v.changers.add('casper')
    let release!: () => void
    const publish = v.publish.bind(v)
    v.publish = async (sha) => {
      await new Promise<void>((r) => (release = r))
      return publish(sha)
    }
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    for (const id of IDS) h.result(id, VOTE(90))
    await new Promise((r) => setTimeout(r, 0))
    const said = h.rt.say('next', 'casper', [])
    await new Promise((r) => setTimeout(r, 0))
    expect(h.events.findLast((e) => e.type === 'queued')).toMatchObject({ text: 'next' })
    release()
    await said
    await h.rt.flush()
    const t = h.types()
    expect(t.indexOf('merge-done')).toBeLessThan(t.lastIndexOf('user'))
    expect(h.events.filter((e) => e.type === 'turn-end')).toHaveLength(1)
  })

  test('a checker that fails or is interrupted is dropped, not an objection', async () => {
    const { h, v } = await toMerge()
    h.result('casper', LIST)
    await h.rt.flush()
    h.result('melchior', 'budget used up', false)
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'merge-dropped')).toEqual({ type: 'merge-dropped', magus: 'melchior' })
    expect(v.calls.filter((c) => c.startsWith('publish'))).toHaveLength(1)
    expect(h.types()).not.toContain('merge-round' + '2')
    expect(h.events.filter((e) => e.type === 'merge-round')).toHaveLength(1)
  })

  test('an operator interrupt while scoring stops the merge instead of starting the integrator', async () => {
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    await h.rt.interrupt()
    for (const id of IDS) h.result(id, '', false)
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'merge-failed')).toEqual({ type: 'merge-failed', text: 'interrupted by the operator.' })
    expect(h.types()).not.toContain('merge-round')
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
  })

  test('after a failed merge the next queued message still starts', async () => {
    const { h } = await toMerge()
    await h.rt.say('next', 'casper', [])
    h.result('casper', 'not json')
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'user')).toMatchObject({ to: 'casper', text: 'next' })
  })

  test('stop between the answers and the merge calls no Synthesizer', async () => {
    const v = new FakeVersions()
    let release!: () => void
    const snapshot = v.snapshot.bind(v)
    v.snapshot = async (id, m) => {
      if (m.includes('answer')) await new Promise<void>((r) => (release = r))
      return snapshot(id, m)
    }
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'a')
    await new Promise((r) => setTimeout(r, 0))
    const stopped = h.rt.stop()
    release()
    await new Promise((r) => setTimeout(r, 0))
    release()
    await new Promise((r) => setTimeout(r, 0))
    release()
    await stopped
    await h.rt.flush()
    expect(h.synthCalls).toHaveLength(0)
    expect(h.events.filter((e) => e.type === 'turn-end')).toHaveLength(1)
  })
})

describe('auto mode', () => {
  const ASKS = 'Not recognised as local and reversible: asks first.'
  const fireAndFlush = async (h: ReturnType<typeof setup>, requestId: string, tool: string, input: Record<string, unknown>) => {
    h.agents.casper.fire({ kind: 'approval', requestId, tool, input })
    await h.rt.flush()
  }

  test('auto is on by default: an edit inside the worktree is answered allow with no card', async () => {
    const h = setup({ versions: new FakeVersions() })
    await h.rt.say('q', 'casper', [])
    await fireAndFlush(h, 'r1', 'Edit', { file_path: '/w/casper/add.js', old_string: 'a', new_string: 'b' })
    expect(h.agents.casper.answers).toEqual([{ requestId: 'r1', d: { behavior: 'allow', updatedInput: { file_path: '/w/casper/add.js', old_string: 'a', new_string: 'b' } } }])
    expect(h.types()).not.toContain('approval')
  })

  test('in auto mode a command not on the list raises a card that says why', async () => {
    const h = setup({ versions: new FakeVersions() })
    await h.rt.say('q', 'casper', [])
    await fireAndFlush(h, 'r1', 'Bash', { command: 'git push' })
    expect(h.agents.casper.answers).toEqual([])
    expect(String(h.events.find((e) => e.type === 'approval')?.impact)).toMatch(new RegExp(`^${ASKS}`))
  })

  test('an edit to an ignored path asks', async () => {
    const v = new FakeVersions()
    v.ignoredPaths.add('/w/casper/.env')
    const h = setup({ versions: v })
    await h.rt.say('q', 'casper', [])
    await fireAndFlush(h, 'r1', 'Write', { file_path: '/w/casper/.env', content: 'X=1' })
    expect(h.agents.casper.answers).toEqual([])
    expect(h.types()).toContain('approval')
  })

  test('"always allow" Bash from manual mode does not let git push through in auto mode', async () => {
    const h = setup({ versions: new FakeVersions() })
    await h.rt.setAuto(false)
    await h.rt.say('q', 'casper', [])
    await fireAndFlush(h, 'r1', 'Bash', { command: 'ls' })
    const card = h.events.find((e) => e.type === 'approval')!
    await h.rt.approve([String(card.id)], 'approved', 'auto-approve', true)
    await h.rt.setAuto(true)
    await fireAndFlush(h, 'r2', 'Bash', { command: 'git push' })
    expect(h.agents.casper.answers.map((a) => a.requestId)).toEqual(['r1'])
    expect(h.events.filter((e) => e.type === 'approval')).toHaveLength(2)
  })

  test('setAuto(false) gives back a card for every step and emits auto false once', async () => {
    const h = setup({ versions: new FakeVersions() })
    await h.rt.setAuto(false)
    await h.rt.setAuto(false)
    expect(h.events.filter((e) => e.type === 'auto')).toEqual([{ type: 'auto', on: false }])
    await h.rt.say('q', 'casper', [])
    await fireAndFlush(h, 'r1', 'Edit', { file_path: '/w/casper/add.js' })
    expect(h.agents.casper.answers).toEqual([])
    expect(String(h.events.find((e) => e.type === 'approval')?.impact)).not.toContain(ASKS)
  })

  test('a Conversation stored with auto off starts in manual mode', async () => {
    const h = setup({ versions: new FakeVersions(), auto: false })
    await h.rt.say('q', 'casper', [])
    await fireAndFlush(h, 'r1', 'Edit', { file_path: '/w/casper/add.js' })
    expect(h.types()).toContain('approval')
  })

  test('without versions, auto allows reads only', async () => {
    const h = setup()
    await h.rt.say('q', 'casper', [])
    await fireAndFlush(h, 'r1', 'Read', { file_path: '/w/casper/add.js' })
    await fireAndFlush(h, 'r2', 'Edit', { file_path: '/w/casper/add.js' })
    expect(h.agents.casper.answers.map((a) => a.requestId)).toEqual(['r1'])
    expect(h.events.filter((e) => e.type === 'approval')).toHaveLength(1)
  })
})

describe('one Magus alone', () => {
  test('a one-Magus turn that changed files publishes its version', async () => {
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'done')
    await h.rt.flush()
    expect(v.calls).toContain('snapshot casper MAGI: CASPER work before turn 1')
    expect(v.calls).toContain('snapshot casper MAGI: CASPER answer, turn 1')
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([`publish ${v.heads.casper}`])
    const t = h.types()
    expect(h.events.find((e) => e.type === 'merge-done')).toMatchObject({ single: true, magus: 'casper', branch: 'magi/c1' })
    expect(t.indexOf('merge-done')).toBeLessThan(t.lastIndexOf('turn-end'))
    expect(t.indexOf('reply')).toBeLessThan(t.indexOf('merge-done'))
  })

  test('update 2026-12-11: unpublished work in the Magus\'s copy is its change, though it changed nothing this turn', async () => {
    const v = new FakeVersions()
    v.pub = 'm1'
    v.inside.add('casper')
    v.stranded.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'already there')
    await h.rt.flush()
    expect(v.calls).toContain('changed casper m1')
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([`publish ${v.heads.casper}`])
    expect(h.events.find((e) => e.type === 'merge-done')).toMatchObject({ single: true, alone: true, magus: 'casper' })
    // Nothing published yet and nothing in the copy: compared with the Project's head, no change, no publish.
    const none = new FakeVersions()
    const h2 = setup({ versions: none })
    await h2.rt.say('q', 'casper', [])
    h2.result('casper', 'nothing')
    await h2.rt.flush()
    expect(none.calls).toContain('changed casper base-0')
    expect(none.calls.filter((c) => c.startsWith('publish'))).toEqual([])
  })

  test('update 2026-12-11: a one-Magus turn that fails or is not published while its copy holds unpublished work says so', async () => {
    const NOTICE = "Unmerged changes from this turn remain in the Magi's copies; they will be merged at the next turn."
    const v = new FakeVersions()
    v.pub = 'm1'
    v.inside.add('casper')
    v.stranded.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'boom', false)
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'system' && e.text === NOTICE)).toHaveLength(1)
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
    // Its branch no longer contains the merged version: not published, said.
    await h.rt.say('again', 'casper', [])
    v.inside.delete('casper')
    h.result('casper', 'done')
    await h.rt.flush()
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
    expect(h.events.filter((e) => e.type === 'system' && e.text === NOTICE)).toHaveLength(2)
  })

  test('a one-Magus turn starts from magi/<conv>', async () => {
    const v = new FakeVersions()
    v.pub = 'm1'
    const h = setup({ versions: v })
    await h.rt.say('q', 'casper', [])
    expect(v.calls).toContain('rebase casper m1 magus/casper-c1-turn-1 MAGI: CASPER work before turn 1')
    expect(v.calls.indexOf('rebase casper m1 magus/casper-c1-turn-1 MAGI: CASPER work before turn 1')).toBeLessThan(v.calls.lastIndexOf('head casper'))
    expect(h.agents.casper.sent).toHaveLength(1)
  })

  test('a failed or unchanged one-Magus turn publishes nothing', async () => {
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'boom', false)
    await h.rt.flush()
    v.changers.clear()
    await h.rt.say('again', 'casper', [])
    h.result('casper', 'nothing to change')
    await h.rt.flush()
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
    expect(h.types()).not.toContain('merge-done')
    expect(h.events.filter((e) => e.type === 'turn-end')).toHaveLength(2)
  })

  test('a Magus that moved its branch is not published', async () => {
    const v = new FakeVersions()
    v.pub = 'm1'
    v.inside.add('casper')
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'casper', [])
    v.inside.delete('casper')
    h.result('casper', 'done')
    await h.rt.flush()
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
    expect(h.events.find((e) => e.type === 'system' && String(e.text).includes('did not publish'))).toEqual({
      type: 'system',
      text: "MAGI did not publish CASPER's version: its branch no longer contains magi/c1. The work stays in its worktree.",
    })
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
  })

  test('turn numbers count one-Magus turns too', async () => {
    const v = new FakeVersions()
    const h = setup({ versions: v, turnNo: 2 })
    await h.rt.say('q', 'casper', [])
    expect(v.calls).toContain('snapshot casper MAGI: CASPER work before turn 3')
  })

  test('a message sent while a one-Magus version is published is queued until the publish ends', async () => {
    const v = new FakeVersions()
    v.changers.add('casper')
    let release!: () => void
    const publish = v.publish.bind(v)
    v.publish = async (sha) => {
      await new Promise<void>((r) => (release = r))
      return publish(sha)
    }
    const h = setup({ versions: v })
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'done')
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
    const said = h.rt.say('next', 'casper', [])
    await new Promise((r) => setTimeout(r, 0))
    expect(h.events.findLast((e) => e.type === 'queued')).toMatchObject({ text: 'next' })
    release()
    await said
    await h.rt.flush()
    const t = h.types()
    expect(t.indexOf('merge-done')).toBeLessThan(t.lastIndexOf('user'))
  })
})

describe('auto mode: minor fixes', () => {
  const slowIgnored = (v: FakeVersions) => {
    const r: { release: (x: boolean) => void } = { release: () => {} }
    v.ignored = () => new Promise<boolean>((res) => (r.release = res))
    return r
  }
  const tick = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
  }

  test('M1: a request cancelled while its ignored check runs raises no card', async () => {
    const v = new FakeVersions()
    const gate = slowIgnored(v)
    const h = setup({ versions: v })
    await h.rt.say('q', 'casper', [])
    h.agents.casper.fire({ kind: 'approval', requestId: 'r1', tool: 'Write', input: { file_path: '/w/casper/build.log' } })
    h.agents.casper.fire({ kind: 'approval-cancel', requestId: 'r1' })
    gate.release(true)
    await h.rt.flush()
    expect(h.types()).not.toContain('approval')
    expect(h.agents.casper.answers).toEqual([])
  })

  test('M1: a check that ends after the turn ended or after stop raises no card and no answer', async () => {
    for (const end of ['result', 'stop'] as const) {
      const v = new FakeVersions()
      const gate = slowIgnored(v)
      const h = setup({ versions: v })
      await h.rt.say('q', 'casper', [])
      h.agents.casper.fire({ kind: 'approval', requestId: 'r1', tool: 'Write', input: { file_path: '/w/casper/build.log' } })
      const stopped = end === 'result' ? (h.result('casper', 'done', false), Promise.resolve()) : h.rt.stop()
      await tick()
      gate.release(true)
      await stopped
      await h.rt.flush()
      expect(h.types(), end).not.toContain('approval')
      expect(h.agents.casper.answers, end).toEqual([])
    }
  })

  test('M2: a publish that finishes after stop shows no MERGE line after the turn ended', async () => {
    const v = new FakeVersions()
    v.changers.add('casper')
    let release!: () => void
    const publish = v.publish.bind(v)
    v.publish = async (sha) => {
      await new Promise<void>((r) => (release = r))
      return publish(sha)
    }
    const h = setup({ versions: v })
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'done')
    await tick()
    const stopped = h.rt.stop()
    await tick()
    release()
    await stopped
    expect(h.types()).not.toContain('merge-done')
    expect(h.events.filter((e) => e.type === 'turn-end')).toHaveLength(1)
  })

  test('M4: only a one-Magus publish is marked alone', async () => {
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'done')
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'merge-done')).toMatchObject({ single: true, alone: true })
  })
})

describe('magus config', () => {
  test("the Magus's files are written into its config folder at start", async () => {
    const h = setup()
    await h.rt.flush()
    const dir = join(h.root, 'cfg-casper')
    expect(readFileSync(join(dir, 'CLAUDE.md'), 'utf8')).toContain(DEFAULT_ROLES.casper)
    const settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
    expect(settings.permissions.deny).toEqual([`Read(/${h.root}/*.key)`, `Read(/${h.root}/jira.*)`])
  })

  test("a role change reaches the Magus's next start, not the current turn", async () => {
    const h = setup()
    await h.rt.say('q', 'casper', [])
    h.cfgs.casper.files.role = 'You are CASPER, NEW ROLE.'
    await h.rt.flush()
    expect(h.starts).toHaveLength(3)
    h.agents.casper.fire({ kind: 'init', sessionId: 's-casper' })
    h.result('casper', 'done')
    await h.rt.flush()
    expect(h.starts).toHaveLength(3)
    await h.rt.say('q2', 'casper', [])
    const restarts = h.starts.slice(3)
    expect(restarts.map((s) => s.id)).toEqual(['casper'])
    expect(restarts[0].instructions).toContain('NEW ROLE')
    expect(restarts[0].resume).toBe('s-casper')
    expect(readFileSync(join(h.root, 'cfg-casper', 'CLAUDE.md'), 'utf8')).toContain('NEW ROLE')
    expect(JSON.stringify(h.agents.casper.sent[0])).toContain('q2')
  })

  test('a general rules change restarts every addressed Magus', async () => {
    const h = setup()
    await h.rt.flush()
    for (const id of IDS) h.cfgs[id].files.general = 'NEW GENERAL'
    await h.rt.say('q', 'all', [])
    expect(h.starts.slice(3).map((s) => s.id)).toEqual(IDS)
    for (const s of h.starts.slice(3)) expect(s.instructions).toContain('NEW GENERAL')
  })

  test('no change, no restart', async () => {
    const h = setup()
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'done')
    await h.rt.flush()
    await h.rt.say('q2', 'casper', [])
    expect(h.starts).toHaveLength(3)
  })

  test('a model change restarts the Magus with the new model', async () => {
    const h = setup()
    await h.rt.flush()
    h.cfgs.casper.model = 'sonnet'
    await h.rt.say('q', 'casper', [])
    expect(h.starts.slice(3).map((s) => [s.id, s.model])).toEqual([['casper', 'sonnet']])
  })

  test('a Magus switched to codex starts with startFor.codex and the codex key, in a new native session', async () => {
    const h = setup({ sessions: { casper: 'claude-session' } })
    await h.rt.flush()
    h.cfgs.casper = { kind: 'codex', model: 'gpt-5.4-mini', files: { ...h.cfgs.casper.files, advanced: 'model_reasoning_effort = "low"' } }
    await h.rt.say('q', 'casper', [])
    const s = h.starts.at(-1)!
    expect(h.startedBy.at(-1)).toBe('codex')
    expect(s).toMatchObject({ id: 'casper', kind: 'codex', model: 'gpt-5.4-mini', apiKey: 'k-openai' })
    expect(s.resume).toBeUndefined()
    expect(s.instructions).toContain('CASPER')
    // I5: no AGENTS.md in CODEX_HOME; the instructions reach Codex once, in the ACP start (s.instructions above).
    expect(existsSync(join(h.root, 'cfg-casper', 'AGENTS.md'))).toBe(false)
    expect(readFileSync(join(h.root, 'cfg-casper', 'config.toml'), 'utf8')).toContain('model_reasoning_effort')
  })

  test("a stored session of another agent is never resumed, and a codex session is stored as codex's", async () => {
    const h = setup({ sessions: { casper: 'claude-session' } })
    h.cfgs.casper = { ...h.cfgs.casper, kind: 'codex' }
    await h.rt.flush()
    expect(h.starts.find((s) => s.id === 'casper')!.resume).toBeUndefined()
    // fixes3: saved once a prompt went to it.
    await h.rt.say('q0', 'casper', [])
    h.agents.casper.fire({ kind: 'init', sessionId: 'cx1' })
    await h.rt.flush()
    expect(h.saved).toEqual([['casper', 'codex:cx1']])
    h.result('casper', 'a0')
    await h.rt.flush()
    h.cfgs.casper = { ...h.cfgs.casper, kind: 'claude' }
    await h.rt.say('q', 'casper', [])
    expect(h.starts.at(-1)).toMatchObject({ kind: 'claude' })
    expect(h.starts.at(-1)!.resume).toBeUndefined()
  })

  test('any non-claude kind stores its session as <kind>:<id> (kimi-code), resumes it with the same kind, and never under another kind', async () => {
    const h = setup({ sessions: { casper: 'claude-session' }, keys: () => ({ claude: 'k', 'kimi-code': 'k-kimi' }), available: () => ({ claude: { available: true }, 'kimi-code': { available: true } }) })
    h.cfgs.casper = { ...h.cfgs.casper, kind: 'kimi-code' }
    await h.rt.flush()
    expect(h.startedBy.at(-1)).toBe('kimi-code')
    expect(h.starts.at(-1)).toMatchObject({ id: 'casper', kind: 'kimi-code', apiKey: 'k-kimi' })
    expect(h.starts.at(-1)!.resume).toBeUndefined()
    // fixes3: saved once a prompt went to it.
    await h.rt.say('q0', 'casper', [])
    h.agents.casper.fire({ kind: 'init', sessionId: 'km1' })
    await h.rt.flush()
    expect(h.saved).toEqual([['casper', 'kimi-code:km1']])
    h.agents.casper.fire({ kind: 'result', ok: true, subtype: 'success', text: 'a0', costUsd: 0, contextWindow: null, sessionId: 'km1' })
    await h.rt.flush()
    h.cfgs.casper.model = 'other'
    await h.rt.say('q', 'casper', [])
    expect(h.starts.at(-1)).toMatchObject({ kind: 'kimi-code', resume: 'km1' })
    h.result('casper', 'a')
    await h.rt.flush()
    h.cfgs.casper = { ...h.cfgs.casper, kind: 'claude' }
    await h.rt.say('q2', 'casper', [])
    expect(h.starts.at(-1)).toMatchObject({ kind: 'claude' })
    expect(h.starts.at(-1)!.resume).toBeUndefined()
  })

  test('the instructions sent as a message show "<MAGUS> instructions sent as a message, less reliable" once per start', async () => {
    const h = setup()
    await h.rt.flush()
    const cb = h.starts.find((s) => s.id === 'casper')!.onInstructionsAsMessage
    expect(cb).toBeTypeOf('function')
    cb!()
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'system' && String(e.text).includes('instructions sent'))).toEqual([{ type: 'system', text: 'CASPER instructions sent as a message, less reliable', note: 'instructions-as-message', about: 'casper', kind: 'claude' }])
    // A callback of a process that was replaced shows nothing.
    h.cfgs.casper.model = 'sonnet'
    await h.rt.say('q', 'casper', [])
    cb!()
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'system' && String(e.text).includes('instructions sent'))).toHaveLength(1)
  })

  test('I2: a session that could not be resumed shows one line for that Magus, with the reason redacted', async () => {
    const h = setup({ keys: () => ({ claude: 'sk-ant-LONG-TEST-KEY-123456', codex: null, gemini: null }) })
    await h.rt.flush()
    const st = h.starts.find((s) => s.id === 'casper')!
    expect(st.onSessionLost).toBeTypeOf('function')
    st.onSessionLost!(`session not found (${st.apiKey})`)
    await h.rt.flush()
    const lines = h.events.filter((e) => e.type === 'system' && String(e.text).includes('could not be resumed'))
    expect(lines).toEqual([{ type: 'system', text: 'CASPER: the earlier session could not be resumed (session not found ([key])); this Magus does not remember the previous turns.', note: 'session-lost', about: 'casper', kind: 'claude' }])
    expect(JSON.stringify(h.events)).not.toContain(st.apiKey)
    // A callback of a process that was replaced shows nothing.
    h.cfgs.casper.model = 'sonnet'
    await h.rt.say('q', 'casper', [])
    st.onSessionLost!('late')
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'system' && String(e.text).includes('could not be resumed'))).toHaveLength(1)
  })

  test('invalid advanced text fails the turn with a short line naming the agent; MAGI goes on', async () => {
    const h = setup()
    await h.rt.flush()
    h.cfgs.casper.files.advanced = '{ not json'
    await h.rt.say('q', 'casper', [])
    const line = h.events.find((e) => e.type === 'start-failed' && String(e.text).startsWith('CASPER'))
    expect(line?.text).toMatch(/^CASPER \(claude\) could not start: /)
    expect(h.statuses('casper')).toContain('failed')
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
    h.cfgs.casper.files.advanced = ''
    await h.rt.say('q2', 'casper', [])
    expect(JSON.stringify(h.agents.casper.sent.at(-1))).toContain('q2')
  })

  test('an agent that cannot start fails only its own answer: the other Magi still answer', async () => {
    const h = setup({})
    await h.rt.flush()
    h.cfgs.casper = { ...h.cfgs.casper, kind: 'gemini' }
    await h.rt.say('q', 'all', [])
    expect(h.events.find((e) => e.type === 'start-failed' && String(e.text).startsWith('CASPER'))?.text).toMatch(/^CASPER \(gemini\) could not start: .*gemini\.key/)
    h.result('melchior', 'a')
    h.result('balthasar', 'b')
    await h.rt.flush()
    expect(h.synthCalls).toHaveLength(1)
    expect(h.synthCalls[0].answersXml).toContain('(failed:')
  })

  test('an unavailable agent is refused before its start: gemini behind its gate, codex without a key', async () => {
    const available = () => ({
      claude: { available: true },
      codex: { available: false, why: 'no key: put it in /d/openai.key' },
      gemini: { available: false, why: 'gate closed' },
    })
    const h = setup({ keys: () => ({ claude: 'k', codex: null, gemini: 'k' }), available })
    await h.rt.flush()
    h.cfgs.casper = { ...h.cfgs.casper, kind: 'gemini' }
    h.cfgs.melchior = { ...h.cfgs.melchior, kind: 'codex' }
    await h.rt.say('q', 'all', [])
    const lines = h.events.filter((e) => (e.type === 'system' || e.type === 'start-failed')).map((e) => e.text)
    expect(lines).toContain('CASPER (gemini) could not start: gate closed')
    expect(lines).toContain('MELCHIOR (codex) could not start: no key: put it in /d/openai.key')
    expect(h.startedBy).toEqual(['claude', 'claude', 'claude'])
    expect(h.statuses('casper')).toContain('failed')
    expect(h.statuses('melchior')).toContain('failed')
  })

  test('an adapter that throws at the first start does not crash MAGI', async () => {
    const events: Ev[] = []
    const throwing: StartAgent = () => {
      throw new Error('adapter not built yet')
    }
    const h = setup({ startFor: () => throwing, emit: async (ev) => void events.push(ev as Ev) })
    await h.rt.flush()
    expect(events.filter((e) => e.type === 'start-failed').map((e) => e.text)).toEqual(IDS.map((id) => `${id.toUpperCase()} (claude) could not start: adapter not built yet`))
    expect(existsSync(join(h.root, 'cfg-casper', 'CLAUDE.md'))).toBe(true)
  })
})

describe('declare and quote', () => {
  const ASKS = 'Not recognised as local and reversible: asks first.'
  const PUSH = 'You may push to staging.'
  const fire = async (h: ReturnType<typeof setup>, id: MagusId, requestId: string, tool: string, input: Record<string, unknown>) => {
    h.agents[id].fire({ kind: 'approval', requestId, tool, input })
    await h.rt.flush()
  }
  const cards = (h: ReturnType<typeof setup>) => h.events.filter((e) => e.type === 'approval')
  const lines = (h: ReturnType<typeof setup>) => h.events.filter((e) => (e.type === 'system' || e.type === 'start-failed')).map((e) => String(e.text))
  const withRule = (over: Partial<RuntimeDeps> = {}, rule = PUSH) => {
    const h = setup({ versions: new FakeVersions(), ...over })
    h.cfgs.balthasar.files.role += `\n${rule}`
    return h
  }

  test('git push with a quoted rule of BALTHASAR passes, with the stream line', async () => {
    const h = withRule()
    await h.rt.say('q', 'balthasar', [])
    expect(h.rt.declare('balthasar', { call: 'git push origin staging', rule: PUSH })).toMatch(/^Stored/)
    await fire(h, 'balthasar', 'r1', 'Bash', { command: 'git push origin staging' })
    expect(h.agents.balthasar.answers).toEqual([{ requestId: 'r1', d: { behavior: 'allow', updatedInput: { command: 'git push origin staging' } } }])
    expect(cards(h)).toEqual([])
    expect(lines(h).some((l) => l.endsWith(`authorised by its rule: "${PUSH}"`))).toBe(true)
  })

  test('an outside-file card (alwaysAsk) is shown even with a matching quote in auto mode, with the Magus\'s why as reason', async () => {
    const rule = 'You may read any file.'
    const h = withRule({ auto: true }, rule)
    await h.rt.say('q', 'balthasar', [])
    h.rt.declare('balthasar', { call: 'magi_request_file notes/plan.txt', rule })
    const p = h.rt.confirm('balthasar', { action: 'BALTHASAR asks for notes/plan.txt: need it', impact: 'x', reason: 'need it', alwaysAsk: true }, 'mcp__magi__magi_request_file', { path: 'notes/plan.txt' })
    await h.rt.flush()
    expect(cards(h)).toHaveLength(1)
    expect(cards(h)[0]).toMatchObject({ action: 'BALTHASAR asks for notes/plan.txt: need it', reason: 'need it' })
    await h.rt.approve([String(cards(h)[0].id)], 'approved')
    expect(await p).toEqual({ ok: true, message: '' })
  })

  test('the same quote with CASPER\'s file asks', async () => {
    const h = withRule()
    await h.rt.say('q', 'casper', [])
    expect(h.rt.declare('casper', { call: 'git push origin staging', rule: PUSH })).toContain('not a sentence of your specific rules')
    await fire(h, 'casper', 'r1', 'Bash', { command: 'git push origin staging' })
    expect(h.agents.casper.answers).toEqual([])
    expect(cards(h)).toHaveLength(1)
    expect(lines(h).some((l) => l.includes('authorised by its rule'))).toBe(false)
  })

  test('a quote of the general text does not count', async () => {
    const h = withRule()
    await h.rt.say('q', 'balthasar', [])
    h.rt.declare('balthasar', { call: 'git push origin staging', rule: 'let sensitive data out.' })
    await fire(h, 'balthasar', 'r1', 'Bash', { command: 'git push origin staging' })
    expect(cards(h)).toHaveLength(1)
  })

  test('a quote on a write to .claude/settings.json asks (guard)', async () => {
    const h = withRule({}, 'You may edit settings.')
    await h.rt.say('q', 'balthasar', [])
    h.rt.declare('balthasar', { call: 'Write .claude/settings.json', rule: 'You may edit settings.' })
    await fire(h, 'balthasar', 'r1', 'Write', { file_path: '/w/balthasar/.claude/settings.json', content: '{}' })
    expect(h.agents.balthasar.answers).toEqual([])
    expect(String(cards(h)[0]?.impact)).toMatch(new RegExp(`^${ASKS}`))
    expect(lines(h).some((l) => l.includes('authorised by its rule'))).toBe(false)
  })

  test('a declared danger on an otherwise allowed npm test asks, with the danger as reason', async () => {
    const h = withRule()
    await h.rt.say('q', 'balthasar', [])
    h.rt.declare('balthasar', { call: 'npm  test', danger: 'the tests run against the production database' })
    await fire(h, 'balthasar', 'r1', 'Bash', { command: 'npm test', description: 'run tests' })
    expect(h.agents.balthasar.answers).toEqual([])
    expect(cards(h)[0]).toMatchObject({ reason: 'the tests run against the production database' })
    expect(String(cards(h)[0].impact)).toMatch(new RegExp(`^${ASKS}`))
    // Matched once: the next npm test runs as usual.
    await fire(h, 'balthasar', 'r2', 'Bash', { command: 'npm test' })
    expect(h.agents.balthasar.answers.map((a) => a.requestId)).toEqual(['r2'])
  })

  test('a danger beats a quoted rule', async () => {
    const h = withRule()
    await h.rt.say('q', 'balthasar', [])
    h.rt.declare('balthasar', { call: 'git push origin staging', danger: 'staging is shared', rule: PUSH })
    await fire(h, 'balthasar', 'r1', 'Bash', { command: 'git push origin staging' })
    expect(cards(h)[0]).toMatchObject({ reason: 'staging is shared' })
  })

  test('a declaration whose call differs from the next action is not applied', async () => {
    const h = withRule()
    await h.rt.say('q', 'balthasar', [])
    h.rt.declare('balthasar', { call: 'npm run deploy', danger: 'deploys to production' })
    await fire(h, 'balthasar', 'r1', 'Bash', { command: 'npm test' })
    expect(h.agents.balthasar.answers.map((a) => a.requestId)).toEqual(['r1'])
    expect(cards(h)).toEqual([])
    h.rt.declare('balthasar', { call: 'git push origin main', rule: PUSH })
    await fire(h, 'balthasar', 'r2', 'Bash', { command: 'git push origin staging' })
    expect(cards(h)).toHaveLength(1)
  })

  test('a new declaration replaces the old one', async () => {
    const h = withRule()
    await h.rt.say('q', 'balthasar', [])
    h.rt.declare('balthasar', { call: 'npm test', danger: 'x' })
    expect(h.rt.declare('balthasar', { call: 'npm run build', danger: 'y' })).toContain('replaces')
    await fire(h, 'balthasar', 'r1', 'Bash', { command: 'npm test' })
    expect(h.agents.balthasar.answers.map((a) => a.requestId)).toEqual(['r1'])
  })

  test('a declaration left at turn end is gone next turn', async () => {
    const h = withRule()
    await h.rt.say('q', 'balthasar', [])
    h.rt.declare('balthasar', { call: 'npm test', danger: 'production' })
    h.result('balthasar', 'done')
    await h.rt.flush()
    await h.rt.say('q2', 'balthasar', [])
    await fire(h, 'balthasar', 'r1', 'Bash', { command: 'npm test' })
    expect(h.agents.balthasar.answers.map((a) => a.requestId)).toEqual(['r1'])
    expect(cards(h)).toEqual([])
  })

  test('stop drops the declaration', async () => {
    const h = withRule()
    await h.rt.say('q', 'balthasar', [])
    h.rt.declare('balthasar', { call: 'npm test', danger: 'production' })
    await h.rt.stop()
    expect(h.rt.declare('balthasar', { call: 'npm test', danger: 'production' })).toMatch(/^Not stored/)
  })

  test('a Connector delete with a matching quote passes in auto mode and asks in manual mode', async () => {
    const rule = 'You may delete Jira tickets.'
    for (const auto of [true, false]) {
      const h = withRule({ auto }, rule)
      await h.rt.say('q', 'balthasar', [])
      h.rt.declare('balthasar', { call: 'jira_delete_issue ABC-1', rule })
      const p = h.rt.confirm('balthasar', { action: 'Delete Jira issue ABC-1', impact: 'x' }, 'mcp__magi__jira_delete_issue', { key: 'ABC-1' })
      await h.rt.flush()
      if (auto) {
        expect(await p).toEqual({ ok: true, message: '' })
        expect(cards(h)).toEqual([])
        expect(lines(h).some((l) => l.endsWith(`authorised by its rule: "${rule}"`))).toBe(true)
      } else {
        expect(cards(h)).toHaveLength(1)
        await h.rt.approve([String(cards(h)[0].id)], 'denied')
        expect((await p).ok).toBe(false)
      }
    }
  })

  test('a Connector delete with a declared danger shows the danger as reason', async () => {
    const h = withRule()
    await h.rt.say('q', 'balthasar', [])
    h.rt.declare('balthasar', { call: 'jira_delete_issue ABC-1', danger: 'a customer ticket' })
    void h.rt.confirm('balthasar', { action: 'Delete Jira issue ABC-1', impact: 'x' }, 'mcp__magi__jira_delete_issue', { key: 'ABC-1' })
    await h.rt.flush()
    expect(cards(h)[0]).toMatchObject({ reason: 'a customer ticket' })
  })

  test('a danger declared on a pre-allowed Connector write is seen by dangerFor, and its card shows the danger', async () => {
    const h = withRule()
    await h.rt.say('q', 'balthasar', [])
    const tool = 'mcp__magi__linear_comment'
    h.rt.declare('balthasar', { call: 'linear_comment 488-5', danger: 'the customer sees this comment' })
    expect(h.rt.dangerFor('balthasar', tool, { id: '488-6', body: 'x' })).toBe(false)
    expect(h.rt.dangerFor('casper', tool, { id: '488-5', body: 'x' })).toBe(false)
    expect(h.rt.dangerFor('balthasar', tool, { id: '488-5', body: 'x' })).toBe(true)
    const p = h.rt.confirm('balthasar', { action: 'comment Linear 488-5', impact: 'x' }, tool, { id: '488-5', body: 'x' })
    await h.rt.flush()
    expect(cards(h)[0]).toMatchObject({ reason: 'the customer sees this comment', action: 'comment Linear 488-5' })
    expect(h.rt.dangerFor('balthasar', tool, { id: '488-5', body: 'x' })).toBe(false)
    await h.rt.approve([String(cards(h)[0].id)], 'approved')
    expect(await p).toEqual({ ok: true, message: '' })
  })

  test('an approval that arrives before its declaration gets the normal auto decision (the parallel race is not enforced)', async () => {
    const h = withRule()
    await h.rt.say('q', 'balthasar', [])
    await fire(h, 'balthasar', 'r1', 'Bash', { command: 'npm test' })
    h.rt.declare('balthasar', { call: 'npm test', danger: 'production' })
    expect(h.agents.balthasar.answers.map((a) => a.requestId)).toEqual(['r1'])
    expect(cards(h)).toEqual([])
    // The late declaration stays pending and binds the next matching call.
    await fire(h, 'balthasar', 'r2', 'Bash', { command: 'npm test' })
    expect(cards(h)[0]).toMatchObject({ reason: 'production' })
  })

  test('in manual mode a quote never skips the card', async () => {
    const h = withRule({ auto: false })
    await h.rt.say('q', 'balthasar', [])
    h.rt.declare('balthasar', { call: 'git push origin staging', rule: PUSH })
    await fire(h, 'balthasar', 'r1', 'Bash', { command: 'git push origin staging' })
    expect(cards(h)).toHaveLength(1)
  })

  test('in manual mode a declared danger asks even after "always allow"', async () => {
    const h = withRule({ auto: false })
    await h.rt.say('q', 'balthasar', [])
    await fire(h, 'balthasar', 'r1', 'Bash', { command: 'ls' })
    await h.rt.approve([String(cards(h)[0].id)], 'approved', undefined, true)
    h.rt.declare('balthasar', { call: 'npm test', danger: 'production' })
    await fire(h, 'balthasar', 'r2', 'Bash', { command: 'npm test' })
    expect(cards(h)).toHaveLength(2)
    expect(cards(h)[1]).toMatchObject({ reason: 'production' })
  })

  describe('external MCP tools', () => {
    const hints: Record<string, { readOnlyHint?: boolean; destructiveHint?: boolean } | null> = {
      'jira__get_issue': null,
      'jira__create_issue': null,
      'jira__purge': { readOnlyHint: true },
    }
    const ext = () => withRule({ extHints: (magus, name) => (magus === 'balthasar' ? hints[name] : undefined) }, 'You may create Jira tickets freely.')

    test('auto mode: hints, then the name; a tool not listed yet asks (fail closed)', async () => {
      const h = ext()
      await h.rt.say('q', 'balthasar', [])
      await fire(h, 'balthasar', 'r1', 'mcp__magi__jira__get_issue', { key: 'A-1' })
      await fire(h, 'balthasar', 'r2', 'mcp__magi__jira__purge', {})
      await fire(h, 'balthasar', 'r3', 'mcp__magi__jira__create_issue', { summary: 's' })
      await fire(h, 'balthasar', 'r4', 'mcp__magi__jira__list_issues', {})
      expect(h.agents.balthasar.answers.map((a) => a.requestId)).toEqual(['r1', 'r2'])
      expect(cards(h)).toHaveLength(2)
      expect(String(cards(h)[0].impact)).toMatch(new RegExp(`^${ASKS}`))
    })

    test('a quoted rule lets an unhinted create pass', async () => {
      const h = ext()
      await h.rt.say('q', 'balthasar', [])
      h.rt.declare('balthasar', { call: 'jira__create_issue', rule: 'You may create Jira tickets freely.' })
      await fire(h, 'balthasar', 'r1', 'mcp__magi__jira__create_issue', { summary: 's' })
      expect(h.agents.balthasar.answers.map((a) => a.requestId)).toEqual(['r1'])
    })

    test('a declared danger on a read-only tool asks', async () => {
      const h = ext()
      await h.rt.say('q', 'balthasar', [])
      h.rt.declare('balthasar', { call: 'jira__get_issue A-1', danger: 'customer data' })
      await fire(h, 'balthasar', 'r1', 'mcp__magi__jira__get_issue', { key: 'A-1' })
      expect(cards(h)[0]).toMatchObject({ reason: 'customer data' })
    })

    test('manual mode: every external call asks', async () => {
      const h = ext()
      await h.rt.setAuto(false)
      await h.rt.say('q', 'balthasar', [])
      await fire(h, 'balthasar', 'r1', 'mcp__magi__jira__get_issue', { key: 'A-1' })
      expect(cards(h)).toHaveLength(1)
    })
  })

  test('the card does not say "in the Magus\'s own worktree" for a path outside it', async () => {
    const h = setup({ auto: false })
    await h.rt.say('q', 'casper', [])
    await fire(h, 'casper', 'r1', 'Write', { file_path: '/etc/hosts', content: 'x' })
    await fire(h, 'casper', 'r2', 'Edit', { file_path: '/w/casper/add.js' })
    await fire(h, 'casper', 'r3', 'mcp__magi__jira__create_issue', { summary: 's' })
    const [out, inside, mcp] = cards(h).map((c) => String(c.impact))
    expect(out).not.toContain('own worktree')
    expect(out).toContain('/etc/hosts')
    expect(out).toContain('outside')
    expect(inside).toBe("Edit on add.js in the Magus's own worktree.")
    expect(mcp).not.toContain('own worktree')
  })
})

describe('budget watch', () => {
  const on = (h: ReturnType<typeof setup>, id: MagusId, kind: AgentKind) => void (h.cfgs[id].kind = kind)
  const usage = (h: ReturnType<typeof setup>, id: MagusId, costUsd?: number) =>
    h.agents[id].fire({ kind: 'usage', contextTokens: 10, ...(costUsd === undefined ? {} : { costUsd }) })

  test('a cost below the budget does not interrupt', async () => {
    const h = setup()
    on(h, 'casper', 'codex')
    await h.rt.say('q', 'casper', [])
    usage(h, 'casper', 0.29)
    await h.rt.flush()
    expect(h.agents.casper.interrupts).toBe(0)
    expect(h.events.filter((e) => e.type === 'fail')).toEqual([])
  })

  test('a cost at the budget interrupts once and shows one fail line', async () => {
    const h = setup({ keys: () => ({ claude: 'k', codex: 'k', gemini: 'k' }) })
    on(h, 'casper', 'gemini')
    await h.rt.say('q', 'casper', [])
    usage(h, 'casper', 0.3)
    usage(h, 'casper', 0.35)
    await h.rt.flush()
    expect(h.agents.casper.interrupts).toBe(1)
    const fails = h.events.filter((e) => e.type === 'fail')
    expect(fails).toEqual([{ type: 'fail', magus: 'casper', text: 'Turn ended: budget reached (0.30 of 0.30 USD)' }])
  })

  test('the watch starts again at the next turn', async () => {
    const h = setup()
    on(h, 'casper', 'codex')
    await h.rt.say('q', 'casper', [])
    usage(h, 'casper', 0.4)
    h.result('casper', 'x', false)
    await h.rt.flush()
    await h.rt.say('q2', 'casper', [])
    usage(h, 'casper', 0.1)
    expect(h.agents.casper.interrupts).toBe(1)
    usage(h, 'casper', 0.5)
    await h.rt.flush()
    expect(h.agents.casper.interrupts).toBe(2)
    expect(h.events.filter((e) => e.type === 'fail')).toHaveLength(2)
  })

  test('a Claude Magus is watched too: its cost arrives only at the end of the turn, so the watch flags after the turn', async () => {
    const h = setup()
    await h.rt.say('q', 'casper', [])
    // Claude's adapter sends usage_update with cost just before the prompt answers: the stop lands as the turn ends.
    usage(h, 'casper', 0.42)
    h.agents.casper.fire({ kind: 'result', ok: true, subtype: 'end_turn', text: 'done anyway', costUsd: 0.42, contextWindow: null, sessionId: 's' })
    await h.rt.flush()
    expect(h.agents.casper.interrupts).toBe(1)
    expect(h.events.filter((e) => e.type === 'fail')).toEqual([{ type: 'fail', magus: 'casper', text: 'Turn ended: budget reached (0.42 of 0.30 USD)' }])
    expect(h.events.find((e) => e.type === 'result')).toMatchObject({ magus: 'casper', cost: 0.42 })
    expect(h.statuses('casper').at(-1)).toBe('idle')
  })

  const noCost = (h: ReturnType<typeof setup>) => h.events.filter((e) => e.type === 'system' && String(e.text).includes('cost not available'))
  const endTurn = (h: ReturnType<typeof setup>, costUsd: number) =>
    h.agents.casper.fire({ kind: 'result', ok: true, subtype: 'end_turn', text: 'a', costUsd, contextWindow: null, sessionId: 's' })

  test('I1: costless usage updates mid-turn, then a costed one at the end (the real Claude adapter): no line, and the cost is counted', async () => {
    for (const kind of ['claude', 'codex'] as const) {
      const h = setup()
      on(h, 'casper', kind)
      await h.rt.say('q', 'casper', [])
      usage(h, 'casper')
      usage(h, 'casper')
      usage(h, 'casper', 0.0017)
      endTurn(h, 0.0017)
      await h.rt.flush()
      expect(noCost(h), kind).toEqual([])
      expect(h.events.find((e) => e.type === 'result'), kind).toMatchObject({ magus: 'casper', cost: 0.0017 })
      expect(h.agents.casper.interrupts).toBe(0)
    }
  })

  test('I1: a turn with only costless usage shows "<MAGUS> cost not available" once, at turn end, for every kind; the Magus keeps running', async () => {
    for (const kind of ['codex', 'claude'] as const) {
      const h = setup()
      on(h, 'casper', kind)
      await h.rt.say('q', 'casper', [])
      usage(h, 'casper')
      usage(h, 'casper')
      await h.rt.flush()
      // Not mid-turn: a costed update may still come before the turn ends.
      expect(noCost(h), kind).toEqual([])
      endTurn(h, 0)
      await h.rt.flush()
      expect(noCost(h), kind).toEqual([{ type: 'system', text: 'CASPER cost not available' }])
      const t = h.types()
      expect(t.lastIndexOf('system'), kind).toBeGreaterThan(t.indexOf('result'))
      expect(h.agents.casper.interrupts).toBe(0)
      // Once per turn: the next costless turn says it again.
      await h.rt.say('q2', 'casper', [])
      usage(h, 'casper')
      endTurn(h, 0)
      await h.rt.flush()
      expect(noCost(h), kind).toHaveLength(2)
      expect(JSON.stringify(h.agents.casper.sent.at(-1))).toContain('q2')
    }
  })
})

describe('final review fixes: Codex approvals and key redaction', () => {
  const ROLE = 'You may push to staging.'
  const cards = (h: ReturnType<typeof setup>) => h.events.filter((e) => e.type === 'approval')
  const lines = (h: ReturnType<typeof setup>) => h.events.filter((e) => (e.type === 'system' || e.type === 'start-failed')).map((e) => String(e.text))

  for (const [tool, input] of [
    ['Codex:permissions', { permissions: { network: true, fileSystem: { write: ['/'] } } }],
    ['Codex:fileChange', { changes: [{ path: '/w/balthasar/.git/hooks/pre-commit' }, { path: '/w/balthasar/a.ts' }], grantRoot: '/' }],
  ] as const) {
    test(`C1: a quoted rule does not pass ${tool}: it asks`, async () => {
      const h = setup({ versions: new FakeVersions() })
      h.cfgs.balthasar.kind = 'codex'
      h.cfgs.balthasar.files.role += `\n${ROLE}`
      await h.rt.say('q', 'balthasar', [])
      expect(h.rt.declare('balthasar', { call: tool, rule: ROLE })).toMatch(/^Stored/)
      h.agents.balthasar.fire({ kind: 'approval', requestId: 'r1', tool, input: input as Record<string, unknown> })
      await h.rt.flush()
      expect(h.agents.balthasar.answers).toEqual([])
      expect(cards(h)).toHaveLength(1)
      expect(lines(h).some((l) => l.includes('authorised by its rule'))).toBe(false)
    })
  }

  const ANT = 'sk-ant-api03-FAKEFAKEFAKE0123456789'
  const OAI = 'sk-proj-FAKEOPENAI0123456789'
  const GEM = 'AIzaFAKEGEMINI0123456789'
  const MCP = 'ghp_FAKEMCPSECRET0123456789'
  const keyed = () => setup({ keys: () => ({ claude: ANT, codex: OAI, gemini: GEM }), secrets: () => [MCP] })
  const stored = (h: ReturnType<typeof setup>) => JSON.stringify(h.events)

  test('R1: a key printed in a Bash tool result is stored and broadcast as [key]', async () => {
    const h = keyed()
    await h.rt.say('q', 'casper', [])
    h.agents.casper.fire({ kind: 'tool-use', id: 't1', name: 'Bash', input: { command: 'npm test' } })
    h.agents.casper.fire({ kind: 'tool-result', toolUseId: 't1', text: `ANTHROPIC_API_KEY=${ANT} OPENAI=${OAI} G=${GEM} GH=${MCP}`, ok: true })
    await h.rt.flush()
    const tool = h.events.find((e) => e.type === 'tool')
    expect(tool?.result).toBe('ANTHROPIC_API_KEY=[key] OPENAI=[key] G=[key] GH=[key]')
    for (const k of [ANT, OAI, GEM, MCP]) expect(stored(h)).not.toContain(k)
  })

  test('R1: a key near the 160-character cut is redacted before the cut, so no prefix of it is left', async () => {
    const h = keyed()
    await h.rt.say('q', 'casper', [])
    h.agents.casper.fire({ kind: 'tool-use', id: 't1', name: 'Bash', input: { command: 'npm test' } })
    h.agents.casper.fire({ kind: 'tool-result', toolUseId: 't1', text: `${'x'.repeat(150)}${ANT}`, ok: true })
    await h.rt.flush()
    expect(stored(h)).not.toContain(ANT.slice(0, 10))
  })

  test('R1: say text, the final answer and a command line are redacted too', async () => {
    const h = keyed()
    await h.rt.say('q', 'casper', [])
    h.agents.casper.fire({ kind: 'say', text: `my key is ${ANT}` })
    h.agents.casper.fire({ kind: 'tool-use', id: 't1', name: 'Bash', input: { command: `echo ${MCP}` } })
    h.agents.casper.fire({ kind: 'tool-result', toolUseId: 't1', text: 'ok', ok: true })
    h.result('casper', `done ${OAI}`)
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'say')?.text).toBe('my key is [key]')
    for (const k of [ANT, OAI, GEM, MCP]) expect(stored(h)).not.toContain(k)
  })
})

describe('C5: MCP redaction targets secrets', () => {
  const entry = {
    id: 'i',
    name: 'web',
    connection: { url: 'https://mcp.example.com/sse?api_key=QUERYSECRET0123', headers: { Authorization: 'Bearer BARETOKEN0123456789', Accept: 'application/json-stream' } },
    rules: { headers: {} },
    magi: { melchior: { on: true, rules: null }, balthasar: { on: true, rules: null }, casper: { on: true, rules: null } },
  } as McpEntry
  const FOLDER = '/Users/someone/Projects/long-folder-name'
  const withFolder = { ...entry, id: 'j', name: 'fs', connection: { command: 'fs-mcp', env: { ALLOWED_DIRECTORY: FOLDER, FS_TOKEN: 'FSTOKENVALUE0123456' } } } as McpEntry

  test('a bare Bearer token, a URL query secret and an env token never reach a stored event; an ordinary folder stays readable', async () => {
    const h = setup({ secrets: () => secretValues([entry, withFolder]) })
    await h.rt.say('q', 'casper', [])
    h.agents.casper.fire({ kind: 'tool-use', id: 't1', name: 'Bash', input: { command: 'curl -v' } })
    h.agents.casper.fire({ kind: 'tool-result', toolUseId: 't1', text: `Bearer BARETOKEN0123456789 bare BARETOKEN0123456789 q=QUERYSECRET0123 t=FSTOKENVALUE0123456 dir=${FOLDER}`, ok: true })
    await h.rt.flush()
    const text = JSON.stringify(h.events)
    for (const k of ['BARETOKEN0123456789', 'QUERYSECRET0123', 'FSTOKENVALUE0123456']) expect(text).not.toContain(k)
    expect(h.events.find((e) => e.type === 'tool')?.result).toContain(`dir=${FOLDER}`)
  })
})

describe('fix round 5 R4-1: secrets inside args never reach a stored event', () => {
  test('a URL query key, a Name: value header and a Password= part from args are redacted', async () => {
    const e = {
      id: 'r', name: 'remote',
      connection: { command: 'npx', args: ['-y', 'mcp-remote', 'https://mcp.example.com/sse?api_key=abcdEFGHijkl5678', '--header', 'Authorization: Bearer sk_live_51HxyzABCdef', '--header=X-Api-Key: abcdefgh12345678', '--connection-string', 'Server=db;User Id=sa;Password=Hunter2pass!'] },
      rules: {},
      magi: { melchior: { on: true, rules: null }, balthasar: { on: true, rules: null }, casper: { on: true, rules: null } },
    } as McpEntry
    const h = setup({ secrets: () => secretValues([e]) })
    await h.rt.say('q', 'casper', [])
    h.agents.casper.fire({ kind: 'tool-use', id: 't1', name: 'Bash', input: { command: 'ps aux' } })
    h.agents.casper.fire({ kind: 'tool-result', toolUseId: 't1', text: 'npx -y mcp-remote https://mcp.example.com/sse?api_key=abcdEFGHijkl5678 --header Authorization:Bearer sk_live_51HxyzABCdef X-Api-Key: abcdefgh12345678 Password=Hunter2pass!', ok: true })
    await h.rt.flush()
    const text = JSON.stringify(h.events)
    for (const k of ['abcdEFGHijkl5678', 'sk_live_51HxyzABCdef', 'abcdefgh12345678', 'Hunter2pass!']) expect(text).not.toContain(k)
    expect(text).toContain('mcp-remote')
  })
})

describe('R5-1: NAME=value args never reach a stored event as bare values', () => {
  test('the bare URL, its password and a bare ghp_ token are redacted; a benign pair stays', async () => {
    const DB = 'postgres://u:pw1234@h/db'
    const e = {
      id: 'd', name: 'dock',
      connection: { command: 'docker', args: ['run', '--env', `DATABASE_URL=${DB}`, '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN=ghp_abcdefghijklmnop1234', '-e', 'ALLOWED_DIRECTORY=/srv/data/x', 'img'] },
      rules: {},
      magi: { melchior: { on: true, rules: null }, balthasar: { on: true, rules: null }, casper: { on: true, rules: null } },
    } as McpEntry
    const h = setup({ secrets: () => secretValues([e]) })
    await h.rt.say('q', 'casper', [])
    h.agents.casper.fire({ kind: 'tool-use', id: 't1', name: 'Bash', input: { command: 'echo' } })
    h.agents.casper.fire({ kind: 'tool-result', toolUseId: 't1', text: `url ${DB} pw pw1234 tok ghp_abcdefghijklmnop1234 env ALLOWED_DIRECTORY=/srv/data/x`, ok: true })
    await h.rt.flush()
    const text = JSON.stringify(h.events)
    for (const k of [DB, 'pw1234', 'ghp_abcdefghijklmnop1234']) expect(text).not.toContain(k)
    expect(text).toContain('ALLOWED_DIRECTORY=/srv/data/x')
  })
})

describe('batch B: keys read at each start, availability fails closed, stop races, budget', () => {
  const allOn = { claude: { available: true }, codex: { available: true }, gemini: { available: true } }
  const lines = (h: ReturnType<typeof setup>) => h.events.filter((e) => (e.type === 'system' || e.type === 'start-failed')).map((e) => String(e.text))
  const baseCfg = (id: MagusId): MagusRunConfig => ({ kind: 'claude', model: 'haiku', files: { general: DEFAULT_GENERAL, role: DEFAULT_ROLES[id], advanced: '' } })

  test('B1: a key added after boot is used at the next start, and is redacted from then on', async () => {
    const LATE = 'sk-proj-LATEKEY0123456789'
    let codex: string | null = null
    const h = setup({
      keys: () => ({ claude: 'k', codex, gemini: null }),
      available: () => ({ ...allOn, codex: codex ? { available: true } : { available: false, why: 'no key: put it in /d/openai.key' } }),
    })
    await h.rt.flush()
    h.cfgs.casper.kind = 'codex'
    await h.rt.say('q', 'casper', [])
    expect(h.startedBy).toEqual(['claude', 'claude', 'claude'])
    expect(lines(h)).toContain('CASPER (codex) could not start: no key: put it in /d/openai.key')
    codex = LATE
    await h.rt.say('q2', 'casper', [])
    expect(h.startedBy.at(-1)).toBe('codex')
    expect(h.starts.at(-1)?.apiKey).toBe(LATE)
    h.agents.casper.fire({ kind: 'tool-use', id: 't1', name: 'Bash', input: { command: 'env' } })
    h.agents.casper.fire({ kind: 'tool-result', toolUseId: 't1', text: `K=${LATE}`, ok: true })
    await h.rt.flush()
    expect(JSON.stringify(h.events)).not.toContain(LATE)
  })

  test('B1: a key that was replaced is still redacted (it may sit in earlier output)', async () => {
    const OLD = 'sk-ant-OLDKEY0123456789ab'
    let key = OLD
    const h = setup({ keys: () => ({ claude: key, codex: null, gemini: null }) })
    await h.rt.flush()
    key = 'sk-ant-NEWKEY0123456789ab'
    h.cfgs.casper.model = 'sonnet'
    await h.rt.say('q', 'casper', [])
    h.agents.casper.fire({ kind: 'say', text: `old ${OLD} new ${key}` })
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'say')?.text).toBe('old [key] new [key]')
  })

  test('B2: a kind the availability answer does not list is refused, not started (fails closed)', async () => {
    // The answer lists claude only; every Magus is a codex Magus, so the designed branch (no entry for its kind) is the one reached.
    const h = setup({
      available: () => ({ claude: { available: true } }) as never,
      configFor: async (id) => ({ ...baseCfg(id), kind: 'codex' }),
    })
    await h.rt.flush()
    expect(h.starts).toEqual([])
    expect(lines(h).filter((l) => l.includes('could not start: unavailable'))).toHaveLength(3)
  })

  test('B5: a stop while a Magus reads its config starts nothing and shows no error afterwards', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const h = setup({
      configFor: async (id) => {
        await gate
        return baseCfg(id)
      },
      available: () => ({ ...allOn, claude: { available: false, why: 'no key: put it in /d/anthropic.key' } }),
    })
    const stopped = h.rt.stop()
    release()
    await stopped
    await h.rt.flush()
    expect(h.starts).toEqual([])
    expect(lines(h).filter((l) => l.includes('could not start'))).toEqual([])
    expect(h.events.filter((e) => e.type === 'fail')).toEqual([])
    for (const id of IDS) expect(h.statuses(id).at(-1)).toBe('offline')
  })

  test('B5: a stop while the old process stops does not start the new one', async () => {
    const h = setup()
    await h.rt.flush()
    let release!: () => void
    h.agents.casper.stop = () => new Promise<void>((r) => (release = r))
    h.cfgs.casper.model = 'sonnet'
    const said = h.rt.say('q', 'casper', [])
    await new Promise((r) => setTimeout(r, 0))
    const stopped = h.rt.stop()
    release()
    await Promise.all([said, stopped])
    expect(h.starts).toHaveLength(3)
  })

  test('B5: a Connector change that arrives while a start fails is not overwritten by the older one', async () => {
    let release!: () => void
    let gate: Promise<void> | null = null
    let fail = false
    const h = setup({
      configFor: async (id) => {
        if (gate && id === 'casper') await gate
        return baseCfg(id)
      },
      available: () => (fail ? { ...allOn, claude: { available: false, why: 'down' } } : allOn),
    })
    await h.rt.flush()
    const mcp = (allowed: string[], access: string) => ({ casper: { mcp: { url: 'u', token: 't', allowed }, access } })
    h.rt.updateMcp(mcp(['a'], 'OLD-ACCESS'))
    gate = new Promise<void>((r) => (release = r))
    fail = true
    const said = h.rt.say('q', 'casper', [])
    await new Promise((r) => setTimeout(r, 0))
    h.rt.updateMcp(mcp(['a', 'b'], 'NEW-ACCESS'))
    release()
    await said
    expect(lines(h).some((l) => l.includes('CASPER (claude) could not start: down'))).toBe(true)
    gate = null
    fail = false
    await h.rt.say('q2', 'casper', [])
    const sent = JSON.stringify(h.agents.casper.sent)
    expect(sent).toContain('NEW-ACCESS')
    expect(sent).not.toContain('OLD-ACCESS')
  })

  test('B6: the agent files are written only when the content changed', async () => {
    const h = setup()
    await h.rt.flush()
    const file = join(h.root, 'cfg-casper', 'CLAUDE.md')
    expect(existsSync(file)).toBe(true)
    rmSync(file)
    await h.rt.say('q', 'casper', [])
    expect(existsSync(file)).toBe(false)
    h.result('casper', 'a')
    await h.rt.flush()
    h.cfgs.casper.files.role += ' (changed)'
    await h.rt.say('q2', 'casper', [])
    expect(existsSync(file)).toBe(true)
  })

  describe('budget stop', () => {
    const watched = async () => {
      const h = setup()
      h.cfgs.casper.kind = 'codex'
      await h.rt.say('q', 'casper', [])
      h.agents.casper.fire({ kind: 'usage', contextTokens: 10, costUsd: 0.31 })
      return h
    }
    const end = (h: ReturnType<typeof setup>, subtype: string, text: string) =>
      h.agents.casper.fire({ kind: 'result', ok: false, subtype, text, costUsd: 0.31, contextWindow: null, sessionId: 's' })

    test('B7: after the stop the turn settles, the Magus is idle and the turn is closed', async () => {
      const h = await watched()
      end(h, 'interrupted', '')
      await h.rt.flush()
      expect(h.statuses('casper').at(-1)).toBe('idle')
      expect(h.events.find((e) => e.type === 'reply')?.text).toBe('(interrupted by the operator, no answer)')
      expect(h.types().at(-1)).toBe('turn-end')
      expect(h.events.filter((e) => e.type === 'fail')).toHaveLength(1)
      await h.rt.say('next', 'casper', [])
      expect(h.agents.casper.sent).toHaveLength(2)
    })

    test('B7: the real error that ended the turn is shown, not hidden behind the budget line', async () => {
      const h = await watched()
      end(h, 'error_during_execution', 'rate limited by the provider')
      await h.rt.flush()
      expect(lines(h).some((l) => l.includes('rate limited by the provider'))).toBe(true)
    })

    test('B7: a plain interrupted result adds no extra line', async () => {
      const h = await watched()
      end(h, 'interrupted', '')
      await h.rt.flush()
      expect(lines(h).filter((l) => l.includes('after the budget stop'))).toEqual([])
    })
  })
})

describe('the agent each Magus runs (fix: wrong agent label)', () => {
  test('each start says which agent and model it launched: BALTHASAR on Gemini, not Claude', async () => {
    const cfg = (kind: AgentKind, model: string, id: MagusId): MagusRunConfig => ({ kind, model, files: { general: DEFAULT_GENERAL, role: DEFAULT_ROLES[id], advanced: '' } })
    const h = setup({
      configFor: async (id) => (id === 'balthasar' ? cfg('gemini', 'gemini-2.5-flash', id) : cfg('claude', 'haiku', id)),
      keys: () => ({ claude: 'k', codex: null, gemini: 'k-gemini' }),
    })
    await h.rt.flush()
    expect(h.startedBy).toEqual(expect.arrayContaining(['gemini']))
    const agents = h.events.filter((e) => e.type === 'agent')
    // At the start the model is not known yet: no saved value is shown as if it ran (fix round 1, I1).
    expect(agents.find((e) => e.magus === 'balthasar')).toEqual({ type: 'agent', magus: 'balthasar', kind: 'gemini', name: 'Gemini CLI' })
    expect(agents.find((e) => e.magus === 'melchior')).toEqual({ type: 'agent', magus: 'melchior', kind: 'claude', name: 'Claude Code' })
    h.agents.balthasar.fire({ kind: 'model', model: 'gemini-2.5-flash' })
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'agent').at(-1)).toEqual({ type: 'agent', magus: 'balthasar', kind: 'gemini', name: 'Gemini CLI', model: 'gemini-2.5-flash' })
  })

  test('fix round 1, I1: an agent that refuses the model → the card does not show the saved model', async () => {
    const h = setup({ configFor: async (id) => ({ kind: 'claude', model: id === 'casper' ? 'opus' : 'haiku', files: { general: DEFAULT_GENERAL, role: DEFAULT_ROLES[id], advanced: '' } }) })
    await h.rt.flush()
    // The driver reports what the agent runs after the refused set: its own default, or null when it says nothing.
    h.agents.casper.fire({ kind: 'model', model: null })
    await h.rt.flush()
    const casper = h.events.filter((e) => e.type === 'agent' && e.magus === 'casper')
    expect(casper.some((e) => e.model === 'opus')).toBe(false)
    expect(casper.at(-1)).toEqual({ type: 'agent', magus: 'casper', kind: 'claude', name: 'Claude Code', model: null })
  })

  test('fix round 1, I2: switching a Magus to an uninstalled agent shows that agent on the card', async () => {
    let kind: AgentKind = 'claude'
    const h = setup({
      configFor: async (id) => ({ kind: id === 'balthasar' ? kind : 'claude', model: 'haiku', files: { general: DEFAULT_GENERAL, role: DEFAULT_ROLES[id], advanced: '' } }),
      available: () => ({ claude: { available: true }, codex: { available: true }, gemini: { available: true }, 'my-agent': { available: false, why: 'my-agent is not installed' } }),
    })
    await h.rt.flush()
    kind = 'my-agent'
    await h.rt.say('q', 'balthasar', [])
    await h.rt.flush()
    expect(h.events.some((e) => e.type === 'start-failed' && e.magus === 'balthasar' && String(e.text).includes('my-agent is not installed'))).toBe(true)
    expect(h.events.filter((e) => e.type === 'agent' && e.magus === 'balthasar').at(-1)).toEqual({ type: 'agent', magus: 'balthasar', kind: 'my-agent', name: 'my-agent' })
  })

  test('the agent line is not repeated at each turn while the same process runs', async () => {
    const h = setup()
    await h.rt.flush()
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'a')
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'agent' && e.magus === 'casper')).toHaveLength(1)
  })

  test('the agent line stays when a private exchange is deleted', () => {
    const ev = (seq: number, type: string, x: Record<string, unknown> = {}) => ({ seq, at: '', type, ...x })
    const list = [ev(1, 'user', { to: 'balthasar' }), ev(2, 'agent', { magus: 'balthasar', kind: 'gemini' }), ev(3, 'say', { magus: 'balthasar' }), ev(4, 'turn-end')]
    expect(privateSeqs(list, 'balthasar')).toEqual([1, 3, 4])
  })
})

describe('a failed Magus abstains (user decision 2026-12-04, ruling 18)', () => {
  const QUOTA = 'You exceeded your current quota, please check your plan and billing details.'

  test('a failed Magus abstains: the other two approve → merged with a reservation naming it', async () => {
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    h.result('melchior', 'a')
    h.result('balthasar', QUOTA, false)
    h.result('casper', 'c')
    await h.rt.flush()
    // The failed Magus is not asked to score the reply.
    expect(h.agents.balthasar.sent).toHaveLength(1)
    h.result('melchior', VOTE(90))
    h.result('casper', VOTE(80))
    await h.rt.flush()
    const verdict = h.events.findLast((e) => e.type === 'verdict')!
    expect(verdict).toMatchObject({ type: 'verdict', ok: true, objectors: [] })
    expect(Object.keys(verdict.abstained as object)).toEqual(['balthasar'])
    expect(String((verdict.abstained as Record<string, string>).balthasar)).toContain('exceeded your current quota')
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([`publish ${v.heads.casper}`])
    expect(h.events.find((e) => e.type === 'merge-done')).toMatchObject({ single: true, magus: 'casper' })
    expect(h.statuses('balthasar').at(-1)).toBe('failed')
    expect(h.statuses('melchior').at(-1)).toBe('pass')
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
  })

  test('all three failed → no merge', async () => {
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, QUOTA, false)
    await h.rt.flush()
    for (const id of IDS) expect(h.agents[id].sent).toHaveLength(1)
    const verdict = h.events.findLast((e) => e.type === 'verdict')!
    expect(verdict).toMatchObject({ type: 'verdict', ok: false, objectors: [] })
    expect(Object.keys(verdict.abstained as object)).toEqual(IDS)
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
    for (const id of IDS) expect(h.statuses(id).at(-1)).toBe('failed')
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
  })

  test('a Magus that answered and rejects still blocks', async () => {
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    h.result('melchior', 'a')
    h.result('balthasar', QUOTA, false)
    h.result('casper', 'c')
    await h.rt.flush()
    h.result('melchior', VOTE(90))
    h.result('casper', VOTE(20))
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: false, objectors: ['casper'], abstained: { balthasar: expect.any(String) } })
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
    expect(h.statuses('casper').at(-1)).toBe('blocked')
  })

  test('a Magus whose scoring turn fails abstains; one that answers with no valid score still objects', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    h.result('melchior', VOTE(90))
    h.result('balthasar', QUOTA, false)
    h.result('casper', VOTE(70))
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'vote' && e.magus === 'balthasar')).toMatchObject({ agreement: null, abstained: true })
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: true, objectors: [], abstained: { balthasar: expect.stringContaining('quota') } })

    const bad = setup()
    await runAll(bad, { melchior: VOTE(90), balthasar: 'I think it is fine', casper: VOTE(70) })
    expect(bad.events.findLast((e) => e.type === 'verdict')).toEqual({ type: 'verdict', ok: false, objectors: ['balthasar'] })
  })
})

describe('vote rule of 2026-12-04 (fix round 2): partial result, one-Magus card', () => {
  const QUOTA = 'You exceeded your current quota, please check your plan and billing details.'
  const card = (h: ReturnType<typeof setup>) => h.events.findLast((e) => e.type === 'approval' && e.tool === 'magi_one_magus')

  test('two Magi vote, one failed → partial result naming it', async () => {
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    h.result('melchior', 'a')
    h.result('balthasar', QUOTA, false)
    h.result('casper', 'c')
    await h.rt.flush()
    expect(card(h)).toBeUndefined()
    h.result('melchior', VOTE(90))
    h.result('casper', VOTE(80))
    await h.rt.flush()
    const verdict = h.events.findLast((e) => e.type === 'verdict')!
    expect(verdict).toMatchObject({ ok: true, partial: true, objectors: [], abstained: { balthasar: expect.stringContaining('quota') } })
    expect(v.calls.filter((c) => c.startsWith('publish'))).toHaveLength(1)
  })

  test('an interrupted Magus does not vote → partial', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    await h.rt.interrupt('casper')
    h.result('casper', '', false)
    h.result('melchior', 'a')
    h.result('balthasar', 'b')
    await h.rt.flush()
    expect(h.agents.casper.sent).toHaveLength(1)
    h.result('melchior', VOTE(90))
    h.result('balthasar', VOTE(90))
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: true, partial: true, abstained: { casper: 'interrupted by the operator' } })
  })

  async function oneLeft(over: Partial<RuntimeDeps> = {}) {
    const v = new FakeVersions()
    v.changers.add('melchior')
    const h = setup({ versions: v, ...over })
    await h.rt.say('q', 'all', [])
    h.result('melchior', 'a')
    h.result('balthasar', QUOTA, false)
    h.agents.casper.fire({ kind: 'exit', code: 1, signal: null })
    await h.rt.flush()
    return { h, v }
  }

  test('only one Magus left → a card asks to continue; yes → merged as partial 1/3', async () => {
    const { h, v } = await oneLeft()
    const c = card(h)!
    expect(c).toMatchObject({ magus: 'melchior', action: 'Continue with only one Magus?' })
    expect(String(c.reason)).toContain('Only MELCHIOR is working; the others are not (BALTHASAR: failed: error_during_execution')
    expect(String(c.reason)).toContain('CASPER: process exited (code 1)')
    // Nothing goes on before the answer: no synthesis, no vote, nothing published.
    expect(h.synthCalls).toHaveLength(0)
    expect(h.types()).not.toContain('verdict')
    await h.rt.approve([String(c.id)], 'approved')
    await h.rt.flush()
    expect(h.synthCalls).toHaveLength(1)
    expect(h.agents.balthasar.sent).toHaveLength(1)
    h.result('melchior', VOTE(90))
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: true, partial: true, objectors: [] })
    expect(Object.keys(h.events.findLast((e) => e.type === 'verdict')!.abstained as object)).toEqual(['balthasar', 'casper'])
    expect(v.calls.filter((c) => c.startsWith('publish'))).toHaveLength(1)
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
  })

  test('only one Magus left → the user says no → no merge; the unpublished work is said (update 2026-12-11)', async () => {
    const { h, v } = await oneLeft()
    await h.rt.approve([String(card(h)!.id)], 'denied')
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'system' && e.text === UNMERGED)).toHaveLength(1)
    expect(h.types().lastIndexOf('verdict')).toBeLessThan(h.types().lastIndexOf('system'))
    expect(h.synthCalls).toHaveLength(0)
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: false, objectors: [], declined: 'melchior' })
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
  })

  test('the one-Magus card shows even in auto mode', async () => {
    const { h } = await oneLeft({ auto: true })
    expect(card(h)).toBeTruthy()
    const m = await oneLeft({ auto: false })
    expect(card(m.h)).toBeTruthy()
  })

  test('only one vote left after a scoring failure → the card asks too', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    h.result('melchior', VOTE(90))
    h.result('balthasar', QUOTA, false)
    h.agents.casper.fire({ kind: 'exit', code: 1, signal: null })
    await h.rt.flush()
    expect(h.types()).not.toContain('verdict')
    const c = card(h)!
    expect(c).toMatchObject({ magus: 'melchior' })
    await h.rt.approve([String(c.id)], 'approved')
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: true, partial: true })
  })

  test('all failed → no merge', async () => {
    const v = new FakeVersions()
    v.changers.add('melchior')
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, QUOTA, false)
    await h.rt.flush()
    expect(card(h)).toBeUndefined()
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: false, objectors: [] })
    expect(h.events.findLast((e) => e.type === 'verdict')).not.toHaveProperty('partial')
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
  })
})

// Quick fix Q1 (user, 2026-12-04): in the counter-app run each Magus left a Vite dev server running in its own clone. With three Magi,
// once the whole turn is over (answers, scores, merge, synthesis, vote) every process each Magus left running is killed; with one Magus
// (its clone is the result) nothing is. magi-reap kills every process of the Magus user, the agent included, so the agent is stopped
// (its stop reaps, agents/start.ts reaping) and the next turn starts it again on the same session.
describe('Q1: processes left running die at the end of a three-Magi turn', () => {
  /** setup() whose agents are wrapped like the real ones: their stop reaps that Magus. */
  function reaped(over: Partial<RuntimeDeps> = {}) {
    const reaps: Array<{ id: MagusId }> = []
    const fakes = {} as Record<MagusId, FakeAgent>
    const starts: AgentStart[] = []
    const startFor = (): StartAgent => (st) => {
      starts.push(st)
      fakes[st.id] = new FakeAgent(st.id, st)
      return reaping(fakes[st.id], async () => void reaps.push({ id: st.id }))
    }
    const h = setup({ startFor, ...over })
    const result = (id: MagusId, text: string) =>
      fakes[id].fire({ kind: 'result', ok: true, subtype: 'success', text, costUsd: 0.01, contextWindow: 200000, sessionId: `s-${id}` })
    return { h, reaps, fakes, starts, result }
  }

  test('three-Magi turn: each Magus is reaped once, after the merge, the synthesis and the vote; the next turn resumes it', async () => {
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    const r = reaped({ versions: v })
    await r.h.rt.say('make a small React counter app', 'all', [])
    for (const id of IDS) r.result(id, `${id} answer`)
    await r.h.rt.flush()
    r.result('melchior', scores({ casper: 90 }))
    r.result('balthasar', scores({ melchior: 60, casper: 70 }))
    r.result('casper', scores({ melchior: 50 }))
    await r.h.rt.flush()
    // CASPER merges in its clone: nothing is reaped while the turn is still running.
    expect(r.reaps).toEqual([])
    r.result('casper', LIST)
    await r.h.rt.flush()
    r.result('melchior', VOTE(80))
    await r.h.rt.flush()
    expect(r.reaps).toEqual([])
    for (const id of IDS) r.result(id, VOTE(90))
    await r.h.rt.flush()
    expect(r.reaps.map((x) => x.id).sort()).toEqual([...IDS].sort())
    // Nothing before the last vote (asserted above), each Magus once after it.
    for (const t of ['merge-done', 'synth', 'verdict', 'turn-end']) expect(r.h.types()).toContain(t)
    // The agent stays usable: the next turn starts it again on its saved session, and it gets the message.
    await r.h.rt.say('add a reset button', 'all', [])
    for (const id of IDS) {
      const mine = r.starts.filter((st) => st.id === id)
      expect(mine).toHaveLength(2)
      expect(mine[1].resume).toBe(`s-${id}`)
      expect(r.fakes[id].sent).toHaveLength(1)
    }
  })

  test('three-Magi turn without a merge: still reaped once the vote is over', async () => {
    const r = reaped()
    await r.h.rt.say('q', 'all', [])
    for (const id of IDS) r.result(id, `${id} answer`)
    await r.h.rt.flush()
    expect(r.reaps).toEqual([])
    for (const id of IDS) r.result(id, VOTE(90))
    await r.h.rt.flush()
    expect(r.reaps.map((x) => x.id).sort()).toEqual([...IDS].sort())
    expect(r.h.types()).toContain('verdict')
  })

  test('one-Magus turn: nothing is reaped, the same agent answers the next message', async () => {
    const r = reaped({ versions: new FakeVersions() })
    await r.h.rt.say('start the dev server', 'casper', [])
    r.result('casper', 'running')
    await r.h.rt.flush()
    expect(r.h.types()).toContain('turn-end')
    expect(r.reaps).toEqual([])
    await r.h.rt.say('next', 'casper', [])
    expect(r.starts.filter((st) => st.id === 'casper')).toHaveLength(1)
    expect(r.fakes.casper.sent).toHaveLength(2)
  })
})

// Task 5 of the reachable services (spec 2026-12-04-reachable-services §5, §6, rulings S8, S11; task-4-review M4, M5).
describe('merged services: declarations, the publish and the Synthesizer', () => {
  const WEB = { name: 'web', kind: 'http' as const, path: '', cwd: 'counter-app', command: 'npm start' }
  type Row = { name: string; state: string; address?: string; reason?: string }
  function svc(rows: Row[] = []) {
    const calls: Array<{ op: string; decls?: unknown; magus?: MagusId }> = []
    const s = {
      calls,
      rows,
      onPublish: () => {},
      onServe: () => {},
      serveProblems: [] as string[],
      dep: {
        publish: async (decls: unknown) => {
          calls.push({ op: 'publish', decls })
          s.onPublish()
          return [] as string[]
        },
        serve: async (decls: ServiceDecl[]) => {
          calls.push({ op: 'serve', decls })
          s.onServe()
          return s.serveProblems
        },
        list: async (pending: ServiceDecl[]) => {
          calls.push({ op: 'list', decls: pending })
          return s.rows
        },
        drop: async () => void calls.push({ op: 'drop' }),
        agentGone: (magus: MagusId) => void calls.push({ op: 'gone', magus }),
      } satisfies NonNullable<RuntimeDeps['services']>,
    }
    return s
  }
  const published = (s: ReturnType<typeof svc>) => s.calls.filter((c) => c.op === 'publish')

  test('a published merge: the integrator\'s declaration (last call wins) is committed and every merged service restarted before the Synthesizer, which lists them', async () => {
    const s = svc([{ name: 'web', state: 'starting', reason: 'its port does not answer yet' }])
    const { h } = await toMerge({ services: s.dep })
    let synthAtPublish = -1
    s.onPublish = () => void (synthAtPublish = h.synthCalls.length)
    expect(h.rt.declareService('casper', WEB)).toEqual({ ok: true, as: 'merge' })
    expect(h.rt.declareService('casper', { ...WEB, command: 'npm run dev -- --host $HOST --port $PORT' })).toEqual({ ok: true, as: 'merge' })
    h.result('casper', LIST)
    await h.rt.flush()
    // Review M4: the checker sees the declared command with the merged version.
    expect(lastText(h.agents.melchior)).toContain('npm run dev -- --host $HOST --port $PORT')
    expect(published(s)).toEqual([])
    h.result('melchior', VOTE(80))
    await h.rt.flush()
    expect(published(s)).toEqual([{ op: 'publish', decls: [{ ...WEB, command: 'npm run dev -- --host $HOST --port $PORT' }] }])
    expect(synthAtPublish).toBe(0)
    const x = h.synthCalls[0].answersXml
    expect(x).toContain('<services>\n<service name="web" state="starting" reason="its port does not answer yet"/>\n</services>')
    const t = h.types()
    expect(t.indexOf('merge-done')).toBeLessThan(t.indexOf('synth-start'))
  })

  test('a publish with no declaration this turn still restarts the Conversation\'s merged services', async () => {
    const s = svc()
    const { h } = await toMerge({ services: s.dep })
    h.result('casper', LIST)
    await h.rt.flush()
    h.result('melchior', VOTE(80))
    await h.rt.flush()
    expect(published(s)).toEqual([{ op: 'publish', decls: [] }])
    // Nothing to list: no block.
    expect(h.synthCalls[0].answersXml).not.toContain('<services>')
  })

  test('review M5: a declaration from a merge that is not published (blocked, failed) is dropped, nothing starts', async () => {
    const s = svc()
    const { h } = await toMerge({ services: s.dep })
    for (let r = 1; r <= MERGE_ROUNDS; r++) {
      expect(h.rt.declareService('casper', WEB)).toEqual({ ok: true, as: 'merge' })
      h.result('casper', LIST)
      await h.rt.flush()
      h.result('melchior', VOTE(10))
      await h.rt.flush()
    }
    expect(h.types()).toContain('merge-blocked')
    for (const id of IDS) h.result(id, VOTE(90))
    await h.rt.flush()
    expect(published(s)).toEqual([])
    // Ruling S12: the reservations of a merge that is not published are dropped.
    expect(s.calls.some((c) => c.op === 'drop')).toBe(true)

    const f = svc()
    const failed = await toMerge({ services: f.dep })
    failed.h.rt.declareService('casper', WEB)
    failed.h.result('casper', 'no list')
    await failed.h.rt.flush()
    expect(failed.h.types()).toContain('merge-failed')
    expect(published(f)).toEqual([])
  })

  // Task 5 review R2: a queued turn begins only after the ended turn's reservations are dropped.
  test('a queued message begins after the drop of the ended turn\'s reservations', async () => {
    let release = () => {}
    const ops: string[] = []
    const dep: NonNullable<RuntimeDeps['services']> = {
      publish: async () => [],
      list: async () => [],
      drop: () => (ops.push('drop'), new Promise<void>((r) => (release = () => (ops.push('dropped'), r())))),
    }
    const h = setup({ services: dep })
    await h.rt.say('q', 'casper', [])
    await h.rt.say('next', 'casper', [])
    h.result('casper', 'a')
    await new Promise((r) => setTimeout(r, 20))
    expect(h.events.filter((e) => e.type === 'user')).toHaveLength(1)
    // A message sent while the drop runs is queued behind the one already waiting.
    await Promise.race([h.rt.say('third', 'casper', []), new Promise((r) => setTimeout(r, 20))])
    expect(h.events.filter((e) => e.type === 'user')).toHaveLength(1)
    release()
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'user').map((e) => (e as { text?: string }).text)).toEqual(['q', 'next'])
    expect(ops).toEqual(['drop', 'dropped'])
  })

  // Task 5 review M9: an agent that exits on its own takes its one-Magus services with it.
  test('an agent that exits on its own: its one-Magus services are gone', async () => {
    const s = svc()
    const h = setup({ services: s.dep })
    await h.rt.say('serve it', 'casper', [])
    h.agents.casper.fire({ kind: 'exit', code: 1, signal: null })
    await h.rt.flush()
    expect(s.calls.filter((c) => c.op === 'gone').map((c) => c.magus)).toContain('casper')
  })

  test('ruling S11: a single changer\'s own proposal is committed when its version is published after the vote; the others\' are dropped', async () => {
    const s = svc()
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v, services: s.dep })
    await h.rt.say('serve a counter app', 'all', [])
    expect(h.rt.declareService('casper', WEB)).toEqual({ ok: true, as: 'proposal' })
    expect(h.rt.declareService('melchior', { ...WEB, cwd: 'elsewhere' })).toEqual({ ok: true, as: 'proposal' })
    h.result('casper', 'casper answer')
    // Its answer is given: its answer stage is over.
    expect(h.rt.declareService('casper', { ...WEB, command: 'late' }).ok).toBe(false)
    h.result('melchior', 'm')
    h.result('balthasar', 'b')
    await h.rt.flush()
    expect(published(s)).toEqual([])
    // Ruling S12: the Hub lists the reservation of the single changer's proposals as pending-vote (with its address); only CASPER's.
    // Task 5 review R1: the proposals themselves (kind, path), not only their names.
    expect(s.calls.find((c) => c.op === 'list')).toEqual({ op: 'list', decls: [WEB] })
    for (const id of IDS) h.result(id, VOTE(80))
    await h.rt.flush()
    expect(published(s)).toEqual([{ op: 'publish', decls: [WEB] }])
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([`publish ${v.heads.casper}`])

    const b = svc()
    const v2 = new FakeVersions()
    v2.changers.add('casper')
    const blocked = setup({ versions: v2, services: b.dep })
    await blocked.rt.say('q', 'all', [])
    blocked.rt.declareService('casper', WEB)
    for (const id of IDS) blocked.result(id, 'a')
    await blocked.rt.flush()
    for (const id of IDS) blocked.result(id, VOTE(id === 'balthasar' ? 10 : 80))
    await blocked.rt.flush()
    expect(published(b)).toEqual([])
  })

  test('no merged result: no changer (served instead, update 2026-12-11), a refused one-Magus card, or a stop: nothing is published', async () => {
    const s = svc()
    const none = setup({ versions: new FakeVersions(), services: s.dep })
    await none.rt.say('q', 'all', [])
    none.rt.declareService('casper', WEB)
    for (const id of IDS) none.result(id, 'a')
    await none.rt.flush()
    for (const id of IDS) none.result(id, VOTE(90))
    await none.rt.flush()
    expect(published(s)).toEqual([])

    const c = svc()
    const v = new FakeVersions()
    v.changers.add('melchior')
    const h = setup({ versions: v, services: c.dep })
    await h.rt.say('q', 'all', [])
    h.rt.declareService('melchior', WEB)
    h.result('melchior', 'a')
    h.result('balthasar', 'quota', false)
    h.agents.casper.fire({ kind: 'exit', code: 1, signal: null })
    await h.rt.flush()
    const card = h.events.findLast((e) => e.type === 'approval' && e.tool === 'magi_one_magus')!
    await h.rt.approve([String(card.id)], 'denied')
    await h.rt.flush()
    expect(published(c)).toEqual([])

    const st = svc()
    const stopped = await toMerge({ services: st.dep })
    stopped.h.rt.declareService('casper', WEB)
    await stopped.h.rt.stop()
    expect(published(st)).toEqual([])
    expect(stopped.h.rt.declareService('casper', WEB).ok).toBe(false)
  })

  test('magi_declare_service is refused outside a three-Magi answer and outside the integrator\'s merge', async () => {
    const h = setup({ services: svc().dep })
    await h.rt.flush()
    expect(h.rt.declareService('casper', WEB)).toMatchObject({ ok: false, text: expect.stringMatching(/three-Magi turn/) })
    await h.rt.say('serve it', 'casper', [])
    expect(h.rt.declareService('casper', WEB)).toMatchObject({ ok: false, text: expect.stringMatching(/magi_open_port/) })

    const { h: m } = await toMerge({ services: svc().dep })
    // MELCHIOR answered already and is not the integrator.
    const other = m.rt.declareService('melchior', WEB)
    expect(other).toMatchObject({ ok: false, text: expect.stringContaining('CASPER') })
    m.result('casper', LIST)
    await m.rt.flush()
    // The check: nobody merges now.
    expect(m.rt.declareService('casper', WEB).ok).toBe(false)
  })

  test('without a service dependency the Synthesizer gets no services block', async () => {
    const h = setup({ versions: new FakeVersions() })
    await runAll(h, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    expect(h.synthCalls[0].answersXml).not.toContain('<services>')
  })

  test('existing merged services are listed to the Synthesizer in a turn that merges nothing', async () => {
    const s = svc([{ name: 'api', state: 'running', address: 'http://127.0.0.1:5181/v1' }])
    const h = setup({ versions: new FakeVersions(), services: s.dep })
    await runAll(h, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    expect(h.synthCalls[0].answersXml).toContain('<service name="api" state="running" address="http://127.0.0.1:5181/v1"/>')
    // Nobody declared anything: nothing is served.
    expect(s.calls.filter((c) => c.op === 'serve')).toEqual([])
  })

  // Update 2026-12-11 (spec 2026-12-04-reachable-services): serving with no changes, no dead links.
  test('update 2026-12-11: a no-change three-Magi turn serves the declared services after the answers and before the Synthesizer; the last valid declaration per name wins', async () => {
    const s = svc([{ name: 'web', state: 'starting', reason: 'its port does not answer yet' }])
    const v = new FakeVersions()
    const h = setup({ versions: v, services: s.dep })
    let synthAtServe = -1
    s.onServe = () => void (synthAtServe = h.synthCalls.length)
    await h.rt.say('avviala e dammi il link', 'all', [])
    const ok = { ok: true, as: 'proposal' }
    expect(h.rt.declareService('melchior', { ...WEB, command: 'a' })).toEqual(ok)
    expect(h.rt.declareService('balthasar', { ...WEB, command: 'b' })).toEqual(ok)
    expect(h.rt.declareService('balthasar', { ...WEB, name: 'api', cwd: 'api', command: 'node s.js' })).toEqual(ok)
    expect(h.rt.declareService('melchior', { ...WEB, command: 'c' })).toEqual(ok)
    // CASPER proposes, then says its answer is no service: its proposal is no longer valid.
    expect(h.rt.declareService('casper', { ...WEB, name: 'db', kind: 'tcp', command: 'pg' })).toEqual(ok)
    expect(h.rt.declareNoService('casper')).toEqual(ok)
    for (const id of IDS) h.result(id, `${id} answer`)
    await h.rt.flush()
    expect(s.calls.filter((c) => c.op === 'serve')).toEqual([
      { op: 'serve', decls: [{ ...WEB, name: 'api', cwd: 'api', command: 'node s.js' }, { ...WEB, command: 'c' }] },
    ])
    expect(synthAtServe).toBe(0)
    expect(h.synthCalls[0].answersXml).toContain('<service name="web" state="starting" reason="its port does not answer yet"/>')
    for (const id of IDS) h.result(id, VOTE(90))
    await h.rt.flush()
    // Served once, never published: no version changed.
    expect(s.calls.filter((c) => c.op === 'serve')).toHaveLength(1)
    expect(published(s)).toEqual([])
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
    expect(h.types()).not.toContain('merge-done')
  })

  test('update 2026-12-11: a problem of the serve is said', async () => {
    const s = svc()
    s.serveProblems = ['MAGI could not keep the merged service "web": all 1 service ports (5180-5180) are in use']
    const h = setup({ versions: new FakeVersions(), services: s.dep })
    await h.rt.say('q', 'all', [])
    h.rt.declareService('casper', WEB)
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    expect(s.calls.filter((c) => c.op === 'serve')).toEqual([{ op: 'serve', decls: [WEB] }])
    expect(h.events.some((e) => e.type === 'system' && e.text === s.serveProblems[0])).toBe(true)
  })

  test('update 2026-12-11 (unpublished work): nothing is served when a copy differs from the last published version, though nobody changed a file this turn', async () => {
    const s = svc()
    const v = new FakeVersions()
    v.stranded.add('balthasar')
    const h = setup({ versions: v, services: s.dep })
    await h.rt.say('avviala', 'all', [])
    h.rt.declareService('melchior', WEB)
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    expect(s.calls.filter((c) => c.op === 'serve')).toEqual([])
    expect(h.synthCalls[0].answersXml).toContain('<pending_files magus="BALTHASAR">')
  })

  test('update 2026-12-11: nothing is served when a Magus changed files, when the versions could not be read, or with no declaration', async () => {
    // A single changer: its proposal waits for the vote and the publish (ruling S11).
    const one = svc()
    const v1 = new FakeVersions()
    v1.changers.add('casper')
    const h1 = setup({ versions: v1, services: one.dep })
    await h1.rt.say('q', 'all', [])
    h1.rt.declareService('melchior', WEB)
    for (const id of IDS) h1.result(id, 'a')
    await h1.rt.flush()
    expect(one.calls.filter((c) => c.op === 'serve')).toEqual([])
    // A merge.
    const m = svc()
    const { h: hm } = await toMerge({ services: m.dep })
    hm.result('casper', LIST)
    await hm.rt.flush()
    hm.result('melchior', VOTE(80))
    await hm.rt.flush()
    expect(m.calls.filter((c) => c.op === 'serve')).toEqual([])
    // The snapshots failed: whether a Magus changed files is not known.
    const bad = svc()
    const v2 = new FakeVersions()
    v2.snapshot = async () => {
      throw new Error('git broke')
    }
    const h2 = setup({ versions: v2, services: bad.dep })
    await h2.rt.say('q', 'all', [])
    h2.rt.declareService('casper', WEB)
    for (const id of IDS) h2.result(id, 'a')
    await h2.rt.flush()
    expect(bad.calls.filter((c) => c.op === 'serve')).toEqual([])
  })

  test('one-Magus services go with their agent: the end of a three-Magi turn reports each Magus gone; a one-Magus turn does not', async () => {
    const s = svc()
    const h = setup({ services: s.dep })
    await h.rt.say('serve it', 'casper', [])
    h.result('casper', 'up')
    await h.rt.flush()
    expect(s.calls.filter((c) => c.op === 'gone')).toEqual([])
    await runAll(h, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    expect(s.calls.filter((c) => c.op === 'gone').map((c) => c.magus).sort()).toEqual([...IDS].sort())
  })
})

describe('ruling S12: reservations are dropped when no publish keeps them', () => {
  function drops() {
    const ops: string[] = []
    const dep: NonNullable<RuntimeDeps['services']> = {
      publish: async () => (ops.push('publish'), []),
      list: async (pending) => (ops.push(`list ${pending.map((d) => d.name).join(',')}`), []),
      drop: async () => void ops.push('drop'),
    }
    return { ops, dep }
  }

  test('at the end of every turn, after a failed merge, and at stop', async () => {
    const t = drops()
    const h = setup({ services: t.dep })
    await runAll(h, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    expect(t.ops.at(-1)).toBe('drop')

    const f = drops()
    const failed = await toMerge({ services: f.dep })
    failed.h.result('casper', 'no list')
    await failed.h.rt.flush()
    expect(f.ops.indexOf('drop')).toBeGreaterThanOrEqual(0)
    expect(f.ops.indexOf('drop')).toBeLessThan(f.ops.findIndex((o) => o.startsWith('list')))

    const st = drops()
    const stopped = setup({ services: st.dep })
    await stopped.rt.say('q', 'all', [])
    await stopped.rt.stop()
    expect(st.ops).toContain('drop')
  })

  test('the merge path lists no pending name: only the single changer\'s proposals are pending-vote', async () => {
    const t = drops()
    const { h } = await toMerge({ services: t.dep })
    h.rt.declareService('casper', { name: 'web', kind: 'http', path: '', cwd: '.', command: 'x' })
    h.result('casper', LIST)
    await h.rt.flush()
    h.result('melchior', VOTE(80))
    await h.rt.flush()
    expect(t.ops.filter((o) => o.startsWith('list'))).toEqual(['list '])
    expect(t.ops.indexOf('publish')).toBeLessThan(t.ops.indexOf('list '))
  })
})

describe('defects A1 (runtime)', () => {
  const isNote = (e: Ev) => e.type === 'system' && /instructions sent|could not be resumed/.test(String(e.text))

  test('S-04: "instructions sent as a message" and "could not be resumed" show once per Magus and agent, across restarts', async () => {
    const h = setup()
    await h.rt.flush()
    const first = h.starts.find((s) => s.id === 'casper')!
    first.onInstructionsAsMessage!()
    first.onSessionLost!('gone')
    await h.rt.flush()
    // A restart (a new model): the same notes again say nothing.
    h.cfgs.casper.model = 'sonnet'
    await h.rt.say('q', 'casper', [])
    const second = h.starts.filter((s) => s.id === 'casper').at(-1)!
    expect(second).not.toBe(first)
    second.onInstructionsAsMessage!()
    second.onSessionLost!('gone again')
    await h.rt.flush()
    expect(h.events.filter(isNote)).toEqual([
      { type: 'system', text: 'CASPER instructions sent as a message, less reliable', note: 'instructions-as-message', about: 'casper', kind: 'claude' },
      { type: 'system', text: 'CASPER: the earlier session could not be resumed (gone); this Magus does not remember the previous turns.', note: 'session-lost', about: 'casper', kind: 'claude' },
    ])
  })

  test('S-04: a note already in the stored history (notesShown) is not shown again; another Magus still gets its own', async () => {
    const h = setup({ notesShown: [{ magus: 'casper', kind: 'claude', note: 'instructions-as-message' }] })
    await h.rt.flush()
    h.starts.find((s) => s.id === 'casper')!.onInstructionsAsMessage!()
    h.starts.find((s) => s.id === 'melchior')!.onInstructionsAsMessage!()
    await h.rt.flush()
    expect(h.events.filter(isNote).map((e) => e.text)).toEqual(['MELCHIOR instructions sent as a message, less reliable'])
  })

  test('S-11: a restart that resumes the session gets the last model reported for it; a resumed model line is marked', async () => {
    const h = setup({ lastModels: { melchior: { kind: 'claude', model: 'claude-haiku-stored' } } })
    // fixes3: the session is saved once a prompt went to it.
    await h.rt.say('q0', 'casper', [])
    h.agents.casper.fire({ kind: 'init', sessionId: 'sess-c' })
    h.agents.casper.fire({ kind: 'model', model: 'claude-haiku-4-5' })
    h.agents.casper.fire({ kind: 'result', ok: true, subtype: 'success', text: 'a0', costUsd: 0, contextWindow: null, sessionId: 'sess-c' })
    await h.rt.flush()
    h.cfgs.casper.model = 'sonnet'
    await h.rt.say('q', 'casper', [])
    const second = h.starts.filter((s) => s.id === 'casper').at(-1)!
    expect(second).toMatchObject({ resume: 'sess-c', resumeModel: 'claude-haiku-4-5' })
    h.agents.casper.fire({ kind: 'model', model: 'claude-haiku-4-5', resumed: true })
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'agent' && e.magus === 'casper').at(-1)).toEqual({ type: 'agent', magus: 'casper', kind: 'claude', name: 'Claude Code', model: 'claude-haiku-4-5', resumed: true })
  })

  test('S-11: the stored history gives the last model (hub modelsOf) for a session resumed after a MAGI restart', async () => {
    const h = setup({ sessions: { melchior: 'sess-m' }, lastModels: { melchior: { kind: 'claude', model: 'claude-haiku-stored' } } })
    await h.rt.flush()
    expect(h.starts.find((s) => s.id === 'melchior')).toMatchObject({ resume: 'sess-m', resumeModel: 'claude-haiku-stored' })
    // Another agent kind's model is never claimed.
    const g = setup({ sessions: { melchior: 'sess-m' }, lastModels: { melchior: { kind: 'codex', model: 'gpt-x' } } })
    await g.rt.flush()
    expect(g.starts.find((s) => s.id === 'melchior')!.resumeModel).toBeUndefined()
  })

  test('S-05: a failed start is a start-failed event naming the Magus, at the first start and at a turn start', async () => {
    const throwing: StartAgent = () => {
      throw new Error('adapter not installed')
    }
    const h = setup({ startFor: () => throwing })
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'start-failed')).toEqual(IDS.map((id) => ({ type: 'start-failed', magus: id, text: `${id.toUpperCase()} (claude) could not start: adapter not installed` })))
    expect(h.events.filter((e) => e.type === 'system' && String(e.text).includes('could not start'))).toEqual([])
    await h.rt.say('q', 'casper', [])
    expect(h.events.filter((e) => e.type === 'start-failed' && e.magus === 'casper')).toHaveLength(2)
  })

  test('S-08: a blocked merge names the Magus that abstained (dropped during a check), on merge-blocked and to the Synthesizer', async () => {
    const v = new FakeVersions()
    for (const id of IDS) v.changers.add(id)
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, `${id} answer`)
    await h.rt.flush()
    h.result('melchior', scores({ balthasar: 50, casper: 90 }))
    h.result('balthasar', scores({ melchior: 50, casper: 90 }))
    h.result('casper', scores({ melchior: 60, balthasar: 50 }))
    await h.rt.flush()
    // CASPER merges; MELCHIOR objects every round; BALTHASAR dies during the second check.
    h.result('casper', LIST)
    await h.rt.flush()
    h.result('melchior', VOTE(10))
    h.result('balthasar', VOTE(90))
    await h.rt.flush()
    h.result('casper', LIST)
    await h.rt.flush()
    h.agents.balthasar.fire({ kind: 'exit', code: 1, signal: null })
    h.result('melchior', VOTE(10))
    await h.rt.flush()
    h.result('casper', LIST)
    await h.rt.flush()
    h.result('melchior', VOTE(10))
    await h.rt.flush()
    expect(h.events.find((e) => e.type === 'merge-blocked')).toMatchObject({ objectors: ['melchior'], abstained: ['balthasar'] })
    expect(h.synthCalls[0].answersXml).toContain('BALTHASAR abstained')
  })

  test('S-09: a Magus whose answer failed is not asked to score the versions', async () => {
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    h.result('melchior', 'a')
    h.result('casper', 'c')
    h.result('balthasar', 'boom', false)
    await h.rt.flush()
    expect(h.types()).toContain('merge-start')
    expect(h.agents.balthasar.sent).toHaveLength(1)
    expect(v.calls.filter((c) => c.startsWith('share balthasar'))).toEqual([])
  })

  test('S-10: a throw inside the one-Magus go() says so, resets the deliberation and ends the turn', async () => {
    let thrown = false
    const h = setup({
      services: {
        publish: async () => [],
        list: async () => [],
        drop: () => {
          if (!thrown) {
            thrown = true
            throw new Error('drop boom')
          }
          return Promise.resolve()
        },
      },
    })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    h.result('melchior', VOTE(90))
    h.result('balthasar', 'no credit', false)
    h.agents.casper.fire({ kind: 'exit', code: 1, signal: null })
    await h.rt.flush()
    const c = h.events.findLast((e) => e.type === 'approval' && e.tool === 'magi_one_magus')!
    await h.rt.approve([String(c.id)], 'approved')
    await h.rt.flush()
    expect(h.events.some((e) => e.type === 'system' && String(e.text).includes('drop boom'))).toBe(true)
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
    await h.rt.say('next', 'melchior', [])
    expect(h.types()).not.toContain('queued')
  })

  test('S-12: with a single changer the Synthesizer is told its work is pending the vote, with the bounded file list of its version', async () => {
    const v = new FakeVersions()
    v.changers.add('casper')
    v.diff = async () => 'diff --git a/app/index.html b/app/index.html\n--- /dev/null\n+++ b/app/index.html\n@@ -0,0 +1 @@\n+x'
    const h = setup({ versions: v })
    await runAll(h, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    const input = h.synthCalls[0].answersXml
    expect(input).toContain("Describe CASPER's work as pending the vote, not as absent.")
    expect(input).toContain('<pending_files magus="CASPER">\napp/index.html\n</pending_files>')
  })

  test('S-14: a branch removed after a merge is said so, never "nothing has been merged"', async () => {
    const v = new FakeVersions()
    v.state = { exists: false, top: [] }
    const h = setup({ versions: v, lastMerge: 2, turnNo: 3 })
    await runAll(h, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    const input = h.synthCalls[0].answersXml
    expect(input).toContain('Branch magi/c1 was removed after the merge in turn 2.')
    expect(input).not.toContain('nothing has been merged')
    expect(input).not.toContain('The last merge into it was')
  })

  test('S-21: an integrator that declared during its answer and not again in the merge still gets its service published', async () => {
    const published: ServiceDecl[][] = []
    const dep: NonNullable<RuntimeDeps['services']> = { publish: async (d) => (published.push(d), []), list: async () => [], drop: async () => {} }
    const WEB: ServiceDecl = { name: 'web', kind: 'http', path: '', cwd: '.', command: 'npm start' }
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    const h = setup({ versions: v, services: dep })
    await h.rt.say('Add cases', 'all', [])
    expect(h.rt.declareService('casper', WEB)).toEqual({ ok: true, as: 'proposal' })
    for (const id of IDS) h.result(id, `${id} answer`)
    await h.rt.flush()
    h.result('melchior', scores({ casper: 90 }))
    h.result('balthasar', scores({ melchior: 60, casper: 70 }))
    h.result('casper', scores({ melchior: 50 }))
    await h.rt.flush()
    h.result('casper', LIST)
    await h.rt.flush()
    h.result('melchior', VOTE(80))
    await h.rt.flush()
    expect(published).toEqual([[WEB]])
  })

  test('review part 1 Minor 9 (S-21): an integrator that declares "no service" during the merge drops what it proposed in its answer', async () => {
    const published: ServiceDecl[][] = []
    const dep: NonNullable<RuntimeDeps['services']> = { publish: async (d) => (published.push(d), []), list: async () => [], drop: async () => {} }
    const WEB: ServiceDecl = { name: 'web', kind: 'http', path: '', cwd: '.', command: 'npm start' }
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    const h = setup({ versions: v, services: dep })
    await h.rt.say('Add cases', 'all', [])
    expect(h.rt.declareService('casper', WEB)).toEqual({ ok: true, as: 'proposal' })
    for (const id of IDS) h.result(id, `${id} answer`)
    await h.rt.flush()
    h.result('melchior', scores({ casper: 90 }))
    h.result('balthasar', scores({ melchior: 60, casper: 70 }))
    h.result('casper', scores({ melchior: 50 }))
    await h.rt.flush()
    // casper integrates: "none" from anyone else is refused, from casper it counts.
    expect(h.rt.declareNoService('melchior').ok).toBe(false)
    expect(h.rt.declareNoService('casper')).toEqual({ ok: true, as: 'merge' })
    h.result('casper', LIST)
    await h.rt.flush()
    h.result('melchior', VOTE(80))
    await h.rt.flush()
    expect(published).toEqual([[]])
  })
})

describe('fixes3: resume notes for a Magus with no turns', () => {
  const lostLines = (h: ReturnType<typeof setup>) => h.events.filter((e) => e.type === 'system' && String(e.text).includes('could not be resumed')).map((e) => e.about)

  test('a session is saved only once a prompt was sent in it: a start with no turn saves nothing', async () => {
    const h = setup()
    await h.rt.flush()
    // Every Magus starts when the Conversation opens: its new session id is reported before any turn.
    for (const id of IDS) h.agents[id].fire({ kind: 'init', sessionId: `idle-${id}` })
    await h.rt.flush()
    expect(h.saved).toEqual([])
    // The first prompt in that session saves it (before the turn ends, so a crash mid-turn still resumes it).
    await h.rt.say('q', 'casper', [])
    expect(h.saved).toEqual([['casper', 'idle-casper']])
    // A session reported after the prompt went is saved at once.
    const k = setup()
    await k.rt.say('q', 'melchior', [])
    k.agents.melchior.fire({ kind: 'init', sessionId: 'late' })
    await k.rt.flush()
    expect(k.saved).toEqual([['melchior', 'late']])
  })

  test('a failed resume of a Magus with no turns starts a new session silently; with turns the note stays', async () => {
    const h = setup({ sessions: { casper: 'old-c', melchior: 'old-m' }, withTurns: ['melchior'] })
    await h.rt.flush()
    h.starts.find((s) => s.id === 'casper')!.onSessionLost!('resume failed: Resource not found (code -32002)')
    h.starts.find((s) => s.id === 'melchior')!.onSessionLost!('resume failed: Resource not found (code -32002)')
    await h.rt.flush()
    expect(lostLines(h)).toEqual(['melchior'])
    // Once CASPER had a turn here, a later lost session of its is said.
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'a')
    h.cfgs.casper.model = 'sonnet'
    await h.rt.say('q2', 'casper', [])
    h.starts.filter((s) => s.id === 'casper').at(-1)!.onSessionLost!('gone')
    await h.rt.flush()
    expect(lostLines(h)).toEqual(['melchior', 'casper'])
  })
})

// 2026-12-08: a failure is not a rejection. A negative verdict because a Magus failed or was interrupted says so; a real objection keeps its shape.
describe('a failed verdict is not a rejection', () => {
  test('the integrator fails while merging: failed verdict, failedAt merge, that Magus FAILED (not BLOCKED), no objector', async () => {
    const { h } = await toMerge()
    h.result('casper', 'Credit balance is too low', false)
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'verdict')).toEqual({
      type: 'verdict',
      ok: false,
      objectors: [],
      failed: true,
      failedAt: 'merge',
      failedMagi: ['casper'],
      reasons: { casper: 'CASPER failed or was interrupted while merging.' },
    })
    expect(h.statuses('casper').at(-1)).toBe('failed')
    expect(h.statuses('casper')).not.toContain('blocked')
  })

  test('a merge failure with no Magus to blame (no live changer left) is failed too, with nobody named', async () => {
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    h.agents.melchior.fire({ kind: 'exit', code: 1, signal: null })
    h.agents.casper.fire({ kind: 'exit', code: 1, signal: null })
    h.result('balthasar', scores({ melchior: 50, casper: 50 }))
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: false, objectors: [], failed: true, failedAt: 'merge', failedMagi: [] })
  })

  test('every Magus failed its turn: failed verdict, failedAt turn, all named', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'Credit balance is too low', false)
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: false, objectors: [], failed: true, failedAt: 'turn', failedMagi: IDS })
  })

  test('a real objection keeps its shape: no failed field', async () => {
    const { h } = await toMerge()
    for (let r = 1; r <= 3; r++) {
      h.result('casper', LIST)
      await h.rt.flush()
      h.result('melchior', '{"agreement": 10, "why": "still missing"}')
      await h.rt.flush()
    }
    const v = h.events.findLast((e) => e.type === 'verdict')!
    expect(v).not.toHaveProperty('failed')
    expect(h.statuses('melchior').at(-1)).toBe('blocked')
  })
})

// Spec 2026-12-08-ticket-to-conversation: the linked Ticket's snapshot goes with each Magus's first prompt after the link, as context.
describe('the linked Ticket as context', () => {
  const TICKET = 'MAGI: the requirements of Ticket KAN-31 (Jira)…'
  const texts = (c: Content) => c.map((b) => (b.type === 'text' ? b.text : b.type))

  test('no Ticket: the message goes as before, and nothing is recorded', async () => {
    const h = setup({ ticket: () => null })
    await h.rt.say('Does add work?', 'all', [])
    for (const id of IDS) expect(texts(h.agents[id].sent[0]!)).toEqual(['Does add work?'])
    expect(h.types()).not.toContain('ticket-context')
  })

  test('the first message after the link carries the snapshot once per Magus, before the user words; the next one does not', async () => {
    const h = setup({ ticket: () => TICKET })
    await h.rt.flush()
    expect(IDS.every((id) => h.agents[id].sent.length === 0)).toBe(true)
    await runAll(h, { melchior: '{"agreement":90,"why":"ok"}', balthasar: '{"agreement":90,"why":"ok"}', casper: '{"agreement":90,"why":"ok"}' })
    for (const id of IDS) expect(texts(h.agents[id].sent[0]!)).toEqual([TICKET, 'Does add work?'])
    expect(h.events.filter((e) => e.type === 'ticket-context').map((e) => e.magus)).toEqual(IDS)
    expect(h.events.filter((e) => e.type === 'ticket-context').every((e) => !JSON.stringify(e).includes('KAN-31'))).toBe(true)
    await h.rt.flush()
    expect(h.types()).toContain('turn-end')
    await h.rt.say('And subtract?', 'casper', [])
    expect(texts(h.agents.casper.sent.at(-1)!)).toEqual(['And subtract?'])
  })

  test('a message to one Magus gives it the snapshot alone; the others get it at their own first prompt', async () => {
    const h = setup({ ticket: () => TICKET })
    await h.rt.say('q', 'casper', [])
    expect(texts(h.agents.casper.sent[0]!)).toEqual([TICKET, 'q'])
    h.result('casper', 'a')
    await h.rt.say('all now', 'all', [])
    expect(texts(h.agents.melchior.sent[0]!)).toEqual([TICKET, 'all now'])
    expect(texts(h.agents.balthasar.sent[0]!)).toEqual([TICKET, 'all now'])
    expect(texts(h.agents.casper.sent.at(-1)!)).toEqual(['all now'])
  })

  test('after Confirm update, every Magus gets the updated snapshot again with its next prompt, once', async () => {
    let ticket = TICKET
    const h = setup({ ticket: () => ticket })
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'a')
    await h.rt.flush()
    ticket = 'MAGI: the requirements of Ticket KAN-31 (Jira)… the snapshot updated on Confirm at T'
    h.rt.ticketUpdated()
    await h.rt.say('next', 'casper', [])
    expect(texts(h.agents.casper.sent.at(-1)!)).toEqual([ticket, 'next'])
    h.result('casper', 'b')
    await h.rt.flush()
    await h.rt.say('again', 'casper', [])
    expect(texts(h.agents.casper.sent.at(-1)!)).toEqual(['again'])
  })

  test('a Ticket linked while the Conversation is open is read at the next message', async () => {
    let ticket: string | null = null
    const h = setup({ ticket: () => ticket })
    await h.rt.say('before', 'casper', [])
    h.result('casper', 'a')
    ticket = TICKET
    await h.rt.say('after', 'casper', [])
    expect(texts(h.agents.casper.sent.at(-1)!)).toEqual([TICKET, 'after'])
  })

  test('a Magus whose resumed session already has it (ticketHad) is not given it again; one that starts a fresh session is', async () => {
    const h = setup({ ticket: () => TICKET, ticketHad: ['casper', 'melchior'], sessions: { casper: 'old-c' } })
    await h.rt.say('q', 'all', [])
    expect(texts(h.agents.casper.sent[0]!)).toEqual(['q'])
    // MELCHIOR has no saved session: its new one does not remember the snapshot.
    expect(texts(h.agents.melchior.sent[0]!)).toEqual([TICKET, 'q'])
    expect(texts(h.agents.balthasar.sent[0]!)).toEqual([TICKET, 'q'])
  })

  test('a lost session of a Magus that had it hands the snapshot back to the driver; one that never had it gets nothing there', async () => {
    const h = setup({ ticket: () => TICKET, ticketHad: ['casper'], sessions: { casper: 'old-c', melchior: 'old-m' }, withTurns: ['casper', 'melchior'] })
    await h.rt.flush()
    expect(h.starts.find((s) => s.id === 'casper')!.onSessionLost!('gone')).toBe(TICKET)
    expect(h.starts.find((s) => s.id === 'melchior')!.onSessionLost!('gone')).toBeUndefined()
    // The driver puts it before CASPER's next prompt: the runtime does not add it a second time.
    await h.rt.say('q', 'all', [])
    expect(texts(h.agents.casper.sent[0]!)).toEqual(['q'])
    expect(texts(h.agents.melchior.sent[0]!)).toEqual([TICKET, 'q'])
  })

  test('a resume that fails after the first prompt carrying it was queued does not hand it to the driver a second time', async () => {
    const h = setup({ ticket: () => TICKET, sessions: { casper: 'old-c' }, withTurns: ['casper'] })
    await h.rt.say('q', 'casper', [])
    expect(texts(h.agents.casper.sent[0]!)).toEqual([TICKET, 'q'])
    // The driver resolves the resume after the prompt was queued: the prompt already carries it.
    expect(h.starts.find((s) => s.id === 'casper')!.onSessionLost!('gone')).toBeUndefined()
  })
})

const tick = () => new Promise((r) => setImmediate(r))

describe('a changed Ticket holds the hard steps (spec 2026-12-08-requirements-watcher)', () => {
  const holdOf = (holds: Holds) => ({ held: () => holds.state('c1') !== null, wait: () => holds.wait('c1'), drop: (why: string) => holds.drop('c1', why) })
  const publishes = (v: FakeVersions) => v.calls.filter((c) => c.startsWith('publish'))

  test('a one-Magus publish waits while the notice is pending, says so, and goes on when it is answered', async () => {
    const holds = new Holds()
    holds.set('c1', 'pending')
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v, hold: holdOf(holds) })
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'done')
    await h.rt.flush()
    expect(publishes(v)).toEqual([])
    expect(h.events.some((e) => e.type === 'system' && String(e.text).includes(TICKET_HOLD))).toBe(true)
    expect(h.types()).not.toContain('turn-end')
    holds.set('c1', null)
    await tick()
    await h.rt.flush()
    expect(publishes(v)).toEqual(['publish casper-1'])
    expect(h.types().at(-1)).toBe('turn-end')
  })

  test('a message sent while a publish is held is queued, and say does not wait for the answer', async () => {
    const holds = new Holds()
    holds.set('c1', 'pending')
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v, hold: holdOf(holds) })
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'done')
    await h.rt.flush()
    await h.rt.say('next', 'casper', [])
    expect(h.types()).toContain('queued')
  })

  test('the single changer publish after the vote and the merged publish wait the same way', async () => {
    const holds = new Holds()
    holds.set('c1', 'pending')
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v, hold: holdOf(holds) })
    await runAll(h, { melchior: VOTE(80), balthasar: VOTE(80), casper: VOTE(80) })
    expect(publishes(v)).toEqual([])
    holds.set('c1', null)
    await tick()
    await h.rt.flush()
    expect(publishes(v)).toEqual(['publish casper-3'])

    const holds2 = new Holds()
    holds2.set('c1', 'pending')
    const { h: m, v: v2 } = await toMerge({ hold: holdOf(holds2) })
    m.result('casper', LIST)
    await m.rt.flush()
    m.result('melchior', VOTE(80))
    await m.rt.flush()
    expect(publishes(v2)).toEqual([])
    expect(m.types()).not.toContain('merge-done')
    holds2.set('c1', null)
    await tick()
    await m.rt.flush()
    expect(m.types()).toContain('merge-done')
  })

  test('a held step dropped by Notify is not done: the work stays where it is and the turn ends', async () => {
    const holds = new Holds()
    holds.set('c1', 'pending')
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v, hold: holdOf(holds) })
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'done')
    await h.rt.flush()
    holds.set('c1', 'review')
    holds.drop('c1', 'the Magi review the Ticket change')
    await tick()
    await h.rt.flush()
    expect(publishes(v)).toEqual([])
    expect(h.events.some((e) => e.type === 'system' && String(e.text).includes('the Magi review the Ticket change'))).toBe(true)
    expect(h.types().at(-1)).toBe('turn-end')
  })

  test('a pushing shell command asks with the Ticket reason, in auto mode and with manual always-allow; not held: as before', async () => {
    const holds = new Holds()
    holds.set('c1', 'pending')
    const h = setup({ hold: holdOf(holds), auto: true })
    await h.rt.say('q', 'casper', [])
    h.agents.casper.fire({ kind: 'approval', requestId: 'r1', tool: 'Bash', input: { command: 'git push origin main' } })
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'approval')).toMatchObject({ magus: 'casper', reason: TICKET_HOLD })
    expect(h.agents.casper.answers).toEqual([])

    const m = setup({ hold: holdOf(holds), auto: false })
    await m.rt.say('q', 'casper', [])
    m.agents.casper.fire({ kind: 'approval', requestId: 'r1', tool: 'Bash', input: { command: 'ls' } })
    await m.rt.flush()
    const card = m.events.findLast((e) => e.type === 'approval')!
    await m.rt.approve([String(card.id)], 'approved', undefined, true)
    m.agents.casper.fire({ kind: 'approval', requestId: 'r2', tool: 'Bash', input: { command: 'npm run deploy' } })
    await m.rt.flush()
    expect(m.events.findLast((e) => e.type === 'approval')).toMatchObject({ reason: TICKET_HOLD })
    expect(m.agents.casper.answers.map((a) => a.requestId)).toEqual(['r1'])

    holds.set('c1', null)
    m.agents.casper.fire({ kind: 'approval', requestId: 'r3', tool: 'Bash', input: { command: 'git push origin main' } })
    await m.rt.flush()
    expect(m.agents.casper.answers.map((a) => a.requestId)).toEqual(['r1', 'r3'])
  })
})

describe('the review of a Ticket change (spec 2026-12-08-requirements-watcher)', () => {
  const REVIEW = 'MAGI: Ticket KAN-31 changed in Jira…\n\nDescription:\n- - CSV\n+ - XLSX'
  const texts = (c: Content) => c.map((b) => (b.type === 'text' ? b.text : b.type))

  test('idle: each Magus gets the text at once; their answers are the review: no Synthesizer, no vote, no turn number', async () => {
    const h = setup({ turnNo: 3 })
    await h.rt.flush()
    await h.rt.review(REVIEW)
    for (const id of IDS) expect(texts(h.agents[id].sent.at(-1)!)).toEqual([REVIEW])
    expect(h.events.find((e) => e.type === 'ticket-review')).toMatchObject({ text: REVIEW })
    expect(h.types()).not.toContain('user')
    for (const id of IDS) h.result(id, `${id} review`)
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'reply').map((e) => [e.magus, e.text, e.review])).toEqual(IDS.map((id) => [id, `${id} review`, true]))
    expect(h.synthCalls).toEqual([])
    expect(h.types()).not.toContain('vote-start')
    expect(h.types().at(-1)).toBe('turn-end')
    await runAll(h, { melchior: VOTE(90), balthasar: VOTE(90), casper: VOTE(90) })
    expect(h.synthCalls[0]).toBeTruthy()
    expect(h.events.find((e) => e.type === 'user')).toBeTruthy()
  })

  test('mid-turn: the Magi at work are interrupted and the review comes next, before queued messages; a newer review replaces a queued one', async () => {
    const h = setup()
    await h.rt.say('q', 'casper', [])
    await h.rt.say('queued one', 'all', [])
    await h.rt.review('old review')
    await h.rt.review(REVIEW)
    expect(h.agents.casper.interrupts).toBeGreaterThan(0)
    expect(h.agents.melchior.interrupts).toBe(0)
    h.result('casper', 'cut')
    await h.rt.flush()
    for (const id of IDS) expect(texts(h.agents[id].sent.at(-1)!)).toEqual([REVIEW])
    expect(h.events.filter((e) => e.type === 'ticket-review')).toHaveLength(1)
    for (const id of IDS) h.result(id, 'r')
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'user')).toMatchObject({ text: 'queued one' })
  })

  test('a held step is dropped when the review is asked, so the review is never stuck behind it', async () => {
    const holds = new Holds()
    holds.set('c1', 'review')
    const v = new FakeVersions()
    v.changers.add('casper')
    const h = setup({ versions: v, hold: { held: () => holds.state('c1') !== null, wait: () => holds.wait('c1'), drop: (why: string) => holds.drop('c1', why) } })
    await h.rt.say('q', 'casper', [])
    h.result('casper', 'done')
    await h.rt.flush()
    await h.rt.review(REVIEW)
    await tick()
    await h.rt.flush()
    expect(texts(h.agents.casper.sent.at(-1)!)).toEqual([REVIEW])
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
  })
})

describe('Notify cuts the running turn (spec 2026-12-08-requirements-watcher, "the Magi stop and review")', () => {
  const REVIEW = 'MAGI: Ticket KAN-31 changed in Jira…'
  const texts = (c: Content) => c.map((b) => (b.type === 'text' ? b.text : b.type))

  test('a three-Magi turn cut by Notify has no Synthesizer, vote or merge: the review follows', async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    await h.rt.review(REVIEW)
    for (const id of IDS) h.result(id, 'cut')
    await h.rt.flush()
    expect(h.synthCalls).toEqual([])
    expect(h.types()).not.toContain('vote-start')
    expect(h.types()).not.toContain('synth-start')
    for (const id of IDS) expect(texts(h.agents[id].sent.at(-1)!)).toEqual([REVIEW])
  })

  test('cut during the scores of a merge: no merge round, no Synthesizer', async () => {
    const v = new FakeVersions()
    v.changers.add('melchior')
    v.changers.add('casper')
    const h = setup({ versions: v })
    await h.rt.say('Add cases', 'all', [])
    for (const id of IDS) h.result(id, `${id} answer`)
    await h.rt.flush()
    await h.rt.review(REVIEW)
    for (const id of IDS) h.result(id, 'cut')
    await h.rt.flush()
    expect(h.synthCalls).toEqual([])
    expect(h.types()).not.toContain('merge-scores')
    for (const id of IDS) expect(texts(h.agents[id].sent.at(-1)!)).toEqual([REVIEW])
  })

  test('cut while the Synthesizer runs: no vote after it', async () => {
    let release!: () => void
    const h = setup({ synth: () => new Promise((r) => (release = () => r({ text: 'reply', model: 'm', costUsd: 0 }))) })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'a')
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    const asked = h.rt.review(REVIEW)
    release()
    await asked
    await h.rt.flush()
    expect(h.types()).not.toContain('vote-start')
    for (const id of IDS) expect(texts(h.agents[id].sent.at(-1)!)).toEqual([REVIEW])
  })

  test("the user's own Interrupt keeps today's behaviour: the cut answers still go to the Synthesizer, then the verdict", async () => {
    const h = setup()
    await h.rt.say('q', 'all', [])
    await h.rt.interrupt()
    for (const id of IDS) h.result(id, 'cut')
    await h.rt.flush()
    expect(h.synthCalls).toHaveLength(1)
    expect(h.types()).toContain('verdict')
  })
})

// Spec 2026-12-09-agent-keys-in-page: a key saved from the page reaches the Magus only in its start (its own environment), wins over the
// key file, and is redacted from every stored event like a file key.
describe('agent keys from the page (spec 2026-12-09)', () => {
  test('the page key is the one a Codex Magus starts with (over the file key), and it never reaches an event', async () => {
    const { readKeys } = await import('../src/config.js')
    const dir = mkdtempSync(join(tmpdir(), 'magi-keys-'))
    const FILE = 'sk-proj-FILEKEY0123456789abcd'
    const PAGE = 'sk-proj-PAGEKEY0123456789abcd'
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(dir, 'anthropic.key'), 'k')
    writeFileSync(join(dir, 'openai.key'), FILE)
    const page: Record<string, string> = { codex: PAGE }
    const h = setup({ keys: () => readKeys(dir, [], (id) => page[id] ?? null) })
    await h.rt.flush()
    h.cfgs.casper.kind = 'codex'
    await h.rt.say('q', 'casper', [])
    expect(h.startedBy.at(-1)).toBe('codex')
    expect(h.starts.at(-1)?.apiKey).toBe(PAGE)
    h.agents.casper.fire({ kind: 'say', text: `my key is ${PAGE}` })
    h.agents.casper.fire({ kind: 'tool-use', id: 't1', name: 'Bash', input: { command: `echo ${PAGE}` } })
    h.agents.casper.fire({ kind: 'tool-result', toolUseId: 't1', text: `CODEX_API_KEY=${PAGE}`, ok: true })
    await h.rt.flush()
    expect(JSON.stringify(h.events)).not.toContain(PAGE)
    expect(h.events.find((e) => e.type === 'say')?.text).toBe('my key is [key]')
    rmSync(dir, { recursive: true, force: true })
  })

  test('a Magus with no key at all (page or file) says where to set it: Settings > Agents, or the file', async () => {
    const h = setup({ keys: () => ({ claude: null, codex: null, gemini: null }) })
    await h.rt.say('q', 'casper', [])
    await h.rt.flush()
    const lines = h.events.filter((e) => e.type === 'system' || e.type === 'start-failed').map((e) => String(e.text))
    expect(lines.some((l) => l.includes(`no key: set it on Settings > Agents, or put it in ${join(h.root, 'anthropic.key')}`))).toBe(true)
  })
})

// Spec 2026-12-09-synthesizer-any-agent: the Synthesizer is an agent session; its errors name the agent, a missing cost is said, and a
// three-Magi turn says before it starts when the chosen agent cannot answer (not installed, no key).
describe('the Synthesizer on any agent', () => {
  const synthWith = (r: () => Promise<{ text: string; model: string; costUsd: number | null }>, check?: () => Promise<{ agent: string; why: string } | null>) => {
    const s = (async () => r()) as RuntimeDeps['synth']
    if (check) s.check = check
    return s
  }

  test('a failure shows as today (Synthesizer failed …), naming the agent and the vendor message', async () => {
    const h = setup({ synth: synthWith(() => Promise.reject(new SynthError('Codex', 'Turn ended: error · 401 Incorrect API key provided'))) })
    await h.rt.say('q', 'all', [])
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    expect(h.events.filter((e) => e.type === 'system').map((e) => e.text)).toContain('Synthesizer failed (Codex): Turn ended: error · 401 Incorrect API key provided')
  })

  test('the cost when the agent reports one; "Synthesizer cost not available" when it does not', async () => {
    const costed = setup({ synth: synthWith(async () => ({ text: 'r', model: 'haiku', costUsd: 0.004 })) })
    await costed.rt.say('q', 'all', [])
    for (const id of IDS) costed.result(id, 'a')
    await costed.rt.flush()
    expect(costed.events.find((e) => e.type === 'synth')).toMatchObject({ cost: 0.004 })
    expect(costed.events.some((e) => e.type === 'system' && e.text === 'Synthesizer cost not available')).toBe(false)

    const free = setup({ synth: synthWith(async () => ({ text: 'r', model: 'gpt-5.5', costUsd: null })) })
    await free.rt.say('q', 'all', [])
    for (const id of IDS) free.result(id, 'a')
    await free.rt.flush()
    expect(free.events.find((e) => e.type === 'synth')).toMatchObject({ cost: 0 })
    const t = free.types()
    expect(free.events.some((e) => e.type === 'system' && e.text === 'Synthesizer cost not available')).toBe(true)
    expect(t.indexOf('synth')).toBeLessThan(free.events.findIndex((e) => e.text === 'Synthesizer cost not available'))
  })

  test('pre-turn check: a three-Magi turn says, before the Magi start, that the Synthesizer cannot answer and why; a one-Magus turn does not ask', async () => {
    const checks: number[] = []
    const h = setup({ synth: synthWith(async () => ({ text: 'r', model: 'm', costUsd: 0 }), async () => (checks.push(1), { agent: 'Gemini CLI', why: 'no key: set it on Settings > Agents, or put it in /k/gemini.key' })) })
    await h.rt.say('q', 'all', [])
    await h.rt.flush()
    const i = h.events.findIndex((e) => e.type === 'system' && String(e.text).startsWith('Synthesizer (Gemini CLI) cannot answer'))
    expect(i).toBeGreaterThan(-1)
    expect(h.events[i]!.text).toBe('Synthesizer (Gemini CLI) cannot answer: no key: set it on Settings > Agents, or put it in /k/gemini.key. Choose another agent on Settings > Magi, or set its key on Settings > Agents.')
    expect(i).toBeLessThan(h.events.findIndex((e) => e.type === 'status' && e.status === 'working'))
    expect(checks).toHaveLength(1)
    await h.rt.say('q2', 'casper', [])
    for (const id of IDS) h.result(id, 'a')
    await h.rt.flush()
    expect(checks).toHaveLength(1)
  })

  test('pre-turn check: nothing is said when the Synthesizer can answer', async () => {
    const h = setup({ synth: synthWith(async () => ({ text: 'r', model: 'm', costUsd: 0 }), async () => null) })
    await h.rt.say('q', 'all', [])
    await h.rt.flush()
    expect(h.events.some((e) => e.type === 'system' && String(e.text).includes('cannot answer'))).toBe(false)
  })
})

describe('update 2026-12-19: retry merge', () => {
  /** A turn that ended FAILED because the integrator (casper) failed while merging; the Synthesizer ran once. */
  async function failedMerge() {
    const { h, v } = await toMerge()
    h.result('casper', 'Credit balance is too low', false)
    await h.rt.flush()
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
    return { h, v }
  }

  test('reruns only the merge and the publish: no new turn, no scoring, no Synthesizer, no vote', async () => {
    const { h, v } = await failedMerge()
    const before = h.events.length
    const startsBefore = h.starts.length
    const balthasarSent = h.agents.balthasar.sent.length
    expect(await h.rt.retryMerge('Add cases', 'casper')).toEqual({ ok: true })
    await h.rt.flush()
    // A turn's end stops the Magi; the changers resume their sessions, balthasar (no changes) is not started. Only the integrator is asked.
    expect(h.starts.slice(startsBefore).map((s) => s.id).sort()).toEqual(['casper', 'melchior'])
    expect(h.agents.casper.sent).toHaveLength(1)
    expect(h.agents.melchior.sent).toHaveLength(0)
    expect(lastText(h.agents.casper)).toContain('Add cases')
    h.result('casper', LIST)
    await h.rt.flush()
    // The checker (melchior, the other changer) checks the merged version; balthasar did not change files and is not asked.
    expect(h.agents.melchior.sent).toHaveLength(1)
    expect(h.agents.balthasar.sent).toHaveLength(balthasarSent)
    h.result('melchior', VOTE(90))
    await h.rt.flush()
    const added = h.events.slice(before).map((e) => e.type)
    expect(added).toContain('merge-retry')
    expect(added).toContain('merge-round')
    expect(added).toContain('merge-done')
    expect(added).not.toContain('user')
    expect(added).not.toContain('merge-scores')
    expect(added).not.toContain('synth-start')
    expect(added).not.toContain('vote-start')
    expect(h.synthCalls).toHaveLength(1)
    expect(v.calls.filter((c) => c.startsWith('publish'))).toHaveLength(1)
    expect(h.events.slice(before).find((e) => e.type === 'merge-retry')).toEqual({ type: 'merge-retry', changers: ['melchior', 'casper'], integrator: 'casper' })
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: true, retried: true, objectors: [] })
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
    // Services restart after the publish and the turn number does not move: the next message is turn 2.
    await h.rt.say('next', 'all', [])
    expect(h.events.findLast((e) => e.type === 'user')).toMatchObject({ text: 'next' })
  })

  test('without a preferred integrator the first live changer merges', async () => {
    const { h } = await failedMerge()
    await h.rt.retryMerge('Add cases')
    await h.rt.flush()
    expect(h.events.findLast((e) => e.type === 'merge-retry')).toMatchObject({ integrator: 'melchior' })
  })

  test('fails again: the same FAILED verdict, no Synthesizer call, and it can be retried again', async () => {
    const { h, v } = await failedMerge()
    await h.rt.retryMerge('Add cases', 'casper')
    h.result('casper', 'Credit balance is too low', false)
    await h.rt.flush()
    const tail = h.events.slice(h.events.findLastIndex((e) => e.type === 'merge-retry'))
    expect(tail.find((e) => e.type === 'merge-failed')).toMatchObject({ text: 'CASPER failed or was interrupted while merging.' })
    expect(tail.find((e) => e.type === 'verdict')).toEqual({ type: 'verdict', ok: false, objectors: [], failed: true, failedAt: 'merge', failedMagi: ['casper'], reasons: { casper: 'CASPER failed or was interrupted while merging.' } })
    expect(h.synthCalls).toHaveLength(1)
    expect(v.calls.filter((c) => c.startsWith('publish'))).toEqual([])
    expect(h.events.at(-1)).toEqual({ type: 'turn-end' })
    expect(await h.rt.retryMerge('Add cases', 'casper')).toEqual({ ok: true })
  })

  test('three rounds of objections end blocked with no Synthesizer call', async () => {
    const { h } = await failedMerge()
    await h.rt.retryMerge('Add cases', 'casper')
    for (let r = 1; r <= 3; r++) {
      h.result('casper', LIST)
      await h.rt.flush()
      h.result('melchior', '{"agreement": 10, "why": "still missing"}')
      await h.rt.flush()
    }
    expect(h.events.findLast((e) => e.type === 'merge-blocked')).toMatchObject({ objectors: ['melchior'] })
    expect(h.events.findLast((e) => e.type === 'verdict')).toMatchObject({ ok: false, objectors: ['melchior'] })
    expect(h.synthCalls).toHaveLength(1)
  })

  test('refused with a reason, and nothing emitted: while running, without versions, with fewer than two changers', async () => {
    const running = await toMerge()
    const n = running.h.events.length
    expect(await running.h.rt.retryMerge('q')).toMatchObject({ ok: false, reason: expect.stringContaining('running') })
    expect(running.h.events.length).toBe(n)

    const none = setup()
    await none.rt.flush()
    expect(await none.rt.retryMerge('q')).toMatchObject({ ok: false, reason: expect.stringContaining('no versions') })

    const { h, v } = await failedMerge()
    v.changers.delete('melchior')
    const m = h.events.length
    expect(await h.rt.retryMerge('Add cases')).toMatchObject({ ok: false, reason: expect.stringContaining('two Magi') })
    expect(h.events.slice(m).filter((e) => e.type !== 'system' && e.type !== 'status')).toEqual([])
    // A refusal leaves the Conversation free: a message starts at once.
    await h.rt.say('next', 'all', [])
    expect(h.events.findLast((e) => e.type === 'user')).toMatchObject({ text: 'next' })
  })

  test('a message sent while the merge reruns waits for it', async () => {
    const { h } = await failedMerge()
    await h.rt.retryMerge('Add cases', 'casper')
    await h.rt.say('later', 'all', [])
    expect(h.events.findLast((e) => e.type === 'queued')).toMatchObject({ text: 'later' })
  })
})
