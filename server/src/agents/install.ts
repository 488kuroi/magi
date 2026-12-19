import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { RegistryAgent } from './catalog.js'

export interface InstallIo {
  run(cmd: string, args: string[], cwd: string, env?: Record<string, string>): Promise<void>
  download(url: string): Promise<Buffer>
  /** Ends every process the install command left (as `installer`); a rejection refuses the install. Absent: nothing to end. */
  reap?(): Promise<void>
  /** Makes what `installer` left in `stage` and `home` readable and removable by MAGI. Absent: MAGI's own user ran the install. */
  release?(stage: string, home: string): Promise<void>
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const agentDir = (dataDir: string, id: string) => join(dataDir, 'agents', id)

/** `@scope/name@1.2` -> `name`. */
const binName = (pkg: string): string => {
  const at = pkg.lastIndexOf('@')
  const noVersion = at > 0 ? pkg.slice(0, at) : pkg
  return noVersion.slice(noVersion.lastIndexOf('/') + 1)
}
const pkgName = (pkg: string): string => {
  const at = pkg.lastIndexOf('@')
  return at > 0 ? pkg.slice(0, at) : pkg
}

/**
 * K3: a registry uvx package as `name`, `name[extras]` or `name==version` (the registry may pin it already). Returns the spec uv
 * installs (pinned once, at the registry entry's version) and the bare name its executable takes; throws for a pin on another version
 * than the entry's, or for any other version specifier (a range: the entry's version would not be the one installed).
 */
export function uvSpec(pkg: string, version: string): { spec: string; name: string } {
  // Mini-wave N-3: the registry version goes into `name==version` as it is: a plain PEP 440-like version only (no spaces, operators,
  // commas, brackets or separators), starting and ending with a letter or digit.
  if (!/^[0-9A-Za-z](?:[0-9A-Za-z.+!_-]*[0-9A-Za-z])?$/.test(version)) throw new Error(`the registry version ${JSON.stringify(version)} is not a version MAGI can pin`)
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(\[[A-Za-z0-9._,\s-]*\])?(?:\s*==\s*([A-Za-z0-9.+!_-]+))?$/.exec(pkg.trim())
  if (!m) throw new Error(`the registry's uvx package "${pkg}" names a version range or a form MAGI cannot pin to the registry version ${version}`)
  const [, name, extras = '', pinned] = m
  if (pinned !== undefined && pinned !== version) throw new Error(`the registry's uvx package "${pkg}" pins version ${pinned} but the registry entry is version ${version}: refusing to guess which one to install`)
  return { spec: `${name}${extras}==${version}`, name: name! }
}

/** The executable an npm package declares: its package.json `bin` (a string = the package name; an object = the entry named like the package, else the first). */
function npmBin(dir: string, pkg: string): string {
  const fallback = binName(pkg)
  try {
    const bin = JSON.parse(readFileSync(join(dir, 'node_modules', pkgName(pkg), 'package.json'), 'utf8')).bin
    if (bin && typeof bin === 'object') {
      const names = Object.keys(bin)
      return names.includes(fallback) ? fallback : (names[0] ?? fallback)
    }
  } catch {
    // no readable package.json: the package name stands
  }
  return fallback
}

/**
 * Installs an agent's adapter (spec 2026-12-02-docker-runtime §9). The package's own code runs in `<dataDir>/staging/<id>/<version>`
 * (in Docker as the user `installer`, through `io`), with a home, temp and caches in `<dataDir>/staging/<id>/.home-<version>` and
 * never a key. MAGI then copies the result into `<dataDir>/agents/<id>/<version>` itself (copyStaged) and removes staging.
 * Any failure removes staging, leaves `agents/` as it was, and throws `install failed: <why>`.
 */
/** One install at a time: the reap of `installer` after one install's command would kill another's. */
let installs: Promise<unknown> = Promise.resolve()

export function install(dataDir: string, a: RegistryAgent, platform: string, io: InstallIo): Promise<{ version: string; command: string; args: string[] }> {
  const next = installs.then(() => installNow(dataDir, a, platform, io))
  installs = next.catch(() => {})
  return next
}

/**
 * A folder MAGI made and nobody else can have replaced: created one level at a time (never through a link), then checked without
 * following a link (a real folder, owned by MAGI's user) before anything goes through it, then given `mode` (task-6-review C1).
 */
function ownDir(p: string, mode: number): void {
  try {
    mkdirSync(p)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const st = lstatSync(p)
  const me = process.getuid?.()
  if (!st.isDirectory() || (me !== undefined && st.uid !== me)) throw new Error(`refusing: ${p} is not a folder of MAGI's`)
  chmodSync(p, mode)
}

async function installNow(dataDir: string, a: RegistryAgent, platform: string, io: InstallIo): Promise<{ version: string; command: string; args: string[] }> {
  const fail = (why: unknown): never => {
    throw new Error(`install failed: ${why instanceof Error ? why.message : String(why)}`)
  }
  // Validated before any path is computed: nothing below may touch a folder outside <dataDir>/agents or <dataDir>/staging.
  if (!SAFE_ID.test(a.id) || !SAFE_ID.test(a.version)) return fail('unsafe agent id or version')
  const dir = join(agentDir(dataDir, a.id), a.version)
  const stagingOf = join(dataDir, 'staging', a.id)
  const stage = join(stagingOf, a.version)
  // A version never starts with '.', so the home cannot be another version's folder.
  const home = join(stagingOf, `.home-${a.version}`)
  const d = a.distribution
  const binary = d.binary?.[platform]
  if (!d.npx && !d.uvx && !binary) return fail(`no distribution for ${platform}`)
  for (const p of [d.npx?.package, d.uvx?.package]) if (p !== undefined && (!p || p.startsWith('-'))) return fail('unsafe package name in the registry')
  /** A path inside `dir`, or a throw. */
  const inside = (rel: string): string => {
    const full = resolve(dir, rel)
    if (full !== dir && !full.startsWith(dir + sep)) throw new Error('the command path points outside the install folder')
    return full
  }
  const env = { HOME: home, TMPDIR: join(home, 'tmp'), npm_config_cache: join(home, 'npm-cache') }
  /** Never throws: a staging folder MAGI cannot remove is reported by the next install of that version. Only once installer is reaped. */
  const clean = () => {
    for (const p of [stage, home]) {
      try {
        rmSync(p, { recursive: true, force: true })
      } catch {
        // left for the next install
      }
    }
    try {
      rmdirSync(stagingOf) // only when now empty
    } catch {
      // another version is being staged
    }
  }
  // installer (group g-stage in Docker) can write only in `stage` and `home`, never in <dataDir>/staging or staging/<id> (2750): it
  // cannot plant a link at a level MAGI resolves through (review C1).
  mkdirSync(join(dataDir, 'staging'), { recursive: true })
  /** installer has no process left (the last reap succeeded): MAGI may remove staging. */
  let reaped = false
  /** After a command as installer, failed or not: nothing it left runs on (I1), and what it made becomes MAGI's to read and remove (I2). */
  const settle = async () => {
    reaped = false
    await io.reap?.()
    reaped = true
    await release()
  }
  /**
   * D-05: a release that fails (its find/chmod killed or refused) may leave a process of installer behind: installer is reaped again,
   * and staging counts as reaped only when that reap succeeds. The release's own error is the one thrown.
   */
  const release = async () => {
    if (!io.release) return
    try {
      await io.release(stage, home)
    } catch (e) {
      reaped = false
      try {
        await io.reap?.()
        reaped = true
      } catch {
        // staging stays for the next install
      }
      throw e
    }
  }
  /** The command, then settle() whatever its outcome; the command's own failure wins over a settle failure only when settle succeeds. */
  const asInstaller = async (cmd: () => Promise<void>) => {
    try {
      await cmd()
    } finally {
      await settle()
    }
  }
  try {
    ownDir(stagingOf, 0o2750)
    await io.reap?.()
    reaped = true
    // A staging folder a killed install (timeout, MAGI stopped) left behind: released, then cleared.
    if (existsSync(stage) || existsSync(home)) {
      if (io.release) {
        ownDir(stage, 0o2770)
        await release()
      }
      clean()
    }
    if (existsSync(stage) || existsSync(home)) throw new Error(`the staging folder ${stage} could not be cleared`)
    ownDir(stagingOf, 0o2750)
    ownDir(stage, 0o2770)
    ownDir(home, 0o2770)
    ownDir(env.TMPDIR, 0o2770)
    let found: { command: string; args: string[] }
    if (d.npx) {
      // The registry's package may already name a version (`@scope/name@1.2`): the registry version is the one installed.
      const pkg = `${pkgName(d.npx.package)}@${a.version}`
      await asInstaller(() => io.run('npm', ['install', '--prefix', stage, pkg], stage, env))
      found = { command: '', args: d.npx.args ?? [] } // the bin's name is read from MAGI's copy, before it is swapped in
    } else if (d.uvx) {
      // uv has no flag for its folders: these keep the tool, its executable and its Python under the folder MAGI copies. The
      // Python is uv's own (only-managed): a system one would be a link out of the folder, which the copy refuses. Copy mode: no
      // hard links into uv's cache.
      const uv = {
        ...env,
        UV_CACHE_DIR: join(home, 'uv-cache'),
        UV_TOOL_DIR: join(stage, 'tools'),
        UV_TOOL_BIN_DIR: join(stage, 'bin'),
        UV_PYTHON_INSTALL_DIR: join(stage, 'python'),
        UV_PYTHON_PREFERENCE: 'only-managed',
        UV_LINK_MODE: 'copy',
      }
      const { spec, name } = uvSpec(d.uvx.package, a.version)
      await asInstaller(() => io.run('uv', ['tool', 'install', '--', spec], stage, uv))
      found = { command: inside(join('bin', name)), args: d.uvx.args ?? [] }
    } else {
      const t = binary!
      if (!t.sha256) throw new Error('no checksum in the registry')
      found = { command: inside(t.cmd), args: t.args ?? [] }
      const data = await io.download(t.archive)
      if (createHash('sha256').update(data).digest('hex') !== t.sha256.toLowerCase()) throw new Error('checksum does not match the registry')
      const zip = /\.zip(?:$|[?#])/i.test(t.archive)
      // In the home, not in the folder MAGI copies.
      const file = join(home, zip ? 'archive.zip' : 'archive.tar')
      writeFileSync(file, data)
      await asInstaller(() => (zip ? io.run('unzip', ['-o', '-q', file, '-d', stage], stage, env) : io.run('tar', ['-xf', file, '-C', stage], stage, env)))
    }
    const npx = d.npx
    copyStaged(stage, dir, npx ? (copy) => void (found.command = inside(join('node_modules', '.bin', npmBin(copy, npx.package)))) : undefined)
    clean()
    return { version: a.version, ...found }
  } catch (e) {
    // Never while a process of installer may still run: rm walks by path, which such a process could redirect (review I1).
    if (reaped) clean()
    try {
      rmdirSync(agentDir(dataDir, a.id)) // only when now empty
    } catch {
      // other versions stay
    }
    return fail(e)
  }
}

const BY_FD = existsSync('/proc/self/fd')
const OPEN_DIR = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY
const OPEN_FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const outside = (rel: string) => new Error(`a link points outside the install folder (or nowhere): ${rel}`)
const isIn = (root: string, p: string) => p === root || p.startsWith(root + sep)

/**
 * Copies what an install left in `stage` (written by `installer`, not trusted) into `dest`, MAGI's own tree, then swaps it in.
 * - Walked through descriptors (as runtime/owner.ts): every entry is opened with O_NOFOLLOW below the folder descriptor MAGI holds,
 *   so a folder renamed or replaced by a link meanwhile cannot redirect the copy, and a file swapped for a link fails the open.
 * - Links are copied as links, never followed: an absolute link into staging is re-pointed (relative) to the same place in `dest`;
 *   a relative link stays as it is when it stays inside; any other link refuses the install. Once copied, every link must resolve
 *   inside the new tree (a link that leaves only through another link, or points nowhere, refuses it too).
 * - A setuid or setgid file, a hard link (a file with more than one name), or anything but a file, folder or link refuses the install.
 * - The copy is MAGI's: folders 755, files 755 when their owner could run them, else 644; nothing group- or other-writable.
 * - The staging folder's path, where a Python install writes it (a script's #! line, pyvenv.cfg, a venv's bin/activate* text
 *   scripts), becomes `dest`.
 * - `dest` changes only at the end (a rename), after `beforeSwap` read the finished copy: a failure leaves it as it was.
 */
export function copyStaged(stage: string, dest: string, beforeSwap?: (copy: string) => void): void {
  const roots = [stage, realpathSync(stage)]
  const parent = dirname(dest)
  // A new agent folder is MAGI's like the copy (MAGI runs with umask 007: it would be group-writable); an existing one keeps its mode.
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true })
    chmodSync(parent, 0o755)
  }
  const tmp = mkdtempSync(join(parent, `.${basename(dest)}.part-`))
  const me = process.getuid?.()
  /** A link's target in the copy, or a throw. `rel`: the link's path inside the tree. */
  const linkTarget = (target: string, rel: string): string => {
    if (isAbsolute(target)) {
      for (const root of roots) {
        if (isIn(root, target)) return relative(dirname(join(dest, rel)), join(dest, relative(root, target))) || '.'
      }
      throw outside(rel)
    }
    if (!isIn(dest, resolve(dirname(join(dest, rel)), target))) throw outside(rel)
    return target
  }
  const fix = (data: Buffer, rel: string): Buffer => {
    const name = basename(rel)
    const shebang = data[0] === 0x23 && data[1] === 0x21
    // K3 follow-up: a venv's activate scripts (activate, .csh, .fish, .nu, .ps1, .bat, activate_this.py) name the venv
    // (VIRTUAL_ENV) anywhere in the file; only a text one (no NUL byte) is rewritten, every line of it.
    if (basename(dirname(rel)) === 'bin' && /^activate([._]|$)/.test(name) && !data.includes(0)) {
      let text = data.toString('latin1')
      for (const root of roots) text = text.split(root + sep).join(dest + sep)
      return Buffer.from(text, 'latin1')
    }
    if (name !== 'pyvenv.cfg' && !shebang) return data
    const end = name === 'pyvenv.cfg' ? data.length : (data.indexOf(0x0a) === -1 ? data.length : data.indexOf(0x0a))
    let head = data.subarray(0, end).toString('latin1')
    for (const root of roots) head = head.split(root + sep).join(dest + sep)
    return Buffer.concat([Buffer.from(head, 'latin1'), data.subarray(end)])
  }
  const copyFile = (at: string, rel: string, to: string) => {
    const fd = openSync(at, OPEN_FILE)
    try {
      const st = fstatSync(fd)
      if (!st.isFile()) throw new Error(`not a plain file in the install: ${rel}`)
      if (st.mode & 0o6000) throw new Error(`setuid or setgid file in the install: ${rel}`)
      if (st.nlink > 1) throw new Error(`hard link in the install: ${rel}`)
      const mode = st.mode & 0o100 ? 0o755 : 0o644
      writeFileSync(to, fix(readFileSync(fd), rel), { mode, flag: 'wx' })
      chmodSync(to, mode)
    } finally {
      closeSync(fd)
    }
  }
  const walk = (at: string, rel: string, to: string, top: boolean) => {
    const fd = openSync(at, OPEN_DIR)
    try {
      const st = fstatSync(fd)
      if (!st.isDirectory()) throw new Error(`not a folder in the install: ${rel || '.'}`)
      // The staging folder itself is MAGI's (install() made it): one made by anyone else is not the one MAGI handed out.
      if (top && me !== undefined && st.uid !== me) throw new Error('the staging folder is not MAGI\'s')
      const base = BY_FD ? `/proc/self/fd/${fd}` : at
      for (const name of readdirSync(base)) {
        const from = `${base}/${name}`
        const r = rel ? `${rel}/${name}` : name
        const target = join(to, name)
        const e = lstatSync(from)
        if (e.isSymbolicLink()) symlinkSync(linkTarget(readlinkSync(from), r), target)
        else if (e.isDirectory()) {
          mkdirSync(target)
          walk(from, r, target, false)
          chmodSync(target, 0o755)
        } else if (e.isFile()) copyFile(from, r, target)
        else throw new Error(`not a file, folder or link in the install: ${r}`)
      }
    } finally {
      closeSync(fd)
    }
  }
  /** Every link of the copy, resolved by the kernel, lands inside it. The copy is MAGI's alone: nobody else can change it meanwhile. */
  const checkLinks = (root: string) => {
    const real = realpathSync(root)
    const visit = (p: string, rel: string) => {
      for (const name of readdirSync(p)) {
        const q = join(p, name)
        const r = rel ? `${rel}/${name}` : name
        const e = lstatSync(q)
        if (e.isSymbolicLink()) {
          let to: string
          try {
            to = realpathSync(q)
          } catch {
            throw outside(r)
          }
          if (!isIn(real, to)) throw outside(r)
        } else if (e.isDirectory()) visit(q, r)
      }
    }
    visit(root, '')
  }
  try {
    walk(stage, '', tmp, true)
    checkLinks(tmp)
    beforeSwap?.(tmp)
    chmodSync(tmp, 0o755)
    // S-52: the installed version is moved aside, not removed, until the new one is in place; a failed rename puts it back.
    const old = existsSync(dest) ? `${tmp}.old` : null
    if (old) renameSync(dest, old)
    try {
      renameSync(tmp, dest)
    } catch (e) {
      if (old) renameSync(old, dest)
      throw e
    }
    if (old) rmSync(old, { recursive: true, force: true })
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true })
    throw e
  }
}

/** Removes every installed version of an agent. */
export function uninstall(dataDir: string, id: string): void {
  if (!SAFE_ID.test(id)) throw new Error('unsafe agent id')
  rmSync(agentDir(dataDir, id), { recursive: true, force: true })
}
