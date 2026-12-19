import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { DEFAULT_GENERAL, DEFAULT_MODEL, DEFAULT_ROLES } from '../src/config/defaults.js'
import { AgentStore } from '../src/store/agents.js'
import { MagiConfigStore, synthOf, type MagiConfig } from '../src/store/magiConfig.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
let pool: Pool

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(() => pool.end())
beforeEach(async () => {
  await pool.query('truncate magi_general, magi_magus_config, magi_synth_config, agents')
})

const sample = async (s: MagiConfigStore): Promise<MagiConfig> => structuredClone(await s.get())

describe('MagiConfigStore', () => {
  test('get() on an empty database returns the defaults', async () => {
    const c = await new MagiConfigStore(pool).get()
    expect(c.general).toBe(DEFAULT_GENERAL)
    for (const id of ['melchior', 'balthasar', 'casper'] as const) {
      expect(c.magi[id]).toEqual({ agent: 'claude', model: DEFAULT_MODEL.claude, role: DEFAULT_ROLES[id], advanced: { claude: '', codex: '', gemini: '' } })
    }
    expect(DEFAULT_MODEL).toEqual({ claude: 'haiku', codex: 'gpt-5.4-mini', gemini: 'gemini-3-flash-preview' })
  })

  test('save() then get() round-trips', async () => {
    const s = new MagiConfigStore(pool)
    const c = await sample(s)
    c.general = 'my rules'
    c.magi.casper = { agent: 'codex', model: 'gpt-x', role: 'custom role', advanced: { claude: '{"a":1}', codex: 'model = "x"', gemini: '{}' } }
    expect(await s.save(c)).toEqual({ ok: true })
    expect(await s.get()).toEqual(c)
  })

  test("saving general: '' stays '' with no default put back", async () => {
    const s = new MagiConfigStore(pool)
    const c = await sample(s)
    c.general = ''
    await s.save(c)
    expect((await s.get()).general).toBe('')
  })

  test.each([
    ['claude', '{ bad'],
    ['codex', 'model = '],
    ['gemini', '{ bad'],
  ] as const)('invalid advanced.%s is rejected, naming the agent and position, and keeps the old row', async (kind, bad) => {
    const s = new MagiConfigStore(pool)
    const good = await sample(s)
    good.general = 'kept'
    await s.save(good)
    const c = structuredClone(good)
    c.general = 'lost'
    c.magi.melchior.advanced[kind] = bad
    const r = await s.save(c)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.errors.join('\n')).toContain(kind)
      expect(r.errors.join('\n')).toMatch(/position|line \d+/i)
    }
    expect(await s.get()).toEqual(good)
  })

  test('an installed agent id is accepted, a MAGI entry id too; an unknown id is refused with "expected an installed agent" and nothing is saved', async () => {
    const s = new MagiConfigStore(pool)
    await new AgentStore(pool).save({ id: 'kimi-code', version: '1', source: 'registry', status: 'to install in Docker', command: '', args: [], keyFile: 'kimi.key', keyEnv: 'KIMI_API_KEY', models: null })
    const c = await sample(s)
    c.magi.casper.agent = 'kimi-code'
    c.magi.melchior.agent = 'codex'
    expect(await s.save(c)).toEqual({ ok: true })
    expect((await s.get()).magi.casper.agent).toBe('kimi-code')
    const bad = structuredClone(c)
    bad.general = 'lost'
    bad.magi.balthasar.agent = 'cobol'
    expect(await s.save(bad)).toEqual({ ok: false, errors: ['balthasar agent: expected an installed agent'] })
    expect(await s.get()).toEqual(c)
    // Another user's install does not count.
    const other = new MagiConfigStore(pool, 'other-user')
    const o = await sample(other)
    o.magi.casper.agent = 'kimi-code'
    expect(await other.save(o)).toEqual({ ok: false, errors: ['casper agent: expected an installed agent'] })
  })

  test('a save that fails keeps the original error even when the rollback fails too (A2)', async () => {
    const boom = new Error('original failure')
    const client = {
      query: async (sql: string) => {
        if (sql.startsWith('rollback')) throw new Error('rollback failure')
        if (sql.startsWith('insert')) throw boom
        return { rows: [] }
      },
      released: [] as unknown[],
      release(destroy?: unknown) {
        this.released.push(destroy)
      },
    }
    const fake = { connect: async () => client } as unknown as Pool
    const c = await sample(new MagiConfigStore(pool))
    await expect(new MagiConfigStore(fake).save(c)).rejects.toBe(boom)
    // A connection whose rollback failed is destroyed, not handed back to the pool mid-transaction.
    expect(client.released).toEqual([true])
  })

  test('the config is scoped by user_id: another user sees the defaults and its save does not touch the first (A4)', async () => {
    const a = new MagiConfigStore(pool)
    const b = new MagiConfigStore(pool, 'other-user')
    const ca = await sample(a)
    ca.general = 'A rules'
    ca.magi.casper.role = 'A role'
    await a.save(ca)
    const seen = await b.get()
    expect(seen.general).toBe(DEFAULT_GENERAL)
    expect(seen.magi.casper.role).toBe(DEFAULT_ROLES.casper)
    const cb = await sample(b)
    cb.general = 'B rules'
    await b.save(cb)
    expect((await a.get()).general).toBe('A rules')
    expect((await a.get()).magi.casper.role).toBe('A role')
    expect((await b.get()).general).toBe('B rules')
  })
})

// Spec 2026-12-09-synthesizer-any-agent: Settings > Magi > SYNTHESIZER, agent plus model, saved like the Magi presets.
describe('the Synthesizer setting', () => {
  test('none saved: null, and the Synthesizer runs on Melchior\'s agent and model (synthOf)', async () => {
    const s = new MagiConfigStore(pool)
    const c = await s.get()
    expect(c.synthesizer).toBeNull()
    c.magi.melchior = { ...c.magi.melchior, agent: 'codex', model: 'gpt-5.4-mini' }
    expect(synthOf(c)).toEqual({ agent: 'codex', model: 'gpt-5.4-mini' })
  })

  test('saved: round-trips and is used over Melchior\'s; null clears it; absent leaves it as saved', async () => {
    const s = new MagiConfigStore(pool)
    const c = await sample(s)
    c.synthesizer = { agent: 'codex', model: 'gpt-5.5' }
    expect(await s.save(c)).toEqual({ ok: true })
    const back = await s.get()
    expect(back.synthesizer).toEqual({ agent: 'codex', model: 'gpt-5.5' })
    expect(synthOf(back)).toEqual({ agent: 'codex', model: 'gpt-5.5' })
    const { synthesizer: _s, ...without } = back
    without.general = 'other rules'
    expect(await s.save(without)).toEqual({ ok: true })
    expect((await s.get()).synthesizer).toEqual({ agent: 'codex', model: 'gpt-5.5' })
    expect(await s.save({ ...back, synthesizer: null })).toEqual({ ok: true })
    expect((await s.get()).synthesizer).toBeNull()
  })

  test('an unknown agent is refused with "expected an installed agent", and nothing is saved', async () => {
    const s = new MagiConfigStore(pool)
    const c = await sample(s)
    c.general = 'lost'
    c.synthesizer = { agent: 'cobol', model: '' }
    expect(await s.save(c)).toEqual({ ok: false, errors: ['synthesizer agent: expected an installed agent'] })
    expect((await s.get()).general).not.toBe('lost')
  })
})
