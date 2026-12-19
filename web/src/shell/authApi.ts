// The API login against the MAGI server (server/src/auth.ts). The session is an HttpOnly cookie: the page never sees its value.
// Every call to /api goes through apiFetch, so a 401 anywhere (session expired, signed out elsewhere) brings the login page back.
//
// The cookie also reaches the service ports (cookies are not port-scoped), so the session is bound to MAGI's own origin by a second
// secret, the page token (spec 2026-12-04 §6b): login returns it, the page keeps it in localStorage (separate per origin, port
// included: a service page cannot read it) and sends it as X-Magi-Session on every call. The event stream, which cannot set a header,
// sends it as `?session=` (streamUrl). An /api file shown in an <img> or opened from a link goes through apiObjectUrl (a blob: URL).
// Where localStorage is unavailable (private mode, blocked site data) the token lives in memory only: the user logs in each time.

import { t } from '../i18n/index.ts'

/** The server's minimum password length (server/src/auth.ts MIN_PASSWORD). */
export const MIN_PASSWORD = 12

/**
 * What App shows: nothing yet, the first-start page, the sign-in page, the app, or "server unreachable". `change`: signed in with the
 * password from MAGI_INITIAL_PASSWORD (spec 2026-12-19-initial-password): only the "Choose your password" page until it is changed.
 */
export type AuthState = 'unknown' | 'setup' | 'login' | 'app' | 'change' | 'down'

const TOKEN_KEY = 'magi.pageToken'
const HEADER = 'X-Magi-Session'
/** The token in memory: the copy localStorage could not keep, or the last one read. */
let memory: string | null = null

/** The page token, or null (then the server refuses every /api call and the login screen shows). */
export function pageToken(): string | null {
  try {
    const v = localStorage.getItem(TOKEN_KEY)
    if (v !== null) return v
  } catch {
    // localStorage unavailable: the memory copy only
  }
  return memory
}
function keepToken(v: string | null): void {
  memory = v
  try {
    if (v === null) localStorage.removeItem(TOKEN_KEY)
    else localStorage.setItem(TOKEN_KEY, v)
  } catch {
    // localStorage unavailable: kept in memory for this page only
  }
}
/** The request's headers plus X-Magi-Session when a token is held; the caller's own headers are kept. */
function withToken(init?: RequestInit): RequestInit {
  const headers = new Headers(init?.headers)
  const t = pageToken()
  if (t !== null) headers.set(HEADER, t)
  return { ...init, headers, credentials: 'same-origin' }
}

let state: AuthState = 'unknown'
/** S-53: the server asks for its one-time setup token with the first password (`/api/login/state` says setupToken: true). */
let needsToken = false
export const setupNeedsToken = () => needsToken
const listeners = new Set<() => void>()
function set(next: AuthState) {
  // Leaving the app for a login page: the token is no longer good (refused, expired or signed out).
  if (next === 'login' || next === 'setup') keepToken(null)
  if (next === state) return
  state = next
  for (const fn of listeners) fn()
}

export const authState = (): AuthState => state
/** For useSyncExternalStore. */
export function subscribeAuth(fn: () => void): () => void {
  listeners.add(fn)
  return () => void listeners.delete(fn)
}

/** fetch for the MAGI API: sends the session cookie (same origin) and the page token, and turns a 401 into the login page. */
export async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  const sent = pageToken()
  const res = await fetch(input, withToken(init))
  // The server refuses everything but the password change until the initial password is changed (spec 2026-12-19-initial-password).
  if (res.status === 403 && state === 'app' && ((await res.clone().json().catch(() => null)) as { mustChange?: unknown } | null)?.mustChange === true) set('change')
  // Only a 401 for the token stored now signs out: one sent before another tab signed in (W-06) would sign every tab out.
  if (res.status === 401 && state !== 'setup' && pageToken() === sent) set('login')
  return res
}

/** Ends this session on the server (POST /api/logout), then the login page; null when done, else why not (still signed in). */
export async function signOut(): Promise<string | null> {
  let res: Response
  try {
    res = await apiFetch('/api/logout', { method: 'POST' })
  } catch {
    return t('shell.auth.unreachable')
  }
  // 401: the session had already ended; apiFetch shows the login page.
  if (!res.ok && res.status !== 401) return ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${res.status}`
  set('login')
  return null
}

/** A MAGI API path (the ticket attachment proxy): it needs the page token header, which an <img src> or <a href> cannot send. */
export const isApi = (href: string) => href.startsWith('/api/')

/** The event stream's URL: an EventSource cannot set a header, so the page token goes as the `session` query value. */
export function streamUrl(path: string): string {
  const t = pageToken()
  return t === null ? path : `${path}${path.includes('?') ? '&' : '?'}session=${encodeURIComponent(t)}`
}

/**
 * An /api file (a ticket attachment) as a blob: URL, fetched with the page token; null when refused or unreachable. An <img src> or
 * <a href> cannot send the header. The caller revokes the URL when done.
 */
export async function apiObjectUrl(path: string): Promise<string | null> {
  try {
    const res = await apiFetch(path)
    return res.ok ? URL.createObjectURL(await res.blob()) : null
  } catch {
    return null
  }
}

/** Asks the server whether a password exists and whether this browser is signed in. */
export async function refreshAuth(): Promise<void> {
  try {
    const res = await fetch('/api/login/state', withToken())
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const s = (await res.json()) as { setup: boolean; loggedIn: boolean; setupToken?: boolean; mustChange?: boolean }
    needsToken = s.setupToken === true
    // Without a token the app could not make a single call: the login screen, whatever the cookie says.
    set(!s.setup ? 'setup' : s.loggedIn && pageToken() !== null ? (s.mustChange === true ? 'change' : 'app') : 'login')
  } catch {
    set('down')
  }
}

/** Posts the password; null on success (the app opens), else the message to show. */
async function send(path: string, password: string, setupToken?: string): Promise<string | null> {
  let res: Response
  const body = setupToken === undefined ? { password } : { password, setupToken }
  try {
    res = await fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  } catch {
    return t('shell.auth.unreachable')
  }
  if (res.ok) {
    const body = (await res.json().catch(() => null)) as { pageToken?: unknown; mustChange?: unknown } | null
    const token = body?.pageToken
    if (typeof token !== 'string' || token === '') return t('shell.auth.noToken')
    keepToken(token)
    set(body?.mustChange === true ? 'change' : 'app')
    return null
  }
  // 409: the password was set meanwhile (setup) or is gone (sign-in): ask the server again which page applies.
  if (res.status === 409) void refreshAuth()
  return ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${res.status}`
}

/** First start: sets the password (12 characters at least) and signs this browser in; `setupToken` (S-53) as pasted, trimmed. */
export const setupPassword = (password: string, setupToken?: string) => send('/api/login/setup', password, setupToken?.trim())
export const signIn = (password: string) => send('/api/login', password)
