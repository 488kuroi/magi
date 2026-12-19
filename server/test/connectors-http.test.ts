import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { request } from '../src/connectors/http.js'

let server: Server
let base: string

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/silent') return // never answers
    const status = Number(req.url!.slice(1))
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: status < 300 }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => {
  server.closeAllConnections()
  server.close()
})

describe('vendor request', () => {
  test('a service that never answers fails with a readable timeout', async () => {
    await expect(request('Linear', `${base}/silent`, {}, { timeoutMs: 200 })).rejects.toThrow('Linear did not answer in 0.2 s')
  })
  test('404, 401 and 429 become readable errors', async () => {
    await expect(request('Jira', `${base}/404`, {})).rejects.toThrow('Jira: not found (404)')
    await expect(request('Jira', `${base}/401`, {})).rejects.toThrow('Jira refused the credentials')
    await expect(request('Notion', `${base}/429`, {})).rejects.toThrow('Notion: rate limited (429), try again later')
  })
  test('a closed port fails as unreachable', async () => {
    await expect(request('Notion', 'http://127.0.0.1:1/x', {})).rejects.toThrow('Notion is unreachable')
  })
  test('2xx returns the JSON body', async () => {
    expect(await request('Jira', `${base}/200`, {})).toEqual({ ok: true })
  })
})
