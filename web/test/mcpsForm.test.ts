// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { argsOf, hasMasked, isAlreadyGone, maskedHint, pairsText, parsePairs, parseRules, parseTimeout, testTargets, timeoutOf, timeoutText, urlOf } from '../src/settings/mcpsForm.ts'

test('an empty text is no rules', () => {
  assert.deepEqual(parseRules(''), { ok: true, value: null })
  assert.deepEqual(parseRules('  \n'), { ok: true, value: null })
})

test('args, env and headers with the right types are accepted', () => {
  const r = parseRules('{"args":["--read-only"],"env":{"A":"1"},"headers":{"X":"y"}}')
  assert.deepEqual(r, { ok: true, value: { args: ['--read-only'], env: { A: '1' }, headers: { X: 'y' } } })
})

test('any other key is refused, and names the key', () => {
  const r = parseRules('{"args":[],"toolsets":["issues"]}')
  assert.equal(r.ok, false)
  assert.match((r as { error: string }).error, /toolsets/)
})

test('wrong types are refused', () => {
  for (const t of ['{"args":"x"}', '{"args":[1]}', '{"env":["A"]}', '{"env":{"A":1}}', '{"headers":{"X":null}}', '[]', '"x"', 'null', '{bad']) assert.equal(parseRules(t).ok, false, t)
})

test('Test runs once per Magus that has the MCP on, in MAGI order; with none on, once with the general settings', () => {
  const off = { on: false }
  const on = { on: true }
  assert.deepEqual(testTargets({ melchior: on, balthasar: off, casper: on }), ['melchior', 'casper'])
  assert.deepEqual(testTargets({ casper: on, balthasar: on, melchior: off }), ['balthasar', 'casper'])
  assert.deepEqual(testTargets({ melchior: off, balthasar: off, casper: off }), [null])
})

test('timeout: empty is null, a whole number of 1000 to 300000 is kept, anything else is refused (C)', () => {
  assert.deepEqual(parseTimeout(''), { ok: true, value: null })
  assert.deepEqual(parseTimeout(' 15000 '), { ok: true, value: 15000 })
  assert.deepEqual(parseTimeout('1000'), { ok: true, value: 1000 })
  assert.deepEqual(parseTimeout('300000'), { ok: true, value: 300000 })
  for (const bad of ['999', '300001', '1.5', 'abc', '-5', '1e4']) assert.equal(parseTimeout(bad).ok, false, bad)
})

test('timeout: untouched sends back exactly what was received (absent, null or the number)', () => {
  assert.deepEqual(timeoutOf(timeoutText(undefined), undefined), { ok: true, value: undefined })
  assert.deepEqual(timeoutOf(timeoutText(null), null), { ok: true, value: null })
  assert.deepEqual(timeoutOf(timeoutText(20000), 20000), { ok: true, value: 20000 })
  assert.deepEqual(timeoutOf('', 20000), { ok: true, value: null })
  assert.deepEqual(timeoutOf('30000', undefined), { ok: true, value: 30000 })
})

test('a 404 on delete means the MCP is already gone', () => {
  assert.equal(isAlreadyGone(404), true)
  assert.equal(isAlreadyGone(500), false)
  assert.equal(isAlreadyGone(400), false)
})

test('masked values round trip byte for byte through the text boxes', () => {
  const env = { A: '••••abcd', B: '••••', C: '••••jk ' }
  assert.deepEqual(parsePairs(pairsText(env, '='), '='), { ok: true, value: env })
  const headers = { Authorization: '••••wxyz', 'X-Y': '••••  q' }
  assert.deepEqual(parsePairs(pairsText(headers, ':'), ':'), { ok: true, value: headers })
  const args = ['-y', '--token=••••ab c', 'Name: ••••x', '  ••••ee ']
  assert.deepEqual(argsOf(args.join('\n')), args)
})

test('an unmasked value is still trimmed, and blank lines still skipped', () => {
  assert.deepEqual(parsePairs('A=  x  \n\n B = y', '='), { ok: true, value: { A: 'x', B: 'y' } })
  assert.deepEqual(argsOf(' a \n\n b'), ['a', 'b'])
})

test('stored args come back exactly as received: empty, spaced and masked, untouched or partly edited (m1)', () => {
  const stored = ['-y', '', ' x ', '--t=••••abcd']
  assert.deepEqual(argsOf(stored.join('\n'), stored), stored)
  // one line edited: the stored lines stay as they were, only what was typed is trimmed or dropped
  assert.deepEqual(argsOf(['-y', '', ' x ', '--t=••••abcd', '  new  ', ''].join('\n'), stored), ['-y', '', ' x ', '--t=••••abcd', 'new'])
  assert.deepEqual(argsOf(['-y', ' x ', '--t=••••abcd'].join('\n'), stored), ['-y', ' x ', '--t=••••abcd'])
})

test('urlOf never trims or touches a masked url, and trims a plain one', () => {
  assert.equal(urlOf('https://u:••••x@h.com/a/••••yy?k=••••zz '), 'https://u:••••x@h.com/a/••••yy?k=••••zz ')
  assert.equal(urlOf('  https://h.com/mcp '), 'https://h.com/mcp')
})

test('hasMasked finds a mask anywhere in the texts', () => {
  assert.equal(hasMasked(['a', 'B=••••x']), true)
  assert.equal(hasMasked(['a', 'b']), false)
  assert.match(maskedHint(), /typing its hidden values again/)
})
