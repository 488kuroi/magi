import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import type { Agent, AgentEvent, AgentStart, MagusId } from '../src/agents/types.js'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { buildApp } from '../src/http.js'
import { configFromStore, Hub } from '../src/hub.js'
import { noOwnership } from '../src/runtime/owner.js'
import { Projects, projectPaths } from '../src/runtime/projects.js'
import { mirrorOf } from '../src/runtime/workspace.js'
import { createConversation, ensureProject } from '../src/store/conversations.js'
import { EventStore } from '../src/store/events.js'
import { MagiConfigStore } from '../src/store/magiConfig.js'
import { dropSessions, loggedIn } from './loggedIn.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim()

/** A share with a git repo `app`, a plain folder `notes`, a nested `work/api` (git), a credential folder, and a link out of the share. */
function makeShare() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'magi-sp-')))
  const share = join(root, 'share')
  mkdirSync(join(share, 'app'), { recursive: true })
  git(join(share, 'app'), 'init', '-q', '-b', 'main')
  writeFileSync(join(share, 'app', 'app.txt'), 'app\n')
  git(join(share, 'app'), 'add', '.')
  git(join(share, 'app'), 'commit', '-q', '-m', 'one')
  mkdirSync(join(share, 'notes'), { recursive: true })
  writeFileSync(join(share, 'notes', 'n.txt'), 'notes\n')
  mkdirSync(join(share, 'work', 'api', '.git'), { recursive: true })
  mkdirSync(join(share, '.ssh', 'keys'), { recursive: true })
  mkdirSync(join(root, 'outside'), { recursive: true })
  symlinkSync(join(root, 'outside'), join(share, 'escape'))
  return { root, share }
}

class FakeAgent implements Agent {
  fns: Array<(e: AgentEvent) => void> = []
  constructor(readonly id: MagusId) {}
  alive = () => true
  send = () => {}
  interrupt = () => {}
  answer = () => {}
  stopped = false
  stop = async () => void (this.stopped = true)
  on = (fn: (e: AgentEvent) => void) => void this.fns.push(fn)
}

let pool: Pool
let store: EventStore
let started: FakeAgent[]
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
  store = new EventStore(pool)
  started = []
})

const hubOf = (projects: Projects, extra: Partial<ConstructorParameters<typeof Hub>[0]> = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'magi-sph-'))
  return new Hub({
    pool,
    store,
    projects,
    startFor: () => (s: AgentStart) => {
      const a = new FakeAgent(s.id)
      started.push(a)
      return a
    },
    configFor: configFromStore(new MagiConfigStore(pool)),
    keys: () => ({ claude: 'k', codex: 'k', gemini: 'k' }),
    available: () => ({ claude: { available: true }, codex: { available: true }, gemini: { available: true } }),
    dataDir: root,
    synth: async () => ({ text: 'merged', model: 'm', costUsd: 0 }),
    prepare: async () => Object.fromEntries((['melchior', 'balthasar', 'casper'] as const).map((id) => [id, { cwd: `/w/${id}`, configDir: join(root, `c-${id}`) }])) as never,
    budgetUsd: '0.30',
    ...extra,
  })
}

describe('Projects: the Project in use and which folders MAGI may use', () => {
  test('starts on the given Project; use() moves it; an unknown Project is refused', async () => {
    const a = await ensureProject(pool, '/tmp/sp-a', 'a')
    const b = await ensureProject(pool, '/tmp/sp-b', 'b')
    const projects = new Projects(pool, a.id)
    expect(projects.inUse).toBe(a.id)
    projects.use(b.id)
    expect(projects.inUse).toBe(b.id)
    expect(await projects.usable('nope')).toBe('a Project MAGI no longer knows')
  })

  test('strict: a folder is usable only inside the share (links followed, credential folders out), or when trusted', async () => {
    const { root, share } = makeShare()
    const mk = (folder: string) => ensureProject(pool, folder, folder)
    const [app, esc, ssh, outside, trusted] = await Promise.all([mk(join(share, 'app')), mk(join(share, 'escape')), mk(join(share, '.ssh', 'keys')), mk(join(root, 'outside')), mk(join(root, 'sample'))])
    const projects = new Projects(pool, app.id, { strict: true, shareDir: share, trusted: [join(root, 'sample')] })
    expect(await projects.usable(app.id)).toBeNull()
    for (const p of [esc, ssh, outside]) expect(await projects.usable(p.id), p.folder).toMatch(/is not reachable: it must be a folder inside the shared folder/)
    // The sample Project does not exist yet (it is made at its first open) and is outside the share: trusted, so usable.
    expect(await projects.usable(trusted.id)).toBeNull()
  })
})

describe('everything follows the Conversation\'s own Project (projectPaths)', () => {
  test('prepare clones each Conversation from its own Project; repoFor says the Project (git) or its store (plain folder)', async () => {
    const { root, share } = makeShare()
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })
    const app = await ensureProject(pool, join(share, 'app'), 'app')
    const notes = await ensureProject(pool, join(share, 'notes'), 'notes')
    const projects = new Projects(pool, app.id, { strict: true, shareDir: share })
    const paths = projectPaths({ pool, dataDir, projects, own: noOwnership, limits: {} })
    const ca = (await createConversation(pool, app.id)).id
    const cn = (await createConversation(pool, notes.id)).id
    await paths.prepare(ca)
    await paths.prepare(cn)
    expect(git(mirrorOf(dataDir, ca), 'show', 'HEAD:app.txt')).toBe('app')
    expect(git(mirrorOf(dataDir, cn), 'show', 'refs/heads/folder:n.txt')).toBe('notes')
    expect(await paths.repoFor(ca)).toBe(join(share, 'app'))
    expect(await paths.repoFor(cn)).toBe(join(dataDir, 'store', `${notes.id}.git`))
    expect(await paths.plainFolderOf(ca)).toBeUndefined()
    expect(await paths.plainFolderOf(cn)).toBe(join(share, 'notes'))
    expect(await paths.folderState(ca)).toBeNull()
    expect((await paths.folderState(cn))?.changes).toEqual([])
  })

  test('a Conversation whose Project folder left the share is refused, and nothing is made in its place', async () => {
    const { root, share } = makeShare()
    const dataDir = join(root, 'data')
    const gone = await ensureProject(pool, join(share, 'gone'), 'gone')
    const start = await ensureProject(pool, join(share, 'app'), 'app')
    const projects = new Projects(pool, start.id, { strict: true, shareDir: share })
    const paths = projectPaths({ pool, dataDir, projects, own: noOwnership, limits: {} })
    const c = (await createConversation(pool, gone.id)).id
    await expect(paths.prepare(c)).rejects.toThrow(/Project gone's folder .* is not reachable/)
    await expect(paths.repoFor(c)).rejects.toThrow(/is not reachable/)
    expect(() => readFileSync(join(share, 'gone'))).toThrow()
  })

  test('the starting Project is trusted outside the share (the sample is made at its first open)', async () => {
    const { root, share } = makeShare()
    const dataDir = join(root, 'data')
    const sample = join(dataDir, 'projects', 'sample')
    const start = await ensureProject(pool, sample, 'sample')
    const projects = new Projects(pool, start.id, { strict: true, shareDir: share, trusted: [sample] })
    const paths = projectPaths({ pool, dataDir, projects, own: noOwnership, limits: {} })
    const c = (await createConversation(pool, start.id)).id
    await paths.prepare(c)
    expect(git(sample, 'log', '--format=%s')).toBe('sample repo')
    expect(await paths.repoFor(c)).toBe(sample)
  })
})

describe('Hub: opening a Conversation of another Project switches MAGI to it', () => {
  test('the Magi of the Conversation left stop, the Project in use moves, nothing else is refused', async () => {
    const a = await ensureProject(pool, '/tmp/sp-a', 'a')
    const b = await ensureProject(pool, '/tmp/sp-b', 'b')
    const projects = new Projects(pool, a.id)
    const hub = hubOf(projects)
    try {
      const ca = (await createConversation(pool, a.id)).id
      const cb = (await createConversation(pool, b.id)).id
      await (await hub.open(ca)).flush()
      const first = [...started]
      expect(first.length).toBe(3)
      expect(projects.inUse).toBe(a.id)
      await (await hub.open(cb)).flush()
      expect(first.every((x) => x.stopped)).toBe(true)
      expect(projects.inUse).toBe(b.id)
      expect(started.length).toBe(6)
      await expect(hub.open('00000000-0000-0000-0000-000000000000')).rejects.toThrow('unknown conversation')
      expect(projects.inUse).toBe(b.id)
    } finally {
      await hub.stop()
    }
  })

  test('a Conversation whose Project folder is not usable is refused before anything stops', async () => {
    const { share } = makeShare()
    const a = await ensureProject(pool, join(share, 'app'), 'app')
    const gone = await ensureProject(pool, join(share, 'vanished'), 'vanished')
    const projects = new Projects(pool, a.id, { strict: true, shareDir: share })
    const hub = hubOf(projects)
    try {
      const ca = (await createConversation(pool, a.id)).id
      const cg = (await createConversation(pool, gone.id)).id
      const rt = await hub.open(ca)
      await expect(hub.open(cg)).rejects.toThrow(/Project vanished's folder .* is not reachable/)
      expect(projects.inUse).toBe(a.id)
      expect(started.some((x) => x.stopped)).toBe(false)
      expect(await hub.open(ca)).toBe(rt)
    } finally {
      await hub.stop()
    }
  })
})

describe('HTTP: Projects', () => {
  let app: FastifyInstance
  let hub: Hub
  let projects: Projects
  let share: string
  let root: string
  let startId: string
  beforeEach(async () => {
    ;({ share, root } = makeShare())
    const start = await ensureProject(pool, join(share, 'app'), 'app')
    startId = start.id
    projects = new Projects(pool, start.id, { strict: true, shareDir: share })
    hub = hubOf(projects)
    app = await buildApp({ pool, store, hub, projectId: start.id, shareDir: share })
    await loggedIn(app, pool)
  })
  afterEach(async () => {
    await hub.stop()
    await app.close()
  })
  const post = (url: string, payload?: object) => app.inject({ method: 'POST', url, ...(payload ? { payload } : {}) })

  test('GET /api/projects lists every Project: kind, folder, Conversation count, which is in use', async () => {
    const notes = await ensureProject(pool, join(share, 'notes'), 'notes')
    await createConversation(pool, notes.id)
    await createConversation(pool, notes.id)
    const r = await app.inject({ method: 'GET', url: '/api/projects' })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual([
      { id: startId, name: 'app', folder: join(share, 'app'), kind: 'git', conversations: 0, inUse: true },
      { id: notes.id, name: 'notes', folder: join(share, 'notes'), kind: 'folder', conversations: 2, inUse: false },
    ])
  })

  test('GET /api/project is the Project in use', async () => {
    const notes = await ensureProject(pool, join(share, 'notes'), 'notes')
    expect((await app.inject({ method: 'GET', url: '/api/project' })).json()).toMatchObject({ id: startId, name: 'app', kind: 'git' })
    projects.use(notes.id)
    expect((await app.inject({ method: 'GET', url: '/api/project' })).json()).toMatchObject({ id: notes.id, name: 'notes', kind: 'folder' })
  })

  test('GET /api/share/folders lists the folders of the share one level at a time: kind, no credential folder, no link out', async () => {
    const top = (await app.inject({ method: 'GET', url: '/api/share/folders' })).json()
    expect(top).toEqual({ path: '', folders: [{ name: 'app', path: 'app', kind: 'git' }, { name: 'notes', path: 'notes', kind: 'folder' }, { name: 'work', path: 'work', kind: 'folder' }] })
    const work = (await app.inject({ method: 'GET', url: '/api/share/folders?path=work' })).json()
    expect(work).toEqual({ path: 'work', folders: [{ name: 'api', path: 'work/api', kind: 'git' }] })
    for (const bad of ['..', '/etc', 'a\\b', 'escape', 'nope', '.ssh']) expect((await app.inject({ method: 'GET', url: `/api/share/folders?path=${encodeURIComponent(bad)}` })).statusCode, bad).toBe(400)
  })

  test('POST /api/projects adds a folder of the share: kind detected, name defaults to the folder name, editable', async () => {
    const r = await post('/api/projects', { folder: 'notes' })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ name: 'notes', folder: join(share, 'notes'), kind: 'folder', conversations: 0, inUse: false })
    const named = await post('/api/projects', { folder: 'work/api', name: '  The API  ' })
    expect(named.json()).toMatchObject({ name: 'The API', folder: join(share, 'work', 'api'), kind: 'git' })
    expect((await app.inject({ method: 'GET', url: '/api/projects' })).json().map((p: { name: string }) => p.name)).toEqual(['app', 'notes', 'The API'])
  })

  test('POST /api/projects refuses what MAGI_PROJECT_FOLDER refuses, a credential folder, a second add, and no share', async () => {
    for (const bad of ['/etc', 'C:\\x', '../x', 'a\\b', 'nope', 'escape', '.', '']) {
      const r = await post('/api/projects', { folder: bad })
      expect([bad, r.statusCode]).toEqual([bad, 400])
      expect(r.json().error).toMatch(/must be a folder inside the shared folder|no folder|is outside the shared folder|is the shared folder itself|expected/)
    }
    expect((await post('/api/projects', { folder: '.ssh/keys' })).json().error).toMatch(/credential/)
    expect((await post('/api/projects', { folder: 'app' })).statusCode).toBe(409)
    expect((await post('/api/projects', { folder: 'notes', name: 5 })).statusCode).toBe(400)
    const bare = await buildApp({ pool, store, hub, projectId: startId })
    await loggedIn(bare, pool)
    const r = await bare.inject({ method: 'POST', url: '/api/projects', payload: { folder: 'notes' } })
    expect(r.statusCode).toBe(400)
    expect(r.json().error).toMatch(/no shared folder/)
    await bare.close()
  })

  test('POST /api/projects/:id/open moves the Project in use; the Conversations list follows; an unreachable one is refused', async () => {
    const notes = (await post('/api/projects', { folder: 'notes' })).json()
    const c = (await createConversation(pool, notes.id)).id
    expect((await app.inject({ method: 'GET', url: '/api/conversations' })).json()).toEqual([])
    expect((await post(`/api/projects/${notes.id}/open`)).statusCode).toBe(200)
    expect(projects.inUse).toBe(notes.id)
    expect((await app.inject({ method: 'GET', url: '/api/conversations' })).json().map((x: { id: string }) => x.id)).toEqual([c])
    expect((await post('/api/projects/nope/open')).statusCode).toBe(404)
    const gone = await ensureProject(pool, join(share, 'vanished'), 'vanished')
    const r = await post(`/api/projects/${gone.id}/open`)
    expect(r.statusCode).toBe(409)
    expect(r.json().error).toMatch(/is not reachable/)
    expect(projects.inUse).toBe(notes.id)
  })

  test('DELETE /api/projects/:id removes the row only when it has no Conversations and is not in use; the folder stays', async () => {
    const notes = (await post('/api/projects', { folder: 'notes' })).json()
    const busy = (await post('/api/projects', { folder: 'work/api' })).json()
    await createConversation(pool, busy.id)
    const del = (id: string) => app.inject({ method: 'DELETE', url: `/api/projects/${id}` })
    const r1 = await del(busy.id)
    expect(r1.statusCode).toBe(409)
    expect(r1.json().error).toBe('this Project has 1 conversation: delete it first; a Project with Conversations cannot be removed')
    const r2 = await del(startId)
    expect(r2.statusCode).toBe(409)
    expect(r2.json().error).toMatch(/Project in use/)
    expect((await del('nope')).statusCode).toBe(404)
    expect((await del(notes.id)).statusCode).toBe(204)
    expect((await app.inject({ method: 'GET', url: '/api/projects' })).json().map((p: { name: string }) => p.name)).toEqual(['app', 'api'])
    expect(readFileSync(join(share, 'notes', 'n.txt'), 'utf8')).toBe('notes\n')
  })

  test('a new Conversation belongs to the Project chosen, by default the Project in use', async () => {
    const notes = (await post('/api/projects', { folder: 'notes' })).json()
    const inUse = (await post('/api/conversations')).json().id as string
    const chosen = (await post('/api/conversations', { project: notes.id })).json().id as string
    const rows = (await pool.query('select id, project_id from conversations')).rows
    expect(Object.fromEntries(rows.map((r) => [r.id, r.project_id]))).toEqual({ [inUse]: startId, [chosen]: notes.id })
    expect((await post('/api/conversations', { project: 'nope' })).statusCode).toBe(404)
    // The Conversation made on another Project does not move the Project in use by itself.
    expect(projects.inUse).toBe(startId)
    // After switching, the default follows.
    projects.use(notes.id)
    const later = (await post('/api/conversations')).json().id as string
    expect((await pool.query('select project_id from conversations where id = $1', [later])).rows[0].project_id).toBe(notes.id)
  })

  test('a Conversation of another Project is no longer refused: the routes answer for it and opening it switches the Project in use', async () => {
    const notes = await ensureProject(pool, join(share, 'notes'), 'notes')
    const c = (await createConversation(pool, notes.id)).id
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${c}` })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${c}/folder-changes` })).statusCode).toBe(200)
    const said = await post(`/api/conversations/${c}/say`, { text: 'hi', to: 'all', fileIds: [] })
    expect(said.statusCode).toBe(204)
    expect(projects.inUse).toBe(notes.id)
    // Its Project folder left the share: 409 with the reason, never opened.
    const gone = await ensureProject(pool, join(share, 'vanished'), 'vanished')
    const cg = (await createConversation(pool, gone.id)).id
    const r = await post(`/api/conversations/${cg}/say`, { text: 'hi', to: 'all', fileIds: [] })
    expect(r.statusCode).toBe(409)
    expect(r.json().error).toMatch(/Project vanished's folder .* is not reachable/)
    expect(projects.inUse).toBe(notes.id)
  })
})
