// Run with: node --test web/test/*.test.ts
// Spec 2026-12-19-languages: the language select saves and applies at once; the login page follows the browser; the saved one wins after sign-in.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { getLanguage, setLanguage, t } from '../src/i18n/index.ts'
import { saveLanguage } from '../src/settings/profileApi.ts'
import { syncLanguage } from '../src/shell/language.ts'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
type Call = { url: string; method?: string; body?: string }
function stubFetch(answer: (url: string) => Response): Call[] {
  const calls: Call[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method, body: init?.body as string })
    return answer(String(input))
  }) as typeof fetch
  return calls
}
afterEach(() => setLanguage('en'))

test('the language select: saved with PUT /api/login/language, and applied at once', async () => {
  const calls = stubFetch(() => new Response(null, { status: 204 }))
  assert.equal(getLanguage(), 'en')
  assert.equal(await saveLanguage('fr'), null)
  assert.deepEqual(calls, [{ url: '/api/login/language', method: 'PUT', body: JSON.stringify({ language: 'fr' }) }])
  assert.equal(getLanguage(), 'fr')
  assert.equal(t('common.save'), 'Enregistrer')
})

test('the language select: a refused save changes nothing and says why; an unreachable server too', async () => {
  stubFetch(() => json(400, { error: 'expected { language }: one of en, it, fr, de, es' }))
  assert.equal(await saveLanguage('de'), 'expected { language }: one of en, it, fr, de, es')
  assert.equal(getLanguage(), 'en')
  globalThis.fetch = (async () => {
    throw new TypeError('network')
  }) as typeof fetch
  assert.equal(await saveLanguage('de'), 'the MAGI server is unreachable')
  assert.equal(getLanguage(), 'en')
})

test('login page: the browser language picks among the five, else English', async () => {
  for (const auth of ['login', 'setup', 'down'] as const) {
    await syncLanguage(auth, ['it-IT', 'en'])
    assert.equal(getLanguage(), 'it', auth)
    await syncLanguage(auth, ['pt-BR'])
    assert.equal(getLanguage(), 'en', `${auth}: not one of the five`)
  }
})

test('after sign-in the saved language wins over the browser', async () => {
  const calls = stubFetch(() => json(200, { method: 'password', displayName: '', language: 'es', signedInAt: null, expiresAt: null, sessions: 1 }))
  await syncLanguage('app', ['it'])
  assert.deepEqual(calls.map((c) => c.url), ['/api/login/session'])
  assert.equal(getLanguage(), 'es')
})

test('after sign-in: a session without a valid language, or one that cannot be read, falls back to the browser', async () => {
  stubFetch(() => json(200, { method: 'password', language: 'pt' }))
  await syncLanguage('app', ['de'])
  assert.equal(getLanguage(), 'de')
  stubFetch(() => json(500, { error: 'boom' }))
  await syncLanguage('app', ['fr'])
  assert.equal(getLanguage(), 'fr')
})

test('signing out puts the login page back on the browser language', async () => {
  setLanguage('es')
  await syncLanguage('login', ['en-US'])
  assert.equal(getLanguage(), 'en')
})

// Spec 2026-12-19-initial-password: the "Choose your password" page is signed in, so it shows the saved language.
test('the must-change page shows the saved language, read from the session like the app', async () => {
  const calls = stubFetch(() => json(200, { method: 'password', displayName: '', language: 'de', mustChange: true, signedInAt: null, expiresAt: null, sessions: 1 }))
  await syncLanguage('change', ['it'])
  assert.deepEqual(calls.map((c) => c.url), ['/api/login/session'])
  assert.equal(getLanguage(), 'de')
})

// 2026-12-19 (user): the login page showed Italian (the browser's) after English was chosen on Profile. The last language used in
// MAGI is remembered in this browser and wins over the browser's before sign-in.
function stubStorage(): Map<string, string> {
  const m = new Map<string, string>()
  globalThis.localStorage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)), removeItem: (k: string) => void m.delete(k) } as Storage
  return m
}

test('before sign-in the last language used in this browser wins over the browser language', async () => {
  const m = stubStorage()
  m.set('magi.language', 'en')
  await syncLanguage('login', ['it-IT'])
  assert.equal(getLanguage(), 'en')
  m.set('magi.language', 'xx')
  await syncLanguage('login', ['it-IT'])
  assert.equal(getLanguage(), 'it')
})

test('the language saved with the user, and a language saved on Profile, are remembered for the next login page', async () => {
  const m = stubStorage()
  stubFetch(() => json(200, { language: 'de' }))
  await syncLanguage('app', ['it-IT'])
  assert.equal(m.get('magi.language'), 'de')
  stubFetch(() => new Response(null, { status: 204 }))
  await saveLanguage('es')
  assert.equal(m.get('magi.language'), 'es')
})
