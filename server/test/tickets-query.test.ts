import { describe, expect, test } from 'vitest'
import { jiraJql, linearFilter, parseTicketRef } from '../src/tickets/query.js'
import type { TicketFilter } from '../src/tickets/types.js'

const DEF: TicketFilter = { mine: false, unassigned: false, trackers: 'all', projects: 'all', statuses: 'open', text: '' }
const f = (p: Partial<TicketFilter>): TicketFilter => ({ ...DEF, ...p })

describe('linearFilter', () => {
  test('default: the open states only', () => {
    expect(linearFilter(DEF, 'me1', ['s1', 's2'])).toEqual({ state: { id: { in: ['s1', 's2'] } } })
  })
  test('no state ids means no state clause', () => {
    expect(linearFilter(DEF, 'me1', null)).toEqual({})
  })
  test('assigned to me', () => {
    expect(linearFilter(f({ mine: true }), 'me1', null)).toEqual({ assignee: { id: { eq: 'me1' } } })
  })
  test('unassigned', () => {
    expect(linearFilter(f({ unassigned: true }), 'me1', null)).toEqual({ assignee: { null: true } })
  })
  test('assigned to me or unassigned', () => {
    expect(linearFilter(f({ mine: true, unassigned: true }), 'me1', null)).toEqual({ or: [{ assignee: { id: { eq: 'me1' } } }, { assignee: { null: true } }] })
  })
  test('only the Linear team boxes apply', () => {
    expect(linearFilter(f({ projects: ['linear:488', 'jira:KAN'] }), 'me1', null)).toEqual({ team: { key: { in: ['488'] } } })
  })
  test('text searches the title', () => {
    expect(linearFilter(f({ text: ' login ' }), 'me1', null)).toEqual({ title: { containsIgnoreCase: 'login' } })
  })
})

describe('jiraJql', () => {
  const visible = ['KAN', 'SAM1']
  test('jiraJql uses status ids', () => {
    const q = jiraJql(f({ statuses: ['Da completare'] }), 'acc', ['10000'], visible)
    expect(q).toContain('status in (10000)')
    expect(q).not.toContain('Da completare')
  })
  test('default: every visible project, newest first', () => {
    expect(jiraJql(DEF, 'acc', null, visible)).toBe('project in (KAN, SAM1) ORDER BY updated DESC')
  })
  test('assigned to me', () => {
    expect(jiraJql(f({ mine: true }), 'acc', null, visible)).toContain('assignee = currentUser()')
  })
  test('assigned to me or unassigned', () => {
    expect(jiraJql(f({ mine: true, unassigned: true }), 'acc', null, visible)).toContain('(assignee = currentUser() OR assignee is EMPTY)')
  })
  test('only Jira project boxes apply; with none of them, every visible project', () => {
    expect(jiraJql(f({ projects: ['linear:488', 'jira:KAN'] }), 'acc', null, visible)).toMatch(/^project in \(KAN\) /)
    expect(jiraJql(f({ projects: ['linear:488'] }), 'acc', null, visible)).toMatch(/^project in \(KAN, SAM1\) /)
  })
  test('text with quotes and backslashes is escaped', () => {
    expect(jiraJql(f({ text: 'say "hi" \\o/' }), 'acc', null, visible)).toContain('summary ~ "say \\"hi\\" \\\\o/"')
  })
  test('clauses are joined with AND and the query always ends with the order', () => {
    const q = jiraJql(f({ mine: true, text: 'x' }), 'acc', ['1', '2'], visible)
    expect(q).toBe('project in (KAN, SAM1) AND status in (1, 2) AND assignee = currentUser() AND summary ~ "x" ORDER BY updated DESC')
  })
})

describe('parseTicketRef', () => {
  test('a Linear URL', () => {
    expect(parseTicketRef('https://linear.app/488kuroi/issue/488-12/foo')).toEqual({ source: 'linear', key: '488-12' })
  })
  test('a Jira URL', () => {
    expect(parseTicketRef('https://someone.atlassian.net/browse/KAN-2')).toEqual({ source: 'jira', key: 'KAN-2' })
  })
  test('a bare key, any case', () => {
    expect(parseTicketRef(' kan-2 ')).toEqual({ key: 'KAN-2' })
  })
  test('plain words are not a key', () => {
    expect(parseTicketRef('hello')).toBeNull()
    expect(parseTicketRef('fix login-redirect')).toBeNull()
  })
})
