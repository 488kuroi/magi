// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { archiveConversation, createConversation, deleteConversation, unarchiveConversation, getProject, listConversations, matches, openHref, whenOf, type ConversationRow } from '../src/conversations/conversationsApi.ts'

type Call = { url: string; init?: RequestInit }
function stubFetch(answer: (url: string, init?: RequestInit) => Response): Call[] {
  const calls: Call[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return answer(String(input), init)
  }) as typeof fetch
  return calls
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const row = (over: Partial<ConversationRow> = {}): ConversationRow => ({ id: 'c1', title: 'Fix the export', status: 'active', updatedAt: '2026-12-04T10:05:00.000Z', lastLine: 'done', ...over })

// W-01: the Conversations page lists the server's Conversations (GET /api/conversations), not the prototype's made-up ones.
test('the list is the server list; a refusal or no server is said', async () => {
  const calls = stubFetch(() => json(200, [row(), row({ id: 'c2', title: '', status: 'archived' })]))
  assert.deepEqual(await listConversations(), { rows: [row(), row({ id: 'c2', title: '', status: 'archived' })] })
  assert.equal(calls[0].url, '/api/conversations')
  stubFetch(() => json(500, { error: 'db down' }))
  assert.deepEqual(await listConversations(), { error: 'db down' })
  stubFetch(() => { throw new TypeError('fetch failed') })
  assert.deepEqual(await listConversations(), { error: 'the MAGI server is unreachable' })
})

test('+ New posts a Conversation and gives its id; Delete uses the existing DELETE', async () => {
  let calls = stubFetch(() => json(200, { id: 'n1' }))
  assert.deepEqual(await createConversation(), { id: 'n1' })
  assert.deepEqual([calls[0].url, calls[0].init?.method], ['/api/conversations', 'POST'])
  calls = stubFetch(() => new Response(null, { status: 204 }))
  assert.equal(await deleteConversation('c 1'), null)
  assert.deepEqual([calls[0].url, calls[0].init?.method], ['/api/conversations/c%201', 'DELETE'])
  stubFetch(() => json(404, { error: 'unknown conversation' }))
  assert.equal(await deleteConversation('c1'), 'unknown conversation')
})

test('Archive and Unarchive post to their routes; a refusal or no server is said', async () => {
  for (const [fn, op] of [[archiveConversation, 'archive'], [unarchiveConversation, 'unarchive']] as const) {
    let calls = stubFetch(() => new Response(null, { status: 204 }))
    assert.equal(await fn('c 1'), null)
    assert.deepEqual([calls[0].url, calls[0].init?.method], [`/api/conversations/c%201/${op}`, 'POST'])
    calls = stubFetch(() => json(404, { error: 'unknown conversation' }))
    assert.equal(await fn('c1'), 'unknown conversation')
    stubFetch(() => { throw new TypeError('fetch failed') })
    assert.equal(await fn('c1'), 'the MAGI server is unreachable')
  }
})

// fixes3: Archive is one POST: the server interrupts a Magus at work first and refuses (archiving nothing) when it cannot.
test('Archive is one POST /archive, never a client-side /interrupt; the server refusal is said', async () => {
  let calls = stubFetch(() => new Response(null, { status: 204 }))
  assert.equal(await archiveConversation('c1'), null)
  assert.deepEqual(calls.map((c) => c.url), ['/api/conversations/c1/archive'])
  calls = stubFetch(() => json(500, { error: 'the running turn could not be interrupted, so the Conversation was not archived: boom' }))
  assert.equal(await archiveConversation('c1'), 'the running turn could not be interrupted, so the Conversation was not archived: boom')
  assert.deepEqual(calls.map((c) => c.url), ['/api/conversations/c1/archive'])
})

test('opening a Conversation is the home with ?c=<id> (any other query kept)', () => {
  assert.equal(openHref('http://localhost:5173/?mock#/conversations', 'abc'), 'http://localhost:5173/?mock=&c=abc#/')
  assert.equal(openHref('http://localhost:5173/?c=old#/conversations', 'new'), 'http://localhost:5173/?c=new#/')
})

test('the time reads Today/Yesterday hh:mm, else the date', () => {
  const now = new Date(2026, 11, 4, 18, 0)
  assert.equal(whenOf(new Date(2026, 11, 4, 9, 5).toISOString(), now), 'Today 09:05')
  assert.equal(whenOf(new Date(2026, 11, 3, 23, 59).toISOString(), now), 'Yesterday 23:59')
  assert.equal(whenOf(new Date(2026, 10, 3, 8, 0).toISOString(), now), 'Tue 3 Nov')
  assert.equal(whenOf(new Date(2025, 10, 3, 8, 0).toISOString(), now), '3 Nov 2025')
})

test('search matches the title and the last line', () => {
  assert.equal(matches(row(), 'EXPORT'), true)
  assert.equal(matches(row(), 'done'), true)
  assert.equal(matches(row(), 'nope'), false)
  assert.equal(matches(row(), '  '), true)
})

// W-01 / S-06: the page names the Project in use (GET /api/project); the other Projects are on the Projects page (GET /api/projects).
test('the Project in use is read from the server', async () => {
  const p = { id: 'p1', name: 'MAGI', folder: '/share/MAGI', kind: 'git' }
  const calls = stubFetch(() => json(200, p))
  assert.deepEqual(await getProject(), { project: p })
  assert.equal(calls[0].url, '/api/project')
  stubFetch(() => json(404, { error: 'not found' }))
  assert.deepEqual(await getProject(), { error: 'not found' })
})

// Spec 2026-12-18-several-projects: a new Conversation names its Project; none = the Project in use (the server's default).
test('createConversation sends the picked Project, and nothing when none is picked', async () => {
  const calls = stubFetch(() => json(200, { id: 'n2' }))
  assert.deepEqual(await createConversation('p9'), { id: 'n2' })
  assert.equal(calls[0].init?.body, JSON.stringify({ project: 'p9' }))
  await createConversation()
  assert.equal(calls[1].init?.body, undefined)
})
