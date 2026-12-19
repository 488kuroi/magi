// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import config from '../vite.config.ts'

// W-09: the Vite dev page (5173) may not be framed by another page, like the MAGI server's own pages.
test('the dev server forbids framing: X-Frame-Options and frame-ancestors', () => {
  const headers = (config as { server?: { headers?: Record<string, string> } }).server?.headers ?? {}
  assert.equal(headers['X-Frame-Options'], 'DENY')
  assert.match(headers['Content-Security-Policy'] ?? '', /frame-ancestors 'none'/)
})
