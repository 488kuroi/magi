// Spec 2026-12-08-requirements-watcher: a difference between the Ticket now and the requirements snapshot raises one notice per
// Conversation, which the user answers: Notify the Magi (then Confirm update) or Ignore. No tracker here: the read is given.
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { Holds } from '../src/runtime/hold.js'
import { linkTicket, noticeOf, ticketOf, type TicketLink, type TicketSnapshot } from '../src/store/conversationTickets.js'
import { createConversation, ensureProject } from '../src/store/conversations.js'
import { EventStore } from '../src/store/events.js'
import { OperationLog } from '../src/store/operations.js'
import { ticketNotices } from '../src/tickets/notices.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
const LINK: TicketLink = { source: 'jira', key: 'KAN-31', title: 'Export the report', url: 'https://me.atlassian.net/browse/KAN-31' }
const SNAP: TicketSnapshot = { title: 'Export the report', md: '## Acceptance criteria\n- CSV export', files: [] }
const V2: TicketSnapshot = { ...SNAP, md: '## Acceptance criteria\n- CSV and XLSX export' }
const V3: TicketSnapshot = { ...SNAP, md: '## Acceptance criteria\n- XLSX export only' }
const read = (snap: TicketSnapshot) => ({ link: { ...LINK, title: snap.title }, snap })

let pool: Pool
let store: EventStore
let holds: Holds
let conv: string
let reviews: Array<[string, string]>
let changedTexts: Array<[string, string]>
let n: ReturnType<typeof ticketNotices>

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(() => pool.end())
beforeEach(async () => {
  await pool.query('truncate projects, conversations, events, native_sessions, operations cascade')
  store = new EventStore(pool)
  holds = new Holds()
  reviews = []
  changedTexts = []
  const p = await ensureProject(pool, '/tmp/a', 'a')
  conv = (await createConversation(pool, p.id)).id
  await linkTicket(pool, conv, LINK, SNAP)
  n = ticketNotices({ pool, store, ops: new OperationLog(pool), holds, review: async (c, t) => void reviews.push([c, t]), snapshotChanged: (c, t) => void changedTexts.push([c, t]) })
})

const ops = async () => (await pool.query('select kind, outcome, title, by, details from operations order by id')).rows
const notices = async () => (await store.list(conv)).filter((e) => e.type === 'ticket-notice')
const systems = async () => (await store.list(conv)).filter((e) => e.type === 'system').map((e) => e.text)

describe('raising', () => {
  test('the same version as the snapshot raises nothing', async () => {
    expect(await n.observe(conv, read(SNAP))).toBe('none')
    expect(await ops()).toEqual([])
    expect(holds.state(conv)).toBeNull()
  })

  test('a difference raises the notice: stored, held, logged without text, in the stream with its diff', async () => {
    expect(await n.observe(conv, read(V2))).toBe('raised')
    expect((await noticeOf(pool, conv)).notice).toMatchObject({ snap: V2, state: 'pending' })
    expect(holds.state(conv)).toBe('pending')
    expect(await ops()).toEqual([
      { kind: 'ticket', outcome: 'warn', title: 'Ticket KAN-31 changed', by: 'system', details: [['Conversation', conv], ['Ticket', 'KAN-31'], ['Tracker', 'Jira'], ['Changed', 'description']] },
    ])
    expect(JSON.stringify(await ops())).not.toContain('XLSX')
    const [e] = await notices()
    expect(e).toMatchObject({ state: 'pending', source: 'jira', key: 'KAN-31', diff: { md: expect.arrayContaining([{ op: '+', text: '- CSV and XLSX export' }]) } })
    expect(await systems()).toEqual(['Ticket KAN-31 changed in Jira'])
  })

  test('the same change read again is not raised twice; a newer one replaces it, diffed against the snapshot', async () => {
    await n.observe(conv, read(V2))
    expect(await n.observe(conv, read(V2))).toBe('same')
    expect(await n.observe(conv, read(V3))).toBe('raised')
    expect((await noticeOf(pool, conv)).notice!.snap).toEqual(V3)
    const last = (await notices()).at(-1)!
    expect(last.diff).toMatchObject({ md: expect.arrayContaining([{ op: '-', text: '- CSV export' }, { op: '+', text: '- XLSX export only' }]) })
    expect((await ops()).map((o) => o.title)).toEqual(['Ticket KAN-31 changed', 'Ticket KAN-31 changed'])
  })

  test('a Ticket back to the snapshot withdraws the notice and frees the hold', async () => {
    await n.observe(conv, read(V2))
    const waiting = holds.wait(conv)
    expect(await n.observe(conv, read(SNAP))).toBe('withdrawn')
    await waiting
    expect((await noticeOf(pool, conv)).notice).toBeNull()
    expect((await notices()).at(-1)).toMatchObject({ state: 'none' })
  })
})

describe('answers', () => {
  test('Ignore keeps the snapshot and the same difference is not raised again; another one is', async () => {
    await n.observe(conv, read(V2))
    expect(await n.ignore(conv)).toBeNull()
    expect(holds.state(conv)).toBeNull()
    expect((await ticketOf(pool, conv))!.snapshot).toEqual(SNAP)
    expect(await n.observe(conv, read(V2))).toBe('none')
    expect(await n.observe(conv, read(V3))).toBe('raised')
    expect((await ops()).map((o) => [o.title, o.by])).toEqual([
      ['Ticket KAN-31 changed', 'system'],
      ['Ticket KAN-31 change ignored', 'user'],
      ['Ticket KAN-31 changed', 'system'],
    ])
  })

  test('Notify sends the fixed instruction and the raw diff to the review, keeps the hold, and only then Confirm is possible', async () => {
    await n.observe(conv, read(V2))
    expect(await n.confirm(conv)).toEqual({ code: 409, error: expect.stringMatching(/Notify the Magi first/) })
    expect(await n.notify(conv)).toBeNull()
    expect(holds.state(conv)).toBe('review')
    expect((await noticeOf(pool, conv)).notice!.state).toBe('review')
    expect(reviews).toHaveLength(1)
    const [c, text] = reviews[0]!
    expect(c).toBe(conv)
    expect(text).toContain('Ticket KAN-31 changed in Jira')
    expect(text).toMatch(/effective/)
    expect(text).toContain('- - CSV export\n+ - CSV and XLSX export')
    expect(await n.notify(conv)).toEqual({ code: 409, error: expect.any(String) })
    expect(await n.ignore(conv)).toEqual({ code: 409, error: expect.any(String) })
  })

  test('Notify while another Conversation is open is refused before any change: the notice stays pending, nothing is sent', async () => {
    const busy = ticketNotices({ pool, store, ops: new OperationLog(pool), holds, review: async (c, t) => void reviews.push([c, t]), snapshotChanged: () => {}, canReview: () => 'another Conversation is open' })
    await busy.observe(conv, read(V2))
    expect(await busy.notify(conv)).toEqual({ code: 409, error: 'another Conversation is open' })
    expect(reviews).toEqual([])
    expect(holds.state(conv)).toBe('pending')
    expect((await noticeOf(pool, conv)).notice!.state).toBe('pending')
  })

  test('Confirm update replaces the snapshot, frees the hold, says it in the stream with the link, and hands the new text over', async () => {
    await n.observe(conv, read({ ...V2, title: 'Export the reports' }))
    await n.notify(conv)
    const waiting = holds.wait(conv)
    expect(await n.confirm(conv)).toBeNull()
    await waiting
    expect(await ticketOf(pool, conv)).toMatchObject({ title: 'Export the reports', snapshot: { ...V2, title: 'Export the reports' } })
    const line = (await store.list(conv)).findLast((e) => e.type === 'system')!
    expect(line).toMatchObject({ text: 'Ticket KAN-31 · requirements snapshot updated', ticket: { ...LINK, title: 'Export the reports' }, snapshotUpdated: true })
    expect(changedTexts[0]![1]).toContain('CSV and XLSX export')
    expect(changedTexts[0]![1]).toContain(`updated on Confirm at ${(await ticketOf(pool, conv))!.updatedAt}`)
    expect((await ops()).map((o) => o.title)).toEqual(['Ticket KAN-31 changed', 'Ticket KAN-31 change notified', 'Ticket KAN-31 snapshot updated'])
    expect(JSON.stringify(await ops())).not.toContain('XLSX')
    expect(await n.observe(conv, read({ ...V2, title: 'Export the reports' }))).toBe('none')
  })

  test('no notice: every answer is 409', async () => {
    for (const a of [n.notify, n.ignore, n.confirm]) expect(await a(conv)).toEqual({ code: 409, error: expect.any(String) })
  })

  test('after a restart the stored notice holds again', async () => {
    await n.observe(conv, read(V2))
    const fresh = new Holds()
    await ticketNotices({ pool, store, ops: new OperationLog(pool), holds: fresh, review: async () => {}, snapshotChanged: () => {} }).load()
    expect(fresh.state(conv)).toBe('pending')
  })
})
