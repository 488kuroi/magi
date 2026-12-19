// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ConsoleEntry } from '../src/magi/consoleMock.ts'
import { addCost, doneLine, hiddenSystemLine, retryReset, startFailed, started, unsentNotice } from '../src/magi/live/liveState.ts'

// W-02: each `result` adds that turn's cost; replaying the Conversation gives its total.
test('the cost of each Magus adds up over its turns', () => {
  let cost = { melchior: 0, balthasar: 0, casper: 0 }
  cost = addCost(cost, 'melchior', 0.25)
  cost = addCost(cost, 'melchior', 0.5)
  cost = addCost(cost, 'casper', 0.1)
  assert.deepEqual(cost, { melchior: 0.75, balthasar: 0, casper: 0.1 })
  assert.deepEqual(addCost(cost, 'balthasar', Number('x')), cost, 'a missing cost adds nothing')
})

// W-03 (server half S-05): `start-failed` keeps one line per Magus; that Magus's `agent` event (it started) removes it.
test('a failed start shows once per Magus and goes when that Magus starts', () => {
  const old: ConsoleEntry = { kind: 'system', text: 'a stored system line (old format) stays' }
  let entries: ConsoleEntry[] = [old]
  entries = startFailed(entries, 'balthasar', 'BALTHASAR could not start: adapter not installed')
  entries = startFailed(entries, 'casper', 'CASPER could not start: x')
  entries = startFailed(entries, 'balthasar', 'BALTHASAR could not start: still not installed')
  assert.deepEqual(entries.map((e) => (e.kind === 'system' ? e.text : '')), [old.text, 'CASPER could not start: x', 'BALTHASAR could not start: still not installed'])
  entries = started(entries, 'balthasar')
  assert.deepEqual(entries.map((e) => (e.kind === 'system' ? e.text : '')), [old.text, 'CASPER could not start: x'])
  assert.equal(started(entries, 'melchior'), entries, 'nothing to drop: the same list')
})

// W-16: files uploaded before a later upload or the message failed are saved but not sent.
test('the notice for files saved but not sent', () => {
  assert.equal(unsentNotice(1), '1 file was saved but not sent; it is in Files.')
  assert.equal(unsentNotice(3), '3 files were saved but not sent; they are in Files.')
})

// 2026-12-19 (user): no cost label when the agent reports no price (Codex reports 0).
test('hiddenSystemLine: the "cost not available" lines are hidden; every other system line shows', () => {
  assert.equal(hiddenSystemLine('MELCHIOR cost not available'), true)
  assert.equal(hiddenSystemLine('Synthesizer cost not available'), true)
  assert.equal(hiddenSystemLine('Synthesizer failed (Codex): 401 invalid x-api-key'), false)
  assert.equal(hiddenSystemLine('Unmerged changes from this turn remain in the Magi\'s copies; they will be merged at the next turn.'), false)
})

test('doneLine: the cost only when there is one', () => {
  assert.equal(doneLine('CASPER', 0.0123), 'CASPER DONE · $0.012')
  assert.equal(doneLine('CASPER', 0), 'CASPER DONE')
  assert.equal(doneLine('CASPER', Number.NaN), 'CASPER DONE')
})

// 2026-12-19: after a retried merge SYS stayed ERR, because the failed turn's error line stayed in the service log.
test('retryReset: a retried merge starts a fresh service log, so SYS reflects the retry and not the failed turn', () => {
  assert.deepEqual(retryReset().log, [])
  assert.equal(retryReset().verdict, null)
  assert.deepEqual(retryReset().failures, [])
})
