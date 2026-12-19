import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { registerStatic } from '../src/static.js'

// The built web page (web/dist) served by the server itself (spec 2026-12-02 §1), with node's fs only.
let app: FastifyInstance
let dist: string
let outside: string

beforeEach(async () => {
  const base = mkdtempSync(join(tmpdir(), 'magi-static-'))
  dist = join(base, 'dist')
  outside = join(base, 'secret.txt')
  mkdirSync(join(dist, 'assets'), { recursive: true })
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>MAGI</title>')
  writeFileSync(join(dist, 'assets', 'app.js'), 'console.log(1)')
  writeFileSync(join(dist, 'assets', 'app.css'), 'body{}')
  writeFileSync(join(dist, 'favicon.svg'), '<svg/>')
  writeFileSync(outside, 'SECRET')
  symlinkSync(outside, join(dist, 'link.txt'))
  symlinkSync(base, join(dist, 'up'))
  app = Fastify()
  registerStatic(app, dist)
  await app.ready()
})
afterEach(() => app.close())

const get = (url: string) => app.inject({ method: 'GET', url })

describe('the web page from web/dist', () => {
  test('GET / returns index.html', async () => {
    const r = await get('/')
    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toMatch(/^text\/html/)
    expect(r.body).toContain('<title>MAGI</title>')
  })

  test('files get their content type', async () => {
    expect((await get('/assets/app.js')).headers['content-type']).toMatch(/^text\/javascript/)
    expect((await get('/assets/app.css')).headers['content-type']).toMatch(/^text\/css/)
    expect((await get('/favicon.svg')).headers['content-type']).toMatch(/^image\/svg\+xml/)
    expect((await get('/assets/app.js')).body).toBe('console.log(1)')
  })

  test('an app route falls back to index.html; a missing file does not', async () => {
    const r = await get('/conversations/abc')
    expect(r.statusCode).toBe(200)
    expect(r.body).toContain('<title>MAGI</title>')
    expect((await get('/assets/missing.js')).statusCode).toBe(404)
  })

  test('/api/x 404 stays JSON (never the page)', async () => {
    for (const url of ['/api/x', '/api', '/api/', '/mcp/x', '//api/x', '/%61pi/x', '/%2Fapi/x']) {
      const r = await get(url)
      expect(r.statusCode, url).toBe(404)
      expect(r.headers['content-type'], url).toMatch(/^application\/json/)
      expect(r.body, url).not.toContain('<title>')
    }
  })

  test('path traversal outside dist refused', async () => {
    for (const url of ['/../secret.txt', '/assets/../../secret.txt', '/%2e%2e/secret.txt', '/%2E%2E%2Fsecret.txt', '/assets/%2e%2e/%2e%2e/secret.txt', '/..%5csecret.txt', '/a%00.js', '/link.txt', '/up/secret.txt', '/%zz']) {
      const r = await get(url)
      expect(r.statusCode, url).toBeGreaterThanOrEqual(400)
      expect(r.body, url).not.toContain('SECRET')
      expect(r.body, url).not.toContain('<title>')
    }
  })

  test('S-73: the traversal cases sent raw to a listening app (no client normalises the path) are refused', async () => {
    const live = Fastify()
    registerStatic(live, dist)
    await live.listen({ port: 0, host: '127.0.0.1' })
    const { port } = live.server.address() as AddressInfo
    const raw = (path: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
          let body = ''
          res.on('data', (c) => (body += c))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
        })
        req.on('error', reject)
        req.end()
      })
    try {
      // The raw path really is sent as written: node's client never collapses `..` or decodes `%2e`.
      for (const path of ['/../secret.txt', '/assets/../../secret.txt', '/%2e%2e/secret.txt', '/%2E%2E%2Fsecret.txt', '/assets/%2e%2e/%2e%2e/secret.txt', '/..%5csecret.txt', '/../../../../etc/hosts']) {
        const r = await raw(path)
        // 400 'bad path': the guard itself answered (a normalised path would have been a plain 404).
        expect(r, path).toEqual({ status: 400, body: JSON.stringify({ error: 'bad path' }) })
      }
      // The same client gets a real file.
      expect((await raw('/assets/app.js')).body).toBe('console.log(1)')
    } finally {
      await live.close()
    }
  })

  test('no web build: no route at all', async () => {
    const bare = Fastify()
    registerStatic(bare, join(dist, 'nope'))
    await bare.ready()
    expect((await bare.inject({ method: 'GET', url: '/' })).statusCode).toBe(404)
    await bare.close()
  })
})
