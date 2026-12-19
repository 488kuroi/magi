import { test } from 'node:test'
import assert from 'node:assert/strict'
import { autoFrom } from '../src/magi/live/autoState.ts'

test('autoFrom defaults to true and follows the last auto event', () => {
  assert.equal(autoFrom([]), true)
  assert.equal(autoFrom([{ type: 'user' }]), true)
  assert.equal(autoFrom([{ type: 'auto', on: false }, { type: 'say' }]), false)
  assert.equal(autoFrom([{ type: 'auto', on: false }, { type: 'auto', on: true }]), true)
})
