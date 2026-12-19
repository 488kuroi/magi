import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import * as configModule from '../src/config.js'
import { agentsAvailable, KEY_FILE, loadConfig, mcpUrl, noKey, readKeys } from '../src/config.js'
import type { InstalledAgent } from '../src/store/agents.js'

const dirWithKey = (key: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'magi-cfg-'))
  writeFileSync(join(dir, 'anthropic.key'), key)
  return dir
}

describe('loadConfig: service ports', () => {
  const cfg = (extra: Record<string, string>) => loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), ...extra })

  test('the default pool is 5180-5189 and the default host 127.0.0.1', () => {
    const c = cfg({})
    expect(c.servicePorts).toEqual({ first: 5180, last: 5189 })
    expect(c.serviceHost).toBe('127.0.0.1')
  })

  test('a given range and host are used; an empty value means no services', () => {
    expect(cfg({ MAGI_SERVICE_PORTS: '6000-6004', MAGI_SERVICE_HOST: 'magi.local' })).toMatchObject({ servicePorts: { first: 6000, last: 6004 }, serviceHost: 'magi.local' })
    expect(cfg({ MAGI_SERVICE_PORTS: '' }).servicePorts).toBeNull()
  })

  test('a bad range stops MAGI and names the variable', () => {
    for (const bad of ['5189-5180', '1-30000', 'abc', '80-90', '1024-1050-1', '5180-70000']) {
      expect(() => cfg({ MAGI_SERVICE_PORTS: bad }), bad).toThrow(/MAGI_SERVICE_PORTS/)
    }
  })

  test('a range of exactly 20 ports is fine, 21 is not', () => {
    expect(cfg({ MAGI_SERVICE_PORTS: '5000-5019' }).servicePorts).toEqual({ first: 5000, last: 5019 })
    expect(() => cfg({ MAGI_SERVICE_PORTS: '5000-5020' })).toThrow(/MAGI_SERVICE_PORTS/)
  })

  test('S-24: a pool holding MAGI\'s own port (5175 or MAGI_PORT) is refused, naming the variables', () => {
    expect(() => cfg({ MAGI_SERVICE_PORTS: '5170-5179' })).toThrow(/MAGI_SERVICE_PORTS.*MAGI_PORT|MAGI_PORT.*MAGI_SERVICE_PORTS/)
    expect(() => cfg({ MAGI_SERVICE_PORTS: '6000-6004', MAGI_PORT: '6002' })).toThrow(/MAGI_SERVICE_PORTS.*MAGI_PORT|MAGI_PORT.*MAGI_SERVICE_PORTS/)
    expect(cfg({ MAGI_SERVICE_PORTS: '5177-5179' }).servicePorts).toEqual({ first: 5177, last: 5179 })
  })

  test('D-08: a pool holding the /mcp port (MAGI_MCP_PORT, 5176 by default) is refused, naming the variables', () => {
    expect(() => cfg({ MAGI_SERVICE_PORTS: '5176-5179' })).toThrow(/MAGI_SERVICE_PORTS.*MAGI_MCP_PORT/)
    expect(() => cfg({ MAGI_SERVICE_PORTS: '6000-6004', MAGI_MCP_PORT: '6003' })).toThrow(/MAGI_SERVICE_PORTS.*MAGI_MCP_PORT/)
    expect(cfg({ MAGI_SERVICE_PORTS: '5176-5179', MAGI_MCP_PORT: '6100' }).servicePorts).toEqual({ first: 5176, last: 5179 })
  })

  test('S-34: a whitespace-only MAGI_SERVICE_HOST falls back to 127.0.0.1, a padded one is trimmed', () => {
    expect(cfg({ MAGI_SERVICE_HOST: '   ' }).serviceHost).toBe('127.0.0.1')
    expect(cfg({ MAGI_SERVICE_HOST: ' magi.local ' }).serviceHost).toBe('magi.local')
  })
})

describe('loadConfig', () => {
  // Spec 2026-12-09-synthesizer-any-agent: the direct Anthropic call is removed, and with it the Synthesizer's Anthropic key and model in
  // the config (MAGI_SYNTH_MODEL) and the start message "No Anthropic key: the Synthesizer cannot answer…". A missing key file is no
  // start failure: the Synthesizer runs on the agent chosen on Settings > Magi.
  test('a missing key file is not a start failure; the config holds no Synthesizer key or model, and there is no start key note', () => {
    const dir = mkdtempSync(join(tmpdir(), 'magi-cfg-'))
    const c = loadConfig({ MAGI_DATA_DIR: dir, MAGI_SYNTH_MODEL: 'claude-sonnet-5-5' })
    expect('anthropicKey' in c).toBe(false)
    expect('synthModel' in c).toBe(false)
    expect('startKeyNote' in configModule).toBe(false)
  })

  test('env overrides defaults', () => {
    const c = loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_PORT: '6000' })
    expect(c.port).toBe(6000)
  })

  test('defaults: loopback host, port 5175, sample project under the data dir', () => {
    const dir = dirWithKey('k')
    const c = loadConfig({ MAGI_DATA_DIR: dir })
    expect(c.host).toBe('127.0.0.1')
    expect(c.port).toBe(5175)
    expect(c.budgetUsd).toBe('0.30')
    expect(c.projectDir).toBe(join(dir, 'projects', 'sample'))
    expect(c.databaseUrl).toBe('postgres://magi:magi@127.0.0.1:5433/magi')
    expect(c.listenHost).toBe('127.0.0.1')
  })

  test('MAGI_LISTEN_HOST sets the listen address only (the container publishes the port); host stays loopback', () => {
    const c = loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_LISTEN_HOST: '0.0.0.0' })
    expect(c.listenHost).toBe('0.0.0.0')
    expect(c.host).toBe('127.0.0.1')
  })
})

describe('D-08: the /mcp port', () => {
  const cfg = (extra: Record<string, string>) => loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), ...extra })
  test('the URL the Magi are given (agent configs, locked keys on the page) is on the /mcp port, never the web port', () => {
    expect(mcpUrl(cfg({}))).toBe('http://127.0.0.1:5176/mcp')
    expect(mcpUrl(cfg({ MAGI_PORT: '6000', MAGI_MCP_PORT: '6100', MAGI_LISTEN_HOST: '0.0.0.0' }))).toBe('http://127.0.0.1:6100/mcp')
  })
  test('default 5176, MAGI_MCP_PORT sets it', () => {
    expect(cfg({}).mcpPort).toBe(5176)
    expect(cfg({ MAGI_MCP_PORT: '6100' }).mcpPort).toBe(6100)
  })
  test('the same port as the web page, or not a port, stops MAGI and names the variable', () => {
    expect(() => cfg({ MAGI_MCP_PORT: '5175' })).toThrow(/MAGI_MCP_PORT.*MAGI_PORT/)
    expect(() => cfg({ MAGI_PORT: '6000', MAGI_MCP_PORT: '6000' })).toThrow(/MAGI_MCP_PORT.*MAGI_PORT/)
    for (const bad of ['', 'abc', '0', '70000', '51.5']) expect(() => cfg({ MAGI_MCP_PORT: bad }), bad).toThrow(/MAGI_MCP_PORT/)
  })
})

describe('B7: the budget', () => {
  for (const bad of ['NaN', 'abc', '', '  ', '0', '-1', 'Infinity']) {
    test(`MAGI_BUDGET_USD="${bad}" is rejected at load`, () => {
      expect(() => loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_BUDGET_USD: bad })).toThrow(/MAGI_BUDGET_USD/)
    })
  }
  test('a positive number is accepted and kept as given', () => {
    expect(loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_BUDGET_USD: '1.5' }).budgetUsd).toBe('1.5')
  })
})

describe('Docker is the only runtime', () => {
  test('MAGI_RUNTIME is ignored and runtime is gone', () => {
    const c = loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_RUNTIME: 'mac' })
    expect('runtime' in c).toBe(false)
  })

  test('keys are read from MAGI_KEYS_DIR (default: the data dir); the share dir defaults to null', () => {
    const data = mkdtempSync(join(tmpdir(), 'magi-data-'))
    const keys = dirWithKey('from-keys-dir')
    const c = loadConfig({ MAGI_DATA_DIR: data, MAGI_KEYS_DIR: keys, MAGI_SHARE_DIR: '/srv/magi-host/share' })
    expect(c.keysDir).toBe(keys)
    expect(c.shareDir).toBe('/srv/magi-host/share')
    const d = dirWithKey('k')
    const def = loadConfig({ MAGI_DATA_DIR: d })
    expect(def.keysDir).toBe(d)
    expect(def.shareDir).toBeNull()
    // Coordinator fix 2 (spec 2026-12-09): no anthropic.key file is no longer a start failure: the key may be saved from the page.
    expect(() => loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_KEYS_DIR: data })).not.toThrow()
  })

  test('MAGI_DATABASE_PASSWORD_FILE builds the URL; a missing file throws "database password file missing: <path>"', () => {
    const dir = mkdtempSync(join(tmpdir(), 'magi-pw-'))
    const file = join(dir, 'pg-password')
    writeFileSync(file, 'p@ss/w:rd#1\n')
    const c = loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_DATABASE_PASSWORD_FILE: file })
    expect(c.databaseUrl).toBe('postgres://magi:p%40ss%2Fw%3Ard%231@postgres:5432/magi')
    expect(loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_DATABASE_PASSWORD_FILE: file, MAGI_DATABASE_HOST: 'db1' }).databaseUrl).toBe('postgres://magi:p%40ss%2Fw%3Ard%231@db1:5432/magi')
    // MAGI_DATABASE_NAME: the check list's end-to-end server uses a database of its own (docker/check.sh); only plain names.
    expect(loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_DATABASE_PASSWORD_FILE: file, MAGI_DATABASE_NAME: 'magi_check_e2e' }).databaseUrl).toBe('postgres://magi:p%40ss%2Fw%3Ard%231@postgres:5432/magi_check_e2e')
    expect(() => loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_DATABASE_PASSWORD_FILE: file, MAGI_DATABASE_NAME: 'x/../y' })).toThrow('MAGI_DATABASE_NAME must be letters, digits and _')
    const gone = join(dir, 'nope')
    expect(() => loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_DATABASE_PASSWORD_FILE: gone })).toThrow(`database password file missing: ${gone}`)
    // An empty file is as good as none.
    writeFileSync(file, '\n')
    expect(() => loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_DATABASE_PASSWORD_FILE: file })).toThrow(`database password file missing: ${file}`)
    // MAGI_DATABASE_URL stays the way to point at another database when no password file is given.
    expect(loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_DATABASE_URL: 'postgres://x/y' }).databaseUrl).toBe('postgres://x/y')
  })

  test('S-37: with both the key and the password file missing, the password file error wins', () => {
    const empty = mkdtempSync(join(tmpdir(), 'magi-nokey-'))
    const gone = join(empty, 'pg-password')
    expect(() => loadConfig({ MAGI_DATA_DIR: empty, MAGI_DATABASE_PASSWORD_FILE: gone })).toThrow(`database password file missing: ${gone}`)
  })
})

describe('MAGI_PROJECT_FOLDER: a Project from a folder in the share (spec 2026-12-02 §6)', () => {
  const share = () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'magi-share-')))
    mkdirSync(join(d, 'my-repo', 'sub'), { recursive: true })
    return d
  }
  test('empty or missing → unset: the sample Project in the data dir', () => {
    const data = dirWithKey('k')
    const s = share()
    expect(loadConfig({ MAGI_DATA_DIR: data, MAGI_SHARE_DIR: s, MAGI_PROJECT_FOLDER: '' }).projectDir).toBe(join(data, 'projects', 'sample'))
    expect(loadConfig({ MAGI_DATA_DIR: data, MAGI_SHARE_DIR: s }).projectDir).toBe(join(data, 'projects', 'sample'))
    expect(loadConfig({ MAGI_DATA_DIR: data, MAGI_PROJECT_DIR: '' }).projectDir).toBe(join(data, 'projects', 'sample'))
  })
  test('a relative folder → that folder inside the share', () => {
    const s = share()
    expect(loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_SHARE_DIR: s, MAGI_PROJECT_FOLDER: 'my-repo' }).projectDir).toBe(join(s, 'my-repo'))
    expect(loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_SHARE_DIR: s, MAGI_PROJECT_FOLDER: 'my-repo/sub/' }).projectDir).toBe(join(s, 'my-repo', 'sub'))
  })
  test('absolute, `..`, a link out of the share, missing, or no share → a clear error at start', () => {
    const s = share()
    const out = realpathSync(mkdtempSync(join(tmpdir(), 'magi-out-')))
    symlinkSync(out, join(s, 'escape'))
    const load = (folder: string, shareDir: string | undefined = s) =>
      () => loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), ...(shareDir ? { MAGI_SHARE_DIR: shareDir } : {}), MAGI_PROJECT_FOLDER: folder })
    for (const bad of ['/etc', 'C:\\Work', 'c:/work', '..', '../x', 'my-repo/../..', 'my-repo/../../x', 'my-repo\\sub'])
      expect(load(bad), bad).toThrow(/^MAGI_PROJECT_FOLDER must be a folder inside the shared folder, written relative to it/)
    expect(load('escape')).toThrow(/^MAGI_PROJECT_FOLDER .* is outside the shared folder/)
    expect(load('nope')).toThrow(/^MAGI_PROJECT_FOLDER: no folder nope in the shared folder/)
    expect(load('my-repo', '')).toThrow(/^MAGI_PROJECT_FOLDER needs MAGI_SHARE_DIR/)
  })
  test('S-35: the share root itself (`.` or a link to it) is refused: the Project is a folder inside it', () => {
    const s = share()
    symlinkSync(s, join(s, 'root-link'))
    const load = (folder: string) => () => loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_SHARE_DIR: s, MAGI_PROJECT_FOLDER: folder })
    for (const f of ['.', './', 'root-link']) expect(load(f), f).toThrow(/^MAGI_PROJECT_FOLDER .*is the shared folder itself/)
  })
  test('S-36: the checked real folder is returned, so re-pointing a link after start does not move the Project', () => {
    const s = share()
    symlinkSync(join(s, 'my-repo', 'sub'), join(s, 'link'))
    expect(loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_SHARE_DIR: s, MAGI_PROJECT_FOLDER: 'link' }).projectDir).toBe(join(s, 'my-repo', 'sub'))
  })
})

const agent = (id: string, over: Partial<InstalledAgent> = {}): InstalledAgent => ({
  id, version: '1', source: 'registry', status: 'installed', command: exe(), args: [], keyFile: `${id}.key`, keyEnv: 'K', models: null, ...over,
})
/** An executable file (the installed adapter). */
function exe(): string {
  const d = mkdtempSync(join(tmpdir(), 'magi-bin-'))
  writeFileSync(join(d, 'acp'), '#!/bin/sh\n')
  chmodSync(join(d, 'acp'), 0o755)
  return join(d, 'acp')
}

describe('key files from the catalog and the store', () => {
  test('KEY_FILE comes from the MAGI entries', () => {
    expect(KEY_FILE).toMatchObject({ claude: 'anthropic.key', codex: 'openai.key', gemini: 'gemini.key' })
  })
  test('readKeys: the MAGI entries, read and trimmed like anthropic.key; a missing file means null', () => {
    const dir = dirWithKey('k')
    expect(readKeys(dir)).toEqual({ claude: 'k', codex: null, gemini: null })
    writeFileSync(join(dir, 'openai.key'), ' o \n')
    writeFileSync(join(dir, 'gemini.key'), 'g\n')
    expect(readKeys(dir)).toEqual({ claude: 'k', codex: 'o', gemini: 'g' })
  })
  test('readKeys: an installed agent without a MAGI entry is read from its own key file', () => {
    const dir = dirWithKey('k')
    writeFileSync(join(dir, 'kimi.key'), ' km \n')
    expect(readKeys(dir, [agent('kimi-code', { keyFile: 'kimi.key' })])['kimi-code']).toBe('km')
    expect(readKeys(dir, [agent('other', { keyFile: 'missing.key' })]).other).toBeNull()
  })
  test('B1: readKeys reads the files at each call, so a key added later is seen without a restart', () => {
    const dir = dirWithKey('k')
    expect(readKeys(dir).codex).toBeNull()
    writeFileSync(join(dir, 'openai.key'), 'late-key')
    expect(readKeys(dir).codex).toBe('late-key')
  })
  test('spec 2026-12-09: a key saved from the page wins over the key file; with none saved, the file is used', () => {
    const dir = dirWithKey('k-file')
    writeFileSync(join(dir, 'openai.key'), 'o-file')
    const page: Record<string, string> = { codex: 'o-page', 'kimi-code': 'km-page' }
    const stored = (id: string) => page[id] ?? null
    const k = readKeys(dir, [agent('kimi-code', { keyFile: 'kimi.key' })], stored)
    expect(k).toEqual({ claude: 'k-file', codex: 'o-page', gemini: null, 'kimi-code': 'km-page' })
    delete page.codex
    expect(readKeys(dir, [], stored).codex).toBe('o-file')
  })
})

describe('agentsAvailable', () => {
  const keys = { claude: 'k', codex: 'o', gemini: 'g', 'kimi-code': 'km' }

  test('available: a host entry, installed, with its key', () => {
    const a = agentsAvailable([agent('claude'), agent('codex')], keys, '/d', '/nowhere')
    expect(a.claude).toEqual({ available: true })
    expect(a.codex).toEqual({ available: true })
  })

  test('every MAGI entry is listed; one not installed says to press Install', () => {
    const a = agentsAvailable([], keys, '/d', '/nowhere')
    expect(Object.keys(a).sort()).toEqual(['claude', 'codex', 'gemini'])
    expect(a.claude).toEqual({ available: false, why: 'adapter not installed: press Install on the Agents page' })
    expect(agentsAvailable([agent('claude', { status: 'to install in Docker' })], keys, '/d', '/nowhere').claude).toEqual({
      available: false, why: 'adapter not installed: press Install on the Agents page',
    })
  })

  test('an installed adapter whose command is gone counts as not installed', () => {
    const a = agentsAvailable([agent('claude', { command: '/nonexistent/acp' })], keys, '/d', '/nowhere')
    expect(a.claude).toEqual({ available: false, why: 'adapter not installed: press Install on the Agents page' })
  })

  test('gemini and an agent without a MAGI entry are available once installed (no DOCKER_ONLY)', () => {
    const a = agentsAvailable([agent('gemini'), agent('kimi-code')], keys, '/d', '/nowhere')
    expect(a.gemini).toEqual({ available: true })
    expect(a['kimi-code']).toEqual({ available: true })
  })

  test('B3: a missing or empty key says where to put it, without the key', () => {
    const a = agentsAvailable([agent('claude'), agent('codex')], { claude: '', codex: null, gemini: null }, '/d', '/nowhere')
    // Coordinator fix 3 (spec 2026-12-09): the text points to Settings > Agents, and still names the file.
    expect(a.claude).toEqual({ available: false, why: 'no key: set it on Settings > Agents, or put it in /d/anthropic.key' })
    expect(a.codex).toEqual({ available: false, why: 'no key: set it on Settings > Agents, or put it in /d/openai.key' })
    const k = agentsAvailable([agent('kimi-code', { keyFile: 'kimi.key' })], {}, '/d', '/nowhere')
    expect(k['kimi-code']).toEqual({ available: false, why: 'no key: set it on Settings > Agents, or put it in /d/kimi.key' })
    expect(noKey('/d/x.key')).toBe('no key: set it on Settings > Agents, or put it in /d/x.key')
  })

  test('a custom agent whose command is outside its folder is listed as not available (the start refusal, with the data dir)', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'magi-avail-'))
    mkdirSync(join(dataDir, 'agents', 'my-agent'), { recursive: true })
    const a = agentsAvailable([agent('my-agent', { source: 'custom', command: exe() })], { 'my-agent': 'k' }, '/d', dataDir)
    expect(a['my-agent']).toEqual({ available: false, why: `command must be inside the agent's folder ${join(dataDir, 'agents', 'my-agent')}/` })
  })
})

describe('loadConfig: plain-folder size cap (S-07 ruling 6)', () => {
  const cfg = (extra: Record<string, string>) => loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), ...extra })
  test('defaults to 500 MB and 50 000 files; MAGI_FOLDER_MAX_MB and MAGI_FOLDER_MAX_FILES raise them; a bad value is refused', () => {
    expect(cfg({}).folderLimits).toEqual({ maxBytes: 500 * 1024 * 1024, maxFiles: 50_000 })
    expect(cfg({ MAGI_FOLDER_MAX_MB: '2048', MAGI_FOLDER_MAX_FILES: '200000' }).folderLimits).toEqual({ maxBytes: 2048 * 1024 * 1024, maxFiles: 200_000 })
    for (const bad of ['0', '-1', 'abc', '1.5'])
      expect(() => cfg({ MAGI_FOLDER_MAX_MB: bad }), bad).toThrow(/MAGI_FOLDER_MAX_MB/)
    expect(() => cfg({ MAGI_FOLDER_MAX_FILES: 'x' })).toThrow(/MAGI_FOLDER_MAX_FILES/)
  })
})

// Spec 2026-12-19-initial-password: the value is taken out of the process environment at start, so nothing MAGI starts inherits it.
describe('takeInitialPassword', () => {
  test('returns the value and removes it from the environment it was given', () => {
    const env: NodeJS.ProcessEnv = { MAGI_INITIAL_PASSWORD: 'a long initial password', PATH: '/bin' }
    expect(configModule.takeInitialPassword(env)).toBe('a long initial password')
    expect('MAGI_INITIAL_PASSWORD' in env).toBe(false)
    expect(env.PATH).toBe('/bin')
  })
  test('an unset or empty key is null', () => {
    expect(configModule.takeInitialPassword({})).toBeNull()
    const env: NodeJS.ProcessEnv = { MAGI_INITIAL_PASSWORD: '' }
    expect(configModule.takeInitialPassword(env)).toBeNull()
    expect('MAGI_INITIAL_PASSWORD' in env).toBe(false)
  })
  test('loadConfig never carries it', () => {
    const c = loadConfig({ MAGI_DATA_DIR: dirWithKey('k'), MAGI_INITIAL_PASSWORD: 'a long initial password' })
    expect(JSON.stringify(c)).not.toContain('a long initial password')
  })
})
