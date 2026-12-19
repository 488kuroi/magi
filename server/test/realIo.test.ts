import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { directLauncher, type Launcher, type RunAs, type Spawn, sudoLauncher } from '../src/agents/launch.js'
import { realInstallIo } from '../src/agents/realIo.js'

const KEY = 'sk-ant-api03-TEST-NOT-A-REAL-KEY-0123456789abcdef'
const dirs: string[] = []
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'magi-rio-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** Records who each spawn runs as and what it gets, then runs it directly. */
const recording = (seen: Array<{ as: RunAs; spawn: Spawn }>): Launcher => ({
  ...directLauncher,
  wrap: (as, s) => {
    seen.push({ as, spawn: s })
    return directLauncher.wrap(as, s)
  },
})

describe('realInstallIo through the launcher (Task 6)', () => {
  test('every install command runs as installer, with PATH and the given env only: no key, no HOME of MAGI', async () => {
    const seen: Array<{ as: RunAs; spawn: Spawn }> = []
    const parent = { PATH: process.env.PATH!, HOME: '/home/magi', ANTHROPIC_API_KEY: KEY, MAGI_KEYS_DIR: '/srv/magi-host/keys', USER: 'magi' }
    const out = join(tmp(), 'out.json')
    const io = realInstallIo(fetch, parent, recording(seen))
    const code = 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.env))'
    await io.run(process.execPath, ['-e', code, out], tmp(), { HOME: '/data/staging/x/.home-1', npm_config_cache: '/data/staging/x/.home-1/npm-cache' })
    expect(seen.map((s) => s.as)).toEqual(['installer'])
    expect(Object.keys(seen[0]!.spawn.env).sort()).toEqual(['HOME', 'PATH', 'npm_config_cache'])
    expect(seen[0]!.spawn.env.HOME).toBe('/data/staging/x/.home-1')
    const env = JSON.parse(readFileSync(out, 'utf8')) as Record<string, string>
    expect(JSON.stringify(env)).not.toContain(KEY)
    expect(env.HOME).toBe('/data/staging/x/.home-1')
    expect(env.USER).toBeUndefined()
    expect(env.MAGI_KEYS_DIR).toBeUndefined()
  })

  test('in the container installer runs through sudo and magi-install, never magi-launch; values stay out of argv', () => {
    const w = sudoLauncher().wrap('installer', { cmd: 'npm', args: ['install', '--prefix', '/data/staging/a/1', 'a@1'], env: { PATH: '/usr/bin', HOME: '/data/staging/a/.home-1' } })
    expect(w).toEqual({
      cmd: 'sudo',
      args: ['-n', '-u', 'installer', '--preserve-env=HOME,PATH', '/usr/local/bin/magi-install', 'npm', 'install', '--prefix', '/data/staging/a/1', 'a@1'],
      env: { PATH: '/usr/bin', HOME: '/data/staging/a/.home-1' },
    })
    expect(sudoLauncher('/l', '/r', '/opt/install').wrap('installer', { cmd: 'uv', args: [], env: {} }).args).toEqual(['-n', '-u', 'installer', '/opt/install', 'uv'])
    // A Magus still starts through magi-launch.
    expect(sudoLauncher().wrap('melchior', { cmd: '/data/agents/a/1/x', args: [], env: {} }).args).toEqual(['-n', '-u', 'melchior', '/usr/local/bin/magi-launch', '/data/agents/a/1/x'])
  })

  test('reap ends installer\'s processes through the launcher; release runs magi-install release as installer only when contained', async () => {
    const reaped: RunAs[] = []
    const seen: Array<{ as: RunAs; spawn: Spawn }> = []
    const launcher: Launcher = { wrap: (as, s) => (seen.push({ as, spawn: s }), { cmd: process.execPath, args: ['-e', ''], env: s.env }), reap: async (as) => void reaped.push(as) }
    const io = realInstallIo(fetch, { PATH: '/usr/bin' }, launcher, { contained: true })
    await io.reap!()
    expect(reaped).toEqual(['installer'])
    const stage = tmp()
    await io.release!(stage, '/data/staging/a/.home-1')
    expect(seen).toEqual([{ as: 'installer', spawn: { cmd: 'release', args: [], env: { PATH: '/usr/bin', HOME: '/data/staging/a/.home-1' } } }])
    // Not contained (tests, the Mac): MAGI's own user ran the install, there is nothing to release.
    const direct = realInstallIo(fetch, process.env, directLauncher)
    expect(direct.release).toBeUndefined()
    await expect(direct.reap!()).resolves.toBeUndefined()
  })

  test('a command past its timeout is killed and rejects (install() then reaps and releases)', async () => {
    const io = realInstallIo(fetch, process.env, directLauncher, { timeoutMs: 200 })
    const t0 = Date.now()
    await expect(io.run(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], tmp())).rejects.toThrow(/signal SIGKILL/)
    expect(Date.now() - t0).toBeLessThan(5000)
  })

  test('a failure rejects with the end of the output', async () => {
    const io = realInstallIo(fetch, process.env, directLauncher)
    await expect(io.run(process.execPath, ['-e', 'console.error("bad thing"); process.exit(3)'], tmp())).rejects.toThrow(/exit 3.*bad thing/s)
  })
})
