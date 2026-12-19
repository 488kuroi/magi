import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { DEFAULT_ROLES } from '../src/config/defaults.js'
import * as roles from '../src/runtime/roles.js'

const src = (p: string) => readFileSync(join(__dirname, '..', 'src', p), 'utf8')

describe('one source for shared tables (A1, A9, A10, A11)', () => {
  test('the role texts live only in config/defaults.ts (A1, A11)', () => {
    expect('ROLES' in roles).toBe(false)
    expect(DEFAULT_ROLES.melchior).toMatch(/^You are MELCHIOR, the Engineering Magus\./)
    for (const t of Object.values(DEFAULT_ROLES)) expect(t).toContain('Before any tool call that changes files or runs a command')
    expect(src('runtime/roles.ts')).not.toContain('Own correctness')
  })
  test('conversation.ts has no key file table of its own (A9)', () => {
    expect(src('runtime/conversation.ts')).not.toMatch(/anthropic\.key/)
  })
  test('sessionOf derives its agent names from AGENT_KINDS (A10)', () => {
    expect(src('runtime/conversation.ts')).not.toContain('codex|gemini')
  })
  test('the 5-minute MCP timeout limit is defined once, in store/mcps.ts (m6)', () => {
    expect(src('mcps/client.ts')).not.toMatch(/300_?000/)
    expect(src('mcps/client.ts')).toContain('TIMEOUT_MAX_MS')
    expect(src('store/mcps.ts').match(/300_?000/g)).toHaveLength(1)
  })
  test('Config has no unused magusModel (A11)', () => {
    expect(src('config.ts')).not.toContain('magusModel')
  })
})
