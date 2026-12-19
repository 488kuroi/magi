// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agreementFigure, failedMagiOf, operationOf, partialLabel, partialOf, restStatus, verdictText } from '../src/magi/live/verdict.ts'

const QUOTA = 'failed: error_during_execution · You exceeded your current quota'

test('two Magi voted, one failed: PARTIAL 2/3 naming it and why (panel and line)', () => {
  const e = { type: 'verdict', ok: true, partial: true, objectors: [], abstained: { balthasar: QUOTA } }
  assert.equal(partialOf(e), `PARTIAL · 2/3 — BALTHASAR did not vote: ${QUOTA}`)
  assert.equal(verdictText(e, { melchior: 90, casper: 80 }), `PARTIAL · 2/3 — BALTHASAR did not vote: ${QUOTA}`)
  assert.equal(operationOf(e), 'partial')
})
test('one Magus decided alone: PARTIAL 1/3, both others named', () => {
  const e = { type: 'verdict', ok: true, partial: true, objectors: [], abstained: { casper: 'x', balthasar: 'y' } }
  assert.equal(verdictText(e, { melchior: 90 }), 'PARTIAL · 1/3 — BALTHASAR did not vote: y; CASPER did not vote: x')
})
test('no abstainer: no partial, the verdict line as before', () => {
  const e = { type: 'verdict', ok: true, objectors: [] }
  assert.equal(partialOf(e), null)
  assert.equal(verdictText(e, { melchior: 100, balthasar: 100, casper: 100 }), 'AGREED')
  assert.equal(verdictText(e, { melchior: 90, balthasar: 70, casper: 100 }), 'AGREED · AGR 87% · BALTHASAR 70%')
  assert.equal(operationOf(e), 'approved')
})
test('a Magus that answered and rejects still blocks; the line says the answer is partial', () => {
  const e = { type: 'verdict', ok: false, partial: true, objectors: ['casper'], abstained: { balthasar: QUOTA } }
  assert.equal(verdictText(e, { melchior: 90, casper: 20 }), `BLOCKED BY CASPER · PARTIAL · 2/3 — BALTHASAR did not vote: ${QUOTA}`)
  assert.equal(operationOf(e), 'rejected')
})
test('the user said no to going on with one Magus: stopped, nothing merged', () => {
  const e = { type: 'verdict', ok: false, objectors: [], abstained: { balthasar: 'a', casper: 'b' }, declined: 'melchior' }
  assert.equal(verdictText(e, {}), 'STOPPED · only MELCHIOR was working and the user chose not to continue: nothing merged')
  assert.equal(partialOf(e), null)
  assert.equal(operationOf(e), 'failed')
})
test('all three failed: no vote, no merge', () => {
  const e = { type: 'verdict', ok: false, objectors: [], abstained: { melchior: 'a', balthasar: 'b', casper: 'c' } }
  assert.equal(verdictText(e, {}), 'NO VOTE · no Magus answered: nothing merged')
  assert.equal(operationOf(e), 'failed')
})
test('a blocked merge with no named objector stays BLOCKED', () => assert.equal(verdictText({ type: 'verdict', ok: false, objectors: [] }, {}), 'BLOCKED'))

// W-18: the lone Magus exited while the "continue alone?" card waited: the server sends gone: true.
test('the lone Magus stopped running while the card waited: says so, not that the user declined', () => {
  const e = { type: 'verdict', ok: false, objectors: [], abstained: { balthasar: 'a', casper: 'b' }, declined: 'melchior', gone: true }
  assert.equal(verdictText(e, {}), 'STOPPED · MELCHIOR stopped running: nothing merged')
  assert.equal(operationOf(e), 'failed')
})

// W-17: the SYS agreement figure is computed over the Magi that voted (an abstainer has no score).
test('the agreement figure counts only the Magi that voted', () => {
  const m = (name: string, agreement?: number) => ({ name, agreement })
  assert.equal(agreementFigure([m('MELCHIOR', 90), m('BALTHASAR'), m('CASPER', 70)]), 'AGR 80% · CASPER 70%')
  assert.equal(agreementFigure([m('MELCHIOR', 90), m('BALTHASAR', 70), m('CASPER', 100)]), 'AGR 87% · BALTHASAR 70%')
  assert.equal(agreementFigure([m('MELCHIOR', 100), m('BALTHASAR'), m('CASPER', 100)]), null, 'full agreement: nothing to qualify')
  assert.equal(agreementFigure([m('MELCHIOR', 90), m('BALTHASAR'), m('CASPER', 40)]), null, 'a dissent: the verdict says who objects')
  assert.equal(agreementFigure([m('MELCHIOR'), m('BALTHASAR'), m('CASPER')]), null, 'nobody voted')
})

// W-19: the marker shows who did not vote; the reasons go only in its title (a long quota reason no longer fills it).
test('the PARTIAL marker names who did not vote, without the reasons', () => {
  const one = partialOf({ partial: true, abstained: { balthasar: QUOTA } })!
  assert.equal(partialLabel(one), 'PARTIAL · 2/3 — BALTHASAR did not vote')
  const two = partialOf({ partial: true, abstained: { casper: QUOTA, balthasar: 'interrupted' } })!
  assert.equal(partialLabel(two), 'PARTIAL · 1/3 — BALTHASAR, CASPER did not vote')
  assert.ok(partialLabel(two).length <= 46)
})

// 2026-12-08: a failure is not a rejection. The server marks it failed: true; old stored verdicts without it render as before.
test('a merge that failed on a Magus: FAILED, not REJECTED, and the console line names it and the stage', () => {
  const e = { type: 'verdict', ok: false, objectors: [], failed: true, failedAt: 'merge', failedMagi: ['melchior'], reasons: { melchior: 'MELCHIOR failed or was interrupted while merging.' } }
  assert.equal(operationOf(e), 'vote-failed')
  assert.equal(verdictText(e, {}), 'VERDICT · FAILED · MELCHIOR (merge)')
  assert.deepEqual(failedMagiOf(e), ['melchior'])
})
test('a merge that failed with nobody to blame: FAILED, stage only', () => {
  const e = { type: 'verdict', ok: false, objectors: [], failed: true, failedAt: 'merge', failedMagi: [] }
  assert.equal(operationOf(e), 'vote-failed')
  assert.equal(verdictText(e, {}), 'VERDICT · FAILED (merge)')
})
test('every Magus failed its turn (new shape): FAILED naming all three', () => {
  const e = { type: 'verdict', ok: false, objectors: [], failed: true, failedAt: 'turn', failedMagi: ['melchior', 'balthasar', 'casper'], abstained: { melchior: 'a', balthasar: 'b', casper: 'c' } }
  assert.equal(operationOf(e), 'vote-failed')
  assert.equal(verdictText(e, {}), 'VERDICT · FAILED · MELCHIOR, BALTHASAR, CASPER (turn)')
})
test('an old stored blocked-merge verdict (no failed field) renders as before: REJECTED, BLOCKED BY', () => {
  const e = { type: 'verdict', ok: false, objectors: ['melchior'], reasons: { melchior: 'MELCHIOR failed or was interrupted while merging.' } }
  assert.equal(operationOf(e), 'rejected')
  assert.equal(verdictText(e, {}), 'BLOCKED BY MELCHIOR')
  assert.deepEqual(failedMagiOf(e), [])
})
test('a real objection keeps REJECTED', () => {
  const e = { type: 'verdict', ok: false, objectors: ['casper'] }
  assert.equal(operationOf(e), 'rejected')
  assert.equal(verdictText(e, {}), 'BLOCKED BY CASPER')
})

// 2026-12-18: a Magus whose own part passed shows NOT MERGED when the turn failed (a plain PASS next to FAILED reads as a contradiction).
test('shownStatus: PASS becomes unmerged in a failed turn; everything else is kept', async () => {
  const { shownStatus } = await import('../src/magi/live/verdict.ts')
  assert.equal(shownStatus('pass', 'vote-failed'), 'unmerged')
  assert.equal(shownStatus('pass', 'approved'), 'pass')
  assert.equal(shownStatus('pass', 'rejected'), 'pass')
  assert.equal(shownStatus('failed', 'vote-failed'), 'failed')
  assert.equal(shownStatus('blocked', 'vote-failed'), 'blocked')
})

test('a retried merge that was published: MERGED, an approved operation, no vote figure', () => {
  const e = { type: 'verdict', ok: true, objectors: [], retried: true }
  assert.equal(verdictText(e, {}), 'MERGED · the merge was retried and published (the reply was not voted again)')
  assert.equal(operationOf(e), 'approved')
})

// 2026-12-19, Conversation b17ff480: the three Magi were stopped; the verdict named them failed, but the server leaves them
// "waiting", and the panels stayed yellow (WAITING) with DELIBERATION on top. A failed outcome shows over waiting and idle.
test('restStatus: a Magus the verdict named failed shows FAILED even while still waiting; a working one keeps working', () => {
  assert.equal(restStatus('waiting', 'failed'), 'failed')
  assert.equal(restStatus('idle', 'failed'), 'failed')
  assert.equal(restStatus('idle', 'pass'), 'pass')
  assert.equal(restStatus('waiting', 'pass'), 'waiting')
  assert.equal(restStatus('working', 'failed'), 'working')
  assert.equal(restStatus('waiting', undefined), 'waiting')
  assert.equal(restStatus('offline', 'blocked'), 'blocked')
})
