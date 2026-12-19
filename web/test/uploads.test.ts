// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_SCOPE, scopeChoices, scopeOf } from '../src/magi/fileScope.ts'

test('scope choice appears only when talking to one Magus', () => {
  // To all three: no choice, every file is shared.
  assert.equal(scopeChoices(null), null)
  assert.equal(scopeOf(null, 'magus'), 'shared')
  // To one Magus: "This Magus only" or "Shared", Shared first and by default.
  assert.deepEqual(scopeChoices('casper'), [
    { value: 'shared', label: 'Shared' },
    { value: 'magus', label: 'This Magus only' },
  ])
  assert.equal(DEFAULT_SCOPE, 'shared')
  assert.equal(scopeOf('casper', 'shared'), 'shared')
  assert.equal(scopeOf('casper', 'magus'), 'casper')
})
