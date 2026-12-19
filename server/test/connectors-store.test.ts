import { randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { ConnectorStore } from '../src/store/connectors.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
let pool: Pool
const key = randomBytes(32)

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(() => pool.end())
beforeEach(async () => {
  await pool.query('truncate connectors, grants, connector_calls cascade')
})

describe('ConnectorStore', () => {
  test('a new Connector has every Grant off and its secret only comes back through secret()', async () => {
    const s = new ConnectorStore(pool, key)
    await s.save('linear', { key: 'lin_api_SECRET1' }, { workspace: 'w' })
    expect(await s.grants('linear')).toEqual({ melchior: 'off', balthasar: 'off', casper: 'off' })
    const listed = await s.list()
    expect(listed).toEqual([{ kind: 'linear', account: { workspace: 'w' }, grants: { melchior: 'off', balthasar: 'off', casper: 'off' }, usable: true }])
    expect(JSON.stringify(listed)).not.toContain('SECRET1')
    expect(await s.secret('linear')).toEqual({ key: 'lin_api_SECRET1' })
    const raw = (await pool.query<{ secret: Buffer }>('select secret from connectors')).rows[0]!.secret
    expect(raw.includes(Buffer.from('SECRET1'))).toBe(false)
  })

  test('saving again replaces the secret and keeps the Grants', async () => {
    const s = new ConnectorStore(pool, key)
    await s.save('linear', { key: 'a' }, {})
    await s.setGrants('linear', { melchior: 'write', balthasar: 'read', casper: 'off' })
    await s.save('linear', { key: 'b' }, { workspace: 'w2' })
    expect(await s.secret('linear')).toEqual({ key: 'b' })
    expect(await s.grants('linear')).toEqual({ melchior: 'write', balthasar: 'read', casper: 'off' })
  })

  test('remove deletes the Connector and its Grants', async () => {
    const s = new ConnectorStore(pool, key)
    await s.save('jira', { token: 't' }, {})
    await s.setGrants('jira', { melchior: 'read', balthasar: 'read', casper: 'read' })
    await s.remove('jira')
    expect(await s.list()).toEqual([])
    expect((await pool.query('select * from grants')).rowCount).toBe(0)
    expect(await s.grants('jira')).toEqual({ melchior: 'off', balthasar: 'off', casper: 'off' })
  })

  test('with another master key the Connector is listed as not usable and gives no secret', async () => {
    await new ConnectorStore(pool, key).save('notion', { token: 'n' }, { name: 'x' })
    const other = new ConnectorStore(pool, randomBytes(32))
    expect((await other.list())[0]!.usable).toBe(false)
    expect(await other.secret('notion')).toBeNull()
    expect(await new ConnectorStore(pool, null).secret('notion')).toBeNull()
  })

  test('logCall writes one row per call', async () => {
    const s = new ConnectorStore(pool, key)
    await s.logCall({ actor: 'casper', conversationId: 'c1', magus: 'casper', tool: 'linear_comment', input: { id: '488-5' }, ok: false, error: 'not granted to this Magus' })
    const rows = (await pool.query('select actor, conversation_id, magus, tool, input, ok, error from connector_calls')).rows
    expect(rows).toEqual([{ actor: 'casper', conversation_id: 'c1', magus: 'casper', tool: 'linear_comment', input: { id: '488-5' }, ok: false, error: 'not granted to this Magus' }])
  })

  test('a call by the user is logged with actor user and no Magus or Conversation', async () => {
    const s = new ConnectorStore(pool, key)
    await s.logCall({ actor: 'user', tool: 'jira_delete_issue', input: { key: 'KAN-9' }, ok: true })
    const rows = (await pool.query('select actor, conversation_id, magus, tool, ok, error from connector_calls')).rows
    expect(rows).toEqual([{ actor: 'user', conversation_id: null, magus: null, tool: 'jira_delete_issue', ok: true, error: null }])
  })
})
