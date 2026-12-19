// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentLabel, UNKNOWN_AGENT } from '../src/magi/live/agentLabel.ts'

test('the card names the agent the server launched: BALTHASAR on Gemini is not CLAUDE CODE · HAIKU', () =>
  assert.deepEqual(agentLabel({ type: 'agent', magus: 'balthasar', kind: 'gemini', name: 'Gemini CLI', model: 'gemini-2.5-flash' }), { agent: 'Gemini CLI', provider: 'Google', model: 'gemini-2.5-flash' }))
test('Claude and Codex providers', () => {
  assert.deepEqual(agentLabel({ type: 'agent', kind: 'claude', name: 'Claude Code', model: 'haiku' }), { agent: 'Claude Code', provider: 'Anthropic', model: 'haiku' })
  assert.equal(agentLabel({ type: 'agent', kind: 'codex', name: 'Codex', model: 'gpt-5' }).provider, 'OpenAI')
})
test("an installed agent keeps its own name; a model the agent does not report is shown as its default model", () => {
  assert.deepEqual(agentLabel({ type: 'agent', kind: 'my-agent', name: 'my-agent', model: null }), { agent: 'my-agent', provider: '—', model: 'default model' })
  assert.equal(agentLabel({ type: 'agent', kind: 'claude', name: 'Claude Code', model: '' }).model, 'default model')
})
test('fix round 1: at the start (no model reported yet) the card names the agent and no model, never a saved one', () =>
  assert.deepEqual(agentLabel({ type: 'agent', kind: 'my-agent', name: 'my-agent' }), { agent: 'my-agent', provider: '—', model: '—' }))
test('before any start nothing is guessed', () => assert.deepEqual(UNKNOWN_AGENT, { agent: '—', provider: '—', model: '—' }))
// S-11: a resumed session that names no model: the server re-sends the earlier model with resumed: true.
test('a model re-sent for a resumed session is marked as resumed', () => {
  assert.equal(agentLabel({ type: 'agent', kind: 'gemini', name: 'Gemini CLI', model: 'gemini-2.5-pro', resumed: true }).model, 'gemini-2.5-pro (resumed)')
  assert.equal(agentLabel({ type: 'agent', kind: 'gemini', name: 'Gemini CLI', model: 'gemini-2.5-pro' }).model, 'gemini-2.5-pro')
})
