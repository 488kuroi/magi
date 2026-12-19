// Spec 2026-12-08-requirements-watcher: each active linked Conversation's Ticket is read every 2 minutes while a Magus works in it,
// every 15 minutes while idle; one read per Ticket per tick; a tracker error is logged and retried at the next tick. Fake time only.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { BUSY_MS, createWatcher, IDLE_MS, TICK_MS } from '../src/tickets/watcher.js'

type Row = { convId: string; source: 'jira' | 'linear'; key: string }

function setup(rows: Row[], opts: { working?: Set<string>; fail?: Set<string> } = {}) {
  const reads: string[] = []
  const observed: Array<[string, string]> = []
  const logs: string[] = []
  const working = opts.working ?? new Set<string>()
  const fail = opts.fail ?? new Set<string>()
  const w = createWatcher({
    list: async () => rows,
    read: async (ref) => {
      reads.push(`${ref.source}:${ref.key}`)
      if (fail.has(ref.key)) throw new Error('Jira answered 503')
      return { link: { source: ref.source, key: ref.key, title: 't', url: 'u' }, snap: { title: 't', md: ref.key, files: [] } }
    },
    observe: async (convId, t) => void observed.push([convId, t.link.key]),
    working: (c) => working.has(c),
    log: (l) => void logs.push(l),
  })
  return { w, reads, observed, logs, working, fail }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('watcher', () => {
  test('the first tick reads each Ticket once, for every Conversation linked to it', async () => {
    const h = setup([
      { convId: 'a', source: 'jira', key: 'KAN-31' },
      { convId: 'b', source: 'jira', key: 'KAN-31' },
      { convId: 'c', source: 'linear', key: 'ENG-4' },
    ])
    await h.w.tick()
    expect(h.reads).toEqual(['jira:KAN-31', 'linear:ENG-4'])
    expect(h.observed).toEqual([['a', 'KAN-31'], ['b', 'KAN-31'], ['c', 'ENG-4']])
  })

  test('idle: read again only after 15 minutes; working: after 2 minutes', async () => {
    const h = setup([{ convId: 'a', source: 'jira', key: 'KAN-31' }, { convId: 'b', source: 'jira', key: 'KAN-32' }], { working: new Set(['b']) })
    h.w.start()
    await vi.advanceTimersByTimeAsync(TICK_MS)
    expect(h.reads).toEqual(['jira:KAN-31', 'jira:KAN-32'])
    h.reads.length = 0
    await vi.advanceTimersByTimeAsync(BUSY_MS)
    expect(h.reads).toEqual(['jira:KAN-32'])
    h.reads.length = 0
    await vi.advanceTimersByTimeAsync(IDLE_MS - BUSY_MS)
    expect(h.reads).toContain('jira:KAN-31')
    h.w.stop()
    h.reads.length = 0
    await vi.advanceTimersByTimeAsync(IDLE_MS * 2)
    expect(h.reads).toEqual([])
  })

  test('a tracker error is logged, not a change, and retried at the next tick; the other Tickets are still read', async () => {
    const h = setup([{ convId: 'a', source: 'jira', key: 'KAN-31' }, { convId: 'b', source: 'jira', key: 'KAN-32' }], { fail: new Set(['KAN-31']) })
    await h.w.tick()
    expect(h.observed).toEqual([['b', 'KAN-32']])
    expect(h.logs.join('\n')).toMatch(/KAN-31.*503/)
    h.reads.length = 0
    h.fail.clear()
    await h.w.tick()
    expect(h.reads).toEqual(['jira:KAN-31'])
    expect(h.observed.at(-1)).toEqual(['a', 'KAN-31'])
  })

  test('checkTicket reads one Ticket now for its Conversations, and counts as its check', async () => {
    const h = setup([{ convId: 'a', source: 'jira', key: 'KAN-31' }, { convId: 'b', source: 'jira', key: 'KAN-32' }])
    await h.w.checkTicket('jira', 'KAN-31')
    expect(h.reads).toEqual(['jira:KAN-31'])
    expect(h.observed).toEqual([['a', 'KAN-31']])
    await h.w.tick()
    expect(h.reads).toEqual(['jira:KAN-31', 'jira:KAN-32'])
  })

  test('a Conversation no longer listed (archived, unlinked) is not read', async () => {
    const rows: Row[] = [{ convId: 'a', source: 'jira', key: 'KAN-31' }]
    const h = setup(rows)
    rows.length = 0
    await h.w.tick()
    expect(h.reads).toEqual([])
  })
})
