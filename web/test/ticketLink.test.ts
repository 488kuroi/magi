// Run with: node --test web/test/*.test.ts
// Spec 2026-12-08-ticket-to-conversation: the Ticket panel's actions, the home tag and the Conversations page's key.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canLinkCurrent, conversationsOfTicket, linkConversation, newConversationFor, ticketOfEvent, ticketTag, type TicketLink } from '../src/tickets/ticketLink.ts'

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
const LINK: TicketLink = { source: 'jira', key: 'KAN-31', title: 'Export the report', url: 'https://me.atlassian.net/browse/KAN-31' }

test('the home tag reads "KAN-31 · <title>"', () => {
  assert.equal(ticketTag(LINK), 'KAN-31 · Export the report')
})

test('the stream line of a link carries the Ticket; any other event carries none', () => {
  assert.deepEqual(ticketOfEvent({ type: 'system', text: 'Ticket KAN-31 linked · requirements snapshot saved', ticket: LINK }), LINK)
  assert.equal(ticketOfEvent({ type: 'system', text: 'MAGI restarted' }), null)
  assert.equal(ticketOfEvent({ type: 'user', ticket: LINK }), null)
  assert.equal(ticketOfEvent({ type: 'system', ticket: { key: 'KAN-31' } }), null)
})

test('"Link to current conversation" shows only for an open Conversation with no Ticket', () => {
  assert.equal(canLinkCurrent({ conv: 'c1', ticket: null }), true)
  assert.equal(canLinkCurrent({ conv: 'c1', ticket: LINK }), false)
  assert.equal(canLinkCurrent({ conv: null, ticket: null }), false)
})

test('"New conversation" posts the Ticket to the create route and gives the id; the tracker error is said', async () => {
  let calls = stubFetch(() => json(200, { id: 'n1' }))
  assert.deepEqual(await newConversationFor('jira', 'KAN-31'), { id: 'n1' })
  assert.deepEqual([calls[0].url, calls[0].init?.method, JSON.parse(String(calls[0].init?.body))], ['/api/conversations', 'POST', { ticket: { source: 'jira', key: 'KAN-31' } }])
  calls = stubFetch(() => json(502, { error: 'Issue does not exist' }))
  assert.deepEqual(await newConversationFor('jira', 'KAN-31'), { error: 'Issue does not exist' })
  stubFetch(() => {
    throw new TypeError('fetch failed')
  })
  assert.deepEqual(await newConversationFor('jira', 'KAN-31'), { error: 'the MAGI server is unreachable' })
})

test('"Link to current conversation" posts to that Conversation; a 409 is said', async () => {
  let calls = stubFetch(() => json(200, LINK))
  assert.deepEqual(await linkConversation('c 1', 'jira', 'KAN-31'), { ticket: LINK })
  assert.deepEqual([calls[0].url, calls[0].init?.method, JSON.parse(String(calls[0].init?.body))], ['/api/conversations/c%201/ticket', 'POST', { source: 'jira', key: 'KAN-31' }])
  calls = stubFetch(() => json(409, { error: 'this Conversation is already linked to Ticket KAN-30: a new Ticket needs a new Conversation' }))
  assert.deepEqual(await linkConversation('c1', 'jira', 'KAN-31'), { error: 'this Conversation is already linked to Ticket KAN-30: a new Ticket needs a new Conversation' })
})

test("the Ticket's Conversations are read from their route; a refusal is said", async () => {
  const calls = stubFetch(() => json(200, [{ id: 'c1', title: '', status: 'active' }]))
  assert.deepEqual(await conversationsOfTicket('jira', 'KAN-31'), { rows: [{ id: 'c1', title: '', status: 'active' }] })
  assert.equal(calls[0].url, '/api/tickets/jira/KAN-31/conversations')
  stubFetch(() => json(502, { error: 'db down' }))
  assert.deepEqual(await conversationsOfTicket('jira', 'KAN-31'), { error: 'db down' })
})
