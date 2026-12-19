// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { href, parse } from '../src/route.ts'

test('an open Ticket has its tracker and key in the address', () => {
  assert.deepEqual(parse('#/tickets/jira/KAN-2'), { name: 'tickets', open: { source: 'jira', key: 'KAN-2' } })
  assert.equal(href({ name: 'tickets', open: { source: 'linear', key: '488-12' } }), '#/tickets/linear/488-12')
})

test('the new-ticket form has its own address', () => {
  assert.deepEqual(parse('#/tickets/new'), { name: 'tickets', create: true })
  assert.equal(href({ name: 'tickets', create: true }), '#/tickets/new')
})

test('the plain list, and anything unknown under tickets, is the list', () => {
  assert.deepEqual(parse('#/tickets'), { name: 'tickets' })
  assert.deepEqual(parse('#/tickets/notion/X-1'), { name: 'tickets' })
  assert.equal(href({ name: 'tickets' }), '#/tickets')
})

test('a malformed Ticket address opens the list instead of breaking the page', () => {
  assert.deepEqual(parse('#/tickets/jira/%E0%A4%A'), { name: 'tickets' })
})

test('the MCPs settings page has its own address', () => {
  assert.deepEqual(parse('#/settings/mcps'), { name: 'mcps' })
  assert.equal(href({ name: 'mcps' }), '#/settings/mcps')
})

// W-04: the prototype's #/login route is gone; the real login page is shown by the auth state, not by an address.
test('#/login is no route of its own: it opens the home', () => {
  assert.deepEqual(parse('#/login'), { name: 'home' })
  assert.deepEqual(parse('#/login/setup'), { name: 'home' })
})

test('the Services and Files pages of the open Conversation have their own addresses', () => {
  assert.deepEqual(parse('#/services'), { name: 'services' })
  assert.equal(href({ name: 'services' }), '#/services')
  assert.deepEqual(parse('#/files'), { name: 'files' })
  assert.equal(href({ name: 'files' }), '#/files')
})
