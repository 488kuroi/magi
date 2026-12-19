import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { AgentStore, type InstalledAgent } from '../src/store/agents.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
let pool: Pool

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(() => pool.end())
beforeEach(async () => {
  await pool.query('truncate agents, magi_magus_config, magi_synth_config, agent_keys')
})

const sample = (over: Partial<InstalledAgent> = {}): InstalledAgent => ({
  id: 'kimi-code',
  version: '1.2.3',
  source: 'registry',
  status: 'installed',
  command: '/x/bin/kimi',
  args: ['acp'],
  keyFile: 'kimi.key',
  keyEnv: 'KIMI_API_KEY',
  models: null,
  ...over,
})

describe('AgentStore', () => {
  test('save, list and get round-trip; save again replaces', async () => {
    const s = new AgentStore(pool)
    expect(await s.list()).toEqual([])
    expect(await s.get('kimi-code')).toBeNull()
    await s.save(sample())
    await s.save(sample({ id: 'a-first', source: 'custom', status: 'to install in Docker', models: ['m1'] }))
    expect(await s.get('kimi-code')).toEqual({ ...sample(), modelsFor: null })
    expect((await s.list()).map((a) => a.id)).toEqual(['a-first', 'kimi-code'])
    await s.save(sample({ version: '2.0.0' }))
    expect((await s.get('kimi-code'))?.version).toBe('2.0.0')
    expect(await s.list()).toHaveLength(2)
  })

  test('setModels stores the list', async () => {
    const s = new AgentStore(pool)
    await s.save(sample())
    await s.setModels('kimi-code', ['a', 'b'])
    expect((await s.get('kimi-code'))?.models).toEqual(['a', 'b'])
  })

  test('remove with usedBy throws naming the Magi and keeps the row', async () => {
    const s = new AgentStore(pool)
    await s.save(sample())
    await expect(s.remove('kimi-code', ['MELCHIOR', 'CASPER'])).rejects.toThrow('in use by MELCHIOR, CASPER')
    expect(await s.get('kimi-code')).not.toBeNull()
  })

  test('remove with none deletes the row', async () => {
    const s = new AgentStore(pool)
    await s.save(sample())
    await s.remove('kimi-code', [])
    expect(await s.get('kimi-code')).toBeNull()
  })

  // Coordinator fix 4 (user, 2026-12-09): removing an agent deletes everything about it, in one transaction.
  const magusRow = (magus: string, agent: string, advanced: Record<string, string>) =>
    pool.query("insert into magi_magus_config (user_id, magus, agent, model, role, advanced) values ('local', $1, $2, 'm', 'r', $3)", [magus, agent, JSON.stringify(advanced)])
  const advancedOf = async (magus: string) => (await pool.query("select advanced from magi_magus_config where magus = $1", [magus])).rows[0].advanced

  test('remove deletes the row, its saved key and each Magus preset for it; other agents and the Magi rows stay', async () => {
    const s = new AgentStore(pool)
    await s.save(sample())
    await s.save(sample({ id: 'other' }))
    await pool.query("insert into agent_keys (user_id, agent_id, secret) values ('local', 'kimi-code', '\\x01'), ('local', 'other', '\\x02')")
    await magusRow('melchior', 'claude', { claude: '{}', 'kimi-code': '{"x":1}', other: 'keep' })
    await magusRow('casper', 'other', { 'kimi-code': 'y' })
    await s.remove('kimi-code', [])
    expect(await s.get('kimi-code')).toBeNull()
    expect(await s.get('other')).not.toBeNull()
    expect((await pool.query('select agent_id from agent_keys')).rows.map((r) => r.agent_id)).toEqual(['other'])
    expect(await advancedOf('melchior')).toEqual({ claude: '{}', other: 'keep' })
    expect(await advancedOf('casper')).toEqual({})
    expect((await pool.query("select agent, model from magi_magus_config where magus = 'casper'")).rows[0]).toEqual({ agent: 'other', model: 'm' })
  })

  test('remove is one transaction: a failing step leaves the row, the key and the presets as they were', async () => {
    await new AgentStore(pool).save(sample())
    await pool.query("insert into agent_keys (user_id, agent_id, secret) values ('local', 'kimi-code', '\\x01')")
    await magusRow('melchior', 'claude', { 'kimi-code': 'y' })
    const failing = {
      connect: async () => {
        const c = await pool.connect()
        // A wrapper, not the pooled client itself: the client goes back to the pool unchanged.
        return {
          query: (text: unknown, ...rest: unknown[]) => (String(text).includes('magi_magus_config') ? Promise.reject(new Error('boom')) : (c.query as (...a: unknown[]) => unknown).call(c, text, ...rest)),
          release: (e?: boolean) => c.release(e),
        }
      },
      query: pool.query.bind(pool),
    } as unknown as Pool
    await expect(new AgentStore(failing).remove('kimi-code', [])).rejects.toThrow('boom')
    expect(await new AgentStore(pool).get('kimi-code')).not.toBeNull()
    expect((await pool.query('select 1 from agent_keys')).rowCount).toBe(1)
    expect(await advancedOf('melchior')).toEqual({ 'kimi-code': 'y' })
  })

  // Spec 2026-12-09-synthesizer-any-agent: the Synthesizer setting goes with the agent, so it falls back to Melchior's agent.
  test("remove deletes the Synthesizer setting that names the agent (it falls back to Melchior's agent); another agent's stays", async () => {
    const s = new AgentStore(pool)
    await s.save(sample())
    await pool.query("insert into magi_synth_config (user_id, agent, model) values ('local', 'kimi-code', 'k1'), ('other-user', 'codex', 'gpt')")
    await s.remove('kimi-code', [])
    expect((await pool.query('select user_id, agent from magi_synth_config order by user_id')).rows).toEqual([{ user_id: 'other-user', agent: 'codex' }])
  })

  test('the Synthesizer fallback is in the same transaction: a failing step leaves the setting as it was', async () => {
    await new AgentStore(pool).save(sample())
    await pool.query("insert into magi_synth_config (user_id, agent, model) values ('local', 'kimi-code', 'k1')")
    const failing = {
      connect: async () => {
        const c = await pool.connect()
        return {
          query: (text: unknown, ...rest: unknown[]) => (String(text).includes('commit') ? Promise.reject(new Error('boom')) : (c.query as (...a: unknown[]) => unknown).call(c, text, ...rest)),
          release: (e?: boolean) => c.release(e),
        }
      },
      query: pool.query.bind(pool),
    } as unknown as Pool
    await expect(new AgentStore(failing).remove('kimi-code', [])).rejects.toThrow('boom')
    expect((await pool.query('select agent from magi_synth_config')).rows).toEqual([{ agent: 'kimi-code' }])
    expect(await new AgentStore(pool).get('kimi-code')).not.toBeNull()
  })

  test('the migration accepts a Magus row with agent kimi-code and inserts no agents', async () => {
    await pool.query("insert into magi_magus_config (user_id, magus, agent, model, role) values ('local', 'melchior', 'kimi-code', 'm', 'r')")
    expect((await pool.query("select agent from magi_magus_config where magus = 'melchior'")).rows[0].agent).toBe('kimi-code')
  })
})
