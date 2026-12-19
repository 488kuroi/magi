import { mkdtempSync, readFileSync, existsSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { MAGI_ENTRIES, parseRegistry, readRegistry, REGISTRY_URL } from '../src/agents/catalog.js'

const good = { id: 'a1', name: 'A1', version: '1.0.0', description: 'd', distribution: { npx: { package: 'a1@1.0.0', args: ['--acp'] } } }
const registry = (agents: unknown[]) => ({ version: '1.0.0', agents, extensions: {} })
const okFetch = (body: unknown, calls: string[] = []): typeof fetch =>
  (async (url: unknown) => {
    calls.push(String(url))
    return { ok: true, status: 200, json: async () => body } as Response
  }) as typeof fetch
const failFetch: typeof fetch = (async () => {
  throw new Error('offline')
}) as typeof fetch

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'magi-catalog-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const cachePath = () => join(dir, 'agents', 'registry.json')

describe('parseRegistry', () => {
  test('keeps valid agents and skips one with no id or no distribution', () => {
    const out = parseRegistry(registry([good, { ...good, id: '' }, { name: 'x', version: '1', distribution: { npx: { package: 'p' } } }, { ...good, id: 'nodist', distribution: undefined }, { ...good, id: 'emptydist', distribution: {} }, null, { ...good, id: 'b2' }]))
    expect(out.map((a) => a.id)).toEqual(['a1', 'b2'])
    expect(out[0]!.distribution.npx).toEqual({ package: 'a1@1.0.0', args: ['--acp'] })
  })

  test('a top level that is not {agents: []} throws "registry: …"', () => {
    for (const bad of [null, [], 'x', 3, {}, { agents: 'nope' }]) expect(() => parseRegistry(bad)).toThrow(/^registry: /)
  })
})

describe('readRegistry', () => {
  test('fetch ok → cache written with fetchedAt', async () => {
    const calls: string[] = []
    const r = await readRegistry(dir, okFetch(registry([good]), calls), true)
    expect(calls).toEqual([REGISTRY_URL])
    expect(REGISTRY_URL).toBe('https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json')
    expect(r.error).toBeUndefined()
    expect(r.agents.map((a) => a.id)).toEqual(['a1'])
    expect(r.fetchedAt).toMatch(/^\d{4}-\d\d-\d\dT/)
    const cache = JSON.parse(readFileSync(cachePath(), 'utf8'))
    expect(cache.fetchedAt).toBe(r.fetchedAt)
    expect(cache.agents.map((a: { id: string }) => a.id)).toEqual(['a1'])
  })

  test('fetch fails → last cache with its date and the error', async () => {
    const first = await readRegistry(dir, okFetch(registry([good])), true)
    const r = await readRegistry(dir, failFetch, true)
    expect(r.agents.map((a) => a.id)).toEqual(['a1'])
    expect(r.fetchedAt).toBe(first.fetchedAt)
    expect(r.error).toMatch(/offline/)
  })

  test('no cache and fetch fails → empty list with error, nothing written', async () => {
    const r = await readRegistry(dir, failFetch, true)
    expect(r).toEqual({ agents: [], fetchedAt: null, error: expect.stringMatching(/offline/) })
    expect(existsSync(cachePath())).toBe(false)
  })

  test('malformed JSON → old cache kept', async () => {
    const first = await readRegistry(dir, okFetch(registry([good])), true)
    const before = readFileSync(cachePath(), 'utf8')
    const r = await readRegistry(dir, okFetch({ nothing: true }), true)
    expect(r.error).toMatch(/registry: /)
    expect(r.agents.map((a) => a.id)).toEqual(['a1'])
    expect(r.fetchedAt).toBe(first.fetchedAt)
    expect(readFileSync(cachePath(), 'utf8')).toBe(before)
    const notJson = (async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json') } }) as unknown as Response) as typeof fetch
    const r2 = await readRegistry(dir, notJson, true)
    expect(r2.error).toMatch(/bad json/)
    expect(readFileSync(cachePath(), 'utf8')).toBe(before)
  })

  test('a non-ok HTTP status is an error', async () => {
    const r = await readRegistry(dir, (async () => ({ ok: false, status: 503 }) as Response) as typeof fetch, true)
    expect(r.error).toMatch(/503/)
    expect(r.agents).toEqual([])
  })

  test('refresh false uses the cache without fetching; with no cache it fetches', async () => {
    const calls: string[] = []
    await readRegistry(dir, okFetch(registry([good]), calls), false)
    expect(calls).toHaveLength(1)
    const r = await readRegistry(dir, okFetch(registry([]), calls), false)
    expect(calls).toHaveLength(1)
    expect(r.agents.map((a) => a.id)).toEqual(['a1'])
  })

  test('an unreadable cache counts as no cache', async () => {
    mkdirSync(join(dir, 'agents'), { recursive: true })
    writeFileSync(cachePath(), '{not json')
    const r = await readRegistry(dir, failFetch, false)
    expect(r.agents).toEqual([])
    expect(r.fetchedAt).toBeNull()
  })
})

describe('MAGI_ENTRIES', () => {
  test('three entries, none with a `where` (every agent runs in the container), key files as in config.ts', () => {
    const by = Object.fromEntries(MAGI_ENTRIES.map((e) => [e.id, e]))
    expect(Object.keys(by)).toEqual(['claude', 'codex', 'gemini'])
    for (const e of MAGI_ENTRIES) expect('where' in e).toBe(false)
    expect(by.claude!.keyFile).toBe('anthropic.key')
    expect(by.codex!.keyFile).toBe('openai.key')
    expect(by.gemini!.keyFile).toBe('gemini.key')
    expect(by.claude!.keyEnv).toBe('ANTHROPIC_API_KEY')
    expect(by.codex!.keyEnv).toBe('CODEX_API_KEY')
    expect(by.gemini!.keyEnv).toBe('GEMINI_API_KEY')
    expect(MAGI_ENTRIES.map((e) => [e.native, e.dialect])).toEqual([['claude', 'claude'], ['codex', 'codex'], ['gemini', 'gemini']])
    expect(MAGI_ENTRIES.map((e) => e.projectFile)).toEqual(['CLAUDE.md', null, null])
    expect(by.claude!.sessionMeta).toEqual({ claudeCode: { options: { settingSources: ['user'], allowDangerouslySkipPermissions: false } } })
    expect(by.codex!.sessionMeta).toBeNull()
    expect(by.gemini!.sessionMeta).toBeNull()
    expect(MAGI_ENTRIES.map((e) => e.tested)).toEqual([true, false, false])
  })
})
