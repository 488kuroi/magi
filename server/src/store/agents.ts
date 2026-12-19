import type { Pool } from 'pg'
import { USER } from './conversations.js'

export interface InstalledAgent {
  id: string
  version: string
  source: 'registry' | 'custom'
  status: 'installed' | 'to install in Docker'
  command: string
  args: string[]
  keyFile: string
  keyEnv: string
  models: string[] | null
  /** The version and key-file stamp the models were listed with (agentsHttp.ts); null or absent = unknown. */
  modelsFor?: string | null
}

interface Row {
  id: string
  version: string
  source: InstalledAgent['source']
  status: InstalledAgent['status']
  command: string
  args: string[]
  key_file: string
  key_env: string
  models: string[] | null
  models_for: string | null
}

const toAgent = (r: Row): InstalledAgent => ({ id: r.id, version: r.version, source: r.source, status: r.status, command: r.command, args: r.args, keyFile: r.key_file, keyEnv: r.key_env, models: r.models, modelsFor: r.models_for })
const COLS = 'id, version, source, status, command, args, key_file, key_env, models, models_for'

/** The agents the user installed. */
export class AgentStore {
  constructor(
    private pool: Pool,
    private userId = USER,
  ) {}

  async list(): Promise<InstalledAgent[]> {
    const { rows } = await this.pool.query<Row>(`select ${COLS} from agents where user_id = $1 order by id`, [this.userId])
    return rows.map(toAgent)
  }

  async get(id: string): Promise<InstalledAgent | null> {
    const { rows } = await this.pool.query<Row>(`select ${COLS} from agents where user_id = $1 and id = $2`, [this.userId, id])
    return rows[0] ? toAgent(rows[0]) : null
  }

  async save(a: InstalledAgent): Promise<void> {
    await this.pool.query(
      `insert into agents (user_id, ${COLS}) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10::jsonb, $11)
       on conflict (user_id, id) do update set version = excluded.version, source = excluded.source, status = excluded.status, command = excluded.command,
         args = excluded.args, key_file = excluded.key_file, key_env = excluded.key_env, models = excluded.models, models_for = excluded.models_for`,
      [this.userId, a.id, a.version, a.source, a.status, a.command, JSON.stringify(a.args), a.keyFile, a.keyEnv, a.models === null ? null : JSON.stringify(a.models), a.modelsFor ?? null],
    )
  }

  /** `modelsFor`: the version and key-file stamp the list was read with (null = unknown). */
  async setModels(id: string, models: string[], modelsFor: string | null = null): Promise<void> {
    await this.pool.query('update agents set models = $3::jsonb, models_for = $4 where user_id = $1 and id = $2', [this.userId, id, JSON.stringify(models), modelsFor])
  }

  /**
   * `usedBy` are the Magi that still use the agent: not empty = refuse, naming them. Otherwise everything about the agent goes, in one
   * transaction (user, 2026-12-09): its row (a custom agent's entry, its model list), its key saved from the page (agent_keys), each
   * Magus's preset for it (its advanced text in magi_magus_config) and the Synthesizer setting that names it (magi_synth_config), so the
   * Synthesizer falls back to Melchior's agent (spec 2026-12-09-synthesizer-any-agent). The Operations history stays; key files are never
   * touched here.
   */
  async remove(id: string, usedBy: string[]): Promise<void> {
    if (usedBy.length) throw new Error(`in use by ${usedBy.join(', ')}`)
    const client = await this.pool.connect()
    let broken = false
    try {
      await client.query('begin')
      await client.query('delete from agents where user_id = $1 and id = $2', [this.userId, id])
      await client.query('delete from agent_keys where user_id = $1 and agent_id = $2', [this.userId, id])
      await client.query('update magi_magus_config set advanced = advanced - $2::text where user_id = $1 and advanced ? $2::text', [this.userId, id])
      await client.query('delete from magi_synth_config where user_id = $1 and agent = $2', [this.userId, id])
      await client.query('commit')
    } catch (err) {
      await client.query('rollback').catch(() => {
        broken = true
      })
      throw err
    } finally {
      if (broken) client.release(true)
      else client.release()
    }
  }
}
