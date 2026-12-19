// Run with: node --test web/test/*.test.ts
// The Info and Profile pages show only what the server says (GET /api/info, GET /api/login/session); Connectors' Test says when it passed.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dateTime, getInfo, infoRows, uptimeText } from '../src/settings/infoApi.ts'
import { getSession, sessionRows } from '../src/settings/profileApi.ts'
import { testedText } from '../src/settings/connectorTest.ts'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
function stubFetch(answer: (url: string) => Response): string[] {
  const urls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input))
    return answer(String(input))
  }) as typeof fetch
  return urls
}

const info = { startedAt: new Date(2026, 11, 7, 9, 5).toISOString(), uptimeSeconds: 3 * 3600 + 7 * 60 + 2, project: { name: 'demo' }, database: true }

test('Info reads GET /api/info; a refusal or no server is said', async () => {
  const urls = stubFetch(() => json(200, info))
  assert.deepEqual(await getInfo(), { info })
  assert.deepEqual(urls, ['/api/info'])
  stubFetch(() => json(500, { error: 'boom' }))
  assert.deepEqual(await getInfo(), { error: 'boom' })
  stubFetch(() => {
    throw new TypeError('fetch failed')
  })
  assert.deepEqual(await getInfo(), { error: 'the MAGI server is unreachable' })
})

test('Info rows: the version, the server answering with its uptime and start, the database, the open Project, the web build; nothing made up', () => {
  assert.deepEqual(infoRows({ info }, 'production', '0.1.0-beta'), [
    ['Version', '0.1.0-beta'],
    ['Server', 'answering · up 3 h 7 min'],
    ['Started', '2026-12-07 09:05'],
    ['Database', 'answering'],
    ['Project', 'demo'],
    ['Web build', 'production'],
  ])
  assert.deepEqual(infoRows({ info: { ...info, database: false, project: null } }, 'development', '0.1.0-beta').slice(3, 5), [
    ['Database', 'not answering'],
    ['Project', 'none'],
  ])
  // No answer: only what the page itself knows.
  assert.deepEqual(infoRows({ error: 'the MAGI server is unreachable' }, 'production', '0.1.0-beta'), [
    ['Version', '0.1.0-beta'],
    ['Server', 'not answering: the MAGI server is unreachable'],
    ['Web build', 'production'],
  ])
})

test('uptime reads in seconds, minutes, hours, days', () => {
  assert.equal(uptimeText(42), '42 s')
  assert.equal(uptimeText(60), '1 min')
  assert.equal(uptimeText(3599), '59 min')
  assert.equal(uptimeText(3600), '1 h 0 min')
  assert.equal(uptimeText(2 * 86400 + 5 * 3600 + 59), '2 d 5 h')
  assert.equal(dateTime(new Date(2026, 0, 2, 3, 4).toISOString()), '2026-01-02 03:04')
})

test('Profile reads GET /api/login/session; its rows are what the login stores', async () => {
  const s = { method: 'password', signedInAt: new Date(2026, 11, 7, 8, 0).toISOString(), expiresAt: new Date(2027, 0, 6, 8, 0).toISOString(), sessions: 2 }
  const urls = stubFetch(() => json(200, s))
  assert.deepEqual(await getSession(), { session: s })
  assert.deepEqual(urls, ['/api/login/session'])
  stubFetch(() => json(401, { error: 'login required' }))
  assert.deepEqual(await getSession(), { error: 'login required' })
  assert.deepEqual(sessionRows(s), [
    ['Sign-in', 'Password (MAGI has one user)'],
    ['Signed in', '2026-12-07 08:00'],
    ['Session ends', '2027-01-06 08:00'],
    ['Live sessions', '2'],
  ])
  assert.deepEqual(sessionRows({ ...s, signedInAt: null, expiresAt: null, sessions: 1 }).slice(1), [
    ['Signed in', 'unknown'],
    ['Session ends', 'unknown'],
    ['Live sessions', '1'],
  ])
})

test('Connectors: a passed Test says so with the local time', () => {
  assert.equal(testedText(new Date(2026, 11, 7, 16, 20, 59)), 'Connection OK · 16:20')
  assert.equal(testedText(new Date(2026, 11, 7, 9, 5)), 'Connection OK · 09:05')
})

// Spec 2026-12-18-profile-and-info.
test('Profile: the display name is saved with PUT /api/login/name; empty shows "magi"', async () => {
  const { setDisplayName, shownName } = await import('../src/settings/profileApi.ts')
  const calls: Array<{ url: string; method?: string; body?: string }> = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method, body: init?.body as string })
    return new Response(null, { status: 204 })
  }) as typeof fetch
  assert.equal(await setDisplayName('Ada'), null)
  assert.deepEqual(calls, [{ url: '/api/login/name', method: 'PUT', body: JSON.stringify({ name: 'Ada' }) }])
  stubFetch(() => json(400, { error: 'expected { name }: at most 40 characters, no control characters' }))
  assert.equal(await setDisplayName('x'.repeat(41)), 'expected { name }: at most 40 characters, no control characters')
  assert.equal(shownName(''), 'magi')
  assert.equal(shownName('Ada'), 'Ada')
})

test('Profile: a password change checks the two new ones match and are long enough before asking the server', async () => {
  const { changePassword } = await import('../src/settings/profileApi.ts')
  const urls = stubFetch(() => new Response(null, { status: 204 }))
  assert.equal(await changePassword('old one', 'new long passphrase', 'new long passphras'), 'The two new passwords differ.')
  assert.equal(await changePassword('old one', 'short', 'short'), 'The new password needs at least 12 characters.')
  assert.deepEqual(urls, [])
  assert.equal(await changePassword('old one', 'new long passphrase', 'new long passphrase'), null)
  assert.deepEqual(urls, ['/api/login/password'])
  stubFetch(() => json(401, { error: 'wrong current password' }))
  assert.equal(await changePassword('bad', 'new long passphrase', 'new long passphrase'), 'wrong current password')
})

test('Info: one line per Magus and the Synthesizer, from the real Settings > Magi', async () => {
  const { magiRows } = await import('../src/settings/infoApi.ts')
  const m = (agent: string, model: string) => ({ agent, model, role: '', advanced: {} })
  const cfg = { general: '', magi: { melchior: m('claude', 'claude-opus-5-5'), balthasar: m('codex', ''), casper: m('gemini', 'gemini-3-pro') }, synthesizer: null }
  assert.deepEqual(magiRows(cfg as never), [
    ['MELCHIOR', 'claude · claude-opus-5-5'],
    ['BALTHASAR', "codex · the agent's default model"],
    ['CASPER', 'gemini · gemini-3-pro'],
    ['SYNTHESIZER', "claude · claude-opus-5-5 (MELCHIOR's)"],
  ])
  assert.deepEqual(magiRows({ ...cfg, synthesizer: { agent: 'codex', model: 'gpt-5' } } as never).at(-1), ['SYNTHESIZER', 'codex · gpt-5'])
})
