import { createHash, scryptSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { applyInitialPassword, COOKIE, LoginGate, PAGE_HEADER } from '../src/auth.js'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { buildApp, buildMcpApp } from '../src/http.js'
import type { Hub } from '../src/hub.js'
import { McpTokens } from '../src/mcp.js'
import { EventStore } from '../src/store/events.js'
import { OperationLog } from '../src/store/operations.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
const PASSWORD = 'correct horse battery'
/** The routes that answer without a session cookie: the login itself and the web files (static.ts). /mcp is not here (D-08: own listener). */
const EXEMPT = ['/api/login', '/api/login/setup', '/api/login/state', '/*']
/** A web build, so the web files' route is in the table (Task 11). */
const WEB = mkdtempSync(join(tmpdir(), 'magi-auth-web-'))
mkdirSync(WEB, { recursive: true })
writeFileSync(join(WEB, 'index.html'), '<!doctype html><title>MAGI</title>')

let pool: Pool
let app: FastifyInstance
let tokens: McpTokens

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(() => pool.end())
beforeEach(async () => {
  await pool.query('truncate login, login_sessions')
  tokens = new McpTokens()
  app = await build()
  await app.ready()
})
afterEach(() => app.close())

/** Every route module, so the table below sees every route MAGI serves; the handlers never run for a refused request. */
const build = (over: Partial<Parameters<typeof buildApp>[0]> = {}) =>
  buildApp({
    pool,
    store: new EventStore(pool),
    hub: {} as Hub,
    projectId: 'p',
    connectors: { store: { list: async () => [] } as never, makeClient: (() => ({})) as never, tokens, runner: { call: async () => ({ ok: true, text: '' }) } },
    tickets: { pool, store: { list: async () => [] } as never, trackerFor: (() => ({})) as never },
    magiConfig: { store: {} as never, locked: {} as never, agents: () => ({}) as never },
    mcps: { store: {} as never, pool: {} as never },
    agents: { store: {} as never, magi: {} as never, dataDir: '/nowhere', io: {} as never, launcher: {} as never, fetch: (() => {}) as never },
    // Short delays after a failed login, so the tests stay fast; the gate's own tests below use the real defaults.
    loginGate: new LoginGate({ baseDelayMs: 100, maxDelayMs: 400 }),
    webDir: WEB,
    ...over,
  })

/** Every (method, path) Fastify registered, read back from printRoutes' tree (full segments per line). */
function registeredRoutes(a: FastifyInstance): Array<{ method: string; path: string }> {
  const out: Array<{ method: string; path: string }> = []
  const stack: string[] = []
  for (const line of a.printRoutes({ commonPrefix: false }).split('\n')) {
    const m = /^([│ ]*)[├└]── (\S+)(?: \(([^)]*)\))?/.exec(line)
    if (!m) continue
    const depth = m[1].length / 4
    stack.length = depth
    stack.push(m[2])
    // The catch-all `/*` prints as `*` under the root: shown here with its slash.
    const path = stack.join('')
    for (const method of m[3]?.split(', ') ?? []) out.push({ method, path: path.startsWith('/') ? path : `/${path}` })
  }
  return out
}
const concrete = (path: string) => path.replace(/:[^/]+/g, 'x')

const post = (url: string, payload: unknown, cookie?: string) =>
  app.inject({ method: 'POST', url, payload: payload as object, headers: cookie ? { cookie } : {} })
const cookieOf = (res: { headers: Record<string, unknown> }) => {
  const set = res.headers['set-cookie']
  const line = Array.isArray(set) ? set[0] : (set as string | undefined)
  return line ? line.split(';')[0] : undefined
}
const setUp = async () => expect((await post('/api/login/setup', { password: PASSWORD })).statusCode).toBe(200)
/** A signed-in browser: the session cookie, the page token (spec §6b) and the headers that carry both. */
const logIn = async () => {
  const r = await post('/api/login', { password: PASSWORD })
  expect(r.statusCode).toBe(200)
  const cookie = cookieOf(r)!
  const token = r.json().pageToken as string
  return { cookie, token, headers: { cookie, [PAGE_HEADER]: token } }
}

describe('the API login', () => {
  test('every /api route without a cookie is 401 (table of all registered routes, read from app.printRoutes())', async () => {
    const routes = registeredRoutes(app)
    // The table is read, not typed: the conversations, tickets, agents, mcps and magi routes are all in it.
    expect(routes.length).toBeGreaterThan(40)
    for (const p of ['/api/conversations/:id/events', '/api/tickets/:source/:key/files/:id', '/api/agents/:id/models', '/api/mcps/:id/test', '/api/magi/config', '/api/logout'])
      expect(routes.map((r) => r.path)).toContain(p)
    // A route outside /api is not checked by the login: exactly the web files' catch-all (static.ts), which serves only files of the
    // web build and answers any /api or /mcp path with a JSON 404 (test below). /mcp has its own listener (D-08, buildMcpApp).
    expect([...new Set(routes.map((r) => r.path).filter((p) => !p.startsWith('/api/')))].sort()).toEqual(['/*'])
    const open: string[] = []
    // A real session too (review M1): its cookie with no page token, an empty one, a wrong one, or the token without the cookie.
    await setUp()
    const valid = await logIn()
    const variants: Array<Record<string, string>> = [
      {},
      { cookie: `${COOKIE}=${'0'.repeat(64)}` },
      { cookie: `${COOKIE}=` },
      { cookie: 'other=1' },
      { cookie: valid.cookie },
      { cookie: valid.cookie, [PAGE_HEADER]: '' },
      { cookie: valid.cookie, [PAGE_HEADER]: '0'.repeat(64) },
      { [PAGE_HEADER]: valid.token },
    ]
    for (const { method, path } of routes) {
      for (const headers of variants) {
        const r = await app.inject({ method: method as 'GET', url: concrete(path), headers })
        const refused = r.statusCode === 401 && (method === 'HEAD' || r.json().error === 'login required')
        if (!refused && !open.includes(path)) open.push(path)
        if (!EXEMPT.includes(path)) expect(refused, `${method} ${path} with ${JSON.stringify(headers)} → ${r.statusCode} ${r.body}`).toBe(true)
      }
    }
    expect(open.sort()).toEqual([...EXEMPT].sort())
  })

  test('the web files route never serves API data: an unknown /api path is 401 without a session and a JSON 404 with one', async () => {
    await setUp()
    const { headers } = await logIn()
    for (const url of ['/api/nope', '/api/conversations/x/nope', '/apinope']) {
      expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(401)
      const r = await app.inject({ method: 'GET', url, headers })
      expect(r.statusCode, url).toBe(404)
      expect(r.headers['content-type'], url).toMatch(/^application\/json/)
    }
    const page = await app.inject({ method: 'GET', url: '/' })
    expect(page.statusCode).toBe(200)
    expect(page.body).toContain('<title>MAGI</title>')
  })

  test('a path that only looks different is still refused', async () => {
    for (const url of ['/api/conversations?x=1', '/api/conversations/', '/api//conversations', '/api/nope', '/api/login/../conversations', '/api/login%2F..%2Fconversations'])
      expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(401)
  })

  test('/mcp with its token works without a cookie, on its own listener only (D-08)', async () => {
    const mcp = await buildMcpApp({ hub: {} as Hub, connectors: { store: { list: async () => [] } as never, makeClient: (() => ({})) as never, tokens, runner: { call: async () => ({ ok: true, text: '' }) } } })
    try {
      const token = tokens.issue({ conversationId: 'c1', magus: 'melchior' })
      const ping = { jsonrpc: '2.0', id: 1, method: 'ping' }
      const r = await mcp.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: ping })
      expect(r.statusCode).toBe(200)
      expect(r.json()).toMatchObject({ id: 1, result: {} })
      // The web listener has no /mcp, even with the token.
      expect((await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: ping })).statusCode).toBe(404)
      // The session cookie is not a way into /mcp either.
      const { headers } = (await setUp(), await logIn())
      expect((await mcp.inject({ method: 'POST', url: '/mcp', headers, payload: ping })).statusCode).toBe(401)
    } finally {
      await mcp.close()
    }
  })

  test('setup only once', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/login/state' })).json()).toEqual({ setup: false, loggedIn: false })
    // No password yet: a login is refused, and a short or missing password is not taken.
    expect((await post('/api/login', { password: PASSWORD })).statusCode).toBe(409)
    for (const body of [{ password: 'short-11chr' }, {}, { password: 123456789012 }, null]) {
      const r = await post('/api/login/setup', body)
      expect(r.statusCode).toBe(400)
      expect(r.json().error).toContain('12')
    }
    // Two setups at once: exactly one wins, the other is told a password exists.
    const [a, b] = await Promise.all([post('/api/login/setup', { password: PASSWORD }), post('/api/login/setup', { password: 'another password!!' })])
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409])
    const winner = a.statusCode === 200 ? a : b
    // Setup signs this browser in: the cookie and the page token.
    const headers = { cookie: cookieOf(winner)!, [PAGE_HEADER]: winner.json().pageToken }
    expect((await app.inject({ method: 'GET', url: '/api/login/state', headers })).json()).toEqual({ setup: true, loggedIn: true })
    const again = await post('/api/login/setup', { password: 'a third password' })
    expect(again.statusCode).toBe(409)
    expect(again.headers['set-cookie']).toBeUndefined()
    expect((await pool.query('select count(*)::int as n from login')).rows[0].n).toBe(1)
    expect((await app.inject({ method: 'GET', url: '/api/login/state' })).json()).toEqual({ setup: true, loggedIn: false })
  })

  test('S-53: with a setup token (written by the server to a 600 file), setup needs it; the token is used once', async () => {
    await app.close()
    let done = 0
    const token = 'b'.repeat(64)
    app = await build({ setupToken: { token, done: () => void done++ } })
    await app.ready()
    expect((await app.inject({ method: 'GET', url: '/api/login/state' })).json()).toEqual({ setup: false, loggedIn: false, setupToken: true })
    for (const body of [{ password: PASSWORD }, { password: PASSWORD, setupToken: 'c'.repeat(64) }, { password: PASSWORD, setupToken: 42 }, { password: PASSWORD, setupToken: token.slice(1) }]) {
      const r = await post('/api/login/setup', body)
      expect(r.statusCode, JSON.stringify(body)).toBe(403)
      expect(r.json().error).toMatch(/setup token/)
      expect(r.headers['set-cookie']).toBeUndefined()
    }
    expect((await pool.query('select count(*)::int as n from login')).rows[0].n).toBe(0)
    expect((await post('/api/login/setup', { password: PASSWORD, setupToken: token })).statusCode).toBe(200)
    expect(done).toBe(1)
    expect((await app.inject({ method: 'GET', url: '/api/login/state' })).json()).toEqual({ setup: true, loggedIn: false })
  })

  test('review part 1 Minor 1 (S-53): a login row gone while MAGI runs gets a new setup token, never an open setup', async () => {
    // Started with a password (no token at boot), then the row goes (a database reset without a restart).
    await setUp()
    await app.close()
    const made: string[] = []
    let done = 0
    const newSetupToken = () => {
      const token = String.fromCharCode(100 + made.length).repeat(64)
      made.push(token)
      return { token, done: () => void done++ }
    }
    app = await build({ newSetupToken })
    await app.ready()
    await pool.query('truncate login, login_sessions')
    expect((await post('/api/login/setup', { password: PASSWORD })).statusCode).toBe(403)
    expect(made).toHaveLength(1)
    expect((await app.inject({ method: 'GET', url: '/api/login/state' })).json()).toEqual({ setup: false, loggedIn: false, setupToken: true })
    expect(made).toHaveLength(1)
    expect((await pool.query('select count(*)::int as n from login')).rows[0].n).toBe(0)
    expect((await post('/api/login/setup', { password: PASSWORD, setupToken: made[0] })).statusCode).toBe(200)
    expect(done).toBe(1)
    // Again after the token was used: the state read alone makes the next one (the page then asks for it).
    await pool.query('truncate login, login_sessions')
    expect((await app.inject({ method: 'GET', url: '/api/login/state' })).json()).toEqual({ setup: false, loggedIn: false, setupToken: true })
    expect(made).toHaveLength(2)
    expect((await post('/api/login/setup', { password: PASSWORD, setupToken: made[0] })).statusCode).toBe(403)
    expect((await post('/api/login/setup', { password: PASSWORD, setupToken: made[1] })).statusCode).toBe(200)
  })

  test('S-54: the password hash uses scrypt N=2^16 (stored with its cost); a hash from before (N=2^14, bare hex) still signs in', async () => {
    await setUp()
    const row = (await pool.query<{ hash: string; salt: string }>('select hash, salt from login')).rows[0]!
    expect(row.hash).toMatch(/^scrypt16\$[0-9a-f]{128}$/)
    const want = scryptSync(PASSWORD, Buffer.from(row.salt, 'hex'), 64, { N: 2 ** 16, maxmem: 256 * 1024 * 1024 }).toString('hex')
    expect(row.hash.slice('scrypt16$'.length)).toBe(want)
    expect((await post('/api/login', { password: PASSWORD })).statusCode).toBe(200)
    // An older row: bare hex, Node's default N=2^14.
    const salt = Buffer.from('0123456789abcdef0123456789abcdef', 'hex')
    await pool.query('update login set hash = $1, salt = $2', [scryptSync(PASSWORD, salt, 64).toString('hex'), salt.toString('hex')])
    expect((await post('/api/login', { password: PASSWORD })).statusCode).toBe(200)
    expect((await post('/api/login', { password: 'wrong password!!' })).statusCode).toBe(401)
  })

  test('the password is stored as a salted scrypt hash', async () => {
    await setUp()
    const row = (await pool.query('select hash, salt from login')).rows[0]
    expect(JSON.stringify(row)).not.toContain(PASSWORD)
    expect(row.salt).toMatch(/^[0-9a-f]{32,}$/)
    expect(row.hash).toMatch(/^scrypt16\$[0-9a-f]{64,}$/)
  })

  test('wrong password → 401, no cookie', async () => {
    await setUp()
    for (const password of ['correct horse battery!', 'Correct horse battery', '', 42]) {
      const r = await post('/api/login', { password })
      expect(r.statusCode).toBe(401)
      expect(r.headers['set-cookie']).toBeUndefined()
    }
    expect((await pool.query('select count(*)::int as n from login_sessions')).rows[0].n).toBe(1) // the setup's own
  })

  test('login sets a 30-day HttpOnly, SameSite=Strict cookie that opens the API; logout deletes the session', async () => {
    await setUp()
    const r = await post('/api/login', { password: PASSWORD })
    expect(r.statusCode).toBe(200)
    const set = String(r.headers['set-cookie'])
    expect(set).toMatch(new RegExp(`^${COOKIE}=[0-9a-f]{64}; `))
    const flags = set.split('; ').slice(1)
    expect(flags.sort()).toEqual(['HttpOnly', `Max-Age=${30 * 24 * 3600}`, 'Path=/', 'SameSite=Strict'].sort())
    const cookie = cookieOf(r)!
    const raw = cookie.split('=')[1]
    // The server keeps a hash of the session id, never the id itself.
    const ids = (await pool.query<{ id: string; expires_at: Date }>('select id, expires_at from login_sessions')).rows
    expect(ids.map((x) => x.id)).not.toContain(raw)
    expect(ids.map((x) => x.id)).toContain(createHash('sha256').update(raw).digest('hex'))
    const days = (ids.find((x) => x.id === createHash('sha256').update(raw).digest('hex'))!.expires_at.getTime() - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(29.9)
    expect(days).toBeLessThan(30.1)

    const page = { [PAGE_HEADER]: r.json().pageToken as string }
    expect((await app.inject({ method: 'GET', url: '/api/login/state', headers: { cookie, ...page } })).json()).toEqual({ setup: true, loggedIn: true })
    // Past the login check (the handler itself then fails on the stub store: not a 401).
    expect((await app.inject({ method: 'GET', url: '/api/mcps', headers: { cookie: `a=b; ${cookie}`, ...page } })).statusCode).not.toBe(401)

    const out = await app.inject({ method: 'POST', url: '/api/logout', payload: {}, headers: { cookie, ...page } })
    expect(out.statusCode).toBe(204)
    expect(String(out.headers['set-cookie'])).toMatch(new RegExp(`^${COOKIE}=; .*Max-Age=0`))
    expect((await pool.query('select count(*)::int as n from login_sessions where id = $1', [createHash('sha256').update(raw).digest('hex')])).rows[0].n).toBe(0)
    expect((await app.inject({ method: 'GET', url: '/api/mcps', headers: { cookie, ...page } })).statusCode).toBe(401)
  })

  test('Profile page: GET /api/login/session says what the login stores: the method, this session\'s start and end, the live sessions', async () => {
    await setUp()
    const first = await logIn()
    const { headers } = await logIn()
    // An expired row is not counted.
    await pool.query("insert into login_sessions (id, user_id, page_token, expires_at) values ($1, 'magi', null, now() - interval '1 second')", ['f'.repeat(64)])
    const r = await app.inject({ method: 'GET', url: '/api/login/session', headers })
    expect(r.statusCode).toBe(200)
    const body = r.json()
    // Exactly these keys: never a session id, a token or a hash.
    expect(Object.keys(body).sort()).toEqual(['displayName', 'expiresAt', 'language', 'method', 'mustChange', 'sessions', 'signedInAt'])
    // Spec 2026-12-18: no display name set yet.
    expect(body.displayName).toBe('')
    // Spec 2026-12-19-languages: English until the user picks another.
    expect(body.language).toBe('en')
    expect(body.method).toBe('password')
    expect(body.mustChange).toBe(false)
    // setUp signs in too: three live sessions.
    expect(body.sessions).toBe(3)
    const row = (await pool.query<{ created_at: Date; expires_at: Date }>('select created_at, expires_at from login_sessions where id = $1', [sha(headers.cookie.split('=')[1]!)])).rows[0]!
    expect(body.signedInAt).toBe(row.created_at.toISOString())
    expect(body.expiresAt).toBe(row.expires_at.toISOString())
    // Each session sees its own times.
    const mine = (await app.inject({ method: 'GET', url: '/api/login/session', headers: first.headers })).json()
    const firstRow = (await pool.query<{ created_at: Date }>('select created_at from login_sessions where id = $1', [sha(first.cookie.split('=')[1]!)])).rows[0]!
    expect(mine.signedInAt).toBe(firstRow.created_at.toISOString())
  })

  // Spec 2026-12-18-profile-and-info: a display name only (sign-in stays password only).
  test('Profile: PUT /api/login/name sets the display name (trimmed, at most 40, no control characters); the session shows it', async () => {
    await setUp()
    const { headers } = await logIn()
    const put = (payload: unknown) => app.inject({ method: 'PUT', url: '/api/login/name', headers, payload: payload as object })
    expect((await put({ name: '  Ada  ' })).statusCode).toBe(204)
    expect((await app.inject({ method: 'GET', url: '/api/login/session', headers })).json().displayName).toBe('Ada')
    for (const bad of [{ name: 'x'.repeat(41) }, { name: 'a\u0007b' }, { name: 3 }, {}]) {
      const r = await put(bad)
      expect(r.statusCode).toBe(400)
      expect(r.json()).toEqual({ error: 'expected { name }: at most 40 characters, no control characters' })
    }
    expect((await app.inject({ method: 'GET', url: '/api/login/session', headers })).json().displayName).toBe('Ada')
    // Empty clears it.
    expect((await put({ name: '' })).statusCode).toBe(204)
    expect((await app.inject({ method: 'GET', url: '/api/login/session', headers })).json().displayName).toBe('')
  })

  // Spec 2026-12-19-languages: the UI language, saved with the user.
  test('Profile: PUT /api/login/language saves one of en, it, fr, de, es; the session shows it; anything else is refused; it is recorded in Operations', async () => {
    await setUp()
    const { headers } = await logIn()
    const put = (payload: unknown) => app.inject({ method: 'PUT', url: '/api/login/language', headers, payload: payload as object })
    const read = async () => (await app.inject({ method: 'GET', url: '/api/login/session', headers })).json().language
    expect(await read()).toBe('en')
    for (const code of ['it', 'fr', 'de', 'es', 'en']) {
      expect((await put({ language: code })).statusCode).toBe(204)
      expect(await read()).toBe(code)
    }
    await put({ language: 'it' })
    for (const bad of [{ language: 'pt' }, { language: 'IT' }, { language: 3 }, {}]) {
      const r = await put(bad)
      expect(r.statusCode).toBe(400)
      expect(r.json()).toEqual({ error: 'expected { language }: one of en, it, fr, de, es' })
    }
    expect(await read()).toBe('it')
    const ops = await pool.query("select 1 from operations where title = 'Language changed'")
    expect(ops.rowCount).toBeGreaterThan(0)
  })

  test('Profile: POST /api/login/password needs the current password; the new one signs in, the old one not; other sessions end, this one stays', async () => {
    await setUp()
    const other = await logIn()
    const me = await logIn()
    const change = (payload: unknown) => app.inject({ method: 'POST', url: '/api/login/password', headers: me.headers, payload: payload as object })
    const NEW = 'another long passphrase'
    const wrong = await change({ current: 'not the password', password: NEW })
    expect(wrong.statusCode).toBe(401)
    expect(wrong.json()).toEqual({ error: 'wrong current password' })
    const short = await change({ current: PASSWORD, password: 'short' })
    expect(short.statusCode).toBe(400)
    expect(short.json()).toEqual({ error: 'expected { current, password }: the new password has at least 12 characters' })
    // Nothing changed so far: the other session still works.
    expect((await app.inject({ method: 'GET', url: '/api/login/session', headers: other.headers })).statusCode).toBe(200)
    // The wrong attempt above delays the next one (the login's throttle).
    expect((await change({ current: PASSWORD, password: NEW })).statusCode).toBe(204)
    expect((await app.inject({ method: 'GET', url: '/api/login/session', headers: other.headers })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/api/login/session', headers: me.headers })).statusCode).toBe(200)
    expect((await post('/api/login', { password: PASSWORD })).statusCode).toBe(401)
    expect((await post('/api/login', { password: NEW })).statusCode).toBe(200)
  })

  test('expired session → 401', async () => {
    await setUp()
    const { headers } = await logIn()
    await pool.query("update login_sessions set expires_at = now() - interval '1 second'")
    const r = await app.inject({ method: 'GET', url: '/api/mcps', headers })
    expect(r.statusCode).toBe(401)
    expect(r.json()).toEqual({ error: 'login required' })
    expect((await app.inject({ method: 'GET', url: '/api/login/state', headers })).json()).toEqual({ setup: true, loggedIn: false })
  })
})

// Spec 2026-12-19-initial-password: MAGI_INITIAL_PASSWORD from docker/.env becomes the login password at start, marked must-change.
describe('the initial password (spec 2026-12-19-initial-password)', () => {
  const INITIAL = 'initial from dot env'
  const logged: string[] = []
  const apply = (value: string | null | undefined) => applyInitialPassword(pool, value, new OperationLog(pool), (m) => void logged.push(m))
  beforeEach(async () => {
    logged.length = 0
    await pool.query('truncate operations')
  })
  const signIn = async (password = INITIAL) => {
    const r = await post('/api/login', { password })
    return { r, headers: { cookie: cookieOf(r)!, [PAGE_HEADER]: r.json().pageToken as string } }
  }
  /** The routes the must-change session may use. */
  const ALLOWED = ['/api/login/password', '/api/logout', '/api/login/session']

  test('with no password set, it sets it (scrypt, must change); the setup token is not needed; Operations says so, with no value', async () => {
    expect(await apply(INITIAL)).toBe('set')
    const row = (await pool.query('select hash, must_change from login')).rows[0]
    expect(row.hash).toMatch(/^scrypt16\$[0-9a-f]{128}$/)
    expect(row.must_change).toBe(true)
    expect((await app.inject({ method: 'GET', url: '/api/login/state' })).json()).toEqual({ setup: true, loggedIn: false })
    const { r } = await signIn()
    expect(r.statusCode).toBe(200)
    expect(r.json().mustChange).toBe(true)
    const ops = await pool.query("select * from operations where title = 'Initial password set from .env'")
    expect(ops.rowCount).toBe(1)
    expect(JSON.stringify((await pool.query('select * from operations order by at desc limit 20')).rows)).not.toContain(INITIAL)
    expect(logged.join('\n')).not.toContain(INITIAL)
  })

  test('an empty or missing key does nothing', async () => {
    for (const v of [undefined, null, '']) expect(await apply(v)).toBe('none')
    expect((await pool.query('select count(*)::int as n from login')).rows[0].n).toBe(0)
    expect(logged).toEqual([])
  })

  test('a value under 12 characters is ignored with a clear message that never holds the value; setup stays as today', async () => {
    expect(await apply('short-11chr')).toBe('short')
    expect((await pool.query('select count(*)::int as n from login')).rows[0].n).toBe(0)
    expect(logged).toHaveLength(1)
    expect(logged[0]).toMatch(/MAGI_INITIAL_PASSWORD.*12/)
    expect(logged[0]).not.toContain('short-11chr')
    expect((await post('/api/login/setup', { password: PASSWORD })).statusCode).toBe(200)
  })

  test('when a password already exists the key is ignored, whatever its value: nothing is replaced, nothing marked', async () => {
    await setUp()
    const before = (await pool.query('select hash, salt, must_change from login')).rows[0]
    expect(before.must_change).toBe(false)
    expect(await apply(INITIAL)).toBe('ignored')
    expect(await apply('short')).toBe('ignored')
    expect((await pool.query('select hash, salt, must_change from login')).rows[0]).toEqual(before)
    expect((await post('/api/login', { password: PASSWORD })).statusCode).toBe(200)
    expect((await post('/api/login', { password: INITIAL })).statusCode).toBe(401)
    expect(logged.join('\n')).not.toContain(INITIAL)
  })

  test('after sign-in with it, every route but the change, sign-out and the session read answers 403', async () => {
    await apply(INITIAL)
    const { headers } = await signIn()
    const state = (await app.inject({ method: 'GET', url: '/api/login/state', headers })).json()
    expect(state).toEqual({ setup: true, loggedIn: true, mustChange: true })
    const session = await app.inject({ method: 'GET', url: '/api/login/session', headers })
    expect(session.statusCode).toBe(200)
    expect(session.json().mustChange).toBe(true)
    let n = 0
    for (const { method, path } of registeredRoutes(app)) {
      if (EXEMPT.includes(path) || ALLOWED.includes(path)) continue
      const url = concrete(path) + (path.endsWith('/events') ? `?session=${headers[PAGE_HEADER]}` : '')
      const r = await app.inject({ method: method as 'GET', url, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { payload: {} }) })
      expect(r.statusCode, `${method} ${path}`).toBe(403)
      if (method !== 'HEAD') expect(r.json(), `${method} ${path}`).toEqual({ error: 'password must be changed first', mustChange: true })
      n++
    }
    expect(n).toBeGreaterThan(40)
    // An unknown /api path is refused the same way, not a 404 that tells the route table.
    expect((await app.inject({ method: 'GET', url: '/api/nope', headers })).statusCode).toBe(403)
  })

  test('the change: same rules as Profile (current checked, 12+), the new one must differ from the initial; then the mark is gone and other sessions end', async () => {
    await apply(INITIAL)
    const other = await signIn()
    const me = await signIn()
    const change = (payload: unknown) => app.inject({ method: 'POST', url: '/api/login/password', headers: me.headers, payload: payload as object })
    expect((await change({ current: 'not the password', password: PASSWORD })).statusCode).toBe(401)
    expect((await change({ current: INITIAL, password: 'short' })).statusCode).toBe(400)
    const same = await change({ current: INITIAL, password: INITIAL })
    expect(same.statusCode).toBe(400)
    expect(same.json()).toEqual({ error: 'the new password must differ from the initial one' })
    expect((await pool.query('select must_change from login')).rows[0].must_change).toBe(true)
    expect((await change({ current: INITIAL, password: PASSWORD })).statusCode).toBe(204)
    expect((await pool.query('select must_change from login')).rows[0].must_change).toBe(false)
    expect((await app.inject({ method: 'GET', url: '/api/login/state', headers: me.headers })).json()).toEqual({ setup: true, loggedIn: true })
    expect((await app.inject({ method: 'GET', url: '/api/login/session', headers: me.headers })).json().mustChange).toBe(false)
    expect((await app.inject({ method: 'GET', url: '/api/mcps', headers: me.headers })).statusCode).not.toBe(403)
    expect((await app.inject({ method: 'GET', url: '/api/login/session', headers: other.headers })).statusCode).toBe(401)
    expect((await post('/api/login', { password: INITIAL })).statusCode).toBe(401)
    expect((await post('/api/login', { password: PASSWORD })).json().mustChange).toBeUndefined()
  })

  test('sign-out works while the password must change', async () => {
    await apply(INITIAL)
    const { headers } = await signIn()
    expect((await app.inject({ method: 'POST', url: '/api/logout', headers, payload: {} })).statusCode).toBe(204)
  })

  test('a password changed on Profile later never brings the mark back, and a normal sign-in carries none', async () => {
    await setUp()
    const { headers } = await logIn()
    expect((await app.inject({ method: 'GET', url: '/api/login/state', headers })).json()).toEqual({ setup: true, loggedIn: true })
    expect((await post('/api/login', { password: PASSWORD })).json()).not.toHaveProperty('mustChange')
  })
})

const sha = (v: string) => createHash('sha256').update(v).digest('hex')

describe('MAGI cannot be framed (spec 2026-12-04 §6b, ruling S10)', () => {
  const noFrame = (r: { headers: Record<string, unknown> }, what: string) => {
    expect(r.headers['x-frame-options'], what).toBe('DENY')
    expect(String(r.headers['content-security-policy']), what).toContain("frame-ancestors 'none'")
  }

  test('an /api route, a static file, a 401, a 404 and a refused host all say DENY / frame-ancestors none', async () => {
    await setUp()
    const { headers } = await logIn()
    const api = await app.inject({ method: 'GET', url: '/api/conversations', headers })
    expect(api.statusCode).toBe(200)
    noFrame(api, 'api')
    const page = await app.inject({ method: 'GET', url: '/' })
    expect(page.statusCode).toBe(200)
    noFrame(page, 'static')
    const refused = await app.inject({ method: 'GET', url: '/api/conversations' })
    expect(refused.statusCode).toBe(401)
    noFrame(refused, '401')
    noFrame(await app.inject({ method: 'GET', url: '/api/nope', headers }), '404')
    noFrame(await app.inject({ method: 'GET', url: '/', headers: { host: 'evil.example' } }), '403 host')
    noFrame(await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'wrong password!!' } }), 'login 401')
  })

  test('a route that sets its own CSP keeps it, with frame-ancestors added', async () => {
    const a = await build()
    a.get('/api/own-csp', async (_req, reply) => reply.header('content-security-policy', 'sandbox').send({ ok: true }))
    a.get('/api/own-fa', async (_req, reply) => reply.header('content-security-policy', "default-src 'self'; frame-ancestors 'self'").send({ ok: true }))
    await a.ready()
    try {
      await setUp()
      const { headers } = await logIn()
      const r = await a.inject({ method: 'GET', url: '/api/own-csp', headers })
      expect(r.statusCode).toBe(200)
      expect(r.headers['content-security-policy']).toBe("sandbox; frame-ancestors 'none'")
      expect(r.headers['x-frame-options']).toBe('DENY')
      // An existing frame-ancestors is replaced by 'none', the rest kept.
      const f = await a.inject({ method: 'GET', url: '/api/own-fa', headers })
      expect(f.headers['content-security-policy']).toBe("default-src 'self'; frame-ancestors 'none'")
    } finally {
      await a.close()
    }
  })
})

describe('the session is bound to MAGI\'s own origin (spec 2026-12-04 §6b, ruling S9)', () => {
  const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers })

  test('login and setup answer with a page token besides the cookie', async () => {
    const s = await post('/api/login/setup', { password: PASSWORD })
    expect(s.statusCode).toBe(200)
    expect(s.json()).toEqual({ pageToken: expect.stringMatching(/^[0-9a-f]{64}$/) })
    const l = await post('/api/login', { password: PASSWORD })
    expect(l.json()).toEqual({ pageToken: expect.stringMatching(/^[0-9a-f]{64}$/) })
    // A fresh token per session, and never the cookie's value.
    expect(l.json().pageToken).not.toBe(s.json().pageToken)
    expect(l.json().pageToken).not.toBe(cookieOf(l)!.split('=')[1])
  })

  test('the cookie without the header → 401', async () => {
    await setUp()
    const { cookie } = await logIn()
    for (const extra of [{}, { [PAGE_HEADER]: '' }, { [PAGE_HEADER]: 'nope' }, { [PAGE_HEADER]: '0'.repeat(64) }]) {
      const r = await get('/api/conversations', { cookie, ...extra })
      expect(r.statusCode, JSON.stringify(extra)).toBe(401)
      expect(r.json()).toEqual({ error: 'login required' })
    }
    expect((await get('/api/login/state', { cookie })).json()).toEqual({ setup: true, loggedIn: false })
  })

  test('the header without the cookie → 401', async () => {
    await setUp()
    const { token } = await logIn()
    expect((await get('/api/conversations', { [PAGE_HEADER]: token })).statusCode).toBe(401)
    expect((await get('/api/login/state', { [PAGE_HEADER]: token })).json()).toEqual({ setup: true, loggedIn: false })
  })

  test("another session's token → 401", async () => {
    await setUp()
    const a = await logIn()
    const b = await logIn()
    expect((await get('/api/conversations', { cookie: a.cookie, [PAGE_HEADER]: b.token })).statusCode).toBe(401)
    expect((await get('/api/conversations', { cookie: b.cookie, [PAGE_HEADER]: a.token })).statusCode).toBe(401)
    expect((await get('/api/login/state', { cookie: a.cookie, [PAGE_HEADER]: b.token })).json()).toEqual({ setup: true, loggedIn: false })
  })

  test('the cookie with the right header → 200', async () => {
    await setUp()
    const { headers } = await logIn()
    const r = await get('/api/conversations', headers)
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual([])
    expect((await get('/api/login/state', headers)).json()).toEqual({ setup: true, loggedIn: true })
  })

  test('?session= is taken only by the event stream: anywhere else the header is needed', async () => {
    await setUp()
    const { cookie, token } = await logIn()
    expect((await get(`/api/conversations?session=${token}`, { cookie })).statusCode).toBe(401)
    expect((await get(`/api/mcps?session=${token}`, { cookie })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: `/api/conversations?session=${token}`, headers: { cookie } })).statusCode).toBe(401)
  })

  test('logout ends both: the cookie and the page token stop working, the row is gone', async () => {
    await setUp()
    const { cookie, token, headers } = await logIn()
    expect((await app.inject({ method: 'POST', url: '/api/logout', headers })).statusCode).toBe(204)
    expect((await get('/api/conversations', headers)).statusCode).toBe(401)
    expect((await pool.query('select 1 from login_sessions where id = $1 or page_token = $2', [sha(cookie.split('=')[1]), sha(token)])).rowCount).toBe(0)
  })

  test('logout needs the page token too (a service port cannot sign the user out)', async () => {
    await setUp()
    const { cookie, headers } = await logIn()
    expect((await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie } })).statusCode).toBe(401)
    expect((await get('/api/conversations', headers)).statusCode).toBe(200)
  })

  test('the page token is stored hashed, next to its session', async () => {
    await setUp()
    const { cookie, token } = await logIn()
    const rows = (await pool.query<{ id: string; page_token: string }>('select id, page_token from login_sessions')).rows
    expect(JSON.stringify(rows)).not.toContain(token)
    expect(rows.find((x) => x.id === sha(cookie.split('=')[1]))?.page_token).toBe(sha(token))
  })

  test('a session from before the page token (no token stored) is not accepted', async () => {
    await setUp()
    const { cookie, headers } = await logIn()
    await pool.query('update login_sessions set page_token = null')
    expect((await get('/api/conversations', headers)).statusCode).toBe(401)
    expect((await get('/api/conversations', { cookie })).statusCode).toBe(401)
  })
})

describe('login throttling (task-8-review I1)', () => {
  afterEach(() => vi.useRealTimers())

  test('concurrent logins run one scrypt at a time; beyond the queue → 429', async () => {
    const gate = new LoginGate()
    let active = 0
    let most = 0
    const slow = async () => {
      active++
      most = Math.max(most, active)
      await new Promise((r) => setTimeout(r, 20))
      active--
      return true
    }
    const runs = [1, 2, 3, 4, 5].map(() => gate.run(slow, () => false))
    const out = await Promise.all(runs)
    expect(most).toBe(1)
    expect(out.map((o) => o !== null)).toEqual([true, true, true, false, false])
    // Once the queue drains, attempts are taken again.
    expect(await gate.run(slow, () => false)).toEqual({ value: true })
  })

  test('over HTTP: a burst of logins gets 429 past the queue', async () => {
    await setUp()
    // S-71: the first attempt holds the gate until all 8 have reached it, so the DB lookups before the gate cannot race the first scrypt.
    let arrived = 0
    let open!: () => void
    const held = new Promise<void>((r) => (open = r))
    class HeldGate extends LoginGate {
      override run<T>(fn: () => Promise<T>, failed: (v: T) => boolean | null) {
        if (++arrived === 8) open()
        return super.run(async () => (await held, fn()), failed)
      }
    }
    await app.close()
    app = await build({ loginGate: new HeldGate({ baseDelayMs: 100, maxDelayMs: 400 }) })
    await app.ready()
    const rs = await Promise.all(Array.from({ length: 8 }, () => post('/api/login', { password: PASSWORD })))
    expect(arrived).toBe(8)
    expect(rs.map((r) => r.statusCode).filter((c) => c === 429)).toHaveLength(5)
    const codes = rs.map((r) => r.statusCode)
    expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0)
    expect(codes.filter((c) => c === 200).length).toBeLessThanOrEqual(3)
    expect(codes.every((c) => c === 200 || c === 429)).toBe(true)
    for (const r of rs.filter((x) => x.statusCode === 429)) {
      expect(r.json().error).toMatch(/too many login attempts/)
      expect(r.headers['set-cookie']).toBeUndefined()
    }
  })

  test('after failures the next attempt is delayed, doubling from 1 s and capped at 30 s; a success resets', async () => {
    vi.useFakeTimers()
    const gate = new LoginGate()
    const calls: number[] = []
    const attempt = (ok: boolean) => gate.run(async () => (calls.push(Date.now()), ok), (v) => !v)
    /** How long (fake ms) the attempt waited before its check ran. */
    const delayBefore = async (ok: boolean) => {
      const t0 = Date.now()
      const n = calls.length
      const p = attempt(ok)
      await vi.advanceTimersByTimeAsync(0)
      while (calls.length === n) await vi.advanceTimersByTimeAsync(500)
      await p
      return calls[n] - t0
    }
    expect(await delayBefore(false)).toBe(0)
    // 1, 2, 4, 8, 16 s, then 30 s at most.
    for (const want of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) expect(await delayBefore(false)).toBe(want)
    // The right password still waits the current delay (no shortcut), then resets it.
    expect(await delayBefore(true)).toBe(30000)
    expect(await delayBefore(false)).toBe(0)
    expect(await delayBefore(false)).toBe(1000)
  })

  test('over HTTP: a wrong password delays the next attempt, the right one then signs in', async () => {
    // A 1 s gate: well above one scrypt at the S-54 cost (about 100 ms under load), so the two bounds below stay apart.
    await app.close()
    app = await build({ loginGate: new LoginGate({ baseDelayMs: 1000, maxDelayMs: 4000 }) })
    await app.ready()
    await setUp()
    expect((await post('/api/login', { password: 'wrong password!!' })).statusCode).toBe(401)
    const t0 = Date.now()
    expect((await post('/api/login', { password: PASSWORD })).statusCode).toBe(200)
    const d0 = Date.now() - t0
    expect(d0).toBeGreaterThanOrEqual(990) // this app's gate: 1 s after one failure
    const t1 = Date.now()
    expect((await post('/api/login', { password: PASSWORD })).statusCode).toBe(200)
    // Reset by the success: only the scrypt. Review part 1 Minor 10: compared with the first sign-in (same scrypt plus the 1 s gate),
    // not with a wall-clock bound, so a slow CI box (scrypt near 1 s) cannot flake it.
    expect(d0 - (Date.now() - t1)).toBeGreaterThan(700)
  })
})
