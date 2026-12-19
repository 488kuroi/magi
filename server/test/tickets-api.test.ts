import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { buildApp } from '../src/http.js'
import { dropSessions, loggedIn } from './loggedIn.js'
import type { Hub } from '../src/hub.js'
import { ConnectorStore } from '../src/store/connectors.js'
import { EventStore } from '../src/store/events.js'
import type { OpEntry } from '../src/store/operations.js'
import { decodeCursor } from '../src/tickets/merge.js'
import type { Source, TicketFilter, TicketFull, TicketRow, Tracker, TrackerOptions, TrackerQuery } from '../src/tickets/types.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
const SECRET = 'SECRET9'

let pool: Pool
let app: FastifyInstance
let store: ConnectorStore
let calls: Array<{ source: Source; op: string; args: unknown[] }>
let fakes: Record<Source, Tracker>
const bodies: string[] = []

const row = (source: Source, key: string, minute: number): TicketRow => ({
  source,
  key,
  title: `title ${key}`,
  status: 'Todo',
  assignee: null,
  updatedAt: new Date(Date.UTC(2026, 10, 14, 0, minute)).toISOString(),
  url: `https://x/${key}`,
})

const OPTS: Record<Source, TrackerOptions> = {
  linear: {
    projects: [{ id: 'linear:488', source: 'linear', key: '488', name: 'Team 488' }],
    statuses: [
      { name: 'Todo', closed: false, ids: { linear: ['ls-todo'] } },
      { name: 'Done', closed: true, ids: { linear: ['ls-done'] } },
    ],
    me: { id: 'me-lin', name: 'Me' },
  },
  jira: {
    projects: [
      { id: 'jira:KAN', source: 'jira', key: 'KAN', name: 'Kanban' },
      { id: 'jira:SAM1', source: 'jira', key: 'SAM1', name: 'Sample' },
    ],
    statuses: [
      { name: 'Da completare', closed: false, ids: { jira: ['10000'] } },
      { name: 'Done', closed: true, ids: { jira: ['10002'] } },
    ],
    me: { id: 'me-jira', name: 'Me' },
  },
}

function fake(source: Source, over: Partial<Tracker> = {}): Tracker {
  const rec =
    (op: string, ret: unknown = undefined) =>
    async (...args: unknown[]) => {
      calls.push({ source, op, args })
      return ret
    }
  const full: TicketFull = {
    ...row(source, source === 'linear' ? '488-1' : 'KAN-1', 1),
    project: { key: '488', name: 'Team 488' },
    md: 'see ![s](https://uploads.linear.app/a/b.png) and [w](https://example.com)',
    lossy: [],
    files: [
      { id: 'f1', name: 'b.png', size: 3, author: 'Me', createdAt: '2026-11-14T00:00:00.000Z', url: 'https://uploads.linear.app/a/b.png' },
      { id: 'f2', name: 'pr', size: null, author: null, createdAt: '2026-11-14T00:00:00.000Z', url: 'https://github.com/x/y/pull/1' },
    ],
    comments: [{ id: 'c1', author: { id: 'me-lin', name: 'Me' }, mine: true, createdAt: '2026-11-14T00:00:00.000Z', edited: false, md: '[f](https://uploads.linear.app/c.txt)', lossy: [] }],
    statusChoices: ['Todo', 'Done'],
    assigneeChoices: [],
  }
  return {
    source,
    fileHost: source === 'linear' ? 'uploads.linear.app' : 'me.atlassian.net',
    options: async () => OPTS[source],
    count: async () => ({ count: 2, approximate: source === 'jira' }),
    page: async (q: TrackerQuery, cursor: string | null) => {
      calls.push({ source, op: 'page', args: [q, cursor] })
      return source === 'linear'
        ? cursor
          ? { rows: [row('linear', '488-1', 1)], next: null }
          : { rows: [row('linear', '488-3', 30), row('linear', '488-2', 20)], next: 'L2' }
        : { rows: [row('jira', 'KAN-1', 25)], next: null }
    },
    get: async (key: string) => {
      calls.push({ source, op: 'get', args: [key] })
      return full
    },
    update: rec('update'),
    create: rec('create', source === 'linear' ? '488-9' : 'KAN-9') as Tracker['create'],
    remove: rec('remove'),
    comment: rec('comment'),
    editComment: rec('editComment'),
    deleteComment: rec('deleteComment'),
    attach: rec('attach'),
    upload: (async (key: string, f: { name: string; type: string }) => {
      calls.push({ source, op: 'upload', args: [key, f.name] })
      const url = source === 'linear' ? `https://uploads.linear.app/a/${f.name}` : 'https://me.atlassian.net/rest/api/3/attachment/content/77'
      return { url, image: f.type === 'image/png' }
    }) as Tracker['upload'],
    removeFile: rec('removeFile'),
    download: (async (url: string) => {
      calls.push({ source, op: 'download', args: [url] })
      return url.endsWith('.html')
        ? { name: 'evil.html', type: 'text/html', bytes: Buffer.from('<script>alert(1)</script>') }
        : { name: 'b.png', type: 'image/png', bytes: Buffer.from([1, 2, 3]) }
    }) as Tracker['download'],
    commentAuthor: (async () => 'me-lin') as Tracker['commentAuthor'],
    ...over,
  }
}

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(async () => {
  for (const b of bodies) expect(b).not.toContain(SECRET)
  await dropSessions(pool)
  await pool.end()
})
beforeEach(async () => {
  await pool.query('truncate connectors, grants, connector_calls, ticket_filters, operations cascade')
  store = new ConnectorStore(pool, randomBytes(32))
  calls = []
  fakes = { linear: fake('linear'), jira: fake('jira') }
  app = await buildApp({
    pool,
    store: new EventStore(pool),
    hub: {} as Hub,
    projectId: 'p',
    tickets: { pool, store, trackerFor: (kind) => fakes[kind] },
  })
  await loggedIn(app, pool)
})
afterEach(() => app.close())

const connectBoth = async () => {
  await store.save('linear', { key: `lin_api_${SECRET}` }, {})
  await store.save('jira', { site: 'me.atlassian.net', email: 'e@x', token: `jira_${SECRET}` }, {})
}
type M = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
const call = async (method: M, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}) })
  bodies.push(r.body)
  return r
}
const q = (f: Partial<TicketFilter>) =>
  encodeURIComponent(JSON.stringify({ mine: false, unassigned: false, trackers: 'all', projects: 'all', statuses: 'open', text: '', ...f }))
const logRows = async () => (await pool.query('select actor, magus, conversation_id, tool, input, ok, error from connector_calls order by id')).rows

describe('/api/tickets', () => {
  test('a tracker that is not connected answers 404 by name', async () => {
    const r = await call('GET', '/api/tickets/linear/488-1')
    expect(r.statusCode).toBe(404)
    expect(r.json()).toEqual({ error: 'Linear is not connected' })
  })

  test('the list merges both trackers newest first and its cursor continues each one', async () => {
    await connectBoth()
    const r = await call('GET', `/api/tickets?filter=${q({})}`)
    expect(r.statusCode).toBe(200)
    const b = r.json()
    // Linear's page has more after 488-2, so the page stops there.
    expect(b.rows.map((x: TicketRow) => x.key)).toEqual(['488-3', 'KAN-1', '488-2'])
    expect(decodeCursor(b.cursor)).toEqual({ linear: { token: 'L2', skip: 0 }, jira: 'done' })
    calls = []
    const r2 = await call('GET', `/api/tickets?filter=${q({})}&cursor=${b.cursor}`)
    expect(r2.json()).toEqual({ rows: [expect.objectContaining({ key: '488-1' })], cursor: null })
    expect(calls.filter((c) => c.op === 'page')).toEqual([{ source: 'linear', op: 'page', args: [expect.anything(), 'L2'] }])
  })

  test('the open statuses become each tracker’s own ids; Jira gets them by id', async () => {
    await connectBoth()
    await call('GET', `/api/tickets?filter=${q({})}`)
    const pages = calls.filter((c) => c.op === 'page')
    expect(pages.find((c) => c.source === 'linear')!.args[0]).toEqual({ state: { id: { in: ['ls-todo'] } } })
    expect(pages.find((c) => c.source === 'jira')!.args[0]).toBe('project in (KAN, SAM1) AND status in (10000) ORDER BY updated DESC')
  })

  test('an unchecked tracker is not queried', async () => {
    await connectBoth()
    const r = await call('GET', `/api/tickets?filter=${q({ trackers: ['linear'] })}`)
    expect(r.json().rows.every((x: TicketRow) => x.source === 'linear')).toBe(true)
    expect(calls.some((c) => c.source === 'jira')).toBe(false)
  })

  test('a tracker whose options fail is left out with its error; the other still answers', async () => {
    await connectBoth()
    fakes.jira = fake('jira', {
      options: async () => {
        throw new Error('Jira: unauthorized (401)')
      },
    })
    const o = await call('GET', `/api/tickets/options?filter=${q({})}`)
    expect(o.statusCode).toBe(200)
    expect(o.json().trackers).toEqual([
      { source: 'linear', count: 2, approximate: false },
      { source: 'jira', count: 0, approximate: false, error: 'Jira: unauthorized (401)' },
    ])
    expect(o.json().projects).toEqual(OPTS.linear.projects)
    const l = await call('GET', `/api/tickets?filter=${q({})}`)
    expect(l.statusCode).toBe(200)
    expect(l.json().rows.every((x: TicketRow) => x.source === 'linear')).toBe(true)
    expect(l.json().errors).toEqual([{ source: 'jira', error: 'Jira: unauthorized (401)' }])
  })

  test('a tracker whose page fails is left out with its error', async () => {
    await connectBoth()
    fakes.jira = fake('jira', {
      page: async () => {
        throw new Error('Jira: bad JQL (400)')
      },
    })
    const l = await call('GET', `/api/tickets?filter=${q({})}`)
    expect(l.statusCode).toBe(200)
    expect(l.json().rows.map((x: TicketRow) => x.key)).toEqual(['488-3', '488-2'])
    expect(l.json().errors).toEqual([{ source: 'jira', error: 'Jira: bad JQL (400)' }])
  })

  test('a tracker that fails on a later page keeps its place for the next Load more', async () => {
    await connectBoth()
    fakes.jira = fake('jira', {
      page: async () => {
        throw new Error('Jira: timeout')
      },
    })
    const from = Buffer.from(JSON.stringify({ linear: 'done', jira: { token: 'J2', skip: 1 } })).toString('base64url')
    const r = await call('GET', `/api/tickets?filter=${q({})}&cursor=${from}`)
    expect(r.json().errors).toEqual([{ source: 'jira', error: 'Jira: timeout' }])
    expect(decodeCursor(r.json().cursor)).toEqual({ linear: 'done', jira: { token: 'J2', skip: 1 } })
  })

  test('a saved project the tracker no longer has is dropped from its query', async () => {
    await connectBoth()
    await call('GET', `/api/tickets?filter=${q({ projects: ['jira:OLD', 'jira:KAN'] })}`)
    expect(calls.find((c) => c.op === 'page' && c.source === 'jira')!.args[0]).toBe('project in (KAN) AND status in (10000) ORDER BY updated DESC')
    calls = []
    const r = await call('GET', `/api/tickets?filter=${q({ projects: ['jira:OLD'] })}`)
    expect(r.statusCode).toBe(200)
    expect(calls.some((c) => c.op === 'page')).toBe(false)
  })

  test('a tracker with none of its projects checked is not queried', async () => {
    await connectBoth()
    await call('GET', `/api/tickets?filter=${q({ projects: ['linear:488'] })}`)
    expect(calls.some((c) => c.source === 'jira')).toBe(false)
  })

  test('options carry each connected tracker with its count, the projects, merged statuses and me', async () => {
    await connectBoth()
    const r = await call('GET', `/api/tickets/options?filter=${q({})}`)
    expect(r.json()).toEqual({
      trackers: [
        { source: 'linear', count: 2, approximate: false },
        { source: 'jira', count: 2, approximate: true },
      ],
      projects: [...OPTS.linear.projects, ...OPTS.jira.projects],
      statuses: [
        { name: 'Todo', closed: false, ids: { linear: ['ls-todo'] } },
        { name: 'Done', closed: true, ids: { linear: ['ls-done'], jira: ['10002'] } },
        { name: 'Da completare', closed: false, ids: { jira: ['10000'] } },
      ],
      me: { linear: OPTS.linear.me, jira: OPTS.jira.me },
    })
  })

  test('a Ticket comes back with its tracker file links proxied and other links untouched', async () => {
    await connectBoth()
    const t = (await call('GET', '/api/tickets/linear/488-1')).json()
    const p = (u: string) => `/api/tickets/linear/file?url=${encodeURIComponent(u)}`
    expect(t.md).toBe(`see ![s](${p('https://uploads.linear.app/a/b.png')}) and [w](https://example.com)`)
    expect(t.files.map((f: { url: string }) => f.url)).toEqual([p('https://uploads.linear.app/a/b.png'), 'https://github.com/x/y/pull/1'])
    expect(t.comments[0].md).toBe(`[f](${p('https://uploads.linear.app/c.txt')})`)
  })

  test('PATCH writes through the tracker with proxy links turned back, and logs one row as the user', async () => {
    await connectBoth()
    const md = `x [f](/api/tickets/linear/file?url=${encodeURIComponent('https://uploads.linear.app/c.txt')})`
    const r = await call('PATCH', '/api/tickets/linear/488-1', { title: 'New', md, status: 'Done', assignee: null })
    expect(r.statusCode).toBe(204)
    expect(calls.find((c) => c.op === 'update')!.args).toEqual(['488-1', { title: 'New', md: 'x [f](https://uploads.linear.app/c.txt)', status: 'Done', assignee: null }])
    expect(await logRows()).toEqual([
      expect.objectContaining({ actor: 'user', magus: null, conversation_id: null, tool: 'linear_update_issue', ok: true, error: null }),
    ])
  })

  test('a bad PATCH body is refused before the tracker', async () => {
    await connectBoth()
    const r = await call('PATCH', '/api/tickets/linear/488-1', { title: 5 })
    expect(r.statusCode).toBe(400)
    expect(calls.some((c) => c.op === 'update')).toBe(false)
  })

  test('a tracker error comes back as 502 with its message and is logged as failed', async () => {
    fakes.jira = fake('jira', {
      remove: async () => {
        throw new Error('Jira: 400 You do not have permission to delete issues in this project.')
      },
    })
    await connectBoth()
    const r = await call('DELETE', '/api/tickets/jira/KAN-1')
    expect(r.statusCode).toBe(502)
    expect(r.json()).toEqual({ error: 'Jira: 400 You do not have permission to delete issues in this project.' })
    expect(await logRows()).toEqual([
      expect.objectContaining({ actor: 'user', tool: 'jira_delete_issue', ok: false, error: 'Jira: 400 You do not have permission to delete issues in this project.' }),
    ])
  })

  test('someone else’s comment cannot be edited or deleted', async () => {
    fakes.linear = fake('linear', { commentAuthor: async () => 'someone-else' })
    await connectBoth()
    for (const [m, payload] of [
      ['PATCH', { md: 'mine now' }],
      ['DELETE', undefined],
    ] as const) {
      const r = await call(m, '/api/tickets/linear/488-1/comments/c9', payload)
      expect(r.statusCode).toBe(403)
      expect(r.json()).toEqual({ error: 'Only your own comments can be edited or deleted' })
    }
    expect(calls.some((c) => c.op === 'editComment' || c.op === 'deleteComment')).toBe(false)
  })

  test('your own comment can be edited', async () => {
    await connectBoth()
    const r = await call('PATCH', '/api/tickets/linear/488-1/comments/c1', { md: 'better' })
    expect(r.statusCode).toBe(204)
    expect(calls.find((c) => c.op === 'editComment')!.args).toEqual(['488-1', 'c1', 'better'])
  })

  test('a file is attached, logged without its data', async () => {
    await connectBoth()
    const data = Buffer.from('hello').toString('base64')
    const r = await call('POST', '/api/tickets/jira/KAN-1/files', { name: 'a.txt', type: 'text/plain', data })
    expect(r.statusCode).toBe(204)
    const [log] = await logRows()
    expect(log).toMatchObject({ actor: 'user', tool: 'jira_attach', ok: true })
    expect(JSON.stringify(log.input)).not.toContain(data)
    expect(log.input).toEqual({ key: 'KAN-1', name: 'a.txt', type: 'text/plain', size: 5 })
  })

  test('a file over 25 MB is refused with the exact text', async () => {
    await connectBoth()
    const data = Buffer.alloc(26 * 1024 * 1024).toString('base64')
    const r = await call('POST', '/api/tickets/linear/488-1/files', { name: 'big.bin', type: 'application/octet-stream', data })
    expect(r.statusCode).toBe(413)
    expect(r.json()).toEqual({ error: 'File too large: 25 MB at most per file' })
    expect(calls.some((c) => c.op === 'attach')).toBe(false)
  })

  test('a comment with files passes them to the tracker', async () => {
    await connectBoth()
    const f = { name: 'n.txt', type: 'text/plain', data: Buffer.from('x').toString('base64') }
    const r = await call('POST', '/api/tickets/linear/488-1/comments', { md: 'hi', files: [f] })
    expect(r.statusCode).toBe(204)
    expect(calls.find((c) => c.op === 'comment')!.args).toEqual(['488-1', 'hi', [f]])
    expect((await logRows())[0].input).toEqual({ key: '488-1', md: 'hi', files: [{ name: 'n.txt', type: 'text/plain', size: 1 }] })
  })

  test('create returns the new key', async () => {
    await connectBoth()
    const r = await call('POST', '/api/tickets', { source: 'jira', project: 'KAN', title: 'T', md: '' })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ key: 'KAN-9' })
    expect((await logRows())[0]).toMatchObject({ tool: 'jira_create_issue', ok: true })
  })

  test('proxy refuses foreign hosts', async () => {
    await connectBoth()
    for (const url of ['https://uploads.linear.app.evil.com/x', 'https://evil.com/a.png', 'https://me.atlassian.net/rest/api/3/myself']) {
      const r = await call('GET', `/api/tickets/linear/file?url=${encodeURIComponent(url)}`)
      expect(r.statusCode).toBe(400)
      expect(r.json()).toEqual({ error: 'not a Linear file' })
    }
    expect(calls.some((c) => c.op === 'download')).toBe(false)
  })

  test('proxy serves a tracker file; anything that could run script is a download in a sandbox', async () => {
    await connectBoth()
    const png = await call('GET', `/api/tickets/linear/file?url=${encodeURIComponent('https://uploads.linear.app/a/b.png')}`)
    expect(png.statusCode).toBe(200)
    expect(png.headers['content-type']).toBe('image/png')
    expect(png.headers['content-disposition']).toMatch(/^inline;/)
    expect(png.rawPayload).toEqual(Buffer.from([1, 2, 3]))
    const html = await call('GET', `/api/tickets/linear/file?url=${encodeURIComponent('https://uploads.linear.app/a/evil.html')}`)
    expect(html.headers['content-type']).toBe('application/octet-stream')
    expect(html.headers['content-disposition']).toMatch(/^attachment;/)
    expect(html.headers['content-security-policy']).toBe("sandbox; frame-ancestors 'none'")
    expect(html.headers['x-content-type-options']).toBe('nosniff')
  })

  test('a pasted key finds its tracker', async () => {
    await connectBoth()
    const r = await call('GET', `/api/tickets/ref?text=${encodeURIComponent('kan-1')}`)
    expect(r.json()).toEqual({ source: 'jira', key: 'KAN-1' })
    const none = await call('GET', `/api/tickets/ref?text=${encodeURIComponent('hello')}`)
    expect(none.statusCode).toBe(404)
  })

  test('the saved filter round-trips; a bad one is refused', async () => {
    expect((await call('GET', '/api/tickets/filter')).json()).toEqual({ mine: false, unassigned: false, trackers: 'all', projects: 'all', statuses: 'open', text: '' })
    const f = { mine: true, unassigned: false, trackers: ['jira'], projects: ['jira:KAN'], statuses: ['Done'], text: 'x' }
    expect((await call('PUT', '/api/tickets/filter', f)).statusCode).toBe(204)
    expect((await call('GET', '/api/tickets/filter')).json()).toEqual(f)
    for (const bad of [{ ...f, trackers: ['notion'] }, { ...f, statuses: 'closed' }, { ...f, mine: 'yes' }, { ...f, text: undefined }]) {
      expect((await call('PUT', '/api/tickets/filter', bad)).statusCode).toBe(400)
    }
  })

  describe('images inside text', () => {
    const p = (u: string) => `/api/tickets/${u.includes('linear') ? 'linear' : 'jira'}/file?url=${encodeURIComponent(u)}`
    const PNG = { name: 'a [1].png', type: 'image/png', data: Buffer.from('x').toString('base64') }

    test('an uploaded image comes back as an image snippet with the proxy path, and is logged', async () => {
      await connectBoth()
      const r = await call('POST', '/api/tickets/jira/KAN-1/uploads', PNG)
      expect(r.statusCode).toBe(200)
      expect(r.json()).toEqual({ md: `![a \\[1\\].png](${p('https://me.atlassian.net/rest/api/3/attachment/content/77')})` })
      const log = (await pool.query(`select tool, input from connector_calls`)).rows[0]
      expect(log).toEqual({ tool: 'jira_upload', input: { key: 'KAN-1', name: 'a [1].png', type: 'image/png', size: 1 } })
    })

    test('any other file comes back as a link', async () => {
      await connectBoth()
      const r = await call('POST', '/api/tickets/linear/488-1/uploads', { name: 'a.pdf', type: 'application/pdf', data: 'eA==' })
      expect(r.json()).toEqual({ md: `[a.pdf](${p('https://uploads.linear.app/a/a.pdf')})` })
    })

    test('an upload over 25 MB is refused', async () => {
      await connectBoth()
      const data = Buffer.alloc(26 * 1024 * 1024).toString('base64')
      const r = await call('POST', '/api/tickets/jira/KAN-1/uploads', { name: 'big.png', type: 'image/png', data })
      expect(r.statusCode).toBe(413)
      expect(calls.some((c) => c.op === 'upload')).toBe(false)
    })

    test('a write whose images became links answers 200 with the notice', async () => {
      await connectBoth()
      const linked = async () => ({ linked: ['a.png', 'b.png'] })
      fakes.jira = fake('jira', { update: linked, comment: linked, editComment: linked, commentAuthor: async () => 'me-jira' })
      const notice = 'Shown as a link in Jira (inline image not available): a.png, b.png.'
      for (const [m, url, body] of [
        ['PATCH', '/api/tickets/jira/KAN-1', { md: 'x' }],
        ['POST', '/api/tickets/jira/KAN-1/comments', { md: 'x' }],
        ['PATCH', '/api/tickets/jira/KAN-1/comments/c1', { md: 'x' }],
      ] as const) {
        const r = await call(m, url, body)
        expect(r.statusCode).toBe(200)
        expect(r.json()).toEqual({ notice })
      }
    })

    test('a write with nothing linked still answers 204', async () => {
      await connectBoth()
      fakes.jira = fake('jira', { update: async () => ({ linked: [] }) })
      expect((await call('PATCH', '/api/tickets/jira/KAN-1', { md: 'x' })).statusCode).toBe(204)
    })
  })
})

describe('the Operations log (ticket kind)', () => {
  const ops = async () => (await pool.query('select kind, outcome, title, by, details from operations order by id')).rows as Array<{ kind: string; outcome: string; title: string; by: string; details: [string, string][] }>

  test('a user write is one ok row by the user, with the ticket and the tracker; never the comment text', async () => {
    await connectBoth()
    expect((await call('POST', '/api/tickets/jira/KAN-31/comments', { md: 'COMMENT-SENTINEL' })).statusCode).toBe(204)
    expect((await call('PATCH', '/api/tickets/jira/KAN-30', { status: 'Done' })).statusCode).toBe(204)
    expect((await call('PATCH', '/api/tickets/linear/488-1', { title: 'TITLE-SENTINEL', md: 'DESC-SENTINEL' })).statusCode).toBe(204)
    expect((await call('POST', '/api/tickets', { source: 'jira', project: 'KAN', title: 'NEW-SENTINEL', md: 'BODY-SENTINEL' })).statusCode).toBe(200)
    const r = await ops()
    expect(r).toEqual([
      { kind: 'ticket', outcome: 'ok', title: 'Comment added · KAN-31 (Jira)', by: 'user', details: [['Tracker', 'Jira'], ['Ticket', 'KAN-31']] },
      { kind: 'ticket', outcome: 'ok', title: 'Status changed · KAN-30 (Jira)', by: 'user', details: [['Tracker', 'Jira'], ['Ticket', 'KAN-30']] },
      { kind: 'ticket', outcome: 'ok', title: 'Issue updated · 488-1 (Linear)', by: 'user', details: [['Tracker', 'Linear'], ['Ticket', '488-1'], ['Changed', 'title, description']] },
      { kind: 'ticket', outcome: 'ok', title: 'Issue created · KAN-9 (Jira)', by: 'user', details: [['Tracker', 'Jira'], ['Ticket', 'KAN-9'], ['Project', 'KAN']] },
    ])
    for (const s of ['COMMENT-SENTINEL', 'TITLE-SENTINEL', 'DESC-SENTINEL', 'NEW-SENTINEL', 'BODY-SENTINEL']) expect(JSON.stringify(r)).not.toContain(s)
    // connector_calls is unchanged: every write is still there with its input.
    expect((await logRows()).map((x) => x.tool)).toEqual(['jira_comment', 'jira_update_issue', 'linear_update_issue', 'jira_create_issue'])
  })

  test('a read is never logged', async () => {
    await connectBoth()
    expect((await call('GET', '/api/tickets/linear/488-1')).statusCode).toBe(200)
    expect((await call('GET', `/api/tickets?filter=${q({})}`)).statusCode).toBe(200)
    expect(await ops()).toEqual([])
  })

  test("a failed write is a failed row with the tracker's error", async () => {
    await connectBoth()
    fakes.jira = fake('jira', {
      remove: async () => {
        throw new Error('Jira: forbidden (403)')
      },
    })
    expect((await call('DELETE', '/api/tickets/jira/KAN-30')).statusCode).toBe(502)
    expect(await ops()).toEqual([
      { kind: 'ticket', outcome: 'failed', title: 'Issue not deleted · KAN-30 (Jira)', by: 'user', details: [['Tracker', 'Jira'], ['Ticket', 'KAN-30'], ['Error', 'Jira: forbidden (403)']] },
    ])
  })

  test('a failing log write never fails the tracker call', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const seen: OpEntry[] = []
    await app.close()
    app = await buildApp({
      pool,
      store: new EventStore(pool),
      hub: {} as Hub,
      projectId: 'p',
      ops: { record: async (e: OpEntry) => (seen.push(e), Promise.reject(new Error('operations table gone'))) },
      tickets: { pool, store, trackerFor: (kind) => fakes[kind] },
    })
    await loggedIn(app, pool)
    await connectBoth()
    expect((await call('POST', '/api/tickets/linear/488-1/comments', { md: 'x' })).statusCode).toBe(204)
    expect(calls.some((c) => c.op === 'comment')).toBe(true)
    expect(seen.map((e) => [e.kind, e.title])).toEqual([['ticket', 'Comment added · 488-1 (Linear)']])
    err.mockRestore()
  })
})
