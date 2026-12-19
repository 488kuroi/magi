import { execFile } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { deniedWhy } from './outsideFile.js'

const run = promisify(execFile)

/**
 * Projects without git (spec 2026-12-04-plain-folder-projects, defect S-07). The user's folder never gets a `.git`: MAGI keeps a
 * private bare repository per Project, the **store** (`<dataDir>/store/<projectId>.git`, owned by magi, 700), and at a Conversation's
 * first open commits a snapshot of the folder into it on branch `folder`. The mirror is then cloned from the store exactly as it is
 * cloned from a git Project, so versions, merged() and services run unchanged against the store.
 */

/** `git`: the folder's root holds a `.git` (folder or file); `folder`: it does not (ruling 1: lstat, never walk up). */
export type ProjectKind = 'git' | 'folder'

export function projectKind(dir: string): ProjectKind {
  try {
    lstatSync(join(dir, '.git'))
    return 'git'
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'folder'
    throw e
  }
}

/**
 * The Projects page: the kind of a Project folder MAGI knows, or null when it does not look. The Project MAGI runs on (`current`) was
 * checked at start (config.ts projectDir) and is read wherever it is. Any other known folder is read only when, resolved by the kernel
 * (links followed), it is a folder strictly inside the resolved share and neither the stored nor the resolved path names a credential
 * folder (outsideFile.ts DENIED). Only `<folder>/.git` is lstat'ed; nothing is listed or opened.
 */
export function reachableKind(folder: string, shareDir: string | null, current = false): ProjectKind | null {
  try {
    const real = realpathSync.native(folder)
    if (!statSync(real).isDirectory()) return null
    if (!current) {
      if (!shareDir) return null
      const root = realpathSync.native(shareDir)
      const inside = (p: string) => p.startsWith(root.endsWith(sep) ? root : root + sep)
      if (!inside(real)) return null
      const rel = (p: string) => relative(root, p).split(sep).join('/')
      if (deniedWhy(rel(real)) || (inside(folder) && deniedWhy(rel(folder)))) return null
    }
    return projectKind(real)
  } catch {
    return null
  }
}

/** The store of one Project, under the data dir (never inside the user's folder). */
export function storeOf(dataDir: string, projectId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new Error(`store: not a Project id: ${JSON.stringify(projectId)}`)
  return join(dataDir, 'store', `${projectId}.git`)
}

/** Ruling 6: the snapshot's size cap (MAGI_FOLDER_MAX_MB, MAGI_FOLDER_MAX_FILES). */
export interface FolderLimits {
  maxBytes?: number
  maxFiles?: number
}
export const DEFAULT_MAX_BYTES = 500 * 1024 * 1024
export const DEFAULT_MAX_FILES = 50_000

/** A folder over the size cap: the Conversation does not start; the message names the biggest top-level entries. */
export class FolderTooLarge extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FolderTooLarge'
  }
}

export interface Snapshot {
  /** The new commit on `refs/heads/folder`. */
  sha: string
  tree: string
  /** Paths left out because they match the credential deny list (ruling 5), for the Conversation-start notice. */
  credentials: string[]
  /** Sub-folders with their own `.git`, left out (ruling 7). */
  nested: string[]
}

const FOLDER_REF = 'refs/heads/folder'
const TIMEOUT_MS = 10 * 60_000
const MAX_BUFFER = 512 * 1024 * 1024
/**
 * Ruling 4: explicit dirs (no discovery of an outer repo), bytes as they are, modes from the store, no excludes file of the user's.
 * No user or system config at all (GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM below): no fsmonitor, filter or hook of anyone else runs.
 */
const OPTS = [
  '-c', 'core.autocrlf=false',
  '-c', 'core.fileMode=false',
  '-c', 'core.excludesFile=',
  '-c', 'core.symlinks=true',
  // The host OS behind the share is unknown (ruling 13): git refuses NTFS and HFS look-alikes of `.git` whatever its defaults.
  '-c', 'core.protectNTFS=true',
  '-c', 'core.protectHFS=true',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'core.quotePath=false',
  '-c', 'commit.gpgsign=false',
  '-c', 'user.name=magi',
  '-c', 'user.email=magi@example.invalid',
]

/** MAGI's environment without any GIT_* variable, with no global or system git config. */
function gitEnv(index?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  if (index) env.GIT_INDEX_FILE = index
  return env
}

/** Git on the store, with the folder as work tree when given; runs in the folder (or the store), never discovers a repository. */
async function storeGit(store: string, args: string[], o: { folder?: string; index?: string } = {}): Promise<string> {
  const { stdout } = await run('git', [`--git-dir=${store}`, ...(o.folder ? [`--work-tree=${o.folder}`] : []), ...OPTS, ...args], {
    cwd: o.folder ?? store,
    env: gitEnv(o.index),
    maxBuffer: MAX_BUFFER,
    timeout: TIMEOUT_MS,
    encoding: 'utf8',
  })
  return stdout
}

/**
 * One lock per store (review m4): a snapshot (a new Conversation's base, or Apply's backup) and an Apply never run at the same time on
 * one Project's store and folder, so a snapshot never takes a half-applied folder. Not reentrant: code holding it calls the unlocked
 * steps.
 */
const locks = new Map<string, Promise<unknown>>()
export function lockStore<T>(store: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(store) ?? Promise.resolve()
  const p = prev.then(fn, fn)
  const tail = p.catch(() => {})
  locks.set(store, tail)
  void tail.then(() => {
    if (locks.get(store) === tail) locks.delete(store)
  })
  return p
}

/** Creates the store (a bare repo whose HEAD is `folder`) if missing; made aside and renamed, so a crash never leaves half a store. */
async function ensureStore(store: string): Promise<void> {
  if (!existsSync(store)) {
    mkdirSync(dirname(store), { recursive: true, mode: 0o700 })
    const tmp = `${store}.tmp`
    rmSync(tmp, { recursive: true, force: true })
    await run('git', ['init', '-q', '--bare', '--initial-branch=folder', tmp], { env: gitEnv(), timeout: TIMEOUT_MS })
    chmodSync(tmp, 0o700)
    renameSync(tmp, store)
  }
  await storeGit(store, ['symbolic-ref', 'HEAD', 'refs/heads/folder'])
}

const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1)} MB`

/**
 * Commits a snapshot of `folder` into `store` on `refs/heads/folder` (rulings 4-8) and returns it. Git writes nothing into the folder:
 * a temporary index (seeded from the previous `folder` commit, so the modes the store knows stay), `--git-dir`/`--work-tree` explicit.
 * Every `.gitignore` in the folder is honoured; the credential deny list (runtime/outsideFile.ts DENIED) and nested repositories are
 * always left out and reported. A commit is made even when nothing changed. Over the cap (ruling 6) it throws FolderTooLarge before
 * anything is added: the store's refs are unchanged. `ref` (default `refs/heads/folder`) is the ref the commit goes to: Apply's backup
 * (ruling 12) writes `refs/magi/before-apply/<conv>/<n>`, seeded from `folder` for its modes, and never moves `folder`. Holds the
 * store's lock (lockStore).
 */
export function snapshotFolder(o: SnapshotOptions): Promise<Snapshot> {
  return lockStore(o.store, () => snapshot(o))
}

type SnapshotOptions = { folder: string; store: string; message?: string; ref?: string } & FolderLimits

/**
 * A new Conversation's base (review m3, I1): under the store's lock, a fresh snapshot of the folder, then a bare clone of the store
 * into `dest` that holds only that snapshot's history (`--no-local --single-branch`, branch `folder`): never the before-apply backups
 * or another Conversation's merged version. `--no-local` also copies objects through git's pack protocol, never file by file.
 */
export function snapshotAndClone(o: SnapshotOptions & { dest: string }): Promise<Snapshot> {
  return lockStore(o.store, async () => {
    const snap = await snapshot(o)
    await run('git', ['clone', '-q', '--bare', '--no-local', '--single-branch', '--branch', 'folder', '--no-tags', o.store, o.dest], { env: gitEnv(), timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER })
    return snap
  })
}

async function snapshot(o: SnapshotOptions): Promise<Snapshot> {
  const { folder, store } = o
  if (projectKind(folder) !== 'folder') throw new Error(`store: ${folder} holds a .git; it is a git Project, not a plain folder`)
  const maxBytes = o.maxBytes ?? DEFAULT_MAX_BYTES
  const maxFiles = o.maxFiles ?? DEFAULT_MAX_FILES
  await ensureStore(store)
  // MAGI's own scratch next to the store (700, under the data dir), never in the folder.
  const tmp = mkdtempSync(join(dirname(store), '.snap-'))
  try {
    // 1. What git would take: every file not ignored, from an empty index (missing file = empty). A nested repository shows as `dir/`.
    const listed = (await storeGit(store, ['ls-files', '-z', '--others', '--exclude-standard'], { folder, index: join(tmp, 'list') })).split('\0').filter(Boolean)
    const credentials: string[] = []
    const nested: string[] = []
    const keep: string[] = []
    for (const p of listed) {
      if (p.endsWith('/')) nested.push(p.slice(0, -1))
      else if (deniedWhy(p)) credentials.push(p)
      else keep.push(p)
    }
    // 2. The cap, on what would be added (lstat: a link counts as itself).
    let bytes = 0
    const tops = new Map<string, number>()
    for (const p of keep) {
      const size = lstatSync(join(folder, p)).size
      bytes += size
      const top = p.includes('/') ? `${p.slice(0, p.indexOf('/'))}/` : p
      tops.set(top, (tops.get(top) ?? 0) + size)
    }
    if (keep.length > maxFiles || bytes > maxBytes) {
      const biggest = [...tops].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, s]) => `${JSON.stringify(n)} (${mb(s)})`)
      throw new FolderTooLarge(
        `this folder is too large for MAGI to keep its versions: ${keep.length} files, ${mb(bytes)} (at most ${maxFiles} files and ${mb(maxBytes)}, ` +
          `MAGI_FOLDER_MAX_FILES and MAGI_FOLDER_MAX_MB). The biggest entries: ${biggest.join(', ')}. Add a .gitignore to the folder that leaves out ` +
          'what the Magi do not need (builds, dependencies, media), or raise the limits.',
      )
    }
    // 3. The index: the previous snapshot's (its modes), minus what is gone or now left out, plus every kept file.
    const index = join(tmp, 'index')
    const ref = o.ref ?? FOLDER_REF
    const tip = async (r: string) => (await storeGit(store, ['rev-parse', '--verify', '-q', `${r}^{commit}`]).catch(() => '')).trim() || null
    const prev = await tip(ref)
    const seed = prev ?? (ref === FOLDER_REF ? null : await tip(FOLDER_REF))
    if (seed) await storeGit(store, ['read-tree', seed], { index })
    const keepSet = new Set(keep)
    const known = seed ? (await storeGit(store, ['ls-files', '-z'], { index })).split('\0').filter(Boolean) : []
    const drop = known.filter((p) => !keepSet.has(p))
    const specs = async (cmd: string[], paths: string[], name: string) => {
      if (!paths.length) return
      const file = join(tmp, name)
      writeFileSync(file, paths.join('\0'), { mode: 0o600 })
      await storeGit(store, ['--literal-pathspecs', ...cmd, `--pathspec-from-file=${file}`, '--pathspec-file-nul'], { folder, index })
    }
    await specs(['rm', '--cached', '-r', '-q', '--ignore-unmatch'], drop, 'drop')
    await specs(['add'], keep, 'keep')
    // 4. The commit, always (ruling 4), then `folder` moves, only from where it was.
    const tree = (await storeGit(store, ['write-tree'], { index })).trim()
    const message = o.message ?? 'MAGI: snapshot of the folder'
    const sha = (await storeGit(store, ['commit-tree', tree, ...(prev ? ['-p', prev] : []), '-m', message])).trim()
    await storeGit(store, ['update-ref', '-m', 'snapshot', ref, sha, prev ?? ''])
    // In the foreground (review I1): a detached gc would repack while the next clone of the store copies it.
    await storeGit(store, ['-c', 'gc.autoDetach=false', 'gc', '--auto', '-q']).catch(() => {})
    return { sha, tree, credentials, nested }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** One path the merged version changes from the Conversation's base (ruling 10). A type change counts as M. */
export interface FolderChange {
  path: string
  status: 'A' | 'M' | 'D'
}

/** What `GET /api/conversations/:id/folder-changes` answers for a plain-folder Conversation (spec "API"). */
export interface FolderState {
  /** The merged version's commit (`magi/<conv>` in the store), null before the first merge. */
  sha: string | null
  changes: FolderChange[]
  /** That commit is the one last applied to the folder. */
  applied: boolean
}
// `changes` (review C1): before Apply, what is still to write: from the commit last applied (else the base) to the merged one. Once
// that commit is applied, what that Apply wrote.

/** Why Apply refuses a path (spec "What the user sees"). */
export type ApplyWhy =
  | 'you changed it since this Conversation began'
  | 'you changed it since the last Apply'
  | 'a name git reserves (.git)'
  | 'a file is already there'
  | 'symlink'
  | 'two names that differ only by case'
  | 'name not valid on Windows'
  | string

export type ApplyResult = { ok: true; written: number } | { ok: false; conflicts: Array<{ path: string; why: ApplyWhy }>; stale?: true; error?: string }

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const appliedRef = (convId: string) => `refs/magi/applied/${convId}`
/** Where the last Apply started from (the commit applied before it, or the base): the card lists what that Apply wrote. */
const appliedFromRef = (convId: string) => `refs/magi/applied-from/${convId}`
/** Apply's backups (review C2): `<conv>/<n>`; the slash makes the prefix match exact (Conversation ids hold `-`). */
const backupPrefix = (convId: string) => `refs/magi/before-apply/${convId}/`
const revOf = async (store: string, ref: string) => (await storeGit(store, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).catch(() => '')).trim() || null

/** The changes from `base` to `merged` in the store (`git diff --name-status --no-renames`). */
export async function folderChanges(store: string, base: string, merged: string): Promise<FolderChange[]> {
  const out = (await storeGit(store, ['diff', '--name-status', '--no-renames', '-z', base, merged, '--'])).split('\0')
  const changes: FolderChange[] = []
  for (let i = 0; i + 1 < out.length; i += 2) {
    const st = out[i]!
    if (!st) break
    changes.push({ path: out[i + 1]!, status: st.startsWith('A') ? 'A' : st.startsWith('D') ? 'D' : 'M' })
  }
  return changes
}

/** The folder state of a Conversation: its merged commit in the store, the changes from its base, and whether it was applied. */
export async function folderState(store: string, base: string, branch: string, convId: string): Promise<FolderState> {
  const tip = await revOf(store, `refs/heads/${branch}`)
  if (!tip) return { sha: null, changes: [], applied: false }
  const last = await revOf(store, appliedRef(convId))
  const applied = last === tip
  const from = applied ? ((await revOf(store, appliedFromRef(convId))) ?? base) : (last ?? base)
  return { sha: tip, changes: await folderChanges(store, from, tip), applied }
}

/** HFS+ ignores these code points in a name: `.git\u200c` is `.git` there. */
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g
/** A segment git reserves on some disk (review m5): `.git` in any case, with HFS-ignored code points or trailing dots and spaces, or NTFS's short name `git~<n>`. */
const gitReserved = (seg: string) => {
  const s = seg.replace(HFS_IGNORED, '').toLowerCase().replace(/[. ]+$/, '')
  return s === '.git' || /^git~\d+$/.test(s)
}

/** A path segment Windows cannot hold (ruling 13): reserved characters, a trailing dot or space, a device name. */
const windowsBad = (seg: string) =>
  /[<>:"|?*\\\u0000-\u001f]/.test(seg) || /[. ]$/.test(seg) || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i.test(seg)

/**
 * Apply to folder (rulings 10-13): writes the merged version's changes into the folder, or refuses, writing nothing. The changes go
 * from the commit last applied (review C1; the Conversation's base before the first Apply), so a later Apply writes only what the
 * later merges changed, and the folder is expected to match that commit on those paths. `sha` is the merged commit the user saw: a
 * moved `magi/<conv>` refuses (`stale`), and the commit last applied is a no-op. Refused: a changed path the user edited since then (or
 * deleted), any entry of the user's where a file would be added, and a merged change that adds a symlink, a case clash, a name git
 * reserves or a name Windows cannot hold. Then a fresh snapshot of the folder goes to `refs/magi/before-apply/<conv>/<n>`, and git
 * writes: temporary index = that commit's tree, `update-index --refresh`, `read-tree -m -u <from> <sha>`, which checks every path
 * before writing and leaves every other user edit alone. Holds the store's lock (review m4).
 */
export function applyToFolder(o: { folder: string; store: string; base: string; branch: string; convId: string; sha: string }): Promise<ApplyResult> {
  if (!SHA.test(o.sha) || !SHA.test(o.base)) return Promise.reject(new Error('apply: not a commit id'))
  return lockStore(o.store, () => applyLocked(o))
}

async function applyLocked(o: { folder: string; store: string; base: string; branch: string; convId: string; sha: string }): Promise<ApplyResult> {
  const { folder, store, base, convId, sha } = o
  const tip = await revOf(store, `refs/heads/${o.branch}`)
  if (!tip || tip !== sha) return { ok: false, conflicts: [], stale: true }
  const last = await revOf(store, appliedRef(convId))
  if (last === sha) return { ok: true, written: 0 }
  const from = last ?? base
  const changed: ApplyWhy = last ? 'you changed it since the last Apply' : 'you changed it since this Conversation began'
  const markApplied = async () => {
    await storeGit(store, ['update-ref', appliedFromRef(convId), from])
    await storeGit(store, ['update-ref', appliedRef(convId), sha])
  }
  const changes = await folderChanges(store, from, sha)
  if (!changes.length) {
    await markApplied()
    return { ok: true, written: 0 }
  }
  const treeModes = async (commit: string) => {
    const modes = new Map<string, string>()
    for (const line of (await storeGit(store, ['ls-tree', '-r', '-z', commit])).split('\0').filter(Boolean)) modes.set(line.slice(line.indexOf('\t') + 1), line.slice(0, 6))
    return modes
  }
  const conflicts: Array<{ path: string; why: ApplyWhy }> = []
  // 1. Names (rulings 13, review m5), on what the merge adds or changes.
  const written = changes.filter((c) => c.status !== 'D')
  const modes = await treeModes(sha)
  if (written.length) {
    // Every name and folder name of the merged tree, case-folded: two spellings of one name clash on a case-insensitive disk.
    const spellings = new Map<string, Set<string>>()
    for (const p of modes.keys()) {
      const segs = p.split('/')
      for (let i = 1; i <= segs.length; i++) {
        const pre = segs.slice(0, i).join('/')
        const k = pre.toLowerCase()
        if (!spellings.has(k)) spellings.set(k, new Set())
        spellings.get(k)!.add(pre)
      }
    }
    for (const c of written) {
      if (modes.get(c.path) === '120000') conflicts.push({ path: c.path, why: 'symlink' })
      else if (c.path.split('/').some(gitReserved)) conflicts.push({ path: c.path, why: 'a name git reserves (.git)' })
      else if (c.path.split('/').some(windowsBad)) conflicts.push({ path: c.path, why: 'name not valid on Windows' })
      else {
        const segs = c.path.split('/')
        const clash = segs.some((_, i) => (spellings.get(segs.slice(0, i + 1).join('/').toLowerCase())?.size ?? 0) > 1)
        if (clash && c.status === 'A') conflicts.push({ path: c.path, why: 'two names that differ only by case' })
      }
    }
  }
  const tmp = mkdtempSync(join(dirname(store), '.apply-'))
  try {
    // 2. User edits (ruling 11): the starting commit as index, refreshed against the folder; every path that differs from it is the user's.
    const index = join(tmp, 'index')
    await storeGit(store, ['read-tree', from], { index })
    await storeGit(store, ['update-index', '-q', '--refresh'], { folder, index }).catch(() => {})
    const edited = new Set((await storeGit(store, ['diff-files', '--name-only', '-z'], { folder, index })).split('\0').filter(Boolean))
    // Review m2: what the merge deletes and the user left alone may give way to an added path (a file that becomes a folder, a
    // folder that becomes a file, a case-only rename on a case-insensitive disk).
    const goes = new Set(changes.filter((c) => c.status === 'D' && !edited.has(c.path)).map((c) => c.path))
    let otherCase = false
    const named = (path: string) => conflicts.some((x) => x.path === path)
    for (const c of changes) {
      if (named(c.path)) continue
      if (c.status === 'A') {
        // P20: anything already at an added path, or a file where a folder of it must go, is the user's (ignored and credential
        // files included, which are not in the base): never overwritten, unless the merge removes exactly that.
        const here = entryAt(folder, c.path)
        if (here) {
          if (!givesWay(folder, here, goes)) conflicts.push({ path: c.path, why: 'a file is already there' })
          else if (here !== c.path) otherCase = true
        } else {
          const segs = c.path.split('/')
          for (let i = 1; i < segs.length; i++) {
            const pre = segs.slice(0, i).join('/')
            if (isEntryNotFolder(join(folder, pre))) {
              const actual = entryAt(folder, pre) ?? pre
              if (goes.has(actual)) {
                if (actual !== pre) otherCase = true
              } else if (!named(pre)) conflicts.push({ path: pre, why: 'a file is already there' })
              break
            }
          }
        }
      } else if (edited.has(c.path)) {
        // P19: a file the user deleted that the merge deletes too ends the same: not a conflict.
        if (c.status === 'D' && !exists(join(folder, c.path))) continue
        conflicts.push({ path: c.path, why: changed })
      }
    }
    if (conflicts.length) return { ok: false, conflicts }
    // Review m1: a modified file is replaced (unlink, create) with the tree's mode; with core.fileMode=false the store keeps no
    // executable bit the user gave a file, so it is put back afterwards when neither tree says otherwise.
    const fromModes = await treeModes(from)
    const execBits = new Map<string, number>()
    for (const c of changes) {
      if (c.status !== 'M' || fromModes.get(c.path) !== '100644' || modes.get(c.path) !== '100644') continue
      try {
        const st = lstatSync(join(folder, c.path))
        if (st.isFile() && st.mode & 0o111) execBits.set(c.path, st.mode & 0o111)
      } catch {
        // gone meanwhile: git's own check below refuses
      }
    }
    // 3. The backup (ruling 12), then the write.
    const taken = (await storeGit(store, ['for-each-ref', '--format=%(refname)', backupPrefix(convId)])).split('\n').filter(Boolean)
    const n = Math.max(0, ...taken.map((r) => Number(r.slice(backupPrefix(convId).length))).filter(Number.isInteger)) + 1
    await snapshot({ folder, store, ref: `${backupPrefix(convId)}${n}`, maxBytes: Infinity, maxFiles: Infinity, message: `MAGI: the folder before Apply ${n} of Conversation ${convId}` })
    try {
      // A case-only rename on a case-insensitive disk: git must know the old name and the new one are the same entry.
      await storeGit(store, [...(otherCase ? ['-c', 'core.ignorecase=true'] : []), 'read-tree', '-m', '-u', from, sha], { folder, index })
    } catch (e) {
      // Git checked every path before writing: nothing was written. Its message names the paths.
      const text = String((e as { stderr?: string }).stderr ?? (e as Error).message)
      const paths = text.split('\n').filter((l) => l.startsWith('\t')).map((l) => l.trim())
      return { ok: false, conflicts: paths.map((path) => ({ path, why: 'the folder changed while applying' })), error: text.trim().slice(-500) }
    }
    for (const [path, bits] of execBits) {
      try {
        const p = join(folder, path)
        chmodSync(p, statSync(p).mode | bits)
      } catch {
        // best effort: the content is written
      }
    }
    await markApplied()
    return { ok: true, written: changes.length }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/**
 * The entry at `path` in the folder as the disk names it (lstat, never following a link), or null. On a case-insensitive disk `foo`
 * may find `Foo`: each segment is read back from its folder's listing, exact name first.
 */
function entryAt(folder: string, path: string): string | null {
  if (!exists(join(folder, path))) return null
  const segs = path.split('/')
  const out: string[] = []
  for (const seg of segs) {
    let names: string[]
    try {
      names = readdirSync(join(folder, ...out))
    } catch {
      return path
    }
    out.push(names.includes(seg) ? seg : (names.find((n) => n.toLowerCase() === seg.toLowerCase()) ?? seg))
  }
  return out.join('/')
}

/**
 * The entry `rel` gives way to an added path: a file (or link) the merge deletes, or a folder holding only files the merge deletes
 * (empty folders aside). A link to a folder is a link, never walked.
 */
function givesWay(folder: string, rel: string, goes: Set<string>): boolean {
  let st
  try {
    st = lstatSync(join(folder, rel))
  } catch {
    return true
  }
  if (!st.isDirectory()) return goes.has(rel)
  let names: string[]
  try {
    names = readdirSync(join(folder, rel))
  } catch {
    return false
  }
  return names.every((n) => givesWay(folder, `${rel}/${n}`, goes))
}

/** An entry (a file, folder or link, even a broken one) is at `p`. */
function exists(p: string): boolean {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

/** An entry is at `p` and it is not a folder (a file, a link even to a folder). */
function isEntryNotFolder(p: string): boolean {
  try {
    return !lstatSync(p).isDirectory()
  } catch {
    return false
  }
}
