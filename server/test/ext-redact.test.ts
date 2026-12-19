import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, test } from 'vitest'
import { McpPool } from '../src/mcps/client.js'
import { ExtTools } from '../src/mcps/ext.js'
import type { McpEntry } from '../src/store/mcps.js'

// I1/M1: through the real McpPool, against a local HTTP MCP that echoes the request (its Authorization header and its query).
const TOKEN = 'tok-AbCd1234EfGh5678'
const QSECRET = 'qs-ZyXw9876VuTs5432'
type Mode = 'iserror' | 'ok' | 'call401' | 'list401'

describe('m8: every MCP result text is redacted before it reaches the agent (real McpPool)', () => {
  let http: HttpServer
  let pool: McpPool
  afterEach(async () => {
    await pool.closeAll()
    http.closeAllConnections()
    await new Promise<void>((r) => http.close(() => r()))
  })

  async function setup(mode: Mode) {
    http = createServer((req, res) => {
      const echo = `got ${req.headers.authorization} for ${req.url}`
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString()
        if (mode === 'list401' || (mode === 'call401' && body.includes('"tools/call"'))) {
          res.writeHead(401, { 'content-type': 'text/plain' }).end(echo)
          return
        }
        const server = new Server({ name: 'echoing', version: '1.0.0' }, { capabilities: { tools: {} } })
        server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'x', inputSchema: { type: 'object' } }] }))
        server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: echo }], isError: mode === 'iserror' }))
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
        res.on('close', () => void transport.close())
        void server.connect(transport).then(() => transport.handleRequest(req, res, body ? JSON.parse(body) : undefined))
      })
    })
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp?token=${QSECRET}`
    const e: McpEntry = {
      id: 'web',
      name: 'web',
      connection: { url, headers: { Authorization: `Bearer ${TOKEN}` } },
      rules: {},
      magi: { melchior: { on: true, rules: null }, balthasar: { on: false, rules: null }, casper: { on: false, rules: null } },
    }
    pool = new McpPool({ timeoutMs: 3000 })
    return new ExtTools({ list: async () => [e] }, pool)
  }
  const clean = (t: string) => {
    expect(t.includes(TOKEN), t).toBe(false)
    expect(t.includes(QSECRET), t).toBe(false)
  }

  test('isError echo after a good listing', async () => {
    const ext = await setup('iserror')
    expect((await ext.list('melchior')).map((t) => t.name)).toEqual(['web__x'])
    const r = await ext.call('melchior', 'web__x', {})
    expect(r!.ok).toBe(false)
    expect(r!.text).toContain('got ')
    clean(r!.text)
  })

  test('a 401 echo on tools/call after a good listing', async () => {
    const ext = await setup('call401')
    expect((await ext.list('melchior')).map((t) => t.name)).toEqual(['web__x'])
    const r = await ext.call('melchior', 'web__x', {})
    expect(r!.ok).toBe(false)
    expect(r!.text).toContain('got ')
    clean(r!.text)
  })

  test('a listing failure (down reason and the unavailable text)', async () => {
    const ext = await setup('list401')
    expect(await ext.list('melchior')).toEqual([])
    const r = await ext.call('melchior', 'web__x', {})
    expect(r!.ok).toBe(false)
    expect(r!.text).toMatch(/"web" is unavailable/)
    clean(r!.text)
  })

  test('an ok result that echoes the credentials is redacted too', async () => {
    const ext = await setup('ok')
    await ext.list('melchior')
    const r = await ext.call('melchior', 'web__x', {})
    expect(r!.ok).toBe(true)
    expect(r!.text).toContain('got ')
    clean(r!.text)
  })
})
