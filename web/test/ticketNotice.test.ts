// Run with: node --test web/test/*.test.ts
// Spec 2026-12-08-requirements-watcher: the notice above the console (head, diff, Notify the Magi / Ignore, then Confirm update).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerNotice, diffRows, noticeHead, noticeOfEvent, noticeMark, type Notice } from '../src/tickets/ticketNotice.ts'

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
const DIFF = {
  title: { from: 'Export the report', to: 'Export reports' },
  md: [{ op: ' ', text: '## AC' }, { op: '-', text: '- CSV export' }, { op: '+', text: '- XLSX export' }, { op: '…', text: '' }],
  files: { added: [{ name: 'spec.pdf', url: 'https://x/3' }], removed: [] },
}
const N: Notice = { state: 'pending', source: 'jira', key: 'KAN-31', diff: DIFF as Notice['diff'] }

test('a ticket-notice event gives the notice; state none clears it; any other event says nothing', () => {
  assert.deepEqual(noticeOfEvent({ type: 'ticket-notice', state: 'pending', source: 'jira', key: 'KAN-31', diff: DIFF }), N)
  assert.deepEqual(noticeOfEvent({ type: 'ticket-notice', state: 'review', source: 'linear', key: 'ENG-4', diff: DIFF }), { ...N, state: 'review', source: 'linear', key: 'ENG-4' })
  assert.equal(noticeOfEvent({ type: 'ticket-notice', state: 'none', source: 'jira', key: 'KAN-31' }), null)
  assert.equal(noticeOfEvent({ type: 'system', text: 'x' }), undefined)
  assert.equal(noticeOfEvent({ type: 'ticket-notice', state: 'odd' }), undefined)
})

test('the head reads "Ticket KAN-31 changed in Jira"', () => {
  assert.equal(noticeHead(N), 'Ticket KAN-31 changed in Jira')
  assert.equal(noticeHead({ ...N, source: 'linear', key: 'ENG-4' }), 'Ticket ENG-4 changed in Linear')
})

test('the diff rows: the title, the description line by line, the attachments, each with its sign', () => {
  assert.deepEqual(diffRows(N.diff), [
    { field: 'Title', op: '-', text: 'Export the report' },
    { field: 'Title', op: '+', text: 'Export reports' },
    { field: 'Description', op: ' ', text: '## AC' },
    { field: 'Description', op: '-', text: '- CSV export' },
    { field: 'Description', op: '+', text: '- XLSX export' },
    { field: 'Description', op: '…', text: '' },
    { field: 'Attachments', op: '+', text: 'spec.pdf' },
  ])
  assert.deepEqual(diffRows(null), [])
})

test('the Conversations page mark: pending and review are marked, none is not', () => {
  assert.equal(noticeMark('pending'), 'Ticket changed')
  assert.equal(noticeMark('review'), 'Ticket change in review')
  assert.equal(noticeMark(null), null)
  assert.equal(noticeMark(undefined), null)
})

test('each answer posts to its route; a refusal says the server error', async () => {
  let calls = stubFetch(() => json(200, { ok: true }))
  for (const a of ['notify', 'ignore', 'confirm'] as const) assert.deepEqual(await answerNotice('c 1', a), { ok: true })
  assert.deepEqual(calls.map((c) => [c.url, c.init?.method]), [
    ['/api/conversations/c%201/ticket/notify', 'POST'],
    ['/api/conversations/c%201/ticket/ignore', 'POST'],
    ['/api/conversations/c%201/ticket/confirm', 'POST'],
  ])
  calls = stubFetch(() => json(409, { error: 'Notify the Magi first, or ignore the change' }))
  assert.deepEqual(await answerNotice('c1', 'confirm'), { error: 'Notify the Magi first, or ignore the change' })
  stubFetch(() => {
    throw new Error('down')
  })
  assert.deepEqual(await answerNotice('c1', 'ignore'), { error: 'the MAGI server is unreachable' })
})
