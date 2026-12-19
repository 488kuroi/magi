import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { directLauncher, type Launcher, reapSpawn, type RunAs, type Spawn, sudoLauncher } from '../../src/agents/launch.js'
import { archiveSpawn, ownAddress, ServiceRunner, type ServiceState, validCwd, validName } from '../../src/runtime/services.js'
import type { ServiceRow } from '../../src/store/services.js'

const FAKE = join(import.meta.dirname, '..', 'fixtures', 'serve', 'fake-serve.mjs')
const hasGit = spawnSync('git', ['--version']).status === 0
const BRANCH = 'magi/merged'
/** A repoOf that names the same repository for every Conversation. */
const always = (dir: string) => () => dir

/** A temp git repo with app/index.txt on BRANCH (and, if asked, 1 MB of incompressible data). */
function repo(big = false): string {
  const dir = mkdtempSync(join(tmpdir(), 'magi-svc-repo-'))
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' })
  git('init', '-q')
  git('config', 'user.email', 't@t')
  git('config', 'user.name', 't')
  mkdirSync(join(dir, 'app'))
  writeFileSync(join(dir, 'app', 'index.txt'), 'hello\n')
  if (big) writeFileSync(join(dir, 'app', 'big.bin'), randomBytes(1 << 20))
  git('add', '-A')
  git('commit', '-q', '-m', 'one')
  git('branch', BRANCH)
  return dir
}

/** Wraps every `runner` spawn into the fake magi-serve, recording what MAGI asked for. */
function fakeLauncher(rec: string, wraps: Array<{ as: RunAs; spawn: Spawn }>): Launcher {
  return {
    wrap(as, s) {
      wraps.push({ as, spawn: s })
      return { cmd: process.execPath, args: [FAKE, rec, s.cmd, ...s.args], env: s.env }
    },
    reap: async () => {},
  }
}

const row = (over: Partial<ServiceRow> = {}): ServiceRow => ({
  id: 'svc-1', conversationId: 'conv-1', owner: 'merged', name: 'web', kind: 'http', path: '/', port: 5181, cwd: 'app', command: 'sleep 30', ...over,
})

/** Resolves at the first change of `id` to `state`. */
const reach = (r: ServiceRunner, id: string, state: ServiceState) =>
  new Promise<void>((resolve) => {
    if (r.state(id) === state) return resolve()
    const on = (i: string, s: ServiceState) => {
      if (i === id && s === state) {
        r.off('change', on)
        resolve()
      }
    }
    r.on('change', on)
  })

const runners: ServiceRunner[] = []
afterEach(async () => {
  for (const r of runners.splice(0)) await r.stop('svc-1').catch(() => {})
})

function setup(opts: { probe?: (port: number) => Promise<boolean>; now?: () => number; big?: boolean; projectDir?: string } = {}) {
  const rec = mkdtempSync(join(tmpdir(), 'magi-svc-rec-'))
  const dataDir = mkdtempSync(join(tmpdir(), 'magi-svc-data-'))
  const wraps: Array<{ as: RunAs; spawn: Spawn }> = []
  const dir = repo(opts.big)
  const r = new ServiceRunner({ launcher: fakeLauncher(rec, wraps), dataDir, repoOf: () => opts.projectDir ?? dir, probe: opts.probe ?? (async () => false), now: opts.now })
  runners.push(r)
  const calls = () => (existsSync(join(rec, 'calls.log')) ? readFileSync(join(rec, 'calls.log'), 'utf8').trim().split('\n') : [])
  return { r, rec, wraps, calls, dataDir }
}

describe('validName / validCwd', () => {
  test('a name is one plain segment', () => {
    for (const ok of ['web', 'api-2', 'a.b_c', '9']) expect(validName(ok)).toBe(true)
    for (const bad of ['', '.', '..', '.hidden', 'a/b', 'a\\b', '-x', 'a b', 'a;b', '$(id)', 'a\0b', '../x']) expect(validName(bad)).toBe(false)
  })

  test('a cwd is relative, without .., a leading slash or backslash, or NUL; "." is allowed', () => {
    for (const ok of ['.', 'app', 'app/web', './app', 'a.b/c']) expect(validCwd(ok)).toBe(true)
    for (const bad of ['', '/etc', '\\x', '..', '../x', 'a/../b', 'a/..', 'a\\..\\b', 'a\0b']) expect(validCwd(bad)).toBe(false)
  })
})

describe('launch: runner', () => {
  test('sudoLauncher runs runner through magi-serve, preserving only the env names', () => {
    const w = sudoLauncher().wrap('runner', { cmd: 'run', args: ['c', 'n', 'app'], env: { PORT: '5180', HOST: '0.0.0.0', MAGI_SERVICE_COMMAND: 'x' } })
    expect(w.cmd).toBe('sudo')
    expect(w.args).toEqual(['-n', '-u', 'runner', '--preserve-env=HOST,MAGI_SERVICE_COMMAND,PORT', '/usr/local/bin/magi-serve', 'run', 'c', 'n', 'app'])
    const p = sudoLauncher('/l', '/r', '/i', '/opt/serve').wrap('runner', { cmd: 'prepare', args: ['c', 'n'], env: {} })
    expect(p.args).toEqual(['-n', '-u', 'runner', '/opt/serve', 'prepare', 'c', 'n'])
  })

  test('reap(runner) is magi-reap as runner with no argument', () => {
    expect(reapSpawn('runner').args).toEqual(['-n', '-u', 'runner', '/usr/local/bin/magi-reap'])
  })
})

describe('ServiceRunner (fake magi-serve)', () => {
  test('git archive runs on the Project as MAGI with safe.directory for it', () => {
    const dir = repo()
    const s = archiveSpawn(dir, BRANCH)
    expect(s.cmd).toBe('git')
    expect(s.args).toEqual(['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-C', dir, 'archive', '--format=tar', BRANCH])
    expect(Object.entries(s.env).filter(([k]) => k.startsWith('GIT_CONFIG_VALUE')).map(([, v]) => v)).toContain(execFileSync('realpath', [dir]).toString().trim())
  })

  test.skipIf(!hasGit)('start: archive piped into prepare, then run with exactly HOST, PORT and MAGI_SERVICE_COMMAND', async () => {
    const { r, rec, wraps, calls } = setup()
    await r.start(row(), BRANCH)
    expect(wraps.every((w) => w.as === 'runner')).toBe(true)
    expect(wraps.map((w) => [w.spawn.cmd, ...w.spawn.args].join(' '))).toEqual(['prepare conv-1 web', 'run conv-1 web app'])
    expect(wraps[0].spawn.env).toEqual({})
    expect(wraps[1].spawn.env).toEqual({ HOST: '0.0.0.0', PORT: '5181', MAGI_SERVICE_COMMAND: 'sleep 30' })
    expect(calls().slice(0, 2)).toEqual(['prepare conv-1 web', 'run conv-1 web app'])
    const listed = execFileSync('tar', ['-tf', join(rec, 'prepare.tar')]).toString()
    expect(listed).toContain('app/index.txt')
    // Nothing else reaches the run (sudo is spawned with exactly that env). macOS adds __CF_USER_TEXT_ENCODING to every process.
    const runEnv = Object.keys(JSON.parse(readFileSync(join(rec, 'run-env.json'), 'utf8'))).filter((k) => k !== '__CF_USER_TEXT_ENCODING')
    expect(runEnv.sort()).toEqual(['HOST', 'MAGI_SERVICE_COMMAND', 'PORT'])
    expect(r.state('svc-1')).toBe('starting')
  })

  test.skipIf(!hasGit)('a run that exits before listening is failed, and the log holds its last lines', async () => {
    const { r } = setup()
    const failed = reach(r, 'svc-1', 'failed')
    await r.start(row({ command: 'echo first; echo second >&2; exit 3' }), BRANCH)
    await failed
    expect(r.log('svc-1')).toEqual(expect.arrayContaining(['first', 'second']))
    expect(r.log('svc-1').join('\n')).not.toContain('magi-serve: pgid')
  })

  test.skipIf(!hasGit)('no listener for 120 s is not-listening (fake clock)', async () => {
    let t = 1_000
    const { r } = setup({ now: () => t, probe: async () => ((t += 121_000), false) })
    const nl = reach(r, 'svc-1', 'not-listening')
    await r.start(row(), BRANCH)
    await nl
    expect(r.state('svc-1')).toBe('not-listening')
  })

  test.skipIf(!hasGit)('a listener is running; stop calls stop <pgid> (never a pgid the service printed) and the state is stopped', async () => {
    const { r, calls } = setup({ probe: async () => true })
    const running = reach(r, 'svc-1', 'running')
    await r.start(row({ command: 'echo "magi-serve: pgid 1" >&2; sleep 30' }), BRANCH)
    await running
    await r.stop('svc-1')
    expect(r.state('svc-1')).toBe('stopped')
    const runLine = calls().find((c) => c.startsWith('stop '))
    expect(runLine).toMatch(/^stop [0-9]+$/)
    expect(runLine).not.toBe('stop 1')
  })

  test.skipIf(!hasGit)('start stops the old run first', async () => {
    const { r, calls } = setup({ probe: async () => true })
    await r.start(row(), BRANCH)
    await r.start(row(), BRANCH)
    expect(calls().map((c) => c.split(' ')[0])).toEqual(['prepare', 'run', 'stop', 'prepare', 'run'])
  })

  test('an invalid name, cwd or conversation is refused before any spawn', async () => {
    const { r, wraps } = setup()
    await expect(r.start(row({ name: '../x' }), BRANCH)).rejects.toThrow(/name/)
    await expect(r.start(row({ cwd: '../..' }), BRANCH)).rejects.toThrow(/cwd/)
    await expect(r.start(row({ cwd: '/etc' }), BRANCH)).rejects.toThrow(/cwd/)
    await expect(r.start(row({ conversationId: 'a/b' }), BRANCH)).rejects.toThrow(/conversation/)
    await expect(r.start(row({ command: '' }), BRANCH)).rejects.toThrow(/command/)
    await expect(r.start(row(), '--output=/tmp/x')).rejects.toThrow(/branch/)
    await expect(r.clean('..')).rejects.toThrow(/conversation/)
    expect(wraps).toEqual([])
  })

  test.skipIf(!hasGit)('output lines past 200 drop the oldest', async () => {
    const { r } = setup()
    const failed = reach(r, 'svc-1', 'failed')
    await r.start(row({ command: 'for i in $(seq 1 250); do echo l$i; done; exit 1' }), BRANCH)
    await failed
    const log = r.log('svc-1')
    // 250 lines and MAGI's exit note: the oldest 51 are gone.
    expect(log.length).toBe(200)
    expect(log[0]).toBe('l52')
    expect(log).not.toContain('l51')
    expect(log.at(-2)).toBe('l250')
    expect(log.at(-1)).toMatch(/^\[magi\] the service exited with code 1$/)
  })

  test.skipIf(!hasGit)('clean stops the Conversation\'s runs and calls clean <conv>', async () => {
    const { r, calls } = setup({ probe: async () => true })
    await r.start(row(), BRANCH)
    await r.clean('conv-1')
    expect(calls().map((c) => c.split(' ')[0])).toEqual(['prepare', 'run', 'stop', 'clean'])
    expect(calls().at(-1)).toBe('clean conv-1')
    expect(r.state('svc-1')).toBe('stopped')
  })

  test('watch only probes: running, or not-listening after 120 s; no spawn', async () => {
    let t = 0
    let up = false
    const { r, wraps } = setup({ now: () => t, probe: async () => (up ? true : ((t += 121_000), false)) })
    const nl = reach(r, 'm-1', 'not-listening')
    r.watch(row({ id: 'm-1', owner: 'casper', cwd: null, command: null }))
    await nl
    up = true
    const running = reach(r, 'm-1', 'running')
    r.watch(row({ id: 'm-1', owner: 'casper', cwd: null, command: null }))
    await running
    await r.stop('m-1')
    expect(r.state('m-1')).toBe('stopped')
    expect(wraps).toEqual([])
  })

  test.skipIf(!hasGit)('a prepare that exits without reading a large archive: start settles to failed, and the service can still be stopped', async () => {
    const { r, rec, calls } = setup({ big: true })
    writeFileSync(join(rec, 'refuse-prepare'), '')
    await r.start(row(), BRANCH)
    expect(r.state('svc-1')).toBe('failed')
    expect(r.log('svc-1').join('\n')).toContain('[prepare] serve: refused: test')
    expect(calls()).toEqual(['prepare conv-1 web'])
    await r.stop('svc-1')
    expect(r.state('svc-1')).toBe('stopped')
  })

  test.skipIf(!hasGit)('a prepare that succeeds while git\'s exit comes later: git is not cut, and the start succeeds', async () => {
    // A `git` first on the PATH that writes a real archive, closes its output, and exits 1 s later.
    const bin = mkdtempSync(join(tmpdir(), 'magi-svc-bin-'))
    const real = execFileSync('sh', ['-c', 'command -v git']).toString().trim()
    writeFileSync(join(bin, 'git'), `#!/bin/bash\n"${real}" "$@"\nexec 1>&-\nsleep 1\nexit 0\n`)
    chmodSync(join(bin, 'git'), 0o755)
    // S-76: the repository is made first, with the real git; only the runner's archive goes through the slow one.
    const { r, calls } = setup({ probe: async () => true })
    const old = process.env.PATH
    process.env.PATH = `${bin}:${old}`
    try {
      await r.start(row(), BRANCH)
      expect(r.log('svc-1').filter((l) => l.startsWith('[magi]'))).toEqual([])
      expect(calls().slice(0, 2)).toEqual(['prepare conv-1 web', 'run conv-1 web app'])
      expect(r.state('svc-1')).not.toBe('failed')
    } finally {
      process.env.PATH = old
    }
  })

  test.skipIf(!hasGit)('a git archive that fails: start settles to failed', async () => {
    const { r } = setup()
    await r.start(row(), 'no-such-branch')
    expect(r.state('svc-1')).toBe('failed')
    expect(r.log('svc-1').join('\n')).toContain('[magi] git archive no-such-branch failed')
  })

  test.skipIf(!hasGit)('stopAll stops every run (stop <pgid> each) and every probe', async () => {
    let t = 0
    const { r, calls } = setup({ now: () => t, probe: async (port) => port === 5181 })
    const a = reach(r, 'svc-1', 'running')
    await r.start(row(), BRANCH)
    await r.start(row({ id: 'svc-2', name: 'api', port: 5182 }), BRANCH)
    r.watch(row({ id: 'm-1', owner: 'casper', port: 5183, cwd: null, command: null }))
    await a
    await r.stopAll()
    for (const id of ['svc-1', 'svc-2', 'm-1']) expect(r.state(id)).toBe('stopped')
    expect(calls().filter((c) => c.startsWith('stop ')).length).toBe(2)
    // The probes are gone: time passing changes nothing.
    t += 200_000
    await new Promise((res) => setTimeout(res, 1_200))
    expect(r.state('svc-2')).toBe('stopped')
    expect(r.state('m-1')).toBe('stopped')
  })

  test('watch is refused on a service MAGI runs', async () => {
    const { r } = setup({ probe: async () => true })
    if (!hasGit) return
    await r.start(row(), BRANCH)
    expect(() => r.watch(row())).toThrow(/merged/)
  })

  // Final review I4: the Project's core.autocrlf (README tells Windows users to set it) never turns the export's files into CRLF.
  test.skipIf(!hasGit)('the export keeps LF files even when the Project sets core.autocrlf=true', async () => {
    const dir = repo()
    execFileSync('git', ['-C', dir, 'config', 'core.autocrlf', 'true'])
    const { r, rec } = setup({ projectDir: dir })
    writeFileSync(join(dir, 'run.sh'), '#!/bin/bash\necho hi\n')
    execFileSync('git', ['-C', dir, 'add', 'run.sh'])
    execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'sh'])
    execFileSync('git', ['-C', dir, 'branch', '-f', BRANCH])
    await r.start(row(), BRANCH)
    const out = mkdtempSync(join(tmpdir(), 'magi-svc-x-'))
    execFileSync('tar', ['-xf', join(rec, 'prepare.tar'), '-C', out])
    expect(readFileSync(join(out, 'run.sh'), 'utf8')).toBe('#!/bin/bash\necho hi\n')
    expect(readFileSync(join(out, 'app', 'index.txt'), 'utf8')).toBe('hello\n')
  })

  // Ruling S14 (final review I3): past the 120 s window, a merged service whose run is alive is probed every 5 s.
  test.skipIf(!hasGit)('a merged run still alive after 120 s is probed every 5 s: starting, not-listening, then running', { timeout: 15_000 }, async () => {
    let t = 0
    let probes = 0
    const { r } = setup({ now: () => t, probe: async () => (++probes === 1 ? ((t += 121_000), false) : true) })
    const seen: ServiceState[] = []
    r.on('change', (id, s) => id === 'svc-1' && seen.push(s))
    const running = reach(r, 'svc-1', 'running')
    await r.start(row(), BRANCH)
    await running
    expect(seen).toEqual(['starting', 'not-listening', 'running'])
    expect(probes).toBe(2)
  })

  test.skipIf(!hasGit)('the late probe ends when the service is stopped: no probe after the stop', { timeout: 15_000 }, async () => {
    let t = 0
    let probes = 0
    const { r } = setup({ now: () => t, probe: async () => ((t += 121_000), probes++, false) })
    const nl = reach(r, 'svc-1', 'not-listening')
    await r.start(row(), BRANCH)
    await nl
    await r.stop('svc-1')
    const after = probes
    await new Promise((res) => setTimeout(res, 5_500))
    expect(probes).toBe(after)
    expect(r.state('svc-1')).toBe('stopped')
  })

  test('a one-Magus watch still ends at 120 s (no late probe without a run)', { timeout: 15_000 }, async () => {
    let t = 0
    let probes = 0
    const { r } = setup({ now: () => t, probe: async () => ((t += 121_000), probes++, false) })
    const nl = reach(r, 'm-1', 'not-listening')
    r.watch(row({ id: 'm-1', owner: 'casper', cwd: null, command: null }))
    await nl
    await new Promise((res) => setTimeout(res, 5_500))
    expect(probes).toBe(1)
  })

  // Task 3 review M3: the kill after a run's own end goes through the per-service queue, so a Start right after waits for it.
  test.skipIf(!hasGit)('a start right after a crash waits for the old group\'s stop', async () => {
    const { r, rec, calls } = setup()
    writeFileSync(join(rec, 'slow-stop'), '')
    const failed = reach(r, 'svc-1', 'failed')
    await r.start(row({ command: 'exit 1' }), BRANCH)
    await failed
    await r.start(row(), BRANCH)
    expect(calls().map((c) => c.split(' ')[0])).toEqual(['prepare', 'run', 'stop', 'stop-done', 'prepare', 'run'])
  })

  test.skipIf(!hasGit)('S-23: forget drops the state, the log and the Conversation of a released service', async () => {
    const { r, calls } = setup()
    await r.start(row({ command: 'echo hi; sleep 30' }), BRANCH)
    await r.stop('svc-1')
    r.forget('svc-1')
    expect(r.state('svc-1')).toBe('stopped')
    expect(r.log('svc-1')).toEqual([])
    // Its Conversation is forgotten too: a clean of that Conversation has nothing of it left to stop.
    const before = calls().length
    await r.clean('conv-1')
    expect(calls().slice(before)).toEqual(['clean conv-1'])
  })

  test.skipIf(!hasGit)('S-31: a late output line of an old run never lands in the new run\'s log', { timeout: 15_000 }, async () => {
    const { r } = setup()
    // A background process that ignores TERM keeps the old run's output open and writes after the next start.
    await r.start(row({ command: `sh -c 'trap "" TERM; sleep 2; echo late-old-line' & sleep 30` }), BRANCH)
    await r.start(row({ command: 'echo new-run; sleep 30' }), BRANCH)
    await new Promise((res) => setTimeout(res, 2_800))
    expect(r.log('svc-1').join('\n')).not.toContain('late-old-line')
  })

  test.skipIf(!hasGit)('S-32: watch is refused while a start of that service is queued (during its prepare)', async () => {
    const { r } = setup()
    const started = r.start(row(), BRANCH)
    expect(() => r.watch(row())).toThrow(/merged/)
    await started
  })

  test('S-32: a watch right after a stop of a one-Magus service is still allowed', async () => {
    const { r } = setup()
    r.watch(row({ id: 'm-1', owner: 'casper', cwd: null, command: null }))
    await r.stop('m-1')
    expect(() => r.watch(row({ id: 'm-1', owner: 'casper', cwd: null, command: null }))).not.toThrow()
    await r.stop('m-1')
  })

  test('an unknown id is stopped with an empty log', () => {
    const { r } = setup()
    expect(r.state('nope')).toBe('stopped')
    expect(r.log('nope')).toEqual([])
  })
})

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => resolve(p))
    })
  })
}

const listenable = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = createServer()
    s.once('error', () => resolve(false))
    s.listen(port, '0.0.0.0', () => s.close(() => resolve(true)))
  })

// Update 2026-12-11: one source rule for every merged start (no-change serve and the card's Start).
describe('ServiceRunner.source', () => {
  test.skipIf(!hasGit)('magi/<conv> when that branch exists in the Conversation\'s repository, else the Project\'s HEAD', async () => {
    const dir = repo()
    execFileSync('git', ['-C', dir, 'branch', 'magi/conv-1'], { stdio: 'ignore' })
    const r = new ServiceRunner({ launcher: directLauncher, dataDir: mkdtempSync(join(tmpdir(), 'magi-svc-data-')), repoOf: always(dir) })
    expect(await r.source('conv-1')).toBe('magi/conv-1')
    expect(await r.source('conv-2')).toBe('HEAD')
    // A Conversation id that is not a plain name is never passed to git.
    await expect(r.source('-x')).rejects.toThrow(/not a plain name/)
  })
})

describe('ServiceRunner (directLauncher, real round trip)', () => {
  test.skipIf(!hasGit)('runs a node server from the exported branch: running, then stop frees the port', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'magi-svc-data-'))
    const r = new ServiceRunner({ launcher: directLauncher, dataDir, repoOf: always(repo()) })
    runners.push(r)
    const port = await freePort()
    const running = reach(r, 'svc-1', 'running')
    await r.start(
      row({ port, cwd: 'app', command: `exec node -e "require('http').createServer((q,s)=>s.end('ok')).listen(process.env.PORT,process.env.HOST)"` }),
      BRANCH,
    )
    expect(readFileSync(join(dataDir, 'services', 'conv-1', 'web', 'app', 'index.txt'), 'utf8')).toBe('hello\n')
    await running
    const body = await (await fetch(`http://127.0.0.1:${port}/`)).text()
    expect(body).toBe('ok')
    await r.stop('svc-1')
    expect(r.state('svc-1')).toBe('stopped')
    expect(await listenable(port)).toBe(true)
    await r.clean('conv-1')
    expect(existsSync(join(dataDir, 'services', 'conv-1'))).toBe(false)
  })

  test.skipIf(!hasGit)('stopAll kills the process group in direct mode: the port is free', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'magi-svc-data-'))
    const r = new ServiceRunner({ launcher: directLauncher, dataDir, repoOf: always(repo()) })
    runners.push(r)
    const port = await freePort()
    const running = reach(r, 'svc-1', 'running')
    await r.start(row({ port, command: `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(process.env.PORT,process.env.HOST)"; sleep 1` }), BRANCH)
    await running
    await r.stopAll()
    expect(r.state('svc-1')).toBe('stopped')
    expect(await listenable(port)).toBe(true)
  })
  // Ruling S15 (final review I1): outside Docker a service is told HOST=127.0.0.1, never 0.0.0.0 (the user's LAN).
  test.skipIf(!hasGit)('direct mode runs the command with HOST=127.0.0.1', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'magi-svc-data-'))
    const r = new ServiceRunner({ launcher: directLauncher, dataDir, repoOf: always(repo()), probe: async () => false })
    runners.push(r)
    await r.start(row({ command: 'echo "host=$HOST"; exec sleep 30' }), BRANCH)
    for (let i = 0; i < 50 && !r.log('svc-1').length; i++) await new Promise((res) => setTimeout(res, 20))
    expect(r.log('svc-1')).toContain('host=127.0.0.1')
  })

  // Ruling S15 (final review I2): in the container the probe targets the container's own address, where Docker forwards the port.
  const own = ownAddress()
  test.skipIf(own === '127.0.0.1')('probing the own address: a server on 127.0.0.1 only is not-listening, one on 0.0.0.0 is running', async () => {
    let t = 0
    const r = new ServiceRunner({ launcher: directLauncher, dataDir: tmpdir(), repoOf: () => tmpdir(), probeHost: own, now: () => (t += 61_000) })
    runners.push(r)
    for (const [bind, want] of [['127.0.0.1', 'not-listening'], ['0.0.0.0', 'running']] as const) {
      const port = await freePort()
      const srv = createServer()
      await new Promise<void>((res) => srv.listen(port, bind, () => res()))
      try {
        const done = reach(r, `w-${bind}`, want)
        r.watch(row({ id: `w-${bind}`, owner: 'casper', port, cwd: null, command: null }))
        await done
      } finally {
        await new Promise((res) => srv.close(res))
      }
    }
  })
})

describe('plain-folder Projects (S-07)', () => {
  test.skipIf(!hasGit)('archive from the store', async () => {
    const { prepareWorkspace, mirrorOf } = await import('../../src/runtime/workspace.js')
    const { storeOf } = await import('../../src/runtime/folderStore.js')
    const { gitVersions } = await import('../../src/runtime/versions.js')
    const { gated } = await import('../../src/agents/launch.js')
    const { noOwnership } = await import('../../src/runtime/owner.js')
    const root = mkdtempSync(join(tmpdir(), 'magi-svc-plain-'))
    const folder = join(root, 'share', 'proj')
    mkdirSync(join(folder, 'app'), { recursive: true })
    writeFileSync(join(folder, 'app', 'index.txt'), 'before\n')
    const store = storeOf(root, 'p1')
    const ws = await prepareWorkspace(folder, root, 'c1', noOwnership, { store })
    const v = gitVersions(store, ws, 'c1', mirrorOf(root, 'c1'), gated(directLauncher))
    writeFileSync(join(ws.melchior.cwd, 'app', 'index.txt'), 'merged\n')
    await v.publish(await v.snapshot('melchior', 'merged'))
    const s = archiveSpawn(store, 'magi/c1')
    const out = mkdtempSync(join(tmpdir(), 'magi-svc-out-'))
    const tar = spawnSync(s.cmd, s.args, { env: s.env, maxBuffer: 1 << 24 })
    expect(tar.status).toBe(0)
    execFileSync('tar', ['-x', '-C', out], { input: tar.stdout })
    expect(readFileSync(join(out, 'app', 'index.txt'), 'utf8')).toBe('merged\n')
    // ServiceRunner takes the Conversation's repository from repoOf: the store for this one.
    const asked: string[] = []
    const dataDir = mkdtempSync(join(tmpdir(), 'magi-svc-data-'))
    const r = new ServiceRunner({ launcher: directLauncher, dataDir, repoOf: (conv) => (asked.push(conv), store), probe: async () => false })
    runners.push(r)
    await r.start(row({ conversationId: 'c1', command: 'cat index.txt; exec sleep 30' }), 'magi/c1')
    for (let i = 0; i < 50 && !r.log('svc-1').length; i++) await new Promise((res) => setTimeout(res, 20))
    expect(asked).toEqual(['c1'])
    expect(r.log('svc-1')).toContain('merged')
  })

  test('review part 1 Minor 5 (S-25): busy also sees a service listening on 127.0.0.1 only, and answers within 300 ms of a silent address', async () => {
    const srv = createServer().listen(0, '127.0.0.1')
    await new Promise((ok) => srv.once('listening', ok))
    const port = (srv.address() as { port: number }).port
    try {
      // 192.0.2.1 (TEST-NET-1) never answers: the probe of the service address waits for its timeout.
      const r = new ServiceRunner({ launcher: directLauncher, dataDir: mkdtempSync(join(tmpdir(), 'magi-svc-')), repoOf: () => '/nowhere', probeHost: '192.0.2.1' })
      const t0 = Date.now()
      expect(await r.busy(port)).toBe(true)
      srv.close()
      await new Promise((ok) => srv.once('close', ok))
      const t1 = Date.now()
      expect(await r.busy(port)).toBe(false)
      expect(Date.now() - t1).toBeLessThan(900)
      expect(t1 - t0).toBeLessThan(900)
    } finally {
      srv.close()
    }
  })
})

describe('persistent log (update 2026-12-18)', () => {
  type Saved = Array<[string, string[]]>
  /** A runner whose log writes are recorded: [id, lines]. */
  function logged(logEvery: number) {
    const saved: Saved = []
    const r = new ServiceRunner({
      launcher: fakeLauncher(mkdtempSync(join(tmpdir(), 'magi-svc-rec-')), []),
      dataDir: mkdtempSync(join(tmpdir(), 'magi-svc-data-')),
      repoOf: () => repo(),
      probe: async () => false,
      saveLog: async (id, lines) => void saved.push([id, lines]),
      logEvery,
    })
    runners.push(r)
    return { r, saved }
  }
  const lastOf = (saved: Saved) => saved.at(-1)?.[1]
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 100 && !ok(); i++) await new Promise((res) => setTimeout(res, 20))
  }

  test.skipIf(!hasGit)('output is written to the store after the debounce, in few writes for a burst', async () => {
    const { r, saved } = logged(150)
    await r.start(row({ command: 'echo one; echo two; echo three; sleep 30' }), BRANCH)
    // The state change to `starting` flushed the empty log of the new run; the output follows the debounce.
    const before = saved.length
    await until(() => r.log('svc-1').includes('three'))
    await new Promise((res) => setTimeout(res, 400))
    const writes = saved.slice(before)
    expect(writes.length).toBeGreaterThanOrEqual(1)
    expect(writes.length).toBeLessThanOrEqual(2)
    expect(lastOf(saved)).toEqual(expect.arrayContaining(['one', 'two', 'three']))
  })

  test.skipIf(!hasGit)('a state change flushes at once (a failed run: its last lines are stored without waiting)', async () => {
    const { r, saved } = logged(60_000)
    const failed = reach(r, 'svc-1', 'failed')
    await r.start(row({ command: 'echo boom; exit 3' }), BRANCH)
    await failed
    await new Promise((res) => setTimeout(res, 50))
    expect(lastOf(saved)).toEqual(expect.arrayContaining(['boom']))
    expect(lastOf(saved)!.join('\n')).toContain('the service exited with code 3')
  })

  test.skipIf(!hasGit)('stopAll flushes what the debounce still holds', async () => {
    const { r, saved } = logged(60_000)
    await r.start(row({ command: 'echo kept; sleep 30' }), BRANCH)
    await until(() => r.log('svc-1').includes('kept'))
    await r.stopAll()
    expect(lastOf(saved)).toContain('kept')
  })

  test.skipIf(!hasGit)('start with a stored log seeds the in-memory log; new output is appended', async () => {
    const { r } = logged(150)
    await r.start(row({ command: 'echo fresh; sleep 30' }), BRANCH, { log: ['old line'] })
    await until(() => r.log('svc-1').includes('fresh'))
    expect(r.log('svc-1').slice(0, 1)).toEqual(['old line'])
    expect(r.log('svc-1')).toContain('fresh')
  })

  test.skipIf(!hasGit)('a start without a stored log begins with an empty log', async () => {
    const { r } = logged(150)
    await r.start(row({ command: 'echo aaa; sleep 30' }), BRANCH)
    await until(() => r.log('svc-1').includes('aaa'))
    await r.start(row({ command: 'echo bbb; sleep 30' }), BRANCH)
    await until(() => r.log('svc-1').includes('bbb'))
    expect(r.log('svc-1')).not.toContain('aaa')
  })
})
