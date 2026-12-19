// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mergeLine, mergeOnly } from '../src/magi/live/mergeLine.ts'

test('merge-start', () => assert.equal(mergeLine({ type: 'merge-start', changers: ['melchior', 'casper'] }), "MERGE · MELCHIOR, CASPER changed files: scoring each other's versions…"))
test('merge-scores: integrator first, then the others in id order', () =>
  assert.equal(mergeLine({ type: 'merge-scores', integrator: 'balthasar', totals: { casper: 140, melchior: 130, balthasar: 155 } }), 'MERGE · BALTHASAR merges (BALTHASAR 155, MELCHIOR 130, CASPER 140)'))
test('merge-round', () => assert.equal(mergeLine({ type: 'merge-round', round: 2, integrator: 'balthasar' }), 'MERGE · round 2: BALTHASAR fixes the merge'))
test('merge-round 1', () => assert.equal(mergeLine({ type: 'merge-round', round: 1, integrator: 'balthasar' }), 'MERGE · BALTHASAR is merging the versions…'))
test('merge-check', () => assert.equal(mergeLine({ type: 'merge-check', magus: 'casper', agreement: 20, why: 'zero case missing' }), 'MERGE · CASPER 20% · zero case missing'))
test('merge-check without a score', () => assert.equal(mergeLine({ type: 'merge-check', magus: 'casper', agreement: null, why: 'No valid score.' }), 'MERGE · CASPER no valid score · No valid score.'))
test('merge-dropped', () => assert.equal(mergeLine({ type: 'merge-dropped', magus: 'casper' }), 'MERGE · CASPER stopped: its improvements were not checked'))
test('merge-done', () => assert.equal(mergeLine({ type: 'merge-done', branch: 'magi/c1', single: false, applied: 3, rejected: 1 }), 'MERGE · merged version on magi/c1, 3 applied, 1 rejected'))
test('merge-done single', () => assert.equal(mergeLine({ type: 'merge-done', branch: 'magi/c1', single: true, magus: 'casper', applied: 0, rejected: 0 }), "MERGE · CASPER's version on magi/c1"))
test('merge-blocked', () => assert.equal(mergeLine({ type: 'merge-blocked', objectors: ['casper'], reasons: { casper: 'x' } }), 'MERGE · blocked by CASPER after 3 rounds'))
test('merge-failed', () => assert.equal(mergeLine({ type: 'merge-failed', text: 'CASPER gave no valid list of improvements.' }), 'MERGE · no merged version: CASPER gave no valid list of improvements.'))
test('other events are not merge lines', () => assert.equal(mergeLine({ type: 'verdict', ok: true }), null))
test('mergeOnly: a one-Magus publish shows in its tab too, every other merge line only in ALL', () => {
  assert.equal(mergeOnly({ type: 'merge-done', branch: 'magi/c1', single: true, alone: true, magus: 'casper', applied: 0, rejected: 0 }), undefined)
  assert.equal(mergeOnly({ type: 'merge-done', branch: 'magi/c1', single: true, magus: 'casper', applied: 0, rejected: 0 }), 'all')
  assert.equal(mergeOnly({ type: 'merge-start', changers: ['casper'] }), 'all')
})

test('merge-retry: the retried merge is said with its Magi and integrator', () => {
  const e = { type: 'merge-retry', changers: ['melchior', 'casper'], integrator: 'casper' }
  assert.equal(mergeLine(e), 'MERGE · retrying the merge of MELCHIOR, CASPER: CASPER merges')
  assert.equal(mergeLine({ type: 'merge-retry', changers: ['melchior', 'casper'] }), 'MERGE · retrying the merge of MELCHIOR, CASPER')
  assert.equal(mergeOnly(e), 'all')
})
