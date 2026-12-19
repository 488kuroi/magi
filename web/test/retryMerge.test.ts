// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canRetryMerge, noRetry, retryAfter, type RetryState } from '../src/magi/live/retryMerge.ts'

const run = (events: Array<{ type: string; [k: string]: unknown }>): RetryState => events.reduce(retryAfter, noRetry)

test('Retry merge: shown after merge-failed then a negative verdict', () => {
  assert.equal(canRetryMerge(run([{ type: 'user' }, { type: 'merge-failed' }, { type: 'synth' }, { type: 'verdict', ok: false }])), true)
})
test('not before the verdict (the turn is still ending), and not for a verdict without a failed merge', () => {
  assert.equal(canRetryMerge(run([{ type: 'user' }, { type: 'merge-failed' }])), false)
  assert.equal(canRetryMerge(run([{ type: 'user' }, { type: 'verdict', ok: false }])), false)
  assert.equal(canRetryMerge(run([{ type: 'user' }, { type: 'merge-blocked' }, { type: 'verdict', ok: false }])), false)
})
test('a later message, a Ticket review or a new merge hides it', () => {
  const failed = [{ type: 'user' }, { type: 'merge-failed' }, { type: 'verdict', ok: false }]
  assert.equal(canRetryMerge(run([...failed, { type: 'user' }])), false)
  assert.equal(canRetryMerge(run([...failed, { type: 'ticket-review' }])), false)
  assert.equal(canRetryMerge(run([...failed, { type: 'merge-retry' }])), false)
})
test('a retry that fails again brings it back; one that is published does not', () => {
  const failed = [{ type: 'user' }, { type: 'merge-failed' }, { type: 'verdict', ok: false }]
  assert.equal(canRetryMerge(run([...failed, { type: 'merge-retry' }, { type: 'merge-failed' }, { type: 'verdict', ok: false }])), true)
  assert.equal(canRetryMerge(run([...failed, { type: 'merge-retry' }, { type: 'merge-done' }, { type: 'verdict', ok: true, retried: true }])), false)
})
