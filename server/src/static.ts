// The built web page (web/dist), served by the MAGI server itself (spec 2026-12-02 §1), with node's fs only (no new dependency).
// One GET catch-all. It serves only regular files inside realpath(webDir); it never answers an /api or /mcp path with anything but a
// JSON 404 (the login guard, auth.ts, has already refused those without a session). Served without the login: the login page must load.
import { realpathSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import type { FastifyInstance, FastifyReply } from 'fastify'

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

/** An /api or /mcp path (after decoding and dropping repeated leading slashes): never the page, never a file. */
const isApi = (p: string) => p.startsWith('/api') || /^\/mcp(\/|$)/.test(p)

/** The regular file at `full` if its real path is inside `root`, else null (missing, a folder, or a link out of the build). */
async function fileIn(root: string, full: string): Promise<string | null> {
  try {
    const real = await realpath(full)
    if (real !== root && !real.startsWith(root + sep)) return null
    return (await stat(real)).isFile() ? real : null
  } catch {
    return null
  }
}

/** Registers the web files' route when `webDir` holds a build; without one (development with Vite) it registers nothing. */
export function registerStatic(app: FastifyInstance, webDir: string): void {
  let root: string
  try {
    root = realpathSync(webDir)
  } catch {
    return
  }
  const send = async (reply: FastifyReply, file: string) => {
    const body = await readFile(file)
    const type = TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream'
    reply.header('content-type', type).header('x-content-type-options', 'nosniff')
    if (type.startsWith('text/html')) reply.header('cache-control', 'no-cache')
    return reply.send(body)
  }
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' })

  app.get('/*', async (req, reply) => {
    const raw = req.url.split('?')[0]
    let decoded: string
    try {
      decoded = decodeURIComponent(raw)
    } catch {
      return reply.code(400).send({ error: 'bad path' })
    }
    const path = '/' + decoded.replace(/^\/+/, '')
    if (isApi(raw) || isApi(path)) return notFound(reply)
    // No NUL, no backslash, no `..` segment (encoded ones are decoded above): the file is looked up only inside the build.
    if (path.includes('\0') || path.includes('\\') || path.split('/').includes('..')) return reply.code(400).send({ error: 'bad path' })
    const rel = path.slice(1)
    const full = resolve(root, rel === '' ? 'index.html' : rel)
    if (full !== root && !full.startsWith(root + sep)) return reply.code(400).send({ error: 'bad path' })
    const file = await fileIn(root, full)
    if (file) return send(reply, file)
    // An app route (no file extension in its last segment) gets the page; a missing asset is a plain 404.
    const last = rel.split('/').pop() ?? ''
    if (last.includes('.')) return notFound(reply)
    const index = await fileIn(root, resolve(root, 'index.html'))
    return index ? send(reply, index) : notFound(reply)
  })
}
