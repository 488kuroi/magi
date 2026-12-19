// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyMessage, changeLine, changesSummary, createFolderSync, folderButton, type FolderView, parseFolderView, refreshesFolder } from '../src/magi/live/folderApply.ts'
import { mergeLine } from '../src/magi/live/mergeLine.ts'

const SHA = 'a'.repeat(40)
const view = (over: object = {}) => ({ kind: 'folder' as const, sha: SHA, changes: [{ path: 'a.txt', status: 'M' as const }, { path: 'new/d.txt', status: 'A' as const }], applied: false, ...over })

test('parseFolderView keeps a well-formed answer and drops anything else', () => {
  assert.deepEqual(parseFolderView(view()), view())
  assert.deepEqual(parseFolderView({ kind: 'git', sha: null, changes: [], applied: false }), { kind: 'git', sha: null, changes: [], applied: false })
  assert.equal(parseFolderView(null), null)
  assert.equal(parseFolderView({ kind: 'folder', sha: 'HEAD', changes: [], applied: false }), null)
  assert.deepEqual(parseFolderView({ ...view(), changes: [{ path: 'x', status: 'Q' }, { path: 'y', status: 'D' }] })?.changes, [{ path: 'y', status: 'D' }])
})

test('folderButton: hidden for a git Conversation, before a merge and with nothing changed; Applied once applied', () => {
  assert.equal(folderButton(null).show, false)
  assert.equal(folderButton({ kind: 'git', sha: null, changes: [], applied: false }).show, false)
  assert.equal(folderButton(view({ sha: null, changes: [] })).show, false)
  assert.equal(folderButton(view({ changes: [] })).show, false)
  assert.deepEqual(folderButton(view()), { show: true, label: 'Apply to folder', disabled: false })
  assert.deepEqual(folderButton(view({ applied: true })), { show: true, label: 'Applied', disabled: true })
})

test('changesSummary and changeLine', () => {
  assert.equal(changesSummary(view()), '2 files changed')
  assert.equal(changesSummary(view({ changes: [{ path: 'a', status: 'D' }] })), '1 file changed')
  assert.equal(changeLine({ path: 'new/d.txt', status: 'A' }), 'A  new/d.txt')
})

test('applyMessage: written, no-op, stale, conflicts with their reasons', () => {
  assert.deepEqual(applyMessage({ ok: true, written: 3 }), { ok: true, text: 'Applied 3 files to the folder.', lines: [] })
  assert.deepEqual(applyMessage({ ok: true, written: 1 }), { ok: true, text: 'Applied 1 file to the folder.', lines: [] })
  assert.deepEqual(applyMessage({ ok: true, written: 0 }), { ok: true, text: 'Already applied: nothing to write.', lines: [] })
  assert.deepEqual(applyMessage({ ok: false, conflicts: [], stale: true }), {
    ok: false,
    text: 'The merged version changed since you looked. The list is refreshed: check it and press Apply again.',
    lines: [],
  })
  assert.deepEqual(applyMessage({ ok: false, conflicts: [{ path: 'a.txt', why: 'you changed it since this Conversation began' }, { path: '.env', why: 'a file is already there' }] }), {
    ok: false,
    text: 'Nothing was written: 2 paths collide with the folder.',
    lines: ['a.txt: you changed it since this Conversation began', '.env: a file is already there'],
  })
})

test('refreshesFolder: a plain-folder merge or an Apply makes the card read the changes again', () => {
  assert.equal(refreshesFolder({ type: 'merge-done', folder: true }), true)
  assert.equal(refreshesFolder({ type: 'folder-applied', sha: SHA, written: 1 }), true)
  assert.equal(refreshesFolder({ type: 'merge-done', branch: 'magi/c1' }), false)
  assert.equal(refreshesFolder({ type: 'system', text: 'x' }), false)
})

test('merge-done for a plain folder names no branch', () => {
  assert.equal(mergeLine({ type: 'merge-done', branch: 'magi/c1', folder: true, single: false, applied: 3, rejected: 1 }), 'MERGE · merged version kept by MAGI, 3 applied, 1 rejected: Apply to folder to take it')
  assert.equal(mergeLine({ type: 'merge-done', branch: 'magi/c1', folder: true, single: true, magus: 'casper', applied: 0, rejected: 0 }), "MERGE · CASPER's version kept by MAGI: Apply to folder to take it")
  assert.equal(mergeLine({ type: 'folder-applied', sha: SHA, written: 1 }), null)
})

// Review m9: the replay fires one refresh per stored merge or Apply; answers must never land out of order.
test('createFolderSync: a burst of refreshes is one request plus one after it, and an older answer never replaces a newer one', async () => {
  const pending: Array<{ url: string; answer: (v: object) => void }> = []
  const fetchFn = (url: string) => new Promise<Response>((resolve) => pending.push({ url, answer: (v) => resolve(new Response(JSON.stringify(v), { status: 200 })) }))
  const seen: Array<FolderView | null> = []
  const sync = createFolderSync(fetchFn, (v) => void seen.push(v))
  sync.setConv('c1')
  for (let i = 0; i < 5; i++) void sync.refresh()
  assert.equal(pending.length, 1)
  pending[0]!.answer(view({ sha: 'b'.repeat(40) }))
  await new Promise((r) => setTimeout(r, 0))
  // The burst after the first request: exactly one more, sent once the first answered.
  assert.equal(pending.length, 2)
  pending[1]!.answer(view({ applied: true }))
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(pending.length, 2)
  assert.deepEqual(seen.at(-1), view({ applied: true }))
})

test('createFolderSync: an answer for a Conversation left meanwhile is dropped, and the new one is read', async () => {
  const pending: Array<{ url: string; answer: (v: object) => void }> = []
  const fetchFn = (url: string) => new Promise<Response>((resolve) => pending.push({ url, answer: (v) => resolve(new Response(JSON.stringify(v), { status: 200 })) }))
  const seen: Array<FolderView | null> = []
  const sync = createFolderSync(fetchFn, (v) => void seen.push(v))
  sync.setConv('c1')
  void sync.refresh()
  sync.setConv('c2')
  void sync.refresh()
  pending[0]!.answer(view({ sha: 'c'.repeat(40) }))
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(pending[1]?.url, '/api/conversations/c2/folder-changes')
  pending[1]!.answer(view())
  await new Promise((r) => setTimeout(r, 0))
  assert.deepEqual(seen, [null, null, view()])
})
