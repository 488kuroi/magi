// Spec 2026-12-08-requirements-watcher, through the app: the watcher timer and the Ticket view's edits raise the notice of the linked
// Conversations, the hold refuses Apply, and the notice routes answer it. The tracker is stubbed at the client boundary (trackerFor);
// the Magi are fake agents (no model call); the timer runs on fake time (setInterval only), never a sleep.
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Agent, AgentEvent, AgentStart, Content, MagusId } from '../src/agents/types.js'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { buildApp } from '../src/http.js'
import { configFromStore, Hub } from '../src/hub.js'
import { ConnectorStore } from '../src/store/connectors.js'
import { ensureProject, setStatus } from '../src/store/conversations.js'
import { EventStore } from '../src/store/events.js'
import { MagiConfigStore } from '../src/store/magiConfig.js'
import { TICK_MS } from '../src/tickets/watcher.js'
import type { TicketFull, TicketPatch, Tracker } from '../src/tickets/types.js'
import { dropSessions, loggedIn } from './loggedIn.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
const SECRET = 'SECRET9TICKETWATCH'
const IDS: MagusId[] = ['melchior', 'balthasar', 'casper']

class FakeAgent implements Agent {
  sent: Content[] = []
  interrupts = 0
  constructor(readonly id: MagusId) {}
  alive = () => true
  send = (c: Content) => void this.sent.push(c)
  interrupt = () => void this.interrupts++
  answer = () => {}
  stop = async () => {}
  private fns: Array<(e: AgentEvent) => void> = []
  on = (fn: (e: AgentEvent) => void) => void this.fns.push(fn)
  /** Ends this Magus's turn with an answer. */
  finish = (text: string) => this.fns.forEach((fn) => fn({ kind: 'result', ok: true, subtype: 'success', text, costUsd: 0, contextWindow: 1, sessionId: `s-${this.id}` }))
}

const BASE: TicketFull = {
  source: 'jira',
  key: 'KAN-31',
  title: 'Export the report',
  status: 'Todo',
  assignee: null,
  updatedAt: '2026-12-08T09:00:00.000Z',
  url: 'https://me.atlassian.net/browse/KAN-31',
  project: { key: 'KAN', name: 'Kanban' },
  md: '## Acceptance criteria\n- CSV export',
  lossy: [],
  files: [],
  comments: [],
  statusChoices: [],
  assigneeChoices: [],
}

let pool: Pool
let app: FastifyInstance
let hub: Hub
let store: EventStore
let agents: Record<string, FakeAgent>
let projectId: string
let now: TicketFull
let gets: number
const bodies: string[] = []

const tracker = (): Tracker =>
  ({
    source: 'jira',
    fileHost: 'me.atlassian.net',
    get: async () => {
      gets++
      return structuredClone(now)
    },
    update: async (_key: string, p: TicketPatch) => {
      now = { ...now, ...(p.md !== undefined ? { md: p.md } : {}), ...(p.title !== undefined ? { title: p.title } : {}) }
    },
  }) as unknown as Tracker

/** Lets the app's async work (DB, stream) run: yields to I/O until `cond` holds. No timer, no sleep. */
async function until(cond: () => Promise<boolean> | boolean) {
  for (let i = 0; i < 5000; i++) {
    if (await cond()) return
    await new Promise((r) => setImmediate(r))
  }
  throw new Error('condition not reached')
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
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  await pool.query('truncate projects, conversations, events, native_sessions, connectors, grants, connector_calls, operations cascade')
  await pool.query('truncate magi_general, magi_magus_config, agents')
  agents = {}
  gets = 0
  now = structuredClone(BASE)
  store = new EventStore(pool)
  const connectors = new ConnectorStore(pool, randomBytes(32))
  await connectors.save('jira', { site: 'me.atlassian.net', email: 'e@x', token: `jira_${SECRET}` }, {})
  projectId = (await ensureProject(pool, '/tmp/sample', 'sample')).id
  hub = new Hub({
    pool,
    store,
    startFor: () => (s: AgentStart) => (agents[s.id] = new FakeAgent(s.id)),
    configFor: configFromStore(new MagiConfigStore(pool)),
    keys: () => ({ claude: 'k', codex: 'k', gemini: 'k' }),
    available: () => ({ claude: { available: true }, codex: { available: true }, gemini: { available: true } }),
    dataDir: mkdtempSync(join(tmpdir(), 'magi-tw-')),
    synth: async () => ({ text: 'merged', model: 'm', costUsd: 0 }),
    prepare: async () => Object.fromEntries(IDS.map((id) => [id, { cwd: `/w/${id}`, configDir: mkdtempSync(join(tmpdir(), `magi-tw-${id}-`)) }])) as never,
    budgetUsd: '0.30',
  })
  app = await buildApp({ pool, store, hub, projectId, watch: true, tickets: { pool, store: connectors, trackerFor: () => tracker() } })
  await loggedIn(app, pool)
})
afterEach(async () => {
  await hub.stop()
  await app.close()
  vi.useRealTimers()
})

const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}) })
  bodies.push(r.body)
  return r
}
const linked = async () => (await call('POST', '/api/conversations', { ticket: { source: 'jira', key: 'KAN-31' } })).json().id as string
const notices = async (id: string) => (await store.list(id)).filter((e) => e.type === 'ticket-notice')
const row = async (id: string) => (await pool.query('select notice_state, snapshot from conversation_tickets where conversation_id = $1', [id])).rows[0]
const texts = (c: Content) => c.map((b) => (b.type === 'text' ? b.text : b.type))

describe('the watcher in the app', () => {
  test('the timer reads the Ticket and a change raises the notice; an archived Conversation is not read', async () => {
    const id = await linked()
    const archived = await linked()
    await setStatus(pool, archived, 'archived')
    gets = 0
    now = { ...now, md: '## Acceptance criteria\n- CSV and XLSX export' }
    vi.advanceTimersByTime(TICK_MS)
    await until(async () => (await notices(id)).length > 0)
    expect(gets).toBe(1)
    expect((await row(archived)).notice_state).toBeNull()
    expect((await notices(id))[0]).toMatchObject({ state: 'pending', key: 'KAN-31' })
    const list = (await call('GET', '/api/conversations')).json()
    expect(list.find((c: { id: string }) => c.id === id).notice).toBe('pending')
  })

  test('an edit from the Ticket view raises the notice for the linked Conversation at once', async () => {
    const id = await linked()
    const r = await call('PATCH', '/api/tickets/jira/KAN-31', { md: '## Acceptance criteria\n- XLSX only' })
    expect(r.statusCode).toBe(204)
    expect((await row(id)).notice_state).toBe('pending')
  })
})

describe('the notice routes', () => {
  test('while pending, Apply is refused with the reason; Notify interrupts and sends the review; Confirm replaces the snapshot', async () => {
    const id = await linked()
    await call('PATCH', '/api/tickets/jira/KAN-31', { md: '## Acceptance criteria\n- XLSX only' })
    const a = await call('POST', `/api/conversations/${id}/apply`, { sha: 'a'.repeat(40) })
    expect([a.statusCode, a.json().error]).toEqual([409, expect.stringContaining('Ticket changed: waiting for your answer')])
    expect((await call('POST', `/api/conversations/${id}/ticket/confirm`)).statusCode).toBe(409)
    const n = await call('POST', `/api/conversations/${id}/ticket/notify`)
    expect(n.statusCode).toBe(200)
    for (const m of IDS) expect(texts(agents[m]!.sent.at(-1)!).join('\n')).toContain('+ - XLSX only')
    expect((await store.list(id)).some((e) => e.type === 'ticket-review')).toBe(true)
    expect((await row(id)).notice_state).toBe('review')
    for (const m of IDS) agents[m]!.finish(`${m} review`)
    await until(async () => (await store.list(id)).some((e) => e.type === 'turn-end'))
    const c = await call('POST', `/api/conversations/${id}/ticket/confirm`)
    expect(c.statusCode).toBe(200)
    expect(await row(id)).toEqual({ notice_state: null, snapshot: { title: 'Export the report', md: '## Acceptance criteria\n- XLSX only', files: [] } })
    // The next message carries the confirmed snapshot to each Magus, said as updated on Confirm.
    await call('POST', `/api/conversations/${id}/say`, { text: 'Plan: XLSX only', to: 'casper' })
    const sent = texts(agents.casper!.sent.at(-1)!)
    expect(sent[0]).toContain('updated on Confirm at')
    expect(sent[0]).toContain('- XLSX only')
    expect(sent.at(-1)).toBe('Plan: XLSX only')
  })

  test('Ignore keeps the snapshot and clears the notice; with no notice every answer is 409', async () => {
    const id = await linked()
    for (const a of ['notify', 'ignore', 'confirm']) expect((await call('POST', `/api/conversations/${id}/ticket/${a}`)).statusCode).toBe(409)
    await call('PATCH', '/api/tickets/jira/KAN-31', { title: 'Export reports' })
    expect((await call('POST', `/api/conversations/${id}/ticket/ignore`)).statusCode).toBe(200)
    expect(await row(id)).toEqual({ notice_state: null, snapshot: { title: 'Export the report', md: BASE.md, files: [] } })
  })

  test('the routes need a login and refuse another Project', async () => {
    const id = await linked()
    const anon = await app.inject({ method: 'POST', url: `/api/conversations/${id}/ticket/ignore`, headers: { cookie: '', 'x-magi-session': '' } })
    expect(anon.statusCode).toBe(401)
    const other = (await ensureProject(pool, '/tmp/other', 'other')).id
    await pool.query('update conversations set project_id = $1 where id = $2', [other, id])
    expect((await call('POST', `/api/conversations/${id}/ticket/ignore`)).statusCode).toBe(409)
  })
})
