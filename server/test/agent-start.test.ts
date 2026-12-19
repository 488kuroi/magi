import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { runAcp } from '../src/agents/acp/driver.js'
import { DIALECTS } from '../src/agents/acp/dialects.js'
import { MAGI_ENTRIES, type MagiEntry } from '../src/agents/catalog.js'
import { isolationFor, renderInstructions, writeAgentFiles } from '../src/agents/files.js'
import { directLauncher, sudoLauncher } from '../src/agents/launch.js'
import { buildAcpStart, buildSynthStart, liveAgents, reaping, refusal, startFor, startSynth, type StartDeps } from '../src/agents/start.js'
import type { Agent, AgentEvent, AgentStart, MagusId } from '../src/agents/types.js'
import type { Launcher } from '../src/agents/launch.js'
import type { InstalledAgent } from '../src/store/agents.js'

const entry = (id: string): MagiEntry => MAGI_ENTRIES.find((e) => e.id === id)!
const KEY = 'sk-ant-api03-TEST-NOT-A-REAL-KEY-0123456789abcdef'
const installed = (id: string, over: Partial<InstalledAgent> = {}): InstalledAgent => ({
  id, version: '1.0.0', source: 'registry', status: 'installed', command: `/data/agents/${id}/1.0.0/node_modules/.bin/${id}-acp`, args: ['--acp'],
  keyFile: entry(id)?.keyFile ?? `${id}.key`, keyEnv: entry(id)?.keyEnv ?? 'SOME_KEY', models: null, ...over,
})
const start = (over: Partial<AgentStart> = {}): AgentStart => ({
  id: 'casper', kind: 'claude', cwd: mkdtempSync(join(tmpdir(), 'magi-start-wt-')), configDir: '/c/cfg-casper', instructions: 'MAGI RULES FOR CASPER',
  model: 'haiku', budgetUsd: '0.30', apiKey: KEY, mcp: { url: 'http://127.0.0.1:5175/mcp', token: 'tok-SECRET-456', allowed: [] }, ...over,
})
const deps = (id: string, over: Partial<StartDeps> = {}): StartDeps => ({ entry: entry(id) ?? null, installed: installed(id), launcher: directLauncher, ...over })
const PARENT = { PATH: '/bin', HOME: '/h', USER: 'u', LANG: 'C', SECRET_X: 'x', ANTHROPIC_API_KEY: 'sk-parent', CLAUDE_CODE_OAUTH_TOKEN: 'oauth', OPENAI_API_KEY: 'sk-parent-openai', MAGI_MASTER_KEY: 'mk', MAGI_INITIAL_PASSWORD: 'initial-pw-value' }

describe('buildAcpStart: the spawn', () => {
  test('the command and args are the installed ones; the key is only in the env, under the entry keyEnv, never in argv', () => {
    const a = buildAcpStart(start(), deps('claude'), PARENT)
    expect(a.spawn.cmd).toBe(installed('claude').command)
    expect(a.spawn.args).toEqual(['--acp'])
    expect(a.spawn.env.ANTHROPIC_API_KEY).toBe(KEY)
    expect(JSON.stringify(a.spawn.args)).not.toContain(KEY)
    const c = buildAcpStart(start({ kind: 'codex', model: '' }), deps('codex'), PARENT)
    expect(c.spawn.env.CODEX_API_KEY).toBe(KEY)
    expect(c.spawn.env).not.toHaveProperty('OPENAI_API_KEY')
  })

  test('an agent without a MAGI entry: the key goes under the installed keyEnv', () => {
    const a = buildAcpStart(start({ kind: 'kimi-code' }), { entry: null, installed: installed('kimi-code', { keyEnv: 'KIMI_API_KEY' }), launcher: directLauncher }, PARENT)
    expect(a.spawn.env.KIMI_API_KEY).toBe(KEY)
  })

  test('env: the PASS host variables only, plus the key and the isolation; nothing else of the parent', () => {
    const a = buildAcpStart(start(), deps('claude'), PARENT)
    expect(a.spawn.env.PATH).toBe('/bin')
    expect(a.spawn.env.HOME).toBe('/h')
    for (const k of ['SECRET_X', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'MAGI_MASTER_KEY', 'MAGI_INITIAL_PASSWORD']) expect(a.spawn.env).not.toHaveProperty(k)
    expect(JSON.stringify(a.spawn)).not.toContain('sk-parent')
    const allowed = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM', 'ANTHROPIC_API_KEY', ...Object.keys(isolationFor('claude', '/c', '/w', 'casper').env),
      'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']
    for (const k of Object.keys(a.spawn.env)) expect(allowed).toContain(k)
  })

  test("git works for the agent in its clone: safe.directory names exactly that clone (MAGI made it, the Magus runs git there), never '*'", () => {
    for (const id of ['claude', 'codex', 'gemini']) {
      const s = start({ kind: id })
      const a = buildAcpStart(s, deps(id), PARENT)
      expect(a.spawn.env.GIT_CONFIG_COUNT).toBe('1')
      expect(a.spawn.env.GIT_CONFIG_KEY_0).toBe('safe.directory')
      expect(a.spawn.env.GIT_CONFIG_VALUE_0).toBe(s.cwd)
    }
  })

  test("claude: CLAUDE_CONFIG_DIR is the Magus's config folder, and CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD is set", () => {
    const a = buildAcpStart(start(), deps('claude'), PARENT)
    expect(a.spawn.env.CLAUDE_CONFIG_DIR).toBe('/c/cfg-casper')
    expect(a.spawn.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD).toBe('1')
  })

  test("codex: CODEX_HOME is the Magus's config folder", () => {
    const a = buildAcpStart(start({ kind: 'codex' }), deps('codex'), { ...PARENT, CODEX_HOME: '/h/.codex' })
    expect(a.spawn.env.CODEX_HOME).toBe('/c/cfg-casper')
  })

  test("gemini: GEMINI_CLI_HOME is the Magus's config folder; its system settings are that Magus's root-owned file under /etc/magi/gemini", () => {
    for (const id of ['melchior', 'balthasar', 'casper'] as const) {
      const a = buildAcpStart(start({ id, kind: 'gemini', configDir: `/c/cfg-${id}` }), deps('gemini'), PARENT)
      expect(a.spawn.env.GEMINI_CLI_HOME).toBe(`/c/cfg-${id}`)
      expect(a.spawn.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe(`/etc/magi/gemini/${id}/system-settings.json`)
    }
  })

  test('gemini is told exactly its two upload folders at launch (--include-directories); the others get no flag', () => {
    const dirs = ['/data/uploads/c1/shared', '/data/uploads/c1/casper']
    const g = buildAcpStart(start({ kind: 'gemini', readDirs: dirs }), deps('gemini'), PARENT)
    expect(g.spawn.args).toEqual(['--acp', '--include-directories', dirs[0], '--include-directories', dirs[1]])
    // No folders: no flag.
    expect(buildAcpStart(start({ kind: 'gemini' }), deps('gemini'), PARENT).spawn.args).toEqual(['--acp'])
    // A comma would split the path (Gemini reads the flag comma-separated): such a folder is not declared.
    expect(buildAcpStart(start({ kind: 'gemini', readDirs: ['/d/a,b', dirs[1]] }), deps('gemini'), PARENT).spawn.args).toEqual(['--acp', '--include-directories', dirs[1]])
    // Claude gets them in session/new (additionalDirectories, the driver); Codex advertises no such field; neither gets a flag.
    for (const id of ['claude', 'codex']) expect(buildAcpStart(start({ kind: id, readDirs: dirs }), deps(id), PARENT).spawn.args).toEqual(['--acp'])
  })

  test('the /mcp token is in no argv and no env: only in session/new (the driver)', () => {
    for (const id of ['claude', 'codex']) {
      const a = buildAcpStart(start({ kind: id }), deps(id), PARENT)
      expect(JSON.stringify(a.spawn)).not.toContain('tok-SECRET-456')
      expect(a.mcp?.token).toBe('tok-SECRET-456')
    }
  })

  test('no approvals-off flag: MAGI adds nothing to the installed args; claude sessionMeta keeps bypassPermissions off', () => {
    const a = buildAcpStart(start(), deps('claude'), PARENT)
    expect(a.spawn.args.join(' ')).not.toMatch(/yolo|bypass|dangerously|approval|--max-budget-usd/)
    expect(a.sessionMeta).toEqual(entry('claude').sessionMeta)
    expect(JSON.stringify(a.sessionMeta)).toContain('"allowDangerouslySkipPermissions":false')
    expect(buildAcpStart(start({ kind: 'codex' }), deps('codex'), PARENT).sessionMeta).toBeUndefined()
  })

  test('the dialect is the entry one; an agent without an entry is generic', () => {
    expect(buildAcpStart(start(), deps('claude'), PARENT).dialect).toBe(DIALECTS.claude)
    expect(buildAcpStart(start({ kind: 'codex' }), deps('codex'), PARENT).dialect).toBe(DIALECTS.codex)
    expect(buildAcpStart(start({ kind: 'kimi-code' }), { entry: null, installed: installed('kimi-code'), launcher: directLauncher }, PARENT).dialect).toBe(DIALECTS.generic)
  })
})

describe('buildAcpStart: the launcher', () => {
  test('buildAcpStart wraps the spawn for the Magus\'s user', () => {
    for (const id of ['melchior', 'balthasar', 'casper'] as const) {
      const a = buildAcpStart(start({ id }), deps('claude', { launcher: sudoLauncher() }), PARENT)
      expect(a.spawn.cmd).toBe('sudo')
      expect(a.spawn.args.slice(0, 3)).toEqual(['-n', '-u', id])
      expect(a.spawn.args.slice(4)).toEqual(['/usr/local/bin/magi-launch', installed('claude').command, '--acp'])
      expect(a.spawn.args[3]).toBe('--preserve-env=' + Object.keys(a.spawn.env).sort().join(','))
      expect(a.spawn.env.ANTHROPIC_API_KEY).toBe(KEY)
      expect(JSON.stringify(a.spawn.args)).not.toContain(KEY)
    }
  })
})

describe('buildAcpStart: instructions', () => {
  test('an entry with a native route: the instructions go as systemPrompt only (the driver falls back to a message itself)', () => {
    const a = buildAcpStart(start(), deps('claude'), PARENT)
    expect(a.systemPrompt).toBe('MAGI RULES FOR CASPER')
    expect(a.instructionsAsMessage).toBeUndefined()
  })

  test("the worktree's project file follows MAGI's rules under ## Project instructions", () => {
    const s = start()
    writeFileSync(join(s.cwd, 'CLAUDE.md'), 'PROJECT RULES')
    const a = buildAcpStart(s, deps('claude'), PARENT)
    expect(a.systemPrompt).toBe('MAGI RULES FOR CASPER\n\n## Project instructions\n\nPROJECT RULES')
    const c = start({ kind: 'codex' })
    writeFileSync(join(c.cwd, 'AGENTS.md'), 'CODEX PROJECT')
    writeFileSync(join(c.cwd, 'CLAUDE.md'), 'NOT FOR CODEX')
    // Codex reads the worktree's AGENTS.md itself (research/2026-11-19-agent-isolation.md): MAGI does not append it again.
    expect(buildAcpStart(c, deps('codex'), PARENT).systemPrompt).toBe('MAGI RULES FOR CASPER')
  })

  test('gemini projectFile matches the research note', () => {
    // research/2026-12-02-gemini-project-file.md records, from Gemini's packaged source, whether its ACP mode loads the cwd's GEMINI.md itself.
    const note = readFileSync(join(import.meta.dirname, '..', '..', 'research', '2026-12-02-gemini-project-file.md'), 'utf8')
    const m = /^Gemini `projectFile`: `(null|GEMINI\.md)`/m.exec(note)
    expect(m, 'the note states the projectFile').not.toBeNull()
    const expected = m![1] === 'null' ? null : 'GEMINI.md'
    expect(entry('gemini').projectFile).toBe(expected)
    const g = start({ kind: 'gemini', configDir: mkdtempSync(join(tmpdir(), 'magi-start-cfg-')) })
    mkdirSync(join(g.configDir, '.gemini'))
    writeFileSync(join(g.configDir, '.gemini', 'GEMINI.md'), 'MAGI RULES FOR CASPER')
    writeFileSync(join(g.cwd, 'GEMINI.md'), 'GEMINI PROJECT')
    // S-03: MAGI's rules reach Gemini in its own GEMINI.md; the ACP start carries no rules, and no project text either.
    const a = buildAcpStart(g, deps('gemini'), PARENT)
    expect(a.systemPrompt).toBeUndefined()
    expect(a.instructionsAsMessage).toBeUndefined()
  })

  test("S-03: the instructions reach Gemini once: in .gemini/GEMINI.md under GEMINI_CLI_HOME (its system-instructions channel), not in the ACP start", () => {
    const s = start({ kind: 'gemini', configDir: mkdtempSync(join(tmpdir(), 'magi-start-cfg-')) })
    writeAgentFiles('gemini', s.configDir, { general: 'MAGI GENERAL G1', role: 'MAGI ROLE R1', advanced: '' }, { mcp: { url: 'http://127.0.0.1:5175/mcp', token: 'tok' }, dataDir: '/d', worktree: s.cwd })
    const a = buildAcpStart(s, deps('gemini'), PARENT)
    expect(a.systemPrompt).toBeUndefined()
    expect(a.instructionsAsMessage).toBeUndefined()
    expect(a.spawn.env.GEMINI_CLI_HOME).toBe(s.configDir)
    expect(readFileSync(join(s.configDir, '.gemini', 'GEMINI.md'), 'utf8')).toBe(renderInstructions('MAGI GENERAL G1', 'MAGI ROLE R1'))
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]))
    expect(walk(s.configDir).filter((f) => /MAGI ROLE R1/.test(readFileSync(f, 'utf8')))).toEqual([join(s.configDir, '.gemini', 'GEMINI.md')])
  })

  test('review part 1 Minor 6 (S-03): no rules file in GEMINI_CLI_HOME (missing, empty, a link or a folder): the rules go as the first message', () => {
    for (const plant of [
      (_g: string) => {},
      (g: string) => writeFileSync(join(g, 'GEMINI.md'), ''),
      (g: string) => symlinkSync(join(tmpdir(), 'nowhere-magi'), join(g, 'GEMINI.md')),
      (g: string) => mkdirSync(join(g, 'GEMINI.md')),
    ]) {
      const s = start({ kind: 'gemini', configDir: mkdtempSync(join(tmpdir(), 'magi-start-cfg-')) })
      mkdirSync(join(s.configDir, '.gemini'))
      plant(join(s.configDir, '.gemini'))
      const a = buildAcpStart(s, deps('gemini'), PARENT)
      expect(a.systemPrompt).toBeUndefined()
      expect(a.instructionsAsMessage).toBe('MAGI RULES FOR CASPER')
    }
  })

  test('I5: the instructions reach Codex once: in the ACP start (systemPrompt), not also in a file in CODEX_HOME', () => {
    const s = start({ kind: 'codex', configDir: mkdtempSync(join(tmpdir(), 'magi-start-cfg-')) })
    writeAgentFiles('codex', s.configDir, { general: 'G', role: 'R', advanced: '' }, { mcp: { url: 'http://127.0.0.1:5175/mcp', token: 'tok' }, dataDir: '/d', worktree: s.cwd })
    const a = buildAcpStart(s, deps('codex'), PARENT)
    expect(a.systemPrompt).toBe('MAGI RULES FOR CASPER')
    expect(a.instructionsAsMessage).toBeUndefined()
    expect(a.spawn.env.CODEX_HOME).toBe(s.configDir)
    expect(existsSync(join(s.configDir, 'AGENTS.md'))).toBe(false)
  })

  test('a project file that is a symlink or a folder is not read (it could point outside the worktree)', () => {
    const s = start()
    const outside = join(mkdtempSync(join(tmpdir(), 'magi-outside-')), 'personal.md')
    writeFileSync(outside, 'PERSONAL-LEAK')
    symlinkSync(outside, join(s.cwd, 'CLAUDE.md'))
    expect(buildAcpStart(s, deps('claude'), PARENT).systemPrompt).toBe('MAGI RULES FOR CASPER')
    const c = start({ kind: 'codex' })
    mkdirSync(join(c.cwd, 'AGENTS.md'))
    expect(buildAcpStart(c, deps('codex'), PARENT).systemPrompt).toBe('MAGI RULES FOR CASPER')
  })

  test('native null, or no MAGI entry: instructionsAsMessage = the rendered instructions, and no systemPrompt', () => {
    const noNative: MagiEntry = { ...entry('codex'), id: 'odd', native: null, projectFile: null }
    const a = buildAcpStart(start({ kind: 'odd' }), { entry: noNative, installed: installed('odd'), launcher: directLauncher }, PARENT)
    expect(a.instructionsAsMessage).toBe('MAGI RULES FOR CASPER')
    expect(a.systemPrompt).toBeUndefined()
    const b = buildAcpStart(start({ kind: 'kimi-code' }), { entry: null, installed: installed('kimi-code'), launcher: directLauncher }, PARENT)
    expect(b.instructionsAsMessage).toBe('MAGI RULES FOR CASPER')
    expect(b.systemPrompt).toBeUndefined()
  })

  test('onInstructionsAsMessage given by the runtime is passed to the driver', () => {
    const cb = () => {}
    expect(buildAcpStart(start({ onInstructionsAsMessage: cb }), deps('claude'), PARENT).onInstructionsAsMessage).toBe(cb)
  })
})

describe('buildAcpStart: options', () => {
  test('codex: askMode is the required ACP mode agent-full-access (decision A, 2026-12-09), never a config option', () => {
    const a = buildAcpStart(start({ kind: 'codex', model: 'gpt-5.4-mini' }), deps('codex'), PARENT)
    expect(a.mode).toEqual({ modeId: 'agent-full-access', label: 'full-access' })
    expect(a.options).toEqual([{ category: 'model', value: 'gpt-5.4-mini' }])
  })

  test('an empty model sends nothing; claude and gemini (askMode null) get no mode', () => {
    expect(buildAcpStart(start({ model: '' }), deps('claude'), PARENT).options).toEqual([])
    expect(buildAcpStart(start({ model: '  ' }), deps('claude'), PARENT).options).toEqual([])
    expect(buildAcpStart(start(), deps('claude'), PARENT).mode).toBeUndefined()
    expect(buildAcpStart(start({ kind: 'gemini' }), deps('gemini'), PARENT).mode).toBeUndefined()
  })

  test("Claude model values are the agent's short names; a saved legacy id claude-<family>-… is sent as <family>", () => {
    const value = (model: string, id = 'claude') => buildAcpStart(start({ kind: id, model }), deps(id), PARENT).options[0]?.value
    expect(value('haiku')).toBe('haiku')
    expect(value('default')).toBe('default')
    expect(value('claude-haiku-5-5')).toBe('haiku')
    expect(value('claude-sonnet-5-5')).toBe('sonnet')
    expect(value('claude-opus-4-1-20250805')).toBe('opus')
    // Only for Claude: another agent's model is sent as saved.
    expect(value('claude-haiku-5-5', 'codex')).toBe('claude-haiku-5-5')
  })
})

describe('startFor: what the start refuses', () => {
  const s = () => start()
  test('an agent that is not installed (no record, or recorded only for Docker)', () => {
    expect(() => startFor('claude', deps('claude', { installed: null }))(s())).toThrow(/^adapter not installed: press Install on the Agents page$/)
    expect(() => startFor('claude', deps('claude', { installed: installed('claude', { status: 'to install in Docker' }) }))(s())).toThrow(
      /^adapter not installed: press Install on the Agents page$/,
    )
  })

  test('gemini and a custom agent are startable once installed (no DOCKER_ONLY)', () => {
    expect(refusal(deps('gemini'))).toBeNull()
    expect(refusal({ entry: null, installed: installed('my-agent', { source: 'custom' }) })).toBeNull()
    expect(refusal({ entry: null, installed: installed('kimi-code') })).toBeNull()
    expect(buildAcpStart({ ...s(), kind: 'gemini' }, deps('gemini'), PARENT).spawn.cmd).toBe(installed('gemini').command)
  })

  test('S-41: an installed custom agent whose command is outside its folder is refused at start (re-checked, not only at save)', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'magi-s41-'))
    mkdirSync(join(dataDir, 'agents', 'my-agent'), { recursive: true })
    const outside = installed('my-agent', { source: 'custom', command: '/usr/bin/env' })
    expect(refusal({ entry: null, installed: outside, dataDir })).toMatch(/^command must be inside the agent's folder /)
    expect(() => startFor('my-agent', { entry: null, installed: outside, launcher: directLauncher, dataDir })({ ...s(), kind: 'my-agent' })).toThrow(/command must be inside/)
    const inside = installed('my-agent', { source: 'custom', command: join(dataDir, 'agents', 'my-agent', 'run') })
    expect(refusal({ entry: null, installed: inside, dataDir })).toBeNull()
    // A registry agent is not checked by this rule.
    expect(refusal({ entry: null, installed: installed('kimi-code', { command: '/usr/bin/env' }), dataDir })).toBeNull()
  })

  test('the refusal comes before anything is spawned (no process for a refused agent)', () => {
    // A command that would fail loudly if spawned: the refusal throws synchronously instead.
    const d = deps('gemini', { installed: null })
    expect(() => startFor('gemini', d)({ ...s(), kind: 'gemini' })).toThrow(/^adapter not installed/)
  })
})

describe('runAcp: the child process behind a Magus (ported from the old drivers)', () => {
  const acp = (spawn: { cmd: string; args: string[]; env: Record<string, string> }, over: Partial<AgentStart> = {}) =>
    ({ ...buildAcpStart({ ...start(), cwd: process.cwd(), ...over }, deps('claude'), {}), spawn, initTimeoutMs: 2000 })
  const node = (code: string) => ({ cmd: process.execPath, args: ['-e', code], env: { PATH: process.env.PATH ?? '' } })

  test('a command that cannot start reports exit, is not alive, logs a process error, and stop resolves', async () => {
    const logs: string[] = []
    const a = runAcp(acp({ cmd: 'magi-no-such-binary', args: [], env: {} }), { log: (t) => logs.push(t), stderr: () => {} })
    const exits: unknown[] = []
    a.on((e) => e.kind === 'exit' && exits.push(e))
    await new Promise((r) => setTimeout(r, 200))
    expect(exits).toHaveLength(1)
    expect(a.alive()).toBe(false)
    expect(logs.some((l) => l.includes('process error'))).toBe(true)
    await a.stop()
  })

  test('a child that closes its stdin does not crash MAGI when written to', async () => {
    const a = runAcp(acp(node('process.stdin.destroy(); setTimeout(() => {}, 300)')), { log: () => {}, stderr: () => {} })
    await new Promise((r) => setTimeout(r, 150))
    for (let i = 0; i < 20; i++) a.send([{ type: 'text', text: 'x'.repeat(1 << 20) }])
    await a.stop()
    expect(a.alive()).toBe(false)
  })

  test('an exit mid-turn emits exit', async () => {
    const code = `
      const rl = require('node:readline').createInterface({ input: process.stdin })
      rl.on('line', (l) => {
        const m = JSON.parse(l)
        if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { systemPrompt: {} } } } }))
        if (m.method === 'session/new') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's1' } }))
        if (m.method === 'session/prompt') process.exit(3)
      })`
    const a = runAcp(acp(node(code), { model: '' }), { log: () => {}, stderr: () => {} })
    const evs: AgentEvent[] = []
    const exited = new Promise<void>((r) => a.on((e) => { evs.push(e); if (e.kind === 'exit') r() }))
    a.send([{ type: 'text', text: 'hi' }])
    await exited
    expect(evs[0]).toEqual({ kind: 'init', sessionId: 's1' })
    expect(evs.at(-1)).toEqual({ kind: 'exit', code: 3, signal: null })
    expect(a.alive()).toBe(false)
  })

  test('stop escalates when the child ignores stdin close and SIGTERM', async () => {
    // The child writes its pid: whatever happens below, it is ended with SIGKILL, so it never outlives the suite.
    const pidFile = join(mkdtempSync(join(tmpdir(), 'magi-stubborn-')), 'pid')
    try {
      const a = runAcp(acp(node(`require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`), { model: '' }), { log: () => {}, stderr: () => {} })
      await new Promise((r) => setTimeout(r, 150))
      await a.stop()
      expect(a.alive()).toBe(false)
    } finally {
      try {
        const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0
        // Never 0 or 1 (a half-written file): kill(0) would end this very process group.
        if (Number.isInteger(pid) && pid > 1) process.kill(pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }, 15000)
})

describe('reaping (ruling 6): after a Magus\'s agent ends, every process of that Magus user is killed', () => {
  /** An agent double: exits when stopped (after `stopMs`), or when `exit()` is called. */
  const double = (stopMs = 0) => {
    const fns: Array<(e: AgentEvent) => void> = []
    let up = true
    const exit = () => {
      if (!up) return
      up = false
      fns.forEach((f) => f({ kind: 'exit', code: 0, signal: null }))
    }
    const a: Agent = {
      id: 'melchior', alive: () => up, send: () => {}, interrupt: () => {}, answer: () => {},
      stop: async () => {
        await new Promise((r) => setTimeout(r, stopMs))
        exit()
      },
      on: (fn) => void fns.push(fn),
    }
    return { a, exit }
  }

  test('stop() reaps once, and resolves only after the reap', async () => {
    const order: string[] = []
    const { a } = double(10)
    const r = reaping(a, async () => {
      order.push('reap start')
      await new Promise((res) => setTimeout(res, 20))
      order.push('reap end')
    })
    await r.stop()
    order.push('stop resolved')
    expect(order).toEqual(['reap start', 'reap end', 'stop resolved'])
  })

  test('an agent that exits by itself is reaped too; a later stop() does not reap twice', async () => {
    let n = 0
    const { a, exit } = double()
    const r = reaping(a, async () => void n++)
    exit()
    await r.stop()
    expect(n).toBe(1)
  })

  test('S-44: a stop that rejects still reaps (and the rejection reaches the caller)', async () => {
    let n = 0
    const { a } = double()
    a.stop = async () => { throw new Error('stop failed') }
    await expect(reaping(a, async () => void n++).stop()).rejects.toThrow('stop failed')
    expect(n).toBe(1)
  })

  test('a failed reap never fails the stop', async () => {
    const { a } = double()
    await expect(reaping(a, async () => { throw new Error('sudo: no') }).stop()).resolves.toBeUndefined()
  })

  test('the stop path calls launcher.reap for that Magus (startFor, a real process)', async () => {
    const reaped: MagusId[] = []
    const launcher: Launcher = { wrap: directLauncher.wrap, reap: async (id) => void reaped.push(id) }
    const agentProc = installed('kimi-code', { command: process.execPath, args: ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0))'] })
    const a = startFor('kimi-code', { entry: null, installed: agentProc, launcher })(start({ id: 'balthasar', kind: 'kimi-code' }))
    await new Promise((r) => setTimeout(r, 150))
    expect(reaped).toEqual([])
    await a.stop()
    expect(a.alive()).toBe(false)
    expect(reaped).toEqual(['balthasar'])
  }, 15000)

  test("liveAgents: a Magus counts as busy while one of its tracked agents is alive, and no longer once it has exited (the listing's reap of melchior, Task 4 m1)", async () => {
    const live = liveAgents()
    expect(live.alive('melchior')).toBe(false)
    const one = double()
    const two = double()
    expect(live.track('melchior', one.a)).toBe(one.a)
    live.track('melchior', two.a)
    expect(live.alive('melchior')).toBe(true)
    expect(live.alive('casper')).toBe(false)
    one.exit()
    expect(live.alive('melchior')).toBe(true)
    await two.a.stop()
    expect(live.alive('melchior')).toBe(false)
  })
})

// Spec 2026-12-09-synthesizer-any-agent: the Synthesizer's session starts like a Magus's, as its own Linux user `synth`.
describe('startSynth: the Synthesizer session', () => {
  const synthSession = { cwd: '/data/synth/run-1/work', configDir: '/data/synth/run-1/config', instructions: 'SYNTH RULES', model: 'gpt-5.5', apiKey: KEY }
  test('it runs as synth through sudo + magi-launch; only its own key, under its variable, in env, never in argv', () => {
    const a = buildSynthStart('codex', synthSession, deps('codex', { launcher: sudoLauncher() }), PARENT)
    expect(a.spawn.cmd).toBe('sudo')
    expect(a.spawn.args.slice(0, 3)).toEqual(['-n', '-u', 'synth'])
    expect(a.spawn.args.slice(4)).toEqual(['/usr/local/bin/magi-launch', installed('codex').command, '--acp'])
    expect(a.spawn.env.CODEX_API_KEY).toBe(KEY)
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'MAGI_MASTER_KEY', 'SECRET_X']) expect(a.spawn.env[k], k).toBeUndefined()
    expect(JSON.stringify(a.spawn.args)).not.toContain(KEY)
    expect(a.spawn.env.CODEX_HOME).toBe(synthSession.configDir)
  })
  test('no MCP, no upload folders, no resume; the Codex full-access mode and the model as for a Magus; instructions as systemPrompt', () => {
    const a = buildSynthStart('codex', synthSession, deps('codex'), PARENT)
    expect(a.mcp).toBeUndefined()
    expect(a.readDirs).toBeUndefined()
    expect(a.resume).toBeUndefined()
    expect(a.mode).toEqual({ modeId: 'agent-full-access', label: 'full-access' })
    expect(a.options).toEqual([{ category: 'model', value: 'gpt-5.5' }])
    expect(a.systemPrompt).toBe('SYNTH RULES')
    expect(a.cwd).toBe(synthSession.cwd)
    expect(a.id).toBe('synth')
  })
  test('gemini: its system settings path is the synth one; claude: its config dir is the run config dir', () => {
    expect(buildSynthStart('gemini', synthSession, deps('gemini'), PARENT).spawn.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe('/etc/magi/gemini/synth/system-settings.json')
    expect(buildSynthStart('claude', synthSession, deps('claude'), PARENT).spawn.env.CLAUDE_CONFIG_DIR).toBe(synthSession.configDir)
  })
  test('an agent that may not start here is refused before anything is spawned; the stop reaps synth', async () => {
    expect(() => startSynth('codex', deps('codex', { installed: null }))(synthSession)).toThrow(/not installed/)
    const reaped: string[] = []
    const launcher: Launcher = { wrap: directLauncher.wrap, reap: async (id) => void reaped.push(id) }
    const agentProc = installed('kimi-code', { command: process.execPath, args: ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0))'] })
    const a = startSynth('kimi-code', { entry: null, installed: agentProc, launcher })({ ...synthSession, cwd: mkdtempSync(join(tmpdir(), 'magi-synth-wt-')) })
    await a.stop()
    expect(reaped).toEqual(['synth'])
  }, 15000)
})
