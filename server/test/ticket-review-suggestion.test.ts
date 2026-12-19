// Spec 2026-12-18-ticket-review-suggestion: after a merged version is published in a Conversation linked to a Ticket, a notice offers
// to move the Ticket to review. MAGI never moves it by itself. The tracker is stubbed at the client boundary (trackerFor).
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
import { withPublishHook, type Versions } from '../src/runtime/versions.js'
import { ConnectorStore } from '../src/store/connectors.js'
import { createConversation, ensureProject } from '../src/store/conversations.js'
import { linkTicket } from '../src/store/conversationTickets.js'
import { EventStore } from '../src/store/events.js'
import { MagiConfigStore } from '../src/store/magiConfig.js'
import type { Source, TicketFull, Tracker } from '../src/tickets/types.js'
import { dropSessions, loggedIn } from './loggedIn.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
const SECRET = 'SECRET9REVIEW'
const IDS: MagusId[] = ['melchior', 'balthasar', 'casper']

class FakeAgent implements Agent {
  constructor(readonly id: MagusId) {}
  alive = () => true
  send = (_c: Content) => {}
  interrupt = () => {}
  answer = () => {}
  stop = async () => {}
  on = (_fn: (e: AgentEvent) => void) => {}
}

const FULL: TicketFull = {
  source: 'jira',
  key: 'KAN-2',
  title: 'Export the report',
  status: 'In Progress',
  assignee: null,
  updatedAt: '2026-12-18T09:00:00.000Z',
  url: 'https://me.atlassian.net/browse/KAN-2',
  project: { key: 'KAN', name: 'Kanban' },
  md: 'text',
  lossy: [],
  files: [],
  comments: [],
  statusChoices: ['In Progress', 'To Do', 'in review', 'Done'],
  assigneeChoices: [],
}

let pool: Pool
let app: FastifyInstance
let hub: Hub
let store: EventStore
let connectors: ConnectorStore
let projectId: string
let conv: string
let state: { status: string; choices: string[] }
let writes: string[]
let failOn: string | null
const bodies: string[] = []

const tracker = (source: Source): Tracker =>
  ({
    source,
    fileHost: 'me.atlassian.net',
    options: async () => ({ projects: [], statuses: [], me: { id: 'me', name: 'Me' } }),
    get: async (key: string) => ({ ...FULL, source, key, status: state.status, statusChoices: state.choices }),
    update: async (key: string, p: { status?: string }) => {
      writes.push(`update ${key} ${JSON.stringify(p)}`)
      if (failOn === 'update') throw new Error('Transition not allowed from this workflow')
      if (p.status) state.status = p.status
    },
    comment: async (key: string, md: string) => {
      writes.push(`comment ${key} ${md}`)
      if (failOn === 'comment') throw new Error('Comment refused by Jira')
    },
  }) as unknown as Tracker

const makeHub = () =>
  new Hub({
    pool,
    store,
    startFor: () => (s: AgentStart) => new FakeAgent(s.id),
    configFor: configFromStore(new MagiConfigStore(pool)),
    keys: () => ({ claude: 'k', codex: 'k', gemini: 'k' }),
    available: () => ({ claude: { available: true }, codex: { available: true }, gemini: { available: true } }),
    dataDir: mkdtempSync(join(tmpdir(), 'magi-rs-')),
    synth: async () => ({ text: 'merged', model: 'm', costUsd: 0 }),
    prepare: async () => Object.fromEntries(IDS.map((id) => [id, { cwd: `/w/${id}`, configDir: mkdtempSync(join(tmpdir(), `magi-rs-${id}-`)) }])) as never,
    budgetUsd: '0.30',
  })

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
  state = { status: 'In Progress', choices: ['In Progress', 'To Do', 'in review', 'Done'] }
  writes = []
  failOn = null
  store = new EventStore(pool)
  connectors = new ConnectorStore(pool, randomBytes(32))
  await connectors.save('jira', { site: 'me.atlassian.net', email: 'e@x', token: `jira_${SECRET}` }, {})
  projectId = (await ensureProject(pool, '/tmp/sample', 'sample')).id
  conv = (await createConversation(pool, projectId)).id
  await linkTicket(pool, conv, { source: 'jira', key: 'KAN-2', title: 'Export the report', url: FULL.url }, { title: 'Export the report', md: 'text', files: [] })
  hub = makeHub()
  app = await buildApp({ pool, store, hub, projectId, tickets: { pool, store: connectors, trackerFor: (kind) => tracker(kind) } })
  await loggedIn(app, pool)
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
const base = () => `/api/conversations/${conv}/ticket/review`
const suggestions = async () => (await store.list(conv)).filter((e) => e.type === 'review-suggestion')
const opRows = async () => (await pool.query("select kind, outcome, title, by from operations where kind = 'ticket' order by id")).rows
const published = (plain = false) => hub.onPublished!(conv, plain)

describe('the publish hook', () => {
  test('Versions.publish runs the hook after a successful publish, never before, and not when it fails', async () => {
    const seen: string[] = []
    const inner = { publish: async (sha: string) => void seen.push(`publish ${sha}`) } as unknown as Versions
    const v = withPublishHook(inner, () => void seen.push('hook'))
    await v.publish('abc')
    expect(seen).toEqual(['publish abc', 'hook'])
    const broken = withPublishHook({ publish: async () => { throw new Error('no') } } as unknown as Versions, () => void seen.push('bad'))
    await expect(broken.publish('x')).rejects.toThrow('no')
    expect(seen).not.toContain('bad')
  })
})

describe('the notice', () => {
  test('a publish in a linked Conversation raises "ready for review" (stored, in the stream), and changes no status', async () => {
    await published()
    expect(await suggestions()).toEqual([expect.objectContaining({ state: 'ready', source: 'jira', key: 'KAN-2', folder: false, branch: `magi/${conv}` })])
    expect(writes).toEqual([])
    expect(await opRows()).toEqual([])
  })

  test('a Conversation with no Ticket gets no notice', async () => {
    const free = (await createConversation(pool, projectId)).id
    await hub.onPublished!(free, false)
    expect((await store.list(free)).filter((e) => e.type === 'review-suggestion')).toEqual([])
  })

  test('no notice when the Ticket is already "In Review" (case ignored); a notice already shown goes', async () => {
    state.status = 'IN REVIEW'
    await published()
    expect(await suggestions()).toEqual([])
    state.status = 'In Progress'
    await published()
    state.status = 'In review'
    await published()
    expect((await suggestions()).map((e) => e.state)).toEqual(['ready', 'none'])
    expect((await call('GET', base())).statusCode).toBe(409)
  })

  test('a later publish replaces the notice (one stored; the stream says it again)', async () => {
    await published(false)
    await published(true)
    expect((await suggestions()).map((e) => [e.state, e.folder])).toEqual([['ready', false], ['ready', true]])
    const row = (await pool.query('select review from conversation_tickets where conversation_id = $1', [conv])).rows[0]
    expect(row.review).toMatchObject({ folder: true })
  })

  test('a tracker that cannot be read at the publish still shows the notice; one not connected shows none', async () => {
    state = null as never
    await published()
    expect((await suggestions()).map((e) => e.state)).toEqual(['ready'])
    await pool.query('truncate connectors cascade')
    await pool.query('delete from events where conversation_id = $1', [conv])
    await pool.query('update conversation_tickets set review = null')
    await published()
    expect(await suggestions()).toEqual([])
  })
})

describe('the status menu', () => {
  test('lists the Ticket\'s own statuses, "In Review" (any case) preselected', async () => {
    await published()
    const r = await call('GET', base())
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ key: 'KAN-2', source: 'jira', current: 'In Progress', choices: ['In Progress', 'To Do', 'in review', 'Done'], preselected: 'in review' })
  })

  test('with no such status, the current one is preselected', async () => {
    state.choices = ['In Progress', 'Done']
    await published()
    expect((await call('GET', base())).json()).toMatchObject({ preselected: 'In Progress' })
  })

  test('without a notice: 409; a tracker failure: 502 with its reason', async () => {
    expect((await call('GET', base())).statusCode).toBe(409)
    await published()
    state = null as never
    const r = await call('GET', base())
    expect(r.statusCode).toBe(502)
    expect(r.json().error).toBeTruthy()
  })
})

describe('Move', () => {
  test('changes the status, adds the one comment, records both as Ticket changes by the user, clears the notice', async () => {
    await published()
    const r = await call('POST', `${base()}/move`, { status: 'in review' })
    expect(r.statusCode).toBe(200)
    expect(writes).toEqual(['update KAN-2 {"status":"in review"}', `comment KAN-2 MAGI published the merged version on branch \`magi/${conv}\`.`])
    expect(await opRows()).toEqual([
      expect.objectContaining({ outcome: 'ok', title: 'Status changed · KAN-2 (Jira)', by: 'user' }),
      expect.objectContaining({ outcome: 'ok', title: 'Comment added · KAN-2 (Jira)', by: 'user' }),
    ])
    expect((await suggestions()).map((e) => e.state)).toEqual(['ready', 'none'])
    expect((await call('GET', base())).statusCode).toBe(409)
  })

  test('a folder without git says where the version is', async () => {
    await published(true)
    await call('POST', `${base()}/move`, { status: 'in review' })
    expect(writes[1]).toBe("comment KAN-2 MAGI published the merged version in MAGI's version store; Apply writes it to the folder.")
  })

  test('a status that is not one of the Ticket\'s is refused (400), nothing written', async () => {
    await published()
    const r = await call('POST', `${base()}/move`, {})
    expect(r.statusCode).toBe(400)
    const r2 = await call('POST', `${base()}/move`, { status: 'Shipped' })
    expect(r2.statusCode).toBe(400)
    expect(writes).toEqual([])
  })

  test('the Ticket\'s current status chosen: only the comment is added', async () => {
    state.choices = ['In Progress', 'Done']
    await published()
    expect((await call('POST', `${base()}/move`, { status: 'In Progress' })).statusCode).toBe(200)
    expect(writes).toEqual([expect.stringMatching(/^comment KAN-2/)])
  })

  test('a status change the tracker refuses shows its reason, writes no comment, keeps the notice, retries nothing', async () => {
    await published()
    failOn = 'update'
    const r = await call('POST', `${base()}/move`, { status: 'in review' })
    expect([r.statusCode, r.json().error]).toEqual([502, 'Transition not allowed from this workflow'])
    expect(writes).toHaveLength(1)
    expect((await call('GET', base())).statusCode).toBe(200)
    expect(await opRows()).toEqual([expect.objectContaining({ outcome: 'failed' })])
  })

  test('a comment that fails after the status moved says so, keeps the notice; pressing Move again only adds the comment', async () => {
    await published()
    failOn = 'comment'
    const r = await call('POST', `${base()}/move`, { status: 'in review' })
    expect(r.statusCode).toBe(502)
    expect(r.json().error).toMatch(/status was changed to in review.*Comment refused by Jira/)
    expect((await call('GET', base())).statusCode).toBe(200)
    failOn = null
    writes.length = 0
    expect((await call('POST', `${base()}/move`, { status: 'in review' })).statusCode).toBe(200)
    expect(writes).toEqual([expect.stringMatching(/^comment KAN-2/)])
  })

  test('without a notice: 409, nothing written', async () => {
    expect((await call('POST', `${base()}/move`, { status: 'Done' })).statusCode).toBe(409)
    expect(writes).toEqual([])
  })
})

describe('Dismiss', () => {
  test('hides the notice, changes nothing in the tracker, records nothing', async () => {
    await published()
    expect((await call('POST', `${base()}/dismiss`)).statusCode).toBe(200)
    expect(writes).toEqual([])
    expect(await opRows()).toEqual([])
    expect((await suggestions()).map((e) => e.state)).toEqual(['ready', 'none'])
    expect((await call('POST', `${base()}/dismiss`)).statusCode).toBe(409)
  })
})

describe('never automatic', () => {
  test('a publish and a dismissed notice leave the tracker untouched', async () => {
    await published()
    await published()
    await call('POST', `${base()}/dismiss`)
    expect(writes).toEqual([])
  })
})
