import { parse as parseToml } from 'smol-toml'
import type { Pool } from 'pg'
import { MAGI_ENTRIES } from '../agents/catalog.js'
import type { AgentKind, MagusId } from '../agents/types.js'
import { DEFAULT_GENERAL, DEFAULT_MODEL, DEFAULT_ROLES } from '../config/defaults.js'
import { IDS } from '../runtime/roles.js'
import { USER } from './conversations.js'

export interface MagusConfig {
  agent: AgentKind
  model: string
  role: string
  /** Raw text per MAGI entry (AGENT_KINDS), in its advancedFormat: JSON for claude and gemini, TOML for codex. Empty is valid. */
  advanced: Record<AgentKind, string>
}
/** Settings > Magi > SYNTHESIZER (spec 2026-12-09-synthesizer-any-agent): the agent and model the Synthesizer runs on. */
export interface SynthConfig {
  agent: AgentKind
  model: string
}
export interface MagiConfig {
  general: string
  magi: Record<MagusId, MagusConfig>
  /**
   * The saved Synthesizer setting; null = none saved: Melchior's agent and model (synthOf). On save, absent leaves the saved one as it
   * is, null deletes it.
   */
  synthesizer?: SynthConfig | null
}

/** The agent and model the Synthesizer runs on: the saved setting, else Melchior's agent and model. */
export const synthOf = (c: MagiConfig): SynthConfig => c.synthesizer ?? { agent: c.magi.melchior.agent, model: c.magi.melchior.model }

/** The MAGI entries: the agents with an advanced text (catalog.ts). Any other installed agent is a valid `agent` too. */
export const AGENT_KINDS: AgentKind[] = MAGI_ENTRIES.map((e) => e.id)
const formatOf = (kind: AgentKind) => MAGI_ENTRIES.find((e) => e.id === kind)?.advancedFormat ?? null
export const NOT_INSTALLED_AGENT = 'expected an installed agent'

const emptyAdvanced = (): Record<AgentKind, string> => Object.fromEntries(AGENT_KINDS.map((k) => [k, '']))
const defaultMagus = (id: MagusId): MagusConfig => ({ agent: 'claude', model: DEFAULT_MODEL.claude, role: DEFAULT_ROLES[id], advanced: emptyAdvanced() })

/** Returns an error message (with the parse position when the parser gives one), or null when the text is valid. */
function check(kind: AgentKind, text: string): string | null {
  const format = formatOf(kind)
  if (text.trim() === '' || format === null) return null
  try {
    if (format === 'json') JSON.parse(text)
    else parseToml(text)
    return null
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const line = (err as { line?: number }).line
    const col = (err as { column?: number }).column
    const where = line !== undefined && col !== undefined && !/line/i.test(msg) ? ` (line ${line}, column ${col})` : ''
    return `${kind}: invalid ${format.toUpperCase()}: ${msg}${where}`
  }
}

/** The Magus configuration of the installation: the general rules text and, per Magus, agent, model, role and advanced texts. */
export class MagiConfigStore {
  constructor(
    private readonly pool: Pool,
    private readonly userId = USER,
  ) {}

  async get(): Promise<MagiConfig> {
    const g = await this.pool.query<{ text: string }>('select text from magi_general where user_id = $1', [this.userId])
    const rows = await this.pool.query<{ magus: MagusId; agent: AgentKind; model: string; role: string; advanced: Record<AgentKind, string> }>(
      'select magus, agent, model, role, advanced from magi_magus_config where user_id = $1',
      [this.userId],
    )
    const magi = Object.fromEntries(IDS.map((id) => [id, defaultMagus(id)])) as Record<MagusId, MagusConfig>
    for (const r of rows.rows) {
      if (r.magus in magi) magi[r.magus] = { agent: r.agent, model: r.model, role: r.role, advanced: { ...emptyAdvanced(), ...r.advanced } }
    }
    const sy = await this.pool.query<{ agent: AgentKind; model: string }>('select agent, model from magi_synth_config where user_id = $1', [this.userId])
    const synthesizer = sy.rows[0] ? { agent: sy.rows[0].agent, model: sy.rows[0].model } : null
    return { general: g.rows[0] ? g.rows[0].text : DEFAULT_GENERAL, magi, synthesizer }
  }

  async save(c: MagiConfig): Promise<{ ok: true } | { ok: false; errors: string[] }> {
    const errors: string[] = []
    // An agent is a MAGI entry or one this user installed (agents table, Task 4); the installed list is read only when needed.
    let installed: string[] | null = null
    const known = async (agent: AgentKind) => {
      if (AGENT_KINDS.includes(agent)) return true
      installed ??= (await this.pool.query<{ id: string }>('select id from agents where user_id = $1', [this.userId])).rows.map((r) => r.id)
      return installed.includes(agent)
    }
    for (const id of IDS) {
      const agent = c.magi[id].agent
      if (!(await known(agent))) errors.push(`${id} agent: ${NOT_INSTALLED_AGENT}`)
      for (const kind of AGENT_KINDS) {
        const e = check(kind, c.magi[id].advanced[kind] ?? '')
        if (e) errors.push(`${id} ${e}`)
      }
    }
    if (c.synthesizer && !(await known(c.synthesizer.agent))) errors.push(`synthesizer agent: ${NOT_INSTALLED_AGENT}`)
    if (errors.length) return { ok: false, errors }
    const client = await this.pool.connect()
    let broken = false
    try {
      await client.query('begin')
      await client.query('insert into magi_general (user_id, text) values ($1, $2) on conflict (user_id) do update set text = excluded.text', [this.userId, c.general])
      for (const id of IDS) {
        const m = c.magi[id]
        await client.query(
          `insert into magi_magus_config (user_id, magus, agent, model, role, advanced) values ($1, $2, $3, $4, $5, $6)
           on conflict (user_id, magus) do update set agent = excluded.agent, model = excluded.model, role = excluded.role, advanced = excluded.advanced`,
          [this.userId, id, m.agent, m.model, m.role, JSON.stringify(m.advanced)],
        )
      }
      if (c.synthesizer === null) await client.query('delete from magi_synth_config where user_id = $1', [this.userId])
      else if (c.synthesizer)
        await client.query(
          `insert into magi_synth_config (user_id, agent, model) values ($1, $2, $3)
           on conflict (user_id) do update set agent = excluded.agent, model = excluded.model`,
          [this.userId, c.synthesizer.agent, c.synthesizer.model],
        )
      await client.query('commit')
      return { ok: true }
    } catch (err) {
      // The original error wins: a failed rollback (broken connection) must not replace it.
      await client.query('rollback').catch(() => {
        broken = true
      })
      throw err
    } finally {
      // A connection whose rollback failed may still be mid-transaction or dead: destroy it.
      if (broken) client.release(true)
      else client.release()
    }
  }
}
