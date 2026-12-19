// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { failureCause, groupNotices, synthFailure, synthNotice, vendorNotice } from '../src/magi/live/vendorNotice.ts'

const SYNTH_CREDIT =
  '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."},"request_id":"req_011CVabc"}'

test('the synthesizer credit error, which names Anthropic: the Anthropic billing notice', () => {
  assert.equal(failureCause(SYNTH_CREDIT), 'credit')
  assert.equal(vendorNotice('Synthesizer', SYNTH_CREDIT), 'Anthropic: credit balance too low for this API key. Check Billing for the organization that owns the key.')
})
test('a Magus credit error that names no vendor: the generic billing notice under its name', () => {
  const t = 'Turn ended: error · Internal error: Credit balance is too low'
  assert.equal(failureCause(t), 'credit')
  assert.equal(vendorNotice('MELCHIOR', t), 'MELCHIOR: credit balance too low for this API key. Check billing for the account that owns the key.')
})
test('billing alone counts as credit', () => assert.equal(failureCause('billing_error: payment required'), 'credit'))
test('auth: 401, invalid x-api-key, authentication_error', () => {
  for (const t of ['401 Unauthorized', 'invalid x-api-key', '{"type":"authentication_error","message":"invalid"}']) assert.equal(failureCause(t), 'auth', t)
  assert.equal(vendorNotice('CASPER', '401 {"error":{"type":"authentication_error","message":"invalid x-api-key"}}'), 'CASPER: the API key was rejected (authentication failed). Check the key set for CASPER.')
  assert.equal(vendorNotice('CASPER', 'Anthropic API 401 invalid x-api-key'), 'Anthropic: the API key was rejected (authentication failed). Check the key set for CASPER.')
})
test('rate limit: 429, rate_limit', () => {
  for (const t of ['429 Too Many Requests', '{"type":"rate_limit_error"}']) assert.equal(failureCause(t), 'rate-limit', t)
  assert.equal(vendorNotice('BALTHASAR', '429 rate_limit_error'), 'BALTHASAR: rate limit reached. Wait and try again, or check the usage limits of the key.')
})
test('overloaded: 529, overloaded_error', () => {
  for (const t of ['529 {"type":"overloaded_error"}', 'Overloaded']) assert.equal(failureCause(t), 'overloaded', t)
  assert.equal(vendorNotice('Synthesizer', '529 {"error":{"type":"overloaded_error","message":"Overloaded"}}'), 'Synthesizer: the service is overloaded right now. Try again in a few minutes.')
})
test('anything else: "<WHO> failed: <short vendor message>", the turn prefix and JSON wrapper dropped', () => {
  assert.equal(failureCause('Turn ended: error · Something odd happened'), 'other')
  assert.equal(vendorNotice('MELCHIOR', 'Turn ended: error · Something odd happened'), 'MELCHIOR failed: Something odd happened')
  assert.equal(vendorNotice('MELCHIOR', '500 {"error":{"type":"api_error","message":"Internal server error"}}'), 'MELCHIOR failed: Internal server error')
  assert.equal(vendorNotice('MELCHIOR', 'Process exited (code 1).'), 'MELCHIOR failed: Process exited (code 1).')
})
test('a vendor the error does not name is never invented', () => {
  assert.ok(!vendorNotice('MELCHIOR', 'Credit balance is too low').includes('Anthropic'))
  assert.ok(vendorNotice('BALTHASAR', 'OpenAI: 429 rate_limit_exceeded').startsWith('OpenAI: '))
})
test('never shows a key or a secret', () => {
  const t = 'Turn ended: error · bad request with key sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 and Bearer abcdefghijklmnop1234 and AIzaSyA1234567890abcdefghijklmnopqrs'
  const n = vendorNotice('MELCHIOR', t)
  assert.ok(!n.includes('sk-ant'), n)
  assert.ok(!n.includes('abcdefghijklmnop1234'), n)
  assert.ok(!n.includes('AIzaSy'), n)
  assert.ok(!vendorNotice('CASPER', '401 invalid x-api-key sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZ').includes('sk-ant'))
})
test('a long message is cut short', () => assert.ok(vendorNotice('MELCHIOR', 'x '.repeat(400)).length <= 200))

// Spec 2026-12-09-synthesizer-any-agent: the FAILED · synthesizer notice names the agent the Synthesizer ran on.
test('synthNotice: a Synthesizer failure line gives the notice naming the agent; an older line without one still works; other lines none', () => {
  assert.equal(synthNotice('Synthesizer failed (Codex): Turn ended: error · Something odd happened'), 'Synthesizer (Codex) failed: Something odd happened')
  assert.equal(synthNotice('Synthesizer failed (Codex): 401 invalid x-api-key'), 'Synthesizer (Codex): the API key was rejected (authentication failed). Check the key set for Synthesizer (Codex).')
  assert.equal(synthNotice('Synthesizer failed: overloaded'), 'Synthesizer: the service is overloaded right now. Try again in a few minutes.')
  assert.equal(synthNotice('MELCHIOR cost not available'), null)
})

// 2026-12-18: the same cause hit by several failures of one turn shows once, naming who hit it (Conversation 33e4d977, seq 410-416).
test('groupNotices: MELCHIOR and the Synthesizer hit the same credit error: one notice naming both', () => {
  const out = groupNotices([
    { who: 'MELCHIOR', text: 'Turn ended: error · Internal error: Credit balance is too low' },
    { who: 'Synthesizer', text: SYNTH_CREDIT },
  ])
  assert.deepEqual(out, ['MELCHIOR and the Synthesizer: credit balance too low for this API key. Check Billing for the organization that owns the key.'])
})
test('groupNotices: different causes stay separate; one failure reads as vendorNotice; repeats of the same failure count once', () => {
  const credit = 'Turn ended: error · Internal error: Credit balance is too low'
  assert.deepEqual(groupNotices([{ who: 'MELCHIOR', text: credit }, { who: 'MELCHIOR', text: credit }]), [vendorNotice('MELCHIOR', credit)])
  const out = groupNotices([{ who: 'MELCHIOR', text: credit }, { who: 'CASPER', text: '429 rate_limit_error' }])
  assert.deepEqual(out, [vendorNotice('MELCHIOR', credit), vendorNotice('CASPER', '429 rate_limit_error')])
})
test('groupNotices: three names read "A, B and C"; an unclassified failure is never merged', () => {
  const t = '429 rate_limit_error'
  assert.equal(groupNotices([{ who: 'MELCHIOR', text: t }, { who: 'BALTHASAR', text: t }, { who: 'CASPER', text: t }])[0], 'MELCHIOR, BALTHASAR and CASPER: rate limit reached. Wait and try again, or check the usage limits of the key.')
  const out = groupNotices([{ who: 'MELCHIOR', text: 'Process exited (code 1).' }, { who: 'CASPER', text: 'Something odd' }])
  assert.equal(out.length, 2)
})
test('synthFailure: the who and the text of a Synthesizer failure line; null for any other line', () => {
  assert.deepEqual(synthFailure('Synthesizer failed (Codex): 401 invalid x-api-key'), { who: 'Synthesizer (Codex)', text: '401 invalid x-api-key' })
  assert.equal(synthFailure('MELCHIOR cost not available'), null)
})
