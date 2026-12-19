import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, test } from 'vitest'
import { McpPool } from '../src/mcps/client.js'
import type { Connection } from '../src/store/mcps.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/echo-mcp.mjs', import.meta.url))
const conn = (...args: string[]): Connection => ({ command: process.execPath, args: [FIXTURE, ...args] })
let pool: McpPool
afterEach(() => pool.closeAll())

describe('McpPool', () => {
  test('lists the tools with their annotations and a call returns its text', async () => {
    pool = new McpPool()
    const tools = await pool.tools(conn())
    expect(tools.find((t) => t.name === 'echo')).toMatchObject({ description: 'Echoes text', annotations: { readOnlyHint: true } })
    expect(await pool.call(conn(), 'echo', { text: 'hi' })).toEqual({ ok: true, text: 'echo:hi' })
  })

  test('rules args reach the server', async () => {
    pool = new McpPool()
    expect(await pool.call(conn('--x'), 'argv', {})).toEqual({ ok: true, text: JSON.stringify(['--x']) })
  })

  test('a server that never answers makes tools() reject after the timeout', async () => {
    pool = new McpPool({ timeoutMs: 300 })
    await expect(pool.tools(conn('hang'))).rejects.toThrow(/300 ms/)
  })

  test('a server that exits mid-call gives ok:false and the pool stays usable', async () => {
    pool = new McpPool({ timeoutMs: 2000 })
    const r = await pool.call(conn('crash-on-call'), 'echo', {})
    expect(r.ok).toBe(false)
    expect(await pool.call(conn(), 'echo', { text: 'again' })).toEqual({ ok: true, text: 'echo:again' })
    // the crashed connection reconnects too
    expect((await pool.tools(conn('crash-on-call'))).length).toBeGreaterThan(0)
  })

  test('one client per distinct connection, keyed by canonical JSON', async () => {
    pool = new McpPool()
    const a = { command: process.execPath, args: [FIXTURE], env: { A: '1', B: '2' } }
    const b = { env: { B: '2', A: '1' }, args: [FIXTURE], command: process.execPath }
    await pool.tools(a)
    await pool.tools(b)
    expect((pool as unknown as { clients: Map<string, unknown> }).clients.size).toBe(1)
  })

  test('a stdio server gets only the Connection env plus PATH and HOME, never MAGI env', async () => {
    process.env.MAGI_LEAK_PROBE = 'leaked'
    try {
      pool = new McpPool()
      const c: Connection = { ...(conn() as { command: string; args: string[] }), env: { FROM_CONN: 'yes' } }
      expect(await pool.call(c, 'env', { name: 'MAGI_LEAK_PROBE' })).toEqual({ ok: true, text: 'ABSENT' })
      expect(await pool.call(c, 'env', { name: 'FROM_CONN' })).toEqual({ ok: true, text: 'yes' })
      expect((await pool.call(c, 'env', { name: 'PATH' })).text).not.toBe('ABSENT')
      expect((await pool.call(c, 'env', { name: 'HOME' })).text).not.toBe('ABSENT')
      for (const k of ['USER', 'SHELL', 'LOGNAME', 'TERM']) expect((await pool.call(c, 'env', { name: k })).text).toBe('ABSENT')
      // unless the Connection sets them
      const c2: Connection = { ...(c as { command: string; args: string[] }), env: { USER: 'u1', SHELL: 's1' } }
      expect(await pool.call(c2, 'env', { name: 'USER' })).toEqual({ ok: true, text: 'u1' })
      expect(await pool.call(c2, 'env', { name: 'SHELL' })).toEqual({ ok: true, text: 's1' })
    } finally {
      delete process.env.MAGI_LEAK_PROBE
    }
  })

  test('I3: the MCP env reaches the child through the spawn env, never argv; the child env has exactly PATH, HOME and the MCP vars', async () => {
    const SECRET = 'ghp_FAKETOPSECRET0123456789'
    process.env.MAGI_LEAK_PROBE = 'leaked'
    try {
      pool = new McpPool()
      const c: Connection = { ...(conn() as { command: string; args: string[] }), env: { GITHUB_TOKEN: SECRET, FROM_CONN: 'yes' } }
      // macOS: CoreFoundation sets __CF_USER_TEXT_ENCODING inside any node child at its start (a spawn with { PATH } alone shows it too); it is not passed by MAGI.
      const childKeys = (JSON.parse((await pool.call(c, 'envkeys', {})).text) as string[]).filter((k) => k !== '__CF_USER_TEXT_ENCODING')
      expect(childKeys).toEqual(['FROM_CONN', 'GITHUB_TOKEN', 'HOME', 'PATH'])
      expect(await pool.call(c, 'env', { name: 'GITHUB_TOKEN' })).toEqual({ ok: true, text: SECRET })
      const live = [...(pool as unknown as { clients: Map<string, { client: { transport: { _serverParams: { command: string; args: string[]; env: Record<string, string | undefined> } } } }> }).clients.values()][0]!
      const p = live.client.transport._serverParams
      expect(JSON.stringify([p.command, ...p.args])).not.toContain(SECRET)
      expect(JSON.stringify([p.command, ...p.args])).not.toContain('GITHUB_TOKEN')
      expect(p.command).toBe(process.execPath)
      expect(p.args).toEqual([FIXTURE])
      expect(Object.entries(p.env).filter(([, v]) => v !== undefined).map(([k]) => k).sort()).toEqual(['FROM_CONN', 'GITHUB_TOKEN', 'HOME', 'PATH'])
    } finally {
      delete process.env.MAGI_LEAK_PROBE
    }
  })

  test('timeoutMs above 30000 is clamped to 30000', () => {
    pool = new McpPool({ timeoutMs: 999_999 })
    expect((pool as unknown as { timeout: number }).timeout).toBe(30_000)
    expect((new McpPool() as unknown as { timeout: number }).timeout).toBe(15_000)
  })

  test('a failing call never drops a newer healthy client under the same key', async () => {
    pool = new McpPool()
    const c = conn()
    const internals = pool as unknown as { clients: Map<string, { client: unknown }>; drop(k: string, used: unknown): Promise<void> }
    await pool.tools(c)
    const key = [...internals.clients.keys()][0]!
    const old = internals.clients.get(key)!
    internals.clients.delete(key) // as if call A's client was already replaced...
    await pool.tools(c) // ...by call B's reconnect
    const fresh = internals.clients.get(key)!
    expect(fresh).not.toBe(old)
    await internals.drop(key, old) // call A fails late
    expect(internals.clients.get(key)).toBe(fresh)
    expect(await pool.call(c, 'echo', { text: 'ok' })).toEqual({ ok: true, text: 'echo:ok' })
  })

  test('C1: a call that never answers gives ok:false after the timeout, and the pool reconnects for the next call', async () => {
    pool = new McpPool({ timeoutMs: 300 })
    const r = await pool.call(conn('hang-call'), 'echo', {})
    expect(r.ok).toBe(false)
    expect(r.text).toMatch(/300 ms/)
    expect(await pool.call(conn(), 'echo', { text: 'after' })).toEqual({ ok: true, text: 'echo:after' })
  })

  test('C1: a per-call timeout replaces the pool default, up and down', async () => {
    pool = new McpPool({ timeoutMs: 300 })
    // slow-call answers after 700 ms: the default 300 ms kills it, 3000 ms lets it finish
    expect((await pool.call(conn('slow-call'), 'echo', { text: 'x' })).ok).toBe(false)
    expect(await pool.call(conn('slow-call'), 'echo', { text: 'x' }, { timeoutMs: 3000 })).toEqual({ ok: true, text: 'echo:x' })
    const r = await pool.call(conn('hang-call'), 'echo', {}, { timeoutMs: 250 })
    expect(r.text).toMatch(/250 ms/)
    await expect(pool.tools(conn('hang'), { timeoutMs: 200 })).rejects.toThrow(/200 ms/)
  })

  test('fix round I3/m2: a listing is bounded by the pool default even when the call limit is longer; a slow start is bounded by the call limit', async () => {
    pool = new McpPool({ timeoutMs: 300 })
    await expect(pool.tools(conn('hang'), { timeoutMs: 200_000 })).rejects.toThrow(/300 ms/)
    const internals = pool as unknown as { clients: Map<string, { client: { transport?: unknown } }> }
    expect(internals.clients.size).toBe(0)
  })

  test('C2: a NaN, zero or negative timeout falls back to the default; a per-call one is capped at 5 minutes', () => {
    type L = { timeout: number; limit(o?: { timeoutMs?: number }): number }
    for (const bad of [NaN, 0, -5, Infinity]) {
      expect((new McpPool({ timeoutMs: bad }) as unknown as L).timeout).toBe(15_000)
      expect((new McpPool() as unknown as L).limit({ timeoutMs: bad })).toBe(15_000)
    }
    expect((new McpPool() as unknown as L).limit({ timeoutMs: 9_999_999 })).toBe(300_000)
    expect((new McpPool() as unknown as L).limit({ timeoutMs: 45_000 })).toBe(45_000)
  })

  test('C2: a call that times out while connecting never drops a newer healthy client under the same key', async () => {
    pool = new McpPool({ timeoutMs: 400 })
    const internals = pool as unknown as { clients: Map<string, { client: { close(): Promise<void> }; ready: Promise<void> }> }
    const pending = pool.tools(conn('hang'))
    pending.catch(() => {})
    await new Promise((r) => setTimeout(r, 100))
    const key = [...internals.clients.keys()][0]!
    let closed = false
    const fresh = { client: { close: async () => void (closed = true) }, ready: Promise.resolve() }
    internals.clients.set(key, fresh) // a newer client took the key while the old one was still connecting
    await expect(pending).rejects.toThrow(/400 ms/)
    expect(internals.clients.get(key)).toBe(fresh)
    expect(closed).toBe(false)
    internals.clients.delete(key)
  })
})

describe('McpPool over HTTP (C1)', () => {
  let http: HttpServer | undefined
  let seenAuth: (string | undefined)[] = []
  // A local fake MCP server on the Streamable HTTP transport, stateless: one transport per request.
  async function serve(callDelayMs = 0): Promise<string> {
    http = createServer((req, res) => {
      seenAuth.push(req.headers.authorization)
      const server = new Server({ name: 'http-fake', version: '1.0.0' }, { capabilities: { tools: {} } })
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'echo', description: 'Echoes', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }))
      server.setRequestHandler(CallToolRequestSchema, async (r) => {
        await new Promise((x) => setTimeout(x, callDelayMs))
        return { content: [{ type: 'text', text: `http:${String((r.params.arguments as { text?: string })?.text ?? '')}` }] }
      })
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      res.on('close', () => void transport.close())
      void server.connect(transport).then(() => transport.handleRequest(req, res))
    })
    await new Promise<void>((r) => http!.listen(0, '127.0.0.1', r))
    return `http://127.0.0.1:${(http!.address() as AddressInfo).port}/mcp`
  }
  afterEach(async () => {
    await pool.closeAll()
    http?.closeAllConnections()
    await new Promise<void>((r) => (http ? http.close(() => r()) : r()))
    http = undefined
    seenAuth = []
  })

  test('lists, calls and sends the configured headers', async () => {
    const url = await serve()
    pool = new McpPool({ timeoutMs: 3000 })
    const c: Connection = { url, headers: { Authorization: 'Bearer sentinel-token-123' } }
    expect((await pool.tools(c)).find((t) => t.name === 'echo')).toMatchObject({ annotations: { readOnlyHint: true } })
    expect(await pool.call(c, 'echo', { text: 'hi' })).toEqual({ ok: true, text: 'http:hi' })
    expect(seenAuth.length).toBeGreaterThan(0)
    expect(seenAuth.every((h) => h === 'Bearer sentinel-token-123')).toBe(true)
  })

  test('a slow call is killed by the default timeout and finishes under a longer per-call one', async () => {
    const url = await serve(700)
    pool = new McpPool({ timeoutMs: 300 })
    const c: Connection = { url }
    expect((await pool.call(c, 'echo', { text: 'a' })).ok).toBe(false)
    expect(await pool.call(c, 'echo', { text: 'a' }, { timeoutMs: 4000 })).toEqual({ ok: true, text: 'http:a' })
  })

  test('a server that is down gives ok:false, never a throw', async () => {
    pool = new McpPool({ timeoutMs: 1500 })
    const r = await pool.call({ url: 'http://127.0.0.1:1/mcp' }, 'echo', {})
    expect(r.ok).toBe(false)
  })
})
