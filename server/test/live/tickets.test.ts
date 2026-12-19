import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { type JiraSecret, siteBase } from '../../src/connectors/jira.js'
import { connect } from '../../src/db/pool.js'
import { loadMasterKey } from '../../src/secrets.js'
import { ConnectorStore } from '../../src/store/connectors.js'
import { jiraTracker } from '../../src/tickets/jira.js'
import { linearTracker } from '../../src/tickets/linear.js'
import { jiraJql, linearFilter } from '../../src/tickets/query.js'
import { DEFAULT_FILTER, type FileIn, type Tracker, type TrackerOptions, type TrackerQuery } from '../../src/tickets/types.js'

// Secrets come from the user's own MAGI database (read only), sealed with ~/.magi/master.key. Personal spaces only.
const pool = await connect(process.env.MAGI_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi')
const store = new ConnectorStore(pool, loadMasterKey(join(homedir(), '.magi')))
const linSecret = await store.secret<{ key: string }>('linear')
const jiraSecret = await store.secret<JiraSecret>('jira')
if (!linSecret || !jiraSecret) throw new Error('connect Linear and Jira in MAGI (Settings > Connectors) before the live suite')

const stamp = `MAGI test ${new Date().toISOString()}`
const MD = '**bold** and _italic_ text\n\n- one\n- two\n\n| h1 | h2 |\n| --- | --- |\n| a | b |'
// A 1x1 PNG and a 1 KB text file.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const TXT = Buffer.from('x'.repeat(1024))
const file = (name: string, type: string, bytes: Buffer): FileIn => ({ name, type, data: bytes.toString('base64') })

const openIds = (o: TrackerOptions) => o.statuses.filter((s) => !s.closed).flatMap((s) => Object.values(s.ids).flat())

/** `stored` is the Markdown as the tracker gives it back: Linear rewrites _x_ as *x*, - as *, | --- | as | -- | and adds a final newline. */
function suite(name: string, t: Tracker, project: string, stored: string, query: (o: TrackerOptions, text?: string) => TrackerQuery) {
  describe(name, () => {
    let o: TrackerOptions
    let key = ''

    afterAll(async () => {
      if (!o) return
      const left = await t.page(query(o, stamp), null, 50)
      for (const r of left.rows) if (r.title.startsWith(stamp)) await t.remove(r.key).catch(() => {})
    })

    test('options list projects, me and at least one closed status', async () => {
      o = await t.options()
      expect(o.projects.length).toBeGreaterThan(0)
      expect(o.projects.some((p) => p.key === project)).toBe(true)
      expect(o.me.id).toBeTruthy()
      expect(o.statuses.some((s) => s.closed)).toBe(true)
      expect(o.statuses.some((s) => !s.closed)).toBe(true)
      // Linear's Duplicate state (type "duplicate") is closed, like Done and Canceled.
      const dup = o.statuses.find((s) => s.name === 'Duplicate')
      if (dup) expect(dup.closed).toBe(true)
    })

    test('the default page is sorted by last update, newest first, and counted', async () => {
      const p = await t.page(query(o), null, 25)
      expect(p.rows.length).toBeGreaterThan(0)
      const times = p.rows.map((r) => r.updatedAt)
      expect([...times].sort().reverse()).toEqual(times)
      expect((await t.count(query(o))).count).toBeGreaterThan(0)
    })

    test('create, then read the same Markdown back', async () => {
      key = await t.create({ source: t.source, project, title: stamp, md: MD })
      expect(key).toMatch(new RegExp(`^${project}-\\d+$`))
      const full = await t.get(key)
      expect(full.title).toBe(stamp)
      expect(full.md).toBe(stored)
      expect(full.lossy).toEqual([])
    })

    test('update title, status and assignee', async () => {
      const before = await t.get(key)
      const other = before.statusChoices.find((s) => s !== before.status)!
      await t.update(key, { title: `${stamp} renamed`, status: other, assignee: o.me.id })
      let full = await t.get(key)
      expect(full.title).toBe(`${stamp} renamed`)
      expect(full.status).toBe(other)
      expect(full.assignee).toBe(o.me.name)
      // Every person offered as assignee can really be assigned (no app / bot users).
      for (const p of full.assigneeChoices) await t.update(key, { assignee: p.id })
      await t.update(key, { assignee: null })
      full = await t.get(key)
      expect(full.assignee).toBeNull()
    })

    test('comment with a file, edit it, check its author, delete it', async () => {
      await t.comment(key, 'hello from the live test', [file('notes.txt', 'text/plain', TXT)])
      let full = await t.get(key)
      const c = full.comments.find((x) => x.md.includes('hello from the live test'))!
      expect(c).toBeTruthy()
      expect(c.mine).toBe(true)
      expect(c.md).toContain('[notes.txt](')
      await t.editComment(key, c.id, 'edited by the live test')
      full = await t.get(key)
      expect(full.comments.find((x) => x.id === c.id)!.md).toBe('edited by the live test')
      expect(await t.commentAuthor(key, c.id)).toBe(o.me.id)
      await t.deleteComment(key, c.id)
      full = await t.get(key)
      expect(full.comments.some((x) => x.id === c.id)).toBe(false)
    })

    test('attach a PNG, download the same bytes, remove it', async () => {
      await t.attach(key, file('pixel.png', 'image/png', PNG))
      let full = await t.get(key)
      const f = full.files.find((x) => x.name === 'pixel.png')!
      expect(f).toBeTruthy()
      const got = await t.download(f.url)
      expect(Buffer.compare(got.bytes, PNG)).toBe(0)
      await t.removeFile(key, f.id)
      full = await t.get(key)
      expect(full.files.some((x) => x.name === 'pixel.png')).toBe(false)
    })

    test('remove takes it out of the list', async () => {
      await t.remove(key)
      const left = await t.page(query(o, stamp), null, 50)
      expect(left.rows.some((r) => r.key === key)).toBe(false)
    })
  })
}

const lin = linearTracker(linSecret)
const jira = jiraTracker(jiraSecret)
afterAll(() => pool.end())

suite('Linear tracker (488kuroi)', lin, '488', MD.replace('_italic_', '*italic*').replace(/^- /gm, '* ').replace('| --- | --- |', '| -- | -- |') + '\n', (o, text) => linearFilter({ ...DEFAULT_FILTER, text: text ?? '' }, o.me.id, text ? null : openIds(o)))
suite('Jira tracker (KAN)', jira, 'KAN', MD, (o, text) =>
  jiraJql({ ...DEFAULT_FILTER, text: text ?? '' }, o.me.id, text ? null : openIds(o), o.projects.map((p) => p.key)),
)

// A 6x4 PNG: big enough that a stretched or missing size is visible in Jira.
const PNG64 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAYAAAAECAIAAAAiZtkUAAAAEElEQVR4nGNgiDqBjsgVAgD22RsxFJXBaAAAAABJRU5ErkJggg==', 'base64')
const imgStamp = `${stamp} images`

describe('inline images (spec 2026-11-15)', () => {
  const made: Array<[Tracker, string]> = []
  afterAll(async () => {
    for (const [t, key] of made) await t.remove(key).catch(() => {})
  })

  /** The media nodes of a Jira text as Jira stores it. */
  async function jiraMedia(key: string): Promise<Array<{ id: string; width?: number; height?: number }>> {
    const base = siteBase(jiraSecret!.site)
    const res = await fetch(`${base}/rest/api/3/issue/${key}?fields=description`, {
      headers: { authorization: 'Basic ' + Buffer.from(`${jiraSecret!.email}:${jiraSecret!.token}`).toString('base64'), accept: 'application/json' },
    })
    const out: Array<{ id: string; width?: number; height?: number }> = []
    const walk = (n: any) => {
      if (n?.type === 'media') out.push({ id: n.attrs.id, width: n.attrs.width, height: n.attrs.height })
      for (const c of n?.content ?? []) walk(c)
    }
    walk(((await res.json()) as any).fields.description)
    return out
  }

  test('Jira: an uploaded PNG in the description reads back as an image, keeps its media id and size on edit, and works in a comment', async () => {
    const key = await jira.create({ source: 'jira', project: 'KAN', title: imgStamp, md: 'start' })
    made.push([jira, key])
    const up = await jira.upload(key, file('dot-6x4.png', 'image/png', PNG64))
    expect(up.image).toBe(true)
    const note = await jira.update(key, { md: `Before.\n\n![dot-6x4.png](${up.url})\n\nAfter.` })
    expect(note?.linked ?? []).toEqual([])

    let full = await jira.get(key)
    expect(full.md).toBe(`Before.\n\n![dot-6x4.png](${up.url})\n\nAfter.`)
    expect(full.lossy).toEqual([])
    const first = await jiraMedia(key)
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ width: 6, height: 4 })

    await jira.update(key, { md: full.md.replace('After.', 'After, edited.') })
    expect(await jiraMedia(key)).toEqual(first)

    await jira.comment(key, `See:\n\n![dot-6x4.png](${up.url})`, [])
    full = await jira.get(key)
    const c = full.comments.find((x) => x.md.startsWith('See:'))!
    expect(c.md).toBe(`See:\n\n![dot-6x4.png](${up.url})`)
  })

  test('Linear: an uploaded PNG in a comment reads back as an image of the uploaded asset', async () => {
    const key = await lin.create({ source: 'linear', project: '488', title: imgStamp, md: 'start' })
    made.push([lin, key])
    const up = await lin.upload(key, file('dot-6x4.png', 'image/png', PNG64))
    expect(up.image).toBe(true)
    expect(new URL(up.url).hostname).toBe('uploads.linear.app')
    await lin.comment(key, `See:\n\n![dot-6x4.png](${up.url})`, [])
    const full = await lin.get(key)
    const c = full.comments.find((x) => x.md.startsWith('See:'))!
    expect(c.md.trim()).toBe(`See:\n\n![dot-6x4.png](${up.url})`)
    // No Attachment record for an inline image, like Linear's own editor.
    expect(full.files.some((f) => f.name === 'dot-6x4.png')).toBe(false)
  })
})
