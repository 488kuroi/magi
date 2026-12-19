// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ApiAgent } from '../src/settings/agentsForm.ts'
import { dirty, modelOptions, storedErrors, switchAgent, switchSynthAgent, synthOf, synthStatus, type MagiConfig } from '../src/settings/magiForm.ts'

const cfg = (): MagiConfig => ({
  general: 'G',
  magi: {
    melchior: { agent: 'claude', model: 'haiku', role: 'r1', advanced: { claude: '{"a":1}', codex: 'x = 1', gemini: '{"g":2}' } },
    balthasar: { agent: 'claude', model: 'haiku', role: 'r2', advanced: { claude: '', codex: '', gemini: '' } },
    casper: { agent: 'claude', model: 'haiku', role: 'r3', advanced: { claude: '', codex: '', gemini: '' } },
  },
  synthesizer: null,
})

const CODEX_MODELS = ['gpt-5.4-mini', 'gpt-5.4', 'gpt-5.5']

test('switchAgent changes agent and takes the first listed model, keeping every kind\'s advanced text', () => {
  const c = cfg()
  const n = switchAgent(c, 'melchior', 'codex', CODEX_MODELS)
  assert.equal(n.magi.melchior.agent, 'codex')
  assert.equal(n.magi.melchior.model, 'gpt-5.4-mini')
  assert.deepEqual(n.magi.melchior.advanced, c.magi.melchior.advanced)
  assert.equal(n.magi.melchior.role, 'r1')
  assert.equal(n.magi.casper, c.magi.casper)
  assert.equal(c.magi.melchior.agent, 'claude', 'input is not mutated')
  const back = switchAgent(n, 'melchior', 'claude', null)
  assert.equal(back.magi.melchior.advanced.claude, '{"a":1}')
})

test('switchAgent keeps the saved model when the new agent lists it', () => {
  const c = cfg()
  c.magi.melchior.model = 'gpt-5.5'
  assert.equal(switchAgent(c, 'melchior', 'codex', CODEX_MODELS).magi.melchior.model, 'gpt-5.5')
})

test('switchAgent empties the model when the new agent lists none (free text: the agent\'s default)', () => {
  const c = cfg()
  assert.equal(switchAgent(c, 'melchior', 'grok', null).magi.melchior.model, '')
  assert.equal(switchAgent(c, 'melchior', 'grok', []).magi.melchior.model, '')
  assert.equal(switchAgent(c, 'melchior', 'grok', null).magi.melchior.agent, 'grok')
})

test('dirty is true only on a change', () => {
  const a = cfg()
  assert.equal(dirty(a, cfg()), false)
  const b = cfg()
  b.magi.casper.advanced.gemini = '{}'
  assert.equal(dirty(a, b), true)
  const c = cfg()
  c.general = 'H'
  assert.equal(dirty(a, c), true)
})

const agent = (models: string[] | null): ApiAgent => ({
  id: 'claude',
  registryId: 'claude-acp',
  name: 'Claude Code',
  version: '0.9.0',
  status: 'installed',
  tested: true,
  keyPresent: true,
  keyFile: 'anthropic.key',
  keyPath: '/x/anthropic.key',
  usedBy: [],
  models,
  update: null,
})

test('modelOptions lists the agent\'s models and keeps a saved model that is not among them first (E1)', () => {
  assert.deepEqual(modelOptions(agent(['haiku', 'sonnet', 'opus']), 'sonnet'), ['haiku', 'sonnet', 'opus'])
  assert.deepEqual(modelOptions(agent(['haiku', 'sonnet', 'opus']), 'claude-old-9'), ['claude-old-9', 'haiku', 'sonnet', 'opus'])
  assert.deepEqual(modelOptions(agent(['haiku', 'sonnet', 'opus']), ''), ['haiku', 'sonnet', 'opus'])
})

test('modelOptions is null (a free text field) when the agent lists no models or is unknown', () => {
  assert.equal(modelOptions(agent(null), 'opus'), null)
  assert.equal(modelOptions(agent([]), 'opus'), null)
  assert.equal(modelOptions(undefined, 'opus'), null)
})

test('storedErrors reads the errors the server sent with the config, and never invents any (A12)', () => {
  assert.deepEqual(storedErrors({}), [])
  assert.deepEqual(storedErrors({ errors: ['casper claude: the saved text does not parse: x'] }), ['casper claude: the saved text does not parse: x'])
})

// Spec 2026-12-09-synthesizer-any-agent: Settings > Magi > SYNTHESIZER, agent plus model, default Melchior's agent.
test("synthOf: none saved is Melchior's agent and model; a saved one is itself", () => {
  const c = cfg()
  c.magi.melchior.agent = 'codex'
  c.magi.melchior.model = 'gpt-5.4-mini'
  assert.deepEqual(synthOf(c), { agent: 'codex', model: 'gpt-5.4-mini', saved: false })
  c.synthesizer = { agent: 'gemini', model: '' }
  assert.deepEqual(synthOf(c), { agent: 'gemini', model: '', saved: true })
})

test('switchSynthAgent saves the choice: the model stays when the agent lists it, else the first listed, else empty; dirty sees it', () => {
  const c = cfg()
  const n = switchSynthAgent(c, 'codex', CODEX_MODELS)
  assert.deepEqual(n.synthesizer, { agent: 'codex', model: 'gpt-5.4-mini' })
  assert.equal(c.synthesizer, null, 'input is not mutated')
  assert.equal(dirty(c, n), true)
  assert.deepEqual(switchSynthAgent(cfg(), 'claude', ['haiku', 'sonnet']).synthesizer, { agent: 'claude', model: 'haiku' })
  assert.deepEqual(switchSynthAgent(cfg(), 'grok', null).synthesizer, { agent: 'grok', model: '' })
})

test('synthStatus: ready when its agent can run; else the agent and why (not installed, no key)', () => {
  const name = (id: string) => ({ claude: 'Claude Code', codex: 'Codex' })[id] ?? id
  const c = cfg()
  assert.deepEqual(synthStatus(c, { claude: { available: true } }, name), { ok: true, text: 'Claude Code is ready' })
  c.synthesizer = { agent: 'codex', model: 'gpt-5.5' }
  assert.deepEqual(synthStatus(c, { claude: { available: true }, codex: { available: false, why: 'no key: set it on Settings > Agents, or put it in /k/openai.key' } }, name), {
    ok: false,
    text: 'Codex cannot answer: no key: set it on Settings > Agents, or put it in /k/openai.key',
  })
  assert.deepEqual(synthStatus(c, {}, name), { ok: false, text: 'Codex cannot answer: unavailable' })
})
