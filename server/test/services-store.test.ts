import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { createConversation, deleteConversation, ensureProject } from '../src/store/conversations.js'
import { dropReservations, getService, getServiceLog, lease, listServices, PoolFull, release, releaseAll, reserve, saveServiceLog, setWanted, wantedMerged } from '../src/store/services.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
const POOL10 = { first: 5180, last: 5189 }
let pool: Pool
let a: string
let b: string

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(() => pool.end())
beforeEach(async () => {
  await pool.query('truncate services cascade')
  const p = await ensureProject(pool, '/tmp/services-test', 'services-test')
  a = (await createConversation(pool, p.id)).id
  b = (await createConversation(pool, p.id)).id
})

const key = (conversationId: string, name: string) => ({ conversationId, owner: 'melchior' as const, name, kind: 'http' as const, path: '' })

describe('services leases', () => {
  test('the same key gets the same port and updates kind, path, cwd and command', async () => {
    const one = await lease(pool, POOL10, key(a, 'web'))
    const two = await lease(pool, POOL10, { ...key(a, 'web'), kind: 'tcp', path: '/x', cwd: 'app', command: 'node s.js' })
    expect(two.id).toBe(one.id)
    expect(two.port).toBe(one.port)
    expect(two).toMatchObject({ kind: 'tcp', path: '/x', cwd: 'app', command: 'node s.js', owner: 'melchior', name: 'web' })
    expect(one.port).toBe(5180)
    expect(one.cwd).toBeNull()
    expect(await listServices(pool, a)).toHaveLength(1)
  })

  test('two Conversations get distinct ports', async () => {
    const x = await lease(pool, POOL10, key(a, 'web'))
    const y = await lease(pool, POOL10, key(b, 'web'))
    expect(new Set([x.port, y.port]).size).toBe(2)
  })

  test('the 11th lease on a pool of 10 throws PoolFull with the message', async () => {
    for (let i = 0; i < 10; i++) await lease(pool, POOL10, key(a, `s${i}`))
    const err = await lease(pool, POOL10, key(a, 'extra')).catch((e) => e)
    expect(err).toBeInstanceOf(PoolFull)
    expect(err.message).toBe(`all 10 service ports (5180-5189) are in use: release one in MAGI (held by the Conversation ${a.slice(0, 8)})`)
  })

  test('S-22: PoolFull names the Conversations holding the ports (title, else short id)', async () => {
    await pool.query("update conversations set title = 'Alpha work' where id = $1", [a])
    for (let i = 0; i < 6; i++) await lease(pool, POOL10, key(a, `s${i}`))
    for (let i = 0; i < 4; i++) await lease(pool, POOL10, key(b, `t${i}`))
    const err = await lease(pool, POOL10, key(a, 'extra')).catch((e) => e)
    expect(err).toBeInstanceOf(PoolFull)
    // Review part 1 Minor 4: the message (a Magus's tool answer) names short ids only; the titles are for the user's eyes.
    expect(err.message).toBe(`all 10 service ports (5180-5189) are in use: release one in MAGI (held by the Conversations ${a.slice(0, 8)}, ${b.slice(0, 8)})`)
    expect(err.message).not.toContain('Alpha')
    expect(err.userMessage).toContain('"Alpha work"')
    expect(err.userMessage).toContain(b.slice(0, 8))
    const err2 = await reserve(pool, POOL10, { ...key(a, 'more'), owner: 'merged' }).catch((e) => e)
    expect(err2.message).not.toContain('Alpha')
    expect(err2.userMessage).toContain('"Alpha work"')
  })

  test('S-25: a free port that still accepts a connection (a released Magus service still listening) is skipped', async () => {
    const x = await lease(pool, POOL10, key(a, 'web'), async (port) => port === 5180)
    expect(x.port).toBe(5181)
  })

  test('mini-wave N-2: the free ports are probed in parallel (pool x probe time is never spent inside the lock); the lowest not busy wins', async () => {
    const asked: number[] = []
    const t0 = Date.now()
    const x = await lease(pool, POOL10, key(a, 'web'), async (port) => {
      asked.push(port)
      await new Promise((r) => setTimeout(r, 150))
      return port < 5185
    })
    expect(x.port).toBe(5185)
    // One after another: 6 x 150 ms at least; in parallel about one probe.
    expect(Date.now() - t0).toBeLessThan(600)
    expect(asked.sort()).toEqual([5180, 5181, 5182, 5183, 5184, 5185, 5186, 5187, 5188, 5189])
  })

  test('S-33: a lease in progress does not block inserting a Conversation\'s child rows (for no key update)', async () => {
    // Mini-wave N-2: the free ports are probed in parallel, so every probe waits and all are released together.
    const waiting: Array<() => void> = []
    const unblock = () => waiting.forEach((r) => r())
    let entered: () => void = () => {}
    const inBusy = new Promise<void>((r) => (entered = r))
    const leasing = lease(pool, POOL10, key(a, 'web'), async () => {
      entered()
      await new Promise<void>((r) => waiting.push(r))
      return false
    })
    await inBusy
    const insert = pool.query(`insert into events (conversation_id, seq, type, data) values ($1, 999, 'system', '{}')`, [a]).then(() => 'inserted')
    const winner = await Promise.race([insert, new Promise((r) => setTimeout(() => r('blocked'), 1_000))])
    unblock()
    await leasing
    await insert
    expect(winner).toBe('inserted')
  })

  test('release frees the port for the next lease', async () => {
    const x = await lease(pool, POOL10, key(a, 'web'))
    await release(pool, x.id)
    expect(await getService(pool, x.id)).toBeNull()
    expect((await lease(pool, POOL10, key(b, 'other'))).port).toBe(x.port)
  })

  test('releaseAll frees a Conversation only', async () => {
    await lease(pool, POOL10, key(a, 'one'))
    await lease(pool, POOL10, key(a, 'two'))
    await lease(pool, POOL10, key(b, 'one'))
    await releaseAll(pool, a)
    expect(await listServices(pool, a)).toEqual([])
    expect(await listServices(pool, b)).toHaveLength(1)
  })

  test('deleting the Conversation cascades', async () => {
    const x = await lease(pool, POOL10, key(a, 'web'))
    await deleteConversation(pool, a)
    expect(await getService(pool, x.id)).toBeNull()
  })

  test('two concurrent leases never get the same port', async () => {
    for (let round = 0; round < 5; round++) {
      await pool.query('truncate services')
      const [x, y] = await Promise.all([lease(pool, POOL10, key(a, 'web')), lease(pool, POOL10, key(b, 'web'))])
      expect(x.port).not.toBe(y.port)
    }
  })

  test('six concurrent leases from different Conversations all succeed with distinct ports', async () => {
    const p = await ensureProject(pool, '/tmp/services-test', 'services-test')
    const convs = [a, b, ...(await Promise.all([1, 2, 3, 4].map(() => createConversation(pool, p.id)))).map((c) => c.id)]
    for (let round = 0; round < 3; round++) {
      await pool.query('truncate services')
      const rows = await Promise.all(convs.map((c) => lease(pool, POOL10, key(c, 'web'))))
      expect(new Set(rows.map((r) => r.port)).size).toBe(6)
    }
  })

  test('S-77: many racers for the last free port of a nearly full pool: exactly one wins, the others get PoolFull, never a unique violation', async () => {
    const p = await ensureProject(pool, '/tmp/services-test', 'services-test')
    const racers = [a, b, ...(await Promise.all([1, 2, 3, 4, 5, 6].map(() => createConversation(pool, p.id)))).map((c) => c.id)]
    for (let round = 0; round < 3; round++) {
      await pool.query('truncate services')
      for (let i = 0; i < 9; i++) await lease(pool, POOL10, key(a, `held${i}`))
      const out = await Promise.allSettled(racers.map((c) => lease(pool, POOL10, key(c, 'last'))))
      const won = out.filter((o) => o.status === 'fulfilled')
      const lost = out.filter((o): o is PromiseRejectedResult => o.status === 'rejected')
      expect(won).toHaveLength(1)
      expect(lost).toHaveLength(racers.length - 1)
      for (const l of lost) {
        expect(l.reason).toBeInstanceOf(PoolFull)
        expect((l.reason as { code?: string }).code).not.toBe('23505')
      }
      expect((await pool.query('select count(*)::int as n from services')).rows[0].n).toBe(10)
    }
  })

  test('the same key leased twice at once gives one row and one port', async () => {
    const [x, y] = await Promise.all([lease(pool, POOL10, key(a, 'web')), lease(pool, POOL10, key(a, 'web'))])
    expect(x.port).toBe(y.port)
    expect(x.id).toBe(y.id)
    expect(await listServices(pool, a)).toHaveLength(1)
  })

  test('an unknown Conversation is a clear error', async () => {
    await expect(lease(pool, POOL10, key('no-such-conversation', 'web'))).rejects.toThrow('conversation no-such-conversation not found')
  })
})

// Ruling S12 (task-5-review I1): the port is reserved at the declaration; cwd and command commit at the publish.
describe('reservations', () => {
  const merged = (conversationId: string, name: string) => ({ conversationId, owner: 'merged' as const, name, kind: 'http' as const, path: '/ui' })

  test('a new name is reserved with no cwd and no command; the publish lease keeps its port and fills them', async () => {
    const { row: r, inserted } = await reserve(pool, POOL10, merged(a, 'web'))
    expect(inserted).toBe(true)
    expect(r).toMatchObject({ owner: 'merged', name: 'web', port: 5180, path: '/ui', cwd: null, command: null })
    const l = await lease(pool, POOL10, { ...merged(a, 'web'), cwd: 'app', command: 'npm start' })
    expect(l).toMatchObject({ id: r.id, port: 5180, cwd: 'app', command: 'npm start' })
  })

  test('an existing row is returned untouched: an unpublished proposal never rewrites the running service', async () => {
    const live = await lease(pool, POOL10, { ...merged(a, 'web'), cwd: 'app', command: 'npm start' })
    const r = await reserve(pool, POOL10, { ...merged(a, 'web'), kind: 'tcp', path: '/other' })
    expect(r).toEqual({ row: live, inserted: false })
    expect(await getService(pool, live.id)).toEqual(live)
  })

  test('a full pool is refused with PoolFull', async () => {
    for (let i = 0; i < 10; i++) await reserve(pool, POOL10, merged(a, `s${i}`))
    await expect(reserve(pool, POOL10, merged(a, 'eleven'))).rejects.toBeInstanceOf(PoolFull)
  })

  test('dropReservations removes only uncommitted merged rows, of one Conversation or of all', async () => {
    await reserve(pool, POOL10, merged(a, 'pending'))
    await lease(pool, POOL10, { ...merged(a, 'live'), cwd: '.', command: 'x' })
    await lease(pool, POOL10, key(a, 'dev'))
    await reserve(pool, POOL10, merged(b, 'pending'))
    await dropReservations(pool, a)
    expect((await listServices(pool, a)).map((r) => r.name).sort()).toEqual(['dev', 'live'])
    expect((await listServices(pool, b)).map((r) => r.name)).toEqual(['pending'])
    await dropReservations(pool)
    expect(await listServices(pool, b)).toEqual([])
  })
})

describe('restart flag and stored log (update 2026-12-18)', () => {
  const merged = (conv: string, name: string) => lease(pool, POOL10, { conversationId: conv, owner: 'merged', name, kind: 'http', path: '', cwd: 'app', command: 'npm start' })

  test('wanted starts false; wantedMerged lists only committed merged services flagged true', async () => {
    const web = await merged(a, 'web')
    const api = await merged(b, 'api')
    const one = await lease(pool, POOL10, key(a, 'dev'))
    const reserved = await reserve(pool, POOL10, { conversationId: a, owner: 'merged', name: 'held', kind: 'http', path: '' })
    expect(await wantedMerged(pool)).toEqual([])
    await setWanted(pool, web.id, true)
    await setWanted(pool, api.id, true)
    await setWanted(pool, one.id, true)
    await setWanted(pool, reserved.row.id, true)
    expect((await wantedMerged(pool)).map((r) => r.name).sort()).toEqual(['api', 'web'])
    await setWanted(pool, api.id, false)
    expect((await wantedMerged(pool)).map((r) => r.name)).toEqual(['web'])
  })

  test('a lease of the same key keeps the flag', async () => {
    const web = await merged(a, 'web')
    await setWanted(pool, web.id, true)
    await merged(a, 'web')
    expect((await wantedMerged(pool)).map((r) => r.id)).toEqual([web.id])
  })

  test('the log is stored as given, empty by default, and gone with the row', async () => {
    const web = await merged(a, 'web')
    expect(await getServiceLog(pool, web.id)).toEqual([])
    await saveServiceLog(pool, web.id, ['listening', '[magi] note'])
    expect(await getServiceLog(pool, web.id)).toEqual(['listening', '[magi] note'])
    await release(pool, web.id)
    expect(await getServiceLog(pool, web.id)).toEqual([])
  })
})
