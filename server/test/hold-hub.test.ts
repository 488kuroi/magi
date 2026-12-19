// Spec 2026-12-08-requirements-watcher: the Hub's side of the hold: a Magus's magi_open_port is refused at once while a Ticket notice
// waits, and "Notify the Magi" never stops another open Conversation. Fake agents, no model call.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import type { Agent, AgentEvent, AgentStart, Content, MagusId } from '../src/agents/types.js'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { configFromStore, Hub } from '../src/hub.js'
import { HELD_TOOL } from '../src/runtime/hold.js'
import { createConversation, ensureProject } from '../src/store/conversations.js'
import { EventStore } from '../src/store/events.js'
import { MagiConfigStore } from '../src/store/magiConfig.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
const IDS: MagusId[] = ['melchior', 'balthasar', 'casper']

class FakeAgent implements Agent {
  sent: Content[] = []
  stopped = false
  constructor(readonly id: MagusId) {}
  alive = () => !this.stopped
  send = (c: Content) => void this.sent.push(c)
  interrupt = () => {}
  answer = () => {}
  stop = async () => void (this.stopped = true)
  on = (_fn: (e: AgentEvent) => void) => {}
}

let pool: Pool
let hub: Hub
let starts: FakeAgent[]
let a: string
let b: string

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(async () => {
  await hub?.stop()
  await pool.end()
})
beforeEach(async () => {
  await hub?.stop()
  await pool.query('truncate projects, conversations, events, native_sessions cascade')
  await pool.query('truncate magi_general, magi_magus_config, agents')
  starts = []
  const p = await ensureProject(pool, '/tmp/sample', 'sample')
  a = (await createConversation(pool, p.id)).id
  b = (await createConversation(pool, p.id)).id
  hub = new Hub({
    pool,
    store: new EventStore(pool),
    startFor: () => (s: AgentStart) => {
      const x = new FakeAgent(s.id)
      starts.push(x)
      return x
    },
    configFor: configFromStore(new MagiConfigStore(pool)),
    keys: () => ({ claude: 'k', codex: 'k', gemini: 'k' }),
    available: () => ({ claude: { available: true }, codex: { available: true }, gemini: { available: true } }),
    dataDir: mkdtempSync(join(tmpdir(), 'magi-hh-')),
    synth: async () => ({ text: 'merged', model: 'm', costUsd: 0 }),
    prepare: async () => Object.fromEntries(IDS.map((id) => [id, { cwd: `/w/${id}`, configDir: mkdtempSync(join(tmpdir(), `magi-hh-${id}-`)) }])) as never,
    budgetUsd: '0.30',
  })
})

describe('the Hub and the Ticket hold', () => {
  test('magi_open_port is refused at once while a notice waits, with the reason', async () => {
    hub.holds.set(a, 'pending')
    expect(await hub.openPort({ conversationId: a, magus: 'casper' }, { name: 'web' })).toEqual({ ok: false, text: HELD_TOOL })
    expect(hub.heldRefusal(a)).toBe(HELD_TOOL)
    expect(hub.heldRefusal(b)).toBeNull()
  })

  test('Notify for a Conversation that is not the open one is refused and the open one keeps running', async () => {
    await hub.open(a)
    const open = starts.length
    expect(hub.reviewRefusal(b)).toMatch(/another Conversation is open/)
    expect(hub.reviewRefusal(a)).toBeNull()
    expect(starts.slice(0, open).every((x) => !x.stopped)).toBe(true)
  })

  test('with no Conversation open, Notify may open it', async () => {
    expect(hub.reviewRefusal(b)).toBeNull()
  })
})
