// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deletesFor } from '../src/magi/deletes.ts'

test("delete placement: a Magus's view offers only that Magus's private exchange (the whole Conversation is deleted from the Conversations page)", () => {
  for (const id of ['melchior', 'balthasar', 'casper'] as const) {
    const one = deletesFor(id)
    assert.deepEqual(one.map((d) => [d.kind, d.magus]), [['private', id]])
    assert.equal(one[0]!.label, `Delete ${id.toUpperCase()}'s private exchange`)
    // Every delete asks first, in the page, with its own question and confirming button.
    assert.ok(one[0]!.question.endsWith('?'))
    assert.ok(one[0]!.yes.length > 0)
  }
})
