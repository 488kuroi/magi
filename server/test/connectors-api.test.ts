import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import type { Client } from '../src/connectors/types.js'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { buildApp, buildMcpApp } from '../src/http.js'
import { dropSessions, loggedIn } from './loggedIn.js'
import type { Hub } from '../src/hub.js'
import { McpTokens } from '../src/mcp.js'
import { ConnectorStore } from '../src/store/connectors.js'
import { EventStore } from '../src/store/events.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
const GOOD = { linear: 'lin_api_GOODSECRET', jira: 'jira_GOODSECRET', notion: 'ntn_GOODSECRET' }
const SECRETS = ['GOODSECRET', 'BADSECRET']

let pool: Pool
let app: FastifyInstance
let store: ConnectorStore
let verifies = 0
let changes = 0

// The vendor is the only fake here: it accepts the GOOD credentials and refuses the rest like the real clients do.
const fakeClient = (kind: 'linear' | 'jira' | 'notion', secret: Record<string, string>): Client => ({
  verify: async () => {
    verifies++
    const ok = kind === 'linear' ? secret.key === GOOD.linear : kind === 'jira' ? secret.token === GOOD.jira : secret.token === GOOD.notion
    if (!ok) throw new Error(`${{ linear: 'Linear', jira: 'Jira', notion: 'Notion' }[kind]} refused the credentials`)
    return kind === 'linear' ? { workspace: 'w', urlKey: '488kuroi', teams: ['488'], at: verifies } : { ok: true, at: verifies }
  },
  run: async () => 'x',
})

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(async () => {
  await dropSessions(pool)
  await pool.end()
})
beforeEach(async () => {
  await pool.query('truncate connectors, grants, connector_calls cascade')
  store = new ConnectorStore(pool, randomBytes(32))
  verifies = 0
  changes = 0
  app = await buildApp({
    pool,
    store: new EventStore(pool),
    hub: {} as Hub,
    projectId: 'p',
    connectors: { store, makeClient: fakeClient as never, tokens: new McpTokens(), runner: { call: async () => ({ ok: true, text: '' }) }, changed: async () => void changes++ },
  })
  await loggedIn(app, pool)
})
afterEach(() => app.close())

const req = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) => app.inject({ method, url, ...(payload !== undefined ? { payload } : {}) })
const bodies: string[] = []
const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) => {
  const r = await req(method, url, payload)
  bodies.push(r.body)
  return r
}
const linear = async () => (await call('GET', '/api/connectors')).json().find((c: { kind: string }) => c.kind === 'linear')

describe('Connectors API', () => {
  test('lists the three services, all not connected and all off', async () => {
    const list = (await call('GET', '/api/connectors')).json()
    expect(list.map((c: { kind: string }) => c.kind)).toEqual(['linear', 'jira', 'notion'])
    for (const c of list) expect(c).toEqual({ kind: c.kind, connected: false, usable: false, account: null, grants: { melchior: 'off', balthasar: 'off', casper: 'off' } })
  })

  test('connect with good credentials: 200, account shown, every Grant off', async () => {
    const r = await call('POST', '/api/connectors/linear', { key: GOOD.linear })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ kind: 'linear', connected: true, usable: true, account: { workspace: 'w', urlKey: '488kuroi', teams: ['488'], at: 1 }, grants: { melchior: 'off', balthasar: 'off', casper: 'off' } })
    expect(await store.secret('linear')).toEqual({ key: GOOD.linear })
  })

  test('bad credentials: 400 with the vendor message, nothing saved', async () => {
    const r = await call('POST', '/api/connectors/linear', { key: 'lin_api_BADSECRET' })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toEqual({ error: 'Linear refused the credentials' })
    expect((await linear()).connected).toBe(false)
  })

  test('jira and notion take their own fields; a missing field is 400 before any vendor call', async () => {
    expect((await call('POST', '/api/connectors/jira', { site: 'x.atlassian.net', email: 'a@b.c', token: GOOD.jira })).statusCode).toBe(200)
    expect((await call('POST', '/api/connectors/notion', { token: GOOD.notion })).statusCode).toBe(200)
    const before = verifies
    expect((await call('POST', '/api/connectors/jira', { site: 'x.atlassian.net', token: GOOD.jira })).statusCode).toBe(400)
    expect((await call('POST', '/api/connectors/linear', {})).statusCode).toBe(400)
    expect((await call('POST', '/api/connectors/google', { token: 't' })).statusCode).toBe(404)
    expect(verifies).toBe(before)
  })

  test('grants: off/read/write saved per Magus; anything else is 400', async () => {
    await call('POST', '/api/connectors/linear', { key: GOOD.linear })
    expect((await call('PUT', '/api/connectors/linear/grants', { melchior: 'write', balthasar: 'read', casper: 'off' })).statusCode).toBe(204)
    expect((await linear()).grants).toEqual({ melchior: 'write', balthasar: 'read', casper: 'off' })
    expect((await call('PUT', '/api/connectors/linear/grants', { melchior: 'admin', balthasar: 'read', casper: 'off' })).statusCode).toBe(400)
    expect((await call('PUT', '/api/connectors/linear/grants', { melchior: 'write' })).statusCode).toBe(400)
    expect((await linear()).grants).toEqual({ melchior: 'write', balthasar: 'read', casper: 'off' })
  })

  test('grants on a service that is not connected: 404', async () => {
    expect((await call('PUT', '/api/connectors/jira/grants', { melchior: 'read', balthasar: 'off', casper: 'off' })).statusCode).toBe(404)
  })

  test('test re-verifies the stored secret and refreshes the account', async () => {
    await call('POST', '/api/connectors/linear', { key: GOOD.linear })
    const r = await call('POST', '/api/connectors/linear/test')
    expect(r.statusCode).toBe(200)
    expect(r.json().account.at).toBe(2)
    expect((await linear()).account.at).toBe(2)
    expect((await call('POST', '/api/connectors/jira/test')).statusCode).toBe(404)
  })

  test('disconnect: 204 and the service shows not connected with Grants off', async () => {
    await call('POST', '/api/connectors/linear', { key: GOOD.linear })
    await call('PUT', '/api/connectors/linear/grants', { melchior: 'write', balthasar: 'read', casper: 'off' })
    expect((await call('DELETE', '/api/connectors/linear')).statusCode).toBe(204)
    expect(await linear()).toMatchObject({ connected: false, grants: { melchior: 'off', balthasar: 'off', casper: 'off' } })
  })

  test('no response of any route above carried a secret', () => {
    expect(bodies.length).toBeGreaterThan(10)
    for (const b of bodies) for (const s of SECRETS) expect(b).not.toContain(s)
  })

  test('D-08: /mcp is not on the web listener (404); it has its own app, with its own token', async () => {
    expect((await req('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' })).statusCode).toBe(404)
    const tokens = new McpTokens()
    const mcp = await buildMcpApp({ hub: {} as Hub, connectors: { store, makeClient: fakeClient as never, tokens, runner: { call: async () => ({ ok: true, text: '' }) } } })
    try {
      const ping = { jsonrpc: '2.0', id: 1, method: 'ping' }
      expect((await mcp.inject({ method: 'POST', url: '/mcp', payload: ping })).statusCode).toBe(401)
      const t = tokens.issue({ conversationId: 'c1', magus: 'melchior' })
      const ok = await mcp.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${t}` }, payload: ping })
      expect(ok.statusCode).toBe(200)
      expect(ok.json()).toMatchObject({ id: 1, result: {} })
      // Only /mcp there: no API route, and a foreign host name is refused as on the web listener (DNS rebinding).
      expect((await mcp.inject({ method: 'GET', url: '/api/conversations' })).statusCode).toBe(404)
      expect((await mcp.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${t}`, host: 'evil.example' }, payload: ping })).statusCode).toBe(403)
    } finally {
      await mcp.close()
    }
  })
})

// Live run 2026-11-13: a Grant change must reach the open Conversation (its Magi restart at their next turn).
describe('the open Conversation hears about Connector changes', () => {
  test('connect, Grant change and disconnect each notify once; a refused change does not', async () => {
    await call('POST', '/api/connectors/notion', { token: GOOD.notion })
    expect(changes).toBe(1)
    await call('PUT', '/api/connectors/notion/grants', { melchior: 'read', balthasar: 'read', casper: 'off' })
    expect(changes).toBe(2)
    await call('PUT', '/api/connectors/notion/grants', { melchior: 'all' })
    await call('POST', '/api/connectors/linear', { key: 'lin_api_BADSECRET' })
    expect(changes).toBe(2)
    await call('DELETE', '/api/connectors/notion')
    expect(changes).toBe(3)
  })
})
