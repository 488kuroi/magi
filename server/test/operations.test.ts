import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { LoginGate } from '../src/auth.js'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { buildApp, type ConnectorDeps } from '../src/http.js'
import type { Hub } from '../src/hub.js'
import { McpTokens } from '../src/mcp.js'
import { ensureProject } from '../src/store/conversations.js'
import { EventStore } from '../src/store/events.js'
import { McpStore } from '../src/store/mcps.js'
import { cleanText, listOperations, OperationLog, type OpEntry } from '../src/store/operations.js'
import { dropSessions, loggedIn } from './loggedIn.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
const PASSWORD = 'correct horse battery staple'
const SETUP_TOKEN = 'f'.repeat(48)
const LINEAR_KEY = 'lin_api_SENTINELlinearkey0123456789'
const MCP_SECRET = 'ghp_SENTINELmcpsecret987654321'

let pool: Pool
let app: FastifyInstance
let ops: OperationLog

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(async () => {
  await dropSessions(pool)
  await pool.end()
})
beforeEach(async () => {
  await pool.query('truncate operations, login, login_sessions, mcps')
  await pool.query('truncate projects, conversations, events, native_sessions cascade')
  ops = new OperationLog(pool)
})
afterEach(async () => {
  await app?.close()
})

const rows = async () => (await pool.query('select kind, outcome, title, by, details from operations order by id')).rows as Array<{ kind: string; outcome: string; title: string; by: string; details: [string, string][] }>

/** A fake Connector store: what the routes call, in memory. */
function fakeConnectors(): ConnectorDeps {
  const saved = new Map<string, { kind: string; usable: boolean; account: Record<string, unknown>; grants: Record<string, string> }>()
  return {
    store: {
      list: async () => [...saved.values()],
      save: async (kind: string, _secret: unknown, account: Record<string, unknown>) => void saved.set(kind, { kind, usable: true, account, grants: { melchior: 'off', balthasar: 'off', casper: 'off' } }),
      remove: async (kind: string) => void saved.delete(kind),
      setGrants: async () => {},
      secret: async () => null,
      setAccount: async () => {},
    } as never,
    makeClient: () => ({ verify: async () => ({ name: 'Ops workspace' }) }) as never,
    tokens: new McpTokens(),
    runner: { call: async () => ({ ok: true, text: '' }) },
  }
}

async function build(over: Partial<Parameters<typeof buildApp>[0]> = {}) {
  const project = await ensureProject(pool, '/tmp/ops', 'ops')
  const hub = { open: async () => ({ say: async () => {} }), interruptForArchive: async () => {}, deleteConversation: async () => {}, deletePrivate: async () => null } as unknown as Hub
  app = await buildApp({
    pool,
    store: new EventStore(pool),
    hub,
    projectId: project.id,
    connectors: fakeConnectors(),
    mcps: { store: new McpStore(pool, randomBytes(32)), pool: { tools: async () => [] } as never },
    loginGate: new LoginGate({ baseDelayMs: 1, maxDelayMs: 2 }),
    setupToken: { token: SETUP_TOKEN, done: () => {} },
    ops,
    ...over,
  })
  return app
}

describe('the operations store', () => {
  test('records a row with time, kind, outcome, title, who started it and ordered details', async () => {
    await ops.record({ kind: 'conversation', outcome: 'ok', title: 'Conversation created', by: 'user', details: [['Conversation', 'c-1'], ['Project', 'ops']] })
    const { items, next } = await listOperations(pool, {})
    expect(next).toBeNull()
    expect(items).toEqual([{ id: expect.any(String), at: expect.any(String), kind: 'conversation', outcome: 'ok', title: 'Conversation created', by: 'user', details: [['Conversation', 'c-1'], ['Project', 'ops']] }])
    expect(new Date(items[0]!.at).getTime()).toBeGreaterThan(Date.now() - 60_000)
  })

  test('append-only: a row can be neither changed nor deleted', async () => {
    await ops.record({ kind: 'login', outcome: 'ok', title: 'Logged in', by: 'user' })
    await expect(pool.query("update operations set title = 'x'")).rejects.toThrow(/append-only/)
    await expect(pool.query('delete from operations')).rejects.toThrow(/append-only/)
  })

  test('never keeps a secret: secret-named details are dropped, secret-shaped values are redacted', async () => {
    await ops.record({
      kind: 'credential',
      outcome: 'ok',
      title: `Connector added · Linear ${LINEAR_KEY}`,
      by: 'user',
      details: [['Connector', 'Linear'], ['Token', 'abc'], ['password', 'p'], ['API key', 'k'], ['Cookie', 'c'], ['Setup token', 's'], ['Note', `Bearer ${MCP_SECRET}`], ['Hash', 'a'.repeat(64)]],
    })
    const [r] = await rows()
    const raw = JSON.stringify(r)
    for (const s of [LINEAR_KEY, MCP_SECRET, 'a'.repeat(64)]) expect(raw).not.toContain(s)
    expect(r!.details.map(([k]) => k)).toEqual(['Connector', 'Note', 'Hash'])
    expect(cleanText('sk-ant-api03-abcdefghijklmnop')).toBe('[redacted]')
  })

  test('a failing write never throws: it is logged to the console', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = new OperationLog({ query: async () => Promise.reject(new Error('db down')) } as never)
    await expect(broken.record({ kind: 'login', outcome: 'ok', title: 'Logged in', by: 'user' })).resolves.toBeUndefined()
    expect(err).toHaveBeenCalledWith(expect.stringContaining('db down'))
    err.mockRestore()
  })

  test('filters by kinds and by problems, newest first, paged with a cursor', async () => {
    const add = (e: Partial<OpEntry> & { title: string }) => ops.record({ kind: 'conversation', outcome: 'ok', by: 'user', ...e })
    await add({ title: 'a' })
    await add({ title: 'b', kind: 'login', outcome: 'failed', by: '127.0.0.1' })
    await add({ title: 'c', kind: 'service', outcome: 'warn' })
    await add({ title: 'd' })
    await add({ title: 'e', kind: 'login' })
    const titles = (r: { items: Array<{ title: string }> }) => r.items.map((i) => i.title)
    expect(titles(await listOperations(pool, {}))).toEqual(['e', 'd', 'c', 'b', 'a'])
    expect(titles(await listOperations(pool, { kinds: ['login'] }))).toEqual(['e', 'b'])
    expect(titles(await listOperations(pool, { kinds: ['login', 'service'] }))).toEqual(['e', 'c', 'b'])
    expect(titles(await listOperations(pool, { onlyProblems: true }))).toEqual(['c', 'b'])
    expect(titles(await listOperations(pool, { kinds: ['login'], onlyProblems: true }))).toEqual(['b'])
    const p1 = await listOperations(pool, { limit: 2 })
    expect(titles(p1)).toEqual(['e', 'd'])
    expect(p1.next).toBe(p1.items[1]!.id)
    const p2 = await listOperations(pool, { limit: 2, before: p1.next! })
    expect(titles(p2)).toEqual(['c', 'b'])
    const p3 = await listOperations(pool, { limit: 2, before: p2.next! })
    expect(titles(p3)).toEqual(['a'])
    expect(p3.next).toBeNull()
  })
})

describe('GET /api/operations', () => {
  test('401 without login', async () => {
    await build()
    expect((await app.inject({ method: 'GET', url: '/api/operations' })).statusCode).toBe(401)
  })

  test('newest first, filters, paging and refusals of bad queries', async () => {
    await build()
    await loggedIn(app, pool)
    for (const [title, kind, outcome] of [['one', 'conversation', 'ok'], ['two', 'login', 'failed'], ['three', 'service', 'warn'], ['four', 'agent', 'ok']] as const)
      await ops.record({ kind, outcome, title, by: 'user' })
    const get = async (q: string) => (await app.inject({ method: 'GET', url: `/api/operations${q}` })).json()
    const titles = (r: { items: Array<{ title: string }> }) => r.items.map((i) => i.title)
    expect(titles(await get(''))).toEqual(['four', 'three', 'two', 'one'])
    expect(titles(await get('?kinds=login,service'))).toEqual(['three', 'two'])
    expect(titles(await get('?onlyProblems=1'))).toEqual(['three', 'two'])
    const p1 = await get('?limit=3')
    expect(titles(p1)).toEqual(['four', 'three', 'two'])
    expect(titles(await get(`?limit=3&before=${p1.next}`))).toEqual(['one'])
    for (const q of ['?kinds=export', '?limit=0', '?limit=x', '?before=abc', '?limit=1000'])
      expect((await app.inject({ method: 'GET', url: `/api/operations${q}` })).statusCode, q).toBe(400)
  })

  test('kinds=ticket lists only the ticket rows', async () => {
    await build()
    await loggedIn(app, pool)
    await ops.record({ kind: 'conversation', outcome: 'ok', title: 'Conversation created', by: 'user' })
    await ops.record({ kind: 'ticket', outcome: 'ok', title: 'Comment added · KAN-31 (Jira)', by: 'user', details: [['Tracker', 'Jira'], ['Ticket', 'KAN-31']] })
    await ops.record({ kind: 'ticket', outcome: 'failed', title: 'Status not changed · 488-5 (Linear)', by: 'CASPER' })
    const r = await app.inject({ method: 'GET', url: '/api/operations?kinds=ticket' })
    expect(r.statusCode).toBe(200)
    expect(r.json().items.map((i: { kind: string; title: string }) => [i.kind, i.title])).toEqual([
      ['ticket', 'Status not changed · 488-5 (Linear)'],
      ['ticket', 'Comment added · KAN-31 (Jira)'],
    ])
    expect(r.json().items[1].details).toEqual([['Tracker', 'Jira'], ['Ticket', 'KAN-31']])
  })
})

describe('the events MAGI records', () => {
  test('logins: first setup, a failed login (with its address), a login, a logout; no password or token in any row', async () => {
    await build()
    const setup = await app.inject({ method: 'POST', url: '/api/login/setup', payload: { password: PASSWORD, setupToken: SETUP_TOKEN } })
    expect(setup.statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'wrong password here' } })).statusCode).toBe(401)
    const ok = await app.inject({ method: 'POST', url: '/api/login', payload: { password: PASSWORD } })
    expect(ok.statusCode).toBe(200)
    const cookie = String(ok.headers['set-cookie']).split(';')[0]!
    const pageToken = ok.json().pageToken as string
    expect((await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie, 'x-magi-session': pageToken } })).statusCode).toBe(204)
    const r = await rows()
    expect(r.map((x) => [x.kind, x.outcome, x.title])).toEqual([
      ['login', 'ok', 'First setup: password set'],
      ['login', 'failed', 'Failed login'],
      ['login', 'ok', 'Logged in'],
      ['login', 'ok', 'Logged out'],
    ])
    expect(r[1]!.by).toBe('127.0.0.1')
    expect(r[2]!.by).toBe('user')
    const raw = JSON.stringify(r)
    for (const s of [PASSWORD, 'wrong password here', SETUP_TOKEN, cookie.split('=')[1]!, pageToken]) expect(raw).not.toContain(s)
  })

  test('a setup refused for a wrong setup token is a failed login row', async () => {
    await build()
    expect((await app.inject({ method: 'POST', url: '/api/login/setup', payload: { password: PASSWORD, setupToken: 'nope' } })).statusCode).toBe(403)
    const r = await rows()
    expect(r.map((x) => [x.kind, x.outcome, x.title, x.by])).toEqual([['login', 'failed', 'First setup refused: wrong setup token', '127.0.0.1']])
    expect(JSON.stringify(r)).not.toContain(PASSWORD)
  })

  test('Conversations: created, archived, unarchived, deleted', async () => {
    await build()
    await loggedIn(app, pool)
    const id = (await app.inject({ method: 'POST', url: '/api/conversations' })).json().id as string
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/archive` })).statusCode).toBe(204)
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/unarchive` })).statusCode).toBe(204)
    expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${id}` })).statusCode).toBe(204)
    const r = await rows()
    expect(r.map((x) => [x.kind, x.outcome, x.title, x.by])).toEqual([
      ['conversation', 'ok', 'Conversation created', 'user'],
      ['conversation', 'ok', 'Conversation archived', 'user'],
      ['conversation', 'ok', 'Conversation unarchived', 'user'],
      ['conversation', 'ok', 'Conversation deleted', 'user'],
    ])
    for (const x of r) expect(x.details).toContainEqual(['Conversation', id])
  })

  test("a Magus's private data deleted, and a delete refused (warn)", async () => {
    let why: string | null = null
    const hub = { deletePrivate: async () => why } as unknown as Hub
    await build({ hub })
    await loggedIn(app, pool)
    const id = (await app.inject({ method: 'POST', url: '/api/conversations' })).json().id as string
    expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${id}/magi/casper/private` })).statusCode).toBe(204)
    why = 'CASPER is in a running or queued turn'
    expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${id}/magi/casper/private` })).statusCode).toBe(409)
    const r = (await rows()).filter((x) => x.title.startsWith('Private'))
    expect(r.map((x) => [x.kind, x.outcome, x.title])).toEqual([
      ['conversation', 'ok', "Private data deleted · CASPER"],
      ['conversation', 'warn', "Private data not deleted · CASPER"],
    ])
    expect(r[1]!.details).toContainEqual(['Why', why])
  })

  test('an Apply to a plain folder stopped by conflicts is a warn row naming them', async () => {
    const hub = { applyFolder: async () => ({ ok: false, conflicts: [{ path: 'src/a.ts', why: 'you changed it since this Conversation began' }] }) } as unknown as Hub
    await build({ hub })
    await loggedIn(app, pool)
    const id = (await app.inject({ method: 'POST', url: '/api/conversations' })).json().id as string
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/apply`, payload: { sha: 'c'.repeat(40) } })).statusCode).toBe(200)
    const r = (await rows()).filter((x) => x.kind === 'apply')
    expect(r.map((x) => [x.outcome, x.title, x.by])).toEqual([['warn', 'Apply to folder stopped · 1 conflict', 'user']])
    expect(r[0]!.details).toContainEqual(['Conflicts', 'src/a.ts (you changed it since this Conversation began)'])
  })

  test('Connectors: added and removed, by name only, never the key', async () => {
    await build()
    await loggedIn(app, pool)
    expect((await app.inject({ method: 'POST', url: '/api/connectors/linear', payload: { key: LINEAR_KEY } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'DELETE', url: '/api/connectors/linear' })).statusCode).toBe(204)
    const r = await rows()
    expect(r.map((x) => [x.kind, x.outcome, x.title, x.by])).toEqual([
      ['credential', 'ok', 'Connector added · Linear', 'user'],
      ['credential', 'ok', 'Connector removed · Linear', 'user'],
    ])
    expect(JSON.stringify(r)).not.toContain(LINEAR_KEY)
  })

  test('MCPs: added, changed and removed, by name only, never an env or header value', async () => {
    await build()
    await loggedIn(app, pool)
    const off = { on: false, rules: null }
    const body = { name: 'github', connection: { command: 'gh-mcp', env: { TOKEN: MCP_SECRET } }, rules: {}, magi: { melchior: { on: true, rules: null }, balthasar: off, casper: off } }
    const saved = await app.inject({ method: 'POST', url: '/api/mcps', payload: body })
    expect(saved.statusCode).toBe(200)
    const id = saved.json().id as string
    expect((await app.inject({ method: 'POST', url: '/api/mcps', payload: { ...body, id, name: 'gh', connection: { command: 'gh-mcp', env: { TOKEN: `${MCP_SECRET}2` } } } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'DELETE', url: `/api/mcps/${id}` })).statusCode).toBe(204)
    const r = await rows()
    expect(r.map((x) => [x.kind, x.outcome, x.title])).toEqual([
      ['credential', 'ok', 'MCP added · github'],
      ['credential', 'ok', 'MCP changed · gh'],
      ['credential', 'ok', 'MCP removed · gh'],
    ])
    expect(JSON.stringify(r)).not.toContain(MCP_SECRET)
  })

  test('a failing log write does not fail the action', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    ops = new OperationLog({ query: async () => Promise.reject(new Error('operations table gone')) } as never)
    await build({ ops })
    const setup = await app.inject({ method: 'POST', url: '/api/login/setup', payload: { password: PASSWORD, setupToken: SETUP_TOKEN } })
    expect(setup.statusCode).toBe(200)
    await loggedIn(app, pool)
    const created = await app.inject({ method: 'POST', url: '/api/conversations' })
    expect(created.statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: '/api/connectors/linear', payload: { key: LINEAR_KEY } })).statusCode).toBe(200)
    expect(err).toHaveBeenCalled()
    err.mockRestore()
  })
})
