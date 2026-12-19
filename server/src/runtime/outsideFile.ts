import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import type { MagusId } from '../agents/types.js'
import type { Ownership } from './owner.js'

/**
 * A Magus asks for one file outside its Project, inside the user's shared host folder (spec 2026-12-02-docker-runtime §7):
 * MAGI checks the request, shows the user a card, and on Approve copies that one file into the Magus's inbox
 * (`<dataDir>/work/<conv>/inbox-<id>`, readable by that Magus only). Credentials are refused outright, with no card.
 */

/** The largest file MAGI copies into an inbox. */
export const MAX_BYTES = 50 * 1024 * 1024
/** The longest path and `why` a request may carry (the card stays readable). */
const MAX_PATH = 1024
const MAX_WHY = 500

/** A name (or a folder/name pair) as a whole path segment, anywhere in a `/`-joined, case-folded path. */
const seg = (re: string) => new RegExp(`(^|/)${re}(/|$)`)

/**
 * The one deny list (spec §7). Matched against every segment of the requested path and of the path it resolves to, both
 * relative to the shared folder and case-folded (a Mac or Windows host serves `.SSH` as `.ssh`). When in doubt, refuse:
 * a folder named like a secret refuses everything below it.
 */
export const DENIED: Array<{ pattern: RegExp; why: string }> = [
  { pattern: seg('\\.magi'), why: "MAGI's keys folder (.magi)" },
  { pattern: seg('\\.ssh'), why: 'SSH keys (.ssh)' },
  { pattern: seg('\\.aws'), why: 'cloud credentials (.aws)' },
  { pattern: seg('\\.config/gcloud'), why: 'cloud credentials (.config/gcloud)' },
  { pattern: seg('\\.azure'), why: 'cloud credentials (.azure)' },
  { pattern: seg('\\.kube'), why: 'cluster credentials (.kube)' },
  { pattern: seg('\\.docker/config\\.json'), why: 'registry credentials (.docker/config.json)' },
  { pattern: seg('\\.claude'), why: "an agent's login (.claude)" },
  { pattern: seg('\\.codex'), why: "an agent's login (.codex)" },
  { pattern: seg('\\.gemini'), why: "an agent's login (.gemini)" },
  { pattern: seg('[^/]*\\.key'), why: 'a key file (*.key)' },
  { pattern: seg('[^/]*\\.pem'), why: 'a key or certificate file (*.pem)' },
  { pattern: seg('id_[^/]*'), why: 'an SSH key file (id_*)' },
  { pattern: seg('\\.env[^/]*'), why: 'a secrets file (.env*)' },
  { pattern: seg('\\.netrc'), why: 'a login file (.netrc)' },
  { pattern: seg('\\.git-credentials'), why: 'a login file (.git-credentials)' },
]

/**
 * Case-folded per segment: NFKC (NFD names from macOS hosts, fullwidth forms, ligatures), then lower, upper and lower case, which
 * folds what lower case alone keeps (`ſ` → `s`, as APFS and NTFS match it; review I1) and `ẞ` → `ß` → `SS` → `ss` (re-review); then without trailing dots or spaces
 * (Windows drops them: `.ssh.` is `.ssh` there). `.` and empty segments go; `..` stays (it matches nothing).
 */
const fold = (path: string): string =>
  path
    .split('/')
    .map((s) => s.normalize('NFKC').toLowerCase().toUpperCase().toLowerCase().replace(/[. ]+$/, (t) => (s === '..' || s === '.' ? t : '')))
    .filter((s) => s !== '' && s !== '.')
    .join('/')

/** The DENIED entry a `/`-joined relative path matches, case-folded (also the plain-folder snapshot's exclusion, runtime/folderStore.ts). */
export const deniedWhy = (path: string): string | null => {
  const f = fold(path)
  return DENIED.find((d) => d.pattern.test(f))?.why ?? null
}

/**
 * S-58: the one answer a Magus gets for every refusal that depends on the file system (no such file, a folder, outside the share, too
 * large, a hard link, a link to a credential…): telling them apart would let a Magus map the user's share without any card.
 */
export const NOT_AVAILABLE = 'not available: the path names no file a Magus may read in the shared folder'

const size = (n: number) => (n >= 1024 * 1024 ? `${Math.round(n / (1024 * 1024))} MB` : `${Math.round(n / 1024)} KB`)

/** The shared folder, resolved, with a trailing `/` for prefix checks. */
function shareRoot(shareDir: string): string | null {
  try {
    const r = realpathSync.native(shareDir)
    return r.endsWith('/') ? r : `${r}/`
  } catch {
    return null
  }
}

/**
 * Whether a Magus may be offered `rel` (a path relative to the shared folder): never the file's content, only the reason.
 * Resolved with the kernel's realpath (links and `..` as the file system sees them, not a lexical clean-up), required to be
 * inside the resolved shared folder, matched against the deny list on both the requested and the resolved path, and
 * required to be one regular file no larger than `maxBytes`.
 */
export function checkRequest(shareDir: string, rel: string, maxBytes = MAX_BYTES): { ok: true; real: string } | { ok: false; why: string; fs?: true } {
  const no = (why: string) => ({ ok: false as const, why })
  /** A refusal the file system decided (S-58): the Magus is told only NOT_AVAILABLE. */
  const fsNo = (why: string) => ({ ok: false as const, why, fs: true as const })
  if (typeof rel !== 'string' || rel === '') return no('the path is empty; name a file of the shared folder')
  if (rel.length > MAX_PATH) return no(`the path is longer than ${MAX_PATH} characters`)
  if (/[\u0000-\u001f\u007f]/.test(rel)) return no('the path holds a control character')
  // Bidi overrides and isolates, zero-width and other format characters (Unicode Cf) would make the card show another path than the
  // one asked for (Task 9 M2): no file name of the user's needs them in a request.
  if (/\p{Cf}/u.test(rel)) return no('the path holds an invisible formatting character (bidi or zero-width)')
  if (rel.startsWith('/')) return no('the path must be relative to the shared folder')
  if (rel.includes('\\')) return no('use / between folder names, not \\')
  const asked = deniedWhy(rel)
  if (asked) return no(`never shared: ${asked}`)
  if (rel.endsWith('/')) return no('a path ending in / names a folder; ask for one file')
  const root = shareRoot(shareDir)
  if (!root) return no('the shared folder is not reachable')
  let real: string
  try {
    real = realpathSync.native(root + rel)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return fsNo(code === 'ENOENT' ? 'no such file in the shared folder' : code === 'ENOTDIR' ? 'a part of the path is not a folder' : code === 'ELOOP' ? 'the path loops through links' : 'the file cannot be reached')
  }
  if (`${real}/` === root) return fsNo('that is the shared folder itself, a folder; ask for one file')
  if (!real.startsWith(root)) return fsNo('it is outside the shared folder')
  const resolved = deniedWhy(real.slice(root.length))
  if (resolved) return fsNo(`never shared: it leads to ${resolved}`)
  let st
  try {
    st = statSync(real)
  } catch {
    return fsNo('the file cannot be reached')
  }
  if (st.isDirectory()) return fsNo('it is a folder; ask for one file')
  if (!st.isFile()) return fsNo('it is not a regular file (a pipe, device or socket)')
  // S-59: the deny list works on names; a second name (hard link) of a credential would pass it.
  if (st.nlink > 1) return fsNo('it is a hard link (a file with more than one name)')
  if (st.size > maxBytes) return fsNo(`it is larger than the ${size(maxBytes)} limit`)
  return { ok: true, real }
}

const BY_FD = existsSync('/proc/self/fd')

/** Writes all of `buf[0..n)` to `fd`. */
function writeAll(fd: number, buf: Buffer, n: number) {
  let off = 0
  while (off < n) off += writeSync(fd, buf, off, n - off)
}

/** `plan.txt`, then `plan (2).txt`, `plan (3).txt`… */
const candidate = (name: string, i: number) => {
  if (i === 1) return name
  const ext = extname(name)
  return ext && ext !== name ? `${name.slice(0, -ext.length)} (${i})${ext}` : `${name} (${i})`
}

/**
 * Copies the approved file into the inbox; never overwrites an earlier copy. The file can be swapped on the host between the
 * card and the copy, so it is checked again, then opened without following a link (O_NOFOLLOW; O_NONBLOCK so a pipe put in its
 * place cannot hang the open), fstat'ed as a regular file within the size cap, and the opened descriptor's own path
 * (/proc/self/fd/<fd>) must still be the approved one: a folder above it swapped for a link is caught there. The bytes come
 * from that descriptor only. The copy is written under a temporary name and linked to its final name (a link never replaces
 * an existing name), mode 640; the inbox is setgid g-<id> (own.readOnlyDir), so the copy gets that Magus's group.
 */
export function copyToInbox(o: {
  shareDir: string
  rel: string
  real: string
  inbox: string
  own: Ownership
  magus: MagusId
  maxBytes?: number
  /** Tests only (S-72): a step between the re-check and the open, and the /proc/self/fd branch with its readlink. */
  io?: { beforeOpen?: () => void; byFd?: boolean; readlink?: (p: string) => string }
}): { ok: true; path: string } | { ok: false; why: string } {
  const max = o.maxBytes ?? MAX_BYTES
  const no = (why: string) => ({ ok: false as const, why })
  const byFd = o.io?.byFd ?? BY_FD
  const again = checkRequest(o.shareDir, o.rel, max)
  if (!again.ok) return { ok: false, why: again.why }
  if (again.real !== o.real) return no('the file changed since it was approved')
  o.io?.beforeOpen?.()
  let fd: number
  try {
    fd = openSync(o.real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return no('the file changed since it was approved (it is now a link or gone)')
  }
  let tmp: string | null = null
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return no('the file changed since it was approved (it is not a regular file now)')
    if (st.nlink > 1) return no('the file changed since it was approved (it is a hard link now)')
    if (st.size > max) return no(`it is larger than the ${size(max)} limit`)
    if (byFd) {
      let at = ''
      try {
        at = (o.io?.readlink ?? readlinkSync)(`/proc/self/fd/${fd}`)
      } catch {
        at = ''
      }
      if (at !== o.real) return no('the file changed since it was approved')
    } else {
      // Development hosts without /proc (macOS): the same file by path and by descriptor.
      const now = statSync(o.real)
      if (realpathSync.native(o.real) !== o.real || now.ino !== st.ino || now.dev !== st.dev) return no('the file changed since it was approved')
    }
    if (!existsSync(o.inbox)) {
      // S-72: a missing parent (work/<conv>, work) is made 711 (umask would leave it closed to the Magus), then the inbox itself.
      const parent = dirname(o.inbox)
      const first = mkdirSync(parent, { recursive: true })
      if (first !== undefined) for (let p = parent; ; p = dirname(p)) {
        chmodSync(p, 0o711)
        if (p === first || dirname(p) === p) break
      }
      mkdirSync(o.inbox)
      o.own.readOnlyDir(o.magus, o.inbox)
    }
    const ib = lstatSync(o.inbox)
    if (!ib.isDirectory() || ib.isSymbolicLink()) return no('the inbox is not a folder')
    tmp = join(o.inbox, `.part-${randomUUID()}`)
    const out = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o640)
    try {
      fchmodSync(out, 0o640)
      const buf = Buffer.allocUnsafe(1024 * 1024)
      let total = 0
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null)
        if (n === 0) break
        total += n
        if (total > max) return no(`it is larger than the ${size(max)} limit`)
        writeAll(out, buf, n)
      }
    } finally {
      closeSync(out)
    }
    const name = basename(o.rel)
    for (let i = 1; i <= 1000; i++) {
      const path = join(o.inbox, candidate(name, i))
      try {
        linkSync(tmp, path)
        return { ok: true, path }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
    }
    return no('the inbox already holds too many files with this name')
  } catch {
    return no('the file could not be copied')
  } finally {
    closeSync(fd)
    if (tmp) {
      try {
        unlinkSync(tmp)
      } catch {
        // already gone
      }
    }
  }
}

/**
 * The Magus's `why`, as one line of plain text, cut to MAX_WHY characters. Format characters (Unicode Cf: bidi overrides and isolates,
 * zero-width characters, BOM) are removed, so the text cannot reorder or hide the card's path (Task 9 M2).
 */
function cleanWhy(v: unknown): string {
  const s = (typeof v === 'string' ? v : '').replace(/\p{Cf}/gu, '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!s) return 'no reason given'
  return s.length > MAX_WHY ? `${s.slice(0, MAX_WHY - 1)}…` : s
}

/**
 * One `magi_request_file` call: a refused path answers `refused: <why>` with no card; otherwise the user is asked
 * (`ask`, a MAGI card that shows only the path and the Magus's why) and an approved file is copied into the inbox,
 * the answer being its path inside the container.
 */
export async function requestOutsideFile(
  o: {
    shareDir: string | null
    inbox: string
    own: Ownership
    magus: MagusId
    /** true: approved; false: the user refused; 'gone' (S-57): the card went away unanswered (the Conversation was closed). */
    ask: (card: { action: string; reason: string; impact: string }) => Promise<boolean | 'gone'>
    maxBytes?: number
  },
  args: Record<string, unknown>,
): Promise<{ ok: boolean; text: string }> {
  if (!o.shareDir) return { ok: false, text: 'refused: MAGI has no shared host folder' }
  const rel = typeof args.path === 'string' ? args.path : ''
  const c = checkRequest(o.shareDir, rel, o.maxBytes)
  if (!c.ok) return { ok: false, text: `refused: ${c.fs ? NOT_AVAILABLE : c.why}` }
  const why = cleanWhy(args.why)
  const up = o.magus.toUpperCase()
  // The file MAGI copies is the resolved one: a link's card names where it leads (review I2), so an innocent name cannot hide it.
  const root = shareRoot(o.shareDir)
  const resolved = root && c.real.startsWith(root) ? c.real.slice(root.length) : c.real
  const shown = resolved === rel ? rel : `${rel} (→ ${resolved.replace(/[\u0000-\u001f\u007f]/g, '?')})`
  const approved = await o.ask({ action: `${up} asks for ${shown}: ${why}`, reason: why, impact: `MAGI copies this one file into ${up}'s inbox, where only ${up} can read it.` })
  if (approved === 'gone') return { ok: false, text: 'the request was cancelled (the Conversation was closed)' }
  if (!approved) return { ok: false, text: 'the user refused this file' }
  const r = copyToInbox({ shareDir: o.shareDir, rel, real: c.real, inbox: o.inbox, own: o.own, magus: o.magus, ...(o.maxBytes !== undefined ? { maxBytes: o.maxBytes } : {}) })
  return r.ok ? { ok: true, text: r.path } : { ok: false, text: `refused: ${r.why}` }
}
