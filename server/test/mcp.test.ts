import { fileURLToPath } from 'node:url'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentKind } from '../src/agents/types.js'
import { Hub } from '../src/hub.js'
import { createHash } from 'node:crypto'
import { ExtTools, onMcpsChanged } from '../src/mcps/ext.js'
import { McpPool } from '../src/mcps/client.js'
import type { McpEntry } from '../src/store/mcps.js'
import { McpTokens, registerMcp } from '../src/mcp.js'
import type { Grants, Kind } from '../src/store/connectors.js'

let grants: Partial<Record<Kind, Grants>>
const calls: unknown[] = []

async function app(tokens: McpTokens): Promise<FastifyInstance> {
  const a = Fastify()
  registerMcp(a, {
    tokens,
    grantsOf: async () => grants,
    runner: {
      call: async (ctx, name, args) => {
        calls.push([ctx, name, args])
        return name === 'linear_comment' && grants.linear?.[ctx.magus] !== 'write' ? { ok: false, text: 'not granted to this Magus' } : { ok: true, text: `ran ${name}` }
      },
    },
  })
  return a
}

const rpc = (a: FastifyInstance, token: string | null, method: string, params?: unknown, id: number | null = 1) =>
  a.inject({
    method: 'POST',
    url: '/mcp',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}), ...(id !== null ? { id } : {}) },
  })

describe('MAGI MCP endpoint', () => {
  test('no token or a made-up token is 401', async () => {
    const a = await app(new McpTokens())
    expect((await rpc(a, null, 'tools/list')).statusCode).toBe(401)
    expect((await rpc(a, 'f'.repeat(64), 'tools/list')).statusCode).toBe(401)
  })

  test('S-56: the token is checked before the body is read, and /mcp takes at most 1 MiB even when the server takes more', async () => {
    const tokens = new McpTokens()
    const a = Fastify({ bodyLimit: 30 * 1024 * 1024 })
    registerMcp(a, { tokens, grantsOf: async () => ({}), runner: { call: async () => ({ ok: true, text: '' }) } })
    // No token and a body that does not parse: refused for the token, the body is never parsed.
    const bad = await a.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' }, payload: '{not json' })
    expect(bad.statusCode).toBe(401)
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(2 * 1024 * 1024) } })
    expect((await a.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' }, payload: big })).statusCode).toBe(401)
    const t = tokens.issue({ conversationId: 'c1', magus: 'casper' })
    expect((await a.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, payload: big })).statusCode).toBe(413)
    expect((await rpc(a, t, 'ping')).statusCode).toBe(200)
  })

  test('initialize echoes the protocol version and declares tools; initialized is 202', async () => {
    const tokens = new McpTokens()
    const a = await app(tokens)
    const t = tokens.issue({ conversationId: 'c1', magus: 'balthasar' })
    const r = (await rpc(a, t, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code' } })).json()
    expect(r).toMatchObject({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'magi' } } })
    expect((await rpc(a, t, 'notifications/initialized', undefined, null)).statusCode).toBe(202)
    expect((await rpc(a, t, 'ping')).json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} })
  })

  test('tools/list follows the Magus Grant', async () => {
    grants = { linear: { melchior: 'write', balthasar: 'read', casper: 'off' } }
    const tokens = new McpTokens()
    const a = await app(tokens)
    const list = async (magus: 'melchior' | 'balthasar' | 'casper') =>
      (await rpc(a, tokens.issue({ conversationId: 'c1', magus }), 'tools/list')).json().result.tools.map((t: { name: string }) => t.name)
    expect(await list('balthasar')).toContain('linear_get_issue')
    expect(await list('balthasar')).not.toContain('linear_comment')
    expect(await list('melchior')).toContain('linear_comment')
    expect(await list('casper')).toEqual(['magi_declare'])
  })

  test('magi_declare is listed for every Magus whatever its Grant, and a call goes to declare as the token owner', async () => {
    grants = {}
    const tokens = new McpTokens()
    const seen: unknown[] = []
    const a = Fastify()
    registerMcp(a, {
      tokens,
      grantsOf: async () => grants,
      runner: { call: async () => ({ ok: true, text: 'runner' }) },
      declare: async (ctx, args) => (seen.push([ctx, args]), { ok: true, text: 'Stored: x' }),
    })
    for (const magus of ['melchior', 'balthasar', 'casper'] as const) {
      const tools = (await rpc(a, tokens.issue({ conversationId: 'c1', magus }), 'tools/list')).json().result.tools
      const d = tools.find((t: { name: string }) => t.name === 'magi_declare')
      expect(d.inputSchema).toMatchObject({ type: 'object', required: ['call'], properties: { call: {}, danger: {}, rule: {} } })
    }
    const t = tokens.issue({ conversationId: 'c1', magus: 'casper' })
    const r = (await rpc(a, t, 'tools/call', { name: 'magi_declare', arguments: { call: 'npm test', danger: 'prod' } })).json()
    expect(r.result).toEqual({ content: [{ type: 'text', text: 'Stored: x' }], isError: false })
    expect(seen).toEqual([[{ conversationId: 'c1', magus: 'casper' }, { call: 'npm test', danger: 'prod' }]])
  })

  test('magi_request_file is listed only when MAGI can serve it, and a call goes to requestFile as the token owner', async () => {
    grants = {}
    const tokens = new McpTokens()
    const seen: unknown[] = []
    const a = Fastify()
    registerMcp(a, {
      tokens,
      grantsOf: async () => grants,
      runner: { call: async () => ({ ok: true, text: 'runner' }) },
      requestFile: async (ctx, args) => (seen.push([ctx, args]), { ok: true, text: '/data/work/c1/inbox-melchior/plan.txt' }),
    })
    const t = tokens.issue({ conversationId: 'c1', magus: 'melchior' })
    const tool = (await rpc(a, t, 'tools/list')).json().result.tools.find((x: { name: string }) => x.name === 'magi_request_file')
    expect(tool.inputSchema).toMatchObject({ type: 'object', required: ['path', 'why'], properties: { path: { type: 'string' }, why: { type: 'string' } } })
    const r = (await rpc(a, t, 'tools/call', { name: 'magi_request_file', arguments: { path: 'notes/plan.txt', why: 'need it' } })).json()
    expect(r.result).toEqual({ content: [{ type: 'text', text: '/data/work/c1/inbox-melchior/plan.txt' }], isError: false })
    expect(seen).toEqual([[{ conversationId: 'c1', magus: 'melchior' }, { path: 'notes/plan.txt', why: 'need it' }]])
    // Without requestFile (no shared folder) the tool is not listed.
    const b = await app(tokens)
    expect((await rpc(b, t, 'tools/list')).json().result.tools.map((x: { name: string }) => x.name)).not.toContain('magi_request_file')
  })

  // Spec 2026-12-04-reachable-services §4, §5: both tools exist only when MAGI has a service port pool.
  test('magi_open_port and magi_declare_service are listed only with a port pool, and a call goes to the Hub as the token owner', async () => {
    grants = {}
    const tokens = new McpTokens()
    const seen: unknown[] = []
    const a = Fastify()
    registerMcp(a, {
      tokens,
      grantsOf: async () => grants,
      runner: { call: async () => ({ ok: true, text: 'runner' }) },
      openPort: async (ctx, args) => (seen.push(['open', ctx, args]), { ok: true, text: 'port 5180' }),
      declareService: async (ctx, args) => (seen.push(['declare', ctx, args]), { ok: false, text: 'refused' }),
    })
    const t = tokens.issue({ conversationId: 'c1', magus: 'casper' })
    const tools = (await rpc(a, t, 'tools/list')).json().result.tools as Array<{ name: string; inputSchema: Record<string, unknown> }>
    const open = tools.find((x) => x.name === 'magi_open_port')!
    const decl = tools.find((x) => x.name === 'magi_declare_service')!
    expect(open.inputSchema).toMatchObject({ type: 'object', required: ['name'], properties: { name: { type: 'string' }, kind: { enum: ['http', 'tcp'] }, path: { type: 'string' } } })
    // Review part 1 Minor 9: name, cwd and command are required unless `none: true` (MAGI checks it), so no schema `required`.
    expect(decl.inputSchema).toMatchObject({ type: 'object', properties: { name: {}, cwd: {}, command: {}, kind: { enum: ['http', 'tcp'] }, path: {}, none: { type: 'boolean' } } })
    expect(decl.inputSchema.required).toBeUndefined()
    // Ruling S11: also any Magus during its three-Magi answer; MAGI keeps the declaration of the published version.
    expect((decl as { description?: string }).description).toMatch(/during your answer in a three-Magi turn/)
    expect((decl as { description?: string }).description).toMatch(/only the declaration of the version MAGI publishes is kept/)
    // Update 2026-12-11: with no file changed it is still served, and its address is not live until MAGI runs it.
    expect((decl as { description?: string }).description).toMatch(/When no Magus changed a file, MAGI starts the last declaration of each name as soon as all answers are in, from the current version\./)
    expect((decl as { description?: string }).description).toMatch(/Never give its address as live before MAGI reports it running\./)
    // Ruling S15: without serviceBind (outside Docker) the descriptions say 127.0.0.1, never 0.0.0.0.
    expect((open as { description?: string }).description).toMatch(/Listen on 127\.0\.0\.1 at that port/)
    expect((decl as { description?: string }).description).toContain('HOST=127.0.0.1')
    for (const x of [open, decl]) expect((x as { description?: string }).description).not.toContain('0.0.0.0')
    const inDocker = Fastify()
    registerMcp(inDocker, { tokens, grantsOf: async () => grants, runner: { call: async () => ({ ok: true, text: '' }) }, openPort: async () => ({ ok: true, text: '' }), declareService: async () => ({ ok: true, text: '' }), serviceBind: '0.0.0.0' })
    const dockerTools = (await rpc(inDocker, t, 'tools/list')).json().result.tools as Array<{ name: string; description: string }>
    expect(dockerTools.find((x) => x.name === 'magi_open_port')!.description).toMatch(/Listen on 0\.0\.0\.0 at that port \(127\.0\.0\.1 is unreachable from outside the container\)/)
    expect(dockerTools.find((x) => x.name === 'magi_declare_service')!.description).toContain('HOST=0.0.0.0')
    const r1 = (await rpc(a, t, 'tools/call', { name: 'magi_open_port', arguments: { name: 'web' } })).json()
    expect(r1.result).toEqual({ content: [{ type: 'text', text: 'port 5180' }], isError: false })
    const r2 = (await rpc(a, t, 'tools/call', { name: 'magi_declare_service', arguments: { name: 'web', cwd: '.', command: 'npm start' } })).json()
    expect(r2.result).toEqual({ content: [{ type: 'text', text: 'refused' }], isError: true })
    expect(seen).toEqual([
      ['open', { conversationId: 'c1', magus: 'casper' }, { name: 'web' }],
      ['declare', { conversationId: 'c1', magus: 'casper' }, { name: 'web', cwd: '.', command: 'npm start' }],
    ])
    // No pool: neither tool is listed, and a call never reaches the Connector runner as a service tool.
    const b = await app(tokens)
    const names = (await rpc(b, t, 'tools/list')).json().result.tools.map((x: { name: string }) => x.name)
    expect(names).not.toContain('magi_open_port')
    expect(names).not.toContain('magi_declare_service')
  })

  test('magi_declare without a Conversation to store it in is a tool error', async () => {
    const tokens = new McpTokens()
    const a = await app(tokens)
    const r = (await rpc(a, tokens.issue({ conversationId: 'c1', magus: 'casper' }), 'tools/call', { name: 'magi_declare', arguments: { call: 'x' } })).json()
    expect(r.result.isError).toBe(true)
  })

  test('tools/call acts as the token owner only and reports refusals as tool errors', async () => {
    grants = { linear: { melchior: 'write', balthasar: 'read', casper: 'off' } }
    const tokens = new McpTokens()
    const a = await app(tokens)
    const t = tokens.issue({ conversationId: 'c9', magus: 'balthasar' })
    const r = (await rpc(a, t, 'tools/call', { name: 'linear_comment', arguments: { id: '488-5', body: 'x', magus: 'melchior' } })).json()
    expect(r.result).toEqual({ content: [{ type: 'text', text: 'not granted to this Magus' }], isError: true })
    expect(calls.at(-1)).toEqual([{ conversationId: 'c9', magus: 'balthasar' }, 'linear_comment', { id: '488-5', body: 'x', magus: 'melchior' }])
  })

  test('an unknown method is a JSON-RPC error', async () => {
    const tokens = new McpTokens()
    const a = await app(tokens)
    expect((await rpc(a, tokens.issue({ conversationId: 'c1', magus: 'casper' }), 'resources/list')).json()).toMatchObject({ error: { code: -32601 } })
  })

  test('revoking a Conversation kills its tokens', async () => {
    const tokens = new McpTokens()
    const a = await app(tokens)
    const t = tokens.issue({ conversationId: 'c1', magus: 'casper' })
    const other = tokens.issue({ conversationId: 'c2', magus: 'casper' })
    tokens.revoke('c1')
    expect((await rpc(a, t, 'tools/list')).statusCode).toBe(401)
    expect((await rpc(a, other, 'tools/list')).statusCode).toBe(200)
  })
})

describe('external MCP tools on /mcp', () => {
  const FIXTURE = fileURLToPath(new URL('./fixtures/echo-mcp.mjs', import.meta.url))
  const off = { on: false, rules: null }
  const conn = (...a: string[]) => ({ command: process.execPath, args: [FIXTURE, ...a] })
  const mk = (name: string, connection: McpEntry['connection'], magi: McpEntry['magi'], rules: McpEntry['rules'] = {}): McpEntry => ({ id: name, name, connection, rules, magi })
  let pool: McpPool
  afterEach(() => pool.closeAll())

  async function withExt(entries: McpEntry[], timeoutMs = 3000, kinds: Partial<Record<'melchior' | 'balthasar' | 'casper', AgentKind>> = {}) {
    pool = new McpPool({ timeoutMs })
    const ext = new ExtTools({ list: async () => entries }, pool, async (m) => kinds[m] ?? 'claude')
    const tokens = new McpTokens()
    grants = { linear: { melchior: 'write', balthasar: 'write', casper: 'write' } }
    const a = Fastify()
    registerMcp(a, { tokens, grantsOf: async () => grants, runner: { call: async (_c, n) => ({ ok: true, text: `ran ${n}` }) }, ext })
    const as = (magus: 'melchior' | 'balthasar' | 'casper') => tokens.issue({ conversationId: 'c1', magus })
    const names = async (magus: 'melchior' | 'balthasar' | 'casper') => (await rpc(a, as(magus), 'tools/list')).json().result.tools.map((t: { name: string }) => t.name) as string[]
    return { a, as, names, ext }
  }

  test('an MCP that is on lists its tools as <name>__<tool>; one that is off does not', async () => {
    const { names } = await withExt([mk('fs', conn(), { melchior: { on: true, rules: null }, balthasar: off, casper: off })])
    expect(await names('melchior')).toEqual(expect.arrayContaining(['fs__echo', 'fs__env', 'fs__argv', 'linear_get_issue']))
    expect(await names('casper')).not.toContain('fs__echo')
    expect((await names('casper')).some((n) => n.startsWith('fs__'))).toBe(false)
  })

  test('two Magi with different rules get different connections to the same server', async () => {
    const { a, as } = await withExt([mk('fs', conn(), { melchior: { on: true, rules: null }, balthasar: off, casper: { on: true, rules: { args: ['--c'] } } }, { args: ['--general'] })])
    const argv = async (m: 'melchior' | 'casper') => (await rpc(a, as(m), 'tools/call', { name: 'fs__argv', arguments: {} })).json().result.content[0].text
    expect(await argv('melchior')).toBe(JSON.stringify(['--general']))
    expect(await argv('casper')).toBe(JSON.stringify(['--c']))
  })

  test('a call to a tool of an MCP that is off for that Magus is refused, and a Connector call still goes to the runner', async () => {
    const { a, as } = await withExt([mk('fs', conn(), { melchior: { on: true, rules: null }, balthasar: off, casper: off })])
    const r = (await rpc(a, as('casper'), 'tools/call', { name: 'fs__echo', arguments: { text: 'x' } })).json().result
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toMatch(/not enabled/)
    expect((await rpc(a, as('casper'), 'tools/call', { name: 'linear_get_issue', arguments: {} })).json().result.content[0].text).toBe('ran linear_get_issue')
  })

  test('an MCP that never answers is left out and every Connector tool still lists; calling its tool says why', async () => {
    const { a, as, names } = await withExt([mk('fs', conn('hang'), { melchior: { on: true, rules: null }, balthasar: off, casper: off })], 300)
    const list = await names('melchior')
    expect(list).toContain('linear_get_issue')
    expect(list).toContain('linear_comment')
    expect(list.some((n) => n.startsWith('fs__'))).toBe(false)
    const r = (await rpc(a, as('melchior'), 'tools/call', { name: 'fs__echo', arguments: {} })).json().result
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toMatch(/"fs" is unavailable/)
    expect(r.content[0].text).toMatch(/300 ms/)
  })

  test('a server that crashes on a call returns a tool error and keeps the Connector tools listed', async () => {
    const { a, as, names } = await withExt([mk('fs', conn('crash-on-call'), { melchior: { on: true, rules: null }, balthasar: off, casper: off })])
    expect(await names('melchior')).toContain('fs__echo')
    const r = (await rpc(a, as('melchior'), 'tools/call', { name: 'fs__echo', arguments: {} })).json().result
    expect(r.isError).toBe(true)
    expect(await names('melchior')).toContain('linear_get_issue')
  })

  const on = { on: true, rules: null }
  test('hintsOf: the hints of a tool listed to that Magus, null when it has none, undefined when it is not external', async () => {
    const { names, ext } = await withExt([mk('fs', conn(), { melchior: on, balthasar: off, casper: off })])
    expect(ext.hintsOf('melchior', 'fs__echo')).toBeUndefined() // not listed yet
    await names('melchior')
    expect(ext.hintsOf('melchior', 'fs__echo')).toEqual({ readOnlyHint: true })
    expect(ext.hintsOf('melchior', 'fs__env')).toBeNull()
    expect(ext.hintsOf('melchior', 'linear_get_issue')).toBeUndefined()
    expect(ext.hintsOf('casper', 'fs__echo')).toBeUndefined()
  })

  test('Hub.extToolHints reads the same answer', async () => {
    const { names, ext } = await withExt([mk('fs', conn(), { melchior: on, balthasar: off, casper: off })])
    await names('melchior')
    const hub = new Hub({ ext } as never)
    expect(hub.extToolHints('melchior', 'fs__echo')).toEqual({ readOnlyHint: true })
    expect(hub.extToolHints('melchior', 'fs__env')).toBeNull()
    expect(hub.extToolHints('melchior', 'Bash')).toBeUndefined()
    expect(new Hub({} as never).extToolHints('melchior', 'fs__echo')).toBeUndefined()
  })

  test('two Magi with different connections keep separate hints; one Magus listing again does not touch the other', async () => {
    const e = mk('fs', conn(), { melchior: on, balthasar: off, casper: { on: true, rules: { args: ['--c'] } } })
    const { names, ext } = await withExt([e])
    await names('melchior')
    expect(ext.hintsOf('casper', 'fs__echo')).toBeUndefined()
    await names('casper')
    expect(ext.hintsOf('casper', 'fs__echo')).toEqual({ readOnlyHint: true })
    e.magi.casper = off // casper lists again with the MCP off: its hints go, melchior's stay
    await names('casper')
    expect(ext.hintsOf('casper', 'fs__echo')).toBeUndefined()
    expect(ext.hintsOf('melchior', 'fs__echo')).toEqual({ readOnlyHint: true })
  })

  test('forget clears the hints of the named MCPs for every Magus and leaves the others', async () => {
    const { names, ext } = await withExt([mk('fs', conn(), { melchior: on, balthasar: on, casper: off }), mk('other', conn(), { melchior: on, balthasar: off, casper: off })])
    await names('melchior')
    await names('balthasar')
    ext.forget(['fs'])
    expect(ext.hintsOf('melchior', 'fs__echo')).toBeUndefined()
    expect(ext.hintsOf('balthasar', 'fs__echo')).toBeUndefined()
    expect(ext.hintsOf('melchior', 'other__echo')).toEqual({ readOnlyHint: true })
  })

  test('access names the enabled MCPs and changes when a Magus rule changes', async () => {
    const e = mk('fs', conn(), { melchior: { on: true, rules: null }, balthasar: off, casper: off })
    const { ext } = await withExt([e])
    const a = await ext.access('melchior')
    expect(a.names).toEqual(['fs'])
    expect((await ext.access('casper')).names).toEqual([])
    e.magi.melchior = { on: true, rules: { args: ['--x'] } }
    expect((await ext.access('melchior')).sig).not.toBe(a.sig)
    expect(a.sig).not.toContain('node')
  })

  test('C3: the signature is salted per process: not the plain hash of the connection (secrets included), same for the same state, different for another ExtTools', async () => {
    const e = mk('fs', { ...conn(), env: { TOKEN: 'sentinel-secret-1' } }, { melchior: { on: true, rules: null }, balthasar: off, casper: off })
    const { ext } = await withExt([e])
    const sig = (await ext.access('melchior')).sig
    expect(sig).toMatch(/^[0-9a-f]{16}$/)
    expect((await ext.access('melchior')).sig).toBe(sig)
    const plain = createHash('sha256').update(JSON.stringify([{ name: 'fs', conn: JSON.stringify({ args: [FIXTURE], command: process.execPath, env: { TOKEN: 'sentinel-secret-1' } }) }])).digest('hex').slice(0, 16)
    expect(sig).not.toBe(plain)
    const other = new ExtTools({ list: async () => [e] }, pool)
    expect((await other.access('melchior')).sig).not.toBe(sig)
  })

  test('C1: the MCP\'s own timeout is used for its list and its calls, not the pool default', async () => {
    const slow = mk('fs', conn('slow-call'), { melchior: on, balthasar: off, casper: off })
    const { a, as } = await withExt([slow], 300) // pool default 300 ms; the call answers after 700 ms
    const call = async () => (await rpc(a, as('melchior'), 'tools/call', { name: 'fs__echo', arguments: { text: 'q' } })).json().result
    expect((await call()).isError).toBe(true)
    slow.timeoutMs = 3000
    const r = await call()
    expect(r.isError).toBeFalsy()
    expect(r.content[0].text).toBe('echo:q')
  })

  test('fix round I3: a long MCP timeout never lengthens the listing: a hung list is cut at the pool default', async () => {
    const e = mk('fs', conn('hang'), { melchior: on, balthasar: off, casper: off })
    e.timeoutMs = 300_000
    const { names } = await withExt([e], 300)
    const t0 = Date.now()
    const list = await names('melchior')
    expect(Date.now() - t0).toBeLessThan(2500)
    expect(list).toContain('linear_get_issue')
  })

  test('C4: onMcpsChanged re-reads the secrets, forgets the hints of the named MCPs, then tells the hub, in that order', async () => {
    const order: string[] = []
    const ext = { forget: (n: string[]) => void order.push(`forget:${n.join(',')}`) }
    await onMcpsChanged({ readSecrets: async () => void order.push('secrets'), ext, grantsChanged: async () => void order.push('hub') })(['fs', 'old'])
    expect(order).toEqual(['secrets', 'forget:fs,old', 'hub'])
  })

  test('C4: through a real ExtTools, a rename drops the hints of the old name', async () => {
    const e = mk('fs', conn(), { melchior: on, balthasar: off, casper: off })
    const { names, ext } = await withExt([e])
    await names('melchior')
    expect(ext.hintsOf('melchior', 'fs__echo')).toEqual({ readOnlyHint: true })
    await onMcpsChanged({ readSecrets: async () => {}, ext, grantsChanged: async () => {} })(['fs'])
    expect(ext.hintsOf('melchior', 'fs__echo')).toBeUndefined()
  })

  test('I2: a Codex Magus gets no external MCP tools until Codex MCP approvals are seen live; a call says why', async () => {
    const { a, as, names, ext } = await withExt([mk('fs', conn(), { melchior: on, balthasar: off, casper: on })], 3000, { casper: 'codex' })
    expect(await names('melchior')).toContain('fs__echo')
    const list = await names('casper')
    expect(list.some((n) => n.startsWith('fs__'))).toBe(false)
    expect(list).toContain('linear_get_issue')
    expect(ext.hintsOf('casper', 'fs__echo')).toBeUndefined()
    const r = (await rpc(a, as('casper'), 'tools/call', { name: 'fs__echo', arguments: { text: 'x' } })).json().result
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toBe('The MCP "fs" is unavailable: external MCPs not yet verified for Codex')
    expect((await rpc(a, as('melchior'), 'tools/call', { name: 'fs__echo', arguments: { text: 'x' } })).json().result.content[0].text).toBe('echo:x')
    // Its access line names no MCP and its signature never restarts it on MCP saves.
    expect(await ext.access('casper')).toEqual({ names: [], sig: '' })
    expect((await ext.access('melchior')).names).toEqual(['fs'])
  })
})

describe('m8: external MCP errors are redacted before they reach the agent', () => {
  const TOKEN = 'tok-AbCd1234EfGh5678'
  const QSECRET = 'qs-ZyXw9876VuTs5432'
  const entry: McpEntry = {
    id: 'web',
    name: 'web',
    connection: { url: `https://mcp.example.com/mcp?token=${QSECRET}`, headers: { Authorization: `Bearer ${TOKEN}` } },
    rules: {},
    magi: { melchior: { on: true, rules: null }, balthasar: { on: false, rules: null }, casper: { on: false, rules: null } },
  }
  const echo = `401 Unauthorized: got Authorization: Bearer ${TOKEN} for https://mcp.example.com/mcp?token=${QSECRET}`
  const seen = (s: string) => expect(s.includes(TOKEN) || s.includes(QSECRET), s).toBe(false)

  test('the down reason and the call text never carry the Authorization token or the query secret', async () => {
    const pool = {
      tools: async () => {
        throw new Error(echo)
      },
      call: async () => ({ ok: false, text: echo }),
    }
    const ext = new ExtTools({ list: async () => [entry] }, pool as never)
    await ext.list('melchior') // fills the down reason
    const withText = await ext.call('melchior', 'web__x', {})
    expect(withText?.text).toMatch(/"web" is unavailable/)
    seen(withText!.text)
    const noText = await new ExtTools({ list: async () => [entry] }, { tools: pool.tools, call: async () => ({ ok: false, text: '' }) } as never)
    await noText.list('melchior')
    const r = await noText.call('melchior', 'web__x', {})
    expect(r?.text).toMatch(/"web" is unavailable/)
    seen(r!.text)
  })
})
