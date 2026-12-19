// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { choosePassword } from '../src/settings/profileApi.ts'
import { apiFetch, apiObjectUrl, authState, pageToken, refreshAuth, setupNeedsToken, setupPassword, signIn, signOut, streamUrl } from '../src/shell/authApi.ts'

/** A localStorage for Node (none by default): a Map, or one that throws on every access (private mode, blocked site data). */
function stubStorage(mode: 'ok' | 'throws' = 'ok'): Map<string, string> {
  const m = new Map<string, string>()
  const fail = () => {
    throw new DOMException('denied', 'SecurityError')
  }
  const storage = {
    getItem: (k: string) => (mode === 'throws' ? fail() : (m.get(k) ?? null)),
    setItem: (k: string, v: string) => (mode === 'throws' ? fail() : void m.set(k, String(v))),
    removeItem: (k: string) => (mode === 'throws' ? fail() : void m.delete(k)),
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => (mode === 'throws' ? fail() : storage) })
  return m
}
const TOKEN = 'a'.repeat(64)
const headerOf = (c: Call) => new Headers(c.init?.headers).get('x-magi-session')
stubStorage()

type Call = { url: string; init?: RequestInit }
/** Replaces fetch with one that answers `answer(url)`, recording every call. */
function stubFetch(answer: (url: string, init?: RequestInit) => Response): Call[] {
  const calls: Call[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    return answer(url, init)
  }) as typeof fetch
  return calls
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

test('401 shows the login page', async () => {
  stubFetch(() => json(200, { pageToken: TOKEN }))
  await signIn('the right one!')
  stubFetch(() => json(200, { setup: true, loggedIn: true }))
  await refreshAuth()
  assert.equal(authState(), 'app')
  // Any API call the server refuses with 401 (the session expired, or was logged out elsewhere) brings the login page back.
  const calls = stubFetch(() => json(401, { error: 'login required' }))
  const res = await apiFetch('/api/conversations')
  assert.equal(res.status, 401)
  assert.equal(authState(), 'login')
  assert.equal(calls[0].init?.credentials, 'same-origin')
})

test('no password yet shows the setup page; a password and a session show the app', async () => {
  stubFetch(() => json(200, { setup: false, loggedIn: false }))
  await refreshAuth()
  assert.equal(authState(), 'setup')
  stubFetch(() => json(200, { setup: true, loggedIn: false }))
  await refreshAuth()
  assert.equal(authState(), 'login')
  stubFetch(() => { throw new TypeError('fetch failed') })
  await refreshAuth()
  assert.equal(authState(), 'down')
})

test('setup and sign-in post the password and open the app; a refusal keeps the page with the server message', async () => {
  let calls = stubFetch(() => json(200, { pageToken: TOKEN }))
  assert.equal(await setupPassword('twelve chars!'), null)
  assert.equal(authState(), 'app')
  assert.deepEqual([calls[0].url, calls[0].init?.method, JSON.parse(String(calls[0].init?.body))], ['/api/login/setup', 'POST', { password: 'twelve chars!' }])
  assert.equal(calls[0].init?.credentials, 'same-origin')

  stubFetch(() => json(200, { setup: true, loggedIn: false }))
  await refreshAuth()
  calls = stubFetch(() => json(401, { error: 'wrong password' }))
  assert.equal(await signIn('nope nope nope'), 'wrong password')
  assert.equal(authState(), 'login')
  assert.equal(calls[0].url, '/api/login')
  stubFetch(() => json(200, { pageToken: TOKEN }))
  assert.equal(await signIn('the right one!'), null)
  assert.equal(authState(), 'app')
})

// Spec 2026-12-04 §6b: the cookie also reaches the service ports, so every /api call carries the page token too.
test('sign-in stores the page token in localStorage; every API call sends it as X-Magi-Session', async () => {
  const store = stubStorage()
  stubFetch(() => json(200, { pageToken: TOKEN }))
  assert.equal(await signIn('the right one!'), null)
  assert.equal(pageToken(), TOKEN)
  assert.deepEqual([...store.values()], [TOKEN])
  const calls = stubFetch(() => json(200, { setup: true, loggedIn: true }))
  await refreshAuth()
  await apiFetch('/api/conversations')
  await apiFetch('/api/conversations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  await apiFetch('/api/mcps', { headers: new Headers({ accept: 'application/json' }) })
  assert.deepEqual(calls.map(headerOf), [TOKEN, TOKEN, TOKEN, TOKEN])
  // The caller's own headers are kept.
  assert.equal(new Headers(calls[2].init?.headers).get('content-type'), 'application/json')
  assert.equal(new Headers(calls[3].init?.headers).get('accept'), 'application/json')
  assert.equal(authState(), 'app')
})

test('setup stores the page token too', async () => {
  const store = stubStorage()
  stubFetch(() => json(200, { pageToken: 'b'.repeat(64) }))
  assert.equal(await setupPassword('twelve chars!'), null)
  assert.equal(pageToken(), 'b'.repeat(64))
  assert.deepEqual([...store.values()], ['b'.repeat(64)])
})

test('a 401 clears the page token and shows the login screen', async () => {
  const store = stubStorage()
  stubFetch(() => json(200, { pageToken: TOKEN }))
  await signIn('the right one!')
  assert.equal(authState(), 'app')
  stubFetch(() => json(401, { error: 'login required' }))
  await apiFetch('/api/conversations')
  assert.equal(authState(), 'login')
  assert.equal(pageToken(), null)
  assert.equal(store.size, 0)
  // With no token the next call sends no header (the server refuses it: the login screen stays).
  const calls = stubFetch(() => json(401, { error: 'login required' }))
  await apiFetch('/api/conversations')
  assert.equal(headerOf(calls[0]), null)
})

test('no page token → the login screen, even if the cookie is still valid', async () => {
  stubStorage()
  // The server answers loggedIn:false without the header; the page does not even ask for the app without a token.
  stubFetch(() => json(200, { setup: true, loggedIn: true }))
  await refreshAuth()
  assert.equal(authState(), 'login')
})

test('localStorage unavailable: the token lives in memory for this page only (the user logs in each time)', async () => {
  stubStorage('throws')
  stubFetch(() => json(200, { pageToken: TOKEN }))
  assert.equal(await signIn('the right one!'), null)
  assert.equal(authState(), 'app')
  assert.equal(pageToken(), TOKEN)
  const calls = stubFetch(() => json(200, []))
  await apiFetch('/api/conversations')
  assert.equal(headerOf(calls[0]), TOKEN)
  stubFetch(() => json(401, { error: 'login required' }))
  await apiFetch('/api/conversations')
  assert.equal(pageToken(), null)
  stubStorage()
})

test('the event stream URL carries the token as ?session=; an API file becomes a blob: URL fetched with the header', async () => {
  stubStorage()
  stubFetch(() => json(200, { pageToken: TOKEN }))
  await signIn('the right one!')
  assert.equal(streamUrl('/api/conversations/c1/events'), `/api/conversations/c1/events?session=${TOKEN}`)
  const calls = stubFetch(() => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } }))
  const url = await apiObjectUrl('/api/tickets/linear/K-1/files/9')
  assert.match(String(url), /^blob:/)
  assert.equal(calls[0].url, '/api/tickets/linear/K-1/files/9')
  assert.equal(headerOf(calls[0]), TOKEN)
  URL.revokeObjectURL(String(url))
  stubFetch(() => json(404, { error: 'not found' }))
  assert.equal(await apiObjectUrl('/api/tickets/linear/K-1/files/10'), null)
})

// W-06: a 401 for a request sent before another tab signed in carries the old token: it must not sign every tab out.
test('a stale 401 (sent with an older token) keeps the token another tab stored meanwhile', async () => {
  const store = stubStorage()
  stubFetch(() => json(200, { pageToken: TOKEN }))
  await signIn('the right one!')
  const NEW = 'c'.repeat(64)
  stubFetch(() => {
    store.set('magi.pageToken', NEW) // another tab signed in while this request was in flight
    return json(401, { error: 'login required' })
  })
  await apiFetch('/api/conversations')
  assert.equal(pageToken(), NEW)
  assert.equal(authState(), 'app')
  // A 401 sent with the token now stored still signs out.
  stubFetch(() => json(401, { error: 'login required' }))
  await apiFetch('/api/conversations')
  assert.equal(pageToken(), null)
  assert.equal(authState(), 'login')
})

// W-05: Sign out ends the session on the server (POST /api/logout, with the page token), then shows the login page.
test('sign out posts /api/logout with the token, clears it and shows the login page', async () => {
  stubStorage()
  stubFetch(() => json(200, { pageToken: TOKEN }))
  await signIn('the right one!')
  let calls = stubFetch(() => { throw new TypeError('fetch failed') })
  assert.equal(await signOut(), 'MAGI server is unreachable')
  assert.equal(authState(), 'app', 'not signed out: the server never heard it')
  calls = stubFetch(() => new Response(null, { status: 204 }))
  assert.equal(await signOut(), null)
  assert.deepEqual([calls[0].url, calls[0].init?.method, headerOf(calls[0])], ['/api/logout', 'POST', TOKEN])
  assert.equal(authState(), 'login')
  assert.equal(pageToken(), null)
})

/** The src/href values on native elements in one line; a <Component>'s own props are skipped (W-08: not the whole line). */
function nativeAttrs(line: string): string[] {
  return [...line.matchAll(/\b(?:src|href)=(\{[^\n]*|"[^"]*"|'[^']*')/g)]
    .filter((m) => {
      const tag = [...line.slice(0, m.index).matchAll(/<([A-Za-z][\w.]*)/g)].at(-1)?.[1]
      return !tag || !/^[A-Z]/.test(tag)
    })
    .map((m) => m[1])
}

test('the src/href scan skips only a component\'s own props, not a native link on the same line (W-08)', () => {
  assert.deepEqual(nativeAttrs('<Foo bar={1} /> <a href="/api/x">x</a>'), ['"/api/x"'])
  assert.deepEqual(nativeAttrs('<ApiLink href={x} name="n">'), [])
  assert.deepEqual(nativeAttrs('<img src={u} />'), ['{u} />'])
  assert.deepEqual(nativeAttrs('  href={z}'), ['{z}'])
})

/** Every .ts/.tsx file of the app (the prototype excluded). */
function appFiles(): { src: string; files: string[] } {
  const src = new URL('../src/', import.meta.url).pathname
  const files: string[] = []
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n)
      if (statSync(p).isDirectory()) n !== 'prototype' && walk(p)
      else if (/\.tsx?$/.test(n)) files.push(p)
    }
  }
  walk(src)
  return { src, files }
}

test('the event stream and API files go through the token helpers: every EventSource uses streamUrl, no /api URL in a src or href', () => {
  const { src, files } = appFiles()
  const lines = files.flatMap((f) => readFileSync(f, 'utf8').split('\n').map((line, i) => ({ line, at: `${f.slice(src.length)}:${i + 1}` })))
  const es = lines.filter(({ line }) => /new EventSource\(/.test(line))
  assert.ok(es.length > 0)
  assert.deepEqual(es.filter(({ line }) => !/new EventSource\(streamUrl\(/.test(line)).map((b) => `${b.at}: ${b.line.trim()}`), [])
  // An <img src> or <a href> cannot send the header: /api files are shown through apiObjectUrl (blob: URLs) instead (ApiLink,
  // MdImage). Every src/href on a native element (not a <Component>) must be a value known never to be an /api path; a new one
  // fails here until it is checked and listed (review I1: TicketPanel's attachment list linked /api/tickets/... directly).
  const KNOWN = [
    'magi/Markdown.tsx: url', // a blob: URL from apiObjectUrl, or a blob: preview
    'shell/ApiLink.tsx: href', // ApiLink's non-/api branch only
    'magi/AttachmentPreview.tsx: a.url', // a blob: URL of a picked file
    'tickets/TicketPanel.tsx: t.url', // the ticket's page on the tracker (never proxied)
    'tickets/TicketPanel.tsx: `#/', // in-app routes
    'tickets/TicketsPage.tsx: `#/',
    'tickets/TicketPanel.tsx: openHref(', // the home with ?c=<a Conversation of this Ticket> (spec 2026-12-08)
    'App.tsx: `#/', // the linked Ticket's panel, an in-app route
    'App.tsx: live.ticket.url', // the linked Ticket's page on the tracker (spec 2026-12-08), never proxied
    'shell/AppShell.tsx: href(', // in-app routes
    'shell/AppShell.tsx: LOGO', // the logo, a static file under /brand (spec 2026-12-18-profile-and-info)
    'settings/InfoPage.tsx: LOGO', // the same logo
  ]
  const attrs = lines.flatMap(({ line, at }) => {
    // A component's prop is not a request the browser makes: nativeAttrs skips those, and only those.
    const file = at.replace(/:\d+$/, '')
    return nativeAttrs(line).map((v) => ({ at, file, v }))
  })
  assert.ok(attrs.length > 5)
  const unknown = attrs.filter(({ file, v }) => {
    if (/^["']/.test(v)) return /^["']\/api/.test(v)
    const expr = v.slice(1)
    return !KNOWN.some((k) => {
      const [f, e] = k.split(': ')
      return f === file && (e.endsWith('(') || e.startsWith('`') ? expr.startsWith(e) : expr.startsWith(`${e}}`))
    })
  })
  assert.deepEqual(unknown.map((b) => `${b.at}: ${b.v}`), [])
})

test('every fetch to the MAGI API goes through apiFetch (cookie sent, 401 seen)', () => {
  const src = new URL('../src/', import.meta.url).pathname
  const files: string[] = []
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n)
      if (statSync(p).isDirectory()) n !== 'prototype' && walk(p)
      else if (/\.tsx?$/.test(n)) files.push(p)
    }
  }
  walk(src)
  const bare = files.flatMap((f) =>
    readFileSync(f, 'utf8')
      .split('\n')
      .map((line, i) => ({ line, at: `${f.slice(src.length)}:${i + 1}` }))
      // A bare fetch( (not apiFetch, not the wrapper itself) is allowed only for a blob: object URL of the composer.
      .filter(({ line, at }) => /(^|[^\w.])fetch\(/.test(line) && !/fetch\(f\.url\)/.test(line) && !at.startsWith('shell/authApi.ts')),
  )
  assert.deepEqual(bare.map((b) => `${b.at}: ${b.line.trim()}`), [])
  assert.ok(files.some((f) => f.endsWith('magi/live/useMagi.ts')))
})

// S-53: while no password exists the server asks for its one-time setup token with the first password.
test('first setup sends the setup token with the password; the state says when it is needed', async () => {
  stubStorage()
  stubFetch(() => json(200, { setup: false, loggedIn: false, setupToken: true }))
  await refreshAuth()
  assert.equal(authState(), 'setup')
  assert.equal(setupNeedsToken(), true)
  const calls = stubFetch(() => json(200, { pageToken: TOKEN }))
  assert.equal(await setupPassword('twelve chars!', '  abc123\n'), null)
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { password: 'twelve chars!', setupToken: 'abc123' })
  stubFetch(() => json(200, { setup: false, loggedIn: false }))
  await refreshAuth()
  assert.equal(setupNeedsToken(), false)
})

// Spec 2026-12-19-initial-password: a password set from MAGI_INITIAL_PASSWORD must be changed before anything else.
test('must change: sign-in, setup and a reload that report it show only the "Choose your password" page', async () => {
  stubStorage()
  stubFetch(() => json(200, { pageToken: TOKEN, mustChange: true }))
  assert.equal(await signIn('the initial one'), null)
  assert.equal(authState(), 'change')
  assert.equal(pageToken(), TOKEN, 'the session is kept: the change needs it')
  stubFetch(() => json(200, { setup: true, loggedIn: false }))
  await refreshAuth()
  assert.equal(authState(), 'login')
  // A reload while signed in with the initial password (the token is still in localStorage).
  stubFetch(() => json(200, { pageToken: TOKEN, mustChange: true }))
  await signIn('the initial one')
  stubFetch(() => json(200, { setup: true, loggedIn: true, mustChange: true }))
  await refreshAuth()
  assert.equal(authState(), 'change')
  // A normal sign-in carries no mark.
  stubFetch(() => json(200, { pageToken: TOKEN }))
  await signIn('the right one!')
  assert.equal(authState(), 'app')
})

test('must change: any call the server answers 403 { mustChange } brings the page back; another 403 does not', async () => {
  stubStorage()
  stubFetch(() => json(200, { pageToken: TOKEN }))
  await signIn('the right one!')
  stubFetch(() => json(403, { error: 'nope' }))
  await apiFetch('/api/conversations')
  assert.equal(authState(), 'app')
  stubFetch(() => json(403, { error: 'password must be changed first', mustChange: true }))
  await apiFetch('/api/conversations')
  assert.equal(authState(), 'change')
})

test('must change: the change posts current and new, checks them first, then opens the app; a refusal keeps the page', async () => {
  stubStorage()
  stubFetch(() => json(200, { pageToken: TOKEN, mustChange: true }))
  await signIn('the initial one')
  assert.equal(await choosePassword('the initial one', 'short', 'short'), 'The new password needs at least 12 characters.')
  assert.equal(await choosePassword('the initial one', 'a brand new passphrase', 'another one entirely'), 'The two new passwords differ.')
  assert.equal(authState(), 'change')
  let calls = stubFetch(() => json(400, { error: 'the new password must differ from the initial one' }))
  assert.equal(await choosePassword('the initial one', 'the initial one', 'the initial one'), 'the new password must differ from the initial one')
  assert.equal(authState(), 'change')
  assert.equal(calls.length, 1)
  calls = stubFetch((url) => (url === '/api/login/password' ? new Response(null, { status: 204 }) : json(200, { setup: true, loggedIn: true })))
  assert.equal(await choosePassword('the initial one', 'a brand new passphrase', 'a brand new passphrase'), null)
  assert.deepEqual([calls[0].url, calls[0].init?.method, JSON.parse(String(calls[0].init?.body)), headerOf(calls[0])], ['/api/login/password', 'POST', { current: 'the initial one', password: 'a brand new passphrase' }, TOKEN])
  assert.equal(authState(), 'app')
})
