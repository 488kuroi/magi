// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addProject, conversationsLabel, kindHint, kindLabel, loadProjects, openProject, removeProject, shareFolders } from '../src/projects/projects.ts'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
function stubFetch(answer: (url: string) => Response): string[] {
  const urls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input))
    return answer(String(input))
  }) as typeof fetch
  return urls
}

const projects = [
  { id: 'p1', name: 'app', folder: '/srv/magi-host/share/app', kind: 'git', conversations: 1, inUse: true },
  { id: 'p2', name: 'notes', folder: '/srv/magi-host/share/notes', kind: 'folder', conversations: 2, inUse: false },
]
const rows = [{ id: 'c1', title: 'Fix the export', status: 'active', updatedAt: '2026-12-04T10:05:00.000Z', lastLine: 'done' }]

// The Projects page shows only what the server has: GET /api/projects (every Project) and GET /api/conversations (the one in use), no mock.
test('the page loads every Project and the Conversations of the Project in use from the server', async () => {
  const urls = stubFetch((url) => (url === '/api/projects' ? json(200, projects) : json(200, rows)))
  assert.deepEqual(await loadProjects(), { projects, conversations: rows })
  assert.deepEqual(urls.sort(), ['/api/conversations', '/api/projects'])
})

test('a load error says which read failed and why', async () => {
  stubFetch((url) => (url === '/api/projects' ? json(500, { error: 'db down' }) : json(200, rows)))
  assert.deepEqual(await loadProjects(), { error: 'The Projects could not be read: db down.' })
  stubFetch((url) => (url === '/api/projects' ? json(200, projects) : json(500, { error: 'db down' })))
  assert.deepEqual(await loadProjects(), { error: 'The Conversations could not be read: db down.' })
  stubFetch(() => {
    throw new TypeError('fetch failed')
  })
  assert.deepEqual(await loadProjects(), { error: 'The Projects could not be read: the MAGI server is unreachable.' })
})

test('add, open and remove go to the server; each answer says why when refused', async () => {
  const calls: Array<[string, string | undefined, unknown]> = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push([String(input), init?.method, init?.body])
    if (String(input) === '/api/projects' && init?.method === 'POST') return json(409, { error: 'notes is a Project already' })
    if (init?.method === 'DELETE') return json(409, { error: 'this Project has 2 conversations: delete them first; a Project with Conversations cannot be removed' })
    return json(200, projects[1])
  }) as typeof fetch
  assert.deepEqual(await addProject('notes', ''), { error: 'notes is a Project already' })
  assert.deepEqual(await openProject('p2'), { ok: true, json: projects[1] })
  assert.match((await removeProject('p2')) ?? '', /delete them first/)
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [['/api/projects', 'POST'], ['/api/projects/p2/open', 'POST'], ['/api/projects/p2', 'DELETE']])
  assert.equal(calls[0]![2], JSON.stringify({ folder: 'notes' }))
  await addProject('work/api', ' The API ')
  assert.equal(calls[3]![2], JSON.stringify({ folder: 'work/api', name: ' The API ' }))
})

test('the share\'s folders are read one level at a time', async () => {
  const urls = stubFetch(() => json(200, { path: 'work', folders: [{ name: 'api', path: 'work/api', kind: 'git' }] }))
  assert.deepEqual(await shareFolders('work'), { path: 'work', folders: [{ name: 'api', path: 'work/api', kind: 'git' }] })
  assert.deepEqual(urls, ['/api/share/folders?path=work'])
})

test('the kind badge says git or plain folder, and says plainly when MAGI did not look', () => {
  assert.equal(kindLabel('git'), 'GIT')
  assert.equal(kindLabel('folder'), 'PLAIN FOLDER')
  assert.equal(kindLabel(null), 'NOT CHECKED')
  assert.match(kindHint('git'), /Git repository/)
  assert.match(kindHint('folder'), /no \.git/)
  assert.match(kindHint(null), /outside the shared folder|no longer there/)
})

test('a Conversation count reads in words', () => {
  assert.equal(conversationsLabel(0), 'No conversations')
  assert.equal(conversationsLabel(1), '1 conversation')
  assert.equal(conversationsLabel(3), '3 conversations')
})
