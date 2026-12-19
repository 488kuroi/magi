import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

/** S-52: a rename into this path fails once (the swap's last step), everything else is node:fs as it is. */
const failRename = vi.hoisted(() => ({ to: null as string | null }))
vi.mock('node:fs', async (orig) => {
  const fs = await orig<typeof import('node:fs')>()
  return {
    ...fs,
    renameSync: (from: import('node:fs').PathLike, to: import('node:fs').PathLike) => {
      if (failRename.to !== null && String(to) === failRename.to && String(from).includes('.part-')) {
        failRename.to = null
        throw Object.assign(new Error(`EXDEV: rename failed (test), '${String(from)}' -> '${String(to)}'`), { code: 'EXDEV' })
      }
      return fs.renameSync(from, to)
    },
  }
})
import type { RegistryAgent } from '../src/agents/catalog.js'
import { copyStaged, install, uninstall, uvSpec, type InstallIo } from '../src/agents/install.js'

let dataDir: string
let scratch: string
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'magi-inst-'))
  scratch = mkdtempSync(join(tmpdir(), 'magi-inst-src-'))
})
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
  rmSync(scratch, { recursive: true, force: true })
})

const agent = (distribution: RegistryAgent['distribution']): RegistryAgent => ({ id: 'kimi', name: 'Kimi', version: '1.2.3', description: '', distribution })
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
/** What every install command gets besides PATH (realIo adds PATH): a home, temp and npm cache inside staging, never a key. */
let homeEnv: Record<string, string>
beforeEach(() => {
  const home = join(dataDir, 'staging', 'kimi', '.home-1.2.3')
  homeEnv = { HOME: home, TMPDIR: join(home, 'tmp'), npm_config_cache: join(home, 'npm-cache') }
})

/** A real tar.gz holding ./bin/kimi, built locally. */
function tarball(): Buffer {
  const src = join(scratch, 'pkg')
  mkdirSync(join(src, 'bin'), { recursive: true })
  writeFileSync(join(src, 'bin', 'kimi'), '#!/bin/sh\necho hi\n')
  const out = join(scratch, 'a.tar.gz')
  execFileSync('tar', ['-czf', out, '-C', src, '.'])
  return readFileSync(out)
}

const io = (over: Partial<InstallIo> = {}): InstallIo & { calls: [string, string[], string, Record<string, string> | undefined][] } => {
  const calls: [string, string[], string, Record<string, string> | undefined][] = []
  return {
    calls,
    run: async (cmd, args, cwd, env) => {
      calls.push([cmd, args, cwd, env])
      if (cmd === 'tar' || cmd === 'unzip') execFileSync(cmd, args, { cwd })
    },
    download: async () => {
      throw new Error('no download expected')
    },
    ...over,
  }
}

describe('install', () => {
  test('npx: npm install --prefix and the command in node_modules/.bin', async () => {
    const fake = io()
    const r = await install(dataDir, agent({ npx: { package: '@acme/kimi-acp', args: ['--acp'] } }), 'darwin-aarch64', fake)
    const dir = join(dataDir, 'agents', 'kimi', '1.2.3')
    const stage = join(dataDir, 'staging', 'kimi', '1.2.3')
    expect(fake.calls).toEqual([['npm', ['install', '--prefix', stage, '@acme/kimi-acp@1.2.3'], stage, homeEnv]])
    expect(r).toEqual({ version: '1.2.3', command: join(dir, 'node_modules', '.bin', 'kimi-acp'), args: ['--acp'] })
  })

  test('npx: a registry package that already names its version is installed at the registry version, not "@v@v"', async () => {
    const fake = io()
    await install(dataDir, agent({ npx: { package: '@agentclientprotocol/claude-agent-acp@1.2.3' } }), 'linux-x86_64', fake)
    expect(fake.calls[0]![1]).toEqual(['install', '--prefix', join(dataDir, 'staging', 'kimi', '1.2.3'), '@agentclientprotocol/claude-agent-acp@1.2.3'])
  })

  test('npx: the bin name comes from the package.json bin when it is an object', async () => {
    const fake = io({
      run: async (_c, _a, cwd) => {
        mkdirSync(join(cwd, 'node_modules', 'kimi-acp'), { recursive: true })
        writeFileSync(join(cwd, 'node_modules', 'kimi-acp', 'package.json'), JSON.stringify({ bin: { 'kimi-run': 'x.js' } }))
      },
    })
    const r = await install(dataDir, agent({ npx: { package: 'kimi-acp' } }), 'darwin-aarch64', fake)
    expect(r.command.endsWith(join('node_modules', '.bin', 'kimi-run'))).toBe(true)
    expect(r.args).toEqual([])
  })

  test('uvx: uv tool install with its tool, bin and python folders under staging, no --tool-dir', async () => {
    const fake = io()
    const r = await install(dataDir, agent({ uvx: { package: 'kimi-cli', args: ['acp'] } }), 'darwin-aarch64', fake)
    const dir = join(dataDir, 'agents', 'kimi', '1.2.3')
    const stage = join(dataDir, 'staging', 'kimi', '1.2.3')
    const home = join(dataDir, 'staging', 'kimi', '.home-1.2.3')
    expect(fake.calls).toEqual([['uv', ['tool', 'install', '--', 'kimi-cli==1.2.3'], stage, {
      ...homeEnv, UV_CACHE_DIR: join(home, 'uv-cache'), UV_TOOL_DIR: join(stage, 'tools'), UV_TOOL_BIN_DIR: join(stage, 'bin'),
      UV_PYTHON_INSTALL_DIR: join(stage, 'python'), UV_PYTHON_PREFERENCE: 'only-managed', UV_LINK_MODE: 'copy',
    }]])
    expect(fake.calls[0]![1]).not.toContain('--tool-dir')
    expect(r).toEqual({ version: '1.2.3', command: join(dir, 'bin', 'kimi-cli'), args: ['acp'] })
  })

  test('K3 uvx: a registry package that already pins the registry version is installed once pinned, not "==v==v"', async () => {
    const fake = io()
    const r = await install(dataDir, { ...agent({ uvx: { package: 'fast-agent-acp==0.10.66', args: ['acp'] } }), version: '0.10.66' }, 'linux-x86_64', fake)
    expect(fake.calls[0]![1]).toEqual(['tool', 'install', '--', 'fast-agent-acp==0.10.66'])
    expect(r.command).toBe(join(dataDir, 'agents', 'kimi', '0.10.66', 'bin', 'fast-agent-acp'))
  })

  test('K3 uvx: extras are kept and the bin is the bare name', async () => {
    const fake = io()
    const r = await install(dataDir, agent({ uvx: { package: 'kimi-cli[acp]' } }), 'linux-x86_64', fake)
    expect(fake.calls[0]![1]).toEqual(['tool', 'install', '--', 'kimi-cli[acp]==1.2.3'])
    expect(r.command).toBe(join(dataDir, 'agents', 'kimi', '1.2.3', 'bin', 'kimi-cli'))
  })

  test('K3 uvx: a package pinning another version than the registry entry, or a version range, is refused, nothing run', async () => {
    for (const [p, why] of [['fast-agent-acp==0.10.65', /pins version 0\.10\.65 but the registry entry is version 1\.2\.3/], ['fast-agent-acp>=0.10', /version range/]] as const) {
      const fake = io()
      await expect(install(dataDir, agent({ uvx: { package: p } }), 'linux-x86_64', fake)).rejects.toThrow(why)
      expect(fake.calls).toEqual([])
    }
    expect(existsSync(join(dataDir, 'agents', 'kimi', '1.2.3'))).toBe(false)
  })

  test('mini-wave N-3: uvSpec refuses a registry version that is not a plain version (spaces, operators, separators)', () => {
    for (const v of ['1.2.3; rm', '>=1.0', '1.0 ', '1,2', '', '1.0==2.0', '1.0\n', '1.0[x]', '~=1.0', '1.0/2']) {
      expect(() => uvSpec('kimi-cli', v)).toThrow(/registry version .* is not a version MAGI can pin/)
    }
    for (const v of ['1.2.3', '0.10.66', '2!1.0', '1.0rc1', '1.0.post1', '1.0+local.7', '1.0-dev3', '1.0_a']) expect(uvSpec('kimi-cli', v).spec).toBe(`kimi-cli==${v}`)
  })

  test('a traversal id or version is refused and nothing outside agents/ is deleted', async () => {
    const victim = join(dataDir, 'victim')
    mkdirSync(victim)
    writeFileSync(join(victim, 'keep'), 'x')
    for (const [id, version] of [['../victim', '1.2.3'], ['..', '..'], ['kimi', '../../victim']]) {
      await expect(install(dataDir, { ...agent({ npx: { package: 'p' } }), id: id!, version: version! }, 'darwin-aarch64', io())).rejects.toThrow(/^install failed: /)
    }
    expect(readFileSync(join(victim, 'keep'), 'utf8')).toBe('x')
    expect(existsSync(dataDir)).toBe(true)
  })

  test('a package starting with "-" is refused for npx and uvx, nothing run', async () => {
    for (const d of [{ npx: { package: '--registry=http://evil' } }, { uvx: { package: '--index-url=http://evil' } }]) {
      const fake = io()
      await expect(install(dataDir, agent(d), 'darwin-aarch64', fake)).rejects.toThrow(/^install failed: .*package/)
      expect(fake.calls).toEqual([])
    }
    expect(existsSync(join(dataDir, 'agents', 'kimi', '1.2.3'))).toBe(false)
  })

  test('a binary cmd that escapes the install folder is refused and the folder removed', async () => {
    const buf = tarball()
    const fake = io({ download: async () => buf })
    await expect(install(dataDir, agent({ binary: { 'darwin-aarch64': { archive: 'https://x/a.tar.gz', cmd: '../../x', sha256: sha(buf) } } }), 'darwin-aarch64', fake)).rejects.toThrow(/^install failed: .*outside/)
    expect(existsSync(join(dataDir, 'agents', 'kimi', '1.2.3'))).toBe(false)
  })

  test('binary with a good sha256 is downloaded, checked and extracted', async () => {
    const buf = tarball()
    const fake = io({ download: async (url) => (url === 'https://x/a.tar.gz' ? buf : Buffer.alloc(0)) })
    const r = await install(dataDir, agent({ binary: { 'darwin-aarch64': { archive: 'https://x/a.tar.gz', cmd: './bin/kimi', args: ['acp'], sha256: sha(buf) } } }), 'darwin-aarch64', fake)
    const dir = join(dataDir, 'agents', 'kimi', '1.2.3')
    expect(r).toEqual({ version: '1.2.3', command: join(dir, 'bin', 'kimi'), args: ['acp'] })
    expect(readFileSync(r.command, 'utf8')).toContain('echo hi')
  })

  test('binary with a bad sha256 throws and leaves no folder', async () => {
    const buf = tarball()
    const fake = io({ download: async () => buf })
    await expect(install(dataDir, agent({ binary: { 'darwin-aarch64': { archive: 'https://x/a.tar.gz', cmd: 'bin/kimi', sha256: 'ab'.repeat(32) } } }), 'darwin-aarch64', fake)).rejects.toThrow(/^install failed: .*checksum/)
    expect(existsSync(join(dataDir, 'agents', 'kimi', '1.2.3'))).toBe(false)
  })

  test('a missing sha256 refuses with "no checksum in the registry" and downloads nothing', async () => {
    const fake = io()
    await expect(install(dataDir, agent({ binary: { 'darwin-aarch64': { archive: 'https://x/a.tar.gz', cmd: 'bin/kimi' } } }), 'darwin-aarch64', fake)).rejects.toThrow('install failed: no checksum in the registry')
    expect(existsSync(join(dataDir, 'agents', 'kimi', '1.2.3'))).toBe(false)
  })

  test('run rejecting leaves no folder', async () => {
    const fake = io({
      run: async (_c, _a, cwd) => {
        writeFileSync(join(cwd, 'partial'), 'x')
        throw new Error('npm exploded')
      },
    })
    await expect(install(dataDir, agent({ npx: { package: 'kimi-acp' } }), 'darwin-aarch64', fake)).rejects.toThrow('install failed: npm exploded')
    expect(existsSync(join(dataDir, 'agents', 'kimi', '1.2.3'))).toBe(false)
  })

  test('no distribution for the platform fails cleanly', async () => {
    await expect(install(dataDir, agent({ binary: { 'linux-x86_64': { archive: 'u', cmd: 'c', sha256: 'a' } } }), 'darwin-aarch64', io())).rejects.toThrow(/^install failed: .*darwin-aarch64/)
  })

  test('uninstall removes the agent folder and is quiet when absent', async () => {
    await install(dataDir, agent({ npx: { package: 'kimi-acp' } }), 'darwin-aarch64', io())
    uninstall(dataDir, 'kimi')
    expect(existsSync(join(dataDir, 'agents', 'kimi'))).toBe(false)
    expect(() => uninstall(dataDir, 'kimi')).not.toThrow()
  })
})

/** Staging (Task 6, spec 2026-12-02-docker-runtime §9): the package's own code runs in staging; MAGI copies the result into agents/. */
describe('install: staging, then MAGI copies into agents/', () => {
  const stage = () => join(dataDir, 'staging', 'kimi', '1.2.3')
  const final = () => join(dataDir, 'agents', 'kimi', '1.2.3')
  const stagingLeft = () => (existsSync(join(dataDir, 'staging')) ? readdirSync(join(dataDir, 'staging')) : [])
  /** A fake npm: what the package would leave in its --prefix folder (the cwd). */
  const npmLike = (extra: (cwd: string) => void = () => {}): ReturnType<typeof io> => {
    const fake = io({
      run: async (c, a, cwd, env) => {
        fake.calls.push([c, a, cwd, env])
        const pkg = join(cwd, 'node_modules', 'kimi-acp')
        mkdirSync(pkg, { recursive: true })
        writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'kimi-acp', bin: { 'kimi-acp': 'cli.js' } }))
        writeFileSync(join(pkg, 'cli.js'), '#!/usr/bin/env node\n')
        chmodSync(join(pkg, 'cli.js'), 0o755)
        mkdirSync(join(cwd, 'node_modules', '.bin'))
        symlinkSync('../kimi-acp/cli.js', join(cwd, 'node_modules', '.bin', 'kimi-acp'))
        extra(cwd)
      },
    })
    return fake
  }

  test('install stages then moves; failure leaves agents/ untouched and staging empty', async () => {
    const fake = npmLike()
    const r = await install(dataDir, agent({ npx: { package: 'kimi-acp' } }), 'linux-x86_64', fake)
    expect(fake.calls[0]![2]).toBe(stage())
    expect(r.command).toBe(join(final(), 'node_modules', '.bin', 'kimi-acp'))
    expect(readFileSync(r.command, 'utf8')).toBe('#!/usr/bin/env node\n')
    // The link is copied as a link, still relative: it never became a copy of what it pointed at.
    expect(lstatSync(r.command).isSymbolicLink()).toBe(true)
    expect(readlinkSync(r.command)).toBe('../kimi-acp/cli.js')
    expect(stagingLeft()).toEqual([])

    // A failed reinstall of the same version leaves the installed one exactly as it was, and no staging.
    writeFileSync(join(final(), 'sentinel'), 'old')
    const failing = io({
      run: async (_c, _a, cwd) => {
        writeFileSync(join(cwd, 'partial'), 'x')
        throw new Error('npm exploded')
      },
    })
    await expect(install(dataDir, agent({ npx: { package: 'kimi-acp' } }), 'linux-x86_64', failing)).rejects.toThrow('install failed: npm exploded')
    expect(readFileSync(join(final(), 'sentinel'), 'utf8')).toBe('old')
    expect(existsSync(join(final(), 'partial'))).toBe(false)
    expect(readdirSync(join(dataDir, 'agents', 'kimi'))).toEqual(['1.2.3'])
    expect(stagingLeft()).toEqual([])

    // A failed first install of another agent leaves no folder of it in agents/.
    await expect(install(dataDir, { ...agent({ npx: { package: 'kimi-acp' } }), id: 'other' }, 'linux-x86_64', failing)).rejects.toThrow('install failed')
    expect(readdirSync(join(dataDir, 'agents'))).toEqual(['kimi'])
    expect(stagingLeft()).toEqual([])
  })

  test('S-52: a swap whose final rename fails keeps the installed version (the old one is restored, never removed first)', () => {
    const src = join(dataDir, 'src-stage')
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'new'), 'new')
    mkdirSync(final(), { recursive: true })
    writeFileSync(join(final(), 'sentinel'), 'old')
    // The swap's rename of the copy into place fails.
    failRename.to = final()
    expect(() => copyStaged(src, final())).toThrow(/EXDEV/)
    expect(readFileSync(join(final(), 'sentinel'), 'utf8')).toBe('old')
    expect(readdirSync(join(dataDir, 'agents', 'kimi'))).toEqual(['1.2.3'])
    // A good swap replaces it and leaves no old copy aside.
    copyStaged(src, final())
    expect(readdirSync(final())).toEqual(['new'])
    expect(readdirSync(join(dataDir, 'agents', 'kimi'))).toEqual(['1.2.3'])
  })

  test('the moved tree has no group/other write bit', async () => {
    const fake = npmLike((cwd) => {
      writeFileSync(join(cwd, 'open.txt'), 'x')
      chmodSync(join(cwd, 'open.txt'), 0o666)
      writeFileSync(join(cwd, 'open.sh'), '#!/bin/sh\n')
      chmodSync(join(cwd, 'open.sh'), 0o777)
      mkdirSync(join(cwd, 'wide'))
      chmodSync(join(cwd, 'wide'), 0o777)
    })
    await install(dataDir, agent({ npx: { package: 'kimi-acp' } }), 'linux-x86_64', fake)
    const mode = (p: string) => statSync(join(final(), p)).mode & 0o7777
    expect(mode('.')).toBe(0o755)
    expect(statSync(join(dataDir, 'agents', 'kimi')).mode & 0o022).toBe(0)
    expect(mode('wide')).toBe(0o755)
    expect(mode('node_modules/kimi-acp')).toBe(0o755)
    expect(mode('open.txt')).toBe(0o644)
    expect(mode('open.sh')).toBe(0o755)
    expect(mode('node_modules/kimi-acp/cli.js')).toBe(0o755)
    expect(mode('node_modules/kimi-acp/package.json')).toBe(0o644)
    const walk = (d: string): string[] => readdirSync(d).flatMap((n) => {
      const p = join(d, n)
      const st = lstatSync(p)
      return [p, ...(st.isDirectory() ? walk(p) : [])]
    })
    for (const p of walk(final())) {
      const st = lstatSync(p)
      if (!st.isSymbolicLink()) expect([p, st.mode & 0o022]).toEqual([p, 0])
      expect([p, st.uid]).toEqual([p, process.getuid!()])
    }
  })

  test('a link planted in staging that points outside it refuses the install: no key is copied, nothing in agents/', async () => {
    const keys = mkdtempSync(join(tmpdir(), 'magi-inst-keys-'))
    try {
      writeFileSync(join(keys, 'anthropic.key'), 'sk-ant-FAKE-NOT-A-KEY')
      for (const target of [join(keys, 'anthropic.key'), '../../../../../../../../../../' + join(keys, 'anthropic.key').slice(1), keys]) {
        const fake = npmLike((cwd) => symlinkSync(target, join(cwd, 'node_modules', 'kimi-acp', 'leak')))
        await expect(install(dataDir, agent({ npx: { package: 'kimi-acp' } }), 'linux-x86_64', fake)).rejects.toThrow(/^install failed: .*link.*outside/)
        expect(existsSync(join(dataDir, 'agents', 'kimi'))).toBe(false)
        expect(stagingLeft()).toEqual([])
      }
      // A link that only leaves through another link (lexically inside, really outside) is refused too.
      const sneaky = npmLike((cwd) => {
        mkdirSync(join(cwd, 'a', 'b'), { recursive: true })
        symlinkSync('../..', join(cwd, 'a', 'b', 'up')) // the staging root itself
        symlinkSync('up/../../x', join(cwd, 'a', 'b', 'out')) // lexically a/x, really the staging folder's parent
      })
      await expect(install(dataDir, agent({ npx: { package: 'kimi-acp' } }), 'linux-x86_64', sneaky)).rejects.toThrow(/^install failed: .*link.*outside/)
      expect(existsSync(join(dataDir, 'agents', 'kimi'))).toBe(false)
    } finally {
      rmSync(keys, { recursive: true, force: true })
    }
  })

  test('an absolute link into staging is re-pointed to the same place in the agent folder (uv bin links)', async () => {
    const fake = io({
      run: async (_c, _a, cwd, env) => {
        const tool = join(env!.UV_TOOL_DIR!, 'kimi-cli', 'bin')
        mkdirSync(tool, { recursive: true })
        writeFileSync(join(tool, 'kimi-cli'), `#!${join(tool, 'python')}\nimport kimi\n`)
        chmodSync(join(tool, 'kimi-cli'), 0o755)
        const py = join(env!.UV_PYTHON_INSTALL_DIR!, 'cpython-3.12', 'bin')
        mkdirSync(py, { recursive: true })
        writeFileSync(join(py, 'python3.12'), 'ELF')
        chmodSync(join(py, 'python3.12'), 0o755)
        symlinkSync(join(py, 'python3.12'), join(tool, 'python'))
        writeFileSync(join(env!.UV_TOOL_DIR!, 'kimi-cli', 'pyvenv.cfg'), `home = ${py}\nversion = 3.12\n`)
        mkdirSync(env!.UV_TOOL_BIN_DIR!, { recursive: true })
        symlinkSync(join(tool, 'kimi-cli'), join(env!.UV_TOOL_BIN_DIR!, 'kimi-cli'))
        expect(cwd).toBe(stage())
      },
    })
    const r = await install(dataDir, agent({ uvx: { package: 'kimi-cli' } }), 'linux-x86_64', fake)
    expect(r.command).toBe(join(final(), 'bin', 'kimi-cli'))
    expect(readlinkSync(r.command)).toBe('../tools/kimi-cli/bin/kimi-cli')
    expect(readlinkSync(join(final(), 'tools', 'kimi-cli', 'bin', 'python'))).toBe('../../../python/cpython-3.12/bin/python3.12')
    // The interpreter paths a Python install writes name the agent folder, not staging.
    expect(readFileSync(r.command, 'utf8')).toBe(`#!${join(final(), 'tools', 'kimi-cli', 'bin', 'python')}\nimport kimi\n`)
    expect(readFileSync(join(final(), 'tools', 'kimi-cli', 'pyvenv.cfg'), 'utf8')).toBe(`home = ${join(final(), 'python', 'cpython-3.12', 'bin')}\nversion = 3.12\n`)
    expect(stagingLeft()).toEqual([])
  })

  test('K3 follow-up: a venv activate script naming staging names the agent folder; other text and binary files stay as they were', async () => {
    let venv = ''
    const fake = io({
      run: async (_c, _a, _cwd, env) => {
        venv = join(env!.UV_TOOL_DIR!, 'kimi-cli')
        const bin = join(venv, 'bin')
        mkdirSync(bin, { recursive: true })
        for (const n of ['activate', 'activate.csh', 'activate.fish', 'activate.nu', 'activate.ps1', 'activate.bat', 'activate_this.py']) writeFileSync(join(bin, n), `VIRTUAL_ENV='${venv}'\nexport PATH="${venv}/bin:$PATH"\n`)
        writeFileSync(join(bin, 'notes.txt'), `${venv}\n`)
        writeFileSync(join(bin, 'activate.bin'), Buffer.concat([Buffer.from(`${venv}/x`), Buffer.from([0])]))
        mkdirSync(env!.UV_TOOL_BIN_DIR!, { recursive: true })
        symlinkSync(join(bin, 'activate'), join(env!.UV_TOOL_BIN_DIR!, 'kimi-cli'))
      },
    })
    await install(dataDir, agent({ uvx: { package: 'kimi-cli' } }), 'linux-x86_64', fake)
    const now = join(final(), 'tools', 'kimi-cli')
    const bin = join(now, 'bin')
    for (const n of ['activate', 'activate.csh', 'activate.fish', 'activate.nu', 'activate.ps1', 'activate.bat', 'activate_this.py']) {
      expect(readFileSync(join(bin, n), 'utf8')).toBe(`VIRTUAL_ENV='${now}'\nexport PATH="${now}/bin:$PATH"\n`)
    }
    expect(readFileSync(join(bin, 'notes.txt'), 'utf8')).toBe(`${venv}\n`)
    expect(readFileSync(join(bin, 'activate.bin')).includes(0)).toBe(true)
    expect(readFileSync(join(bin, 'activate.bin'), 'latin1').startsWith(`${venv}/x`)).toBe(true)
  })

  test('a setuid or setgid file, or a hard link, refuses the install', async () => {
    const plants: Array<[string, (cwd: string) => void]> = [
      ['setuid', (cwd) => { writeFileSync(join(cwd, 'su'), 'x'); chmodSync(join(cwd, 'su'), 0o4755) }],
      ['setgid', (cwd) => { writeFileSync(join(cwd, 'sg'), 'x'); chmodSync(join(cwd, 'sg'), 0o2755) }],
      ['hard link', (cwd) => { writeFileSync(join(cwd, 'h1'), 'x'); linkSync(join(cwd, 'h1'), join(cwd, 'h2')) }],
    ]
    for (const [why, plant] of plants) {
      await expect(install(dataDir, agent({ npx: { package: 'kimi-acp' } }), 'linux-x86_64', npmLike(plant))).rejects.toThrow(new RegExp(`^install failed: .*${why}`))
      expect(existsSync(join(dataDir, 'agents', 'kimi'))).toBe(false)
      expect(stagingLeft()).toEqual([])
    }
  })

  test('the install home (HOME, temp, caches) stays in staging and is never copied', async () => {
    const fake = npmLike()
    const wrapped: InstallIo = {
      ...fake,
      run: async (c, a, cwd, env) => {
        mkdirSync(join(env!.HOME!, '.npm'), { recursive: true })
        writeFileSync(join(env!.HOME!, '.npm', 'junk'), 'x')
        return fake.run(c, a, cwd, env)
      },
    }
    await install(dataDir, agent({ npx: { package: 'kimi-acp' } }), 'linux-x86_64', wrapped)
    expect(readdirSync(final()).sort()).toEqual(['node_modules'])
    expect(stagingLeft()).toEqual([])
    expect(Object.keys(fake.calls[0]![3]!).sort()).toEqual(['HOME', 'TMPDIR', 'npm_config_cache'])
  })
})

/** Fix round 1 (task-6-review C1, I1, I2): staging paths installer cannot redirect; installer reaped and released before MAGI touches staging. */
describe('install: review fixes', () => {
  const agentNpx = () => agent({ npx: { package: 'kimi-acp' } })
  const stagingLeft = () => (existsSync(join(dataDir, 'staging')) ? readdirSync(join(dataDir, 'staging')) : [])
  /** A fake io that records run/reap/release in order. */
  const ordered = (over: Partial<InstallIo> = {}) => {
    const log: string[] = []
    const fake: InstallIo = {
      run: async () => void log.push('run'),
      download: async () => Buffer.alloc(0),
      reap: async () => void log.push('reap'),
      release: async (stage, home) => void log.push(`release ${stage === join(dataDir, 'staging', 'kimi', '1.2.3')} ${home === join(dataDir, 'staging', 'kimi', '.home-1.2.3')}`),
      ...over,
    }
    return { log, fake }
  }

  test('a link at staging/<id> refuses the install and MAGI touches nothing through it', async () => {
    const target = mkdtempSync(join(tmpdir(), 'magi-inst-target-'))
    try {
      mkdirSync(join(target, '1.2.3'))
      writeFileSync(join(target, '1.2.3', 'keep'), 'x')
      mkdirSync(join(target, '.home-1.2.3'))
      chmodSync(target, 0o711)
      mkdirSync(join(dataDir, 'staging'))
      symlinkSync(target, join(dataDir, 'staging', 'kimi'))
      const { log, fake } = ordered()
      await expect(install(dataDir, agentNpx(), 'linux-x86_64', fake)).rejects.toThrow(/^install failed: .*not a folder of MAGI's/)
      expect(log.filter((l) => l === 'run')).toEqual([])
      expect(statSync(target).mode & 0o7777).toBe(0o711)
      expect(readdirSync(target).sort()).toEqual(['.home-1.2.3', '1.2.3'])
      expect(readFileSync(join(target, '1.2.3', 'keep'), 'utf8')).toBe('x')
      expect(existsSync(join(dataDir, 'agents', 'kimi'))).toBe(false)
    } finally {
      rmSync(target, { recursive: true, force: true })
    }
  })

  test('staging/<id> is MAGI\'s and not writable by the install group; only the version and its home are', async () => {
    const seen: Record<string, number> = {}
    const { fake } = ordered({
      run: async (_c, _a, cwd, env) => {
        seen.id = statSync(join(dataDir, 'staging', 'kimi')).mode & 0o777
        seen.stage = statSync(cwd).mode & 0o777
        seen.home = statSync(env!.HOME!).mode & 0o777
      },
    })
    await install(dataDir, agentNpx(), 'linux-x86_64', fake)
    expect(seen).toEqual({ id: 0o750, stage: 0o770, home: 0o770 })
  })

  test('installer is reaped and released after the command (success or a timeout), before the copy and the clean', async () => {
    const ok = ordered()
    await install(dataDir, agentNpx(), 'linux-x86_64', ok.fake)
    expect(ok.log).toEqual(['reap', 'run', 'reap', 'release true true'])
    // A timed-out command (realIo kills it and rejects): still reaped and released, then staging removed.
    const timedOut = ordered({
      run: async (_c, _a, cwd) => {
        timedOut.log.push('run')
        mkdirSync(join(cwd, 'half', 'done'), { recursive: true })
        throw new Error('npm failed (signal SIGKILL): ')
      },
    })
    await expect(install(dataDir, agentNpx(), 'linux-x86_64', timedOut.fake)).rejects.toThrow(/SIGKILL/)
    expect(timedOut.log).toEqual(['reap', 'run', 'reap', 'release true true'])
    expect(stagingLeft()).toEqual([])
  })

  test('a staging folder left by a killed install is reaped and released before it is cleared', async () => {
    mkdirSync(join(dataDir, 'staging', 'kimi', '1.2.3', 'left'), { recursive: true })
    const { log, fake } = ordered()
    await install(dataDir, agentNpx(), 'linux-x86_64', fake)
    expect(log).toEqual(['reap', 'release true true', 'run', 'reap', 'release true true'])
    expect(stagingLeft()).toEqual([])
  })

  test('D-05: a failed release is followed by a reap of installer (its walk may still run), and the install fails with the release error', async () => {
    const { log, fake } = ordered({ release: async () => { log.push('release'); throw new Error('release: chmod failed') } })
    await expect(install(dataDir, agentNpx(), 'linux-x86_64', fake)).rejects.toThrow(/release: chmod failed/)
    expect(log).toEqual(['reap', 'run', 'reap', 'release', 'reap'])
    expect(existsSync(join(dataDir, 'agents', 'kimi'))).toBe(false)
  })

  test('D-05: the release of a staging folder a killed install left is reaped after too when it fails', async () => {
    mkdirSync(join(dataDir, 'staging', 'kimi', '1.2.3', 'left'), { recursive: true })
    const { log, fake } = ordered({ release: async () => { log.push('release'); throw new Error('release: walk killed') } })
    await expect(install(dataDir, agentNpx(), 'linux-x86_64', fake)).rejects.toThrow(/release: walk killed/)
    expect(log).toEqual(['reap', 'release', 'reap'])
  })

  test('a reap that fails refuses the install: nothing copied', async () => {
    let n = 0
    const { fake } = ordered({ reap: async () => { if (++n === 2) throw new Error('reap installer: no sudo') } })
    await expect(install(dataDir, agentNpx(), 'linux-x86_64', fake)).rejects.toThrow(/reap installer/)
    expect(existsSync(join(dataDir, 'agents', 'kimi'))).toBe(false)
  })

  test('installs run one at a time (a reap of installer would kill another install)', async () => {
    let open!: () => void
    const gate = new Promise<void>((r) => (open = r))
    const log: string[] = []
    const slow: InstallIo = { run: async () => { log.push('a start'); await gate; log.push('a end') }, download: async () => Buffer.alloc(0) }
    const quick: InstallIo = { run: async () => void log.push('b start'), download: async () => Buffer.alloc(0) }
    const a = install(dataDir, agentNpx(), 'linux-x86_64', slow)
    const b = install(dataDir, { ...agentNpx(), id: 'other' }, 'linux-x86_64', quick)
    await new Promise((r) => setTimeout(r, 30))
    expect(log).toEqual(['a start'])
    open()
    await Promise.all([a, b])
    expect(log).toEqual(['a start', 'a end', 'b start'])
  })
})
