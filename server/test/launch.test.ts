import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { directLauncher, gated, type Launcher, reapSpawn, type RunAs, sudoLauncher } from '../src/agents/launch.js'
import { probeModels } from '../src/agents/models.js'

const KEY = 'sk-ant-api03-TEST-NOT-A-REAL-KEY-0123456789abcdef'
const FAKE = join(import.meta.dirname, 'fixtures', 'acp', 'fake-agent.mjs')
const spawn = () => ({ cmd: '/data/agents/claude-acp/1.0.0/node_modules/.bin/claude-acp', args: ['--acp', '-v'], env: { PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: KEY, CLAUDE_CONFIG_DIR: '/c/cfg' } })

/** Records who each spawn would run as, then runs it directly. */
const recording = (seen: RunAs[]): Launcher => ({
  ...directLauncher,
  wrap: (as, s) => {
    seen.push(as)
    return directLauncher.wrap(as, s)
  },
})

describe('directLauncher', () => {
  test('returns the spawn unchanged', () => {
    const s = spawn()
    expect(directLauncher.wrap('melchior', s)).toEqual(s)
  })
})

describe('reap (ruling 6)', () => {
  test('directLauncher.reap is a no-op', async () => {
    await expect(directLauncher.reap('melchior')).resolves.toBeUndefined()
  })

  test('sudoLauncher reaps through sudo as that Magus with magi-reap and no argument, nothing preserved', () => {
    for (const m of ['melchior', 'balthasar', 'casper'] as const) {
      const r = reapSpawn(m)
      expect(r.cmd).toBe('sudo')
      expect(r.args).toEqual(['-n', '-u', m, '/usr/local/bin/magi-reap'])
      expect(Object.keys(r.env)).toEqual(['PATH'])
    }
    expect(reapSpawn('casper', '/opt/reap').args).toEqual(['-n', '-u', 'casper', '/opt/reap'])
    // installer too (task-6-review I1): what an install script left running ends before MAGI copies or removes staging.
    expect(reapSpawn('installer').args).toEqual(['-n', '-u', 'installer', '/usr/local/bin/magi-reap'])
  })
})

describe('sudoLauncher', () => {
  test('sudoLauncher: key only in env, never in args; preserve-env lists exactly env\'s keys', () => {
    const s = spawn()
    const w = sudoLauncher().wrap('balthasar', s)
    expect(w.cmd).toBe('sudo')
    expect(w.args).toEqual(['-n', '-u', 'balthasar', '--preserve-env=ANTHROPIC_API_KEY,CLAUDE_CONFIG_DIR,HOME,PATH', '/usr/local/bin/magi-launch', s.cmd, '--acp', '-v'])
    expect(w.env).toEqual(s.env)
    expect(JSON.stringify(w.args)).not.toContain(KEY)
    expect(JSON.stringify(w.cmd)).not.toContain(KEY)
  })

  test('the launch path can be given; each Magus is its own user', () => {
    for (const m of ['melchior', 'balthasar', 'casper'] as const) {
      const w = sudoLauncher('/opt/launch').wrap(m, spawn())
      expect(w.args.slice(0, 3)).toEqual(['-n', '-u', m])
      expect(w.args[4]).toBe('/opt/launch')
    }
  })

  test('a variable name sudo cannot carry in its list (comma, =) is refused, never passed half', () => {
    expect(() => sudoLauncher().wrap('casper', { cmd: '/x', args: [], env: { 'A,B': 'v' } })).toThrow(/variable name/)
    expect(() => sudoLauncher().wrap('casper', { cmd: '/x', args: [], env: { 'A=B': 'v' } })).toThrow(/variable name/)
  })

  test('an empty env preserves nothing (no bare --preserve-env, which would keep the whole environment)', () => {
    const w = sudoLauncher().wrap('casper', { cmd: '/x', args: ['a'], env: {} })
    expect(w.args).toEqual(['-n', '-u', 'casper', '/usr/local/bin/magi-launch', '/x', 'a'])
    expect(w.args.some((a) => a.startsWith('--preserve-env') || a === '-E')).toBe(false)
  })
})

describe('probeModels', () => {
  // Ruling 2: the listing runs as the Magus user melchior, never as installer — installer runs untrusted install scripts as the
  // same uid and could read a listing process's environment (the key); spec §9: installer reads no key.
  test('probeModels runs as melchior', async () => {
    const seen: RunAs[] = []
    const steps = [
      { expect: 'initialize', reply: { protocolVersion: 1, agentCapabilities: {} } },
      { expect: 'session/new', reply: { sessionId: 's1', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'opus', options: [{ value: 'opus', name: 'Opus' }] }] } },
    ]
    const models = await probeModels({
      command: process.execPath,
      args: [FAKE],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '', FAKE_ACP_SCRIPT: JSON.stringify({ steps }) },
      launcher: recording(seen),
      timeoutMs: 5000,
    })
    expect(models).toEqual(['opus'])
    expect(seen).toEqual(['melchior'])
  })

  test('probeModels settles only after the agent process is gone (its folders can then be removed)', async () => {
    const steps = [
      { expect: 'initialize', reply: { protocolVersion: 1, agentCapabilities: {} } },
      { expect: 'session/new', reply: { sessionId: 's1', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'opus', options: [{ value: 'opus', name: 'Opus' }] }] } },
    ]
    const pidFile = join(mkdtempSync(join(tmpdir(), 'magi-probe-pid-')), 'pid')
    const gone = (p: number) => {
      try {
        process.kill(p, 0)
        return false
      } catch {
        return true
      }
    }
    // The fake agent, kept alive, ending 300 ms after SIGTERM: the answer comes well before the process ends.
    const slow = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000); process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300)); await import(${JSON.stringify(FAKE)})`
    const models = await probeModels({
      command: process.execPath,
      args: ['--input-type=module', '-e', slow],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '', FAKE_ACP_SCRIPT: JSON.stringify({ steps }) },
      launcher: directLauncher,
      timeoutMs: 5000,
    })
    expect(models).toEqual(['opus'])
    expect(gone(Number(readFileSync(pidFile, 'utf8')))).toBe(true)
  })
})

describe('probeModels: API key authentication (Codex)', () => {
  const AUTH = [
    { id: 'api-key', name: 'API Key', _meta: { 'api-key': { provider: 'openai' } } },
    { id: 'chat-gpt', name: 'Login with ChatGPT' },
  ]
  const opts = { sessionId: 's1', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5' }] }] }
  const run = (steps: unknown[], keyed: boolean, logFile?: string) =>
    probeModels({
      command: process.execPath,
      args: [FAKE],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '', FAKE_ACP_SCRIPT: JSON.stringify({ steps }), ...(logFile ? { FAKE_ACP_LOG: logFile } : {}) },
      launcher: directLauncher,
      timeoutMs: 5000,
      hasKey: keyed,
      secrets: ['sk-proj-SECRET-0123456789'],
    })
  const ins = (logFile: string) => readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).slice(1).map((x) => x.in)

  test('with a key, authenticate (api-key, no key in the request) goes between initialize and session/new', async () => {
    const logFile = join(mkdtempSync(join(tmpdir(), 'magi-probe-auth-')), 'log')
    const steps = [
      { expect: 'initialize', reply: { protocolVersion: 1, agentCapabilities: {}, authMethods: AUTH } },
      { expect: 'authenticate', reply: {} },
      { expect: 'session/new', reply: opts },
    ]
    expect(await run(steps, true, logFile)).toEqual(['gpt-5'])
    const got = ins(logFile)
    expect(got.map((m: any) => m.method)).toEqual(['initialize', 'authenticate', 'session/new'])
    expect(got[1].params).toEqual({ methodId: 'api-key' })
  })

  test('a failed authenticate rejects with a clear, redacted reason', async () => {
    const steps = [
      { expect: 'initialize', reply: { protocolVersion: 1, agentCapabilities: {}, authMethods: AUTH } },
      { expect: 'authenticate', error: { code: -32000, message: 'bad key sk-proj-SECRET-0123456789' } },
    ]
    await expect(run(steps, true)).rejects.toThrow('models: API key authentication failed: bad key [key]')
  })

  test('without a key, or with no API-key method, no authenticate: session/new as today', async () => {
    for (const [authMethods, keyed] of [[AUTH, false], [[{ id: 'chat-gpt', name: 'ChatGPT' }], true], [[], true]] as const) {
      const logFile = join(mkdtempSync(join(tmpdir(), 'magi-probe-auth-')), 'log')
      const steps = [
        { expect: 'initialize', reply: { protocolVersion: 1, agentCapabilities: {}, authMethods } },
        { expect: 'session/new', reply: opts },
      ]
      expect(await run(steps, keyed, logFile)).toEqual(['gpt-5'])
      expect(ins(logFile).map((m: any) => m.method)).toEqual(['initialize', 'session/new'])
    }
  })
})

describe('gated: MAGI\'s own git as a Magus and that Magus\'s reap never overlap (Task 5 review I1)', () => {
  const later = () => {
    let done!: () => void
    const p = new Promise<void>((r) => (done = r))
    return { p, done }
  }

  test('a reap during an in-flight git call waits for it; a call started during the reap waits for the reap', async () => {
    const log: string[] = []
    const reapGo = later()
    const g = gated({ ...directLauncher, reap: async (id) => {
      log.push(`reap ${id} start`)
      await reapGo.p
      log.push(`reap ${id} end`)
    } })
    const git1 = later()
    const call1 = g.hold('melchior', async () => {
      log.push('git1 start')
      await git1.p
      log.push('git1 end')
    })
    expect(g.inFlight('melchior')).toBe(1)
    const reap = g.reap('melchior')
    await new Promise((r) => setTimeout(r, 10))
    // The reap has not started: git1 is still running as melchior.
    expect(log).toEqual(['git1 start'])
    // Another Magus is not held up.
    await g.hold('casper', async () => void log.push('casper git'))
    git1.done()
    await call1
    await new Promise((r) => setTimeout(r, 10))
    expect(log).toEqual(['git1 start', 'casper git', 'git1 end', 'reap melchior start'])
    // A git call of melchior's during its reap starts only after the reap.
    const call2 = g.hold('melchior', async () => void log.push('git2'))
    await new Promise((r) => setTimeout(r, 10))
    expect(log.at(-1)).toBe('reap melchior start')
    reapGo.done()
    await reap
    await call2
    expect(log.slice(-2)).toEqual(['reap melchior end', 'git2'])
    expect(g.inFlight('melchior')).toBe(0)
  })

  test('a failed call or reap never blocks the gate', async () => {
    const g = gated({ ...directLauncher, reap: async () => { throw new Error('no sudo') } })
    await expect(g.hold('melchior', async () => { throw new Error('git failed') })).rejects.toThrow('git failed')
    await expect(g.reap('melchior')).rejects.toThrow('no sudo')
    await expect(g.hold('melchior', async () => 'ok')).resolves.toBe('ok')
    expect(g.inFlight('melchior')).toBe(0)
  })

  test('wrap is the inner launcher\'s', () => {
    const s = spawn()
    expect(gated(sudoLauncher()).wrap('casper', s)).toEqual(sudoLauncher().wrap('casper', s))
  })
})
