import type { Pool } from 'pg'

export interface NewEvent { type: string; magus?: string; [k: string]: unknown }
export interface StoredEvent { seq: number; at: string; type: string; magus?: string; [k: string]: unknown }

type Listener = (e: StoredEvent) => void

/** Append-only log of a Conversation's events. The browser rebuilds its whole view from it. */
export class EventStore {
  private listeners = new Map<string, Set<Listener>>()

  constructor(private pool: Pool) {}

  async append(convId: string, ev: NewEvent): Promise<StoredEvent> {
    const { type, magus, ...data } = ev
    const client = await this.pool.connect()
    let row
    try {
      await client.query('begin')
      // One writer per conversation at a time, so seq is never shared; never reused either: deleted events leave their numbers
      // behind in conversations.events_seq (remove), so an open stream that skips numbers it has seen never skips a new event.
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [convId])
      const res = await client.query(
        `insert into events (conversation_id, seq, type, magus, data)
         select $1, greatest(coalesce(max(seq), 0), (select events_seq from conversations where id = $1)) + 1, $2, $3, $4 from events where conversation_id = $1
         returning seq, at`,
        [convId, type, magus ?? null, JSON.stringify(data)],
      )
      await client.query('update conversations set updated_at = now() where id = $1', [convId])
      await client.query('commit')
      row = res.rows[0]
    } catch (err) {
      await client.query('rollback')
      throw err
    } finally {
      client.release()
    }
    const stored: StoredEvent = { ...data, seq: row.seq, at: row.at.toISOString(), type, ...(magus ? { magus } : {}) }
    for (const fn of this.listeners.get(convId) ?? []) fn(stored)
    return stored
  }

  async list(convId: string): Promise<StoredEvent[]> {
    const { rows } = await this.pool.query('select seq, at, type, magus, data from events where conversation_id = $1 order by seq', [convId])
    return rows.map((r) => ({ ...r.data, seq: r.seq, at: r.at.toISOString(), type: r.type, ...(r.magus ? { magus: r.magus } : {}) }))
  }

  /** Deletes these events (a Magus's private exchange, spec decision 12); their numbers are never given again. */
  async remove(convId: string, seqs: number[]): Promise<void> {
    if (!seqs.length) return
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [convId])
      await client.query(
        `update conversations set events_seq = greatest(events_seq, (select coalesce(max(seq), 0) from events where conversation_id = $1)) where id = $1`,
        [convId],
      )
      await client.query('delete from events where conversation_id = $1 and seq = any($2::int[])', [convId, seqs])
      await client.query('commit')
    } catch (err) {
      await client.query('rollback')
      throw err
    } finally {
      client.release()
    }
  }

  subscribe(convId: string, fn: Listener): () => void {
    const set = this.listeners.get(convId) ?? new Set()
    set.add(fn)
    this.listeners.set(convId, set)
    return () => set.delete(fn)
  }
}

/** The last native session id per Magus, so a restarted Magus resumes where it was (ticket 03). */
export async function saveSession(pool: Pool, convId: string, magus: string, sessionId: string, costTotal?: number): Promise<void> {
  // The session's cumulative cost goes with its id: a given total replaces the old one; without one the old total is kept for the same session and reset for another.
  await pool.query(
    `insert into native_sessions (conversation_id, magus, session_id, cost_total) values ($1, $2, $3, coalesce($4::numeric, 0))
     on conflict (conversation_id, magus) do update set
       cost_total = coalesce($4::numeric, case when native_sessions.session_id = excluded.session_id then native_sessions.cost_total else 0 end),
       session_id = excluded.session_id, created_at = now()`,
    [convId, magus, sessionId, costTotal ?? null],
  )
}

/** The session's cumulative cost per Magus (USD), to start the cost baseline of a resumed session. */
export async function sessionCostsOf(pool: Pool, convId: string): Promise<Record<string, number>> {
  const { rows } = await pool.query('select magus, cost_total::float8 as cost_total from native_sessions where conversation_id = $1', [convId])
  return Object.fromEntries(rows.map((r) => [r.magus, Number(r.cost_total)]))
}

export async function sessionsOf(pool: Pool, convId: string): Promise<Record<string, string>> {
  const { rows } = await pool.query('select magus, session_id from native_sessions where conversation_id = $1', [convId])
  return Object.fromEntries(rows.map((r) => [r.magus, r.session_id]))
}

/**
 * The events of a Magus's private exchange (spec decision 12): every event of each turn addressed to that Magus alone, from its
 * `user` event to its `turn-end` (its say, tools, approvals, reply, status and system lines), and every message queued to it alone.
 * Kept inside such a turn: the AUTO switch (the Conversation's), the agent line of a (re)start and messages queued to all or to another Magus.
 */
export function privateSeqs(events: StoredEvent[], magus: string): number[] {
  const out: number[] = []
  let inside = false
  for (const e of events) {
    if (e.type === 'user') inside = e.to === magus
    // The agent line names what the Magus runs now (fix: wrong agent label): deleting the exchange must not bring back an older one.
    const keep = e.type === 'auto' || e.type === 'agent' || (e.type === 'queued' && e.to !== magus)
    if ((inside && !keep) || (e.type === 'queued' && e.to === magus)) out.push(e.seq)
    if (e.type === 'turn-end') inside = false
  }
  return out
}
