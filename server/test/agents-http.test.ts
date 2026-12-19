import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { registerAgents } from '../src/agentsHttp.js'
import type { InstallIo } from '../src/agents/install.js'
import { directLauncher, type Launcher, type RunAs } from '../src/agents/launch.js'
import type { Ownership } from '../src/runtime/owner.js'
import { migrate } from '../src/db/migrate.js'
import { connect } from '../src/db/pool.js'
import { AgentStore, type InstalledAgent } from '../src/store/agents.js'
import { MagiConfigStore } from '../src/store/magiConfig.js'
import { AgentKeyStore } from '../src/store/agentKeys.js'
import { randomBytes } from 'node:crypto'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
const FAKE = join(import.meta.dirname, 'fixtures', 'acp', 'fake-agent.mjs')
let pool: Pool
let app: FastifyInstance
let dataDir: string
let store: AgentStore
let magi: MagiConfigStore
let runs: Array<{ cmd: string; args: string[]; env?: Record<string, string> }>
let runFails: string | null
let fetchCalls: number
let fetchImpl: typeof fetch
let registry: unknown
let changed: number
let agentKeys: AgentKeyStore

const reg = (version = '1.0.0') => ({
  agents: [
    { id: 'claude-acp', name: 'Claude Agent', version, description: 'c', distribution: { npx: { package: '@x/claude-acp' } } },
    { id: 'codex-acp', name: 'Codex CLI', version, description: 'x', distribution: { npx: { package: '@x/codex-acp' } } },
    { id: 'gemini', name: 'Gemini', version: '0.9.0', description: 'g', distribution: { npx: { package: '@x/gemini' } } },
    { id: 'kimi-code', name: 'Kimi', version: '2.0.0', description: 'k', distribution: { npx: { package: '@x/kimi' } } },
  ],
})
const okFetch = (): typeof fetch => (async () => {
  fetchCalls++
  return { ok: true, status: 200, json: async () => registry } as unknown as Response
}) as typeof fetch

const io: InstallIo = {
  run: async (cmd, args, _cwd, env) => {
    runs.push({ cmd, args, env })
    if (runFails) throw new Error(runFails)
  },
  download: async () => {
    throw new Error('no download in tests')
  },
}

async function build(over: Partial<Parameters<typeof registerAgents>[1]> = {}) {
  app = Fastify()
  registerAgents(app, { store, magi, keys: agentKeys, dataDir, io, fetch: fetchImpl, platform: 'darwin-aarch64', launcher: directLauncher, changed: async () => void changed++, ...over })
  await app.ready()
}
const post = (url: string, payload?: unknown) => app.inject({ method: 'POST', url, ...(payload === undefined ? {} : { payload: payload as object }) })
const sample = (over: Partial<InstalledAgent> = {}): InstalledAgent => ({
  id: 'kimi-code', version: '2.0.0', source: 'registry', status: 'to install in Docker', command: '', args: [], keyFile: 'kimi.key', keyEnv: 'KIMI_API_KEY', models: null, ...over,
})

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(() => pool.end())
beforeEach(async () => {
  await pool.query('truncate agents, magi_magus_config, magi_synth_config, magi_general, agent_keys')
  agentKeys = new AgentKeyStore(pool, randomBytes(32))
  await agentKeys.load()
  dataDir = mkdtempSync(join(tmpdir(), 'magi-agents-http-'))
  store = new AgentStore(pool)
  magi = new MagiConfigStore(pool)
  runs = []
  runFails = null
  fetchCalls = 0
  changed = 0
  registry = reg()
  fetchImpl = okFetch()
  await build()
})
afterEach(async () => {
  await app.close()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('GET /api/agents', () => {
  test('lists the MAGI entries even when not installed, with key presence but never the key', async () => {
    writeFileSync(join(dataDir, 'openai.key'), 'sk-SECRET-VALUE-123\n')
    const r = await app.inject({ method: 'GET', url: '/api/agents' })
    expect(r.statusCode).toBe(200)
    expect(r.body).not.toContain('SECRET-VALUE')
    const list = r.json().agents as Array<Record<string, unknown>>
    const by = Object.fromEntries(list.map((a) => [a.id, a]))
    expect(by.claude).toMatchObject({ name: 'Claude Code', status: 'not installed', tested: true, keyPresent: false, keyFile: 'anthropic.key', models: null, update: null })
    expect(by.codex).toMatchObject({ tested: false, keyPresent: true, keyFile: 'openai.key' })
    expect(by.gemini).toMatchObject({ status: 'not installed' })
    for (const a of list) expect('where' in a).toBe(false)
    // the page matches registry rows to MAGI entries by registryId, and shows where the key goes
    expect(by.claude).toMatchObject({ registryId: 'claude-acp', keyPath: join(dataDir, 'anthropic.key') })
    expect(by.gemini).toMatchObject({ registryId: 'gemini', keyPath: join(dataDir, 'gemini.key') })
    // no Magus saved yet: the defaults put all three on claude
    expect(by.claude!.usedBy).toEqual(['melchior', 'balthasar', 'casper'])
    expect(by.codex!.usedBy).toEqual([])
  })

  test('shows installed registry and custom agents, with the update the cached registry offers', async () => {
    await store.save(sample({ id: 'claude', version: '0.5.0', status: 'installed', command: '/x', keyFile: 'anthropic.key', keyEnv: 'ANTHROPIC_API_KEY', models: ['a'] }))
    await store.save(sample())
    await store.save(sample({ id: 'mine', source: 'custom', keyFile: 'mine.key' }))
    await get('/api/agents/registry?refresh=1')
    const list = (await get('/api/agents')).agents as Array<Record<string, unknown>>
    const by = Object.fromEntries(list.map((a) => [a.id, a]))
    expect(by.claude).toMatchObject({ status: 'installed', version: '0.5.0', update: '1.0.0', models: ['a'] })
    expect(by['kimi-code']).toMatchObject({ name: 'Kimi', status: 'to install in Docker', update: null })
    expect(by.mine).toMatchObject({ name: 'mine', registryId: null, keyPath: join(dataDir, 'mine.key') })
    expect(by['kimi-code']).toMatchObject({ registryId: null })
  })
})

async function get(url: string) {
  return (await app.inject({ method: 'GET', url })).json()
}

describe('GET /api/agents/registry', () => {
  test('refresh=1 fetches, otherwise the cache is served', async () => {
    const a = await get('/api/agents/registry?refresh=1')
    expect(a.agents.map((x: { id: string }) => x.id)).toContain('kimi-code')
    expect(typeof a.fetchedAt).toBe('string')
    expect(fetchCalls).toBe(1)
    await get('/api/agents/registry')
    expect(fetchCalls).toBe(1)
    await get('/api/agents/registry?refresh=1')
    expect(fetchCalls).toBe(2)
  })

  test('a fetch that hangs ends after the timeout with an error, and the cache is still served', async () => {
    await get('/api/agents/registry?refresh=1')
    await app.close()
    fetchImpl = ((_u: unknown, init?: RequestInit) =>
      new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'TimeoutError'))))) as unknown as typeof fetch
    await build({ registryTimeoutMs: 50 })
    const t = Date.now()
    const r = await get('/api/agents/registry?refresh=1')
    expect(Date.now() - t).toBeLessThan(2000)
    expect(r.error).toMatch(/timed out/)
    expect(r.agents.length).toBeGreaterThan(0)
  })

  test('a hang with no cache gives an error and an empty list', async () => {
    await app.close()
    fetchImpl = ((_u: unknown, init?: RequestInit) =>
      new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'TimeoutError'))))) as unknown as typeof fetch
    await build({ registryTimeoutMs: 50 })
    const r = await get('/api/agents/registry?refresh=1')
    expect(r.error).toMatch(/timed out/)
    expect(r.agents).toEqual([])
  })
})

describe('POST /api/agents', () => {
  test('a host MAGI agent is installed and saved', async () => {
    const r = await post('/api/agents', { id: 'claude' })
    expect(r.statusCode).toBe(201)
    expect(runs).toHaveLength(1)
    expect(runs[0]!.cmd).toBe('npm')
    expect(runs[0]!.args.join(' ')).toContain('@x/claude-acp@1.0.0')
    const a = await store.get('claude')
    expect(a).toMatchObject({ version: '1.0.0', source: 'registry', status: 'installed', keyFile: 'anthropic.key', keyEnv: 'ANTHROPIC_API_KEY' })
    expect(a!.command).toContain(join(dataDir, 'agents', 'claude-acp', '1.0.0'))
    expect(r.json().agent).toMatchObject({ id: 'claude', status: 'installed' })
    expect(changed).toBe(1)
  })

  // Spec 2026-12-09-synthesizer-any-agent: in the agents group (the Magi and synth), never g-magi-all (which opens the shared uploads).
  test('an installed agent is opened to the Magi and the Synthesizer read-only (own.agentsReadOnly on its folder), before its models are listed', async () => {
    const calls: string[] = []
    const own: Ownership = {
      magusDir: (id, p) => void calls.push(`magusDir ${id} ${p}`),
      lockedDir: (id, p) => void calls.push(`lockedDir ${id} ${p}`),
      readOnlyDir: (id, p) => void calls.push(`readOnlyDir ${id} ${p}`),
      sharedReadOnly: (p) => void calls.push(`sharedReadOnly ${p}`),
      agentsReadOnly: (p) => void calls.push(`agentsReadOnly ${p}`),
      synthDir: (p) => void calls.push(`synthDir ${p}`),
    }
    const launcher: Launcher = { ...directLauncher, wrap: (as, s) => (calls.push(`wrap ${as}`), directLauncher.wrap(as, s)) }
    await app.close()
    await build({ own, launcher })
    expect((await post('/api/agents', { id: 'claude' })).statusCode).toBe(201)
    const open = calls.indexOf(`agentsReadOnly ${join(dataDir, 'agents', 'claude-acp')}`)
    expect(open).toBeGreaterThanOrEqual(0)
    expect(calls.filter((c) => c.startsWith('sharedReadOnly'))).toEqual([])
    const listed = calls.indexOf('wrap melchior')
    if (listed >= 0) expect(open).toBeLessThan(listed)
  })

  test('S-43: a saved custom agent whose folder exists is opened to the Magi and the Synthesizer read-only (own.agentsReadOnly on its folder)', async () => {
    const calls: string[] = []
    const own: Ownership = { magusDir: () => {}, lockedDir: () => {}, readOnlyDir: () => {}, sharedReadOnly: () => {}, agentsReadOnly: (p) => void calls.push(p), synthDir: () => {} }
    await app.close()
    await build({ own })
    const dir = join(dataDir, 'agents', 'mine')
    mkdirSync(join(dir, 'bin'), { recursive: true })
    expect((await post('/api/agents', { custom: { id: 'mine', command: join(dir, 'bin', 'a'), args: [], keyEnv: 'MINE_KEY', keyFile: 'mine.key' } })).statusCode).toBe(201)
    expect(calls).toEqual([dir])
    // No folder yet: nothing to open (agentsReadOnly is not asked to make one).
    expect((await post('/api/agents', { custom: { id: 'other', command: join(dataDir, 'agents', 'other', 'a'), args: [], keyEnv: 'OTHER_KEY', keyFile: 'other.key' } })).statusCode).toBe(201)
    expect(calls).toEqual([dir])
  })

  test('adding an agent twice is refused', async () => {
    await post('/api/agents', { id: 'claude' })
    expect((await post('/api/agents', { id: 'claude' })).statusCode).toBe(409)
  })

  test('a failed install saves nothing and says why', async () => {
    runFails = 'npm exploded'
    const r = await post('/api/agents', { id: 'codex' })
    expect(r.statusCode).toBe(502)
    expect(r.json().error).toMatch(/install failed: npm exploded/)
    expect(await store.get('codex')).toBeNull()
  })

  test('gemini (no longer docker-only) is installed from the registry like claude and codex', async () => {
    const r = await post('/api/agents', { id: 'gemini' })
    expect(r.statusCode).toBe(201)
    expect(runs).toHaveLength(1)
    expect(runs[0]!.args.join(' ')).toContain('@x/gemini@0.9.0')
    expect(await store.get('gemini')).toMatchObject({ status: 'installed', keyFile: 'gemini.key', keyEnv: 'GEMINI_API_KEY', version: '0.9.0' })
  })

  test('a registry agent without an entry is installed with the given key (never saved as "to install in Docker")', async () => {
    const r = await post('/api/agents', { id: 'kimi-code', keyEnv: 'KIMI_API_KEY', keyFile: 'kimi.key' })
    expect(r.statusCode).toBe(201)
    expect(runs).toHaveLength(1)
    expect(runs[0]!.args.join(' ')).toContain('@x/kimi@2.0.0')
    const a = await store.get('kimi-code')
    expect(a).toMatchObject({ version: '2.0.0', source: 'registry', status: 'installed', keyFile: 'kimi.key', keyEnv: 'KIMI_API_KEY' })
    expect(a!.command).toContain(join(dataDir, 'agents', 'kimi-code', '2.0.0'))
  })

  test('a registry agent needs keyEnv and keyFile, and must exist in the registry', async () => {
    expect((await post('/api/agents', { id: 'kimi-code' })).statusCode).toBe(400)
    const r = await post('/api/agents', { id: 'nope', keyEnv: 'X_KEY', keyFile: 'x.key' })
    expect(r.statusCode).toBe(404)
    expect(r.json().error).toMatch(/registry/)
  })

  test('the registry id of a MAGI agent cannot be added as a second agent', async () => {
    expect((await post('/api/agents', { id: 'claude-acp', keyEnv: 'X_KEY', keyFile: 'x.key' })).statusCode).toBe(409)
  })

  test('a custom agent is saved as installed with its command', async () => {
    const cmd = join(dataDir, 'agents', 'mine', 'bin', 'my-agent')
    const r = await post('/api/agents', { custom: { id: 'mine', command: cmd, args: ['--acp'], keyEnv: 'MINE_KEY', keyFile: 'mine.key' } })
    expect(r.statusCode).toBe(201)
    expect(await store.get('mine')).toMatchObject({ source: 'custom', status: 'installed', command: cmd, args: ['--acp'], version: '' })
    expect(runs).toHaveLength(0)
    expect((await post('/api/agents', { custom: { id: 'mine', command: 'x', args: [], keyEnv: 'MINE_KEY', keyFile: 'mine.key' } })).statusCode).toBe(409)
    expect((await post('/api/agents', { custom: { id: 'claude', command: 'x', args: [], keyEnv: 'K_E', keyFile: 'k.key' } })).statusCode).toBe(409)
  })

  test.each(['LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'NODE_OPTIONS', 'BASH_ENV', 'ENV', 'DYLD_INSERT_LIBRARIES'])('S-39: keyEnv %s (a variable that loads code into the agent) is refused', async (keyEnv) => {
    const cmd = join(dataDir, 'agents', 'mine', 'bin', 'my-agent')
    const r = await post('/api/agents', { custom: { id: 'mine', command: cmd, args: [], keyEnv, keyFile: 'mine.key' } })
    expect(r.statusCode).toBe(400)
    expect(r.json().error).toBe(`keyEnv ${keyEnv} would load code into the agent: choose another name`)
    expect(await store.get('mine')).toBeNull()
    expect((await post('/api/agents', { id: 'kimi-code', keyEnv, keyFile: 'kimi.key' })).statusCode).toBe(400)
  })

  test.each(['GIT_SSH_COMMAND', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_EXEC_PATH', 'PYTHONPATH', 'PYTHONSTARTUP', 'PERL5OPT', 'RUBYOPT', 'JAVA_TOOL_OPTIONS', 'NODE_PATH'])('review part 1 Minor 3 (S-39): keyEnv %s (loads code) is refused', async (keyEnv) => {
    const cmd = join(dataDir, 'agents', 'mine', 'bin', 'my-agent')
    const r = await post('/api/agents', { custom: { id: 'mine', command: cmd, args: [], keyEnv, keyFile: 'mine.key' } })
    expect(r.statusCode).toBe(400)
    expect(r.json().error).toBe(`keyEnv ${keyEnv} would load code into the agent: choose another name`)
    expect(await store.get('mine')).toBeNull()
  })

  test.each(['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_CLI_HOME', 'GEMINI_CLI_SYSTEM_SETTINGS_PATH', 'GEMINI_SYSTEM_MD', 'HOME', 'PATH'])('review part 1 Minor 3 (S-39): keyEnv %s (one MAGI sets for the agent) is refused', async (keyEnv) => {
    const cmd = join(dataDir, 'agents', 'mine', 'bin', 'my-agent')
    const r = await post('/api/agents', { custom: { id: 'mine', command: cmd, args: [], keyEnv, keyFile: 'mine.key' } })
    expect(r.statusCode).toBe(400)
    expect(r.json().error).toMatch(new RegExp(`^keyEnv ${keyEnv} is a variable MAGI (already passes|sets for the agent)`))
    expect(await store.get('mine')).toBeNull()
  })

  test.each([
    ['a bare name (found on PATH)', () => 'my-agent'],
    ['a relative path', () => 'agents/mine/my-agent'],
    ['an absolute path elsewhere', () => '/usr/bin/env'],
    ['the agents folder itself', () => join(dataDir, 'agents', 'mine')],
    ['another agent\'s folder', () => join(dataDir, 'agents', 'other', 'my-agent')],
    ['a folder that only starts like it', () => join(dataDir, 'agents', 'mine-x', 'my-agent')],
    ['.. out of the folder', () => join(dataDir, 'agents', 'mine', '..', 'other', 'my-agent')],
  ])('custom agent command outside <dataDir>/agents/<id>/ → 400 "command must be inside the agent\'s folder": %s', async (_n, command) => {
    const r = await post('/api/agents', { custom: { id: 'mine', command: command(), args: [], keyEnv: 'MINE_KEY', keyFile: 'mine.key' } })
    expect(r.statusCode).toBe(400)
    expect(r.json().error).toBe(`command must be inside the agent's folder ${join(dataDir, 'agents', 'mine')}/`)
    expect(await store.list()).toEqual([])
  })

  test('a custom command inside the folder that is a link leading out of it → 400', async () => {
    const dir = join(dataDir, 'agents', 'mine')
    mkdirSync(dir, { recursive: true })
    symlinkSync('/usr/bin/env', join(dir, 'my-agent'))
    const r = await post('/api/agents', { custom: { id: 'mine', command: join(dir, 'my-agent'), args: [], keyEnv: 'MINE_KEY', keyFile: 'mine.key' } })
    expect(r.statusCode).toBe(400)
    expect(r.json().error).toMatch(/^command must be inside the agent's folder/)
  })

  test('custom shape: command and args are checked', async () => {
    const base = { id: 'c1', command: 'x', args: [], keyEnv: 'C_KEY', keyFile: 'c.key' }
    expect((await post('/api/agents', { custom: { ...base, command: '' } })).statusCode).toBe(400)
    expect((await post('/api/agents', { custom: { ...base, args: 'x' } })).statusCode).toBe(400)
    expect((await post('/api/agents', { custom: { ...base, args: [1] } })).statusCode).toBe(400)
    expect((await post('/api/agents', {})).statusCode).toBe(400)
  })

  test.each([
    ['empty id', { id: '', keyEnv: 'A_KEY', keyFile: 'a.key' }],
    ['id with a slash', { id: 'a/b', keyEnv: 'A_KEY', keyFile: 'a.key' }],
    ['id starting with a dot', { id: '..', keyEnv: 'A_KEY', keyFile: 'a.key' }],
    ['empty keyEnv', { id: 'kimi-code', keyEnv: '', keyFile: 'a.key' }],
    ['keyEnv with a space', { id: 'kimi-code', keyEnv: 'A KEY', keyFile: 'a.key' }],
    ['empty keyFile', { id: 'kimi-code', keyEnv: 'A_KEY', keyFile: '' }],
    ['keyFile with a slash', { id: 'kimi-code', keyEnv: 'A_KEY', keyFile: 'sub/a.key' }],
    ['keyFile ..', { id: 'kimi-code', keyEnv: 'A_KEY', keyFile: '..' }],
    ['keyFile ../master.key', { id: 'kimi-code', keyEnv: 'A_KEY', keyFile: '../master.key' }],
    ['keyFile with a backslash', { id: 'kimi-code', keyEnv: 'A_KEY', keyFile: 'a\\b.key' }],
    ['non-string keyFile', { id: 'kimi-code', keyEnv: 'A_KEY', keyFile: 7 }],
    ['keyEnv that is a host variable', { id: 'kimi-code', keyEnv: 'PATH', keyFile: 'a.key' }],
  ])('400 for %s', async (_n, body) => {
    const r = await post('/api/agents', body)
    expect(r.statusCode).toBe(400)
    expect(await store.list()).toEqual([])
  })

  test.each(['master.key', 'MASTER.KEY', 'Master.Key', 'jira.key', 'notion.key', 'NOTION.KEY', 'linear.key', 'google.key', 'gmail.key', 'slack.key', 'github.key', 'atlassian.key', 'mcp.key', 'anthropic.key', 'openai.key', 'gemini.key'])(
    'a key file that names a MAGI secret is refused: %s',
    async (keyFile) => {
      const reg = await post('/api/agents', { id: 'kimi-code', keyEnv: 'A_KEY', keyFile })
      expect(reg.statusCode).toBe(400)
      expect(reg.json().error).toMatch(/secret|reserved/)
      const cus = await post('/api/agents', { custom: { id: 'mine', command: 'x', args: [], keyEnv: 'A_KEY', keyFile } })
      expect(cus.statusCode).toBe(400)
      expect(await store.list()).toEqual([])
    },
  )

  test.each(['jira.json', 'jira.token', 'foo.txt', '.key', 'a/b.key', 'kimi', 'Kimi_1.key', 'a.b.key', '-a.key', 'a.key.txt'])('a key file that is not NAME.key is refused: %s', async (keyFile) => {
    expect((await post('/api/agents', { id: 'kimi-code', keyEnv: 'A_KEY', keyFile })).statusCode).toBe(400)
    expect((await post('/api/agents', { custom: { id: 'mine', command: 'x', args: [], keyEnv: 'A_KEY', keyFile } })).statusCode).toBe(400)
    expect(await store.list()).toEqual([])
  })

  test.each(['kimi.key', 'my-agent.key', 'KIMI.KEY'])('a plain agent key file is accepted: %s', async (keyFile) => {
    expect((await post('/api/agents', { id: 'kimi-code', keyEnv: 'A_KEY', keyFile })).statusCode).toBe(201)
  })

  test('a key file name that is a folder in the data dir is refused; a fresh name is fine', async () => {
    mkdirSync(join(dataDir, 'projects'))
    expect((await post('/api/agents', { id: 'kimi-code', keyEnv: 'A_KEY', keyFile: 'projects' })).statusCode).toBe(400)
    expect((await post('/api/agents', { id: 'kimi-code', keyEnv: 'A_KEY', keyFile: 'kimi-code.key' })).statusCode).toBe(201)
  })
})

describe('POST /api/agents/:id/update', () => {
  const installClaude = async () => {
    await post('/api/agents', { id: 'claude' })
    mkdirSync(join(dataDir, 'agents', 'claude-acp', '1.0.0'), { recursive: true })
  }

  test('installs the newer version, then removes the old folder', async () => {
    await installClaude()
    registry = reg('1.1.0')
    await get('/api/agents/registry?refresh=1')
    runs = []
    const r = await post('/api/agents/claude/update')
    expect(r.statusCode).toBe(200)
    expect(runs[0]!.args.join(' ')).toContain('@x/claude-acp@1.1.0')
    const a = await store.get('claude')
    expect(a!.version).toBe('1.1.0')
    expect(a!.command).toContain('1.1.0')
    expect(existsSync(join(dataDir, 'agents', 'claude-acp', '1.0.0'))).toBe(false)
    expect(existsSync(join(dataDir, 'agents', 'claude-acp'))).toBe(true) // fake io creates nothing, install() made the 1.1.0 folder
  })

  test('no newer version: 409; unknown agent: 404; a failed install keeps the old one', async () => {
    await installClaude()
    expect((await post('/api/agents/claude/update')).statusCode).toBe(409)
    expect((await post('/api/agents/zzz/update')).statusCode).toBe(404)
    registry = reg('1.1.0')
    await get('/api/agents/registry?refresh=1')
    runFails = 'boom'
    const r = await post('/api/agents/claude/update')
    expect(r.statusCode).toBe(502)
    expect((await store.get('claude'))!.version).toBe('1.0.0')
    expect(existsSync(join(dataDir, 'agents', 'claude-acp', '1.0.0'))).toBe(true)
  })

  test('an agent that is not installed here cannot be updated', async () => {
    await store.save(sample())
    expect((await post('/api/agents/kimi-code/update')).statusCode).toBe(409)
  })
})

describe('DELETE /api/agents/:id', () => {
  const save = async (agent: string) => {
    const g = await magi.get()
    g.magi.melchior.agent = agent
    g.magi.balthasar.agent = 'codex'
    g.magi.casper.agent = 'codex'
    expect((await magi.save(g)).ok).toBe(true)
  }

  test('refused with 409 naming the Magus that uses it', async () => {
    await store.save(sample())
    await save('kimi-code')
    const r = await app.inject({ method: 'DELETE', url: '/api/agents/kimi-code' })
    expect(r.statusCode).toBe(409)
    expect(r.json().error).toBe('in use by MELCHIOR')
    expect(await store.get('kimi-code')).not.toBeNull()
  })

  test('names every Magus that uses it', async () => {
    await store.save(sample({ id: 'codex', keyFile: 'openai.key' }))
    await save('claude')
    const r = await app.inject({ method: 'DELETE', url: '/api/agents/codex' })
    expect(r.json().error).toBe('in use by BALTHASAR, CASPER')
  })

  test('removes the row and the installed folder once no Magus uses it; Settings > Magi stays savable', async () => {
    await store.save(sample())
    await save('claude')
    mkdirSync(join(dataDir, 'agents', 'kimi-code', '2.0.0'), { recursive: true })
    const r = await app.inject({ method: 'DELETE', url: '/api/agents/kimi-code' })
    expect(r.statusCode).toBe(200)
    expect(await store.get('kimi-code')).toBeNull()
    expect(existsSync(join(dataDir, 'agents', 'kimi-code'))).toBe(false)
    expect((await magi.save(await magi.get())).ok).toBe(true)
    expect(changed).toBe(1)
  })

  test('user 2026-12-09: Remove deletes everything about the agent (key, presets, models, its error) but never the key file', async () => {
    const recorded: Array<{ kind: string; title: string }> = []
    await app.close()
    await build({ ops: { record: async (e) => void recorded.push(e) } })
    await store.save(sample({ models: ['k1'] }))
    await save('claude')
    const g = await magi.get()
    g.magi.melchior.advanced = { ...g.magi.melchior.advanced, 'kimi-code': '{"a":1}' } as typeof g.magi.melchior.advanced
    expect((await magi.save(g)).ok).toBe(true)
    await agentKeys.set('kimi-code', 'sk-kimi-PAGE-0123456789')
    writeFileSync(join(dataDir, 'kimi.key'), 'sk-kimi-FILE')
    const r = await app.inject({ method: 'DELETE', url: '/api/agents/kimi-code' })
    expect(r.statusCode).toBe(200)
    expect(await store.get('kimi-code')).toBeNull()
    expect(agentKeys.value('kimi-code')).toBeNull()
    expect((await pool.query("select 1 from agent_keys where agent_id = 'kimi-code'")).rowCount).toBe(0)
    expect('kimi-code' in (await pool.query("select advanced from magi_magus_config where magus = 'melchior'")).rows[0].advanced).toBe(false)
    // The key file is the user's (mounted read-only): never touched.
    expect(readFileSync(join(dataDir, 'kimi.key'), 'utf8')).toBe('sk-kimi-FILE')
    expect(recorded.map((e) => [e.kind, e.title])).toEqual([['agent', 'Agent removed · kimi-code (key and presets deleted)']])
  })

  test('a MAGI agent removes the folder named after its registry id', async () => {
    await post('/api/agents', { id: 'codex' })
    mkdirSync(join(dataDir, 'agents', 'codex-acp', '1.0.0'), { recursive: true })
    await save('claude')
    const g = await magi.get()
    g.magi.balthasar.agent = 'claude'
    g.magi.casper.agent = 'claude'
    expect((await magi.save(g)).ok).toBe(true)
    expect((await app.inject({ method: 'DELETE', url: '/api/agents/codex' })).statusCode).toBe(200)
    expect(existsSync(join(dataDir, 'agents', 'codex-acp'))).toBe(false)
  })

  test('unknown agent: 404', async () => {
    expect((await app.inject({ method: 'DELETE', url: '/api/agents/zzz' })).statusCode).toBe(404)
  })
})

describe('POST /api/agents/:id/models', () => {
  const script = (extra: unknown[] = []) =>
    JSON.stringify({
      steps: [
        { expect: 'initialize', reply: { protocolVersion: 1, agentCapabilities: {} } },
        {
          expect: 'session/new',
          reply: {
            sessionId: 's1',
            configOptions: [
              { id: 'mode', category: 'mode', type: 'select', currentValue: 'x', options: [{ value: 'x', name: 'X' }] },
              { id: 'model', category: 'model', type: 'select', currentValue: 'opus', options: [{ value: 'opus', name: 'Opus' }, { value: 'haiku', name: 'Haiku' }] },
            ],
          },
        },
        ...extra,
      ],
    })
  const installFake = () => store.save(sample({ id: 'claude', version: '1.0.0', status: 'installed', source: 'registry', command: process.execPath, args: [FAKE], keyFile: 'anthropic.key', keyEnv: 'ANTHROPIC_API_KEY' }))

  test('starts the agent, reads the model values with no prompt, saves them and stops it', async () => {
    const logFile = join(dataDir, 'fake.log')
    writeFileSync(join(dataDir, 'anthropic.key'), 'sk-ant-FAKEFORTEST')
    process.env.MAGI_LEAK_PROBE = 'leaked'
    await app.close()
    await build({ probeEnv: { FAKE_ACP_SCRIPT: script(), FAKE_ACP_LOG: logFile } })
    await installFake()
    const r = await post('/api/agents/claude/models')
    delete process.env.MAGI_LEAK_PROBE
    expect(r.statusCode).toBe(200)
    expect(r.json().models).toEqual(['opus', 'haiku'])
    expect((await store.get('claude'))!.models).toEqual(['opus', 'haiku'])
    const log = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const methods = log.filter((l) => l.in).map((l) => l.in.method)
    expect(methods).toEqual(['initialize', 'session/new'])
    expect(log[0].env.ANTHROPIC_API_KEY).toBe('sk-ant-FAKEFORTEST')
    expect(log[0].env.MAGI_LEAK_PROBE).toBeUndefined()
    expect(r.body).not.toContain('FAKEFORTEST')
  })

  test('an agent that offers an API-key auth method (Codex) is authenticated before session/new, the key only in env', async () => {
    const logFile = join(dataDir, 'fake-auth.log')
    writeFileSync(join(dataDir, 'anthropic.key'), 'sk-ant-FAKEFORTEST')
    const steps = [
      { expect: 'initialize', reply: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'api-key', name: 'API Key', _meta: { 'api-key': { provider: 'openai' } } }, { id: 'chat-gpt', name: 'ChatGPT' }] } },
      { expect: 'authenticate', reply: {} },
      { expect: 'session/new', reply: { sessionId: 's1', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'opus', options: [{ value: 'opus', name: 'Opus' }] }] } },
    ]
    await app.close()
    await build({ probeEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ steps }), FAKE_ACP_LOG: logFile } })
    await installFake()
    const r = await post('/api/agents/claude/models')
    expect(r.statusCode).toBe(200)
    expect(r.json().models).toEqual(['opus'])
    const log = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const ins = log.filter((l) => l.in).map((l) => l.in)
    expect(ins.map((m) => m.method)).toEqual(['initialize', 'authenticate', 'session/new'])
    expect(ins[1].params).toEqual({ methodId: 'api-key' })
    expect(JSON.stringify(ins)).not.toContain('FAKEFORTEST')
  })

  test('an agent that answers with an error gives 502 and keeps the old models', async () => {
    await app.close()
    await build({ probeEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ steps: [{ expect: 'initialize', error: { code: -32000, message: 'auth required' } }] }) } })
    await installFake()
    await store.setModels('claude', ['old'])
    const r = await post('/api/agents/claude/models')
    expect(r.statusCode).toBe(502)
    expect(r.json().error).toMatch(/auth required/)
    expect((await store.get('claude'))!.models).toEqual(['old'])
  })

  test('I4: the agent\'s error text is redacted (the key, and anything shaped like a key) before it reaches the response', async () => {
    const key = 'sk-ant-api03-FAKE-KEY-FOR-THE-TEST-0123456789'
    writeFileSync(join(dataDir, 'anthropic.key'), key + '\n')
    for (const step of ['initialize', 'session/new']) {
      const steps = step === 'initialize'
        ? [{ expect: 'initialize', error: { code: -32000, message: `invalid x-api-key ${key}` } }]
        : [{ expect: 'initialize', reply: { protocolVersion: 1, agentCapabilities: {} } }, { expect: 'session/new', error: { code: -32000, message: `bad key ${key} (also sk-ant-api03-OTHERKEYOTHERKEYOTHERKEY)` } }]
      await app.close()
      await build({ probeEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ steps }) } })
      await store.remove('claude', []).catch(() => {})
      await installFake()
      const r = await post('/api/agents/claude/models')
      expect(r.statusCode).toBe(502)
      expect(r.body).not.toContain(key)
      expect(r.body).not.toContain('OTHERKEY')
      expect(r.json().error).toMatch(new RegExp(`${step} failed: .*\\[key\\]`))
    }
  })

  test('an agent that never answers gives 502 after the timeout', async () => {
    await app.close()
    await build({ probeEnv: { FAKE_ACP_SCRIPT: '{"steps":[]}' }, probeTimeoutMs: 300 })
    await installFake()
    const r = await post('/api/agents/claude/models')
    expect(r.statusCode).toBe(502)
    expect(r.json().error).toMatch(/no answer/)
  })

  test('rows recorded as "to install in Docker" before (and not-installed agents) are refused with the Install hint', async () => {
    await store.save(sample({ id: 'gemini', keyFile: 'gemini.key', keyEnv: 'GEMINI_API_KEY' }))
    await store.save(sample({ id: 'mine', source: 'custom', keyFile: 'mine.key' }))
    for (const id of ['gemini', 'mine']) {
      const r = await post(`/api/agents/${id}/models`)
      expect(r.statusCode).toBe(409)
      expect(r.json().error).toMatch(/^adapter not installed/)
    }
    expect((await post('/api/agents/zzz/models')).statusCode).toBe(404)
  })

  test('an installed agent without a MAGI entry may list its models (no "starts only in Docker")', async () => {
    await store.save(sample({ id: 'kimi-code', status: 'installed', command: '/nonexistent/kimi-acp' }))
    const r = await post('/api/agents/kimi-code/models')
    expect(r.statusCode).toBe(502)
    expect(r.json().error).not.toMatch(/Docker/)
  })

  test('an old "to install in Docker" row is installed in place by Install (same POST, no 409)', async () => {
    await store.save(sample({ id: 'kimi-code' }))
    const inside = join(dataDir, 'agents', 'mine', 'my-agent')
    await store.save(sample({ id: 'mine', source: 'custom', version: '', command: inside, keyFile: 'mine.key' }))
    const old = (await get('/api/agents')).agents.find((a: { id: string }) => a.id === 'kimi-code')
    expect(old).toMatchObject({ status: 'to install in Docker' })
    expect((await post('/api/agents', { id: 'kimi-code' })).statusCode).toBe(201)
    expect(runs).toHaveLength(1)
    expect(await store.get('kimi-code')).toMatchObject({ status: 'installed', keyFile: 'kimi.key', keyEnv: 'KIMI_API_KEY', version: '2.0.0' })
    expect((await post('/api/agents', { id: 'mine' })).statusCode).toBe(201)
    expect(await store.get('mine')).toMatchObject({ status: 'installed', command: inside, source: 'custom' })
    expect((await post('/api/agents', { id: 'mine' })).statusCode).toBe(409)
  })

  test('Install on a legacy custom row whose command is outside <dataDir>/agents/<id>/ → 400 "command must be inside the agent\'s folder", row unchanged', async () => {
    await store.save(sample({ id: 'mine', source: 'custom', version: '', command: '/x/my-agent', keyFile: 'mine.key' }))
    const r = await post('/api/agents', { id: 'mine' })
    expect(r.statusCode).toBe(400)
    expect(r.json().error).toBe(`command must be inside the agent's folder ${join(dataDir, 'agents', 'mine')}/`)
    expect(await store.get('mine')).toMatchObject({ status: 'to install in Docker', command: '/x/my-agent' })
  })

  test('the model listing goes through the launcher, as melchior', async () => {
    const seen: RunAs[] = []
    const rec: Launcher = { ...directLauncher, wrap: (as, s) => (seen.push(as), directLauncher.wrap(as, s)) }
    await app.close()
    await build({ launcher: rec, probeEnv: { FAKE_ACP_SCRIPT: script() } })
    await installFake()
    expect((await post('/api/agents/claude/models')).statusCode).toBe(200)
    expect(seen).toEqual(['melchior'])
  })

  test('with probeDir (Docker: melchior\'s models folder), the listing\'s folders are made there, handed to melchior through own.magusDir, and removed afterwards', async () => {
    const probeDir = mkdtempSync(join(tmpdir(), 'magi-probe-base-'))
    const given: string[] = []
    const own: Ownership = {
      magusDir: (id, p) => void given.push(`${id} ${p}`),
      lockedDir: () => {},
      readOnlyDir: () => {},
      sharedReadOnly: () => {},
      agentsReadOnly: () => {},
      synthDir: () => {},
    }
    let cfg = ''
    const rec: Launcher = {
      ...directLauncher,
      wrap: (as, s) => {
        cfg = s.env.CLAUDE_CONFIG_DIR!
        return directLauncher.wrap(as, s)
      },
    }
    try {
      await app.close()
      await build({ launcher: rec, probeDir, own, probeEnv: { FAKE_ACP_SCRIPT: script() } })
      await installFake()
      expect((await post('/api/agents/claude/models')).statusCode).toBe(200)
      const work = join(cfg, '..')
      expect(work.startsWith(probeDir + '/')).toBe(true)
      // magusDir is recursive: the listing's folder with its config and working folders inside.
      expect(given).toEqual([`melchior ${work}`])
      // Removed afterwards.
      expect(existsSync(work)).toBe(false)
    } finally {
      rmSync(probeDir, { recursive: true, force: true })
    }
  })

  test('C1 + Task 4 m1: melchior is reaped after the listing, before its folder is removed; a link planted there never leads the removal out', async () => {
    const probeDir = mkdtempSync(join(tmpdir(), 'magi-probe-base-'))
    const outside = mkdtempSync(join(tmpdir(), 'magi-outside-'))
    writeFileSync(join(outside, 'precious.txt'), 'keep\n')
    const events: string[] = []
    let work = ''
    const rec: Launcher = {
      // What a melchior process could plant in its listing folder: links to a folder outside it.
      wrap: (as, s) => {
        const cfg = s.env.CLAUDE_CONFIG_DIR!
        work = join(cfg, '..')
        symlinkSync(outside, join(cfg, 'escape'))
        symlinkSync(outside, join(work, 'cwd', 'escape'))
        return directLauncher.wrap(as, s)
      },
      reap: async (as) => void events.push(`reap ${as} ${existsSync(work) ? 'before removal' : 'after removal'}`),
    }
    try {
      await app.close()
      await build({ launcher: rec, probeDir, probeEnv: { FAKE_ACP_SCRIPT: script() } })
      await installFake()
      expect((await post('/api/agents/claude/models')).statusCode).toBe(200)
      expect(events).toEqual(['reap melchior before removal'])
      expect(existsSync(work)).toBe(false)
      expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('keep\n')
    } finally {
      rmSync(probeDir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test('Task 4 m1: a failed listing is reaped too; no reap while a Conversation melchior agent is alive (the reap would kill it)', async () => {
    const reaps: RunAs[] = []
    let busy = false
    const rec: Launcher = { ...directLauncher, reap: async (as) => void reaps.push(as) }
    await app.close()
    await build({ launcher: rec, melchiorBusy: () => busy, probeEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ steps: [{ expect: 'initialize', error: { code: -32000, message: 'auth required' } }] }) } })
    await installFake()
    expect((await post('/api/agents/claude/models')).statusCode).toBe(502)
    expect(reaps).toEqual(['melchior'])
    busy = true
    expect((await post('/api/agents/claude/models')).statusCode).toBe(502)
    expect(reaps).toEqual(['melchior'])
  })

  test('a host agent that is not installed: 409', async () => {
    await store.save(sample({ id: 'codex', keyFile: 'openai.key', keyEnv: 'CODEX_API_KEY' }))
    const r = await post('/api/agents/codex/models')
    expect(r.statusCode).toBe(409)
    expect(r.json().error).toMatch(/not installed/)
  })
})

describe('I3: the model list is filled on its own (after Install, after Update, when the key changes)', () => {
  const models = (values: string[]) =>
    JSON.stringify({
      steps: [
        { expect: 'initialize', reply: { protocolVersion: 1, agentCapabilities: {} } },
        { expect: 'session/new', reply: { sessionId: 's1', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: values[0], options: values.map((value) => ({ value, name: value })) }] } },
      ],
    })
  /** npm "installs" a launcher for the fake ACP agent where install() expects the package's bin. */
  const fakeNpm: InstallIo = {
    run: async (cmd, args, cwd, env) => {
      runs.push({ cmd, args, env })
      const bin = join(cwd, 'node_modules', '.bin')
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(bin, 'claude-acp'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}"\n`)
      chmodSync(join(bin, 'claude-acp'), 0o755)
    },
    download: io.download,
  }
  const row = async (id: string) => ((await get('/api/agents')).agents as Array<Record<string, any>>).find((a) => a.id === id)!

  test('Install lists the models itself: the row has them, no Refresh needed', async () => {
    writeFileSync(join(dataDir, 'anthropic.key'), 'sk-ant-api03-KEY-ONE-0000000000000000')
    await app.close()
    await build({ io: fakeNpm, probeEnv: { FAKE_ACP_SCRIPT: models(['opus', 'haiku']) } })
    const r = await post('/api/agents', { id: 'claude' })
    expect(r.statusCode).toBe(201)
    expect(r.json().agent).toMatchObject({ status: 'installed', models: ['opus', 'haiku'], modelsError: null, modelsStale: false })
    expect((await store.get('claude'))!.models).toEqual(['opus', 'haiku'])
    expect(await row('claude')).toMatchObject({ models: ['opus', 'haiku'], modelsError: null, modelsStale: false })
  })

  test('a failed automatic listing does not fail the Install: the row shows the redacted error, like the manual one', async () => {
    const key = 'sk-ant-api03-KEY-IN-THE-ERROR-000000000000'
    writeFileSync(join(dataDir, 'anthropic.key'), key)
    await app.close()
    await build({ io: fakeNpm, probeEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ steps: [{ expect: 'initialize', error: { code: -32000, message: `invalid key ${key}` } }] }) } })
    const r = await post('/api/agents', { id: 'claude' })
    expect(r.statusCode).toBe(201)
    expect(r.body).not.toContain(key)
    expect(r.json().agent).toMatchObject({ status: 'installed', models: null, modelsError: 'models: initialize failed: invalid key [key]', modelsStale: false })
    expect((await store.get('claude'))!.status).toBe('installed')
    const g = await app.inject({ method: 'GET', url: '/api/agents' })
    expect(g.body).not.toContain(key)
    expect(await row('claude')).toMatchObject({ modelsError: 'models: initialize failed: invalid key [key]', modelsStale: false })
    // The install with no launcher at all (the agent cannot even start) is still a success.
    await app.close()
    await build()
    const c = await post('/api/agents', { id: 'codex' })
    expect(c.statusCode).toBe(201)
    expect(c.json().agent.modelsError).toMatch(/^models: /)
  })

  test('Update lists the models again', async () => {
    writeFileSync(join(dataDir, 'anthropic.key'), 'sk-ant-api03-KEY-ONE-0000000000000000')
    await app.close()
    await build({ io: fakeNpm, probeEnv: { FAKE_ACP_SCRIPT: models(['opus']) } })
    await post('/api/agents', { id: 'claude' })
    registry = reg('1.1.0')
    await get('/api/agents/registry?refresh=1')
    await app.close()
    await build({ io: fakeNpm, probeEnv: { FAKE_ACP_SCRIPT: models(['opus', 'sonnet-new']) } })
    const r = await post('/api/agents/claude/update')
    expect(r.statusCode).toBe(200)
    expect(r.json().agent).toMatchObject({ version: '1.1.0', models: ['opus', 'sonnet-new'], modelsStale: false })
  })

  test('a changed key (or a key added after a failed listing) marks the row stale until it is listed again; a failed try is not retried in a loop', async () => {
    writeFileSync(join(dataDir, 'anthropic.key'), 'sk-ant-api03-KEY-ONE-0000000000000000')
    await app.close()
    await build({ io: fakeNpm, probeEnv: { FAKE_ACP_SCRIPT: models(['opus']) } })
    await post('/api/agents', { id: 'claude' })
    expect(await row('claude')).toMatchObject({ modelsStale: false })
    writeFileSync(join(dataDir, 'anthropic.key'), 'sk-ant-api03-KEY-TWO-IS-LONGER-000000000000000')
    expect(await row('claude')).toMatchObject({ modelsStale: true })
    expect((await post('/api/agents/claude/models')).statusCode).toBe(200)
    expect(await row('claude')).toMatchObject({ modelsStale: false })

    // A failing listing is tried once per key: not stale afterwards, its error stays on the row.
    await app.close()
    await build({ io: fakeNpm, probeEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ steps: [{ expect: 'initialize', error: { code: -1, message: 'auth required' } }] }) } })
    rmSync(join(dataDir, 'anthropic.key'))
    expect(await row('claude')).toMatchObject({ modelsStale: true })
    expect((await post('/api/agents/claude/models')).statusCode).toBe(502)
    expect(await row('claude')).toMatchObject({ modelsStale: false, modelsError: 'models: initialize failed: auth required' })
    writeFileSync(join(dataDir, 'anthropic.key'), 'sk-ant-api03-KEY-THREE-000000')
    expect(await row('claude')).toMatchObject({ modelsStale: true })
  })

  test('an agent installed before this change (models never listed with a known key) is stale once; one left in the old "to install in Docker" status and one never added never are', async () => {
    await store.save(sample({ id: 'claude', version: '1.0.0', status: 'installed', command: process.execPath, args: [FAKE], keyFile: 'anthropic.key', keyEnv: 'ANTHROPIC_API_KEY', models: ['old'] }))
    await store.save(sample({ id: 'gemini', keyFile: 'gemini.key', keyEnv: 'GEMINI_API_KEY' }))
    expect(await row('claude')).toMatchObject({ modelsStale: true, modelsError: null })
    expect(await row('gemini')).toMatchObject({ modelsStale: false })
    expect(await row('codex')).toMatchObject({ modelsStale: false })
  })
})

// Ticket 18: installs, updates and removals in the operations history.
describe('the operations history', () => {
  test('records an install, a failed install, an update and a removal, with the agent and versions only', async () => {
    const recorded: Array<{ kind: string; outcome: string; title: string; by: string; details?: Array<[string, string | number]> }> = []
    await app.close()
    await build({ ops: { record: async (e) => void recorded.push(e) } })
    expect((await post('/api/agents', { id: 'claude' })).statusCode).toBe(201)
    runFails = 'npm exploded'
    expect((await post('/api/agents', { id: 'codex' })).statusCode).toBe(502)
    runFails = null
    registry = reg('1.1.0')
    await app.inject({ method: 'GET', url: '/api/agents/registry?refresh=1' })
    expect((await post('/api/agents/claude/update')).statusCode).toBe(200)
    const g = await magi.get()
    for (const m of ['melchior', 'balthasar', 'casper'] as const) g.magi[m].agent = 'claude'
    expect((await magi.save(g)).ok).toBe(true)
    expect((await post('/api/agents', { custom: { id: 'mine', command: join(dataDir, 'agents', 'mine', 'a'), args: [], keyEnv: 'MINE_KEY', keyFile: 'mine.key' } })).statusCode).toBe(201)
    expect((await app.inject({ method: 'DELETE', url: '/api/agents/mine' })).statusCode).toBe(200)
    expect(recorded.map((e) => [e.kind, e.outcome, e.title, e.by])).toEqual([
      ['agent', 'ok', 'Agent installed · claude', 'user'],
      ['agent', 'failed', 'Agent install failed · codex', 'user'],
      ['agent', 'ok', 'Agent updated · claude', 'user'],
      ['agent', 'ok', 'Custom agent added · mine', 'user'],
      ['agent', 'ok', 'Agent removed · mine (key and presets deleted)', 'user'],
    ])
    expect(recorded[0]!.details).toEqual([['Agent', 'claude'], ['Version', '1.0.0']])
    expect(recorded[2]!.details).toEqual([['Agent', 'claude'], ['From', '1.0.0'], ['To', '1.1.0']])
    expect(recorded[1]!.details).toContainEqual(['Error', expect.stringContaining('npm exploded')])
  })
})

// Spec 2026-12-09-agent-keys-in-page: the API key set from Settings > Agents.
describe('PUT and DELETE /api/agents/:id/key (keys from the page)', () => {
  const PAGE = 'sk-proj-PAGE-KEY-0123456789abcdefghij'
  const FILE = 'sk-proj-FILE-KEY-9876543210zyxwvutsrq'
  const put = (id: string, payload?: unknown) => app.inject({ method: 'PUT', url: `/api/agents/${id}/key`, ...(payload === undefined ? {} : { payload: payload as object }) })
  const del = (id: string) => app.inject({ method: 'DELETE', url: `/api/agents/${id}/key` })
  const row = async (id: string) => ((await get('/api/agents')).agents as Array<Record<string, any>>).find((a) => a.id === id)!
  const codexSteps = (authOk = true) => [
    { expect: 'initialize', reply: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'api-key', name: 'API Key' }, { id: 'chat-gpt', name: 'ChatGPT' }] } },
    authOk ? { expect: 'authenticate', reply: {} } : { expect: 'authenticate', error: { code: -32000, message: `Incorrect API key provided: ${PAGE}` } },
    { expect: 'session/new', reply: { sessionId: 's1', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5' }] }] } },
  ]
  const installCodex = () =>
    store.save(sample({ id: 'codex', version: '1.0.0', status: 'installed', source: 'registry', command: process.execPath, args: [FAKE], keyFile: 'openai.key', keyEnv: 'CODEX_API_KEY' }))
  const readLog = (f: string) => readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l))

  test('Save on an installed Codex: stored sealed, never echoed, the listing gets it in env only (authenticate api-key), "Key OK"', async () => {
    const logFile = join(dataDir, 'fake.log')
    writeFileSync(join(dataDir, 'openai.key'), FILE)
    await app.close()
    await build({ probeEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ steps: codexSteps() }), FAKE_ACP_LOG: logFile } })
    await installCodex()
    const r = await put('codex', { key: PAGE })
    expect(r.statusCode).toBe(200)
    expect(r.body).not.toContain(PAGE)
    expect(r.json().check).toEqual({ status: 'ok' })
    expect(r.json().agent).toMatchObject({ id: 'codex', keyPresent: true, keySource: 'page', models: ['gpt-5'], modelsError: null, modelsStale: false })
    expect(typeof r.json().agent.keySavedAt).toBe('string')
    // The page key wins over the file: it is the one in the listing's environment, and in no message.
    const log = readLog(logFile)
    expect(log[0].env.CODEX_API_KEY).toBe(PAGE)
    expect(log[0].argv.join(' ')).not.toContain(PAGE)
    const ins = log.filter((l) => l.in).map((l) => l.in)
    expect(ins.map((m) => m.method)).toEqual(['initialize', 'authenticate', 'session/new'])
    expect(ins[1].params).toEqual({ methodId: 'api-key' })
    expect(JSON.stringify(ins)).not.toContain(PAGE)
    // Encrypted at rest; the list never carries it.
    const raw = (await pool.query<{ secret: Buffer }>("select secret from agent_keys where agent_id = 'codex'")).rows[0]!.secret
    expect(raw.includes(Buffer.from(PAGE))).toBe(false)
    const g = await app.inject({ method: 'GET', url: '/api/agents' })
    expect(g.body).not.toContain(PAGE)
    expect(g.body).not.toContain(FILE)
    expect(await row('codex')).toMatchObject({ keySource: 'page', keyFile: 'openai.key', modelsStale: false })
  })

  test('Remove key: the file is used again ("from file"); with no file there is no key; the next listing uses the file key', async () => {
    const logFile = join(dataDir, 'fake.log')
    writeFileSync(join(dataDir, 'openai.key'), FILE)
    await app.close()
    await build({ probeEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ steps: codexSteps() }), FAKE_ACP_LOG: logFile } })
    await installCodex()
    expect(await row('codex')).toMatchObject({ keyPresent: true, keySource: 'file', keySavedAt: null })
    expect((await put('codex', { key: PAGE })).statusCode).toBe(200)
    // The stamp follows the key in use: a removed page key makes the list stale again.
    const d = await del('codex')
    expect(d.statusCode).toBe(200)
    expect(d.body).not.toContain(PAGE)
    expect(d.json().agent).toMatchObject({ keyPresent: true, keySource: 'file', keySavedAt: null, modelsStale: true })
    expect(agentKeys.value('codex')).toBeNull()
    expect((await pool.query('select 1 from agent_keys')).rowCount).toBe(0)
    rmSync(logFile)
    expect((await post('/api/agents/codex/models')).statusCode).toBe(200)
    expect(readLog(logFile)[0].env.CODEX_API_KEY).toBe(FILE)
    rmSync(join(dataDir, 'openai.key'))
    expect(await row('codex')).toMatchObject({ keyPresent: false, keySource: null })
    // Removing again is harmless.
    expect((await del('codex')).statusCode).toBe(200)
  })

  test('Save on an agent not installed installs it first (the existing Install, no key in its environment), then checks the key', async () => {
    const fakeNpm: InstallIo = {
      run: async (cmd, args, cwd, env) => {
        runs.push({ cmd, args, env })
        const bin = join(cwd, 'node_modules', '.bin')
        mkdirSync(bin, { recursive: true })
        writeFileSync(join(bin, 'codex-acp'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}"\n`)
        chmodSync(join(bin, 'codex-acp'), 0o755)
      },
      download: io.download,
    }
    await app.close()
    await build({ io: fakeNpm, probeEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ steps: codexSteps() }) } })
    const r = await put('codex', { key: PAGE })
    expect(r.statusCode).toBe(200)
    expect(runs).toHaveLength(1)
    expect(JSON.stringify(runs)).not.toContain(PAGE)
    expect((await store.get('codex'))!).toMatchObject({ status: 'installed', version: '1.0.0', models: ['gpt-5'] })
    expect(r.json()).toMatchObject({ check: { status: 'ok' }, agent: { status: 'installed', keySource: 'page', models: ['gpt-5'] } })
    expect(changed).toBeGreaterThan(0)
  })

  test('a key the vendor rejects: saved anyway, the vendor error comes back redacted ("check": not ok), never the key', async () => {
    await app.close()
    await build({ probeEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ steps: codexSteps(false) }) } })
    await installCodex()
    const r = await put('codex', { key: PAGE })
    expect(r.statusCode).toBe(200)
    expect(r.body).not.toContain(PAGE)
    expect(r.json().check.status).toBe('failed')
    expect(r.json().check.error).toMatch(/API key authentication failed: Incorrect API key provided: \[key\]/)
    expect(r.json().agent).toMatchObject({ keySource: 'page' })
    expect(agentKeys.value('codex')).toBe(PAGE)
  })

  test('an install that fails: the key stays saved, the check says why', async () => {
    runFails = 'npm exploded'
    const r = await put('codex', { key: PAGE })
    expect(r.statusCode).toBe(200)
    expect(r.json().check).toEqual({ status: 'failed', error: expect.stringContaining('npm exploded') })
    expect(r.json().agent).toMatchObject({ status: 'not installed', keySource: 'page' })
  })

  /** The registry for registry URLs, the vendor's answer (`status`) for its model-list endpoint; every call recorded. */
  const vendorFetch = (status: number, calls: Array<{ url: string; headers: Record<string, string> }>) =>
    (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> })
      if (String(url).includes('/v1/models') || String(url).includes('/v1beta/models'))
        return { ok: status < 300, status, json: async () => ({}) } as unknown as Response
      return { ok: true, status: 200, json: async () => registry } as unknown as Response
    }) as unknown as typeof fetch
  const plainModels = JSON.stringify({
    steps: [
      { expect: 'initialize', reply: { protocolVersion: 1, agentCapabilities: {} } },
      { expect: 'session/new', reply: { sessionId: 's1', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'opus', options: [{ value: 'opus', name: 'Opus' }] }] } },
    ],
  })

  test('Claude Code and Gemini: "Key OK" only after the vendor model list accepted the key (header only); 401/403 is "key rejected"', async () => {
    for (const [id, keyFile, keyEnv, url, header] of [
      ['claude', 'anthropic.key', 'ANTHROPIC_API_KEY', 'https://api.anthropic.com/v1/models', 'x-api-key'],
      ['gemini', 'gemini.key', 'GEMINI_API_KEY', 'https://generativelanguage.googleapis.com/v1beta/models', 'x-goog-api-key'],
    ] as const) {
      for (const [status, check] of [
        [200, { status: 'ok' }],
        [401, { status: 'failed', error: 'key rejected' }],
        [403, { status: 'failed', error: 'key rejected' }],
        [500, { status: 'failed', error: 'could not check: HTTP 500' }],
      ] as const) {
        const calls: Array<{ url: string; headers: Record<string, string> }> = []
        await app.close()
        await build({ fetch: vendorFetch(status, calls), probeEnv: { FAKE_ACP_SCRIPT: plainModels } })
        await store.remove(id, []).catch(() => {})
        await store.save(sample({ id, version: '1.0.0', status: 'installed', source: 'registry', command: process.execPath, args: [FAKE], keyFile, keyEnv }))
        const r = await put(id, { key: PAGE })
        expect(r.statusCode).toBe(200)
        expect(r.json().check, `${id} ${status}`).toEqual(check)
        expect(r.body).not.toContain(PAGE)
        const v = calls.filter((c) => c.url === url)
        expect(v).toHaveLength(1)
        expect(v[0]!.headers[header]).toBe(PAGE)
        for (const c of calls) expect(c.url).not.toContain(PAGE)
      }
    }
  })

  test('an agent with no known check (a custom agent): "Key saved (not checked)", never "Key OK"; no vendor request', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = []
    const dir = join(dataDir, 'agents', 'mine')
    mkdirSync(dir, { recursive: true })
    const cmd = join(dir, 'acp')
    writeFileSync(cmd, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}"\n`)
    chmodSync(cmd, 0o755)
    await app.close()
    await build({ fetch: vendorFetch(200, calls), probeEnv: { FAKE_ACP_SCRIPT: plainModels } })
    await store.save(sample({ id: 'mine', source: 'custom', status: 'installed', version: '', command: cmd, args: [], keyFile: 'mine.key', keyEnv: 'MINE_KEY' }))
    const r = await put('mine', { key: PAGE })
    expect(r.statusCode).toBe(200)
    expect(r.json().check).toEqual({ status: 'unchecked' })
    expect(r.json().agent).toMatchObject({ keySource: 'page', models: ['opus'] })
    expect(calls).toHaveLength(0)
  })

  test('validation: a key is required, the edges are trimmed, whitespace inside is refused; an unknown agent is 404', async () => {
    await installCodex()
    for (const body of [undefined, {}, { key: 42 }, { key: '' }, { key: '   \n' }, { key: 'sk-proj abc' }, { key: 'sk-proj\nabc' }, { key: 'sk\tabc' }]) {
      const r = await put('codex', body)
      expect(r.statusCode, JSON.stringify(body)).toBe(400)
      expect(typeof r.json().error).toBe('string')
    }
    expect((await pool.query('select 1 from agent_keys')).rowCount).toBe(0)
    const u = await put('nobody', { key: PAGE })
    expect(u.statusCode).toBe(404)
    expect((await del('nobody')).statusCode).toBe(404)
    await app.close()
    await build({ probeEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ steps: codexSteps() }) } })
    expect((await put('codex', { key: `  ${PAGE} \n` })).statusCode).toBe(200)
    expect(agentKeys.value('codex')).toBe(PAGE)
  })

  test('no master key: nothing is stored, a clear error', async () => {
    await app.close()
    await build({ keys: new AgentKeyStore(pool, null) })
    await installCodex()
    const r = await put('codex', { key: PAGE })
    expect(r.statusCode).toBe(503)
    expect(r.json().error).toMatch(/master key/)
    expect(r.body).not.toContain(PAGE)
  })

  test('the Operations log: "Agent key set / changed / removed · <agent>" (credential), never the value', async () => {
    const recorded: Array<{ kind: string; outcome: string; title: string; by: string; details?: Array<[string, string | number]> }> = []
    await app.close()
    await build({ ops: { record: async (e) => void recorded.push(e) }, probeEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ steps: codexSteps(false) }) } })
    await installCodex()
    expect((await put('codex', { key: PAGE })).statusCode).toBe(200)
    expect((await put('codex', { key: `${PAGE}-2` })).statusCode).toBe(200)
    expect((await del('codex')).statusCode).toBe(200)
    expect((await del('codex')).statusCode).toBe(200)
    expect(recorded.map((e) => [e.kind, e.outcome, e.title, e.by])).toEqual([
      ['credential', 'ok', 'Agent key set · Codex', 'user'],
      ['credential', 'ok', 'Agent key changed · Codex', 'user'],
      ['credential', 'ok', 'Agent key removed · Codex', 'user'],
    ])
    for (const e of recorded) expect(e.details).toEqual([['Agent', 'codex']])
    expect(JSON.stringify(recorded)).not.toContain('PAGE-KEY')
  })

  test('the key never reaches the server log (console, stdout, stderr) on a good key, a rejected key or a failed install', async () => {
    const out: string[] = []
    const spies = [
      ...(['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')))),
      vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => (out.push(String(c)), true)),
      vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => (out.push(String(c)), true)),
    ]
    try {
      for (const ok of [true, false]) {
        await app.close()
        await build({ probeEnv: { FAKE_ACP_SCRIPT: JSON.stringify({ steps: codexSteps(ok) }) }, launcher: { ...directLauncher, reap: async () => { throw new Error('reap failed') } } })
        await store.remove('codex', []).catch(() => {})
        await installCodex()
        expect((await put('codex', { key: PAGE })).statusCode).toBe(200)
      }
      await store.remove('codex', [])
      runFails = `npm exploded`
      expect((await put('codex', { key: PAGE })).statusCode).toBe(200)
      expect((await del('codex')).statusCode).toBe(200)
    } finally {
      for (const s of spies) s.mockRestore()
    }
    // Something was logged (the failed reap), and none of it carries the key.
    expect(out.join('\n')).toMatch(/reap melchior/)
    expect(out.join('\n')).not.toContain('PAGE-KEY')
  })
})
