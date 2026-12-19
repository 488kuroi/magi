import { closeSync, constants, existsSync, fchmodSync, fchownSync, fstatSync, openSync, readdirSync, readFileSync } from 'node:fs'
import type { MagusId } from '../agents/types.js'
import { IDS } from './roles.js'

/**
 * Sets group and mode on MAGI-made paths for one Magus; a no-op outside Docker (tests). Spec 2026-12-02-docker-runtime §2.
 * MAGI (`magi`) is in every Magus's group `g-<id>` (docker/Dockerfile); the server runs with umask 007 (docker/entrypoint.sh),
 * so a path no call below opened is reachable by no Magus.
 */
export interface Ownership {
  /** Group g-<id>, mode 2770, recursive (a new clone, a model listing's folders): MAGI and that Magus read and write. Call it on a fresh tree only. */
  magusDir(id: MagusId, path: string): void
  /** Group g-<id>, mode 3770 (config dir): setgid + sticky, so the Magus creates its own state files but cannot replace MAGI's. */
  lockedDir(id: MagusId, path: string): void
  /** Group g-<id>, mode 2750: a folder of MAGI's the Magus reads and cannot add to (Gemini's policy folders). */
  readOnlyDir(id: MagusId, path: string): void
  /** Group g-magi-all, dirs 2750, files 640 (750 when the owner may run it), recursive: every Magus reads, none writes. */
  sharedReadOnly(path: string): void
  /**
   * An installed agent's folder (spec 2026-12-09-synthesizer-any-agent): group g-agents (magi, the three Magi and synth), dirs 2750,
   * files 640 (750 when the owner may run it), recursive: every Magus and the Synthesizer read and run it, none writes. Not g-magi-all,
   * which also opens the shared uploads: the synth user reads no MAGI data.
   */
  agentsReadOnly(path: string): void
  /** A Synthesizer run folder (runtime/synthesizer.ts synthFolders): group g-synth (magi + synth), mode 2770, recursive, on a fresh tree. */
  synthDir(path: string): void
}

export const noOwnership: Ownership = { magusDir() {}, lockedDir() {}, readOnlyDir() {}, sharedReadOnly() {}, agentsReadOnly() {}, synthDir() {} }

export const magusGroup = (id: MagusId) => `g-${id}`
export const SHARED_GROUP = 'g-magi-all'
/** The installed agents' group: magi, the three Magi and synth (docker/Dockerfile). */
export const AGENTS_GROUP = 'g-agents'
/** The Synthesizer's group: magi and synth (docker/Dockerfile). */
export const SYNTH_GROUP = 'g-synth'

/** Group name → gid, from the text of /etc/group. */
export function gidsFrom(text: string): Map<string, number> {
  const m = new Map<string, number>()
  for (const line of text.split('\n')) {
    const [name, , gid] = line.split(':')
    if (name && gid !== undefined && /^\d+$/.test(gid)) m.set(name, Number(gid))
  }
  return m
}

/**
 * Sets `gid` and a mode on `path` and, when `recurse`, on everything below it (review C1, I1).
 * - Never by path: each entry is opened with O_NOFOLLOW (a link, even one swapped in after any earlier look, fails the open) and
 *   changed through that descriptor (fchown/fchmod), after fstat says it is a folder or a regular file owned by MAGI's own user.
 * - Down through descriptors (re-review round 1): a folder is listed and its children opened through the folder's own descriptor
 *   (`/proc/self/fd/<fd>/<name>`, openat semantics; Node has no openat), never by re-resolving its path. A folder renamed and
 *   replaced by a link after its open cannot redirect the walk: MAGI keeps walking the folder it opened.
 *   Where /proc/self/fd is missing linuxOwnership refuses to start (S-45: a walk by path fails open); only tests on macOS ask for the
 *   path walk (`devPathWalk`). In Docker (Linux) it always exists.
 *   A Magus's entry already has the group (setgid folder) and is neither changed nor entered.
 * - Children first: a folder is opened to the Magus only after everything inside it is set, so while MAGI walks a fresh tree
 *   the Magus cannot enter it to swap an entry.
 * - What cannot be opened or read (a folder a Magus made 700, a name gone meanwhile) is skipped, never fatal.
 */
const BY_FD = existsSync('/proc/self/fd')

function apply(byFd: boolean, path: string, gid: number, dirMode: number, fileMode: (mode: number) => number, recurse: boolean, onSet?: (p: string) => void, onDir?: (p: string) => void) {
  const me = process.getuid?.()
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  // `at`: what is opened (the parent's descriptor path plus the name); `p`: the entry's path, for the hooks only.
  const visit = (at: string, p: string, top: boolean) => {
    let fd: number
    try {
      fd = openSync(at, flags)
    } catch {
      return // a link (ELOOP), gone, or not readable by MAGI
    }
    try {
      const st = fstatSync(fd)
      if (me !== undefined && st.uid !== me) return
      if (st.isDirectory()) {
        if (recurse) {
          onDir?.(p)
          let names: string[] = []
          try {
            names = readdirSync(byFd ? `/proc/self/fd/${fd}` : p)
          } catch {
            names = []
          }
          for (const n of names) visit(byFd ? `/proc/self/fd/${fd}/${n}` : `${p}/${n}`, `${p}/${n}`, false)
        } else if (!top) return
        fchownSync(fd, -1, gid)
        fchmodSync(fd, dirMode)
        onSet?.(p)
      } else if (st.isFile() && (recurse || top)) {
        fchownSync(fd, -1, gid)
        fchmodSync(fd, fileMode(st.mode & 0o777))
        onSet?.(p)
      }
    } finally {
      closeSync(fd)
    }
  }
  visit(path, path, true)
}

/** The group gets the owner's bits (a script stays runnable), others nothing. */
const groupLikeOwner = (m: number) => (m & 0o700) | ((m & 0o700) >> 3)
/** Read-only for the group: 640, or 750 when the owner may run it. */
const groupReads = (m: number) => (m & 0o100 ? 0o750 : 0o640)

/** The container's ownership: needs the groups of docker/Dockerfile (a missing one stops MAGI at start). */
export function linuxOwnership(
  gids: Map<string, number> = gidsFrom(readFileSync('/etc/group', 'utf8')),
  opts: { onSet?: (path: string) => void; onDir?: (path: string) => void; byFd?: boolean; devPathWalk?: boolean } = {},
): Ownership {
  const need = [...IDS.map(magusGroup), SHARED_GROUP, AGENTS_GROUP, SYNTH_GROUP]
  for (const g of need) if (!gids.has(g)) throw new Error(`ownership: group ${g} is missing (see docker/Dockerfile)`)
  const byFd = opts.byFd ?? BY_FD
  if (!byFd && !opts.devPathWalk) throw new Error('ownership: /proc/self/fd is missing, so ownership cannot be set safely here (Linux only)')
  const gid = (g: string) => gids.get(g)!
  return {
    magusDir: (id, p) => apply(byFd, p, gid(magusGroup(id)), 0o2770, groupLikeOwner, true, opts.onSet, opts.onDir),
    lockedDir: (id, p) => apply(byFd, p, gid(magusGroup(id)), 0o3770, groupLikeOwner, false, opts.onSet, opts.onDir),
    readOnlyDir: (id, p) => apply(byFd, p, gid(magusGroup(id)), 0o2750, groupReads, false, opts.onSet, opts.onDir),
    sharedReadOnly: (p) => apply(byFd, p, gid(SHARED_GROUP), 0o2750, groupReads, true, opts.onSet, opts.onDir),
    agentsReadOnly: (p) => apply(byFd, p, gid(AGENTS_GROUP), 0o2750, groupReads, true, opts.onSet, opts.onDir),
    synthDir: (p) => apply(byFd, p, gid(SYNTH_GROUP), 0o2770, groupLikeOwner, true, opts.onSet, opts.onDir),
  }
}
