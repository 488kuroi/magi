// The API login (spec 2026-12-02 §5). Inside the container the Magi share MAGI's network: without this, a Magus could call the API
// and approve its own cards. One password, set at first start from the page; a session cookie for 30 days.
// Neither the password nor the cookie value is ever logged: Fastify's logger is off and no handler here prints a request.
// The session is also bound to MAGI's own origin (spec 2026-12-04 §6b, ruling S9): cookies are not port-scoped and SameSite=Strict
// treats the service ports as the same site, so the cookie alone is not enough. Login also returns a page token, which the page keeps
// in localStorage (per origin, port included) and sends as X-Magi-Session; the event stream, which cannot set a header, sends it as
// `?session=`. That URL is never logged either: the logger is off (http.ts builds Fastify without one).
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { noOps, type OpLog } from './store/operations.js'

declare module 'fastify' {
  interface FastifyRequest {
    /** The session key (the stored hash of the cookie) of a request the login checked; null on an open route. */
    magiSession: string | null
  }
}
import type { Pool } from 'pg'

/** The session cookie's name. */
export const COOKIE = 'magi_session'
/** The header that carries the page token (spec 2026-12-04 §6b). Lower case: Node gives header names lower-cased. */
export const PAGE_HEADER = 'x-magi-session'
/** The query value that carries the page token, on the event stream only. */
export const STREAM_QUERY = 'session'
/** The one route that takes the page token from the query: an EventSource cannot set a header. */
const STREAM_ROUTE = '/api/conversations/:id/events'
export const SESSION_DAYS = 30
export const MIN_PASSWORD = 12
/** The display name's longest form (spec 2026-12-18-profile-and-info). */
export const MAX_NAME = 40
/** The UI languages (spec 2026-12-19-languages). */
export const LANGUAGES = ['en', 'it', 'fr', 'de', 'es'] as const
/** An upper bound, so a huge body is not fed to scrypt. */
const MAX_PASSWORD = 1024
/** MAGI has one user. */
const USER = 'magi'
const MAX_AGE = SESSION_DAYS * 24 * 3600
const FLAGS = 'HttpOnly; SameSite=Strict; Path=/'
/**
 * Login throttling (task-8-review I1). Every request comes from loopback (the user's browser and any Magus alike), so a per-address
 * limit does nothing: one gate for the whole server.
 * - One scrypt at a time (login and setup): a flood cannot fill the libuv thread pool MAGI's file system calls share.
 * - At most `maxPending` attempts waiting or running; the next gets 429.
 * - After a failed login the next attempt waits base·2^(failures-1), capped at `maxDelayMs` (so the real user is never locked out
 *   for longer than that); a success resets it. The wait is a timer: no thread is held.
 */
export interface GateOptions {
  maxPending?: number
  baseDelayMs?: number
  maxDelayMs?: number
}
export class LoginGate {
  private tail: Promise<unknown> = Promise.resolve()
  private pending = 0
  private failures = 0
  private notBefore = 0
  private readonly maxPending: number
  private readonly baseDelayMs: number
  private readonly maxDelayMs: number
  constructor(o: GateOptions = {}) {
    this.maxPending = o.maxPending ?? 3
    this.baseDelayMs = o.baseDelayMs ?? 1000
    this.maxDelayMs = o.maxDelayMs ?? 30_000
  }

  /**
   * Runs `fn` alone, after any delay a failure set. `failed(v)`: true counts a failure, false resets, null (setup) leaves both.
   * Returns null without running `fn` when too many attempts are already waiting.
   */
  async run<T>(fn: () => Promise<T>, failed: (v: T) => boolean | null): Promise<{ value: T } | null> {
    if (this.pending >= this.maxPending) return null
    this.pending++
    const turn = this.tail.then(async () => {
      const wait = this.notBefore - Date.now()
      if (wait > 0) await new Promise((ok) => setTimeout(ok, wait))
      const v = await fn()
      const f = failed(v)
      if (f === true) {
        this.failures++
        this.notBefore = Date.now() + Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** Math.min(this.failures - 1, 30))
      } else if (f === false) {
        this.failures = 0
        this.notBefore = 0
      }
      return v
    })
    this.tail = turn.catch(() => undefined)
    try {
      return { value: await turn }
    } finally {
      this.pending--
    }
  }
}
const BUSY = { error: 'too many login attempts at once: try again shortly' }

/** The routes that answer without a session: the login itself. /mcp is outside /api and keeps its own per-process token. */
export const OPEN_ROUTES = new Set(['/api/login', '/api/login/setup', '/api/login/state'])

const KEYLEN = 64
/**
 * S-54: scrypt at N=2^16 (OWASP's minimum is 2^17 with r=8 p=1 or 2^16 with more p; 2^16 here, kept one at a time by LoginGate).
 * Stored as `scrypt16$<hex>`; a bare hex hash is from before, at Node's default N=2^14, and still verifies.
 */
const COST_LOG2 = 16
const PREFIX = `scrypt${COST_LOG2}$`
const MAXMEM = 256 * 1024 * 1024
const hashOf = (password: string, salt: Buffer, log2 = COST_LOG2) =>
  new Promise<Buffer>((ok, no) => scrypt(password, salt, KEYLEN, { N: 2 ** log2, maxmem: MAXMEM }, (err, key) => (err ? no(err) : ok(key))))
/** The stored hash's bytes and its cost: `scrypt<log2>$<hex>`, or bare hex (N=2^14). */
const storedHash = (v: string): { hash: Buffer; log2: number } => {
  const m = /^scrypt(\d{1,2})\$([0-9a-f]+)$/.exec(v)
  return m ? { hash: Buffer.from(m[2]!, 'hex'), log2: Number(m[1]) } : { hash: Buffer.from(v, 'hex'), log2: 14 }
}
/** S-53: the one-time setup token: `token` is what the server wrote to its 600 file and printed in its log; `done` removes it. */
export interface SetupToken {
  token: string
  done(): void
}
export interface AuthOptions {
  /** Set while no password exists: the setup needs this token. Unset (tests), the setup is open. */
  setupToken?: SetupToken
  /**
   * Review part 1 Minor 1: makes a new token (main.ts: a new 600 file and a log line) when no password row exists and no token is
   * held, e.g. the row went while MAGI runs (a database reset without a restart): the setup then answers 403 until it is given,
   * never opens. Unset (tests), a missing row with no token leaves the setup open as before.
   */
  newSetupToken?: () => SetupToken
  /** S-55: a session ended at logout (its key): the event streams opened with it are ended too. */
  loggedOut?: (sessionKey: string) => void
  /** The operations history (ticket 18): setup, logins, failed logins (with the address only) and logouts. Never a password or token. */
  ops?: OpLog
}
/** The stored form of a session id or page token: its SHA-256, so a read of the table gives no usable cookie or token. */
const sessionKey = (raw: string) => createHash('sha256').update(raw).digest('hex')
const SECRET = /^[0-9a-f]{64}$/

/** A new session for MAGI's user; returns the cookie's raw value and the page token (32 random bytes each, hex). */
export async function openSession(pool: Pool): Promise<{ cookie: string; pageToken: string }> {
  const cookie = randomBytes(32).toString('hex')
  const pageToken = randomBytes(32).toString('hex')
  await pool.query("delete from login_sessions where expires_at <= now()")
  await pool.query(`insert into login_sessions (id, user_id, page_token, expires_at) values ($1, $2, $3, now() + interval '${SESSION_DAYS} days')`, [
    sessionKey(cookie),
    USER,
    sessionKey(pageToken),
  ])
  return { cookie, pageToken }
}

/** The raw session value from the Cookie header, if any. */
function cookieValue(req: FastifyRequest): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === COOKIE) {
      const v = part.slice(i + 1).trim()
      return SECRET.test(v) ? v : null
    }
  }
  return null
}

/** The page token the request carries: the X-Magi-Session header, or, on the event stream only, the `session` query value. */
function pageTokenOf(req: FastifyRequest): string | null {
  const h = req.headers[PAGE_HEADER]
  let v = typeof h === 'string' && h !== '' ? h : null
  if (v === null && req.method === 'GET' && req.routeOptions.url === STREAM_ROUTE) {
    const q = req.url.indexOf('?')
    v = q < 0 ? null : new URLSearchParams(req.url.slice(q + 1)).get(STREAM_QUERY)
  }
  return v !== null && SECRET.test(v) ? v : null
}

/** When the session `key` expires, or null when it no longer exists (S-55: an open event stream ends then). */
export async function sessionExpiry(pool: Pool, key: string): Promise<Date | null> {
  const r = await pool.query<{ expires_at: Date }>('select expires_at from login_sessions where id = $1', [key])
  return r.rows[0]?.expires_at ?? null
}

/**
 * A live session: the cookie names an unexpired row AND the page token is that row's own. Null otherwise. `mustChange`: the login's
 * password still has to be changed (spec 2026-12-19-initial-password).
 */
async function validSession(pool: Pool, req: FastifyRequest): Promise<{ key: string; mustChange: boolean } | null> {
  const raw = cookieValue(req)
  const token = pageTokenOf(req)
  if (!raw || !token) return null
  const key = sessionKey(raw)
  // Both stored hashed: comparing the hashes in SQL leaks no timing about the token itself. A row from before 013 (null) never matches.
  const r = await pool.query<{ must_change: boolean | null }>(
    'select (select must_change from login where user_id = s.user_id) as must_change from login_sessions s where s.id = $1 and s.page_token = $2 and s.expires_at > now()',
    [key, sessionKey(token)],
  )
  return r.rowCount ? { key, mustChange: r.rows[0]!.must_change === true } : null
}

/** What a session that must change its password may still call (spec 2026-12-19-initial-password). */
const MUST_CHANGE_ROUTES = new Set(['POST /api/login/password', 'POST /api/logout', 'GET /api/login/session'])
const MUST_CHANGE = { error: 'password must be changed first', mustChange: true }

/**
 * Spec 2026-12-19-initial-password: at start, the value of MAGI_INITIAL_PASSWORD (null/empty: today's behaviour) becomes the login
 * password when none exists: scrypt as the setup does, marked must-change, recorded in Operations. A password that exists is never
 * touched, whatever the value. Under 12 characters it is ignored with a message (never a refusal to start). The value is never logged.
 * Returns what happened: 'set', 'none' (no value), 'short', 'ignored' (a password exists).
 */
export async function applyInitialPassword(
  pool: Pool,
  value: string | null | undefined,
  ops: OpLog = noOps,
  log: (message: string) => void = console.log,
): Promise<'set' | 'none' | 'short' | 'ignored'> {
  if (!value) return 'none'
  if (((await pool.query('select 1 from login where user_id = $1', [USER])).rowCount ?? 0) > 0) return 'ignored'
  if (value.length < MIN_PASSWORD || value.length > MAX_PASSWORD) {
    log(`MAGI_INITIAL_PASSWORD is ignored: it needs at least ${MIN_PASSWORD} characters (and at most ${MAX_PASSWORD}). The setup token path stays as it is.`)
    return 'short'
  }
  const salt = randomBytes(16)
  const hash = await hashOf(value, salt)
  const r = await pool.query('insert into login (user_id, hash, salt, must_change) values ($1, $2, $3, true) on conflict (user_id) do nothing', [USER, PREFIX + hash.toString('hex'), salt.toString('hex')])
  if (!r.rowCount) return 'ignored'
  await ops.record({ kind: 'login', outcome: 'ok', title: 'Initial password set from .env', by: 'system' })
  return 'set'
}

const passwordOf = (body: unknown): string | null => {
  const p = (body as { password?: unknown } | null)?.password
  return typeof p === 'string' ? p : null
}
/** Opens a session: the cookie in Set-Cookie, the page token in the body (the page stores it; it is never in a cookie). */
const signIn = async (pool: Pool, reply: FastifyReply) => {
  const s = await openSession(pool)
  const must = (await pool.query<{ must_change: boolean }>('select must_change from login where user_id = $1', [USER])).rows[0]?.must_change === true
  return reply.header('set-cookie', `${COOKIE}=${s.cookie}; ${FLAGS}; Max-Age=${MAX_AGE}`).code(200).send({ pageToken: s.pageToken, ...(must ? { mustChange: true } : {}) })
}

/**
 * Is this request one the login guards? Everything under /api but the login routes. Both the matched route and the raw path count:
 * an unknown /api path (no route, a 404 to be) is a 401, and so is one a future catch-all route (the web files) would match.
 */
function guarded(req: FastifyRequest): boolean {
  const route = req.routeOptions.url
  if (route !== undefined && OPEN_ROUTES.has(route)) return false
  return route?.startsWith('/api') === true || req.url.split('?')[0].startsWith('/api')
}

/** The login routes, and the hook that refuses every other /api request without a valid session cookie and its page token. */
export function registerAuth(app: FastifyInstance, pool: Pool, gate: LoginGate = new LoginGate(), opts: AuthOptions = {}): void {
  app.decorateRequest('magiSession', null)
  app.addHook('onRequest', async (req, reply) => {
    if (!guarded(req)) return
    const session = await validSession(pool, req)
    if (!session) return reply.code(401).send({ error: 'login required' })
    req.magiSession = session.key
    // Spec 2026-12-19-initial-password: until the initial password is changed, only the change, the sign-out and the session read.
    if (session.mustChange && !MUST_CHANGE_ROUTES.has(`${req.method} ${req.routeOptions.url}`)) return reply.code(403).send(MUST_CHANGE)
  })
  let setupToken = opts.setupToken
  const ops = opts.ops ?? noOps
  /** No password row and no token held: a new token (when MAGI can make one). Returns true when it made one. */
  const mintIfNone = (setup: boolean): boolean => {
    if (setup || setupToken || !opts.newSetupToken) return false
    setupToken = opts.newSetupToken()
    return true
  }

  app.get('/api/login/state', async (req) => {
    const setup = ((await pool.query('select 1 from login where user_id = $1', [USER])).rowCount ?? 0) > 0
    // The page asks for the token only when the state says so: a row gone meanwhile gets its token here too.
    mintIfNone(setup)
    const session = await validSession(pool, req)
    return { setup, loggedIn: session !== null, ...(session?.mustChange ? { mustChange: true } : {}), ...(!setup && setupToken ? { setupToken: true } : {}) }
  })

  app.post<{ Body: unknown }>('/api/login/setup', async (req, reply) => {
    // S-53: after a database reset, whoever reached this route first (a Magus on the same network) would set the password: the setup
    // needs the token the server wrote to a 600 file in its data folder and printed in its log.
    if (!setupToken && opts.newSetupToken) {
      const setup = ((await pool.query('select 1 from login where user_id = $1', [USER])).rowCount ?? 0) > 0
      if (setup) return reply.code(409).send({ error: 'a password is already set' })
      mintIfNone(false)
    }
    if (setupToken) {
      const given = (req.body as { setupToken?: unknown } | null)?.setupToken
      const want = Buffer.from(setupToken.token)
      const ok = typeof given === 'string' && Buffer.byteLength(given) === want.length && timingSafeEqual(Buffer.from(given), want)
      if (!ok) {
        await ops.record({ kind: 'login', outcome: 'failed', title: 'First setup refused: wrong setup token', by: req.ip })
        return reply.code(403).send({ error: 'expected { password, setupToken }: the setup token is in the server log and in the setup-token file of its data folder' })
      }
    }
    const password = passwordOf(req.body)
    if (password === null || password.length < MIN_PASSWORD || password.length > MAX_PASSWORD)
      return reply.code(400).send({ error: `expected { password }, at least ${MIN_PASSWORD} characters` })
    const salt = randomBytes(16)
    const hashed = await gate.run(() => hashOf(password, salt), () => null)
    if (!hashed) return reply.code(429).send(BUSY)
    const hash = hashed.value
    // Only while no password exists: the primary key decides between two setups at once.
    const r = await pool.query('insert into login (user_id, hash, salt) values ($1, $2, $3) on conflict (user_id) do nothing', [USER, PREFIX + hash.toString('hex'), salt.toString('hex')])
    if (!r.rowCount) return reply.code(409).send({ error: 'a password is already set' })
    // Used once: the file goes, and the route takes no token any more (a password now exists).
    setupToken?.done()
    setupToken = undefined
    await ops.record({ kind: 'login', outcome: 'ok', title: 'First setup: password set', by: 'user' })
    return signIn(pool, reply)
  })

  app.post<{ Body: unknown }>('/api/login', async (req, reply) => {
    const row = (await pool.query<{ hash: string; salt: string }>('select hash, salt from login where user_id = $1', [USER])).rows[0]
    if (!row) return reply.code(409).send({ error: 'no password set yet' })
    const password = passwordOf(req.body)
    const { hash: stored, log2 } = storedHash(row.hash)
    // Hashed even when the body is wrong, so a refusal takes the same time.
    const usable = password !== null && password.length <= MAX_PASSWORD
    const checked = await gate.run(
      async () => {
        const given = await hashOf(usable ? password : '', Buffer.from(row.salt, 'hex'), log2)
        return usable && given.length === stored.length && timingSafeEqual(given, stored)
      },
      (same) => !same,
    )
    if (!checked) return reply.code(429).send(BUSY)
    if (!checked.value) {
      await ops.record({ kind: 'login', outcome: 'failed', title: 'Failed login', by: req.ip, details: [['Method', 'password']] })
      return reply.code(401).send({ error: 'wrong password' })
    }
    await ops.record({ kind: 'login', outcome: 'ok', title: 'Logged in', by: 'user', details: [['Method', 'password']] })
    return signIn(pool, reply)
  })

  // The Profile page: what the login stores, read only. The sign-in method, this session's start and end, and how many sessions are
  // live. Never an id, a token or a hash.
  app.get('/api/login/session', async (req) => {
    const r = await pool.query<{ created_at: Date; expires_at: Date; n: number }>(
      "select created_at, expires_at, (select count(*)::int from login_sessions where expires_at > now()) as n from login_sessions where id = $1",
      [req.magiSession],
    )
    const row = r.rows[0]
    const login = (await pool.query<{ display_name: string; language: string; must_change: boolean }>('select display_name, language, must_change from login where user_id = $1', [USER])).rows[0]
    const name = login?.display_name ?? ''
    const language = login?.language ?? 'en'
    return { method: 'password', displayName: name, language, mustChange: login?.must_change === true, signedInAt: row?.created_at.toISOString() ?? null, expiresAt: row?.expires_at.toISOString() ?? null, sessions: row?.n ?? 0 }
  })

  // Spec 2026-12-18-profile-and-info: the display name, shown on Profile and in the sidebar. Never used to sign in.
  app.put<{ Body: unknown }>('/api/login/name', async (req, reply) => {
    const raw = (req.body as { name?: unknown } | null)?.name
    const name = typeof raw === 'string' ? raw.trim() : null
    // eslint-disable-next-line no-control-regex
    if (name === null || name.length > MAX_NAME || /[\u0000-\u001f\u007f-\u009f]/.test(name))
      return reply.code(400).send({ error: `expected { name }: at most ${MAX_NAME} characters, no control characters` })
    await pool.query('update login set display_name = $2 where user_id = $1', [USER, name])
    await ops.record({ kind: 'login', outcome: 'ok', title: 'Display name changed', by: 'user' })
    return reply.code(204).send()
  })

  // Spec 2026-12-19-languages: the UI language, saved with the user.
  app.put<{ Body: unknown }>('/api/login/language', async (req, reply) => {
    const raw = (req.body as { language?: unknown } | null)?.language
    if (typeof raw !== 'string' || !(LANGUAGES as readonly string[]).includes(raw))
      return reply.code(400).send({ error: `expected { language }: one of ${LANGUAGES.join(', ')}` })
    await pool.query('update login set language = $2 where user_id = $1', [USER, raw])
    await ops.record({ kind: 'login', outcome: 'ok', title: 'Language changed', by: 'user', details: [['Language', raw]] })
    return reply.code(204).send()
  })

  // Spec 2026-12-18-profile-and-info: a password change. The current password is checked under the login's throttle; the new one is
  // hashed with a new salt; every other session ends (their event streams too), this one stays.
  app.post<{ Body: unknown }>('/api/login/password', async (req, reply) => {
    const body = req.body as { current?: unknown; password?: unknown } | null
    const current = typeof body?.current === 'string' ? body.current : null
    const next = typeof body?.password === 'string' ? body.password : null
    if (current === null || next === null || next.length < MIN_PASSWORD || next.length > MAX_PASSWORD)
      return reply.code(400).send({ error: `expected { current, password }: the new password has at least ${MIN_PASSWORD} characters` })
    const row = (await pool.query<{ hash: string; salt: string; must_change: boolean }>('select hash, salt, must_change from login where user_id = $1', [USER])).rows[0]
    if (!row) return reply.code(409).send({ error: 'no password set yet' })
    // The initial password is in docker/.env: keeping it would make the change a formality.
    if (row.must_change && next === current) return reply.code(400).send({ error: 'the new password must differ from the initial one' })
    const { hash: stored, log2 } = storedHash(row.hash)
    const usable = current.length <= MAX_PASSWORD
    const checked = await gate.run(
      async () => {
        const given = await hashOf(usable ? current : '', Buffer.from(row.salt, 'hex'), log2)
        return usable && given.length === stored.length && timingSafeEqual(given, stored)
      },
      (same) => !same,
    )
    if (!checked) return reply.code(429).send(BUSY)
    if (!checked.value) {
      await ops.record({ kind: 'login', outcome: 'failed', title: 'Password change refused: wrong current password', by: req.ip })
      return reply.code(401).send({ error: 'wrong current password' })
    }
    const salt = randomBytes(16)
    const hashed = await gate.run(() => hashOf(next, salt), () => null)
    if (!hashed) return reply.code(429).send(BUSY)
    await pool.query('update login set hash = $2, salt = $3, must_change = false where user_id = $1', [USER, PREFIX + hashed.value.toString('hex'), salt.toString('hex')])
    const ended = await pool.query<{ id: string }>('delete from login_sessions where id <> $1 returning id', [req.magiSession])
    for (const r of ended.rows) opts.loggedOut?.(r.id)
    await ops.record({ kind: 'login', outcome: 'ok', title: 'Password changed', by: 'user', details: [['Other sessions ended', ended.rowCount ?? 0]] })
    return reply.code(204).send()
  })

  // Under /api and not open: the hook has already checked the session and its page token. Deleting the row ends both.
  app.post('/api/logout', async (req, reply) => {
    const raw = cookieValue(req)
    if (raw) {
      await pool.query('delete from login_sessions where id = $1', [sessionKey(raw)])
      opts.loggedOut?.(sessionKey(raw))
    }
    await ops.record({ kind: 'login', outcome: 'ok', title: 'Logged out', by: 'user' })
    return reply.header('set-cookie', `${COOKIE}=; ${FLAGS}; Max-Age=0`).code(204).send()
  })
}
