// Run with: node --test web/test/insert.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { insertBlock, isImageFile, placeholderFor, swap } from '../src/tickets/insert.ts'

test('isImageFile: png, jpeg, gif, webp; by extension when the type is empty', () => {
  assert.equal(isImageFile({ name: 'a.png', type: 'image/png' }), true)
  assert.equal(isImageFile({ name: 'shot', type: 'image/webp' }), true)
  assert.equal(isImageFile({ name: 'a.JPEG', type: '' }), true)
  assert.equal(isImageFile({ name: 'a.svg', type: 'image/svg+xml' }), false)
  assert.equal(isImageFile({ name: 'a.heic', type: 'image/heic' }), false)
  assert.equal(isImageFile({ name: 'a.pdf', type: 'application/pdf' }), false)
})

test('insert pads blank lines', () => {
  // mid-line
  assert.deepEqual(insertBlock('ab', 1, 1, 'X'), { text: 'a\n\nX\n\nb', cursor: 6 })
  // at the start of an empty field
  assert.deepEqual(insertBlock('', 0, 0, 'X'), { text: 'X\n\n', cursor: 3 })
  // at the end
  assert.deepEqual(insertBlock('ab', 2, 2, 'X'), { text: 'ab\n\nX\n\n', cursor: 7 })
  // already on its own paragraph
  assert.deepEqual(insertBlock('a\n\n\n\nb', 3, 3, 'X'), { text: 'a\n\nX\n\nb', cursor: 6 })
  // after a single newline
  assert.deepEqual(insertBlock('a\nb', 2, 2, 'X'), { text: 'a\n\nX\n\nb', cursor: 6 })
  // a selection is replaced
  assert.deepEqual(insertBlock('a SEL b', 2, 5, 'X'), { text: 'a \n\nX\n\n b', cursor: 7 })
})

test('two inserts in a row keep their order', () => {
  const one = insertBlock('text', 4, 4, 'A')
  const two = insertBlock(one.text, one.cursor, one.cursor, 'B')
  assert.equal(two.text, 'text\n\nA\n\nB\n\n')
})

test('swap replaces only its own placeholder', () => {
  const p1 = placeholderFor('a.png', 1)
  const p2 = placeholderFor('a.png', 2)
  assert.notEqual(p1, p2)
  const text = `x\n\n${p1}\n\n${p2}\n\ny`
  assert.equal(swap(text, p2, '![a.png](/api/tickets/jira/file?url=2)'), `x\n\n${p1}\n\n![a.png](/api/tickets/jira/file?url=2)\n\ny`)
})

test('a placeholder escapes brackets in the name and is not an image the renderer loads', () => {
  assert.equal(placeholderFor('a [1].png', 3), '![Uploading a \\[1\\].png…](#upload-3)')
})

test('swap with null removes the placeholder and its padding', () => {
  const p = placeholderFor('a.png', 1)
  const { text } = insertBlock('ab', 1, 1, p)
  assert.equal(swap(text, p, null), 'a\n\nb')
  const end = insertBlock('ab', 2, 2, p).text
  assert.equal(swap(end, p, null), 'ab')
  assert.equal(swap(insertBlock('', 0, 0, p).text, p, null), '')
  assert.equal(swap('no placeholder here', p, null), 'no placeholder here')
})
