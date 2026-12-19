import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, constants, createReadStream, createWriteStream, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { gitSafeEnv, type GatedLauncher } from '../agents/launch.js'
import type { MagusId } from '../agents/types.js'
import { applyToFolder, type ApplyResult, folderState, type FolderState } from './folderStore.js'
import { IDS } from './roles.js'
import { handOf, projectGitEnv, type Workspace } from './workspace.js'

const run = promisify(execFile)

/**
 * Each Magus's versions and the Conversation's merged version (spec 2026-11-16-one-merged-version).
 * Git is one implementation; Projects without git get a file-system one (ticket 16 addendum, user 2026-11-16).
 */
export interface Versions {
  /** The clone's HEAD commit. */
  head(id: MagusId): Promise<string>
  /** Commits every change in the clone (untracked included, .gitignore respected); returns HEAD. */
  snapshot(id: MagusId, message: string): Promise<string>
  /** HEAD's tree differs from `since`'s tree. */
  changed(id: MagusId, since: string): Promise<boolean>
  /** The changes from `since` to HEAD. */
  diff(id: MagusId, since: string): Promise<string>
  /** The merged version's commit, or null before the first one. */
  published(): Promise<string | null>
  /**
   * The Conversation's last published version (update 2026-12-11): the merged version's commit, else the Project's head as this
   * Conversation took it (the base every clone started from; for a plain folder, MAGI's snapshot of it). A copy whose tree differs from
   * it holds unpublished work, whatever turn made it. Null when it cannot be read.
   */
  lastPublished(): Promise<string | null>
  /** Creates or moves the merged version to `sha`. */
  publish(sha: string): Promise<void>
  /** `sha` is HEAD or one of its ancestors. */
  contains(id: MagusId, sha: string): Promise<boolean>
  /**
   * Commits pending work, tags the current HEAD as `tag`, then moves the Magus's branch to `sha` (update 2026-12-11: without losing
   * unpublished work). The copy's unpublished work is what it holds beyond the head the last publish took into account (`consider`),
   * else beyond where it and `sha` part. None: `reset`. Some, applied cleanly on top of `sha` as one commit: `replayed`. Some that does
   * not apply cleanly: the copy stays at its old head, `kept`.
   */
  rebase(id: MagusId, sha: string, tag: string, message: string): Promise<RebaseResult>
  /**
   * Records, per Magus, the head whose work a publish just took into account (its version, or a copy with nothing to add), so a later
   * rebase never brings that work back (update 2026-12-11). Kept by MAGI across restarts.
   */
  consider(heads: Partial<Record<MagusId, string>>): Promise<void>
  /** Any of these paths is outside the safe version (ignored), so a change to it cannot be rolled back (spec 2026-11-17-auto-mode). */
  ignored(id: MagusId, paths: string[]): Promise<boolean>
  /**
   * Brings the `from` Magi's branches (their HEADs) into `to`'s clone, under their own names (`magus/<from>-<conv>`), so `to` can read
   * their commits with `git show` (spec 2026-12-02-docker-runtime §2: MAGI fetches the others' versions into the Magus's clone).
   */
  share(to: MagusId, from: MagusId[]): Promise<void>
  /**
   * The Conversation's merged version as the Project has it now (R1): whether `magi/<conv>` exists, and the top-level folders (with a
   * trailing slash) and files it changes from the Project's base (where every clone started).
   */
  merged(): Promise<{ exists: boolean; top: string[] }>
  /**
   * Only for a plain-folder Conversation (S-07; `projectDir` is then MAGI's store): the merged version's changes from the base and
   * whether they were applied, and Apply to folder (runtime/folderStore.ts applyToFolder). Apply runs in the same queue as publish.
   */
  folder?: {
    changes(): Promise<FolderState>
    apply(sha: string): Promise<ApplyResult>
  }
}

export const branchOf = (convId: string) => `magi/${convId}`

/** What a rebase did with the copy's unpublished work (Versions.rebase). */
export type RebaseResult = 'reset' | 'replayed' | 'kept'


const IDENTITY = ['-c', 'user.name=magi', '-c', 'user.email=magi@example.invalid']
/** MAGI's own commits and tags never wait on a signing prompt; a stuck git call fails instead of hanging the turn. */
const NO_SIGN = ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgSign=false']
const TIMEOUT_MS = 60_000
const MAX_BUFFER = 64 * 1024 * 1024
/** Only a full commit id ever reaches git as a revision: nothing that git could read as an option. */
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const commitId = (sha: string) => {
  if (!SHA.test(sha)) throw new Error(`not a commit id: ${JSON.stringify(sha.slice(0, 80))}`)
  return sha
}

/** The largest bundle MAGI copies from a Magus's outbox (S-47): a bigger one is refused, so a Magus cannot fill MAGI's disk. */
export const MAX_BUNDLE = 2 * 1024 * 1024 * 1024

/**
 * Clears a name in a folder a Magus can write (its outbox or inbox) before MAGI writes there: a file or link is removed; a folder the
 * Magus planted is moved aside (S-47: never a recursive rm on a Magus-writable path, and rmSync would throw EISDIR on every collect).
 */
function clearName(p: string) {
  let st
  try {
    st = lstatSync(p)
  } catch {
    return
  }
  if (st.isDirectory()) renameSync(p, `${p}.moved-${Date.now()}-${randomBytes(6).toString('hex')}`)
  else rmSync(p, { force: true })
}

/**
 * Copies a bundle a Magus left in its outbox to `dst` (MAGI's own), then removes it. Opened without following a link and read through
 * that descriptor: only a plain file the Magus wrote itself (one link, not a hardlink to someone else's file) and at most `cap` bytes
 * is taken; a FIFO cannot block MAGI (O_NONBLOCK).
 */
export async function takeBundle(src: string, dst: string, cap = MAX_BUNDLE) {
  let fd: number
  try {
    fd = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (err) {
    clearName(src)
    const code = (err as NodeJS.ErrnoException).code
    throw new Error(code === 'ELOOP' ? `hand-over: ${src} is not a plain file` : `hand-over: cannot open ${src} (${code})`)
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.nlink !== 1) throw new Error(`hand-over: ${src} is not a plain file`)
    if (st.size > cap) throw new Error(`hand-over: ${src} is too large (${st.size} bytes, at most ${cap})`)
    rmSync(dst, { force: true })
    // Review part 1 Minor 2: only the bytes checked against the cap; the Magus owns the file and may keep appending meanwhile.
    if (st.size === 0) writeFileSync(dst, '', { mode: 0o600, flag: 'wx' })
    else await pipeline(createReadStream(src, { fd, autoClose: false, start: 0, end: st.size - 1 }), createWriteStream(dst, { mode: 0o600, flags: 'wx' }))
  } finally {
    closeSync(fd)
    clearName(src)
  }
}

/** The uid of a local user, from /etc/passwd; null when there is no such user (tests, the Mac). */
function uidOf(user: string): number | null {
  try {
    for (const line of readFileSync('/etc/passwd', 'utf8').split('\n')) {
      const [name, , uid] = line.split(':')
      if (name === user && /^\d+$/.test(uid ?? '')) return Number(uid)
    }
  } catch {
    // no passwd file
  }
  return null
}

/**
 * A git of the Magus user may hold a lock made at `lockMtimeMs`: a process of that user named git* runs (Linux: /proc), or, where
 * processes cannot be seen by user, the lock is younger than any git MAGI runs.
 */
function gitRunningAs(id: MagusId, lockMtimeMs: number): boolean {
  const uid = uidOf(id)
  if (uid === null || !existsSync('/proc/self/status')) return Date.now() - lockMtimeMs < 2 * TIMEOUT_MS
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8')
      const name = /^Name:\s*(\S+)/m.exec(status)?.[1] ?? ''
      const ruid = Number(/^Uid:\s*(\d+)/m.exec(status)?.[1])
      if (ruid === uid && name.startsWith('git')) return true
    } catch {
      // gone meanwhile
    }
  }
  return false
}

/**
 * The git Versions over separate clones (spec 2026-12-02-docker-runtime §2, §6).
 * - **`magi` never runs git inside a clone.** A clone's `.git/config`, hooks and `.gitattributes` filters are its Magus's to write; git
 *   run there as `magi` would run the Magus's code with MAGI's rights. Every git command in a clone runs as that Magus through the
 *   launcher (`git -C <its clone>`, PATH and safe.directory for that clone only: no key, no MAGI variable).
 * - `magi` runs git only in the mirror (`mirrorDir`, its own bare clone) and in the Project (the push of `magi/<conv>`).
 * - Commits move as bundles (plain data): clone → mirror, the Magus writes a bundle into its outbox and MAGI fetches a copy of it in the
 *   mirror; mirror → clone, MAGI writes a bundle into the Magus's inbox and the Magus fetches it.
 * `gitCmd` is the git the launcher runs as a Magus: `/usr/bin/git` in the container (the one path magi-launch allows besides the agents).
 * `folder` (S-07): the user's plain folder, for a Conversation whose `projectDir` is MAGI's store; adds `folder` (changes, Apply).
 */
/** S-15, review part 1 Minor 8: what could fake a line or reorder text in a prompt (C0/C1 controls, format/bidi, U+2028/U+2029). */
const UNSAFE_IN_PROMPT = /[\p{Cc}\p{Cf}\u2028\u2029]/u
/** A name as one line of a prompt: unchanged, or JSON-quoted with every such character escaped (JSON leaves C1, U+2028/9 and bidi raw). */
function promptName(name: string): string {
  if (!UNSAFE_IN_PROMPT.test(name)) return name
  return JSON.stringify(name).replace(new RegExp(UNSAFE_IN_PROMPT.source, 'gu'), (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** I-3: the ref-lock walk's caps (entries read, folder depth below refs). */
const LOCK_WALK_ENTRIES = 10_000
const LOCK_WALK_DEPTH = 8
/**
 * I-3: `refs` (the Magus's rev-parse answer) resolved, when it is a real folder (not a link) inside the clone's own real `.git` folder
 * (itself a real folder, not a link or a gitfile); else null. MAGI resolves `.git` from the clone path it made, never from the Magus.
 */
function refsInside(cwd: string, refs: string): string | null {
  try {
    const dotGit = join(cwd, '.git')
    if (!lstatSync(dotGit).isDirectory() || !lstatSync(refs).isDirectory()) return null
    const root = realpathSync(dotGit)
    const real = realpathSync(refs)
    return real === root || real.startsWith(root + sep) ? real : null
  } catch {
    return null
  }
}

/** A folder opened without following a link as its last part (O_NOFOLLOW; 0 where the platform lacks the flag). */
const OPEN_DIR_NOFOLLOW = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0)
const PROC_FD = existsSync('/proc/self/fd')

/**
 * The entries of `dir`, read from the folder MAGI opened (mini-wave N-1): a link put in its place before the open is refused
 * (O_NOFOLLOW), and one put there after it is never read. On Linux the entries come from the open descriptor itself
 * (/proc/self/fd); elsewhere the path is read and must still be the opened folder (same device and inode, and the same real
 * path, so a parent swapped for a link is refused too). Null when refused.
 */
function readDirNoFollow(dir: string) {
  let fd: number
  try {
    fd = openSync(dir, OPEN_DIR_NOFOLLOW)
  } catch {
    return null
  }
  try {
    const st = fstatSync(fd)
    if (!st.isDirectory()) return null
    if (PROC_FD) return readdirSync(`/proc/self/fd/${fd}`, { withFileTypes: true })
    const names = readdirSync(dir, { withFileTypes: true })
    const now = lstatSync(dir)
    return now.dev === st.dev && now.ino === st.ino && realpathSync(dir) === dir ? names : null
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

/**
 * I-3: the `.lock` files under `top` (a real folder inside the clone's `.git`, as refsInside resolved it), walked without
 * following links and capped. `beforeRead` is for tests only: called with each folder just before it is opened.
 */
export function walkLocks(top: string, onLock: (path: string) => void, beforeRead?: (dir: string) => void): void {
  let budget = LOCK_WALK_ENTRIES
  const walk = (dir: string, depth: number) => {
    if (depth > LOCK_WALK_DEPTH || budget <= 0) return
    try {
      beforeRead?.(dir)
    } catch {
      return
    }
    const names = readDirNoFollow(dir)
    if (!names) return
    for (const n of names) {
      if (--budget < 0) return
      if (n.isDirectory()) walk(join(dir, n.name), depth + 1)
      else if (n.isFile() && n.name.endsWith('.lock')) onLock(join(dir, n.name))
    }
  }
  walk(top, 0)
}

export function gitVersions(projectDir: string, ws: Workspace, convId: string, mirrorDir: string, launcher: GatedLauncher, gitCmd = 'git', folder?: string): Versions {
  /** Git as `magi`, only in the mirror or the Project. */
  // On the Project only: safe.directory for exactly it (final review I2, runtime/workspace.ts projectGitEnv).
  const magi = async (repo: 'mirror' | 'project', ...args: string[]) =>
    (
      await run('git', [...NO_SIGN, '-C', repo === 'mirror' ? mirrorDir : projectDir, ...args], {
        maxBuffer: MAX_BUFFER,
        timeout: TIMEOUT_MS,
        ...(repo === 'project' ? { env: projectGitEnv(projectDir) } : {}),
      })
    ).stdout.trim()
  const magiOk = async (repo: 'mirror' | 'project', ...args: string[]) => {
    try {
      await magi(repo, ...args)
      return true
    } catch {
      return false
    }
  }
  /** Git as the Magus `id`, always in its own clone. */
  const magus = async (id: MagusId, ...args: string[]) => {
    const cwd = ws[id].cwd
    const s = launcher.wrap(id, { cmd: gitCmd, args: [...NO_SIGN, '-C', cwd, ...args], env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...gitSafeEnv(cwd) } })
    // Never during a reap of this Magus (review I1): the reap would kill this git mid-write.
    return launcher.hold(id, async () => (await run(s.cmd, s.args, { env: s.env, maxBuffer: MAX_BUFFER, timeout: TIMEOUT_MS })).stdout.trim())
  }
  /**
   * A git killed mid-write (a reap of the agent's own git, a timeout) leaves `index.lock` (or a ref's `.lock`), and every later
   * add/commit/reset of that Magus fails. They are removed only when no git of that Magus can hold them: none of MAGI's own (the gate),
   * none of the Magus user's processes named git (Linux, /proc), or, where that cannot be seen, the newest lock is older than any git
   * MAGI runs. S-51: the paths are the ones git resolves (`rev-parse --git-path`, a `.git` file included), the same the alias removes.
   * Removed by git as the Magus in its own clone (a command-line alias), never by MAGI: the clone is the Magus's to change.
   */
  async function clearStaleLock(id: MagusId) {
    const cwd = ws[id].cwd
    let paths: string[]
    try {
      paths = (await magus(id, 'rev-parse', '--git-path', 'index.lock', '--git-path', 'refs')).split('\n')
    } catch {
      return
    }
    const abs = (p: string) => (isAbsolute(p) ? p : join(cwd, p))
    let newest = -1
    const seen = (p: string) => {
      try {
        const st = lstatSync(p)
        if (st.isFile()) newest = Math.max(newest, st.mtimeMs)
      } catch {
        // none
      }
    }
    seen(abs(paths[0] ?? '.git/index.lock'))
    // Ref locks: walked by MAGI without following links (only a read; the removal is the Magus's). I-3: the path comes from the Magus's
    // own rev-parse (a gitfile, commondir or a link can point anywhere MAGI reads), so MAGI walks it only when it resolves inside the
    // clone's own `.git` folder as MAGI sees it (a real folder, not a link), and the walk is capped. Otherwise only index.lock counts.
    const refsTop = refsInside(cwd, abs(paths[1] ?? '.git/refs'))
    if (refsTop) walkLocks(refsTop, seen)
    if (newest < 0) return
    if (launcher.inFlight(id) > 0 || gitRunningAs(id, newest)) return
    await magus(
      id,
      '-c',
      'alias.magi-unlock=!rm -f -- "$(git rev-parse --git-path index.lock)" && find "$(git rev-parse --git-path refs)" -name "*.lock" -type f -exec rm -f -- {} +',
      'magi-unlock',
    )
  }
  /** Exit code 0 → true, 1 → false; anything else throws. */
  const magusCheck = async (id: MagusId, ...args: string[]) => {
    try {
      await magus(id, ...args)
      return true
    } catch (err) {
      if ((err as { code?: number }).code === 1) return false
      throw err
    }
  }
  const has = (id: MagusId, sha: string) => magus(id, 'rev-parse', '--verify', '-q', `${commitId(sha)}^{commit}`).then(() => true, () => false)
  const branch = branchOf(convId)
  const magusBranch = (id: MagusId) => `refs/heads/magus/${id}-${convId}`
  const incoming = join(mirrorDir, 'magi-incoming.bundle')
  /** Update 2026-12-11: per Magus, the head the last publish took into account; MAGI's own file in its own mirror. */
  const consideredFile = join(mirrorDir, 'magi-considered.json')
  const considered = (): Partial<Record<MagusId, string>> => {
    try {
      const j = JSON.parse(readFileSync(consideredFile, 'utf8'))
      return Object.fromEntries(IDS.filter((id) => typeof j?.[id] === 'string' && SHA.test(j[id])).map((id) => [id, j[id]]))
    } catch {
      return {}
    }
  }

  /** The HEAD last collected per Magus (S-48): a share or a toMirror collects a Magus again only when its HEAD moved. */
  const collected = new Map<MagusId, string>()
  /** The Magus's HEAD into the mirror, as its branch there. */
  async function collect(id: MagusId) {
    const head = await magus(id, 'rev-parse', 'HEAD')
    if (collected.get(id) === head) return
    const file = join(handOf(mirrorDir, id).out, 'share.bundle')
    clearName(file)
    await magus(id, 'bundle', 'create', file, 'HEAD')
    await takeBundle(file, incoming)
    try {
      await magi('mirror', 'fetch', '-q', '--no-tags', '--no-write-fetch-head', incoming, `+HEAD:${magusBranch(id)}`)
    } finally {
      rmSync(incoming, { force: true })
    }
    collected.set(id, head)
  }
  /** Mirror refs into `to`'s clone: each pair is [ref in the mirror, ref in the clone]. */
  async function deliver(to: MagusId, pairs: Array<[string, string]>) {
    const file = join(handOf(mirrorDir, to).in, 'share.bundle')
    clearName(file)
    await magi('mirror', 'bundle', 'create', file, ...pairs.map(([src]) => src))
    try {
      await magus(to, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', file, ...pairs.map(([src, dst]) => `+${src}:${dst}`))
    } finally {
      clearName(file)
    }
  }
  /** `sha` in the mirror: if it is not there yet, every Magus's HEAD is collected (a Magus that cannot bundle is skipped). */
  async function toMirror(sha: string) {
    const rev = `${commitId(sha)}^{commit}`
    if (await magiOk('mirror', 'rev-parse', '--verify', '-q', rev)) return
    for (const id of IDS) await collect(id).catch(() => {})
    if (!(await magiOk('mirror', 'rev-parse', '--verify', '-q', rev))) throw new Error(`commit ${sha} is in no Magus's clone`)
  }
  // One hand-over at a time: the bundle files have fixed names per Magus.
  let chain: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn, fn)
    chain = p.catch(() => {})
    return p
  }

  const v: Versions = {
    head: (id) => magus(id, 'rev-parse', 'HEAD'),
    async snapshot(id, message) {
      await clearStaleLock(id)
      await magus(id, 'add', '-A')
      if (!(await magusCheck(id, 'diff', '--cached', '--quiet'))) await magus(id, ...IDENTITY, 'commit', '-q', '--no-verify', '-m', message)
      return v.head(id)
    },
    async changed(id, since) {
      return !(await magusCheck(id, 'diff', '--quiet', commitId(since), 'HEAD'))
    },
    // S-16: non-ASCII paths unquoted in the headers, so the file lists name them as they are.
    diff: (id, since) => magus(id, '-c', 'core.quotePath=false', 'diff', commitId(since), 'HEAD'),
    async published() {
      return (await magiOk('mirror', 'rev-parse', '--verify', '-q', `refs/heads/${branch}`)) ? magi('mirror', 'rev-parse', `refs/heads/${branch}`) : null
    },
    async lastPublished() {
      return (await v.published()) ?? (await magi('mirror', 'rev-parse', '--verify', '-q', 'HEAD^{commit}').catch(() => null))
    },
    publish: (sha) =>
      serial(async () => {
        await toMirror(sha)
        // The Project is written only here, by MAGI: the commit fetched from the mirror, then that one branch moved to it. update-ref,
        // not a push: a push is refused while the user has magi/<conv> checked out to try it (review I2).
        await magi('mirror', 'update-ref', 'refs/magi/publish', sha)
        // S-50: never into the user's submodules (their own fetch.recurseSubmodules / submodule.recurse included).
        await magi('project', 'fetch', '-q', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', mirrorDir, 'refs/magi/publish')
        // Update 2026-12-19 (final review): compare-and-swap. The branch moves only from what MAGI last wrote (the mirror's record), or from
        // nothing when MAGI never wrote it: a commit the user made on it meanwhile, or a branch of that name that is theirs, is never dropped.
        const ref = `refs/heads/${branch}`
        const expected = (await v.published()) ?? ''
        const current = (await magiOk('project', 'rev-parse', '--verify', '-q', `${ref}^{commit}`)) ? await magi('project', 'rev-parse', `${ref}^{commit}`) : ''
        const outside = new Error(`${branch} has commits made outside MAGI: MAGI did not move it. Merge or rename that branch, then retry.`)
        // Already there (a retry after a publish that stopped before the mirror's record followed).
        if (current !== sha) {
          if (current !== expected) throw outside
          try {
            await magi('project', 'update-ref', ref, sha, expected)
          } catch (err) {
            // Moved between the read and the swap: still the user's. Any other failure (a lock) is reported as it is.
            const now = (await magiOk('project', 'rev-parse', '--verify', '-q', `${ref}^{commit}`)) ? await magi('project', 'rev-parse', `${ref}^{commit}`) : ''
            throw now !== expected && now !== sha ? outside : err
          }
        }
        // The mirror's record follows only once the Project has it (review m1): published() never names a sha the Project lacks.
        await magi('mirror', 'update-ref', `refs/heads/${branch}`, sha)
      }),
    async contains(id, sha) {
      if (!(await has(id, sha))) return false
      return magusCheck(id, 'merge-base', '--is-ancestor', sha, 'HEAD')
    },
    rebase: (id, sha, tag, message) =>
      serial(async () => {
        commitId(sha)
        await v.snapshot(id, message)
        // Never overwrite an archive: on a name clash, the old head's short sha keeps both.
        const old = await v.head(id)
        const tags = await magus(id, 'tag', '--list', tag)
        await magus(id, 'tag', tags ? `${tag}-${old.slice(0, 7)}` : tag, old)
        if (!(await has(id, sha))) {
          await toMirror(sha)
          const hand = `refs/magi/hand-${id}`
          await magi('mirror', 'update-ref', hand, sha)
          await deliver(id, [[hand, 'refs/magi/base']])
        }
        // Update 2026-12-11: the work no publish took into account. From the head the last publish took, when the copy still builds on
        // it; else from where the copy and the merged version part (nothing recorded: a FAILED turn, or another Magus published alone).
        const seen = considered()[id]
        let from: string | null = null
        if (seen && (seen === old || ((await has(id, seen)) && (await magusCheck(id, 'merge-base', '--is-ancestor', seen, old))))) from = seen
        from ??= await magus(id, 'merge-base', old, sha).then((b) => (SHA.test(b) ? b : null), () => null)
        // No common history: nothing can be carried safely.
        if (!from) return 'kept'
        if (await magusCheck(id, 'diff', '--quiet', from, old)) {
          await magus(id, 'reset', '-q', '--hard', sha)
          return 'reset'
        }
        // That work as one commit on `from`, then picked onto the merged version: a three-way merge, refused on any conflict.
        const carry = await magus(id, ...IDENTITY, 'commit-tree', `${old}^{tree}`, '-p', from, '-m', message)
        commitId(carry)
        await magus(id, 'reset', '-q', '--hard', sha)
        try {
          await magus(id, ...IDENTITY, '-c', 'core.hooksPath=/dev/null', 'cherry-pick', '--allow-empty', '--keep-redundant-commits', carry)
          return 'replayed'
        } catch {
          await magus(id, 'cherry-pick', '--abort').catch(() => {})
          await magus(id, 'reset', '-q', '--hard', old)
          return 'kept'
        }
      }),
    consider: (heads) =>
      serial(async () => {
        const next = { ...considered() }
        for (const id of IDS) if (heads[id] && SHA.test(heads[id]!)) next[id] = heads[id]
        const tmp = `${consideredFile}.${randomBytes(6).toString('hex')}`
        writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 })
        renameSync(tmp, consideredFile)
      }),
    async ignored(id, paths) {
      if (!paths.length) return false
      if (await magusCheck(id, 'check-ignore', '-q', '--', ...paths)) return true
      // A folder that holds an ignored file: removing or moving it loses that file too.
      return (await magus(id, 'ls-files', '-o', '-i', '--exclude-standard', '--', ...paths)) !== ''
    },
    async merged() {
      const ref = `refs/heads/${branch}`
      if (!(await magiOk('project', 'rev-parse', '--verify', '-q', `${ref}^{commit}`))) return { exists: false, top: [] }
      // The base: the mirror's HEAD, the Project's HEAD when the Conversation began, where every clone started (runtime/workspace.ts).
      const base = await magi('mirror', 'rev-parse', '--verify', '-q', 'HEAD^{commit}').catch(() => null)
      const out = base
        ? await magi('project', 'diff', '--name-only', '--no-renames', '-z', commitId(base), ref, '--')
        : await magi('project', 'ls-tree', '--name-only', '-z', ref)
      const top = new Set<string>()
      for (const p of out.split('\0').filter(Boolean)) {
        const name = p.includes('/') ? `${p.slice(0, p.indexOf('/'))}/` : p
        // S-15: these names go into the Synthesizer's prompt one per line: a control character could fake a line, so it is JSON-quoted.
        top.add(promptName(name))
      }
      return { exists: true, top: [...top] }
    },
    share: (to, from) =>
      serial(async () => {
        const peers = from.filter((f) => f !== to)
        if (!peers.length) return
        for (const f of peers) await collect(f)
        await deliver(to, peers.map((f) => [magusBranch(f), magusBranch(f)]))
      }),
  }
  if (folder) {
    const base = () => magi('mirror', 'rev-parse', '--verify', '-q', 'HEAD^{commit}')
    v.folder = {
      changes: async () => folderState(projectDir, await base(), branch, convId),
      apply: (sha) => serial(async () => applyToFolder({ folder, store: projectDir, base: await base(), branch, convId, sha })),
    }
  }
  return v
}

/**
 * `versions` with `after` run once each publish of the merged version has succeeded (spec 2026-12-18-ticket-review-suggestion). The hook
 * never fails or delays the publish: its errors go to `onError`.
 */
export function withPublishHook(versions: Versions, after: () => unknown, onError: (e: unknown) => void = () => {}): Versions {
  const publish = versions.publish.bind(versions)
  // The wrapper reads everything else through `versions`, so a shared or faked Versions is never changed (and never wrapped twice).
  return Object.assign(Object.create(versions) as Versions, {
    publish: async (sha: string) => {
      await publish(sha)
      try {
        void Promise.resolve(after()).catch(onError)
      } catch (e) {
        onError(e)
      }
    },
  })
}
