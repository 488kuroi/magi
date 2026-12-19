import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import type { Agent, AgentEvent, AgentStart, MagusId } from '../src/agents/types.js'
import { loadConfig } from '../src/config.js'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { buildApp } from '../src/http.js'
import { COOKIE, openSession } from '../src/auth.js'
import { dropSessions, loggedIn, type TestSession } from './loggedIn.js'
import { configFromStore, Hub } from '../src/hub.js'
import { McpTokens } from '../src/mcp.js'
import { createConversation, ensureProject } from '../src/store/conversations.js'
import { EventStore } from '../src/store/events.js'
import { AgentStore } from '../src/store/agents.js'
import { MagiConfigStore } from '../src/store/magiConfig.js'
import { EventEmitter } from 'node:events'
import { directLauncher } from '../src/agents/launch.js'
import { ServiceRunner, type ServiceState } from '../src/runtime/services.js'
import type { Versions } from '../src/runtime/versions.js'
import { getServiceLog, lease, saveServiceLog, type ServiceRow, setWanted, wantedMerged } from '../src/store/services.js'
import { IDS } from '../src/runtime/roles.js'
import { OperationLog } from '../src/store/operations.js'

/** The operations history rows (ticket 18), oldest first. */
const opRows = async () => (await pool.query('select kind, outcome, title, by, details from operations order by id')).rows as Array<{ kind: string; outcome: string; title: string; by: string; details: [string, string][] }>

/** The ServiceRunner as the Hub uses it, recording each call (`<op> <name or id> [branch]`). */
class FakeRunner extends EventEmitter<{ change: [id: string, state: ServiceState] }> {
  calls: string[] = []
  watched: ServiceRow[] = []
  watchFails = false
  /** A start refused before any spawn (an invalid row), as ServiceRunner.start rejects it. */
  startFails = false
  /** A start that never settles (a slow halt plus export). */
  startHangs = false
  states = new Map<string, ServiceState>()
  logs = new Map<string, string[]>()
  onClean: (conv: string) => Promise<void> = async () => {}
  /** S-23: the services the Hub told the runner to forget. */
  forgotten: string[] = []
  /** S-25: the ports something still listens on. */
  busyPorts = new Set<number>()
  /** Update 2026-12-11: the Conversations whose magi/<conv> exists (ServiceRunner.source). */
  branches = new Set<string>()
  async source(conv: string) {
    return this.branches.has(conv) ? `magi/${conv}` : 'HEAD'
  }
  forget(id: string) {
    this.forgotten.push(id)
  }
  async busy(port: number) {
    return this.busyPorts.has(port)
  }
  watch(row: ServiceRow) {
    if (this.watchFails) throw new Error('probe refused')
    this.watched.push({ ...row })
    this.set(row.id, 'starting')
  }
  /** Update 2026-12-18: the stored log lines each start was given. */
  startLogs: Array<string[] | undefined> = []
  /** Update 2026-12-18: services whose start is refused (by name). */
  refuseNames = new Set<string>()
  async start(row: ServiceRow, branch: string, opts: { log?: string[] } = {}) {
    if (this.startFails || this.refuseNames.has(row.name)) throw new Error(`service: cwd '../x' must be relative, without '..'`)
    this.calls.push(`start ${row.name} ${branch}`)
    this.startLogs.push(opts.log)
    this.set(row.id, 'starting')
    if (this.startHangs) await new Promise(() => {})
  }
  async stop(id: string) {
    this.calls.push(`stop ${id}`)
    this.set(id, 'stopped')
  }
  async clean(conv: string) {
    this.calls.push(`clean ${conv}`)
    await this.onClean(conv)
  }
  state(id: string): ServiceState {
    return this.states.get(id) ?? 'stopped'
  }
  log(id: string) {
    return this.logs.get(id) ?? []
  }
  set(id: string, state: ServiceState) {
    this.states.set(id, state)
    this.emit('change', id, state)
  }
}

/** Versions where only `who` changes files in a turn to all three (no merge: ruling S11's single changer). */
const oneChanger = (who: MagusId, published: string[] = []): Versions => {
  let n = 0
  const heads: Record<string, string> = {}
  return {
    head: async (id) => heads[id] ?? `h-${id}`,
    snapshot: async (id, message) => (message.includes('answer') ? (heads[id] = `${id}-${++n}`) : (heads[id] ?? `h-${id}`)),
    changed: async (id) => id === who,
    diff: async () => '+x',
    published: async () => published.at(-1) ?? null,
    lastPublished: async () => published.at(-1) ?? 'h-base',
    publish: async (sha) => void published.push(sha),
    contains: async () => true,
    rebase: async () => 'reset' as const,
    consider: async () => {},
    ignored: async () => false,
    share: async () => {},
    merged: async () => ({ exists: true, top: [] }),
  }
}

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'

class FakeAgent implements Agent {
  fns: Array<(e: AgentEvent) => void> = []
  sent: unknown[] = []
  constructor(readonly id: MagusId) {}
  alive = () => true
  send = (c: unknown) => void this.sent.push(c)
  interrupt = () => {}
  answer = () => {}
  stop = async () => {}
  on = (fn: (e: AgentEvent) => void) => void this.fns.push(fn)
  fire = (e: AgentEvent) => this.fns.forEach((fn) => fn(e))
}

let pool: Pool
let app: FastifyInstance
let hub: Hub
let agents: Record<string, FakeAgent>
let starts: AgentStart[]
let store: EventStore
let session: TestSession

const KEYS = { claude: 'sk-ant-SENTINEL-A', codex: 'sk-openai-SENTINEL-O', gemini: 'gemini-SENTINEL-G' }
const fakeStart = (s: AgentStart) => {
  starts.push(s)
  return (agents[s.id] = new FakeAgent(s.id))
}
const makeHub = (extra: Partial<ConstructorParameters<typeof Hub>[0]> = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'magi-h-'))
  return new Hub({
    pool,
    store,
    startFor: () => fakeStart,
    configFor: configFromStore(new MagiConfigStore(pool)),
    keys: () => KEYS,
    available: () => ({ claude: { available: true }, codex: { available: true }, gemini: { available: true } }),
    dataDir: root,
    synth: async () => ({ text: 'merged', model: 'm', costUsd: 0 }),
    prepare: async () => Object.fromEntries((['melchior', 'balthasar', 'casper'] as const).map((id) => [id, { cwd: `/w/${id}`, configDir: join(root, `c-${id}`) }])) as never,
    budgetUsd: '0.30',
    ...extra,
  })
}

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(async () => {
  await dropSessions(pool)
  await pool.end()
})
beforeEach(async () => {
  await pool.query('truncate projects, conversations, events, native_sessions cascade')
  await pool.query('truncate magi_general, magi_magus_config, magi_synth_config, agents')
  agents = {}
  starts = []
  store = new EventStore(pool)
  hub = makeHub()
  const project = await ensureProject(pool, '/tmp/sample', 'sample')
  app = await buildApp({
    pool,
    store,
    hub,
    projectId: project.id,
    magiConfig: {
      store: new MagiConfigStore(pool),
      locked: { claude: 'LOCKED CLAUDE', codex: 'LOCKED CODEX', gemini: 'LOCKED GEMINI' },
      agents: async () => ({ claude: { available: true }, codex: { available: false, why: 'no key: put it in /d/openai.key' }, gemini: { available: false, why: 'gate closed' }, 'kimi-code': { available: true } }),
      changed: () => hub.configChanged(),
    },
  })
  session = await loggedIn(app, pool)
})
afterEach(async () => {
  await hub.stop()
  await app.close()
})

const create = async () => (await app.inject({ method: 'POST', url: '/api/conversations' })).json().id as string
/** The open Project's row (beforeEach makes it: 'sample'). */
const getProjectRow = () => ensureProject(pool, '/tmp/sample', 'sample')
const say = (id: string, body: unknown) => app.inject({ method: 'POST', url: `/api/conversations/${id}/say`, payload: body as object })

/** Reads `n` SSE messages from a live server. */
async function readEvents(base: string, id: string, n: number): Promise<Array<Record<string, unknown>>> {
  const res = await fetch(`${base}/api/conversations/${id}/events?session=${session.pageToken}`, { headers: { cookie: session.cookie } })
  expect(res.headers.get('content-type')).toContain('text/event-stream')
  const reader = res.body!.getReader()
  const out: Array<Record<string, unknown>> = []
  let buf = ''
  while (out.length < n) {
    const { value, done } = await reader.read()
    if (done) break
    buf += new TextDecoder().decode(value)
    let i
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i)
      buf = buf.slice(i + 2)
      if (chunk.startsWith('data: ')) out.push(JSON.parse(chunk.slice(6)))
    }
  }
  await reader.cancel()
  return out
}

describe('HTTP API', () => {
  test('S-06: GET /api/project names the Project in use; the others are on GET /api/projects (spec 2026-12-18-several-projects)', async () => {
    const other = await ensureProject(pool, '/tmp/older', 'older')
    await createConversation(pool, other.id)
    const res = await app.inject({ method: 'GET', url: '/api/project' })
    expect(res.statusCode).toBe(200)
    // No such folders here and no share: no kind is claimed (null).
    expect(res.json()).toEqual({ id: expect.any(String), name: 'sample', folder: '/tmp/sample', kind: null })
  })

  test('Projects page: GET /api/projects says git or plain folder, only for folders inside the share', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-proj-'))
    const share = join(root, 'share')
    const current = join(share, 'app')
    mkdirSync(join(current, '.git'), { recursive: true })
    mkdirSync(join(share, 'notes'), { recursive: true })
    mkdirSync(join(share, '.ssh', 'old'), { recursive: true })
    mkdirSync(join(root, 'outside', '.git'), { recursive: true })
    const folders = { notes: join(share, 'notes'), ssh: join(share, '.ssh', 'old'), outside: join(root, 'outside') }
    for (const [name, folder] of Object.entries(folders)) await createConversation(pool, (await ensureProject(pool, folder, name)).id)
    const project = await ensureProject(pool, current, 'app')
    await app.close()
    app = await buildApp({ pool, store, hub, projectId: project.id, shareDir: share })
    session = await loggedIn(app, pool)
    expect((await app.inject({ method: 'GET', url: '/api/project' })).json()).toMatchObject({ name: 'app', folder: current, kind: 'git' })
    const body = (await app.inject({ method: 'GET', url: '/api/projects' })).json()
    const kinds = Object.fromEntries(body.map((p: { name: string; kind: string | null }) => [p.name, p.kind]))
    expect(kinds).toMatchObject({ app: 'git', notes: 'folder', ssh: null, outside: null })
  })

  test('W-01: GET /api/project carries the open Project\'s id, the one its Conversations belong to', async () => {
    const { rows } = await pool.query<{ id: string }>("select id from projects where folder = '/tmp/sample'")
    expect((await app.inject({ method: 'GET', url: '/api/project' })).json()).toMatchObject({ id: rows[0]!.id, name: 'sample' })
  })

  test('create then list shows the conversation', async () => {
    const id = await create()
    const list = (await app.inject({ method: 'GET', url: '/api/conversations' })).json()
    expect(list.map((c: { id: string }) => c.id)).toEqual([id])
  })

  test('say persists the user event and sets the title from the first message', async () => {
    const id = await create()
    const text = 'Why does add.js subtract instead of adding, and do the tests catch it? Please check.'
    expect((await say(id, { text, to: 'all', files: [] })).statusCode).toBe(204)
    expect(agents.casper.sent).toHaveLength(1)
    const list = (await app.inject({ method: 'GET', url: '/api/conversations' })).json()
    expect(list[0].title).toBe(text.slice(0, 60))
    await say(id, { text: 'second', to: 'casper', files: [] })
    expect((await app.inject({ method: 'GET', url: '/api/conversations' })).json()[0].title).toBe(text.slice(0, 60))
  })

  test('events stream replays stored events with t and seq', async () => {
    const id = await create()
    await say(id, { text: 'hello', to: 'casper', files: [] })
    // S-75: every event stored before the stream opened comes back in the replay.
    const stored = (await store.list(id)).map((e) => e.seq)
    expect(stored.length).toBeGreaterThanOrEqual(5)
    const base = await app.listen({ port: 0, host: '127.0.0.1' })
    const evs = await readEvents(base, id, stored.length)
    const replayed = evs.map((e) => e.seq)
    for (const seq of stored) expect(replayed).toContain(seq)
    const user = evs.find((e) => e.type === 'user')!
    expect(user).toMatchObject({ to: 'casper', text: 'hello' })
    expect(user.t).toMatch(/^\d\d:\d\d:\d\d$/)
    // Seqs run from 1 with no gap (a stream chunk may carry more than the 5 asked for: each start now adds an `agent` event).
    expect(evs.map((e) => e.seq)).toEqual(evs.map((_, i) => i + 1))
  })

  test('two subscribers get the same events', async () => {
    const id = await create()
    const base = await app.listen({ port: 0, host: '127.0.0.1' })
    // The open writes 3 status + 3 agent events before the message's own.
    const a = readEvents(base, id, 9)
    const b = readEvents(base, id, 9)
    await new Promise((r) => setTimeout(r, 200))
    await say(id, { text: 'hi', to: 'all', files: [] })
    const [ea, eb] = await Promise.all([a, b])
    expect(ea.map((e) => e.seq)).toEqual(eb.map((e) => e.seq))
    expect(ea.some((e) => e.type === 'user')).toBe(true)
  })

  test('approve and interrupt reach the runtime', async () => {
    const id = await create()
    await say(id, { text: 'q', to: 'casper', files: [] })
    agents.casper.fire({ kind: 'approval', requestId: 'r1', tool: 'Bash', input: { command: 'ls' } })
    await (await hub.open(id)).flush()
    const store = new EventStore(pool)
    const ap = (await store.list(id)).find((e) => e.type === 'approval')!
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/approve`, payload: { ids: [ap.id], as: 'denied' } })).statusCode).toBe(204)
    expect((await store.list(id)).some((e) => e.type === 'approval-done' && e.id === ap.id)).toBe(true)
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/interrupt`, payload: {} })).statusCode).toBe(204)
  })

  test('auto reaches the runtime and is stored; a non-boolean is rejected', async () => {
    const id = await create()
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/auto`, payload: { on: false } })).statusCode).toBe(204)
    expect((await new EventStore(pool).list(id)).filter((e) => e.type === 'auto').map((e) => e.on)).toEqual([false])
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/auto`, payload: { on: 'no' } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: `/api/conversations/00000000-0000-0000-0000-000000000000/auto`, payload: { on: true } })).statusCode).toBe(404)
  })

  test('archive and unarchive set the status the list returns; an unknown id is 404', async () => {
    const id = await create()
    const status = async () => (await app.inject({ method: 'GET', url: '/api/conversations' })).json().find((c: { id: string }) => c.id === id).status
    expect(await status()).toBe('active')
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/archive` })).statusCode).toBe(204)
    expect(await status()).toBe('archived')
    // Archiving twice is not an error: it stays archived.
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/archive` })).statusCode).toBe(204)
    expect(await status()).toBe('archived')
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/unarchive` })).statusCode).toBe(204)
    expect(await status()).toBe('active')
    for (const op of ['archive', 'unarchive']) {
      const r = await app.inject({ method: 'POST', url: `/api/conversations/00000000-0000-0000-0000-000000000000/${op}` })
      expect([op, r.statusCode, r.json().error]).toEqual([op, 404, 'unknown conversation'])
    }
  })

  test('fixes3: archive interrupts a Magus at work in that Conversation (as /interrupt does), then archives it', async () => {
    const id = await create()
    const status = async () => (await app.inject({ method: 'GET', url: '/api/conversations' })).json().find((c: { id: string }) => c.id === id).status
    await say(id, { text: 'q', to: 'casper', files: [] })
    let interrupted = 0
    agents.casper.interrupt = () => void interrupted++
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/archive` })).statusCode).toBe(204)
    expect(interrupted).toBe(1)
    expect(await status()).toBe('archived')
    expect((await store.list(id)).some((e) => e.type === 'system' && e.text === 'interrupt sent to CASPER')).toBe(true)
  })

  test('fixes3: an interrupt that fails archives nothing and says why', async () => {
    const id = await create()
    const status = async () => (await app.inject({ method: 'GET', url: '/api/conversations' })).json().find((c: { id: string }) => c.id === id).status
    await say(id, { text: 'q', to: 'casper', files: [] })
    agents.casper.interrupt = () => {
      throw new Error('the agent pipe is closed')
    }
    const r = await app.inject({ method: 'POST', url: `/api/conversations/${id}/archive` })
    expect(r.statusCode).toBe(500)
    expect(r.json().error).toBe('the running turn could not be interrupted, so the Conversation was not archived: the agent pipe is closed')
    expect(await status()).toBe('active')
  })

  test('fixes3: archiving an idle or a not-open Conversation interrupts nothing and opens nothing', async () => {
    const a = await create()
    const b = await create()
    await say(a, { text: 'q', to: 'casper', files: [] })
    const first = agents.casper
    let interrupted = 0
    let stopped = false
    first.interrupt = () => void interrupted++
    first.stop = async () => void (stopped = true)
    // b is not the open Conversation: a keeps running, b is not opened.
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${b}/archive` })).statusCode).toBe(204)
    expect([interrupted, stopped, agents.casper === first]).toEqual([0, false, true])
    expect((await store.list(b)).filter((e) => e.type === 'status')).toEqual([])
    // a open with no Magus at work: archived without an interrupt line.
    first.fire({ kind: 'result', ok: true, subtype: 'success', text: 'done', costUsd: 0, contextWindow: null, sessionId: 's' })
    await (await hub.open(a)).flush()
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${a}/archive` })).statusCode).toBe(204)
    expect(interrupted).toBe(0)
    expect((await store.list(a)).some((e) => e.type === 'system' && String(e.text).startsWith('interrupt sent'))).toBe(false)
  })

  test('fixes3: an empty Conversation saves no session; a lost session of a Magus with no turns adds no note, one with turns does', async () => {
    const id = await create()
    await (await hub.open(id)).flush()
    for (const m of IDS) agents[m].fire({ kind: 'init', sessionId: `idle-${m}` })
    await (await hub.open(id)).flush()
    expect((await pool.query('select magus from native_sessions where conversation_id = $1', [id])).rows).toEqual([])
    // Rows left by the earlier behaviour (a session saved at the start of an empty Conversation), then a recreated container.
    for (const m of IDS) await pool.query('insert into native_sessions (conversation_id, magus, session_id) values ($1, $2, $3)', [id, m, `old-${m}`])
    await store.append(id, { type: 'user', to: 'casper', text: 'earlier', files: [] })
    hub = makeHub()
    starts = []
    await (await hub.open(id)).flush()
    for (const s of starts) s.onSessionLost!('resume failed: Resource not found (code -32002)')
    await (await hub.open(id)).flush()
    const notes = (await store.list(id)).filter((e) => e.type === 'system' && String(e.text).includes('could not be resumed'))
    expect(notes.map((e) => e.about)).toEqual(['casper'])
  })

  test('archive and unarchive need the login cookie and the page token', async () => {
    const id = await create()
    for (const op of ['archive', 'unarchive']) {
      const r = await app.inject({ method: 'POST', url: `/api/conversations/${id}/${op}`, headers: { cookie: '', 'x-magi-session': '' } })
      expect([op, r.statusCode]).toEqual([op, 401])
    }
  })

  test('Info page: GET /api/info gives only real facts: start time, uptime, the open Project, the database answering', async () => {
    const startedAt = new Date(Date.now() - 90_000)
    const info = await buildApp({ pool, store, hub, projectId: (await getProjectRow()).id, startedAt })
    await loggedIn(info, pool)
    try {
      const r = await info.inject({ method: 'GET', url: '/api/info' })
      expect(r.statusCode).toBe(200)
      const body = r.json()
      // Exactly these keys: no version (server/package.json has none), no paths, no environment.
      expect(Object.keys(body).sort()).toEqual(['database', 'project', 'startedAt', 'uptimeSeconds'])
      expect(body.startedAt).toBe(startedAt.toISOString())
      expect(body.uptimeSeconds).toBeGreaterThanOrEqual(90)
      expect(body.uptimeSeconds).toBeLessThan(120)
      expect(body.project).toEqual({ name: 'sample' })
      expect(body.database).toBe(true)
    } finally {
      await info.close()
    }
  })

  test('GET /api/info: the start time defaults to when the app was built; a database that fails is said as false', async () => {
    const before = Date.now()
    const r = (await app.inject({ method: 'GET', url: '/api/info' })).json()
    expect(new Date(r.startedAt).getTime()).toBeLessThanOrEqual(before)
    expect(r.uptimeSeconds).toBeGreaterThanOrEqual(0)
    // The login check reads the same pool: a pool whose `select 1` fails, but whose other queries work, shows the database line.
    const broken = new Proxy(pool, {
      get: (t, k) => (k === 'query' ? (sql: unknown, ...rest: unknown[]) => (sql === 'select 1' ? Promise.reject(new Error('down')) : (t.query as (...a: unknown[]) => unknown).call(t, sql, ...rest)) : Reflect.get(t, k)),
    }) as Pool
    const other = await buildApp({ pool: broken, store, hub, projectId: (await getProjectRow()).id })
    await loggedIn(other, pool)
    try {
      expect((await other.inject({ method: 'GET', url: '/api/info' })).json().database).toBe(false)
    } finally {
      await other.close()
    }
  })

  test('a question sent to an archived Conversation makes it active again', async () => {
    const id = await create()
    await app.inject({ method: 'POST', url: `/api/conversations/${id}/archive` })
    expect((await say(id, { text: 'back to it', to: 'casper', files: [] })).statusCode).toBe(204)
    expect((await app.inject({ method: 'GET', url: '/api/conversations' })).json()[0]).toMatchObject({ id, status: 'active' })
  })

  test('unknown conversation is 404', async () => {
    expect((await say('nope', { text: 'x', to: 'all', files: [] })).statusCode).toBe(404)
    expect((await app.inject({ method: 'GET', url: '/api/conversations/nope/events' })).statusCode).toBe(404)
  })

  test('bad say body is 400', async () => {
    const id = await create()
    expect((await say(id, { text: 'x', to: 'nobody', files: [] })).statusCode).toBe(400)
  })

  test('reopening after a restart closes the unfinished turn and resumes sessions', async () => {
    const id = await create()
    await say(id, { text: 'q', to: 'casper', files: [] })
    agents.casper.fire({ kind: 'init', sessionId: 'sess-1' })
    agents.casper.fire({ kind: 'approval', requestId: 'r1', tool: 'Bash', input: { command: 'ls' } })
    await (await hub.open(id)).flush()
    // A crash: the old process is gone without stopping anything; a new MAGI opens the Conversation.
    hub = makeHub()
    starts = []
    await (await hub.open(id)).flush()
    const evs = await new EventStore(pool).list(id)
    expect(evs.some((e) => e.type === 'system' && e.text === 'MAGI restarted: the last turn was cut off.')).toBe(true)
    expect(evs.some((e) => e.type === 'approval-gone')).toBe(true)
    expect(starts.find((s) => s.id === 'casper')!.resume).toBe('sess-1')
  })

  test('opening another conversation stops the first one', async () => {
    const a = await create()
    const b = await create()
    await hub.open(a)
    const first = agents.casper
    let stopped = false
    first.stop = async () => void (stopped = true)
    await hub.open(b)
    expect(stopped).toBe(true)
  })

  test('each Magus gets its own MAGI token and the read/write tools of its Grant; switching or stopping kills the tokens', async () => {
    await hub.stop()
    const tokens = new McpTokens()
    hub = makeHub({
      mcp: { url: 'http://127.0.0.1:5175/mcp', tokens, grantsOf: async () => ({ linear: { melchior: 'write', balthasar: 'read', casper: 'off' } }) },
    })
    const a = await create()
    const b = await create()
    await hub.open(a)
    const first = starts.map((s) => s.mcp!)
    expect(new Set(first.map((m) => m.token)).size).toBe(3)
    // The three Magi start concurrently (each reads its config first): find each by id, not by start order.
    expect(tokens.lookup(starts.find((s) => s.id === 'melchior')!.mcp!.token)).toEqual({ conversationId: a, magus: 'melchior' })
    const by = Object.fromEntries(starts.map((s) => [s.id, s.mcp!.allowed]))
    expect(by.melchior).toEqual(expect.arrayContaining(['mcp__magi__linear_get_issue', 'mcp__magi__linear_comment']))
    expect(by.melchior).toContain('mcp__magi__linear_delete_issue')
    expect(by.balthasar).not.toContain('mcp__magi__linear_delete_issue')
    expect(by.balthasar).toContain('mcp__magi__linear_get_issue')
    expect(by.balthasar).not.toContain('mcp__magi__linear_comment')
    // magi_declare is always there and never raises a card (spec goal 5).
    expect(by.casper).toEqual(['mcp__magi__magi_declare'])
    for (const id of ['melchior', 'balthasar'] as const) expect(by[id]).toContain('mcp__magi__magi_declare')
    await hub.open(b)
    for (const m of first) expect(tokens.lookup(m.token)).toBeNull()
    const second = starts.slice(3).map((s) => s.mcp!.token)
    expect(tokens.lookup(starts.slice(3).find((s) => s.id === 'melchior')!.mcp!.token)).toEqual({ conversationId: b, magus: 'melchior' })
    expect((await hub.confirm({ conversationId: a, magus: 'melchior' }, 'linear_delete_issue', { id: '488-6' })).ok).toBe(false)
    await hub.stop()
    for (const t of second) expect(tokens.lookup(t)).toBeNull()
  })

  test('magi_request_file through the Hub: pre-allowed with a shared folder, a credential refused with no card, an approved file copied into the inbox', async () => {
    await hub.stop()
    const share = mkdtempSync(join(tmpdir(), 'magi-share-'))
    mkdirSync(join(share, '.ssh'))
    writeFileSync(join(share, '.ssh', 'id_ed25519'), 'FAKE KEY\n')
    writeFileSync(join(share, 'plan.md'), 'the plan\n')
    const tokens = new McpTokens()
    hub = makeHub({ shareDir: share, mcp: { url: 'http://127.0.0.1:5175/mcp', tokens, grantsOf: async () => ({}) } })
    const a = await create()
    const rt = await hub.open(a)
    expect(starts.find((s) => s.id === 'casper')!.mcp!.allowed).toEqual(['mcp__magi__magi_declare', 'mcp__magi__magi_request_file'])
    const ctx = { conversationId: a, magus: 'casper' as const }
    expect(await hub.requestFile(ctx, { path: '.ssh/id_ed25519', why: 'x' })).toEqual({ ok: false, text: 'refused: never shared: SSH keys (.ssh)' })
    await rt.flush()
    expect((await store.list(a)).filter((e) => e.type === 'approval')).toEqual([])
    const p = hub.requestFile(ctx, { path: 'plan.md', why: 'read the plan' })
    await new Promise((r) => setTimeout(r, 50))
    await rt.flush()
    const card = (await store.list(a)).find((e) => e.type === 'approval')!
    expect(card).toMatchObject({ magus: 'casper', action: 'CASPER asks for plan.md: read the plan', reason: 'read the plan' })
    await rt.approve([String(card.id)], 'approved')
    const r = await p
    expect(r.ok).toBe(true)
    expect(readFileSync(r.text, 'utf8')).toBe('the plan\n')
    expect(r.text.endsWith(`/work/${a}/inbox-casper/plan.md`)).toBe(true)
    // Another Conversation's token cannot raise a card in this one.
    expect(await hub.requestFile({ conversationId: 'other', magus: 'casper' }, { path: 'plan.md', why: 'x' })).toEqual({ ok: false, text: 'refused: this Conversation is not open, so the user cannot be asked' })
  })

  test('S-57: a file card that goes away because the Conversation was switched answers "cancelled", not "the user refused"', async () => {
    await hub.stop()
    const share = mkdtempSync(join(tmpdir(), 'magi-share-'))
    writeFileSync(join(share, 'plan.md'), 'the plan\n')
    const tokens = new McpTokens()
    hub = makeHub({ shareDir: share, mcp: { url: 'http://127.0.0.1:5175/mcp', tokens, grantsOf: async () => ({}) } })
    const a = await create()
    const rt = await hub.open(a)
    const p = hub.requestFile({ conversationId: a, magus: 'casper' }, { path: 'plan.md', why: 'read the plan' })
    await new Promise((r) => setTimeout(r, 50))
    await rt.flush()
    expect((await store.list(a)).some((e) => e.type === 'approval')).toBe(true)
    await hub.open(await create())
    expect(await p).toEqual({ ok: false, text: 'the request was cancelled (the Conversation was closed)' })
  })

  // Spec 2026-12-04-reachable-services §4.
  test('magi_open_port through the Hub: a one-Magus turn leases a port, starts the probe and gives the 0.0.0.0 rule; a three-Magi turn is refused', async () => {
    await hub.stop()
    const runner = new FakeRunner()
    const watched = runner.watched
    const tokens = new McpTokens()
    hub = makeHub({
      mcp: { url: 'http://127.0.0.1:5175/mcp', tokens, grantsOf: async () => ({}) },
      services: { ports: { first: 5180, last: 5181 }, host: 'magi.local', bind: '0.0.0.0', runner },
    })
    const a = await create()
    const rt = await hub.open(a)
    // Ruling S15: in the container the rules say 0.0.0.0.
    expect(starts.find((s) => s.id === 'casper')!.instructions).toMatch(/call magi_open_port and listen on 0\.0\.0\.0 at the port it gives/)
    // Pre-allowed like MAGI's other own tools: no agent approval for them.
    expect(starts.find((s) => s.id === 'casper')!.mcp!.allowed).toEqual(['mcp__magi__magi_declare', 'mcp__magi__magi_open_port', 'mcp__magi__magi_declare_service'])
    // Review I1: the rules name the pool range.
    expect(starts.find((s) => s.id === 'casper')!.instructions).toContain("MAGI's service ports, 5180-5181")
    const ctx = { conversationId: a, magus: 'casper' as const }
    await rt.say('serve the app', 'casper', [])
    const r = await hub.openPort(ctx, { name: 'web', path: 'app' })
    expect(r.ok).toBe(true)
    expect(r.text).toContain('5180')
    expect(r.text).toContain('http://magi.local:5180/app')
    expect(r.text).toMatch(/listen on 0\.0\.0\.0:5180/i)
    // Review M2: in one-Magus mode MAGI sets nothing; the Magus does.
    expect(r.text).toMatch(/set HOST=0\.0\.0\.0 PORT=5180 yourself/)
    expect(watched).toEqual([expect.objectContaining({ conversationId: a, owner: 'casper', name: 'web', kind: 'http', path: '/app', port: 5180, cwd: null, command: null })])
    // The same name again: the same port, probed again.
    expect((await hub.openPort(ctx, { name: 'web', path: 'app' })).text).toContain('http://magi.local:5180/app')
    expect(watched).toHaveLength(2)
    // A tcp service: host:port, no http link.
    const db = await hub.openPort(ctx, { name: 'db', kind: 'tcp' })
    expect(db.ok).toBe(true)
    expect(db.text).toContain('magi.local:5181')
    expect(db.text).not.toContain('http://magi.local:5181')
    // The pool (2 ports) is full: a plain message naming its size and (S-22) the Conversation holding them.
    expect(await hub.openPort(ctx, { name: 'api' })).toEqual({ ok: false, text: `all 2 service ports (5180-5181) are in use: release one in MAGI (held by the Conversation ${a.slice(0, 8)})` })
    // Review M3: a failing probe start is a tool error, not a transport error.
    runner.watchFails = true
    const failed = await hub.openPort(ctx, { name: 'web' })
    runner.watchFails = false
    expect(failed.ok).toBe(false)
    expect(failed.text).toContain('probe refused')
    // Invalid name or kind: refused before any lease.
    expect((await hub.openPort(ctx, { name: '../x' })).ok).toBe(false)
    expect((await hub.openPort(ctx, { name: 'web', kind: 'udp' })).ok).toBe(false)
    // Review M1: a full URL as path is refused, not turned into an odd path.
    expect((await hub.openPort(ctx, { name: 'web', path: 'http://x' })).ok).toBe(false)
    expect(watched).toHaveLength(3)
    // Another Magus, not addressed by this turn: no one-Magus turn of its own.
    expect((await hub.openPort({ conversationId: a, magus: 'melchior' }, { name: 'web' })).ok).toBe(false)
    agents.casper.fire({ kind: 'result', ok: true, subtype: 'success', text: 'done', costUsd: 0, contextWindow: 1, sessionId: 's' })
    await rt.flush()
    // A three-Magi turn: the spec's refusal, no lease.
    await rt.say('serve it', 'all', [])
    // Update 2026-12-11: the refusal says to declare it, that MAGI starts it (after the vote or the publish), and to stop trying.
    const refused = await hub.openPort({ conversationId: a, magus: 'melchior' }, { name: 'other' })
    expect(refused.ok).toBe(false)
    expect(refused.text).toMatch(/^In a three-Magi turn the merged result is served by MAGI, not by you\./)
    expect(refused.text).toContain('declare it with magi_declare_service')
    expect(refused.text).toMatch(/MAGI starts it itself[^.]*after the vote/)
    expect(refused.text).toMatch(/when no Magus changed a file, as soon as all answers are in/)
    expect(refused.text).toContain('Stop trying other ways to open a port or to start it')
    expect(refused.text).toMatch(/never give its address as live/)
    expect((await pool.query('select name from services where conversation_id = $1 order by port', [a])).rows.map((x) => x.name)).toEqual(['web', 'db'])
    // Another Conversation's token.
    expect((await hub.openPort({ conversationId: 'other', magus: 'casper' }, { name: 'web' })).ok).toBe(false)
  })

  // Ruling S15 (final review I1): outside Docker (no bind given, or 127.0.0.1) every text says 127.0.0.1, never 0.0.0.0.
  test('outside Docker the rules and both tool answers say listen on 127.0.0.1, never 0.0.0.0', async () => {
    await hub.stop()
    const runner = new FakeRunner()
    hub = makeHub({ services: { ports: { first: 5180, last: 5181 }, host: '127.0.0.1', runner } })
    expect(hub.serviceBind).toBe('127.0.0.1')
    const a = await create()
    const rt = await hub.open(a)
    const rules = starts.find((s) => s.id === 'casper')!.instructions
    expect(rules).toMatch(/call magi_open_port and listen on 127\.0\.0\.1 at the port it gives/)
    expect(rules).not.toContain('0.0.0.0')
    await rt.say('serve the app', 'casper', [])
    const r = await hub.openPort({ conversationId: a, magus: 'casper' }, { name: 'web' })
    expect(r.ok).toBe(true)
    expect(r.text).toMatch(/listen on 127\.0\.0\.1:5180/i)
    expect(r.text).toMatch(/set HOST=127\.0\.0\.1 PORT=5180 yourself/)
    expect(r.text).not.toContain('0.0.0.0')
    agents.casper.fire({ kind: 'result', ok: true, subtype: 'success', text: 'done', costUsd: 0, contextWindow: 1, sessionId: 's' })
    await rt.flush()
    rt.declareService = () => ({ ok: true, as: 'merge' })
    const d = await hub.declareService({ conversationId: a, magus: 'casper' }, { name: 'api', cwd: '.', command: 'npm start' })
    expect(d.text).toContain('HOST=127.0.0.1')
    expect(d.text).not.toContain('0.0.0.0')
  })

  // Spec 2026-12-04-reachable-services §5, ruling S11, task-4-review M5.
  test('review part 1 Minor 9: magi_declare_service { none: true } goes to the runtime as "no service", reserving nothing; mixed with a service it is refused', async () => {
    await hub.stop()
    const runner = new FakeRunner()
    hub = makeHub({ services: { ports: { first: 5180, last: 5180 }, host: '127.0.0.1', runner } })
    const a = await create()
    const rt = await hub.open(a)
    const asked: MagusId[] = []
    rt.declareNoService = (magus) => (asked.push(magus), { ok: true, as: 'merge' })
    const ok = await hub.declareService({ conversationId: a, magus: 'casper' }, { none: true })
    expect(ok.ok).toBe(true)
    expect(ok.text).toMatch(/no service/i)
    expect(asked).toEqual(['casper'])
    expect(await hub.declareService({ conversationId: a, magus: 'casper' }, { none: true, name: 'web', cwd: '.', command: 'x' })).toEqual({ ok: false, text: 'refused: `none: true` goes alone, without name, cwd or command' })
    rt.declareNoService = () => ({ ok: false, text: 'refused: only now' })
    expect(await hub.declareService({ conversationId: a, magus: 'melchior' }, { none: true })).toEqual({ ok: false, text: 'refused: only now' })
    expect((await pool.query('select name from services where conversation_id = $1', [a])).rows).toEqual([])
  })

  test('magi_declare_service through the Hub: checked, then stored in the turn by the runtime, never leased before the publish', async () => {
    await hub.stop()
    const runner = new FakeRunner()
    hub = makeHub({ services: { ports: { first: 5180, last: 5180 }, host: '127.0.0.1', runner } })
    const a = await create()
    const rt = await hub.open(a)
    const got: Array<[MagusId, unknown]> = []
    let answer: ReturnType<typeof rt.declareService> = { ok: true, as: 'merge' }
    // The runtime's own answer is tested in conversation.test.ts (a real merge, a single changer); here the Hub's use of it.
    let dryCalls = 0
    rt.declareService = (magus, d, dry) => {
      if (dry) dryCalls++
      else got.push([magus, d])
      return answer
    }
    const as = (magus: MagusId) => ({ conversationId: a, magus })
    // Reserve before accept: a new name the runtime refuses leaves no reservation.
    answer = { ok: false, text: 'refused: only now' }
    expect(await hub.declareService(as('melchior'), { name: 'api', cwd: '.', command: 'x' })).toEqual({ ok: false, text: 'refused: only now' })
    expect((await pool.query('select name from services where conversation_id = $1', [a])).rows).toEqual([])
    answer = { ok: true, as: 'merge' }
    got.length = 0
    const ok = await hub.declareService(as('balthasar'), { name: 'web', cwd: 'counter-app', command: 'npm install && npm run dev -- --host $HOST --port $PORT', path: 'ui' })
    expect(ok.ok).toBe(true)
    expect(ok.text).toMatch(/if this merge is published/i)
    // Ruling S12: the port is reserved now, so the answer carries the address.
    // Update 2026-12-11: the address, never as live; MAGI starts it after the publish.
    expect(ok.text).toContain('Its address will be http://127.0.0.1:5180/ui once MAGI reports it running; it is not live yet: never give it as live.')
    expect(ok.text).toMatch(/MAGI starts it after the publish/)
    expect(got).toEqual([['balthasar', { name: 'web', kind: 'http', path: '/ui', cwd: 'counter-app', command: 'npm install && npm run dev -- --host $HOST --port $PORT' }]])
    answer = { ok: true, as: 'proposal' }
    const proposal = await hub.declareService(as('casper'), { name: 'web', cwd: '.', command: 'npm start' })
    expect(proposal.ok).toBe(true)
    expect(proposal.text).toMatch(/proposal/i)
    // The same name: the same reserved port; the existing row is untouched (no cwd, no command until the publish: review M5).
    expect(proposal.text).toContain('Its address will be http://127.0.0.1:5180 once MAGI reports it running; it is not live yet: never give it as live.')
    // Update 2026-12-11: when MAGI starts it, in each case.
    expect(proposal.text).toMatch(/MAGI starts it itself/)
    expect(proposal.text).toMatch(/if no Magus changed a file, as soon as all answers are in, from the current version/)
    expect(proposal.text).toMatch(/if only you changed files, after the vote passes and your version is published/)
    expect((await pool.query('select owner, name, path, port, cwd, command from services where conversation_id = $1', [a])).rows).toEqual([{ owner: 'merged', name: 'web', path: '/ui', port: 5180, cwd: null, command: null }])
    expect(runner.watched).toEqual([])
    answer = { ok: false, text: 'refused: only now' }
    expect(await hub.declareService(as('melchior'), { name: 'web', cwd: '.', command: 'x' })).toEqual({ ok: false, text: 'refused: only now' })
    // Reserve before accept: a refused existing name keeps the row it had.
    expect((await pool.query('select name from services where conversation_id = $1', [a])).rows).toEqual([{ name: 'web' }])
    // Invalid cwd, name or command: refused before the runtime.
    got.length = 0
    for (const bad of [{ name: 'web', cwd: '../up', command: 'x' }, { name: 'web', cwd: '/abs', command: 'x' }, { name: 'a/b', cwd: '.', command: 'x' }, { name: 'web', cwd: '.', command: '  ' }, { name: 'web', cwd: '.', command: 'x', kind: 'udp' }]) {
      expect((await hub.declareService(as('balthasar'), bad)).ok).toBe(false)
    }
    expect(got).toEqual([])
    // A full pool (one port, held by another Conversation): refused at once with the pool's message.
    await pool.query('delete from services')
    const b = await create()
    await lease(pool, { first: 5180, last: 5180 }, { conversationId: b, owner: 'casper', name: 'x', kind: 'http', path: '' })
    answer = { ok: true, as: 'merge' }
    got.length = 0
    expect(await hub.declareService(as('balthasar'), { name: 'web', cwd: '.', command: 'x' })).toEqual({ ok: false, text: `all 1 service ports (5180-5180) are in use: release one in MAGI (held by the Conversation ${b.slice(0, 8)})` })
    // Reserve before accept: the runtime never stored a declaration the Magus was told is refused.
    expect(got).toEqual([])
    // S-28: with the pool full, a call the runtime refuses anyway gets the runtime's reason, not the pool's.
    answer = { ok: false, text: 'refused: not your answer now' }
    dryCalls = 0
    expect(await hub.declareService(as('balthasar'), { name: 'web', cwd: '.', command: 'x' })).toEqual({ ok: false, text: 'refused: not your answer now' })
    expect(dryCalls).toBe(1)
    expect(got).toEqual([])
  })

  test('S-25: a lease through the Hub skips a free port the runner still finds busy (a released service still listening)', async () => {
    await hub.stop()
    const runner = new FakeRunner()
    runner.busyPorts.add(5180)
    hub = makeHub({ services: { ports: { first: 5180, last: 5181 }, host: '127.0.0.1', runner } })
    const a = await create()
    const rt = await hub.open(a)
    await rt.say('serve the app', 'casper', [])
    const r = await hub.openPort({ conversationId: a, magus: 'casper' }, { name: 'web' })
    expect(r.ok).toBe(true)
    expect(r.text).toContain('Port 5181 is leased')
  })

  test('S-26: with no port pool, deleting a Conversation still cleans its services folder through the runner', async () => {
    await hub.stop()
    const runner = new FakeRunner()
    hub = makeHub({ serviceRunner: runner })
    await app.close()
    const project = await ensureProject(pool, '/tmp/sample', 'sample')
    app = await buildApp({ pool, store, hub, projectId: project.id })
    session = await loggedIn(app, pool)
    const a = await create()
    expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${a}` })).statusCode).toBe(204)
    expect(runner.calls).toEqual([`clean ${a}`])
  })

  test('without a port pool the service tools are neither pre-allowed nor served', async () => {
    await hub.stop()
    const tokens = new McpTokens()
    hub = makeHub({ mcp: { url: 'http://127.0.0.1:5175/mcp', tokens, grantsOf: async () => ({}) } })
    const a = await create()
    await hub.open(a)
    expect(starts.find((s) => s.id === 'casper')!.mcp!.allowed).toEqual(['mcp__magi__magi_declare'])
    expect(hub.servicesOn).toBe(false)
    expect((await hub.openPort({ conversationId: a, magus: 'casper' }, { name: 'web' })).ok).toBe(false)
    expect((await hub.declareService({ conversationId: a, magus: 'casper' }, { name: 'web', cwd: '.', command: 'x' })).ok).toBe(false)
  })

  test('requests for another host name are refused (DNS rebinding)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/conversations', headers: { host: 'evil.example:5175' } })
    expect(res.statusCode).toBe(403)
    expect((await app.inject({ method: 'GET', url: '/api/conversations', headers: { host: '127.0.0.1:5175' } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/api/conversations', headers: { host: 'localhost:5173' } })).statusCode).toBe(200)
  })

  test('the event stream takes the page token as ?session= (spec 2026-12-04 §6b): without it, or a wrong one, 401', async () => {
    const id = await create()
    const { cookie, pageToken } = session
    const stream = (q: string, headers: Record<string, string>) => app.inject({ method: 'GET', url: `/api/conversations/${id}/events${q}`, headers })
    for (const [q, headers] of [
      ['', { cookie }],
      ['?session=', { cookie }],
      [`?session=${'0'.repeat(64)}`, { cookie }],
      [`?session=${pageToken}x`, { cookie }],
      [`?session=${pageToken}`, { cookie: 'magi_session=' + '0'.repeat(64) }],
    ] as const) {
      const r = await stream(q, { ...headers, 'x-magi-session': '' })
      expect(r.statusCode, q).toBe(401)
      expect(r.json()).toEqual({ error: 'login required' })
    }
    const base = await app.listen({ port: 0, host: '127.0.0.1' })
    const ok = await fetch(`${base}/api/conversations/${id}/events?session=${pageToken}`, { headers: { cookie } })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toContain('text/event-stream')
    await ok.body!.cancel()
    expect((await fetch(`${base}/api/conversations/${id}/events`, { headers: { cookie } })).status).toBe(401)
  })

  test('S-55: a logout ends the event streams opened with that session; another session\'s stream stays open', async () => {
    const id = await create()
    const base = await app.listen({ port: 0, host: '127.0.0.1' })
    const other = await openSession(pool)
    const open = async (cookie: string, token: string) => {
      const res = await fetch(`${base}/api/conversations/${id}/events?session=${token}`, { headers: { cookie } })
      const reader = res.body!.getReader()
      await reader.read()
      return reader
    }
    const mine = await open(session.cookie, session.pageToken)
    const theirs = await open(`${COOKIE}=${other.cookie}`, other.pageToken)
    expect((await app.inject({ method: 'POST', url: '/api/logout' })).statusCode).toBe(204)
    const ended = await Promise.race([mine.read().then((r) => r.done), new Promise((r) => setTimeout(() => r('still open'), 2000))])
    expect(ended).toBe(true)
    // Review part 1 Minor 10: the read's own `done` (a stream closed by mistake resolves done: true), never just "some answer".
    const still = await Promise.race([theirs.read().then((r) => r.done), new Promise((r) => setTimeout(() => r('open'), 300))])
    expect([false, 'open']).toContain(still)
    await theirs.cancel()
  })

  test('S-55: an event stream ends when its session expires', async () => {
    const id = await create()
    await pool.query("update login_sessions set expires_at = now() + interval '600 milliseconds' where page_token = $1", [createHash('sha256').update(session.pageToken).digest('hex')])
    const base = await app.listen({ port: 0, host: '127.0.0.1' })
    const res = await fetch(`${base}/api/conversations/${id}/events?session=${session.pageToken}`, { headers: { cookie: session.cookie } })
    const reader = res.body!.getReader()
    let done = false
    const t0 = Date.now()
    while (!done && Date.now() - t0 < 3000) done = (await Promise.race([reader.read(), new Promise<{ done: boolean }>((r) => setTimeout(() => r({ done: false }), 3000))])).done
    expect(done).toBe(true)
  })

  test('closing the server ends open event streams instead of waiting for them', async () => {
    const id = await create()
    const base = await app.listen({ port: 0, host: '127.0.0.1' })
    const res = await fetch(`${base}/api/conversations/${id}/events?session=${session.pageToken}`, { headers: { cookie: session.cookie } })
    const reader = res.body!.getReader()
    await reader.read()
    const t0 = Date.now()
    await Promise.race([app.close(), new Promise((_, no) => setTimeout(() => no(new Error('app.close() still waiting after 2 s')), 2000))])
    expect(Date.now() - t0).toBeLessThan(2000)
    expect((await reader.read()).done).toBe(true)
  })

  test('a second open after a restart does not repeat the restart line', async () => {
    const id = await create()
    await say(id, { text: 'q', to: 'casper', files: [] })
    await (await hub.open(id)).flush()
    hub = makeHub()
    await (await hub.open(id)).flush()
    hub = makeHub()
    await (await hub.open(id)).flush()
    const evs = await new EventStore(pool).list(id)
    expect(evs.filter((e) => e.type === 'system' && String(e.text).startsWith('MAGI restarted')).length).toBeLessThanOrEqual(1)
  })

  test('server binds 127.0.0.1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'magi-h-'))
    writeFileSync(join(dir, 'anthropic.key'), 'k')
    expect(loadConfig({ MAGI_DATA_DIR: dir, MAGI_HOST: '0.0.0.0' }).host).toBe('127.0.0.1')
  })
})

describe('/api/magi/config', () => {
  const get = async () => (await app.inject({ method: 'GET', url: '/api/magi/config' })).json()
  const put = (body: unknown) => app.inject({ method: 'PUT', url: '/api/magi/config', payload: body as object })
  const strip = ({ locked: _l, agents: _a, ignored: _i, ...cfg }: Record<string, unknown>) => cfg

  test('GET returns the config, the locked text per agent and which agents are available', async () => {
    const c = await get()
    expect(Object.keys(c.magi)).toEqual(['melchior', 'balthasar', 'casper'])
    expect(c.magi.casper).toMatchObject({ agent: 'claude', model: 'haiku' })
    expect(typeof c.general).toBe('string')
    expect(c.locked).toEqual({ claude: 'LOCKED CLAUDE', codex: 'LOCKED CODEX', gemini: 'LOCKED GEMINI' })
    expect(c.agents.codex).toEqual({ available: false, why: 'no key: put it in /d/openai.key' })
    expect(c.agents.claude).toEqual({ available: true })
  })

  test('GET lists, per Magus and agent, the saved advanced keys MAGI ignores', async () => {
    const before = await get()
    expect(before.ignored.casper).toEqual({ claude: [], codex: [], gemini: [] })
    const c = strip(before) as { magi: Record<string, { advanced: Record<string, string> }> }
    c.magi.casper.advanced.claude = '{"permissions":{"deny":[]},"hooks":{}}'
    c.magi.casper.advanced.codex = 'approval_policy = "never"'
    expect((await put(c)).statusCode).toBe(204)
    const back = await get()
    expect(back.ignored.casper).toEqual({ claude: ['permissions.deny'], codex: ['approval_policy'], gemini: [] })
    expect(back.ignored.melchior.claude).toEqual([])
    expect(back.magi.casper.advanced.claude).toBe('{"permissions":{"deny":[]},"hooks":{}}')
  })

  test('GET with a stored row that cannot be parsed answers 200 with an errors field instead of failing (A12)', async () => {
    await pool.query(
      `insert into magi_magus_config (user_id, magus, agent, model, role, advanced) values ('local', 'casper', 'claude', 'haiku', 'r', $1)`,
      [JSON.stringify({ claude: '{ not json', codex: '', gemini: '' })],
    )
    const r = await app.inject({ method: 'GET', url: '/api/magi/config' })
    expect(r.statusCode).toBe(200)
    const c = r.json()
    expect(c.errors.join('\n')).toMatch(/casper.*claude/i)
    expect(c.ignored.casper.claude).toEqual([])
    expect(c.magi.casper.advanced.claude).toBe('{ not json')
  })

  test('GET never contains any key value', async () => {
    const id = await create()
    await say(id, { text: 'q', to: 'casper', files: [] })
    const body = (await app.inject({ method: 'GET', url: '/api/magi/config' })).body
    for (const k of Object.values(KEYS)) expect(body).not.toContain(k)
    expect(body).not.toContain('SENTINEL')
  })

  test('PUT saves and returns 204; GET shows it', async () => {
    const c = strip(await get()) as { general: string; magi: Record<string, { role: string }> }
    c.general = 'MY RULES'
    c.magi.casper.role = 'custom'
    expect((await put(c)).statusCode).toBe(204)
    const back = await get()
    expect(back.general).toBe('MY RULES')
    expect(back.magi.casper.role).toBe('custom')
  })

  test('PUT with broken advanced JSON returns 400 with the error, and saves nothing', async () => {
    const c = strip(await get()) as { magi: Record<string, { advanced: Record<string, string>; role: string }> }
    c.magi.casper.advanced.claude = '{ "hooks": '
    c.magi.casper.role = 'should not be saved'
    const res = await put(c)
    expect(res.statusCode).toBe(400)
    const errors = res.json().errors as string[]
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatch(/^casper claude: invalid JSON/)
    expect((await get()).magi.casper.role).not.toBe('should not be saved')
  })

  test('PUT choosing an unavailable agent returns 400 naming the Magus and the reason, and saves nothing', async () => {
    const c = strip(await get()) as { magi: Record<string, { agent: string; role: string }> }
    c.magi.casper.agent = 'gemini'
    c.magi.melchior.agent = 'codex'
    c.magi.balthasar.role = 'should not be saved'
    const res = await put(c)
    expect(res.statusCode).toBe(400)
    expect(res.json().errors).toEqual(['melchior agent: codex is not available: no key: put it in /d/openai.key', 'casper agent: gemini is not available: gate closed'])
    const back = await get()
    expect(back.magi.casper.agent).toBe('claude')
    expect(back.magi.melchior.agent).toBe('claude')
    expect(back.magi.balthasar.role).not.toBe('should not be saved')
  })

  test('PUT keeps saving the other fields while a Magus already holds an unavailable agent (E3); a new unavailable choice is still refused, naming the Magus', async () => {
    await pool.query(
      `insert into magi_magus_config (user_id, magus, agent, model, role, advanced) values ('local', 'casper', 'gemini', 'gemini-3-flash-preview', 'r', $1)`,
      [JSON.stringify({ claude: '', codex: '', gemini: '' })],
    )
    const c = strip(await get()) as { general: string; magi: Record<string, { agent: string; role: string }> }
    expect(c.magi.casper.agent).toBe('gemini')
    c.general = 'RULES WHILE GEMINI IS OFF'
    c.magi.balthasar.role = 'balthasar role kept'
    expect((await put(c)).statusCode).toBe(204)
    const back = await get()
    expect(back.general).toBe('RULES WHILE GEMINI IS OFF')
    expect(back.magi.balthasar.role).toBe('balthasar role kept')
    expect(back.magi.casper.agent).toBe('gemini')
    c.magi.melchior.agent = 'codex'
    const res = await put(c)
    expect(res.statusCode).toBe(400)
    expect(res.json().errors).toEqual(['melchior agent: codex is not available: no key: put it in /d/openai.key'])
  })

  test('PUT: an installed agent id is accepted; an unknown id is refused with "expected an installed agent" and nothing is saved', async () => {
    await new AgentStore(pool).save({ id: 'kimi-code', version: '1', source: 'registry', status: 'installed', command: '/x', args: [], keyFile: 'kimi.key', keyEnv: 'KIMI_API_KEY', models: null })
    const c = strip(await get()) as { magi: Record<string, { agent: string; role: string }> }
    c.magi.casper.agent = 'kimi-code'
    expect((await put(c)).statusCode).toBe(204)
    expect((await get()).magi.casper.agent).toBe('kimi-code')
    c.magi.melchior.agent = 'cobol'
    c.magi.balthasar.role = 'should not be saved'
    const res = await put(c)
    expect(res.statusCode).toBe(400)
    expect(res.json().errors).toEqual(['melchior agent: expected an installed agent'])
    expect((await get()).magi.balthasar.role).not.toBe('should not be saved')
  })

  test('PUT with an agent that is not a non-empty string is refused with "expected an installed agent"', async () => {
    const c = strip(await get()) as { magi: Record<string, { agent: unknown }> }
    c.magi.casper.agent = 5
    const res = await put(c)
    expect(res.statusCode).toBe(400)
    expect(res.json().errors).toEqual(['casper agent: expected an installed agent'])
  })

  // Spec 2026-12-09-synthesizer-any-agent: Settings > Magi > SYNTHESIZER is real and saved (agent plus model, default Melchior's agent).
  test('GET returns the Synthesizer setting (null: none saved, Melchior\'s agent); PUT saves it, null clears it, absent keeps it', async () => {
    expect((await get()).synthesizer).toBeNull()
    const c = strip(await get()) as Record<string, unknown> & { general: string }
    c.synthesizer = { agent: 'kimi-code', model: '' }
    await new AgentStore(pool).save({ id: 'kimi-code', version: '1', source: 'registry', status: 'installed', command: '/x', args: [], keyFile: 'kimi.key', keyEnv: 'KIMI_API_KEY', models: null })
    expect((await put(c)).statusCode).toBe(204)
    expect((await get()).synthesizer).toEqual({ agent: 'kimi-code', model: '' })
    const { synthesizer: _s, ...without } = c
    without.general = 'kept synth'
    expect((await put(without)).statusCode).toBe(204)
    expect((await get()).synthesizer).toEqual({ agent: 'kimi-code', model: '' })
    expect((await put({ ...c, synthesizer: null })).statusCode).toBe(204)
    expect((await get()).synthesizer).toBeNull()
  })

  test('PUT choosing an unavailable Synthesizer agent returns 400 with the reason and saves nothing; a bad shape is refused', async () => {
    const c = strip(await get()) as Record<string, unknown>
    c.general = 'not saved'
    c.synthesizer = { agent: 'codex', model: 'gpt-5.5' }
    const res = await put(c)
    expect(res.statusCode).toBe(400)
    expect(res.json().errors).toEqual(['synthesizer agent: codex is not available: no key: put it in /d/openai.key'])
    expect((await get()).general).not.toBe('not saved')
    for (const bad of [{ agent: '', model: '' }, { agent: 'claude' }, 'claude']) {
      const r = await put({ ...c, synthesizer: bad })
      expect(r.statusCode, JSON.stringify(bad)).toBe(400)
    }
    const cobol = await put({ ...c, synthesizer: { agent: 'cobol', model: '' } })
    expect(cobol.json().errors).toEqual(['synthesizer agent: expected an installed agent'])
  })

  test('PUT keeps saving while the saved Synthesizer agent became unavailable (as E3 for a Magus)', async () => {
    await pool.query("insert into magi_synth_config (user_id, agent, model) values ('local', 'codex', 'gpt-5.5')")
    const c = strip(await get()) as Record<string, unknown>
    c.general = 'saved while codex has no key'
    expect((await put(c)).statusCode).toBe(204)
    expect((await get()).general).toBe('saved while codex has no key')
  })

  test("L1: an empty model is saved as the agent's default, for every agent (the page says so; Gemini lists no models)", async () => {
    await pool.query(
      `insert into magi_magus_config (user_id, magus, agent, model, role, advanced) values ('local', 'casper', 'gemini', 'gemini-3-flash-preview', 'r', $1)`,
      [JSON.stringify({ claude: '', codex: '', gemini: '' })],
    )
    await new AgentStore(pool).save({ id: 'kimi-code', version: '1', source: 'registry', status: 'installed', command: '/x', args: [], keyFile: 'kimi.key', keyEnv: 'KIMI_API_KEY', models: null })
    const c = strip(await get()) as { magi: Record<string, { agent: string; model: unknown }> }
    c.magi.balthasar.agent = 'kimi-code'
    for (const id of ['melchior', 'balthasar', 'casper']) c.magi[id]!.model = ''
    expect((await put(c)).statusCode).toBe(204)
    const back = await get()
    expect([back.magi.melchior.agent, back.magi.balthasar.agent, back.magi.casper.agent]).toEqual(['claude', 'kimi-code', 'gemini'])
    expect([back.magi.melchior.model, back.magi.balthasar.model, back.magi.casper.model]).toEqual(['', '', ''])
    // Still a string: anything else is refused.
    c.magi.casper.model = 5
    const res = await put(c)
    expect(res.statusCode).toBe(400)
    expect(res.json().errors).toEqual(['casper model: expected a string'])
  })

  test('PUT with a malformed body returns 400 with errors', async () => {
    const res = await put({ general: 5, magi: { casper: { agent: 'cobol' } } })
    expect(res.statusCode).toBe(400)
    expect(res.json().errors.length).toBeGreaterThan(0)
  })

  test("a role change saved via PUT reaches the Magus's next AgentStart.instructions, not the current turn", async () => {
    const id = await create()
    await say(id, { text: 'q', to: 'casper', files: [] })
    const before = starts.length
    const c = strip(await get()) as { magi: Record<string, { role: string }> }
    c.magi.casper.role = 'You are CASPER, with a NEW ROLE.'
    expect((await put(c)).statusCode).toBe(204)
    await (await hub.open(id)).flush()
    expect(starts).toHaveLength(before)
    agents.casper.fire({ kind: 'result', ok: true, subtype: 'success', text: 'done', costUsd: 0, contextWindow: null, sessionId: 's1' })
    await (await hub.open(id)).flush()
    await say(id, { text: 'again', to: 'casper', files: [] })
    expect(starts.length).toBe(before + 1)
    expect(starts.at(-1)!.id).toBe('casper')
    expect(starts.at(-1)!.instructions).toContain('NEW ROLE')
    expect(starts.at(-1)!.apiKey).toBe(KEYS.claude)
  })
})

// Task 5 of the reachable services (spec 2026-12-04-reachable-services §5, §6, rulings S8, S11; Review Focus 4, 5).
describe('services in the Conversation lifecycle and over HTTP', () => {
  const PORTS = { first: 5180, last: 5182 }
  let runner: FakeRunner
  /** A fresh app on a Hub with a port pool and the fake runner (plus `extra`). */
  async function withServices(extra: Partial<ConstructorParameters<typeof Hub>[0]> = {}) {
    await hub.stop()
    await app.close()
    runner = new FakeRunner()
    hub = makeHub({ services: { ports: PORTS, host: 'magi.local', runner }, ...extra })
    const project = await ensureProject(pool, '/tmp/sample', 'sample')
    app = await buildApp({ pool, store, hub, projectId: project.id })
    session = await loggedIn(app, pool)
  }
  const merged = (conversationId: string, name = 'web') =>
    lease(pool, PORTS, { conversationId, owner: 'merged', name, kind: 'http', path: '/ui', cwd: 'app', command: 'npm start' })
  const mine = (conversationId: string, owner: MagusId = 'casper', name = 'dev') => lease(pool, PORTS, { conversationId, owner, name, kind: 'http', path: '' })
  const result = (id: MagusId, text: string) => agents[id].fire({ kind: 'result', ok: true, subtype: 'success', text, costUsd: 0, contextWindow: 1, sessionId: `s-${id}` })
  const VOTE = '{"agreement": 90, "why": "ok"}'
  const rowsOf = async (a: string) => (await pool.query('select owner, name, kind, path, port, cwd, command from services where conversation_id = $1 order by port', [a])).rows

  test('a published three-Magi result (single changer): its proposal becomes the merged lease and every merged service starts from magi/<conv>; the next reply lists it', async () => {
    const inputs: string[] = []
    await withServices({ versionsFor: () => oneChanger('casper'), synth: async (_q, x) => (inputs.push(x), { text: 'merged', model: 'm', costUsd: 0 }) })
    const a = await create()
    const rt = await hub.open(a)
    await rt.say('serve a counter app', 'all', [])
    const d = await hub.declareService({ conversationId: a, magus: 'casper' }, { name: 'web', cwd: 'app', command: 'npm start', path: '/ui' })
    expect(d.ok).toBe(true)
    expect(d.text).toContain('http://magi.local:5180/ui')
    // MELCHIOR's proposal (not the changer): reserved for the turn, then dropped.
    expect((await hub.declareService({ conversationId: a, magus: 'melchior' }, { name: 'api', cwd: 'api', command: 'node s.js' })).text).toContain('http://magi.local:5181')
    expect(await rowsOf(a)).toEqual([
      { owner: 'merged', name: 'web', kind: 'http', path: '/ui', port: 5180, cwd: null, command: null },
      { owner: 'merged', name: 'api', kind: 'http', path: '', port: 5181, cwd: null, command: null },
    ])
    // A reservation is not a service yet: not in the card list.
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${a}/services` })).json()).toEqual([])
    for (const id of IDS) result(id, `${id} answer`)
    await rt.flush()
    expect(runner.calls).toEqual([])
    // Ruling S12: this turn's reply already has the address, as pending the vote; MELCHIOR's proposal is not listed.
    // Update 2026-12-11: never started yet, so no address.
    expect(inputs[0]).toContain('<service name="web" state="pending-vote" reason="it starts only if the reply vote passes"/>')
    expect(inputs[0]).not.toContain('5180')
    expect(inputs[0]).not.toContain('name="api"')
    for (const id of IDS) result(id, VOTE)
    await rt.flush()
    // The publish keeps the reserved port and fills cwd and command; the dropped proposal frees its port.
    expect(await rowsOf(a)).toEqual([{ owner: 'merged', name: 'web', kind: 'http', path: '/ui', port: 5180, cwd: 'app', command: 'npm start' }])
    expect(runner.calls).toEqual([`start web magi/${a}`])
    // The next turn's reply: the service with its address (MAGI_SERVICE_HOST) and its state.
    await rt.say('and now?', 'all', [])
    for (const id of IDS) result(id, `${id} again`)
    await rt.flush()
    expect(inputs[1]).toContain('<service name="web" state="starting" reason="MAGI started it; its port does not answer yet"/>')
    expect(inputs[1]).not.toContain('5180')
  })

  // Task 5 review R1: two Magi propose the same new name; the pending address is the single changer's own path.
  test('update 2026-12-11: a pending-vote service has no address, whoever reserved the name first', async () => {
    const inputs: string[] = []
    await withServices({ versionsFor: () => oneChanger('casper'), synth: async (_q, x) => (inputs.push(x), { text: 'merged', model: 'm', costUsd: 0 }) })
    const a = await create()
    const rt = await hub.open(a)
    await rt.say('serve a counter app', 'all', [])
    await hub.declareService({ conversationId: a, magus: 'melchior' }, { name: 'web', cwd: '.', command: 'x', path: '/other' })
    await hub.declareService({ conversationId: a, magus: 'casper' }, { name: 'web', cwd: 'app', command: 'npm start', path: '/ui' })
    for (const id of IDS) result(id, `${id} answer`)
    await rt.flush()
    expect(inputs[0]).toContain('<service name="web" state="pending-vote" reason="it starts only if the reply vote passes"/>')
    expect(inputs[0]).not.toContain('address=')
  })

  // Update 2026-12-11 (spec 2026-12-04-reachable-services; live case "avviala e dammi il link", nobody changed a file).
  const noChange = (exists: boolean): Versions => ({ ...oneChanger('casper'), changed: async () => false, merged: async () => ({ exists, top: [] }) })
  const BAL = { name: 'web', cwd: 'app', command: 'npm install && npm run dev -- --host $HOST --port $PORT', path: '/ui' }

  test('update 2026-12-11: a no-change three-Magi turn serves the last declaration from the Project\'s head before the Synthesizer; a link only once it runs', async () => {
    const inputs: string[] = []
    await withServices({ versionsFor: () => noChange(false), synth: async (_q, x) => (inputs.push(x), { text: 'served', model: 'm', costUsd: 0 }) })
    const a = await create()
    const rt = await hub.open(a)
    await rt.say('avviala e dammi il link', 'all', [])
    expect((await hub.declareService({ conversationId: a, magus: 'melchior' }, { name: 'web', cwd: '.', command: 'npm run dev', path: '/ui' })).ok).toBe(true)
    expect((await hub.declareService({ conversationId: a, magus: 'balthasar' }, BAL)).ok).toBe(true)
    expect((await hub.openPort({ conversationId: a, magus: 'casper' }, { name: 'web' })).ok).toBe(false)
    for (const id of IDS) result(id, `${id} answer`)
    await rt.flush()
    // BALTHASAR's call was the last valid one: committed as the merged service and started from the Project's head (no branch yet).
    expect(await rowsOf(a)).toEqual([{ owner: 'merged', name: 'web', kind: 'http', path: '/ui', port: 5180, cwd: 'app', command: BAL.command }])
    expect(runner.calls).toEqual(['start web HEAD'])
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toContain('<service name="web" state="starting" reason="MAGI started it; its port does not answer yet"/>')
    expect(inputs[0]).not.toContain('5180')
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${a}/services` })).json()).toEqual([expect.objectContaining({ owner: 'merged', name: 'web', port: 5180, state: 'starting' })])
    for (const id of IDS) result(id, VOTE)
    await rt.flush()
    expect(runner.calls).toEqual(['start web HEAD'])
    // Running: the next reply gets the link; the same declaration again leaves it running.
    const web = (await pool.query("select id from services where conversation_id = $1 and name = 'web'", [a])).rows[0].id as string
    runner.set(web, 'running')
    await rt.say('il link?', 'all', [])
    expect((await hub.declareService({ conversationId: a, magus: 'casper' }, BAL)).ok).toBe(true)
    for (const id of IDS) result(id, `${id} again`)
    await rt.flush()
    expect(runner.calls).toEqual(['start web HEAD'])
    expect(inputs[1]).toContain('<service name="web" state="running" address="http://magi.local:5180/ui"/>')
    for (const id of IDS) result(id, VOTE)
    await rt.flush()
    // Failed: the reason is its last output, and no address.
    runner.logs.set(web, ['> vite', 'npm ERR! missing script: dev'])
    runner.set(web, 'failed')
    await rt.say('e ora?', 'all', [])
    for (const id of IDS) result(id, `${id} third`)
    await rt.flush()
    expect(inputs[2]).toContain('<service name="web" state="failed" reason="it stopped: > vite | npm ERR! missing script: dev"/>')
    for (const id of IDS) result(id, VOTE)
    await rt.flush()
    // The card's Start uses the same source rule: still no branch, so the Project's HEAD; once the branch exists, magi/<conv>.
    runner.calls.length = 0
    const post = (op: string) => app.inject({ method: 'POST', url: `/api/conversations/${a}/services/${web}/${op}` })
    expect((await post('start')).statusCode).toBe(204)
    expect(runner.calls).toEqual(['start web HEAD'])
    runner.branches.add(a)
    expect((await post('start')).statusCode).toBe(204)
    expect(runner.calls).toEqual(['start web HEAD', `start web magi/${a}`])
  })

  // Update 2026-12-18 (live case: the card's Start ran a Magus's declared command on the Project's head, which held none of its app).
  test('update 2026-12-18: Start with no branch is refused while a Magus holds unpublished work; with none it runs from the Project\'s head', async () => {
    let unpublished: MagusId | null = 'melchior'
    await withServices({ versionsFor: () => ({ ...oneChanger('casper'), changed: async (id) => id === unpublished }) })
    const a = await create()
    await hub.open(a)
    const row = await merged(a)
    const r = await app.inject({ method: 'POST', url: `/api/conversations/${a}/services/${row.id}/start` })
    expect(r.statusCode).toBe(400)
    expect(r.json().error).toBe("The Magi's work in this Conversation is not published yet (MELCHIOR): send a turn to merge it, then press Start.")
    expect(runner.calls).toEqual([])
    unpublished = null
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${a}/services/${row.id}/start` })).statusCode).toBe(204)
    expect(runner.calls).toEqual(['start web HEAD'])
  })

  test('update 2026-12-11: with a branch the service is served from magi/<conv>; a changed declaration restarts a running one; a stopped one has no link', async () => {
    const inputs: string[] = []
    await withServices({ versionsFor: () => noChange(true), synth: async (_q, x) => (inputs.push(x), { text: 'served', model: 'm', costUsd: 0 }) })
    const a = await create()
    runner.branches.add(a)
    const rt = await hub.open(a)
    const row = await merged(a)
    const api = await merged(a, 'api')
    runner.set(row.id, 'running')
    await rt.say('restart it', 'all', [])
    expect((await hub.declareService({ conversationId: a, magus: 'casper' }, { name: 'web', cwd: 'app', command: 'npm run dev', path: '/ui' })).ok).toBe(true)
    for (const id of IDS) result(id, `${id} answer`)
    await rt.flush()
    // Only the declared service starts: `api`, not declared this turn, is left as it is (stopped: no link).
    expect(runner.calls).toEqual([`start web magi/${a}`])
    expect(inputs[0]).toContain('<service name="api" state="stopped" reason="it is not running; it starts after the next publish, or with Start on the Services card"/>')
    expect(inputs[0]).not.toContain(`:${api.port}`)
  })

  // Task 5 review M5: the reply (here the turn's end after a single changer's publish) is not held by a slow start.
  test('a start that hangs holds the publish for about 5 s at most', { timeout: 15_000 }, async () => {
    await withServices({ versionsFor: () => oneChanger('casper') })
    runner.startHangs = true
    const a = await create()
    const rt = await hub.open(a)
    await rt.say('serve a counter app', 'all', [])
    await hub.declareService({ conversationId: a, magus: 'casper' }, { name: 'web', cwd: 'app', command: 'npm start' })
    for (const id of IDS) result(id, `${id} answer`)
    await rt.flush()
    const t0 = Date.now()
    for (const id of IDS) result(id, VOTE)
    await rt.flush()
    expect(Date.now() - t0).toBeLessThan(8_000)
    expect(runner.calls).toEqual([`start web magi/${a}`])
    expect((await store.list(a)).some((e) => e.type === 'turn-end')).toBe(true)
  })

  // Ticket 18: the operations history records each service event.
  test('operations: services published (merge and one Magus), failed, stopped, started, start refused and removed', async () => {
    await pool.query('truncate operations')
    await withServices({ versionsFor: () => oneChanger('casper'), ops: new OperationLog(pool) })
    const a = await create()
    const rt = await hub.open(a)
    await rt.say('serve a counter app', 'all', [])
    await hub.declareService({ conversationId: a, magus: 'casper' }, { name: 'web', cwd: 'app', command: 'npm start', path: '/ui' })
    for (const id of IDS) result(id, `${id} answer`)
    await rt.flush()
    for (const id of IDS) result(id, VOTE)
    await rt.flush()
    // CASPER's version was published, so magi/<conv> exists (the fake runner's source does not see the publish by itself).
    runner.branches.add(a)
    const web = (await pool.query("select id from services where conversation_id = $1 and name = 'web'", [a])).rows[0].id as string
    runner.logs.set(web, ['npm ERR! missing script: start'])
    runner.set(web, 'failed')
    await new Promise((r) => setTimeout(r, 50))
    const post = (op: string) => app.inject({ method: 'POST', url: `/api/conversations/${a}/services/${web}/${op}` })
    expect((await post('stop')).statusCode).toBe(204)
    expect((await post('start')).statusCode).toBe(204)
    runner.startFails = true
    expect((await post('start')).statusCode).toBe(400)
    runner.startFails = false
    expect((await post('release')).statusCode).toBe(204)
    await rt.say('serve your dev copy', 'casper', [])
    expect((await hub.openPort({ conversationId: a, magus: 'casper' }, { name: 'dev' })).ok).toBe(true)
    const r = (await opRows()).filter((x) => x.kind === 'service')
    expect(r.map((x) => [x.outcome, x.title, x.by])).toEqual([
      ['ok', 'Service published · web', 'system'],
      ['failed', 'Service failed · web', 'system'],
      ['ok', 'Service stopped · web', 'user'],
      ['ok', 'Service started · web', 'user'],
      ['failed', 'Service start refused · web', 'user'],
      ['ok', 'Service removed · web', 'user'],
      ['ok', 'Service published · dev', 'CASPER'],
    ])
    expect(r[0]!.details).toEqual([['Conversation', a], ['Service', 'web'], ['Port', '5180'], ['Address', 'http://magi.local:5180/ui'], ['Runs', 'the merged version, run by MAGI']])
    expect(r[1]!.details).toContainEqual(['Last output', 'npm ERR! missing script: start'])
  })

  // Task 5 review M4: a start the runner refuses before any spawn is a 400 with its reason, not a 500.
  test('POST start refused by the runner answers 400 with the reason', async () => {
    await withServices()
    const a = await create()
    const web = await merged(a)
    runner.startFails = true
    const r = await app.inject({ method: 'POST', url: `/api/conversations/${a}/services/${web.id}/start` })
    expect(r.statusCode).toBe(400)
    expect(r.json().error).toContain("cwd '../x' must be relative")
  })

  test('routes: list with states, stop, start (merged only), log, release frees the port; another Conversation\'s service is 404', async () => {
    await withServices()
    const a = await create()
    const b = await create()
    const web = await merged(a)
    const dev = await mine(a)
    const theirs = await mine(b, 'melchior', 'x')
    // A merged service comes from a published merge: magi/<conv> exists (update 2026-12-11: Start uses the runner's source rule).
    runner.branches.add(a)
    runner.states.set(web.id, 'running')
    runner.logs.set(web.id, ['listening on 5180'])
    const list = await app.inject({ method: 'GET', url: `/api/conversations/${a}/services` })
    expect(list.statusCode).toBe(200)
    expect(list.json()).toEqual([
      { id: web.id, owner: 'merged', name: 'web', kind: 'http', path: '/ui', port: 5180, state: 'running' },
      { id: dev.id, owner: 'casper', name: 'dev', kind: 'http', path: '', port: 5181, state: 'stopped' },
    ])
    const post = (sid: string, op: string, conv = a) => app.inject({ method: 'POST', url: `/api/conversations/${conv}/services/${sid}/${op}` })
    expect((await post(web.id, 'stop')).statusCode).toBe(204)
    expect(runner.calls).toEqual([`stop ${web.id}`])
    expect((await post(web.id, 'start')).statusCode).toBe(204)
    expect(runner.calls.at(-1)).toBe(`start web magi/${a}`)
    // Start and stop are for a merged service: a Magus's own runs in its clone (review M1: a stop would only end the probe).
    expect((await post(dev.id, 'start')).statusCode).toBe(409)
    expect((await post(dev.id, 'stop')).statusCode).toBe(409)
    expect(runner.calls).not.toContain(`stop ${dev.id}`)
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${a}/services/${web.id}/log` })).json()).toEqual({ lines: ['listening on 5180'] })
    // Another Conversation's service, or none: 404, nothing done.
    const before = runner.calls.length
    for (const r of [await post(theirs.id, 'stop'), await post('nope', 'start'), await post(theirs.id, 'release'), await app.inject({ method: 'GET', url: `/api/conversations/${a}/services/${theirs.id}/log` })]) expect(r.statusCode).toBe(404)
    expect(runner.calls.length).toBe(before)
    // Release a Magus's service: its probe stops, its lease goes, its port is free again.
    expect((await post(dev.id, 'release')).statusCode).toBe(204)
    expect(runner.calls.at(-1)).toBe(`stop ${dev.id}`)
    // S-23: the runner forgets it (state, log).
    expect(runner.forgotten).toEqual([dev.id])
    expect((await mine(b, 'casper', 'next')).port).toBe(5181)
    // Release (remove) a merged service: stopped and its declaration deleted.
    expect((await post(web.id, 'release')).statusCode).toBe(204)
    expect(runner.calls.at(-1)).toBe(`stop ${web.id}`)
    expect(await rowsOf(a)).toEqual([])
    // Review M6: a released service is forgotten: a later change of its id reaches no stream.
    const heard: unknown[] = []
    hub.onService(a, (e) => void heard.push(e))
    runner.set(web.id, 'running')
    expect(heard).toEqual([])
  })

  test('every service route needs the login cookie and the page token', async () => {
    await withServices()
    const a = await create()
    const web = await merged(a)
    const routes: Array<['GET' | 'POST', string]> = [
      ['GET', `/api/conversations/${a}/services`],
      ['POST', `/api/conversations/${a}/services/${web.id}/stop`],
      ['POST', `/api/conversations/${a}/services/${web.id}/start`],
      ['POST', `/api/conversations/${a}/services/${web.id}/release`],
      ['GET', `/api/conversations/${a}/services/${web.id}/log`],
    ]
    for (const [method, url] of routes) {
      for (const headers of [{ cookie: '', 'x-magi-session': '' }, { cookie: session.cookie, 'x-magi-session': '' }, { cookie: '', 'x-magi-session': session.pageToken }]) {
        const r = await app.inject({ method, url, headers })
        expect(r.statusCode, `${method} ${url}`).toBe(401)
      }
    }
    expect(runner.calls).toEqual([])
    expect(await rowsOf(a)).toHaveLength(1)
  })

  test('deleting a Conversation stops each of its services, then cleans its folder, then releases its leases', async () => {
    await withServices()
    const a = await create()
    const web = await merged(a)
    const dev = await mine(a)
    await hub.open(a)
    let rowsAtClean = -1
    runner.onClean = async () => void (rowsAtClean = (await rowsOf(a)).length)
    expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${a}` })).statusCode).toBe(204)
    expect(runner.calls.slice(-3).sort()).toEqual([`clean ${a}`, `stop ${dev.id}`, `stop ${web.id}`].sort())
    expect(runner.calls.at(-1)).toBe(`clean ${a}`)
    expect(rowsAtClean).toBe(2)
    expect((await pool.query('select count(*)::int as n from services')).rows[0].n).toBe(0)
    // S-23: each of its services is forgotten by the runner.
    expect(runner.forgotten.sort()).toEqual([dev.id, web.id].sort())
  })

  test('switching Conversation leaves merged services running; one-Magus services are gone with their agent (stopped)', async () => {
    await withServices()
    const a = await create()
    const b = await create()
    const web = await merged(a)
    const dev = await mine(a)
    await hub.open(a)
    await hub.open(b)
    expect(runner.calls).toContain(`stop ${dev.id}`)
    expect(runner.calls).not.toContain(`stop ${web.id}`)
  })

  test('at MAGI start merged services are reported stopped and nothing starts on its own', async () => {
    const a = await create()
    await merged(a)
    await hub.stop()
    await app.close()
    const root = mkdtempSync(join(tmpdir(), 'magi-svc-'))
    const real = new ServiceRunner({ launcher: directLauncher, dataDir: root, repoOf: () => root })
    hub = makeHub({ services: { ports: PORTS, host: '127.0.0.1', runner: real } })
    const project = await ensureProject(pool, '/tmp/sample', 'sample')
    app = await buildApp({ pool, store, hub, projectId: project.id })
    session = await loggedIn(app, pool)
    await hub.open(a)
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${a}/services` })).json()).toEqual([expect.objectContaining({ owner: 'merged', name: 'web', state: 'stopped' })])
  })

  test('the event stream pushes { type: "service", id, state } live on every change, and stores nothing', async () => {
    await withServices()
    const a = await create()
    const web = await merged(a)
    const base = await app.listen({ port: 0, host: '127.0.0.1' })
    const res = await fetch(`${base}/api/conversations/${a}/events?session=${session.pageToken}`, { headers: { cookie: session.cookie } })
    const reader = res.body!.getReader()
    await reader.read()
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${a}/services/${web.id}/start` })).statusCode).toBe(204)
    let buf = ''
    let found: Record<string, unknown> | undefined
    const deadline = Date.now() + 5000
    while (!found && Date.now() < deadline) {
      const { value, done } = await reader.read()
      if (done) break
      buf += new TextDecoder().decode(value)
      for (const chunk of buf.split('\n\n')) if (chunk.startsWith('data: ')) {
        const e = JSON.parse(chunk.slice(6))
        if (e.type === 'service') found = e
      }
    }
    await reader.cancel()
    expect(found).toMatchObject({ type: 'service', id: web.id, state: 'starting' })
    expect((await store.list(a)).filter((e) => e.type === 'service')).toEqual([])
  })
  // Update 2026-12-18: merged services restart with MAGI, their log is kept.
  const wantedIds = async () => (await wantedMerged(pool)).map((r) => r.id)
  const post = (a: string, sid: string, op: string) => app.inject({ method: 'POST', url: `/api/conversations/${a}/services/${sid}/${op}` })

  test('restart flag: the card Start sets it, Stop clears it, a refused start leaves it clear, a failure clears it', async () => {
    await withServices()
    const a = await create()
    const web = await merged(a)
    expect(await wantedIds()).toEqual([])
    expect((await post(a, web.id, 'start')).statusCode).toBe(204)
    expect(await wantedIds()).toEqual([web.id])
    expect((await post(a, web.id, 'stop')).statusCode).toBe(204)
    expect(await wantedIds()).toEqual([])
    runner.startFails = true
    expect((await post(a, web.id, 'start')).statusCode).toBe(400)
    expect(await wantedIds()).toEqual([])
    runner.startFails = false
    await post(a, web.id, 'start')
    expect(await wantedIds()).toEqual([web.id])
    runner.set(web.id, 'failed')
    await new Promise((r) => setTimeout(r, 100))
    expect(await wantedIds()).toEqual([])
  })

  test('restart flag: a failure during the start itself leaves it clear; a publish sets it; Remove drops the row', async () => {
    await withServices({ versionsFor: () => oneChanger('casper') })
    const a = await create()
    const rt = await hub.open(a)
    await rt.say('serve it', 'all', [])
    await hub.declareService({ conversationId: a, magus: 'casper' }, { name: 'web', cwd: 'app', command: 'npm start', path: '/ui' })
    for (const id of IDS) result(id, `${id} answer`)
    await rt.flush()
    for (const id of IDS) result(id, VOTE)
    await rt.flush()
    const web = (await pool.query("select id from services where conversation_id = $1 and name = 'web'", [a])).rows[0].id as string
    expect(await wantedIds()).toEqual([web])
    await hub.serviceAction(a, web, 'release')
    expect(await wantedIds()).toEqual([])
  })

  test("MAGI's own shutdown (stopAll) does not touch the flag: the hub never clears it on its own stop", async () => {
    await withServices()
    const a = await create()
    const web = await merged(a)
    await post(a, web.id, 'start')
    await hub.stop()
    expect(await wantedIds()).toEqual([web.id])
  })

  test('restartServices starts each wanted merged service from the source rule with its stored log, and records it in Operations', async () => {
    await pool.query('truncate operations')
    await withServices({ ops: new OperationLog(pool) })
    const a = await create()
    const b = await create()
    const web = await merged(a, 'web')
    const api = await merged(b, 'api')
    const dev = await mine(a)
    runner.branches.add(a)
    await setWanted(pool, web.id, true)
    await setWanted(pool, api.id, true)
    await setWanted(pool, dev.id, true)
    await saveServiceLog(pool, web.id, ['listening on 5180'])
    await hub.restartServices()
    expect(runner.calls.sort()).toEqual([`start api HEAD`, `start web magi/${a}`])
    expect(runner.startLogs.map((l) => l ?? []).sort()).toEqual([[], ['listening on 5180']])
    expect((await wantedIds()).sort()).toEqual([web.id, api.id].sort())
    const r = (await opRows()).filter((x) => x.kind === 'service')
    expect(r.map((x) => [x.outcome, x.title, x.by]).sort()).toEqual([
      ['ok', 'Service restarted after MAGI restart · api', 'system'],
      ['ok', 'Service restarted after MAGI restart · web', 'system'],
    ])
    expect(r.find((x) => x.title.endsWith('web'))!.details).toEqual([['Conversation', a], ['Service', 'web'], ['Port', String(web.port)], ['Address', `http://magi.local:${web.port}/ui`]])
  })

  test('restartServices: a refused start is recorded, clears the flag, and the others still start', async () => {
    await pool.query('truncate operations')
    await withServices({ ops: new OperationLog(pool) })
    const a = await create()
    const bad = await merged(a, 'bad')
    const good = await merged(a, 'good')
    await setWanted(pool, bad.id, true)
    await setWanted(pool, good.id, true)
    runner.refuseNames.add('bad')
    await expect(hub.restartServices()).resolves.toBeUndefined()
    expect(runner.calls).toEqual(['start good HEAD'])
    expect(await wantedIds()).toEqual([good.id])
    const r = (await opRows()).filter((x) => x.kind === 'service')
    expect(r.map((x) => [x.outcome, x.title]).sort()).toEqual([
      ['failed', 'Service restart failed · bad'],
      ['ok', 'Service restarted after MAGI restart · good'],
    ])
    expect(r.find((x) => x.outcome === 'failed')!.details).toContainEqual(['Error', "service: cwd '../x' must be relative, without '..'"])
  })

  test('restartServices with no service pool does nothing', async () => {
    const lone = makeHub()
    await expect(lone.restartServices()).resolves.toBeUndefined()
    await lone.stop()
  })

  test('the log answers from the store when the runner has none; the runner\'s own lines win', async () => {
    await withServices()
    const a = await create()
    const web = await merged(a)
    await saveServiceLog(pool, web.id, ['stored line'])
    const log = async () => (await app.inject({ method: 'GET', url: `/api/conversations/${a}/services/${web.id}/log` })).json()
    expect(await log()).toEqual({ lines: ['stored line'] })
    runner.logs.set(web.id, ['live line'])
    expect(await log()).toEqual({ lines: ['live line'] })
    expect(await getServiceLog(pool, web.id)).toEqual(['stored line'])
  })

})

describe('plain-folder Projects (S-07)', () => {
  const SHA = 'a'.repeat(40)
  /** A hub whose Conversations are plain-folder ones (their `source` file says folder) with fake folder versions, and its app. */
  async function plainApp(notice: { credentials: string[]; nested: string[] } = { credentials: [], nested: [] }, applyFails?: Error) {
    const dataDir = mkdtempSync(join(tmpdir(), 'magi-h-plain-'))
    const asked: string[] = []
    let applied = false
    const versions: Versions = {
      ...oneChanger('casper'),
      folder: {
        changes: async () => ({ sha: SHA, changes: [{ path: 'new.txt', status: 'A' }], applied }),
        apply: async (sha) => {
          asked.push(sha)
          if (applyFails) throw applyFails
          if (sha !== SHA) return { ok: false, conflicts: [], stale: true }
          if (applied) return { ok: true, written: 0 }
          applied = true
          return { ok: true, written: 1 }
        },
      },
    }
    await hub.stop()
    const h = makeHub({
      dataDir,
      prepare: async (convId) => {
        mkdirSync(join(dataDir, 'work', convId), { recursive: true })
        writeFileSync(join(dataDir, 'work', convId, 'source'), 'folder\n')
        writeFileSync(join(dataDir, 'work', convId, 'folder-notice.json'), JSON.stringify(notice))
        return Object.fromEntries(IDS.map((id) => [id, { cwd: `/w/${id}`, configDir: join(dataDir, `c-${id}`) }])) as never
      },
      versionsFor: () => versions,
      // P18: the read goes to the store directly (main.ts: folderStateOf), never through an opened Conversation.
      folderState: async () => ({ sha: SHA, changes: [{ path: 'new.txt', status: 'A' }], applied }),
    })
    hub = h
    const project = await ensureProject(pool, '/tmp/plain', 'plain')
    const a = await buildApp({ pool, store, hub: h, projectId: project.id })
    await loggedIn(a, pool)
    return { a, asked, h }
  }

  test('the Conversation start says MAGI keeps the versions, names the left-out credentials, once', async () => {
    const { a } = await plainApp({ credentials: ['.env', 'conf/id_rsa'], nested: ['vendor/lib'] })
    const id = (await a.inject({ method: 'POST', url: '/api/conversations' })).json().id as string
    await (await hub.open(id)).flush()
    await hub.stop()
    await (await hub.open(id)).flush()
    const texts = (await store.list(id)).filter((e) => e.type === 'system').map((e) => e.text)
    expect(texts.filter((t) => t === 'MAGI keeps the versions of this folder; your folder is changed only when you press Apply.')).toHaveLength(1)
    expect(texts).toContain('MAGI left these files out of what the Magi see, as they look like credentials: .env, conf/id_rsa.')
    expect(texts).toContain('MAGI left these folders out, as each holds its own git repository: vendor/lib.')
    await a.close()
  })

  test('GET folder-changes and POST apply (cookie + page token), refusals and the applied line', async () => {
    const { a, asked } = await plainApp()
    const id = (await a.inject({ method: 'POST', url: '/api/conversations' })).json().id as string
    // P18: a read never opens the Conversation (it would stop another Conversation's agents).
    const other = (await a.inject({ method: 'POST', url: '/api/conversations' })).json().id as string
    await (await hub.open(other)).flush()
    const startsBefore = starts.length
    const changes = await a.inject({ method: 'GET', url: `/api/conversations/${id}/folder-changes` })
    expect(changes.statusCode).toBe(200)
    expect(changes.json()).toEqual({ kind: 'folder', sha: SHA, changes: [{ path: 'new.txt', status: 'A' }], applied: false })
    expect(starts.length).toBe(startsBefore)
    expect(await store.list(id)).toEqual([])
    expect((await a.inject({ method: 'POST', url: `/api/conversations/${id}/apply`, payload: { sha: 'HEAD' } })).statusCode).toBe(400)
    expect((await a.inject({ method: 'POST', url: `/api/conversations/${id}/apply`, payload: { sha: 'b'.repeat(40) } })).json()).toEqual({ ok: false, conflicts: [], stale: true })
    const ok = await a.inject({ method: 'POST', url: `/api/conversations/${id}/apply`, payload: { sha: SHA } })
    expect(ok.json()).toEqual({ ok: true, written: 1 })
    expect((await a.inject({ method: 'POST', url: `/api/conversations/${id}/apply`, payload: { sha: SHA } })).json()).toEqual({ ok: true, written: 0 })
    expect(asked).toEqual(['b'.repeat(40), SHA, SHA])
    const evs = await store.list(id)
    expect(evs.filter((e) => e.type === 'system' && e.text === 'Applied 1 file to the folder.')).toHaveLength(1)
    expect(evs.filter((e) => e.type === 'folder-applied').map((e) => [e.sha, e.written])).toEqual([[SHA, 1]])
    expect((await a.inject({ method: 'GET', url: '/api/conversations/nope/folder-changes' })).statusCode).toBe(404)
    // Without the session, refused like every /api route.
    const bare = await a.inject({ method: 'GET', url: `/api/conversations/${id}/folder-changes`, headers: { cookie: '', 'x-magi-session': '' } })
    expect(bare.statusCode).toBe(401)
    await a.close()
  })

  // Ticket 18: Apply to a plain folder in the operations history (written, nothing new, refused as stale, failed).
  test('operations: each Apply to a plain folder is a row; a git Conversation\'s refused Apply is not', async () => {
    await pool.query('truncate operations')
    const { a } = await plainApp()
    const id = (await a.inject({ method: 'POST', url: '/api/conversations' })).json().id as string
    await a.inject({ method: 'POST', url: `/api/conversations/${id}/apply`, payload: { sha: 'b'.repeat(40) } })
    await a.inject({ method: 'POST', url: `/api/conversations/${id}/apply`, payload: { sha: SHA } })
    await a.inject({ method: 'POST', url: `/api/conversations/${id}/apply`, payload: { sha: SHA } })
    const r = (await opRows()).filter((x) => x.kind === 'apply')
    expect(r.map((x) => [x.outcome, x.title, x.by])).toEqual([
      ['warn', 'Apply to folder refused: the merged version changed', 'user'],
      ['ok', 'Applied to folder · 1 file', 'user'],
      ['ok', 'Applied to folder · 0 files', 'user'],
    ])
    expect(r[1]!.details).toEqual([['Conversation', id], ['Merged version', SHA.slice(0, 12)], ['Written', '1']])
    await a.close()
    const { a: b } = await plainApp(undefined, new Error('the backup could not be written: disk full'))
    const id2 = (await b.inject({ method: 'POST', url: '/api/conversations' })).json().id as string
    await b.inject({ method: 'POST', url: `/api/conversations/${id2}/apply`, payload: { sha: SHA } })
    expect((await opRows()).filter((x) => x.kind === 'apply').at(-1)).toMatchObject({ outcome: 'failed', title: 'Apply to folder failed', details: expect.arrayContaining([['Error', 'the backup could not be written: disk full']]) })
    await b.close()
  })

  test('m7: an Apply that fails reaches the page as { ok: false, conflicts: [], error } with its message', async () => {
    const { a } = await plainApp(undefined, new Error('the backup could not be written: disk full'))
    const id = (await a.inject({ method: 'POST', url: '/api/conversations' })).json().id as string
    const r = await a.inject({ method: 'POST', url: `/api/conversations/${id}/apply`, payload: { sha: SHA } })
    expect(r.statusCode).toBe(500)
    expect(r.json()).toEqual({ ok: false, conflicts: [], error: 'the backup could not be written: disk full' })
    await a.close()
  })

  test('m6: an Apply whose Conversation another open replaced meanwhile is not called a git Conversation', async () => {
    const { a, h, asked } = await plainApp()
    const id = (await a.inject({ method: 'POST', url: '/api/conversations' })).json().id as string
    const other = (await a.inject({ method: 'POST', url: '/api/conversations' })).json().id as string
    const applying = h.applyFolder(id, SHA)
    const opening = h.open(other)
    expect(await applying).toBe('not-open')
    await opening
    expect(asked).toEqual([])
    await a.close()
  })

  test('a git Conversation: folder-changes says git, apply is refused', async () => {
    const id = await create()
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${id}/folder-changes` })).json()).toEqual({ kind: 'git', sha: null, changes: [], applied: false })
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/apply`, payload: { sha: SHA } })).statusCode).toBe(409)
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${id}/apply`, payload: { sha: SHA } })).json().error).toMatch(/works on a git Project/)
  })
})

// Update 2026-12-19 (spec 2026-11-16-one-merged-version): "Retry merge".
describe('retry merge over HTTP', () => {
  const twoChangers = (published: string[]): Versions => ({ ...oneChanger('casper', published), changed: async (id) => id !== 'balthasar' })
  async function withVersions(published: string[]) {
    await hub.stop()
    await app.close()
    hub = makeHub({ versionsFor: () => twoChangers(published) })
    const project = await ensureProject(pool, '/tmp/sample', 'sample')
    app = await buildApp({ pool, store, hub, projectId: project.id })
    session = await loggedIn(app, pool)
  }
  const retry = (id: string) => app.inject({ method: 'POST', url: `/api/conversations/${id}/retry-merge` })
  /** The stored end of a turn whose merge failed (the live example: merge-failed, the Synthesizer's notice, verdict ok=false). */
  const failedTurn = async (id: string) => {
    for (const ev of [
      { type: 'user', to: 'all', text: 'Add cases', files: [] },
      { type: 'merge-scores', integrator: 'casper', totals: {} },
      { type: 'merge-failed', text: 'CASPER failed or was interrupted while merging.' },
      { type: 'verdict', ok: false, objectors: [], failed: true, failedAt: 'merge', failedMagi: ['casper'], reasons: {} },
      { type: 'turn-end' },
    ])
      await store.append(id, ev as never)
  }

  test('409 with the reason when the last turn did not end because its merge failed; nothing is opened', async () => {
    await withVersions([])
    const id = await create()
    const none = await retry(id)
    expect([none.statusCode, none.json().error]).toEqual([409, 'there is no turn to retry'])
    await store.append(id, { type: 'user', to: 'all', text: 'q', files: [] } as never)
    await store.append(id, { type: 'verdict', ok: true, objectors: [] } as never)
    await store.append(id, { type: 'turn-end' } as never)
    expect((await retry(id)).json().error).toContain('merge failed')
    expect(starts).toEqual([])
    expect((await app.inject({ method: 'POST', url: '/api/conversations/00000000-0000-0000-0000-000000000000/retry-merge' })).statusCode).toBe(404)
  })

  test('204 and the merge reruns: the integrator of the failed merge is asked, nothing is said as a new message', async () => {
    const published: string[] = []
    await withVersions(published)
    const id = await create()
    await failedTurn(id)
    expect((await retry(id)).statusCode).toBe(204)
    const rt = await hub.open(id)
    await rt.flush()
    const stored = await store.list(id)
    expect(stored.filter((e) => e.type === 'user')).toHaveLength(1)
    expect(stored.findLast((e) => e.type === 'merge-retry')).toMatchObject({ changers: ['melchior', 'casper'], integrator: 'casper' })
    expect(agents.casper.sent).toHaveLength(1)
    // While it runs a second press is refused.
    const again = await retry(id)
    expect(again.statusCode).toBe(409)
    expect(again.json().error).toContain('running')
  })
})
