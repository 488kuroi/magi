import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type GatedLauncher } from '../agents/launch.js'
import type { MagusId } from '../agents/types.js'
import { type FolderLimits, folderState, type FolderState, projectKind, type ProjectKind, snapshotAndClone } from './folderStore.js'
import type { Ownership } from './owner.js'
import { IDS } from './roles.js'

export type Workspace = Record<MagusId, { cwd: string; configDir: string }>

const git = (repo: string, ...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' })

/**
 * The environment of MAGI's own git calls on the Project (final review I2): git's safe.directory for exactly the Project, never '*',
 * as command-scope config (git honours it only from protected config). Git refuses a repository whose owner is not the user running
 * it ("dubious ownership"): the Project is the user's folder in the share, which inside the container can show another owner than
 * magi (Docker Desktop on Windows, or a Linux MAGI_UID that is not the share's owner). Both names git checks: the work tree (repository
 * commands) and its `.git` (a local clone's source, upload-pack). Resolved, as git compares them. Only on the Project's calls: the
 * mirror and the clones are made by magi and get none from here.
 */
export function projectGitEnv(projectDir: string, parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const real = realpathSync(projectDir)
  return {
    ...parent,
    GIT_CONFIG_COUNT: '4',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: real,
    GIT_CONFIG_KEY_1: 'safe.directory',
    GIT_CONFIG_VALUE_1: `${real}/.git`,
    // Update 2026-12-19 (final review): the Project is the user's and a Magus can change what it holds (a husky `.husky/` folder with
    // core.hooksPath inside the work tree): MAGI's git as `magi` there runs no hook and no fsmonitor, whatever the repository's config says.
    GIT_CONFIG_KEY_2: 'core.hooksPath',
    GIT_CONFIG_VALUE_2: '/dev/null',
    GIT_CONFIG_KEY_3: 'core.fsmonitor',
    GIT_CONFIG_VALUE_3: 'false',
    // The image's git (2.39, Debian's CVE-2024-32004 backport) checks a local clone's source in upload-pack against protected config
    // files only, not the command scope above (seen in the container): the same two names in a global file of MAGI's own.
    GIT_CONFIG_GLOBAL: safeConfigFile(real),
  }
}

const safeFiles = new Map<string, string>()
/** A private file (in a 700 temp folder of MAGI's) holding safe.directory for exactly `real` and its `.git`; made once per path. */
function safeConfigFile(real: string): string {
  const known = safeFiles.get(real)
  if (known && existsSync(known)) return known
  const file = join(mkdtempSync(join(tmpdir(), 'magi-project-git-')), 'gitconfig')
  // Quoted as git config values: a backslash or a quote in the path stays literal.
  const q = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`
  writeFileSync(file, `[safe]\n\tdirectory = ${q(real)}\n\tdirectory = ${q(`${real}/.git`)}\n`, { mode: 0o600 })
  safeFiles.set(real, file)
  return file
}
const gitOk = (repo: string, ...args: string[]) => {
  try {
    git(repo, ...args)
    return true
  } catch {
    return false
  }
}

/** MAGI's own copy of the Project for one Conversation: a bare clone only `magi` opens (spec 2026-12-02-docker-runtime §2). */
export const mirrorOf = (dataDir: string, convId: string) => join(dataDir, 'work', convId, 'mirror')
/** Where a Magus leaves its bundle for MAGI (out) and where MAGI leaves bundles for it (in), next to the mirror. */
export const handOf = (mirrorDir: string, id: MagusId) => ({ out: join(dirname(mirrorDir), `out-${id}`), in: join(dirname(mirrorDir), `in-${id}`) })
/** Where MAGI copies a file from the shared host folder that the user approved for one Magus (spec §7, runtime/outsideFile.ts). */
export const inboxOf = (dataDir: string, convId: string, id: MagusId) => join(dataDir, 'work', convId, `inbox-${id}`)

/**
 * Where a Conversation's base came from (spec 2026-12-04-plain-folder-projects ruling 2): `git` (the Project's own repository) or
 * `folder` (a snapshot in MAGI's store), decided once when its mirror was made and written to `<dataDir>/work/<conv>/source`.
 * A Conversation made before that file existed is `git`.
 */
export const sourceFileOf = (dataDir: string, convId: string) => join(dataDir, 'work', convId, 'source')
export function sourceOf(dataDir: string, convId: string): ProjectKind {
  try {
    return readFileSync(sourceFileOf(dataDir, convId), 'utf8').trim() === 'folder' ? 'folder' : 'git'
  } catch {
    return 'git'
  }
}

/** What a plain-folder Conversation's snapshot left out (rulings 5, 7), for its start notice; null for a git Conversation. */
export interface FolderNotice {
  /** Paths matching the credential deny list (runtime/outsideFile.ts DENIED). */
  credentials: string[]
  /** Sub-folders with their own `.git`. */
  nested: string[]
}
const noticeFileOf = (dataDir: string, convId: string) => join(dataDir, 'work', convId, 'folder-notice.json')
export function folderNoticeOf(dataDir: string, convId: string): FolderNotice | null {
  try {
    const n = JSON.parse(readFileSync(noticeFileOf(dataDir, convId), 'utf8')) as FolderNotice
    return { credentials: n.credentials ?? [], nested: n.nested ?? [] }
  } catch {
    return null
  }
}

/**
 * A plain-folder Conversation's merged changes and Apply state, read from the store and its mirror only (P18: no Versions, no open
 * Conversation, so a read never stops another Conversation's agents). Null for a git Conversation or one never opened.
 */
export async function folderStateOf(dataDir: string, convId: string, store: string): Promise<FolderState | null> {
  if (sourceOf(dataDir, convId) !== 'folder' || !existsSync(mirrorOf(dataDir, convId))) return null
  const base = execFileSync('git', ['-C', mirrorOf(dataDir, convId), 'rev-parse', '--verify', '-q', 'HEAD^{commit}'], { encoding: 'utf8' }).trim()
  return folderState(store, base, `magi/${convId}`, convId)
}

/** The repository the Conversation's merged version and services live in: MAGI's store for a plain folder, else the Project. */
export const repoOf = (dataDir: string, convId: string, projectDir: string, store: string) => (sourceOf(dataDir, convId) === 'folder' ? store : projectDir)

/** A tiny repo with a known bug, used until real Projects arrive (ticket 16). */
function createSample(repo: string) {
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore', env: projectGitEnv(repo) })
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'sample', version: '0.0.0', type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n')
  writeFileSync(join(repo, 'add.js'), 'export const add = (a, b) => a - b\n')
  writeFileSync(
    join(repo, 'add.test.js'),
    "import { test } from 'node:test'\nimport assert from 'node:assert'\nimport { add } from './add.js'\n\ntest('add', () => assert.equal(add(2, 3), 5))\n",
  )
  writeFileSync(join(repo, 'README.md'), '# sample\n\nA tiny repo for MAGI. `add` has a bug.\n')
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('-c', 'user.name=magi', '-c', 'user.email=magi@example.invalid', 'commit', '-q', '-m', 'sample repo')
}

/**
 * One clone and one config folder per Magus per Conversation, under <dataDir>/work/<convId>/ (tickets 03, 08; spec 2026-12-02 §2):
 * - `mirror`: MAGI's bare clone of the Project (700). MAGI runs git only here and in the Project. A Project folder with no `.git`
 *   (S-07) is cloned from a snapshot in MAGI's store (`folder.store`, runtime/folderStore.ts) instead; `source` records which.
 * - `wt-<id>`: the Magus's own clone of the mirror, on branch `magus/<id>-<conv>`, with no remote and no object shared with any other
 *   repository (no worktree, no hardlink): the Magus never reaches the Project, the mirror or another clone.
 * - `out-<id>` (locked for the Magus: it adds its bundle, never replaces MAGI's files) and `in-<id>` (read-only for it): commits move
 *   between the clones and the mirror only as bundle files there (runtime/versions.ts).
 * - `inbox-<id>` (read-only for it, 2750 g-<id>): the files from the shared host folder the user approved for that Magus.
 * In Docker (`own`): the Conversation's folder only lets a Magus pass through (711: no listing), each new clone is its Magus's
 * (own.magusDir) and each config folder is locked for it (own.lockedDir); no Magus reaches another's.
 */
export async function prepareWorkspace(
  projectDir: string,
  dataDir: string,
  convId: string,
  own: Ownership,
  folder: { store?: string; limits?: FolderLimits } = {},
): Promise<Workspace> {
  if (!existsSync(projectDir)) createSample(projectDir)
  const base = join(dataDir, 'work', convId)
  mkdirSync(base, { recursive: true })
  chmodSync(base, 0o711)
  const mirror = mirrorOf(dataDir, convId)
  if (!existsSync(mirror)) {
    // Made aside and renamed: a crash never leaves a half mirror that a later open would take as done.
    const tmp = `${mirror}.tmp`
    rmSync(tmp, { recursive: true, force: true })
    // S-07: a folder with no `.git` is cloned from a fresh snapshot in MAGI's store; the folder itself is never written.
    const kind = projectKind(projectDir)
    if (kind === 'folder') {
      if (!folder.store) throw new Error(`the Project folder ${projectDir} has no .git and MAGI has no store for it`)
      // Only this snapshot's history reaches the mirror (review m3): never the Apply backups or other Conversations' merges.
      const snap = await snapshotAndClone({ folder: projectDir, store: folder.store, ...folder.limits, message: `MAGI: the folder at the start of Conversation ${convId}`, dest: tmp })
      // The base is exactly this Conversation's snapshot.
      git(tmp, 'update-ref', 'refs/heads/folder', snap.sha)
      writeFileSync(noticeFileOf(dataDir, convId), JSON.stringify({ credentials: snap.credentials, nested: snap.nested }) + '\n', { mode: 0o600 })
    } else {
      rmSync(noticeFileOf(dataDir, convId), { force: true })
      execFileSync('git', ['clone', '-q', '--bare', '--no-hardlinks', projectDir, tmp], { stdio: 'ignore', env: projectGitEnv(projectDir) })
    }
    chmodSync(tmp, 0o700)
    // The source is written before the mirror appears: a mirror never exists without its source.
    writeFileSync(sourceFileOf(dataDir, convId), `${kind}\n`, { mode: 0o600 })
    renameSync(tmp, mirror)
  }
  const ws = {} as Workspace
  for (const id of IDS) {
    const cwd = join(base, `wt-${id}`)
    const configDir = join(base, `cfg-${id}`)
    // Made by MAGI and handed to its Magus once, before the Magus can reach it: git runs as `magi` here only on this fresh tree,
    // which holds nothing of the Magus yet. Later the Magus owns files and folders there that MAGI must not walk (review I1), and
    // every git command in it runs as the Magus (runtime/versions.ts). What MAGI writes there later keeps the group by itself
    // (setgid folders, umask 007).
    if (!existsSync(cwd)) {
      const branch = `magus/${id}-${convId}`
      if (!gitOk(mirror, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`)) git(mirror, 'branch', branch, 'HEAD')
      const tmp = `${cwd}.tmp`
      rmSync(tmp, { recursive: true, force: true })
      execFileSync('git', ['clone', '-q', '--no-hardlinks', '-b', branch, mirror, tmp], { stdio: 'ignore' })
      git(tmp, 'remote', 'remove', 'origin')
      renameSync(tmp, cwd)
      own.magusDir(id, cwd)
    }
    mkdirSync(configDir, { recursive: true })
    own.lockedDir(id, configDir)
    const hand = handOf(mirror, id)
    mkdirSync(hand.out, { recursive: true })
    own.lockedDir(id, hand.out)
    mkdirSync(hand.in, { recursive: true })
    own.readOnlyDir(id, hand.in)
    const inbox = inboxOf(dataDir, convId, id)
    mkdirSync(inbox, { recursive: true })
    own.readOnlyDir(id, inbox)
    // The native files (instructions, settings with the deny rules) are written at every Magus start by agents/files.ts.
    ws[id] = { cwd, configDir }
  }
  return ws
}

const BY_FD = existsSync('/proc/self/fd')
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code

/**
 * Removes a tree as MAGI without ever following a link (Task 10 review I1), and returns the paths it could not remove (innermost
 * only; empty = all gone). Same rules as owner.ts apply: a folder is opened with O_DIRECTORY|O_NOFOLLOW and its entries are listed,
 * opened, unlinked and removed through that folder's own descriptor (`/proc/self/fd/<fd>/<name>`, Node has no openat/unlinkat),
 * never by re-resolving its path. A link (to a folder or a file), even one swapped in by a live Magus mid-walk, fails the open and
 * is unlinked itself: its target is never touched. A folder MAGI cannot read can only go when empty. Where /proc/self/fd is missing
 * (macOS, development only) the walk goes by path.
 */
export function removeTree(path: string): string[] {
  const left: string[] = []
  const rmdirOk = (at: string, p: string) => {
    try {
      rmdirSync(at)
      return true
    } catch (e) {
      if (codeOf(e) === 'ENOENT') return true
      left.push(p)
      return false
    }
  }
  // `at`: how the entry is reached (through its parent's descriptor in Linux); `p`: its path, for the report only.
  const remove = (at: string, p: string): boolean => {
    let fd: number
    try {
      fd = openSync(at, DIR_FLAGS)
    } catch (e) {
      const code = codeOf(e)
      if (code === 'ENOENT') return true
      if (code === 'ENOTDIR' || code === 'ELOOP') {
        // A file or a link: the entry itself goes (unlink never follows the last name).
        try {
          unlinkSync(at)
          return true
        } catch (u) {
          if (codeOf(u) === 'ENOENT') return true
          // A folder swapped in meanwhile: removed only if empty, never walked by path.
          return rmdirOk(at, p)
        }
      }
      return rmdirOk(at, p) // a folder MAGI cannot read (EACCES): only an empty one goes
    }
    let ok = true
    try {
      let names: string[] = []
      try {
        names = readdirSync(BY_FD ? `/proc/self/fd/${fd}` : at)
      } catch {
        names = []
      }
      for (const n of names) if (!remove(BY_FD ? `/proc/self/fd/${fd}/${n}` : join(at, n), join(p, n))) ok = false
    } finally {
      closeSync(fd)
    }
    return ok && rmdirOk(at, p)
  }
  remove(path, path)
  return left
}

/** A Magus's own folders in a Conversation's work folder: what only that Magus may have filled. */
const magusPaths = (base: string, id: MagusId) => [`wt-${id}`, `cfg-${id}`, `out-${id}`].map((n) => join(base, n)).filter((p) => existsSync(p))

/**
 * Removes a Conversation's work folder (spec decision 12, Task 10 review I1, ruling 15): the mirror, the clones, config folders,
 * hand-over folders and inboxes. The Conversation's own agents are stopped (and reaped) first by Hub.deleteConversation; the same
 * Magus users may still run in another open Conversation, and they are not stopped.
 * 1. `clearAs`, run as each Magus, empties that Magus's own folders (wt, cfg, out) with that Magus's rights only: a folder it locked
 *    with its personal group or mode 700 is its own, so it can remove it; it can touch nothing it could not already touch.
 * 2. MAGI removes the rest with removeTree (no link is ever followed, whatever a live Magus swaps in meanwhile).
 * Something still there (a live Magus refilled its clone in between) gets one more round of 1 and 2; then the delete fails with the
 * paths left (Hub.deleteConversation keeps the Conversation and its rows, so it can be tried again). Never a loop.
 */
export async function removeWorkspace(dataDir: string, convId: string, clearAs?: (id: MagusId, paths: string[]) => Promise<void>): Promise<void> {
  if (!/^[A-Za-z0-9_-]+$/.test(convId)) throw new Error(`workspace: not a Conversation id: ${JSON.stringify(convId)}`)
  const base = join(dataDir, 'work', convId)
  if (!existsSync(base)) return
  // Pass-through for the Magi again (prepareWorkspace sets it at each open): MAGI's start strips other-bits under /data
  // (docker/entrypoint.sh), so a Conversation not opened since is 710 and no Magus could reach its own folders to clear them.
  if (clearAs) chmodSync(base, 0o711)
  const notes: string[] = []
  let left: string[] = []
  for (let round = 0; round < 2; round++) {
    if (clearAs)
      for (const id of IDS) {
        const paths = magusPaths(base, id)
        if (paths.length) await clearAs(id, paths).catch((e: unknown) => void notes.push(`${id}: ${e instanceof Error ? e.message : String(e)}`))
      }
    left = removeTree(base)
    if (!left.length || !clearAs) break
  }
  if (left.length)
    throw new Error(
      `the work folder could not be removed (${left.length} path${left.length > 1 ? 's' : ''} left: ${left.slice(0, 3).map((p) => p.slice(base.length + 1)).join(', ')}${left.length > 3 ? ', …' : ''})${notes.length ? `; ${notes.join('; ')}` : ''}; the Conversation is partly removed: delete it again`,
    )
}

/** How long one Magus's clear may run (S-65): a clone with node_modules holds hundreds of thousands of entries. */
export const CLEAR_TIMEOUT_MS = 600_000

/**
 * The container's `clearAs` for removeWorkspace: as the Magus, through the launcher's one git (a command-line shell alias, as for the
 * stale index.lock, runtime/versions.ts), in each of its folders: `chmod -R u+rwX` (its own entries only) then `find -mindepth 1
 * -delete` (find never follows a link). It runs with that Magus's rights alone, so it removes only what that Magus could already
 * remove. Held outside any reap of that Magus. git starts in the Conversation's folder (711, magi's), never in a Magus's folder.
 */
export function magusClearer(launcher: GatedLauncher, gitCmd: string): (id: MagusId, paths: string[]) => Promise<void> {
  return (id, paths) => {
    const s = launcher.wrap(id, {
      cmd: gitCmd,
      args: [
        '-C', dirname(paths[0]!),
        '-c', 'alias.magi-clear=!f() { for p in "$@"; do chmod -R u+rwX -- "$p" 2>/dev/null; find "$p" -mindepth 1 -delete 2>/dev/null; done; true; }; f',
        'magi-clear', ...paths,
      ],
      env: { PATH: '/usr/bin:/bin' },
    })
    return launcher.hold(id, () => new Promise<void>((resolve, reject) => execFile(s.cmd, s.args, { env: s.env, timeout: CLEAR_TIMEOUT_MS }, (err, _out, stderr) =>
          err ? reject(new Error(`clear ${id}'s work files: exit ${err.code ?? err.signal ?? '?'}: ${String(stderr).trim().slice(-300) || err.message}`)) : resolve(),
        ),
      ),
    )
  }
}

/** A saved agent session id as MAGI stores it: a plain name, never a pattern or an option (S-63). */
const sessionIdOk = (id: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(id) && !id.includes('..')

/**
 * Removes one session's transcript files from a Magus's config folder (S-63: Claude's `projects/<cwd>/<id>.jsonl`, Codex's
 * `sessions/…/rollout-…-<id>.jsonl`, Gemini's chats): every entry whose name holds the session id, as MAGI (tests, the Mac). The
 * walk never follows a link; a link so named is removed as a link.
 */
export function removeTranscript(cfgDir: string, sessionId: string): void {
  if (!sessionIdOk(sessionId)) throw new Error(`not a session id: ${JSON.stringify(sessionId)}`)
  const walk = (dir: string, depth: number) => {
    if (depth > 32) return
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const n of names) {
      const p = join(dir, n)
      const st = lstatSync(p)
      if (n.includes(sessionId)) {
        if (st.isDirectory()) removeTree(p)
        else unlinkSync(p)
      } else if (st.isDirectory()) walk(p, depth + 1)
    }
  }
  walk(cfgDir, 0)
}

/**
 * The container's removeTranscript (S-63): as the Magus, through the launcher's one git (a command-line shell alias, as magusClearer),
 * `find <cfg> -mindepth 1 -name '*<id>*' -prune -exec rm -rf -- {} +`: a matching folder goes whole (I-2: `-delete` cannot remove a
 * non-empty one, e.g. Claude's file-history/<id>/, and every retry failed the same way), as MAGI's removeTranscript does; neither find
 * nor rm follows a link (a link so named goes as a link). Held outside any reap of that Magus.
 */
export function magusTranscriptRemover(launcher: GatedLauncher, gitCmd: string): (id: MagusId, cfgDir: string, sessionId: string) => Promise<void> {
  return async (id, cfgDir, sessionId) => {
    if (!sessionIdOk(sessionId)) throw new Error(`not a session id: ${JSON.stringify(sessionId)}`)
    const s = launcher.wrap(id, {
      cmd: gitCmd,
      args: ['-C', dirname(cfgDir), '-c', 'alias.magi-forget=!f() { find "$1" -mindepth 1 -name "*$2*" -prune -exec rm -rf -- {} +; }; f', 'magi-forget', cfgDir, sessionId],
      env: { PATH: '/usr/bin:/bin' },
    })
    await launcher.hold(id, () => new Promise<void>((resolve, reject) => execFile(s.cmd, s.args, { env: s.env, timeout: CLEAR_TIMEOUT_MS }, (err, _out, stderr) =>
          err ? reject(new Error(`remove ${id}'s transcript: exit ${err.code ?? err.signal ?? '?'}: ${String(stderr).trim().slice(-300) || err.message}`)) : resolve(),
        ),
      ),
    )
  }
}
