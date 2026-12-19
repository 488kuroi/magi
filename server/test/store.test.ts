import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { createConversation, deleteConversation, ensureProject, listConversations, otherProjects, projectName } from '../src/store/conversations.js'
import { EventStore, saveSession, sessionCostsOf, sessionsOf } from '../src/store/events.js'

export const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'

let pool: Pool
let store: EventStore

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(() => pool.end())
beforeEach(async () => {
  await pool.query('truncate projects, conversations, events, native_sessions cascade')
  store = new EventStore(pool)
})

describe('event store', () => {
  test('append assigns increasing seq per conversation', async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const c1 = await createConversation(pool, p.id)
    const c2 = await createConversation(pool, p.id)
    expect((await store.append(c1.id, { type: 'system', text: 'x' })).seq).toBe(1)
    expect((await store.append(c1.id, { type: 'system', text: 'y' })).seq).toBe(2)
    expect((await store.append(c2.id, { type: 'system', text: 'z' })).seq).toBe(1)
  })

  test('concurrent appends never share a seq', async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const c = await createConversation(pool, p.id)
    const seqs = await Promise.all(Array.from({ length: 20 }, (_, i) => store.append(c.id, { type: 'system', text: String(i) }).then((e) => e.seq)))
    expect(new Set(seqs).size).toBe(20)
  })

  test('list returns events in order with their data', async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const c = await createConversation(pool, p.id)
    await store.append(c.id, { type: 'say', magus: 'casper', text: 'hello' })
    await store.append(c.id, { type: 'status', magus: 'casper', status: 'idle' })
    const evs = await store.list(c.id)
    expect(evs.map((e) => e.type)).toEqual(['say', 'status'])
    expect(evs[0]).toMatchObject({ seq: 1, type: 'say', magus: 'casper', text: 'hello' })
    expect(typeof evs[0].at).toBe('string')
  })

  test('subscriber receives appended events and stops after unsubscribe', async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const c = await createConversation(pool, p.id)
    const got: number[] = []
    const off = store.subscribe(c.id, (e) => got.push(e.seq))
    await store.append(c.id, { type: 'system', text: '1' })
    off()
    await store.append(c.id, { type: 'system', text: '2' })
    expect(got).toEqual([1])
  })
})

describe('conversations', () => {
  test('ensureProject is idempotent per folder', async () => {
    const a = await ensureProject(pool, '/tmp/a', 'a')
    const b = await ensureProject(pool, '/tmp/a', 'a')
    expect(b.id).toBe(a.id)
    expect(a.userId).toBe('local')
  })

  test('S-06: a Project is named after its folder, an old row is renamed, and the other Projects are listed with their Conversation count', async () => {
    expect(projectName('/share/my-repo')).toBe('my-repo')
    expect(projectName('/share/my-repo/')).toBe('my-repo')
    const old = await ensureProject(pool, '/share/old-repo', 'sample')
    await createConversation(pool, old.id)
    await createConversation(pool, old.id)
    expect((await ensureProject(pool, '/share/old-repo', 'old-repo')).name).toBe('old-repo')
    const cur = await ensureProject(pool, '/share/my-repo', 'my-repo')
    await createConversation(pool, cur.id)
    await ensureProject(pool, '/share/empty', 'empty')
    expect(await otherProjects(pool, cur.id)).toEqual([{ id: old.id, name: 'old-repo', folder: '/share/old-repo', conversations: 2 }])
  })

  test('listConversations orders by last activity and shows the last MAGI or user line', async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const old = await createConversation(pool, p.id)
    const recent = await createConversation(pool, p.id)
    await store.append(recent.id, { type: 'user', to: 'all', text: 'question?' })
    await store.append(old.id, { type: 'user', to: 'all', text: 'first' })
    await store.append(old.id, { type: 'synth', text: 'the MAGI reply' })
    await store.append(old.id, { type: 'status', magus: 'casper', status: 'idle' })
    const rows = await listConversations(pool, p.id)
    expect(rows.map((r) => r.id)).toEqual([old.id, recent.id])
    expect(rows[0].lastLine).toBe('the MAGI reply')
    expect(rows[1].lastLine).toBe('question?')
  })

  test('deleting a conversation removes its events and sessions', async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const c = await createConversation(pool, p.id)
    await store.append(c.id, { type: 'system', text: 'x' })
    await saveSession(pool, c.id, 'casper', 's1')
    await deleteConversation(pool, c.id)
    expect((await pool.query('select count(*)::int n from events')).rows[0].n).toBe(0)
    expect(await sessionsOf(pool, c.id)).toEqual({})
  })

  test('saveSession keeps the last session id per magus', async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const c = await createConversation(pool, p.id)
    await saveSession(pool, c.id, 'casper', 's1')
    await saveSession(pool, c.id, 'casper', 's2')
    await saveSession(pool, c.id, 'melchior', 'm1')
    expect(await sessionsOf(pool, c.id)).toEqual({ casper: 's2', melchior: 'm1' })
  })
})

describe('native session cost total (Task 9)', () => {
  test('stored next to the session id, replaced by each save; kept when the same id is saved without a cost; reset when the id changes', async () => {
    const p = await ensureProject(pool, '/tmp/a', 'a')
    const c = await createConversation(pool, p.id)
    await saveSession(pool, c.id, 'casper', 's1')
    expect(await sessionCostsOf(pool, c.id)).toEqual({ casper: 0 })
    await saveSession(pool, c.id, 'casper', 's1', 0.0058)
    await saveSession(pool, c.id, 'melchior', 'm1', 0.2)
    await saveSession(pool, c.id, 'casper', 's1', 0.0071)
    expect(await sessionCostsOf(pool, c.id)).toEqual({ casper: 0.0071, melchior: 0.2 })
    await saveSession(pool, c.id, 'casper', 's1')
    expect((await sessionCostsOf(pool, c.id)).casper).toBe(0.0071)
    await saveSession(pool, c.id, 'casper', 's2')
    expect((await sessionCostsOf(pool, c.id)).casper).toBe(0)
  })
})

describe('connect', () => {
  test('an idle-client error from the pool is logged, not thrown', async () => {
    const p = await connect(TEST_DB)
    expect(() => p.emit('error', new Error('terminating connection due to administrator command'))).not.toThrow()
    await p.end()
  })

  test('a Postgres that accepts but never answers fails fast with a readable error', async () => {
    const { createServer } = await import('node:net')
    const silent = createServer(() => {})
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r))
    const port = (silent.address() as { port: number }).port
    const t0 = Date.now()
    await expect(connect(`postgres://x:x@127.0.0.1:${port}/x`, { timeoutMs: 300 })).rejects.toThrow(`Postgres not answering at 127.0.0.1:${port}: check magi-pg`)
    expect(Date.now() - t0).toBeLessThan(2000)
    silent.close()
  })

  test('connect error is readable', async () => {
    await expect(connect('postgres://x:x@127.0.0.1:1/x')).rejects.toThrow('Postgres not reachable at 127.0.0.1:1: start magi-pg')
  })
})
