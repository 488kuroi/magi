// Spec 2026-12-08-ticket-to-conversation: a Conversation linked to a tracker Ticket, its requirements snapshot, and how it reaches the Magi.
// The tracker is stubbed at the client boundary (trackerFor), as tickets-api.test.ts does; the Magi are fake agents (no model call).
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import type { Agent, AgentEvent, AgentStart, Content, MagusId } from '../src/agents/types.js'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { buildApp } from '../src/http.js'
import { configFromStore, Hub } from '../src/hub.js'
import { ConnectorStore } from '../src/store/connectors.js'
import { createConversation, ensureProject } from '../src/store/conversations.js'
import { EventStore } from '../src/store/events.js'
import { MagiConfigStore } from '../src/store/magiConfig.js'
import type { Source, TicketFull, Tracker } from '../src/tickets/types.js'
import { dropSessions, loggedIn } from './loggedIn.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
const SECRET = 'SECRET9TICKETLINK'
const IDS: MagusId[] = ['melchior', 'balthasar', 'casper']

class FakeAgent implements Agent {
  sent: Content[] = []
  constructor(readonly id: MagusId) {}
  alive = () => true
  send = (c: Content) => void this.sent.push(c)
  interrupt = () => {}
  answer = () => {}
  stop = async () => {}
  on = (_fn: (e: AgentEvent) => void) => {}
}

const FULL: TicketFull = {
  source: 'jira',
  key: 'KAN-31',
  title: 'Export the report',
  status: 'Todo',
  assignee: null,
  updatedAt: '2026-12-08T09:00:00.000Z',
  url: 'https://me.atlassian.net/browse/KAN-31',
  project: { key: 'KAN', name: 'Kanban' },
  md: '## Acceptance criteria\n- CSV export of the monthly report',
  lossy: [],
  files: [{ id: 'f1', name: 'mockup.png', size: 3, author: 'Me', createdAt: '2026-12-08T09:00:00.000Z', url: 'https://me.atlassian.net/rest/api/3/attachment/content/1' }],
  comments: [{ id: 'c1', author: null, mine: false, createdAt: '2026-12-08T09:00:00.000Z', edited: false, md: 'COMMENT TEXT NOT IN SNAPSHOT', lossy: [] }],
  statusChoices: [],
  assigneeChoices: [],
}

let pool: Pool
let app: FastifyInstance
let hub: Hub
let store: EventStore
let connectors: ConnectorStore
let agents: Record<string, FakeAgent>
let projectId: string
let gets: string[]
let getFails: string | null
const bodies: string[] = []

const tracker = (source: Source): Tracker =>
  ({
    source,
    fileHost: 'me.atlassian.net',
    get: async (key: string) => {
      gets.push(`${source}:${key}`)
      if (getFails) throw new Error(getFails)
      return { ...FULL, source, key }
    },
  }) as unknown as Tracker

const makeHub = () =>
  new Hub({
    pool,
    store,
    startFor: () => (s: AgentStart) => (agents[s.id] = new FakeAgent(s.id)),
    configFor: configFromStore(new MagiConfigStore(pool)),
    keys: () => ({ claude: 'k', codex: 'k', gemini: 'k' }),
    available: () => ({ claude: { available: true }, codex: { available: true }, gemini: { available: true } }),
    dataDir: mkdtempSync(join(tmpdir(), 'magi-tc-')),
    synth: async () => ({ text: 'merged', model: 'm', costUsd: 0 }),
    prepare: async () => Object.fromEntries(IDS.map((id) => [id, { cwd: `/w/${id}`, configDir: mkdtempSync(join(tmpdir(), `magi-tc-${id}-`)) }])) as never,
    budgetUsd: '0.30',
  })

const build = async () => {
  app = await buildApp({ pool, store, hub, projectId, tickets: { pool, store: connectors, trackerFor: (kind) => tracker(kind) } })
  await loggedIn(app, pool)
}

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(async () => {
  for (const b of bodies) expect(b).not.toContain(SECRET)
  await dropSessions(pool)
  await pool.end()
})
beforeEach(async () => {
  await pool.query('truncate projects, conversations, events, native_sessions, connectors, grants, connector_calls, operations cascade')
  await pool.query('truncate magi_general, magi_magus_config, agents')
  agents = {}
  gets = []
  getFails = null
  store = new EventStore(pool)
  connectors = new ConnectorStore(pool, randomBytes(32))
  await connectors.save('jira', { site: 'me.atlassian.net', email: 'e@x', token: `jira_${SECRET}` }, {})
  projectId = (await ensureProject(pool, '/tmp/sample', 'sample')).id
  hub = makeHub()
  await build()
})
afterEach(async () => {
  await hub.stop()
  await app.close()
})

type M = 'GET' | 'POST'
const call = async (method: M, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}) })
  bodies.push(r.body)
  return r
}
const createLinked = async (key = 'KAN-31') => call('POST', '/api/conversations', { ticket: { source: 'jira', key } })
const opRows = async () => (await pool.query('select kind, outcome, title, by, details from operations order by id')).rows
const texts = (c: Content) => c.map((b) => (b.type === 'text' ? b.text : b.type))
const LINE = 'Ticket KAN-31 linked · requirements snapshot saved'
const LINK = { source: 'jira', key: 'KAN-31', title: 'Export the report', url: 'https://me.atlassian.net/browse/KAN-31' }

describe('a Conversation created from a Ticket', () => {
  test('is linked with the snapshot (no comments), logged, and its stream says so; nothing goes to the Magi', async () => {
    const r = await createLinked('kan-31')
    expect(r.statusCode).toBe(200)
    const id = r.json().id as string
    expect(gets).toEqual(['jira:KAN-31'])
    const row = (await pool.query('select source, key, title, url, snapshot from conversation_tickets where conversation_id = $1', [id])).rows[0]
    expect(row).toEqual({ ...LINK, snapshot: { title: 'Export the report', md: FULL.md, files: [{ name: 'mockup.png', url: FULL.files[0]!.url }] } })
    expect(JSON.stringify(row)).not.toContain('COMMENT TEXT')
    expect(await opRows()).toEqual([
      { kind: 'conversation', outcome: 'ok', title: 'Conversation created', by: 'user', details: [['Conversation', id]] },
      { kind: 'conversation', outcome: 'ok', title: 'Ticket KAN-31 linked', by: 'user', details: [['Conversation', id], ['Ticket', 'KAN-31'], ['Tracker', 'Jira']] },
    ])
    expect(JSON.stringify(await opRows())).not.toContain('Acceptance criteria')
    const events = await store.list(id)
    expect(events.filter((e) => e.type === 'system')).toEqual([expect.objectContaining({ text: LINE, ticket: LINK })])
    expect(JSON.stringify(events)).not.toContain('Acceptance criteria')
    expect(Object.keys(agents)).toEqual([])
  })

  test('a tracker read failure creates nothing and returns the tracker error; an unconnected tracker is 404 by name', async () => {
    getFails = 'Issue does not exist or you do not have permission to see it.'
    const r = await createLinked()
    expect([r.statusCode, r.json().error]).toEqual([502, 'Issue does not exist or you do not have permission to see it.'])
    expect((await pool.query('select count(*)::int as n from conversations')).rows[0].n).toBe(0)
    expect(await opRows()).toEqual([])
    getFails = null
    const l = await call('POST', '/api/conversations', { ticket: { source: 'linear', key: '488-1' } })
    expect([l.statusCode, l.json().error]).toEqual([404, 'Linear is not connected'])
    expect((await pool.query('select count(*)::int as n from conversations')).rows[0].n).toBe(0)
  })

  test('a bad Ticket reference is refused before the tracker', async () => {
    for (const ticket of [{ source: 'notion', key: 'KAN-31' }, { source: 'jira', key: 'not a key' }, 'KAN-31']) {
      const r = await call('POST', '/api/conversations', { ticket })
      expect(r.statusCode).toBeGreaterThanOrEqual(400)
      expect(r.statusCode).toBeLessThan(500)
    }
    expect(gets).toEqual([])
  })

  test('a plain create still makes a free Conversation', async () => {
    const r = await call('POST', '/api/conversations')
    expect(r.statusCode).toBe(200)
    expect((await call('GET', `/api/conversations/${r.json().id}`)).json()).toMatchObject({ ticket: null })
  })
})

describe('linking a Ticket to an existing Conversation', () => {
  test('a free Conversation gains the Ticket; a second link is 409 and the first stays', async () => {
    const id = (await call('POST', '/api/conversations')).json().id as string
    const r = await call('POST', `/api/conversations/${id}/ticket`, { source: 'jira', key: 'KAN-31' })
    expect([r.statusCode, r.json()]).toEqual([200, LINK])
    const again = await call('POST', `/api/conversations/${id}/ticket`, { source: 'jira', key: 'KAN-32' })
    expect(again.statusCode).toBe(409)
    expect(again.json().error).toMatch(/already linked to Ticket KAN-31/)
    expect((await call('GET', `/api/conversations/${id}`)).json().ticket).toEqual(LINK)
    expect((await opRows()).filter((o) => o.title.startsWith('Ticket')).length).toBe(1)
  })

  test('a tracker failure links nothing', async () => {
    const id = (await call('POST', '/api/conversations')).json().id as string
    getFails = 'boom'
    const r = await call('POST', `/api/conversations/${id}/ticket`, { source: 'jira', key: 'KAN-31' })
    expect([r.statusCode, r.json().error]).toEqual([502, 'boom'])
    expect((await call('GET', `/api/conversations/${id}`)).json().ticket).toBeNull()
    expect((await store.list(id)).filter((e) => e.type === 'system')).toEqual([])
  })

  test("another Project's Conversation is no longer refused (spec 2026-12-18-several-projects); an unknown one is 404, before the tracker", async () => {
    const older = await ensureProject(pool, '/tmp/older', 'older')
    const theirs = (await createConversation(pool, older.id)).id
    expect((await call('GET', `/api/conversations/${theirs}`)).statusCode).toBe(200)
    expect((await call('POST', `/api/conversations/${theirs}/ticket`, { source: 'jira', key: 'KAN-31' })).statusCode).toBe(200)
    gets.length = 0
    expect((await call('POST', '/api/conversations/nope/ticket', { source: 'jira', key: 'KAN-31' })).statusCode).toBe(404)
    expect(gets).toEqual([])
  })

  test('the routes need the login cookie and the page token', async () => {
    const id = (await call('POST', '/api/conversations')).json().id as string
    const anon = { cookie: '', 'x-magi-session': '' }
    for (const [method, url] of [
      ['POST', `/api/conversations/${id}/ticket`],
      ['GET', `/api/conversations/${id}`],
      ['GET', '/api/tickets/jira/KAN-31/conversations'],
    ] as Array<[M, string]>) {
      const r = await app.inject({ method, url, headers: anon, ...(method === 'POST' ? { payload: { source: 'jira', key: 'KAN-31' } } : {}) })
      expect([url, r.statusCode]).toEqual([url, 401])
    }
    const r = await app.inject({ method: 'POST', url: '/api/conversations', headers: anon, payload: { ticket: { source: 'jira', key: 'KAN-31' } } })
    expect(r.statusCode).toBe(401)
    expect(gets).toEqual([])
  })
})

describe('the Ticket in the lists', () => {
  test("the Conversation list and the Ticket's Conversations name the link", async () => {
    const linked = (await createLinked()).json().id as string
    const free = (await call('POST', '/api/conversations')).json().id as string
    const list = (await call('GET', '/api/conversations')).json() as Array<{ id: string; ticket: unknown }>
    expect(list.find((c) => c.id === linked)!.ticket).toEqual(LINK)
    expect(list.find((c) => c.id === free)!.ticket).toBeNull()
    expect((await call('GET', '/api/tickets/jira/KAN-31/conversations')).json()).toEqual([{ id: linked, title: '', status: 'active' }])
    expect((await call('GET', '/api/tickets/jira/KAN-99/conversations')).json()).toEqual([])
    expect((await call('GET', `/api/conversations/${linked}`)).json()).toEqual({ id: linked, title: '', status: 'active', ticket: LINK })
  })
})

describe('what the Magi receive', () => {
  const say = (id: string, text: string, to = 'all') => call('POST', `/api/conversations/${id}/say`, { text, to, fileIds: [] })

  test('the first message after the link carries the snapshot as its own block, marked as the Ticket\'s; the others wait for their own', async () => {
    const id = (await createLinked()).json().id as string
    expect((await say(id, 'Start with the CSV part', 'casper')).statusCode).toBe(204)
    const first = texts(agents.casper!.sent[0]!)
    expect(first).toHaveLength(2)
    expect(first[1]).toBe('Start with the CSV part')
    expect(first[0]).toContain('Ticket KAN-31 (Jira)')
    expect(first[0]).toMatch(/not the user's words/)
    expect(first[0]).toContain('# KAN-31 · Export the report')
    expect(first[0]).toContain(FULL.md)
    expect(first[0]).toContain(`- mockup.png: ${FULL.files[0]!.url}`)
    expect(first[0]).not.toContain('COMMENT TEXT')
    expect(first[0]).not.toContain(SECRET)
    // The other Magi had no prompt yet: they get it at their own first one (runtime tests: conversation.test.ts).
    expect(agents.melchior!.sent).toEqual([])
  })

  test('a Ticket linked while the Conversation is open goes with the next message', async () => {
    const id = (await call('POST', '/api/conversations')).json().id as string
    await hub.open(id)
    expect((await call('POST', `/api/conversations/${id}/ticket`, { source: 'jira', key: 'KAN-31' })).statusCode).toBe(200)
    await say(id, 'now', 'melchior')
    expect(texts(agents.melchior!.sent[0]!)[0]).toContain('# KAN-31 · Export the report')
  })

  test('after a restart, a Magus whose saved session has it does not get it again; the others do', async () => {
    const id = (await createLinked()).json().id as string
    await say(id, 'first', 'casper')
    await pool.query('insert into native_sessions (conversation_id, magus, session_id) values ($1, $2, $3) on conflict do nothing', [id, 'casper', 's-casper'])
    await hub.stop()
    hub = makeHub()
    await app.close()
    await build()
    await (await hub.open(id)).flush()
    await say(id, 'again', 'all')
    expect(texts(agents.casper!.sent[0]!)).toEqual(['again'])
    expect(texts(agents.melchior!.sent[0]!)[0]).toContain('# KAN-31 · Export the report')
  })
})
