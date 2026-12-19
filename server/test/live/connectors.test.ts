import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { jiraClient } from '../../src/connectors/jira.js'
import { linearClient } from '../../src/connectors/linear.js'
import { notionClient } from '../../src/connectors/notion.js'
import { connect } from '../../src/db/pool.js'
import { loadMasterKey } from '../../src/secrets.js'
import { ConnectorStore } from '../../src/store/connectors.js'

const read = (f: string) => readFileSync(join(homedir(), '.magi', f), 'utf8').trim()
// The Linear key lives only in the user's MAGI database (read only), sealed with ~/.magi/master.key.
const pool = await connect(process.env.MAGI_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi')
const linSecret = await new ConnectorStore(pool, loadMasterKey(join(homedir(), '.magi'))).secret<{ key: string }>('linear')
if (!linSecret) throw new Error('connect Linear in MAGI (Settings > Connectors) before the live suite')
const linear = linearClient(linSecret)
const jira = jiraClient({ site: read('jira.site'), email: read('jira.email'), token: read('jira.token') })
const notion = notionClient({ token: read('notion.key') })
const stamp = `MAGI live test ${new Date().toISOString()}`

// If a round-trip fails halfway, remove what this run created (titles carry this run's unique stamp).
afterAll(async () => {
  const lin = await linear.run('list_issues', { query: stamp })
  for (const id of lin.match(/^488-\d+(?= \[)/gm) ?? []) await linear.run('delete_issue', { id }).catch(() => {})
  const jir = await jira.run('search', { jql: `summary ~ "\\"${stamp}\\""` })
  for (const key of jir.match(/^[A-Z0-9]+-\d+(?= \[)/gm) ?? []) await jira.run('delete_issue', { key }).catch(() => {})
  const pages = await notion.run('search', { query: stamp })
  for (const m of pages.matchAll(new RegExp(`^page (\\S+) — ${stamp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'gm'))) await notion.run('trash_page', { id: m[1]! }).catch(() => {})
  await pool.end()
})

describe('Linear (488kuroi)', () => {
  test('verify shows the workspace and its team', async () => {
    expect(await linear.verify()).toMatchObject({ urlKey: '488kuroi', teams: ['488'] })
  })
  test('get_issue reads 488-5 with its comment', async () => {
    const t = await linear.run('get_issue', { id: '488-5' })
    expect(t).toContain('CSV export drops rows')
    expect(t).toContain('12 rows missing out of 340')
  })
  test('wrong key is refused by name', async () => {
    await expect(linearClient({ key: 'lin_api_wrong' }).verify()).rejects.toThrow('Linear refused the credentials')
  })
  test('write round-trip: create, comment, set state, update, archive', async () => {
    const created = await linear.run('create_issue', { team: '488', title: stamp, description: 'temporary' })
    const id = created.match(/created (\S+)/)![1]!
    expect(await linear.run('comment', { id, body: 'hello from the live test' })).toContain('added')
    expect(await linear.run('set_state', { id, state: 'Todo' })).toContain('Todo')
    expect(await linear.run('update_issue', { id, description: 'changed' })).toContain('updated')
    const sub = await linear.run('create_issue', { parent: id, title: `${stamp} sub` })
    const subId = sub.match(/created (\S+)/)![1]!
    const read = await linear.run('get_issue', { id })
    expect(read).toContain('changed')
    expect(read).toContain(subId)
    const commentId = read.match(/- \[([^\]]+)\] .*hello from the live test/)![1]!
    expect(await linear.run('delete_comment', { comment_id: commentId })).toContain('deleted')
    expect(await linear.run('delete_issue', { id: subId })).toContain('archived')
    expect(await linear.run('delete_issue', { id })).toContain('archived')
  })
})

describe('Jira (personal site)', () => {
  test('verify lists KAN and SAM1', async () => {
    const a = await jira.verify()
    expect(a.projects).toEqual(expect.arrayContaining(['KAN', 'SAM1']))
  })
  test('an unbounded search is limited to the visible projects', async () => {
    const t = await jira.run('search', { jql: 'status = "In Progress"' })
    expect(t).toContain('JQL: project in (')
    expect(t).toMatch(/KAN-\d/)
    expect(t).toMatch(/SAM1-\d/)
  })
  test('a search by a translated status name explains the untranslated one', async () => {
    expect(await jira.run('search', { jql: 'status = "In corso"' })).toContain('"In corso" = "In Progress"')
  })
  test('write round-trip: create, sub-task, comment, transition, update, delete', async () => {
    const created = await jira.run('create_issue', { project: 'KAN', summary: stamp, description: 'temporary' })
    expect(created).toContain('(Task)')
    const key = created.match(/created (\S+)/)![1]!
    const sub = await jira.run('create_issue', { parent: key, summary: `${stamp} sub` })
    const subKey = sub.match(/created (\S+)/)![1]!
    expect(await jira.run('comment', { key, body: 'hello from the live test' })).toContain('added')
    const first = (await jira.run('list_transitions', { key })).split('\n')[0]!.split(':')[0]!
    expect(await jira.run('transition', { key, transition: first })).toContain('→')
    expect(await jira.run('update_issue', { key, description: 'changed' })).toContain('updated')
    const read = await jira.run('get_issue', { key })
    expect(read).toContain('changed')
    expect(read).toContain(subKey)
    expect(await jira.run('get_issue', { key: subKey })).toContain(`Parent: ${key}`)
    const commentId = read.match(/- \[(\d+)\] .*hello from the live test/)![1]!
    expect(await jira.run('delete_comment', { key, comment_id: commentId })).toContain('deleted')
    expect(await jira.run('delete_issue', { key: subKey })).toContain('deleted')
    expect(await jira.run('delete_issue', { key })).toContain('deleted')
  })
})

describe('Notion (test_token)', () => {
  test('verify names the integration', async () => {
    expect(await notion.verify()).toMatchObject({ integration: 'test_token' })
  })
  test('search finds Budget mensile and get_page reads it', async () => {
    const found = await notion.run('search', { query: 'Budget mensile' })
    const id = found.match(/page (\S+) — Budget mensile/)![1]!
    expect(await notion.run('get_page', { id })).toContain('Budget mensile')
  })
  test('query_database reads a database', async () => {
    const found = await notion.run('search', { kind: 'database', query: 'Spese' })
    const id = found.match(/database (\S+) —/)![1]!
    expect(await notion.run('query_database', { id })).toContain('columns:')
  })
  test('write round-trip: create page, append, edit block, comment, trash', async () => {
    const parent = (await notion.run('search', { query: 'Budget mensile' })).match(/page (\S+) — Budget mensile/)![1]!
    const created = await notion.run('create_page', { parent, title: stamp, content: 'first paragraph' })
    const id = created.match(/created page (\S+)/)![1]!
    expect(await notion.run('append_blocks', { id, text: 'second paragraph' })).toContain('1 paragraph')
    const page = await notion.run('get_page', { id })
    const blockId = page.match(/first paragraph \[block (\S+)\]/)![1]!
    expect(await notion.run('update_block', { id: blockId, text: 'edited paragraph' })).toContain('updated')
    expect(await notion.run('comment', { id, text: 'hello from the live test' })).toContain('added')
    expect(await notion.run('get_page', { id })).toContain('edited paragraph')
    expect(await notion.run('delete_block', { id: blockId })).toContain('deleted')
    expect(await notion.run('trash_page', { id })).toContain('trash')
  })
})
