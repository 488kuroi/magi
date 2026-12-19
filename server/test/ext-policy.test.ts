import { describe, expect, test } from 'vitest'
import { extDecision } from '../src/runtime/extPolicy.js'

describe('extDecision', () => {
  test('the server hints come first: readOnlyHint passes, destructiveHint asks', () => {
    expect(extDecision('delete_x', { readOnlyHint: true })).toBe('pass')
    expect(extDecision('get_x', { destructiveHint: true })).toBe('ask')
  })

  test('with no hints, a write-like name asks and a read-like name passes', () => {
    expect(extDecision('create_issue', null)).toBe('ask')
    expect(extDecision('list_issues', null)).toBe('pass')
    expect(extDecision('getIssue', null)).toBe('pass')
    expect(extDecision('jira__create_issue', null)).toBe('ask')
    expect(extDecision('jira__search_issues', {})).toBe('pass')
  })

  test('anything else asks', () => {
    expect(extDecision('frobnicate', null)).toBe('ask')
    expect(extDecision('get_and_delete', null)).toBe('ask')
    expect(extDecision('get_x', { readOnlyHint: false })).toBe('ask')
    expect(extDecision('', null)).toBe('ask')
    // Only the spec goal 5 words count: anything else asks.
    for (const n of ['db__query', 'pg__query', 'db__find', 'x__show_status', 'x__view_page', 'x__count_rows', 'x__get_deployment']) expect(extDecision(n, null), n).toBe('ask')
    expect(extDecision('x__execute_sql', null)).toBe('ask')
    // Fix round 3: the extended write words, and the first token must be a read word.
    expect(extDecision('x__search_and_destroy', null)).toBe('ask')
    expect(extDecision('x__get_write', null)).toBe('ask')
    expect(extDecision('x__issues_list', null)).toBe('ask')
    expect(extDecision('x__getRefund', null)).toBe('ask')
    expect(extDecision('x__list_issues', null)).toBe('pass')
    expect(extDecision('x__get_x', null)).toBe('pass')
  })

  test('fix round 4: the added write words ask, and a non-ASCII name always asks', () => {
    for (const w of ['eval', 'shutdown', 'restart', 'terminate', 'unlink', 'stop', 'start', 'reset', 'clear', 'flush', 'revert', 'rollback', 'import', 'export', 'sync'])
      expect(extDecision(`x__get_${w}`, null), w).toBe('ask')
    for (const n of ['x__getExport', 'x__readAndFlush', 'x__search_and_reset', 'x__get_and_clear', 'x__get_terminate', 'x__fetch_restart', 'x__read_eval', 'x__get_shutdown'])
      expect(extDecision(n, null), n).toBe('ask')
    expect(extDecision('x__get_ünlink', null)).toBe('ask')
    expect(extDecision('x__list_issues​', null)).toBe('ask')
    // Decision: the non-ASCII check comes before the hints (fail closed).
    expect(extDecision('x__get_ünlink', { readOnlyHint: true })).toBe('ask')
    expect(extDecision('x__list_issues', null)).toBe('pass')
  })

  test('D1: chmod, chown, reboot, disable, enable and sql words ask, in any position', () => {
    for (const n of ['x__chmod', 'x__read_then_chmod', 'x__list_chown', 'x__list_reboot', 'x__list_disable', 'x__enable_feature', 'x__get_sql', 'x__listSqlTables', 'x__sqlite_read', 'x__read_chmodX', 'x__read_sQl', 'x__list_reenable', 'x__read_unchmod', 'x__listReboot2'])
      expect(extDecision(n, null), n).toBe('ask')
    for (const n of ['x__list_drafts', 'x__get_issue', 'x__search_pages']) expect(extDecision(n, null), n).toBe('pass')
  })
})
