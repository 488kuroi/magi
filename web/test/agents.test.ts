// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addChoices, agentKeyError, agentNote, keyCheckView, removeConfirmText, customArgs, customFormError, keyFormError, keyText, registryNote, removeBlock, rowError, staleModels, statusOf, type ApiAgent, type RegistryAgent } from '../src/settings/agentsForm.ts'

const row = (p: Partial<ApiAgent>): ApiAgent => ({
  id: 'claude',
  registryId: 'claude-acp',
  name: 'Claude Code',
  version: '',
  status: 'not installed',
  tested: true,
  keyPresent: false,
  keySource: null,
  keySavedAt: null,
  keyFile: 'anthropic.key',
  keyPath: '/Users/u/.magi/anthropic.key',
  usedBy: [],
  models: null,
  modelsError: null,
  modelsStale: false,
  update: null,
  ...p,
})
const reg = (id: string, name = id): RegistryAgent => ({ id, name, version: '1.0.0', description: `${name} agent`, distribution: {} })

test('keyFormError: an empty or invalid key variable, or a key file with / is refused with a message', () => {
  assert.equal(keyFormError('', 'grok.key'), 'Key variable is required')
  assert.equal(keyFormError('  ', 'grok.key'), 'Key variable is required')
  assert.equal(keyFormError('XAI KEY', 'grok.key'), 'Key variable must be letters, digits, . _ -')
  assert.equal(keyFormError('XAI_API_KEY', ''), 'Key file is required')
  assert.equal(keyFormError('XAI_API_KEY', '../grok.key'), 'Key file must be a file name in the MAGI data folder, without /')
  assert.equal(keyFormError('XAI_API_KEY', 'keys/grok.key'), 'Key file must be a file name in the MAGI data folder, without /')
  assert.equal(keyFormError('XAI_API_KEY', 'grok.txt'), 'Key file must be a plain file name like my-agent.key (letters, digits, -)')
  assert.equal(keyFormError('XAI_API_KEY', 'grok.key'), null)
})

test('customFormError checks the id and the command, then the key fields', () => {
  const ok = { id: 'my-agent', command: 'my-agent', keyEnv: 'MY_KEY', keyFile: 'my-agent.key' }
  assert.equal(customFormError(ok), null)
  assert.equal(customFormError({ ...ok, id: '' }), 'Id is required')
  assert.equal(customFormError({ ...ok, id: '-x' }), 'Id must be letters, digits, . _ - and start with a letter or digit')
  assert.equal(customFormError({ ...ok, command: ' ' }), 'Command is required')
  assert.equal(customFormError({ ...ok, keyFile: 'a/b.key' }), 'Key file must be a file name in the MAGI data folder, without /')
})

test('customArgs: one argument per line, blank lines dropped', () => {
  assert.deepEqual(customArgs('--acp\n\n  --verbose  \n'), ['--acp', '--verbose'])
  assert.deepEqual(customArgs(''), [])
})

test('statusOf: every not-installed agent offers Install; a row left as "to install in Docker" shows it too', () => {
  assert.deepEqual(statusOf(row({})), { label: 'not installed', level: 'warn', canInstall: true })
  assert.deepEqual(statusOf(row({ status: 'installed', version: '0.9.0' })), { label: 'installed', level: 'ok', canInstall: false })
  assert.deepEqual(statusOf(row({ id: 'gemini' })), { label: 'not installed', level: 'warn', canInstall: true })
  assert.deepEqual(statusOf(row({ id: 'grok', status: 'to install in Docker' })), { label: 'not installed', level: 'warn', canInstall: true })
})

test('no agent row is greyed "starts only in Docker": no row has a where, nothing says Docker only', () => {
  const rows = [row({}), row({ id: 'gemini', status: 'to install in Docker' }), row({ id: 'mine', registryId: null, status: 'installed' })]
  for (const r of rows) {
    assert.equal('where' in r, false)
    assert.doesNotMatch(JSON.stringify(statusOf(r)), /Docker/)
  }
})

test('removeBlock: removal is blocked while a Magus uses the agent, and impossible for an agent not added', () => {
  assert.equal(removeBlock(row({ status: 'installed', usedBy: ['melchior', 'casper'] })), 'in use by MELCHIOR, CASPER')
  assert.equal(removeBlock(row({ status: 'installed' })), null)
  assert.equal(removeBlock(row({})), 'not installed')
})

test('registryNote: offline with no copy, offline with a copy, or online', () => {
  assert.equal(registryNote({ agents: [], fetchedAt: null, error: 'registry: timed out after 10 s' }), 'registry not available')
  assert.equal(registryNote({ agents: [reg('grok')], fetchedAt: '2026-11-23T14:05:00.000Z', error: 'registry: HTTP 500' }), 'copy from 2026-11-23')
  assert.equal(registryNote({ agents: [reg('grok')], fetchedAt: '2026-11-24T08:00:00.000Z' }), null)
})

test('addChoices: a MAGI host entry installs in one click, every not-installed MAGI entry has Install, others ask for the key, added ones say so', () => {
  const rows = [
    row({}),
    row({ id: 'codex', registryId: 'codex-acp', name: 'Codex', status: 'installed', version: '0.5.0' }),
    row({ id: 'gemini', registryId: 'gemini', name: 'Gemini CLI', status: 'not installed' }),
    row({ id: 'qwen', registryId: null, name: 'Qwen', status: 'to install in Docker' }),
  ]
  const choices = addChoices([reg('claude-acp'), reg('codex-acp'), reg('gemini'), reg('qwen'), reg('grok')], rows)
  assert.deepEqual(
    choices.map((c) => [c.agent.id, c.kind, c.magiId]),
    [
      ['claude-acp', 'install', 'claude'],
      ['codex-acp', 'added', 'codex'],
      ['gemini', 'install', 'gemini'],
      ['qwen', 'install', 'qwen'],
      ['grok', 'form', null],
    ],
  )
})

test('I3 staleModels: the rows whose models MAGI lists on its own (server says stale), each id once per page', () => {
  const rows = [row({ id: 'claude', status: 'installed', modelsStale: true }), row({ id: 'codex', status: 'installed' }), row({ id: 'x', modelsStale: true })]
  const tried = new Set<string>()
  assert.deepEqual(staleModels(rows, tried), ['claude', 'x'])
  assert.deepEqual([...tried], ['claude', 'x'])
  // Read again while still stale (for example the listing failed on the network): not tried a second time.
  assert.deepEqual(staleModels(rows, tried), [])
})

test('I3 rowError: the error of the last action on the page, else why the last (automatic) model listing failed, shown once', () => {
  assert.equal(rowError(row({}), undefined), null)
  assert.equal(rowError(row({ modelsError: 'models: initialize failed: auth required' }), undefined), 'models: initialize failed: auth required')
  // A manual Refresh that failed: the page error and the row's modelsError are the same text, shown once.
  assert.equal(rowError(row({ modelsError: 'models: x' }), 'models: x'), 'models: x')
  assert.equal(rowError(row({ modelsError: 'models: x' }), 'in use by MELCHIOR'), 'in use by MELCHIOR')
})

// Spec 2026-12-09-agent-keys-in-page.
test('agentKeyError: an empty key or one with whitespace inside is refused; the edges do not count', () => {
  assert.equal(agentKeyError(''), 'Paste the API key first')
  assert.equal(agentKeyError('   \n'), 'Paste the API key first')
  assert.equal(agentKeyError('sk-proj abc'), 'The key has spaces or line breaks inside: paste the key alone')
  assert.equal(agentKeyError('sk-proj\nabc'), 'The key has spaces or line breaks inside: paste the key alone')
  assert.equal(agentKeyError('sk\tabc'), 'The key has spaces or line breaks inside: paste the key alone')
  assert.equal(agentKeyError('  sk-proj-abc \n'), null)
})

test('keyText: which key is in use, never the key; the page key says when it was saved', () => {
  assert.equal(keyText(row({ keyPresent: true, keySource: 'page', keySavedAt: '2026-12-09T10:11:12.000Z' })), 'key set · saved on 2026-12-09 · from the page')
  assert.equal(keyText(row({ keyPresent: true, keySource: 'file', keyFile: 'openai.key', keyPath: '/k/openai.key' })), 'key set · from file openai.key (/k/openai.key)')
  assert.equal(keyText(row({ keyPresent: false, keySource: null })), 'no key · paste it below, or put it in /Users/u/.magi/anthropic.key')
})

// Coordinator fixes 1 and 5: what Save's answer shows next to the key field.
test('keyCheckView: Key OK only for a checked key; not checked for an agent with no check; a failure is an error, the key saved', () => {
  assert.deepEqual(keyCheckView({ status: 'ok' }), { level: 'ok', text: 'Key OK' })
  assert.deepEqual(keyCheckView({ status: 'unchecked' }), { level: 'warn', text: 'Key saved (not checked)' })
  assert.deepEqual(keyCheckView({ status: 'failed', error: 'key rejected' }), { level: 'err', text: 'Key saved, but the check failed: key rejected' })
  assert.deepEqual(keyCheckView({ status: 'failed', error: 'npm exploded' }), { level: 'err', text: 'Key saved, but the check failed: npm exploded' })
})

// User 2026-12-09: Remove deletes everything about the agent; the confirmation lists it, and says the key file is not touched.
test('removeConfirmText lists what Remove deletes and says the key file stays', () => {
  assert.equal(
    removeConfirmText(row({ name: 'Kimi', keyFile: 'kimi.key', status: 'installed' })),
    'Remove Kimi? This deletes its installed files, its saved key, its model list and check status, and each Magus\'s preset for it. A Synthesizer set to it goes back to Melchior\'s agent. The key file kimi.key in your keys folder is not touched.',
  )
})

test('agentNote: the Codex card says Codex runs commands without asking and which MAGI boundaries apply (decision A, 2026-12-09); no note for others', () => {
  assert.equal(agentNote({ id: 'codex' }), "Codex runs commands without asking; MAGI's boundaries apply (own user, own copy, Apply to change your Project)")
  for (const id of ['claude', 'gemini', 'kimi-code']) assert.equal(agentNote({ id }), null)
})
