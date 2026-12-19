// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_FILTER, isChecked, isDefault, needsLossyConfirm, toggle, type FilterOptions } from '../src/tickets/filter.ts'

const OPTS: FilterOptions = {
  trackers: [
    { source: 'linear', count: 3, approximate: false },
    { source: 'jira', count: 2, approximate: true },
  ],
  projects: [
    { id: 'linear:488', source: 'linear', key: '488', name: 'Team' },
    { id: 'jira:KAN', source: 'jira', key: 'KAN', name: 'Kanban' },
  ],
  statuses: [
    { name: 'Todo', closed: false, ids: {} },
    { name: 'In Progress', closed: false, ids: {} },
    { name: 'Done', closed: true, ids: {} },
  ],
  me: {},
}
const TRACKERS = ['linear', 'jira']
const NAMES = ['Todo', 'In Progress', 'Done']
const OPEN = ['Todo', 'In Progress']

test('unchecking a tracker from all leaves the others; checking it back is all again', () => {
  const f = toggle(DEFAULT_FILTER, 'trackers', 'jira', TRACKERS)
  assert.deepEqual(f.trackers, ['linear'])
  assert.equal(toggle(f, 'trackers', 'jira', TRACKERS).trackers, 'all')
})

test('projects follow the same rule', () => {
  const f = toggle(DEFAULT_FILTER, 'projects', 'jira:KAN', ['linear:488', 'jira:KAN'])
  assert.deepEqual(f.projects, ['linear:488'])
  assert.equal(toggle(f, 'projects', 'jira:KAN', ['linear:488', 'jira:KAN']).projects, 'all')
})

test('unchecking an open status gives the open names minus it; checking a closed one adds it', () => {
  const f = toggle(DEFAULT_FILTER, 'statuses', 'Todo', NAMES, OPEN)
  assert.deepEqual(f.statuses, ['In Progress'])
  const g = toggle(DEFAULT_FILTER, 'statuses', 'Done', NAMES, OPEN)
  assert.deepEqual(g.statuses, ['Todo', 'In Progress', 'Done'])
  assert.equal(toggle(g, 'statuses', 'Done', NAMES, OPEN).statuses, 'open')
})

test('open means every non-closed status is checked', () => {
  assert.equal(isChecked(DEFAULT_FILTER, 'statuses', 'Todo', OPTS), true)
  assert.equal(isChecked(DEFAULT_FILTER, 'statuses', 'Done', OPTS), false)
  assert.equal(isChecked({ ...DEFAULT_FILTER, statuses: ['Done'] }, 'statuses', 'Done', OPTS), true)
  assert.equal(isChecked(DEFAULT_FILTER, 'trackers', 'jira', OPTS), true)
  assert.equal(isChecked({ ...DEFAULT_FILTER, trackers: ['linear'] }, 'trackers', 'jira', OPTS), false)
})

test('isDefault', () => {
  assert.equal(isDefault(DEFAULT_FILTER), true)
  assert.equal(isDefault({ ...DEFAULT_FILTER, mine: true }), false)
  assert.equal(isDefault({ ...DEFAULT_FILTER, trackers: ['linear', 'jira'] }), false)
})

test('the lossy warning is for Jira text with parts MAGI cannot write back', () => {
  assert.equal(needsLossyConfirm('jira', ['panel']), true)
  assert.equal(needsLossyConfirm('jira', []), false)
  assert.equal(needsLossyConfirm('linear', ['panel']), false)
})
