import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { confirmSnapshot, conversationsOfTicket, ticketHadOf, ticketText, ignoreVersion, linkTicket, noticeOf, noticesOf, setNotice, setNoticeState, ticketOf, watchedTickets, type TicketLink, type TicketSnapshot } from '../src/store/conversationTickets.js'
import { createConversation, deleteConversation, ensureProject, listConversations, setStatus } from '../src/store/conversations.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
let pool: Pool

const LINK: TicketLink = { source: 'jira', key: 'KAN-31', title: 'Export the report', url: 'https://me.atlassian.net/browse/KAN-31' }
const SNAP: TicketSnapshot = { title: 'Export the report', md: '## AC\n- CSV export', files: [{ name: 'spec.pdf', url: 'https://me.atlassian.net/rest/api/3/attachment/content/1' }] }

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(() => pool.end())
beforeEach(async () => {
  await pool.query('truncate projects, conversations, events, native_sessions cascade')
})

describe('conversation tickets store', () => {
  test('a link round-trips with its snapshot; a second link is refused and the first stays', async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const c = await createConversation(pool, p.id)
    expect(await ticketOf(pool, c.id)).toBeNull()
    expect(await linkTicket(pool, c.id, LINK, SNAP)).toBe(true)
    expect(await ticketOf(pool, c.id)).toEqual({ ...LINK, snapshot: SNAP, linkedAt: expect.any(String) })
    expect(await linkTicket(pool, c.id, { ...LINK, key: 'KAN-32' }, SNAP)).toBe(false)
    expect((await ticketOf(pool, c.id))!.key).toBe('KAN-31')
  })

  test("a Ticket's Conversations are this Project's only, newest first", async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const other = await ensureProject(pool, '/tmp/b', 'b')
    const a = await createConversation(pool, p.id)
    const b = await createConversation(pool, p.id)
    const c = await createConversation(pool, other.id)
    const free = await createConversation(pool, p.id)
    for (const x of [a, b, c]) await linkTicket(pool, x.id, LINK, SNAP)
    await pool.query("update conversations set updated_at = now() + interval '1 minute', title = 'later' where id = $1", [a.id])
    expect(await conversationsOfTicket(pool, p.id, 'jira', 'KAN-31')).toEqual([
      { id: a.id, title: 'later', status: 'active' },
      { id: b.id, title: '', status: 'active' },
    ])
    expect(await conversationsOfTicket(pool, p.id, 'linear', 'KAN-31')).toEqual([])
    expect(free.id).toBeTruthy()
  })

  test('the Conversation list carries each row its Ticket (null when free); a deleted Conversation takes its link with it', async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const linked = await createConversation(pool, p.id)
    const free = await createConversation(pool, p.id)
    await linkTicket(pool, linked.id, LINK, SNAP)
    const rows = await listConversations(pool, p.id)
    expect(rows.find((r) => r.id === linked.id)!.ticket).toEqual(LINK)
    expect(rows.find((r) => r.id === free.id)!.ticket).toBeNull()
    await deleteConversation(pool, linked.id)
    expect((await pool.query('select 1 from conversation_tickets')).rowCount).toBe(0)
  })
})

describe('the notice of a changed Ticket (spec 2026-12-08-requirements-watcher)', () => {
  const NEW: TicketSnapshot = { ...SNAP, md: '## AC\n- CSV and XLSX export' }
  const NEW_LINK: TicketLink = { ...LINK, title: 'Export the reports' }

  test('a notice is stored with its state, listed, and survives a re-read; another state replaces it', async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const c = await createConversation(pool, p.id)
    await linkTicket(pool, c.id, LINK, SNAP)
    expect(await noticeOf(pool, c.id)).toEqual({ notice: null, ignored: null })
    await setNotice(pool, c.id, { link: NEW_LINK, snap: NEW, state: 'pending' })
    expect(await noticeOf(pool, c.id)).toEqual({ notice: { link: NEW_LINK, snap: NEW, state: 'pending', at: expect.any(String) }, ignored: null })
    expect((await listConversations(pool, p.id))[0]!.notice).toBe('pending')
    await setNoticeState(pool, c.id, 'review')
    expect((await noticeOf(pool, c.id)).notice!.state).toBe('review')
    expect(await noticesOf(pool)).toEqual([{ convId: c.id, state: 'review' }])
    await setNotice(pool, c.id, null)
    expect((await noticeOf(pool, c.id)).notice).toBeNull()
    expect((await listConversations(pool, p.id))[0]!.notice).toBeNull()
  })

  test('ignore keeps the snapshot, stores the ignored version and clears the notice', async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const c = await createConversation(pool, p.id)
    await linkTicket(pool, c.id, LINK, SNAP)
    await setNotice(pool, c.id, { link: NEW_LINK, snap: NEW, state: 'pending' })
    await ignoreVersion(pool, c.id, NEW)
    expect(await noticeOf(pool, c.id)).toEqual({ notice: null, ignored: NEW })
    expect((await ticketOf(pool, c.id))!.snapshot).toEqual(SNAP)
  })

  test('confirm replaces the snapshot and the title with the notice, and clears the notice and the ignored version', async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const c = await createConversation(pool, p.id)
    await linkTicket(pool, c.id, LINK, SNAP)
    await ignoreVersion(pool, c.id, { ...SNAP, title: 'x' })
    await setNotice(pool, c.id, { link: NEW_LINK, snap: NEW, state: 'review' })
    expect(await confirmSnapshot(pool, c.id)).toBe(true)
    expect(await ticketOf(pool, c.id)).toMatchObject({ title: 'Export the reports', snapshot: NEW })
    expect(await noticeOf(pool, c.id)).toEqual({ notice: null, ignored: null })
    expect(await confirmSnapshot(pool, c.id)).toBe(false)
  })

  test("the watched Tickets are this Project's active linked Conversations only", async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const other = await ensureProject(pool, '/tmp/b', 'b')
    const a = await createConversation(pool, p.id)
    const archived = await createConversation(pool, p.id)
    const theirs = await createConversation(pool, other.id)
    await createConversation(pool, p.id)
    for (const x of [a, archived, theirs]) await linkTicket(pool, x.id, LINK, SNAP)
    await setStatus(pool, archived.id, 'archived')
    expect(await watchedTickets(pool, p.id)).toEqual([{ convId: a.id, source: 'jira', key: 'KAN-31' }])
  })
})

describe('the Ticket text after Confirm update (spec 2026-12-08-requirements-watcher)', () => {
  test('confirm stamps the time; the text says the snapshot was updated on Confirm at that time and holds the new requirements', async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const c = await createConversation(pool, p.id)
    await linkTicket(pool, c.id, LINK, SNAP)
    expect((await ticketOf(pool, c.id))!.updatedAt).toBeUndefined()
    expect(ticketText((await ticketOf(pool, c.id))!)).toContain('a snapshot saved when it was linked')
    await setNotice(pool, c.id, { link: LINK, snap: { ...SNAP, md: '## AC\n- XLSX export' }, state: 'review' })
    await confirmSnapshot(pool, c.id)
    const t = (await ticketOf(pool, c.id))!
    expect(t.updatedAt).toEqual(expect.any(String))
    const text = ticketText(t)
    expect(text).toContain(`the snapshot updated on Confirm at ${t.updatedAt}`)
    expect(text).not.toContain('saved when it was linked')
    expect(text).toContain('- XLSX export')
  })

  test('a Magus had the Ticket only if its ticket-context came after the last snapshot update', () => {
    const ev = (type: string, magus?: string, extra: object = {}) => ({ type, ...(magus ? { magus } : {}), ...extra })
    expect(ticketHadOf([ev('ticket-context', 'casper'), ev('ticket-context', 'melchior')])).toEqual(['melchior', 'casper'])
    expect(ticketHadOf([ev('ticket-context', 'casper'), ev('system', undefined, { snapshotUpdated: true }), ev('ticket-context', 'melchior')])).toEqual(['melchior'])
  })
})
