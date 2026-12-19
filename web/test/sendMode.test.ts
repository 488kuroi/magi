// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sendMode } from '../src/magi/sendMode.ts'

test('no turn running: the button sends, and is off with nothing to send', () => {
  assert.equal(sendMode({ hasContent: true, running: false }), 'send')
  assert.equal(sendMode({ hasContent: false, running: false }), 'idle')
})

test('a turn running and something typed: the button queues it', () => {
  assert.equal(sendMode({ hasContent: true, running: true }), 'queue')
})

test('a turn running and the field empty: the send button stays off (STOP is its own button)', () => {
  assert.equal(sendMode({ hasContent: false, running: true }), 'idle')
})
