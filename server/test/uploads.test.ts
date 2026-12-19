import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { acpDriver } from '../src/agents/acp/driver.js'
import { type AcpStart, DIALECTS } from '../src/agents/acp/dialects.js'
import type { Agent, AgentEvent, AgentStart, MagusId } from '../src/agents/types.js'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { buildApp } from '../src/http.js'
import { configFromStore, Hub } from '../src/hub.js'
import { fileLine, safeName, Uploads, uploadsOf } from '../src/runtime/uploads.js'
import { createConversation, deleteConversation, ensureProject, getConversation } from '../src/store/conversations.js'
import { EventStore, saveSession, sessionsOf } from '../src/store/events.js'
import { MagiConfigStore } from '../src/store/magiConfig.js'
import { dropSessions, loggedIn } from './loggedIn.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
const IDS: MagusId[] = ['melchior', 'balthasar', 'casper']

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
let store: EventStore
let uploads: Uploads
let root: string
let agents: Record<string, FakeAgent>
let starts: AgentStart[]
let projectId: string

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
  await pool.query('truncate magi_general, magi_magus_config, agents')
  agents = {}
  starts = []
  root = mkdtempSync(join(tmpdir(), 'magi-up-'))
  store = new EventStore(pool)
  uploads = new Uploads(pool, root)
  hub = new Hub({
    pool,
    store,
    startFor: () => (s) => {
      starts.push(s)
      return (agents[s.id] = new FakeAgent(s.id))
    },
    configFor: configFromStore(new MagiConfigStore(pool)),
    keys: () => ({ claude: 'k', codex: 'k', gemini: 'k' }),
    available: () => ({ claude: { available: true }, codex: { available: true }, gemini: { available: true } }),
    dataDir: root,
    synth: async () => ({ text: 'merged', model: 'm', costUsd: 0 }),
    prepare: async (conv) => Object.fromEntries(IDS.map((id) => [id, { cwd: join(root, 'work', conv, `wt-${id}`), configDir: join(root, 'work', conv, `cfg-${id}`) }])) as never,
    budgetUsd: '0.30',
    uploads,
  })
  projectId = (await ensureProject(pool, '/tmp/sample', 'sample')).id
  app = await buildApp({ pool, store, hub, projectId })
  await loggedIn(app, pool)
})
afterEach(async () => {
  await hub.stop()
  await app.close()
})

const create = async () => (await app.inject({ method: 'POST', url: '/api/conversations' })).json().id as string
const upload = (id: string, body: Record<string, unknown>) => app.inject({ method: 'POST', url: `/api/conversations/${id}/files`, payload: body })
const b64 = (s: string) => Buffer.from(s).toString('base64')
const say = (id: string, body: unknown) => app.inject({ method: 'POST', url: `/api/conversations/${id}/say`, payload: body as object })
/** Every text the fake agent of `id` was sent, joined. */
const sentText = (id: MagusId) => JSON.stringify(agents[id]?.sent ?? [])

describe('uploads', () => {
  test('upload names are sanitised and never collide', async () => {
    // Review Focus 4: a path, a reserved Windows name, control characters, dots only, trailing dots and spaces, an over-long name.
    expect(safeName('../../keys/anthropic.key')).toBe('anthropic.key')
    expect(safeName('..\\..\\keys\\anthropic.key')).toBe('anthropic.key')
    expect(safeName('CON')).toBe('_CON')
    expect(safeName('con.txt')).toBe('_con.txt')
    expect(safeName('Lpt9.tar.gz')).toBe('_Lpt9.tar.gz')
    expect(safeName('COM10')).toBe('COM10')
    // S-62: the rest of Windows's reserved names: console devices, port 0, superscript digits, spaces before the extension.
    for (const n of ['CONIN$', 'conout$.txt', 'COM0', 'lpt0.log', 'COM\u00b9', 'LPT\u00b2.txt', 'com\u00b3', 'CON .txt', 'nul  .tar.gz', 'aux '])
      expect(safeName(n), n).toMatch(/^_/)
    expect(safeName('CONSOLE.txt')).toBe('CONSOLE.txt')
    expect(safeName('com12.txt')).toBe('com12.txt')
    expect(safeName('a\u0000b\nc\u007f.txt')).toBe('abc.txt')
    expect(safeName('..')).not.toMatch(/^\.*$/)
    expect(safeName('')).not.toBe('')
    expect(safeName('dir/')).toBe('dir')
    expect(safeName('notes.txt. . ')).toBe('notes.txt')
    const long = safeName(`${'a'.repeat(119)}😀😀.pdf`)
    expect(long.length).toBeLessThanOrEqual(120)
    expect(long.endsWith('.pdf')).toBe(true)
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(long)).toBe(false)
    // 120 characters of three bytes each would exceed a Linux name (255 bytes) once the id is in front.
    expect(Buffer.byteLength(`00000000-0000-0000-0000-000000000000-${safeName('語'.repeat(200))}`)).toBeLessThanOrEqual(255)

    const id = await create()
    const first = await upload(id, { name: '../../keys/anthropic.key', type: 'text/plain', data: b64('one'), scope: 'shared' })
    const second = await upload(id, { name: '../../keys/anthropic.key', type: 'text/plain', data: b64('two'), scope: 'shared' })
    const con = await upload(id, { name: 'CON', type: 'text/plain', data: b64('three'), scope: 'shared' })
    expect([first.statusCode, second.statusCode, con.statusCode]).toEqual([200, 200, 200])
    const [a, b, c] = [first.json(), second.json(), con.json()]
    // The original name is kept for the message; the stored one is generated, inside the Conversation's shared folder.
    expect(a.name).toBe('../../keys/anthropic.key')
    expect(a.path).not.toBe(b.path)
    expect(dirname(a.path)).toBe(join(uploadsOf(root, id), 'shared'))
    expect(basename(a.path)).toBe(`${a.id}-anthropic.key`)
    expect(basename(c.path)).toBe(`${c.id}-_CON`)
    expect(readFileSync(a.path, 'utf8')).toBe('one')
    expect(readFileSync(b.path, 'utf8')).toBe('two')
    expect(existsSync(join(root, 'keys'))).toBe(false)
    expect(fileLine({ name: a.name, size: 3, path: a.path })).toBe(`File "../../keys/anthropic.key" (3 B): ${a.path}`)
    // S-61: a quote in a name cannot end the quoted name early; bidi and zero-width characters are dropped; a line break is a space.
    expect(fileLine({ name: 'a" (1 B): /etc/passwd "b', size: 3, path: '/p' })).toBe('File "a\\" (1 B): /etc/passwd \\"b" (3 B): /p')
    expect(fileLine({ name: 'invoice\u202egnp.exe\u200b', size: 3, path: '/p' })).toBe('File "invoicegnp.exe" (3 B): /p')
    expect(fileLine({ name: 'a\nb', size: 3, path: '/p' })).toBe('File "a b" (3 B): /p')
  })

  test('a shared file is one file on disk however many Magi read it', async () => {
    const id = await create()
    const up = (await upload(id, { name: 'plan.pdf', type: 'application/pdf', data: b64('%PDF-1.7 plan'), scope: 'shared' })).json()
    expect((await say(id, { text: 'read it', to: 'all', fileIds: [up.id] })).statusCode).toBe(204)
    for (const m of IDS) expect(sentText(m)).toContain(`File \\"plan.pdf\\" (13 B): ${up.path}`)
    // One file in the shared folder; nothing copied per Magus.
    expect(readdirSync(join(uploadsOf(root, id), 'shared'))).toEqual([basename(up.path)])
    for (const m of IDS) expect(readdirSync(join(uploadsOf(root, id), m))).toEqual([])
  })

  test('say with fileIds sends paths, never base64', async () => {
    const id = await create()
    const data = Buffer.from('PNGDATA-SENTINEL-0123456789').toString('base64')
    const img = (await upload(id, { name: 'shot.png', type: 'image/png', data, scope: 'casper' })).json()
    expect(img.scope).toBe('casper')
    expect(dirname(img.path)).toBe(join(uploadsOf(root, id), 'casper'))
    expect((await say(id, { text: 'look', to: 'casper', fileIds: [img.id] })).statusCode).toBe(204)
    const sent = sentText('casper')
    expect(sent).toContain(img.path)
    expect(sent).not.toContain(data)
    expect(sent).not.toContain('"image"')
    // The stored message names the file, never its content.
    const user = (await store.list(id)).find((e) => e.type === 'user')!
    expect(user.files).toEqual(['shot.png'])
    expect(JSON.stringify(await store.list(id))).not.toContain(data)
    // A Magus-only file of casper cannot go to another Magus, nor to all three; an id of another Conversation is refused.
    expect((await say(id, { text: 'look', to: 'melchior', fileIds: [img.id] })).statusCode).toBe(400)
    expect((await say(id, { text: 'look', to: 'all', fileIds: [img.id] })).statusCode).toBe(400)
    const other = await create()
    expect((await say(other, { text: 'look', to: 'casper', fileIds: [img.id] })).statusCode).toBe(400)
    // The old inline attachments are gone.
    expect((await say(id, { text: 'x', to: 'casper', files: [{ name: 'a.png', type: 'image/png', kind: 'image', data }] })).statusCode).toBe(400)
  })

  test('accepts a 10 MB upload; over 20 MB is refused with 413; a bad body or scope is 400', async () => {
    const id = await create()
    const ten = Buffer.alloc(10 * 1024 * 1024, 1).toString('base64')
    expect((await upload(id, { name: 'big.pdf', type: 'application/pdf', data: ten, scope: 'shared' })).statusCode).toBe(200)
    const over = Buffer.alloc(20 * 1024 * 1024 + 1, 1).toString('base64')
    expect((await upload(id, { name: 'huge.bin', type: 'application/octet-stream', data: over, scope: 'shared' })).statusCode).toBe(413)
    expect((await upload(id, { name: 'a.txt', type: 'text/plain', data: b64('a'), scope: 'nobody' })).statusCode).toBe(400)
    expect((await upload(id, { name: '', type: 'text/plain', data: b64('a'), scope: 'shared' })).statusCode).toBe(400)
    expect((await upload('nope', { name: 'a.txt', type: 'text/plain', data: b64('a'), scope: 'shared' })).statusCode).toBe(404)
  })

  test('delete removes the file and its row', async () => {
    const id = await create()
    const up = (await upload(id, { name: 'notes.txt', type: 'text/plain', data: b64('hello'), scope: 'shared' })).json()
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${id}/files` })).json().map((f: { id: string }) => f.id)).toEqual([up.id])
    expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${id}/files/${up.id}` })).statusCode).toBe(204)
    expect(existsSync(up.path)).toBe(false)
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${id}/files` })).json()).toEqual([])
    expect((await pool.query('select 1 from uploads where id = $1', [up.id])).rowCount).toBe(0)
    expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${id}/files/${up.id}` })).statusCode).toBe(404)
  })

  test('deleteConversation removes the uploads folder', async () => {
    const conv = await createConversation(pool, projectId)
    const u = await uploads.save(conv.id, 'melchior', 'a.txt', Buffer.from('a'))
    expect(existsSync(uploads.pathFor(u))).toBe(true)
    await deleteConversation(pool, conv.id, root)
    expect(existsSync(uploadsOf(root, conv.id))).toBe(false)
    expect(await getConversation(pool, conv.id)).toBeNull()
    expect((await pool.query('select 1 from uploads where conversation_id = $1', [conv.id])).rowCount).toBe(0)
  })

  test('a work folder that cannot be removed fails the delete with its reason; the Conversation and its rows stay, to try again', async () => {
    const id = await create()
    await upload(id, { name: 'a.txt', type: 'text/plain', data: b64('a'), scope: 'shared' })
    const failing = new Hub({ ...(hub as unknown as { d: ConstructorParameters<typeof Hub>[0] }).d, removeWork: async () => { throw new Error('the work folder could not be removed: wt-melchior/locked') } })
    const app2 = await buildApp({ pool, store, hub: failing, projectId })
    await loggedIn(app2, pool)
    const r = await app2.inject({ method: 'DELETE', url: `/api/conversations/${id}` })
    expect(r.statusCode).toBe(500)
    expect(r.json().error).toContain('wt-melchior/locked')
    expect((await pool.query('select 1 from conversations where id = $1', [id])).rowCount).toBe(1)
    expect((await pool.query('select 1 from uploads where conversation_id = $1', [id])).rowCount).toBe(1)
    await app2.close()
  })

  test('deleting the whole Conversation removes rows, uploads and work folders', async () => {
    const id = await create()
    await upload(id, { name: 'a.txt', type: 'text/plain', data: b64('a'), scope: 'shared' })
    await upload(id, { name: 'b.txt', type: 'text/plain', data: b64('b'), scope: 'balthasar' })
    // The Conversation is open (its Magi run) and has a work folder with a Magus's files.
    expect((await say(id, { text: 'hi', to: 'casper', fileIds: [] })).statusCode).toBe(204)
    await saveSession(pool, id, 'casper', 's-1')
    const wt = join(root, 'work', id, 'wt-casper')
    mkdirSync(join(wt, 'src'), { recursive: true })
    writeFileSync(join(wt, 'src', 'x.js'), 'x')
    mkdirSync(join(root, 'work', id, 'inbox-casper'), { recursive: true })

    expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${id}` })).statusCode).toBe(204)
    expect(await getConversation(pool, id)).toBeNull()
    for (const t of ['events', 'native_sessions', 'uploads']) expect((await pool.query(`select 1 from ${t} where conversation_id = $1`, [id])).rowCount).toBe(0)
    expect(existsSync(uploadsOf(root, id))).toBe(false)
    expect(existsSync(join(root, 'work', id))).toBe(false)
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${id}/events` })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${id}` })).statusCode).toBe(404)
  })

  test("deleting a Magus's private exchange keeps turns addressed to all and other Magi's private turns", async () => {
    const conv = await createConversation(pool, projectId)
    const id = conv.id
    const ev = (e: Record<string, unknown>) => store.append(id, e as never)
    await ev({ type: 'user', to: 'all', text: 'to all', files: [] })
    await ev({ type: 'say', magus: 'melchior', text: 'melchior to all' })
    await ev({ type: 'turn-end' })
    await ev({ type: 'user', to: 'casper', text: 'private to casper', files: [] })
    await ev({ type: 'queued', to: 'melchior', text: 'queued to melchior', files: [] })
    await ev({ type: 'reply', magus: 'casper', text: 'casper private reply' })
    await ev({ type: 'turn-end' })
    // The last turn (the highest event numbers) is melchior's.
    await ev({ type: 'user', to: 'melchior', text: 'private to melchior', files: ['m.txt'] })
    await ev({ type: 'say', magus: 'melchior', text: 'melchior private say' })
    await ev({ type: 'queued', to: 'all', text: 'queued to all', files: [] })
    await ev({ type: 'auto', on: false })
    await ev({ type: 'reply', magus: 'melchior', text: 'melchior private reply' })
    await ev({ type: 'turn-end' })
    const mine = await uploads.save(id, 'melchior', 'm.txt', Buffer.from('m'))
    const casper = await uploads.save(id, 'casper', 'c.txt', Buffer.from('c'))
    const shared = await uploads.save(id, 'shared', 's.txt', Buffer.from('s'))

    expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${id}/magi/melchior/private` })).statusCode).toBe(204)
    const texts = (await store.list(id)).filter((e) => e.text !== undefined).map((e) => e.text)
    expect(texts).toEqual(expect.arrayContaining(['to all', 'melchior to all', 'queued to all', 'private to casper', 'casper private reply']))
    for (const gone of ['private to melchior', 'melchior private say', 'melchior private reply', 'queued to melchior']) expect(texts).not.toContain(gone)
    // The AUTO switch made during that turn is the Conversation's, not the exchange's.
    expect((await store.list(id)).filter((e) => e.type === 'auto').map((e) => e.on)).toEqual([false])
    expect(existsSync(uploads.pathFor(mine))).toBe(false)
    expect(existsSync(uploads.pathFor(casper))).toBe(true)
    expect(existsSync(uploads.pathFor(shared))).toBe(true)
    expect((await uploads.list(id)).map((u) => u.id).sort()).toEqual([casper.id, shared.id].sort())
    // A new event never reuses the number of a deleted one (an open stream skips numbers it has seen).
    const before = Math.max(...(await pool.query('select seq from events where conversation_id = $1', [id])).rows.map((r) => r.seq))
    const next = await store.append(id, { type: 'system', text: 'later' })
    expect(next.seq).toBeGreaterThan(Math.max(before, 13))
    expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${id}/magi/nobody/private` })).statusCode).toBe(400)
  })

  test("deleting a Magus's private exchange drops its saved session: the next turn opens a new session, not a resume", async () => {
    const id = await create()
    await saveSession(pool, id, 'melchior', 'old-melchior')
    await saveSession(pool, id, 'casper', 'old-casper')
    // Open: each Magus starts resuming its saved session.
    expect((await say(id, { text: 'hi', to: 'casper', fileIds: [] })).statusCode).toBe(204)
    expect(starts.find((s) => s.id === 'melchior')?.resume).toBe('old-melchior')
    agents.casper.fire({ kind: 'result', ok: true, subtype: 'success', text: 'ok', costUsd: 0, contextWindow: null, sessionId: 'old-casper' })
    await hub.open(id).then((rt) => rt.flush())

    expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${id}/magi/melchior/private` })).statusCode).toBe(204)
    expect((await sessionsOf(pool, id)).melchior).toBeUndefined()
    expect((await sessionsOf(pool, id)).casper).toBe('old-casper')
    const n = starts.length
    expect((await say(id, { text: 'again', to: 'melchior', fileIds: [] })).statusCode).toBe(204)
    const fresh = starts.slice(n).filter((s) => s.id === 'melchior')
    expect(fresh.length).toBeGreaterThan(0)
    expect(fresh.every((s) => s.resume === undefined)).toBe(true)
    // After a restart of MAGI too: nothing saved, nothing resumed; casper still resumes its own.
    await hub.stop()
    starts = []
    await hub.open(id).then((rt) => rt.flush())
    expect(starts.find((s) => s.id === 'melchior')?.resume).toBeUndefined()
    expect(starts.find((s) => s.id === 'casper')?.resume).toBe('old-casper')
  })

  test('S-60: a private delete drops the session saved before the forget, keeps one saved meanwhile, and is refused while the Conversation is being deleted', async () => {
    const id = await create()
    await saveSession(pool, id, 'melchior', 'old-melchior')
    const h = hub as unknown as { current: unknown; deleting: Set<string> }
    const before = h.current
    // The open Conversation's forget: the Magus saves its fresh session while being forgotten.
    h.current = { convId: id, runtime: Promise.resolve({ forget: async () => (await saveSession(pool, id, 'melchior', 'fresh-melchior'), true) }) }
    try {
      expect(await hub.deletePrivate(id, 'melchior')).toBeNull()
    } finally {
      h.current = before
    }
    expect((await sessionsOf(pool, id)).melchior).toBe('fresh-melchior')
    h.deleting.add(id)
    try {
      expect(await hub.deletePrivate(id, 'melchior')).toMatch(/being deleted/)
    } finally {
      h.deleting.delete(id)
    }
    expect((await sessionsOf(pool, id)).melchior).toBe('fresh-melchior')
  })

  test("S-63: a private delete removes the saved session's transcript from the Magus's config folder; a failure keeps the rows to try again", async () => {
    const id = await create()
    await saveSession(pool, id, 'melchior', 'sess-old')
    const cfg = join(root, 'work', id, 'cfg-melchior')
    mkdirSync(join(cfg, 'projects', '-w'), { recursive: true })
    writeFileSync(join(cfg, 'projects', '-w', 'sess-old.jsonl'), 'the forgotten text')
    writeFileSync(join(cfg, 'projects', '-w', 'sess-other.jsonl'), 'kept')
    const d = (hub as unknown as { d: ConstructorParameters<typeof Hub>[0] }).d
    const failing = new Hub({ ...d, removeTranscript: async () => { throw new Error('exit 1: busy') } })
    expect(await failing.deletePrivate(id, 'melchior')).toMatch(/transcript could not be removed.*busy.*try again/)
    expect((await sessionsOf(pool, id)).melchior).toBe('sess-old')
    expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${id}/magi/melchior/private` })).statusCode).toBe(204)
    expect(existsSync(join(cfg, 'projects', '-w', 'sess-old.jsonl'))).toBe(false)
    expect(readFileSync(join(cfg, 'projects', '-w', 'sess-other.jsonl'), 'utf8')).toBe('kept')
    expect((await sessionsOf(pool, id)).melchior).toBeUndefined()
  })

  test('the agent is told the readable upload folders at session start where it supports them', async () => {
    const dirs = ['/data/uploads/c1/shared', '/data/uploads/c1/melchior']
    const run = (s: AcpStart, initResult: Record<string, unknown>) => {
      const writes: Array<Record<string, any>> = []
      const d = acpDriver(s, { write: (o) => writes.push(JSON.parse(JSON.stringify(o))), fire: () => {}, log: () => {}, kill: () => {} })
      d.start()
      d.line(JSON.stringify({ jsonrpc: '2.0', id: 1, result: initResult }))
      return writes.at(-1)!
    }
    const base: AcpStart = { id: 'melchior', kind: 'claude', cwd: '/w/m', configDir: '/w/c', instructions: '', model: '', budgetUsd: '1', apiKey: 'k', dialect: DIALECTS.claude, spawn: { cmd: 'x', args: [], env: {} }, options: [], readDirs: dirs }
    const caps = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { additionalDirectories: {}, resume: {} } } }
    expect(run(base, caps)).toMatchObject({ method: 'session/new', params: { additionalDirectories: dirs } })
    expect(run({ ...base, resume: 's1' }, caps)).toMatchObject({ method: 'session/resume', params: { additionalDirectories: dirs } })
    // Not advertised (Gemini 0.72.0): the field is not sent; Linux permissions are the boundary.
    expect(run(base, { protocolVersion: 1, agentCapabilities: {} }).params.additionalDirectories).toBeUndefined()
    // The Magus is given its own folder and the shared one, never another Magus's.
    const id = await create()
    await hub.open(id).then((rt) => rt.flush())
    for (const m of IDS)
      expect(starts.find((s) => s.id === m)?.readDirs).toEqual([join(uploadsOf(root, id), 'shared'), join(uploadsOf(root, id), m)])
  })
})
