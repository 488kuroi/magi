import { randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { AgentKeyStore } from '../src/store/agentKeys.js'

// Spec 2026-12-09-agent-keys-in-page: agent keys set from Settings > Agents, sealed with the master key like Connector secrets.
const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
let pool: Pool
const master = randomBytes(32)
const KEY = 'sk-proj-PAGEKEY-0123456789abcdef'

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(() => pool.end())
beforeEach(async () => {
  await pool.query('truncate agent_keys')
})

describe('AgentKeyStore', () => {
  test('a saved key is sealed at rest (the row never holds it) and comes back only through value()', async () => {
    const s = new AgentKeyStore(pool, master)
    await s.load()
    expect(s.value('codex')).toBeNull()
    expect(s.savedAt('codex')).toBeNull()
    expect(await s.set('codex', KEY)).toBe('set')
    expect(s.value('codex')).toBe(KEY)
    expect(s.savedAt('codex')).toBeInstanceOf(Date)
    const { rows } = await pool.query<{ agent_id: string; secret: Buffer }>('select agent_id, secret from agent_keys')
    expect(rows.map((r) => r.agent_id)).toEqual(['codex'])
    expect(rows[0]!.secret.includes(Buffer.from(KEY))).toBe(false)
    expect(rows[0]!.secret.includes(Buffer.from('PAGEKEY'))).toBe(false)
  })

  test('one key per agent: saving again replaces it ("changed"), other agents are untouched', async () => {
    const s = new AgentKeyStore(pool, master)
    await s.load()
    await s.set('codex', KEY)
    await s.set('gemini', 'AIza-GEMINI-KEY-0123456789')
    expect(await s.set('codex', 'sk-proj-NEWKEY-0123456789')).toBe('changed')
    expect(s.value('codex')).toBe('sk-proj-NEWKEY-0123456789')
    expect(s.value('gemini')).toBe('AIza-GEMINI-KEY-0123456789')
    expect((await pool.query('select 1 from agent_keys')).rowCount).toBe(2)
  })

  test('a new store reads the saved keys at load(); remove() deletes one and says whether there was one', async () => {
    await new AgentKeyStore(pool, master).set('codex', KEY)
    const s = new AgentKeyStore(pool, master)
    await s.load()
    expect(s.value('codex')).toBe(KEY)
    expect(await s.remove('codex')).toBe(true)
    expect(s.value('codex')).toBeNull()
    expect(await s.remove('codex')).toBe(false)
    expect((await pool.query('select 1 from agent_keys')).rowCount).toBe(0)
  })

  test('a key sealed with another master key cannot be opened: no key (the file is used instead); no master key: nothing is stored', async () => {
    await new AgentKeyStore(pool, master).set('codex', KEY)
    const other = new AgentKeyStore(pool, randomBytes(32))
    await other.load()
    expect(other.value('codex')).toBeNull()
    const none = new AgentKeyStore(pool, null)
    await expect(none.set('gemini', KEY)).rejects.toThrow(/no master key/)
    expect((await pool.query("select 1 from agent_keys where agent_id = 'gemini'")).rowCount).toBe(0)
  })
})
