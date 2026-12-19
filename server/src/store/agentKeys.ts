import type { Pool } from 'pg'
import { open, seal } from '../secrets.js'
import { USER } from './conversations.js'

/**
 * Agent API keys set from Settings > Agents (spec 2026-12-09-agent-keys-in-page): one per agent id, sealed with the master key like the
 * Connector secrets (store/connectors.ts). The sealed rows are kept in memory after load(), so the key reader at every Magus start stays
 * synchronous (config.ts readKeys); a key is opened only when it is read. A key leaves this class only through value(), never logged.
 */
export class AgentKeyStore {
  private rows = new Map<string, { sealed: Buffer; savedAt: Date }>()

  constructor(
    private pool: Pool,
    private master: Buffer | null,
    private userId = USER,
  ) {}

  /** Reads the saved keys (sealed) once at start. */
  async load(): Promise<void> {
    const { rows } = await this.pool.query<{ agent_id: string; secret: Buffer; updated_at: Date }>('select agent_id, secret, updated_at from agent_keys where user_id = $1', [this.userId])
    this.rows = new Map(rows.map((r) => [r.agent_id, { sealed: r.secret, savedAt: r.updated_at }]))
  }

  /** Sets or replaces the agent's key: 'set' when it had none, 'changed' when one was replaced. */
  async set(agentId: string, key: string): Promise<'set' | 'changed'> {
    if (!this.master) throw new Error('no master key: MAGI cannot store secrets')
    const sealed = seal(this.master, key)
    const { rows } = await this.pool.query<{ updated_at: Date; inserted: boolean }>(
      `insert into agent_keys (user_id, agent_id, secret) values ($1, $2, $3)
       on conflict (user_id, agent_id) do update set secret = excluded.secret, updated_at = now()
       returning updated_at, (xmax = 0) as inserted`,
      [this.userId, agentId, sealed],
    )
    this.rows.set(agentId, { sealed, savedAt: rows[0]!.updated_at })
    return rows[0]!.inserted ? 'set' : 'changed'
  }

  /** Deletes the agent's key; false when there was none. */
  async remove(agentId: string): Promise<boolean> {
    const r = await this.pool.query('delete from agent_keys where user_id = $1 and agent_id = $2', [this.userId, agentId])
    this.rows.delete(agentId)
    return (r.rowCount ?? 0) > 0
  }

  /** Drops the agent's key from memory after its row was deleted elsewhere (AgentStore.remove, in its transaction). */
  forget(agentId: string): void {
    this.rows.delete(agentId)
  }

  /** The agent's key, or null: none saved, or sealed with another master key (the key file is used then). */
  value(agentId: string): string | null {
    const r = this.rows.get(agentId)
    if (!r || !this.master) return null
    try {
      return open(this.master, r.sealed) || null
    } catch {
      return null
    }
  }

  /** When the usable key was saved, or null when there is none. */
  savedAt(agentId: string): Date | null {
    return this.value(agentId) === null ? null : this.rows.get(agentId)!.savedAt
  }
}
