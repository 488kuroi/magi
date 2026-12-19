// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { byDay, byLabel, dayLabel, KIND_LABEL, KINDS, listOperations, operationsUrl, timeOf, type Op } from '../src/operations/operationsApi.ts'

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
const at = (y: number, m: number, d: number, h = 10, min = 5) => new Date(y, m - 1, d, h, min).toISOString()
const op = (over: Partial<Op> = {}): Op => ({ id: '1', at: at(2026, 12, 7), kind: 'login', outcome: 'ok', title: 'Logged in', by: 'user', details: [], ...over })

test('only the kinds MAGI records: no export, restore or import', () => {
  assert.deepEqual(KINDS.map((k) => k.key), ['login', 'conversation', 'apply', 'service', 'agent', 'credential', 'ticket'])
})

test('ticket writes have their own filter, "Tickets", and row label, TICKET', () => {
  assert.equal(KINDS.find((k) => k.key === 'ticket')?.label, 'Tickets')
  assert.equal(KIND_LABEL.ticket, 'TICKET')
  assert.equal(operationsUrl({ kinds: ['ticket'] }), '/api/operations?kinds=ticket')
})

test('the URL carries the kinds, only-problems, the cursor and the page size', () => {
  assert.equal(operationsUrl({}), '/api/operations')
  assert.equal(operationsUrl({ kinds: ['login', 'service'], onlyProblems: true, before: '42', limit: 50 }), '/api/operations?kinds=login%2Cservice&onlyProblems=1&before=42&limit=50')
  assert.equal(operationsUrl({ kinds: [], onlyProblems: false }), '/api/operations')
})

test('the list is the server page; a refusal or no server is said', async () => {
  const page = { items: [op()], next: '1' }
  const calls = stubFetch(() => json(200, page))
  assert.deepEqual(await listOperations({ kinds: ['login'] }), page)
  assert.equal(calls[0].url, '/api/operations?kinds=login')
  stubFetch(() => json(500, { error: 'db down' }))
  assert.deepEqual(await listOperations({}), { error: 'db down' })
  stubFetch(() => json(502, 'not json'))
  assert.deepEqual(await listOperations({}), { error: 'server error 502' })
  stubFetch(() => {
    throw new TypeError('fetch failed')
  })
  assert.deepEqual(await listOperations({}), { error: 'the MAGI server is unreachable' })
})

test('day labels: today, yesterday, this year, another year; times as HH:MM', () => {
  const now = new Date(2026, 11, 7, 15, 0)
  assert.equal(dayLabel(at(2026, 12, 7), now), 'Today · Mon 7 Dec')
  assert.equal(dayLabel(at(2026, 12, 6), now), 'Yesterday · Sun 6 Dec')
  assert.equal(dayLabel(at(2026, 11, 30), now), 'Mon 30 Nov')
  assert.equal(dayLabel(at(2025, 12, 31), now), 'Wed 31 Dec 2025')
  assert.equal(timeOf(at(2026, 12, 7, 9, 3)), '09:03')
})

test('rows group by day in the order they come (newest first)', () => {
  const now = new Date(2026, 11, 7, 15, 0)
  const rows = [op({ id: '3', at: at(2026, 12, 7, 11) }), op({ id: '2', at: at(2026, 12, 7, 9) }), op({ id: '1', at: at(2026, 12, 5) })]
  assert.deepEqual(byDay(rows, now).map((d) => [d.day, d.ops.map((o) => o.id)]), [
    ['Today · Mon 7 Dec', ['3', '2']],
    ['Sat 5 Dec', ['1']],
  ])
  assert.deepEqual(byDay([], now), [])
})

test('who started it reads as You, MAGI, a Magus or an address', () => {
  assert.equal(byLabel('user'), 'You')
  assert.equal(byLabel('system'), 'MAGI')
  assert.equal(byLabel('CASPER'), 'CASPER')
  assert.equal(byLabel('127.0.0.1'), '127.0.0.1')
})
