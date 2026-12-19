import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { realInstallIo } from '../src/agents/realIo.js'

const dirs: string[] = []
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'magi-io-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  delete process.env.MAGI_IO_SECRET
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('realInstallIo', () => {
  test('run: argv is passed as is (no shell), the env is PATH plus the given env only', async () => {
    process.env.MAGI_IO_SECRET = 'leak-me'
    const out = join(tmp(), 'out.json')
    const io = realInstallIo(fetch)
    const code = 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(process.env) }))'
    await io.run(process.execPath, ['-e', code, out, 'a;b', '$HOME', '`x`'], tmp(), { EXTRA_VAR: '1' })
    const got = JSON.parse(readFileSync(out, 'utf8'))
    expect(got.argv).toEqual(['a;b', '$HOME', '`x`'])
    expect(got.env).toContain('EXTRA_VAR')
    expect(got.env).toContain('PATH')
    expect(got.env).not.toContain('MAGI_IO_SECRET')
  })

  test('run: a non-zero exit rejects with the command tail', async () => {
    const io = realInstallIo(fetch)
    await expect(io.run(process.execPath, ['-e', 'console.error("bad thing"); process.exit(3)'], tmp())).rejects.toThrow(/exit 3.*bad thing/s)
  })

  test('run: a missing command rejects', async () => {
    await expect(realInstallIo(fetch).run('/no/such/cmd-xyz', [], tmp())).rejects.toThrow()
  })

  test('download: https only, and a failing status rejects', async () => {
    const f = (async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })) as unknown as typeof fetch
    expect([...(await realInstallIo(f).download('https://x/y.tgz'))]).toEqual([1, 2, 3])
    await expect(realInstallIo(f).download('http://x/y.tgz')).rejects.toThrow(/https/)
    const bad = (async () => ({ ok: false, status: 404 })) as unknown as typeof fetch
    await expect(realInstallIo(bad).download('https://x/y.tgz')).rejects.toThrow(/404/)
  })
})
