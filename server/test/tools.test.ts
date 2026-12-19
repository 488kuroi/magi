import { randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Client } from '../src/connectors/types.js'
import { accessOf, TOOLS, ToolRunner, toolsFor } from '../src/connectors/tools.js'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { ConnectorStore } from '../src/store/connectors.js'
import { type OpEntry, OperationLog } from '../src/store/operations.js'
import { HELD_TOOL } from '../src/runtime/hold.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
let pool: Pool
let store: ConnectorStore
let calls: Array<[string, Record<string, unknown>]>
let fail: Error | null

const fake = (): Client => ({
  verify: async () => ({}),
  run: async (op, args) => {
    if (fail) throw fail
    calls.push([op, args])
    return `ran ${op}`
  },
})
const runner = () => new ToolRunner(store, () => fake())
const ctx = (magus: 'melchior' | 'balthasar' | 'casper') => ({ conversationId: 'c1', magus })

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(() => pool.end())
beforeEach(async () => {
  await pool.query('truncate connectors, grants, connector_calls, operations cascade')
  store = new ConnectorStore(pool, randomBytes(32))
  calls = []
  fail = null
  await store.save('linear', { key: 'lin_api_TOPSECRET' }, {})
  await store.setGrants('linear', { melchior: 'write', balthasar: 'read', casper: 'off' })
})

const names = (m: 'melchior' | 'balthasar' | 'casper', g: Parameters<typeof toolsFor>[0]) => toolsFor(g, m).map((t) => t.name)

describe('tool catalog', () => {
  test('every service has read, write and delete tools, each with an object input schema', () => {
    for (const s of ['linear', 'jira', 'notion'] as const) {
      const mine = TOOLS.filter((t) => t.service === s)
      expect(new Set(mine.map((t) => t.level))).toEqual(new Set(['read', 'write', 'delete']))
      for (const t of mine) {
        expect(t.name.startsWith(`${s}_`)).toBe(true)
        expect(t.inputSchema.type).toBe('object')
      }
    }
  })

  test('the Grant decides the tool list: write sees all, read sees reads, off sees nothing', async () => {
    const g = { linear: await store.grants('linear') }
    expect(names('melchior', g)).toEqual(expect.arrayContaining(['linear_get_issue', 'linear_comment', 'linear_delete_issue']))
    expect(names('balthasar', g)).toContain('linear_get_issue')
    expect(names('balthasar', g)).not.toContain('linear_comment')
    expect(names('balthasar', g)).not.toContain('linear_delete_issue')
    expect(names('casper', g).filter((n) => n.startsWith('linear_'))).toEqual([])
    expect(names('melchior', g).some((n) => n.startsWith('jira_'))).toBe(false)
  })
})

describe('ToolRunner', () => {
  test('a Magus with Grant off is refused and the refusal is logged', async () => {
    expect(await runner().call(ctx('casper'), 'linear_get_issue', { id: '488-5' })).toEqual({ ok: false, text: 'not granted to this Magus' })
    expect(calls).toEqual([])
    const rows = (await pool.query('select magus, tool, ok, error from connector_calls')).rows
    expect(rows).toEqual([{ magus: 'casper', tool: 'linear_get_issue', ok: false, error: 'not granted to this Magus' }])
  })

  test('read Grant runs reads and refuses writes', async () => {
    expect(await runner().call(ctx('balthasar'), 'linear_get_issue', { id: '488-5' })).toEqual({ ok: true, text: 'ran get_issue' })
    expect((await runner().call(ctx('balthasar'), 'linear_comment', { id: '488-5', body: 'x' })).text).toBe('not granted to this Magus')
    expect(calls).toEqual([['get_issue', { id: '488-5' }]])
  })

  test('a Grant lowered mid-Conversation applies to the very next call', async () => {
    const r = runner()
    expect((await r.call(ctx('melchior'), 'linear_comment', { id: '488-5', body: 'one' })).ok).toBe(true)
    await store.setGrants('linear', { melchior: 'read', balthasar: 'read', casper: 'off' })
    expect(await r.call(ctx('melchior'), 'linear_comment', { id: '488-5', body: 'two' })).toEqual({ ok: false, text: 'not granted to this Magus' })
    expect(calls).toHaveLength(1)
  })

  test('a service with no Connector answers "is not connected"; an unknown tool is refused', async () => {
    await store.remove('linear')
    await store.save('jira', { token: 't' }, {})
    await store.setGrants('jira', { melchior: 'read', balthasar: 'off', casper: 'off' })
    await store.remove('jira')
    // Grants go with the Connector, so a removed service is simply not granted.
    expect((await runner().call(ctx('melchior'), 'jira_search', {})).text).toBe('not granted to this Magus')
    expect((await runner().call(ctx('melchior'), 'linear_nope', {})).text).toBe('unknown tool "linear_nope"')
  })

  test('a granted call on a Connector whose secret cannot be opened says to reconnect', async () => {
    const other = new ConnectorStore(pool, randomBytes(32))
    expect((await new ToolRunner(other, () => fake()).call(ctx('melchior'), 'linear_get_issue', { id: '488-5' })).text).toBe(
      'Linear is not connected (reconnect it in Settings > Connectors)',
    )
  })

  test('delete asks MAGI itself on every call: denied → nothing runs; approved → runs; no way to ask → refused', async () => {
    const asked: unknown[] = []
    const r = (ok: boolean) => new ToolRunner(store, () => fake(), async (c, tool, args) => (asked.push([c.magus, tool.name, args]), ok ? { ok: true, message: '' } : { ok: false, message: 'The operator denied this.' }))
    expect(await r(false).call(ctx('melchior'), 'linear_delete_issue', { id: '488-6' })).toEqual({ ok: false, text: 'The operator denied this.' })
    expect(calls).toEqual([])
    expect(await r(true).call(ctx('melchior'), 'linear_delete_issue', { id: '488-6' })).toEqual({ ok: true, text: 'ran delete_issue' })
    expect(asked).toEqual([['melchior', 'linear_delete_issue', { id: '488-6' }], ['melchior', 'linear_delete_issue', { id: '488-6' }]])
    expect((await runner().call(ctx('melchior'), 'linear_delete_issue', { id: '488-6' })).ok).toBe(false)
    expect(calls).toHaveLength(1)
  })

  test('a write or read call the Magus declared dangerous asks through confirm before it runs (magi_declare)', async () => {
    const asked: unknown[] = []
    const r = (ok: boolean, declared: boolean) =>
      new ToolRunner(
        store,
        () => fake(),
        async (c, tool, args) => (asked.push([c.magus, tool.name, args]), ok ? { ok: true, message: '' } : { ok: false, message: 'The operator denied this.' }),
        async () => declared,
      )
    expect(await r(false, true).call(ctx('melchior'), 'linear_comment', { id: '488-5', body: 'x' })).toEqual({ ok: false, text: 'The operator denied this.' })
    expect(calls).toEqual([])
    expect((await r(true, true).call(ctx('melchior'), 'linear_get_issue', { id: '488-5' })).ok).toBe(true)
    expect((await r(false, false).call(ctx('melchior'), 'linear_comment', { id: '488-5', body: 'x' })).ok).toBe(true)
    expect(asked).toEqual([['melchior', 'linear_comment', { id: '488-5', body: 'x' }], ['melchior', 'linear_get_issue', { id: '488-5' }]])
  })

  test('the Grant is checked before asking: a read Magus is refused without a card', async () => {
    let asked = 0
    const r = new ToolRunner(store, () => fake(), async () => (asked++, { ok: true, message: '' }))
    expect((await r.call(ctx('balthasar'), 'linear_delete_issue', { id: '488-6' })).text).toBe('not granted to this Magus')
    expect(asked).toBe(0)
  })

  test('a vendor error comes back as a tool error and is logged without the secret', async () => {
    fail = new Error('Linear: not found (404)')
    expect(await runner().call(ctx('melchior'), 'linear_get_issue', { id: '488-99' })).toEqual({ ok: false, text: 'Linear: not found (404)' })
    const rows = (await pool.query('select input::text as input, error from connector_calls')).rows
    expect(rows).toEqual([{ input: '{"id": "488-99"}', error: 'Linear: not found (404)' }])
    expect(JSON.stringify(rows)).not.toContain('TOPSECRET')
  })
})

describe('a changed Ticket holds a Magus\'s Connector writes (spec 2026-12-08-requirements-watcher)', () => {
  test('while held, a write or delete is refused at once with the reason (no wait up to the MCP timeout); a read runs; released, writes run', async () => {
    let held: string | null = HELD_TOOL
    const asked: string[] = []
    const r = new ToolRunner(store, () => fake(), async () => (asked.push('card'), { ok: true, message: '' }), undefined, undefined, (c) => (c.conversationId === 'c1' ? held : null))
    expect((await r.call(ctx('melchior'), 'linear_get_issue', { id: '488-5' })).ok).toBe(true)
    expect(await r.call(ctx('melchior'), 'linear_comment', { id: '488-5', body: 'x' })).toEqual({ ok: false, text: HELD_TOOL })
    expect(await r.call(ctx('melchior'), 'linear_delete_issue', { id: '488-5' })).toEqual({ ok: false, text: HELD_TOOL })
    expect(asked).toEqual([])
    expect(calls.map((c) => c[0])).toEqual(['get_issue'])
    held = null
    expect(await r.call(ctx('melchior'), 'linear_comment', { id: '488-5', body: 'x' })).toEqual({ ok: true, text: 'ran comment' })
  })
})

describe('the Operations log (ticket kind)', () => {
  const ops = async () => (await pool.query('select kind, outcome, title, by, details from operations order by id')).rows as Array<{ kind: string; outcome: string; title: string; by: string; details: [string, string][] }>
  const logged = () => new ToolRunner(store, () => fake(), undefined, undefined, new OperationLog(pool))

  test('a Magus write is one ok row: title, the Magus, the ticket, the tracker and the Conversation; never the body', async () => {
    expect((await logged().call(ctx('melchior'), 'linear_comment', { id: '488-5', body: 'BODY-TEXT-SENTINEL' })).ok).toBe(true)
    const r = await ops()
    expect(r).toEqual([
      { kind: 'ticket', outcome: 'ok', title: 'Comment added · 488-5 (Linear)', by: 'MELCHIOR', details: [['Tracker', 'Linear'], ['Ticket', '488-5'], ['Conversation', 'c1']] },
    ])
    expect(JSON.stringify(r)).not.toContain('BODY-TEXT-SENTINEL')
    // connector_calls is unchanged: it still keeps the call with its input.
    expect((await pool.query('select tool, ok from connector_calls')).rows).toEqual([{ tool: 'linear_comment', ok: true }])
  })

  test('a status change and a create name what changed, never the new title or description', async () => {
    await logged().call(ctx('melchior'), 'linear_set_state', { id: '488-5', state: 'Done' })
    await logged().call(ctx('melchior'), 'linear_create_issue', { team: 'ENG', title: 'TITLE-SENTINEL', description: 'DESC-SENTINEL' })
    const r = await ops()
    expect(r.map((x) => x.title)).toEqual(['Status changed · 488-5 (Linear)', 'Issue created (Linear)'])
    expect(r[1]!.details).toEqual([['Tracker', 'Linear'], ['Team', 'ENG'], ['Conversation', 'c1']])
    for (const s of ['TITLE-SENTINEL', 'DESC-SENTINEL']) expect(JSON.stringify(r)).not.toContain(s)
  })

  test('a read is never logged', async () => {
    expect((await logged().call(ctx('melchior'), 'linear_get_issue', { id: '488-5' })).ok).toBe(true)
    expect((await logged().call(ctx('casper'), 'linear_list_issues', {})).ok).toBe(false)
    expect(await ops()).toEqual([])
  })

  test("a failed write is a failed row with the tracker's error", async () => {
    fail = new Error('Linear: not found (404)')
    expect((await logged().call(ctx('melchior'), 'linear_comment', { id: '488-99', body: 'x' })).ok).toBe(false)
    expect(await ops()).toEqual([
      { kind: 'ticket', outcome: 'failed', title: 'Comment not added · 488-99 (Linear)', by: 'MELCHIOR', details: [['Tracker', 'Linear'], ['Ticket', '488-99'], ['Conversation', 'c1'], ['Error', 'Linear: not found (404)']] },
    ])
  })

  test('a write refused by the Grant or denied by the user is a warn row with the reason', async () => {
    expect((await logged().call(ctx('balthasar'), 'linear_comment', { id: '488-5', body: 'x' })).text).toBe('not granted to this Magus')
    const denying = new ToolRunner(store, () => fake(), async () => ({ ok: false, message: 'The operator denied this.' }), undefined, new OperationLog(pool))
    expect((await denying.call(ctx('melchior'), 'linear_delete_issue', { id: '488-6' })).ok).toBe(false)
    expect((await ops()).map((x) => [x.outcome, x.title, x.by, x.details.at(-1)])).toEqual([
      ['warn', 'Comment not added · 488-5 (Linear)', 'BALTHASAR', ['Why', 'not granted to this Magus']],
      ['warn', 'Issue not archived · 488-6 (Linear)', 'MELCHIOR', ['Why', 'The operator denied this.']],
    ])
    expect(calls).toEqual([])
  })

  test('a Notion delete names the page; a 32-hex page id is kept as a UUID, not redacted', async () => {
    await store.save('notion', { token: 'ntn_x' }, {})
    await store.setGrants('notion', { melchior: 'write', balthasar: 'off', casper: 'off' })
    const approving = new ToolRunner(store, () => fake(), async () => ({ ok: true, message: '' }), undefined, new OperationLog(pool))
    expect((await approving.call(ctx('casper'), 'notion_comment', { id: 'p', text: 'x' })).ok).toBe(false)
    expect((await approving.call(ctx('melchior'), 'notion_trash_page', { id: '0123456789abcdef0123456789abcdef' })).ok).toBe(true)
    const r = await ops()
    expect(r[1]).toEqual({ kind: 'ticket', outcome: 'ok', title: 'Page trashed (Notion)', by: 'MELCHIOR', details: [['Tracker', 'Notion'], ['Page', '01234567-89ab-cdef-0123-456789abcdef'], ['Conversation', 'c1']] })
  })

  test('a failing log write never fails the tracker call', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const seen: OpEntry[] = []
    const broken = { record: async (e: OpEntry) => (seen.push(e), Promise.reject(new Error('operations table gone'))) }
    const r = new ToolRunner(store, () => fake(), undefined, undefined, broken)
    expect(await r.call(ctx('melchior'), 'linear_comment', { id: '488-5', body: 'x' })).toEqual({ ok: true, text: 'ran comment' })
    expect(seen.map((e) => e.kind)).toEqual(['ticket'])
    err.mockRestore()
  })
})

describe('accessOf', () => {
  test("names each connected service and the Magus's Grant on it", () => {
    const g = { linear: { melchior: 'write', balthasar: 'read', casper: 'off' }, notion: { melchior: 'read', balthasar: 'read', casper: 'off' } } as const
    expect(accessOf(g, 'balthasar')).toBe('Linear: read, Notion: read')
    expect(accessOf(g, 'casper')).toBe('Linear: off, Notion: off')
    expect(accessOf({}, 'casper')).toBe('no Connector')
  })
})
