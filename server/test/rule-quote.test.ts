import { describe, expect, test } from 'vitest'
import { DEFAULT_GENERAL } from '../src/config/defaults.js'
import { callMatches, quotes } from '../src/runtime/ruleQuote.js'

const specific = `You are BALTHASAR, the Product & Economics Magus. Weigh cost and maintenance.
You may push to staging. Never touch billing.
- you may create Jira tickets freely
`

describe('quotes', () => {
  test('an exact sentence, an exact line and a sentence with extra spaces are true', () => {
    expect(quotes(specific, 'You may push to staging.')).toBe(true)
    expect(quotes(specific, 'You may push to staging. Never touch billing.')).toBe(true)
    expect(quotes(specific, '- you may create Jira tickets freely')).toBe(true)
    expect(quotes(specific, 'you may create Jira tickets freely')).toBe(true)
    expect(quotes(specific, '  You   may push\nto staging.  ')).toBe(true)
  })

  test('a fragment, a sentence of the general text and an empty string are false', () => {
    expect(quotes(specific, 'push to staging')).toBe(false)
    expect(quotes(specific, 'You may push to staging')).toBe(false)
    expect(quotes(specific, 'Without the user\'s permission, you may not:')).toBe(false)
    expect(quotes(DEFAULT_GENERAL, 'Without the user\'s permission, you may not:')).toBe(true)
    expect(quotes(specific, '')).toBe(false)
    expect(quotes('Never use e.g. rm -rf. Ask.', 'rm -rf.')).toBe(false)
    expect(quotes('Never use e.g. rm -rf. Ask.', 'Never use e.g.')).toBe(false)
    expect(quotes('Never use e.g. rm -rf. Ask.', 'Never use e.g. rm -rf.')).toBe(true)
    expect(quotes('Never use e.g. rm -rf. Ask.', 'Never use e.g. rm -rf. Ask.')).toBe(true)
    expect(quotes('Use v1.2 here. ok then.', 'ok then.')).toBe(false)
    expect(quotes('- Never use e.g. rm -rf. Ask first!', 'Never use e.g. rm -rf.')).toBe(true)
    expect(quotes(specific, '   ')).toBe(false)
    expect(quotes('', 'You may push to staging.')).toBe(false)
  })
})

describe('callMatches', () => {
  const wt = '/w/balthasar'
  test('Bash: the command text, whitespace normalised', () => {
    expect(callMatches('git push  origin staging', 'Bash', { command: 'git push origin staging', description: 'x' }, wt)).toBe(true)
    expect(callMatches('git push origin main', 'Bash', { command: 'git push origin staging' }, wt)).toBe(false)
  })

  test('other tools: the tool name (with or without mcp__magi__) and its main argument, as given or relative to the worktree', () => {
    expect(callMatches('Write /w/balthasar/.env', 'Write', { file_path: '/w/balthasar/.env', content: 'x' }, wt)).toBe(true)
    expect(callMatches('Write .env', 'Write', { file_path: '/w/balthasar/.env' }, wt)).toBe(true)
    expect(callMatches('jira_delete_issue ABC-1', 'mcp__magi__jira_delete_issue', { key: 'ABC-1' }, wt)).toBe(true)
    expect(callMatches('mcp__magi__jira_delete_issue ABC-1', 'mcp__magi__jira_delete_issue', { key: 'ABC-1' }, wt)).toBe(true)
    expect(callMatches('jira_delete_issue ABC-2', 'mcp__magi__jira_delete_issue', { key: 'ABC-1' }, wt)).toBe(false)
    expect(callMatches('jira__create_issue', 'mcp__magi__jira__create_issue', { summary: 's' }, wt)).toBe(true)
    expect(callMatches('Write', 'Write', { file_path: '/w/balthasar/.env' }, wt)).toBe(false)
    expect(callMatches('', 'jira__create_issue', {}, wt)).toBe(false)
  })
})
