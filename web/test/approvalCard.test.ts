// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cardOf } from '../src/magi/live/approvalCard.ts'

test("the one-Magus card shows MAGI's question, the reasons and both outcomes as sent", () => {
  const e = {
    type: 'approval', t: '10:00:00', id: 'a1', magus: 'melchior', tool: 'magi_one_magus', group: 'g1',
    action: 'Continue with only one Magus?',
    reason: 'Only MELCHIOR is working; the others are not (BALTHASAR: failed: error · quota; CASPER: process exited (code 1)).',
    impact: 'Yes: MELCHIOR decides alone and the answer is PARTIAL (1/3). No: MAGI stops here and merges nothing.',
    alternative: 'Not provided by the agent.',
  }
  assert.deepEqual(cardOf(e), {
    id: 'a1', magus: 'melchior', ticket: 'LIVE', kind: 'other', action: 'Continue with only one Magus?',
    reason: e.reason, impact: e.impact, alternative: 'Not provided by the agent.', time: '10:00:00', group: 'g1',
  })
})
test('a Bash card stays a bash card', () => assert.equal(cardOf({ type: 'approval', tool: 'Bash', id: 'x', magus: 'casper' }).kind, 'bash'))
