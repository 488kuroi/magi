// Run with: node --test web/test/*.test.ts
// Spec 2026-12-18-ticket-review-suggestion: the "ready for review" notice on the home, its status menu, Move and Dismiss.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dismissReview, moveTicket, readMenu, reviewHead, reviewOfEvent } from '../src/tickets/reviewSuggestion.ts'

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

test('a review-suggestion event gives the notice; state none clears it; any other event says nothing', () => {
  assert.deepEqual(reviewOfEvent({ type: 'review-suggestion', state: 'ready', source: 'jira', key: 'KAN-2', folder: false, branch: 'magi/c1' }), { source: 'jira', key: 'KAN-2', folder: false })
  assert.deepEqual(reviewOfEvent({ type: 'review-suggestion', state: 'ready', source: 'linear', key: 'ENG-4', folder: true, branch: 'magi/c1' }), { source: 'linear', key: 'ENG-4', folder: true })
  assert.equal(reviewOfEvent({ type: 'review-suggestion', state: 'none', source: 'jira', key: 'KAN-2' }), null)
  assert.equal(reviewOfEvent({ type: 'system', text: 'x' }), undefined)
  assert.equal(reviewOfEvent({ type: 'review-suggestion', state: 'odd' }), undefined)
})

test('the head reads "KAN-2 is ready for review"', () => {
  assert.equal(reviewHead({ source: 'jira', key: 'KAN-2', folder: false }), 'KAN-2 is ready for review')
})

test('the menu is read from the Conversation\'s route; a failure says the server error', async () => {
  const menu = { key: 'KAN-2', source: 'jira', current: 'In Progress', choices: ['In Progress', 'In Review'], preselected: 'In Review' }
  let calls = stubFetch(() => json(200, menu))
  assert.deepEqual(await readMenu('c 1'), menu)
  assert.deepEqual(calls.map((c) => [c.url, c.init?.method ?? 'GET']), [['/api/conversations/c%201/ticket/review', 'GET']])
  stubFetch(() => json(502, { error: 'Jira answered 503' }))
  assert.deepEqual(await readMenu('c1'), { error: 'Jira answered 503' })
  stubFetch(() => {
    throw new Error('down')
  })
  assert.deepEqual(await readMenu('c1'), { error: 'the MAGI server is unreachable' })
})

test('Move posts the chosen status; Dismiss posts nothing else; a refusal says the tracker\'s reason', async () => {
  let calls = stubFetch(() => json(200, { ok: true }))
  assert.deepEqual(await moveTicket('c1', 'In Review'), { ok: true })
  assert.deepEqual(await dismissReview('c1'), { ok: true })
  assert.deepEqual(calls.map((c) => [c.url, c.init?.method, c.init?.body]), [
    ['/api/conversations/c1/ticket/review/move', 'POST', JSON.stringify({ status: 'In Review' })],
    ['/api/conversations/c1/ticket/review/dismiss', 'POST', undefined],
  ])
  stubFetch(() => json(502, { error: 'Transition not allowed from this workflow' }))
  assert.deepEqual(await moveTicket('c1', 'Done'), { error: 'Transition not allowed from this workflow' })
})
