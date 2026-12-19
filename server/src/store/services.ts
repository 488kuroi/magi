import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { MagusId } from '../agents/types.js'

export interface ServiceRow {
  id: string
  conversationId: string
  owner: 'merged' | MagusId
  name: string
  kind: 'http' | 'tcp'
  path: string
  port: number
  cwd: string | null
  command: string | null
}

export interface LeaseKey {
  conversationId: string
  owner: 'merged' | MagusId
  name: string
  kind: 'http' | 'tcp'
  path: string
  cwd?: string
  command?: string
}

/** A merged service as a Magus declares it (magi_declare_service): stored as a lease only when its version is published. */
export interface ServiceDecl {
  name: string
  kind: 'http' | 'tcp'
  path: string
  cwd: string
  command: string
}

/**
 * Every port of the pool is leased; `holders` names the Conversations holding them (S-22: where to release one). Review part 1
 * Minor 4: `message` (what a Magus reads as its tool answer) names them by short id only, never another Conversation's title;
 * `userMessage` (the user's own view: a publish problem) by title, else short id.
 */
export class PoolFull extends Error {
  readonly userMessage: string
  constructor(first: number, last: number, holders: Array<{ id: string; title: string | null }> = []) {
    const text = (names: string[]) =>
      `all ${last - first + 1} service ports (${first}-${last}) are in use: release one in MAGI${names.length ? ` (held by the Conversation${names.length > 1 ? 's' : ''} ${names.join(', ')})` : ''}`
    const short = (h: { id: string }) => h.id.slice(0, 8)
    super(text(holders.map(short)))
    this.userMessage = text(holders.map((h) => (h.title?.trim() ? JSON.stringify(h.title.trim().slice(0, 60)) : short(h))))
    this.name = 'PoolFull'
  }
}

/** The Conversations holding ports of the pool (id and title), read in the lease's transaction. */
async function holdersOf(client: PoolClient, ports: { first: number; last: number }): Promise<Array<{ id: string; title: string | null }>> {
  const { rows } = await client.query(
    `select c.id, c.title, min(s.port) as first from services s join conversations c on c.id = s.conversation_id
     where s.port between $1 and $2 group by c.id, c.title order by first`,
    [ports.first, ports.last],
  )
  return rows.map((r) => ({ id: String(r.id), title: r.title ?? null }))
}

/**
 * The lowest port of the pool not taken by a row nor still busy (S-25: a released Magus service may still listen there).
 * Mini-wave N-2: every free port is probed at once, so the lock is held about one probe's time, never pool x probe.
 */
async function freePort(client: PoolClient, ports: { first: number; last: number }, busy?: (port: number) => Promise<boolean>): Promise<number> {
  const taken = new Set<number>((await client.query('select port from services where port between $1 and $2', [ports.first, ports.last])).rows.map((r) => r.port))
  const free: number[] = []
  for (let port = ports.first; port <= ports.last; port++) if (!taken.has(port)) free.push(port)
  const probes = free.map((port) => (busy ? busy(port).catch(() => false) : Promise.resolve(false)))
  for (let i = 0; i < free.length; i++) {
    if (await probes[i]) continue
    return free[i]!
  }
  throw new PoolFull(ports.first, ports.last, await holdersOf(client, ports))
}

const COLUMNS = 'id, conversation_id, owner, name, kind, path, port, cwd, command'
const toRow = (r: Record<string, any>): ServiceRow => ({
  id: r.id, conversationId: r.conversation_id, owner: r.owner, name: r.name, kind: r.kind, path: r.path, port: r.port, cwd: r.cwd, command: r.command,
})

const TRIES = 3
/** The advisory lock key of every lease (an arbitrary constant: 'SERV'). */
const LEASE_LOCK = 0x53455256

/**
 * The port of a service: the row of the same (Conversation, owner, name) keeps its port and takes the new kind, path, cwd and
 * command; else the lowest free port of the pool that `busy` (when given) does not report in use. A transaction advisory lock
 * serialises all leases; unique(port) stays as the last guard (a retry, at most 3 tries, covers a port taken by something outside this lock).
 */
export async function lease(pool: Pool, ports: { first: number; last: number }, key: LeaseKey, busy?: (port: number) => Promise<boolean>): Promise<ServiceRow> {
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect()
    try {
      await client.query('begin')
      // One lock for every lease: they run one after the other, so no two pick the same port. It also covers a same-key race.
      await client.query('select pg_advisory_xact_lock($1)', [LEASE_LOCK])
      // The Conversation's row stays locked so it cannot be deleted between this check and the insert; `no key update` (S-33) does
      // not block the inserts of its child rows (events) meanwhile.
      const conv = await client.query('select id from conversations where id = $1 for no key update', [key.conversationId])
      if (!conv.rows[0]) throw new Error(`conversation ${key.conversationId} not found`)
      const existing = await client.query(
        `update services set kind = $4, path = $5, cwd = $6, command = $7
         where conversation_id = $1 and owner = $2 and name = $3 returning ${COLUMNS}`,
        [key.conversationId, key.owner, key.name, key.kind, key.path, key.cwd ?? null, key.command ?? null],
      )
      if (existing.rows[0]) {
        await client.query('commit')
        return toRow(existing.rows[0])
      }
      const port = await freePort(client, ports, busy)
      const inserted = await client.query(
        `insert into services (id, conversation_id, owner, name, kind, path, port, cwd, command)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning ${COLUMNS}`,
        [randomUUID(), key.conversationId, key.owner, key.name, key.kind, key.path, port, key.cwd ?? null, key.command ?? null],
      )
      await client.query('commit')
      return toRow(inserted.rows[0])
    } catch (e) {
      await client.query('rollback').catch(() => {})
      if ((e as { code?: string }).code === '23505' && attempt < TRIES) continue
      throw e
    } finally {
      client.release()
    }
  }
}

/**
 * Ruling S12: the port of a merged service, reserved when a Magus declares it. The (Conversation, owner, name) row that exists is
 * returned untouched (an unpublished proposal never rewrites the running service); else a row with no cwd and no command is inserted:
 * a reservation, never started, filled by `lease` at the publish (same key, same port) or removed by `dropReservations`.
 * Same advisory lock as `lease`; a full pool throws PoolFull. `inserted` (S-27) says, from inside the transaction, whether this call
 * made the row: only then may a refused declaration drop it.
 */
export async function reserve(
  pool: Pool,
  ports: { first: number; last: number },
  key: Omit<LeaseKey, 'cwd' | 'command'>,
  busy?: (port: number) => Promise<boolean>,
): Promise<{ row: ServiceRow; inserted: boolean }> {
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect()
    try {
      await client.query('begin')
      await client.query('select pg_advisory_xact_lock($1)', [LEASE_LOCK])
      const conv = await client.query('select id from conversations where id = $1 for no key update', [key.conversationId])
      if (!conv.rows[0]) throw new Error(`conversation ${key.conversationId} not found`)
      const existing = await client.query(`select ${COLUMNS} from services where conversation_id = $1 and owner = $2 and name = $3`, [key.conversationId, key.owner, key.name])
      if (existing.rows[0]) {
        await client.query('commit')
        return { row: toRow(existing.rows[0]), inserted: false }
      }
      const port = await freePort(client, ports, busy)
      const inserted = await client.query(
        `insert into services (id, conversation_id, owner, name, kind, path, port) values ($1, $2, $3, $4, $5, $6, $7) returning ${COLUMNS}`,
        [randomUUID(), key.conversationId, key.owner, key.name, key.kind, key.path, port],
      )
      await client.query('commit')
      return { row: toRow(inserted.rows[0]), inserted: true }
    } catch (e) {
      await client.query('rollback').catch(() => {})
      if ((e as { code?: string }).code === '23505' && attempt < TRIES) continue
      throw e
    } finally {
      client.release()
    }
  }
}

/** Removes one merged reservation (no command), never a committed service: a declaration the runtime refused. */
export async function dropReservation(pool: Pool, id: string): Promise<void> {
  await pool.query("delete from services where id = $1 and owner = 'merged' and command is null", [id])
}

/** Removes the merged reservations no publish committed (no command): of one Conversation, or of all (MAGI's start). */
export async function dropReservations(pool: Pool, conversationId?: string): Promise<void> {
  if (conversationId === undefined) await pool.query("delete from services where owner = 'merged' and command is null")
  else await pool.query("delete from services where conversation_id = $1 and owner = 'merged' and command is null", [conversationId])
}

export async function listServices(pool: Pool, conversationId: string): Promise<ServiceRow[]> {
  const { rows } = await pool.query(`select ${COLUMNS} from services where conversation_id = $1 order by port`, [conversationId])
  return rows.map(toRow)
}

export async function getService(pool: Pool, id: string): Promise<ServiceRow | null> {
  const { rows } = await pool.query(`select ${COLUMNS} from services where id = $1`, [id])
  return rows[0] ? toRow(rows[0]) : null
}

export async function release(pool: Pool, id: string): Promise<void> {
  await pool.query('delete from services where id = $1', [id])
}

export async function releaseAll(pool: Pool, conversationId: string): Promise<void> {
  await pool.query('delete from services where conversation_id = $1', [conversationId])
}

/** Update 2026-12-18: whether MAGI should run this merged service again at its next start. */
export async function setWanted(pool: Pool, id: string, wanted: boolean): Promise<void> {
  await pool.query('update services set wanted = $2 where id = $1', [id, wanted])
}

/** The committed merged services flagged wanted: what MAGI starts at its own start. */
export async function wantedMerged(pool: Pool): Promise<ServiceRow[]> {
  const { rows } = await pool.query(`select ${COLUMNS} from services where owner = 'merged' and command is not null and wanted order by port`)
  return rows.map(toRow)
}

/** The stored last output lines of a service (empty for an unknown one). */
export async function getServiceLog(pool: Pool, id: string): Promise<string[]> {
  const { rows } = await pool.query('select log from services where id = $1', [id])
  return Array.isArray(rows[0]?.log) ? rows[0].log.map(String) : []
}

export async function saveServiceLog(pool: Pool, id: string, lines: string[]): Promise<void> {
  await pool.query('update services set log = $2::jsonb where id = $1', [id, JSON.stringify(lines)])
}
