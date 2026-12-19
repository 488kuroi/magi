import { lstatSync, opendirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { remoteNames } from './gitRemotes.js'

/**
 * Auto mode (spec 2026-11-17-auto-mode, goal 2): a tool call MAGI recognises for certain as local and
 * reversible runs without a card; anything else asks. When in doubt it asks (user, 2026-11-17).
 * A filter on what the Magus asks to run, not a cage: map item 3 (Docker) closes the rest.
 */
export type AutoDecision = { allow: true; writes: string[] } | { allow: false; why: string; guard: boolean }

export const READ_TOOLS = ['Read', 'Glob', 'Grep', 'LS', 'WebSearch', 'WebFetch']
const EDIT_TOOLS = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit']
const WHY = 'Not recognised as local and reversible: asks first.'
/** Inside decide(): asks; autoDecision adds whether MAGI's own guards are involved. */
const ASK = { allow: false } as const
type Decided = { allow: true; writes: string[] } | typeof ASK

const LOOK = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'pwd', 'echo', 'diff', 'sort', 'uniq', 'find'])
const FILES = new Set(['mkdir', 'touch', 'cp', 'mv', 'rm'])
const FIND_BAD = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'])
const GIT_SAFE = new Set(['status', 'diff', 'log', 'show', 'add', 'commit', 'restore'])
const GIT_LIST = new Set(['--list', '-l', '-a', '--all', '-v', '-vv'])
/** Options that write a file, install outside the worktree, or run another program, per command. */
const BAD_OPTS: Record<string, RegExp> = {
  // git and GNU sort accept a long option's unique prefix (`--outp=x`, `--compress-prog=x`).
  git: /^--(o|ou|out|outp|outpu|output)(=|$)|^--output/,
  // -o also inside a short cluster (`-ro x`); --c… is --compress-program, which runs a program.
  sort: /^(-[^-]*o|--o|--c)/,
  // --pre runs a program on every file; -z / --search-zip runs decompressors.
  rg: /^(--pre|--search-zip|-[^-]*z)/,
  npm: /^(-g|--global|--prefix|--location)/,
  pip: /^(--user|--target|-t|--prefix|--root)/,
}
/**
 * Paths the Magus never changes without a card: its own Claude Code settings, MCP config and git hooks
 * (they would switch the cards off), and .git. `.gitignore` (isGuarded) and `.gitattributes` decide what the safe version holds
 * (what it leaves out, how it stores line endings): both are protected too, in any folder (ruling D5).
 * Protection is by name, and for these folder-level cases (m7) it also looks below: in `rm`/`mv`/`cp` (and the `-t` target) a folder that holds
 * such a name or any symlink at any depth (a link it holds would be carried by `cp -R`/`mv` to a new path), or any path with a symlink among its components (walked unfolded, so `olink/..` counts; `cd` through a link too), or a path whose real path leaves the worktree, asks; a `git restore`/`checkout` pathspec is
 * allowed only if every word is plain (no glob), exists, has no symlink on its path, is not guarded itself, and, for a folder, holds no such name and no symlink
 * (the walk is bounded; if it cannot finish, it asks). `--pathspec-from-file` and any option outside a short list ask. MAGI does not run
 * git here: a path that exists only in the source revision asks because it is missing on disk.
 */
const PROTECTED = new Set(['.claude', '.gemini', '.codex', '.mcp.json', '.husky', '.githooks', '.git', '.gitattributes'])
/** Characters a shell reads literally outside quotes; anything else (braces, parentheses, `!`, `[`, `#`…) asks. */
const PLAIN = /^[A-Za-z0-9_./:=@%+,\-*?]$/
const SEPARATORS = new Set(['&&', '||', ';', '|'])

/** `rev`: the word holds a `~N` or `^N` after other characters (a git revision such as `HEAD~1`); only `git` may take such a word. */
type Word = { word: string; glob: boolean; rev?: boolean }
type Token = Word | { op: string }

/** Splits a command into words and operators; null when it is anything but a plain command line. */
function tokenize(cmd: string): Token[] | null {
  if (/[\n$`]/.test(cmd)) return null
  const out: Token[] = []
  let word = ''
  let has = false
  let glob = false
  let rev = false
  const push = () => {
    if (has) out.push(rev ? { word, glob, rev } : { word, glob })
    word = ''
    has = false
    glob = false
    rev = false
  }
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (c === "'" || c === '"') {
      const end = cmd.indexOf(c, i + 1)
      if (end < 0) return null
      const inner = cmd.slice(i + 1, end)
      // Inside double quotes a backslash escapes the quote itself: too subtle to follow, so it asks.
      if (c === '"' && inner.includes('\\')) return null
      word += inner
      has = true
      i = end
    } else if (c === '\\') {
      if (i + 1 >= cmd.length) return null
      word += cmd[++i]
      has = true
    } else if (/\s/.test(c)) push()
    else if (c === '&' || c === '|' || c === ';') {
      push()
      const two = cmd.slice(i, i + 2)
      if (two === '&&' || two === '||') {
        out.push({ op: two })
        i++
      } else if (c === '&') return null // background job, `&>`
      else out.push({ op: c })
    } else if (c === '>') {
      // `2>&1` and `2>file` / `>file` / `>>file`; input redirects and `>(…)` ask.
      if (has && /^[12]$/.test(word)) {
        word = ''
        has = false
      } else push()
      if (cmd.slice(i, i + 3) === '>&1' || cmd.slice(i, i + 3) === '>&2') {
        i += 2
        continue
      }
      if (cmd[i + 1] === '>') i++
      out.push({ op: '>' })
    } else if ((c === '~' || c === '^') && /[A-Za-z0-9_~^]$/.test(word) && !/^[~^]+$/.test(word) && (i + 1 >= cmd.length || /[0-9~^\s&|;>]/.test(cmd[i + 1]))) {
      // D9: `HEAD~1`, `HEAD^`, `main~2^2`. The shell expands `~` only at the start of a word; `^` is not special in bash.
      // Never at the start of a word, never after `=`, `:` or `/`.
      word += c
      has = true
      rev = true
    } else if (PLAIN.test(c)) {
      if (c === '*' || c === '?') glob = true
      word += c
      has = true
    } else return null
  }
  push()
  return out
}

/** `.env` and `.env.*`, lowercased: an agent may load such a file into its env (Gemini 0.70.0 reads the first `.env` in or above its cwd). */
const isEnvFile = (s: string) => s === '.env' || s.startsWith('.env.')
/** Case-insensitive: macOS disks treat `.GIT` and `.git` as one folder. */
const isGuarded = (root: string, p: string) => {
  const parts = relative(root, p).toLowerCase().split(sep)
  return parts.some((s) => PROTECTED.has(s) || isEnvFile(s)) || parts.at(-1) === '.gitignore'
}
/** Bounds of the m7 folder walk: more entries or a deeper tree than this, or a folder that cannot be read, asks. */
const WALK_MAX_ENTRIES = 2000
const WALK_MAX_DEPTH = 12
const protectedName = (n: string) => {
  const l = n.toLowerCase()
  return PROTECTED.has(l) || isEnvFile(l) || l === '.gitignore'
}
/**
 * m7: whether `dir` is a folder (not a symlink) that holds a protected name or a symlink (R3-1, not followed) at any depth, or cannot be proven free of one
 * (unreadable, too many entries, too deep). Not a folder (a file, a missing path) = false. `skipRootGit`: the worktree's own
 * `.git` is not part of a pathspec `.`. Synchronous and bounded, like the git-remotes read.
 */
function holdsProtected(dir: string, skipRootGit = false): boolean {
  let budget = WALK_MAX_ENTRIES
  const walk = (d: string, depth: number, top: boolean): boolean => {
    if (depth > WALK_MAX_DEPTH) return true
    let handle
    try {
      handle = opendirSync(d)
    } catch {
      return true
    }
    try {
      // One entry at a time: the budget is spent per entry, so a huge folder is never read in full.
      for (let e = handle.readSync(); e; e = handle.readSync()) {
        if (--budget < 0) return true
        if (top && skipRootGit && e.name.toLowerCase() === '.git') continue
        if (protectedName(e.name)) return true
        // R3-1: a link inside the folder is not followed, and it asks: `cp -R` or `mv` would carry it to a path that does not exist yet.
        if (e.isSymbolicLink()) return true
        if (e.isDirectory() && walk(join(d, e.name), depth + 1, false)) return true
      }
      return false
    } catch {
      return true
    } finally {
      try {
        handle.closeSync()
      } catch {
        /* already closed */
      }
    }
  }
  try {
    if (!lstatSync(dir).isDirectory()) return false
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT'
  }
  return walk(dir, 0, true)
}
/** I3: whether `p` is a symlink itself, or its real path (through any link on the way) leaves the worktree. A missing path is judged by its nearest existing parent. */
function viaLink(root: string, p: string): boolean {
  try {
    if (lstatSync(p).isSymbolicLink()) return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return true
  }
  const base = realish(root)
  const real = realish(p)
  return real !== base && !real.startsWith(base + sep)
}
/**
 * N1/N2: whether any existing component of the path the word names is a symlink. The components are walked as the kernel reads them (no
 * lexical folding: `olink/..` is the parent of the link's target), from the cwd for a relative word, below the worktree root for an absolute one.
 * Anything that cannot be read other than "missing" counts as a link. The cwd itself is never entered through a link: `cd` asks for one.
 */
function linkOnPath(root: string, cwd: string, word: string): boolean {
  let cur: string
  let rest: string
  if (word.startsWith('/')) {
    if (word !== root && !word.startsWith(root + sep)) return false
    cur = root
    rest = word.slice(root.length)
  } else {
    cur = cwd
    rest = word
  }
  const segs = rest.split('/')
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]
    if (seg === '' || seg === '.') continue
    cur = `${cur}/${seg}`
    try {
      if (lstatSync(cur).isSymbolicLink()) return true
    } catch (err) {
      // A missing component may be made earlier on the same line (`mkdir m && rm m/../olink/..`): a later `..` then runs from a folder this walk never saw.
      return (err as NodeJS.ErrnoException).code !== 'ENOENT' || segs.slice(i + 1).includes('..')
    }
  }
  return false
}
/** Options a `git restore`/`checkout` may carry here (`-s`/`--source` take the next word); any other option, `--pathspec-from-file` included, asks. */
const GIT_PATHSPEC_OPTS = new Set(['--', '-s', '--source', '--staged', '-S', '--worktree', '-W', '-q', '--quiet'])
/** I2: the paths a `git restore`/`checkout` will rewrite may be restored without a card only when MAGI can see all of them. */
function pathspecsOk(root: string, cwd: string, words: Word[]): boolean {
  const rest = words.slice(2) // after `git restore`
  const specs: Word[] = []
  let after = false
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i]
    if (!after && w.word.startsWith('-')) {
      if (w.word === '--') after = true
      else if (w.word.startsWith('--source=') || GIT_PATHSPEC_OPTS.has(w.word)) {
        if (w.word === '-s' || w.word === '--source') i++
      } else return false
    } else specs.push(w)
  }
  for (const w of specs) {
    if (w.glob || /[*?[]/.test(w.word) || w.word.startsWith('~')) return false
    if (linkOnPath(root, cwd, w.word)) return false
    const p = resolve(cwd, w.word)
    if (p !== root && !p.startsWith(root + sep)) return false
    try {
      lstatSync(p)
    } catch {
      return false
    }
    if (viaLink(root, p) || isGuarded(root, p) || holdsProtected(p, p === root)) return false
  }
  return true
}
/** The value an option carries (`--file=x` → x, `-ox` → x, `--flag` → ''). */
const optionValue = (a: string) => (a.includes('=') ? a.slice(a.indexOf('=') + 1) : a.startsWith('--') ? '' : a.slice(2))
/**
 * Every value an option may carry, all path-checked: optionValue, plus (ruling I5) what follows each `t` of a short-option cluster,
 * because GNU cp/mv/ln read `-rt..` as `-r -t ..` (target directory `..`). `--target-directory=x` is optionValue's `=` case.
 */
const optionValues = (a: string): string[] => {
  const out = [optionValue(a)]
  if (!a.startsWith('--') && !a.includes('=')) for (let i = a.indexOf('t'); i > 0; i = a.indexOf('t', i + 1)) out.push(a.slice(i + 1))
  return out.filter(Boolean)
}
/** The target directories a cp/mv/ln option names (`-rt.claude`, `--target-directory=x`): each is written into, so it is checked as a write. */
const targetValues = (a: string): string[] =>
  a.startsWith('--target-directory=') ? [a.slice('--target-directory='.length)] : a.startsWith('--') || a.includes('=') ? [] : optionValues(a).slice(1)

/**
 * Decides one tool call in auto mode. An ask carries `guard: true` when it involves MAGI's own guards, which a Magus's quoted rule
 * never skips (spec goal 5): a write or delete outside the worktree, a protected path (PROTECTED, `.gitignore`, `.env` / `.env.*`), the worktree root,
 * MAGI's secrets (`dataDir`). A shell command MAGI cannot read is a guard too: it cannot prove what the command touches.
 */
export function autoDecision(tool: string, input: Record<string, unknown>, wt: string, dataDir?: string): AutoDecision {
  const d = decide(tool, input, wt)
  return d.allow ? d : { allow: false, why: WHY, guard: guardOf(tool, input, wt, dataDir) }
}

/**
 * The only commands a quoted rule may cover (ruling, Task 10 fix round 2): an allowlist, so anything not listed is a guard.
 * Each one's arguments pass its own check below; every path piece is checked as well.
 */
const QUOTABLE = new Set(['git', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find', 'mkdir', 'touch', 'cp', 'mv', 'rm', 'ln', 'echo', 'printf', 'pwd', 'true', 'test', 'curl'])
const GIT_QUOTABLE = new Set(['add', 'commit', 'push', 'pull', 'fetch', 'status', 'log', 'diff', 'show', 'branch', 'checkout', 'switch', 'merge', 'rebase', 'tag', 'stash', 'restore', 'rev-parse', 'ls-files', 'remote'])
/**
 * The only options a quotable git command may carry (ruling, Task 10 fix round 4): an exact allowlist, so attached values
 * (`-xmake`, `--exe=make`), unambiguous prefixes git accepts (`--exe`, `--upl`, `--rece`), `--force`, `--delete`, `-D` are guards.
 * `-C <dir>` is allowed only before the subcommand, as a separate word, with the dir inside the worktree.
 */
const GIT_OPTS = new Set(['-m', '-a', '-u', '-v', '-q', '-n', '-b', '-p', '--oneline', '--stat', '--short', '--porcelain', '--no-edit', '--all', '--cached', '--staged', '--name-only', '--set-upstream', '--tags', '--ff-only', '--no-ff'])
/** The stash list is shared by every worktree: only bare `git stash` or these. */
const GIT_STASH = new Set(['push', 'list', 'show', 'pop', 'apply'])
/** `git log -5`: a number as an option, for these subcommands only (ruling D4). */
const GIT_COUNT = new Set(['log', 'show'])
/** Long options that never take a separate value. */
const GIT_FLAGS = new Set(['--amend', '--no-edit', '--all', '--allow-empty', '--no-verify', '--signoff', '--quiet', '--verbose'])
/** The arguments of a git subcommand without the value that follows `-m` (a message), for the subcommands that take one. */
function withoutMessages(sub: string, args: string[]): string[] {
  if (!['commit', 'stash', 'tag', 'merge'].includes(sub)) return args
  const out: string[] = []
  for (let k = 0; k < args.length; k++) {
    out.push(args[k])
    // `-m`'s word is a message only if the word before is not an option that may take a separate value (`--trailer -m :/`, `-F -m :/`):
    // any long option without `=` outside the flag-only list, or a short cluster ending in a value-taking letter (fix round 2).
    const prev = k > 0 ? args[k - 1] : ''
    const takesValue = (prev.startsWith('--') && !prev.includes('=') && !GIT_FLAGS.has(prev)) || /^-[A-Za-z]*[FCct]$/.test(prev)
    if (args[k] === '-m' && k + 1 < args.length && !takesValue) k++
  }
  return out
}
/** Subcommands whose first plain argument is a remote name. */
const GIT_REMOTE_ARG = new Set(['push', 'pull', 'fetch'])

/**
 * The only options a quotable curl command may carry (ruling, Task 10 fix round 4): an exact allowlist, no joined short clusters.
 * Value-taking options take the next word; a method, header or data value may not read a file (`@…`, `<`).
 */
// No -L/--location: following a redirect lets any open redirector reach a local host the URL check never saw (final re-review).
const CURL_FLAGS = new Set(['-s', '-S', '-f', '-i', '-I', '-v', '--silent', '--show-error', '--fail', '--compressed'])
const CURL_VALUE = new Set(['-X', '--request', '-H', '--header', '-d', '--data'])
const CURL_OUT = new Set(['-o', '--output'])

/**
 * Ruling D7: decide() is synchronous and pure, so it cannot resolve DNS. A name is read as local without resolving it when it is one
 * label (`intranet`, `myapp`: a hosts-file or search-domain name), or ends in a suffix from this best-effort list (private suffixes and
 * wildcard domains known to point at loopback); the list is not complete.
 * Any other name is read as remote; if it resolves to loopback anyway, only a quoted rule the operator wrote covers it (closed by map item 3).
 */
const LOCAL_SUFFIX = /(^|\.)(localhost|local|localdomain|internal|lan|home|home\.arpa|test|nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me|vcap\.me|traefik\.me|lacolhost\.com|localho\.st|localhost\.direct|local\.gd|fuf\.me)$/
/**
 * Ruling C2: a curl URL whose host is MAGI itself or another local service: `localhost` (and `*.localhost`), any IP literal
 * (loopback 127/8, `0.0.0.0`, `[::1]` and every other bracketed IPv6, decimal, octal or hex forms, any other address too).
 * Fails closed: a host that is not a plain DNS name is local. A missing scheme or one slash (`http:/x`) is read as curl reads it.
 */
function localHost(url: string): boolean {
  const rest = url.replace(/^[a-z][a-z0-9+.-]*:\/+/i, '')
  const end = rest.search(/[/?#]/)
  const hostPort = (end < 0 ? rest : rest.slice(0, end)).replace(/^.*@/, '')
  if (hostPort.startsWith('[')) return true
  const host = hostPort.replace(/:\d*$/, '').replace(/\.$/, '').toLowerCase()
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host)) return true
  if (!host.includes('.') || LOCAL_SUFFIX.test(host)) return true
  return /^(0x[0-9a-f]*|\d+)(\.(0x[0-9a-f]*|\d+))*$/.test(host)
}
/** Ruling C2: a curl header that sets `Host:` points the request anywhere (MAGI checks only the Host header). */
const HOST_HEADER = /^\s*host\s*:/i

/** Schemes whose path is on another machine; exempt from the path check only as curl's URL or git's remote argument. */
const REMOTE_URL = /^(?:https?|ssh|git):\/\/[^\s@]*/i

/**
 * Whether a listed command's own arguments are safe (paths are checked separately). Returns the indexes of `args` that are a
 * remote URL argument (exempt from the path check), or null when the command is a guard.
 */
function argsOk(name: string, args: string[], inside: (p: string) => boolean, root: string, bad: (x: string) => boolean): Set<number> | null {
  const urls = new Set<number>()
  switch (name) {
    case 'git': {
      let i = 0
      let dir = root
      while (args[i] === '-C') {
        const d = args[i + 1]
        if (d === undefined || d.startsWith('~')) return null
        dir = resolve(dir, d)
        if (!inside(dir)) return null
        i += 2
      }
      const sub = args[i]
      if (!sub || !GIT_QUOTABLE.has(sub)) return null
      // Ruling D4: the value of `-m` is a message, whatever it starts with (`:`, `+`, `-`); every other word is checked.
      const rest = withoutMessages(sub, args.slice(i + 1))
      if (rest.some((a) => a === 'config' || a.includes('!') || a.startsWith(':') || a.startsWith('+'))) return null
      if (rest.some((a) => a.startsWith('-') && !GIT_OPTS.has(a) && !(GIT_COUNT.has(sub) && /^-\d{1,4}$/.test(a)))) return null
      if (sub === 'remote') return rest.length === 0 || (rest.length === 1 && rest[0] === '-v') ? urls : null
      if (sub === 'stash' && rest.length > 0 && !GIT_STASH.has(rest[0])) return null
      // Ruling D3: the remote must be a name configured in this worktree's git config. A URL, `host:path` or a path is a guard.
      if (GIT_REMOTE_ARG.has(sub)) {
        // `fetch -m` (`--multiple`) reads every following word as a remote: a guard for fetch, push and pull (fix round I1).
        if (rest.includes('-m')) return null
        const remote = rest.find((a) => !a.startsWith('-'))
        if (remote !== undefined && !remoteNames(dir, root).includes(remote)) return null
      }
      return urls
    }
    case 'find':
      return args.some((a) => FIND_BAD.has(a)) ? null : urls
    case 'rg':
      // ripgrep's preprocessor runs a program on every file.
      return args.some((a) => a === '--pre' || a.startsWith('--pre=') || a === '--pre-glob' || a.startsWith('--pre-glob=')) ? null : urls
    case 'curl':
      for (let i = 0; i < args.length; i++) {
        const a = args[i]
        if (!a.startsWith('-')) {
          if (localHost(a)) return null
          urls.add(i)
        } else if (CURL_FLAGS.has(a)) continue
        else if (CURL_VALUE.has(a)) {
          const v = args[++i]
          if (v === undefined || v.startsWith('@') || v.includes('<')) return null
          if ((a === '-H' || a === '--header') && HOST_HEADER.test(v)) return null
        } else if (CURL_OUT.has(a)) {
          const v = args[++i]
          if (v === undefined || bad(v)) return null
        } else return null
      }
      return urls
    default:
      return urls
  }
}
/** Names a guarded call may not mention, compared case-insensitively: PROTECTED, `.gitignore`, and MAGI's data folder (and `.env` / `.env.*`, isEnvFile). */
const GUARD_NAMES = new Set([...PROTECTED, '.gitignore', '.magi'])

/** macOS: `/System/Volumes/Data/...` is the same file as `/...`; a symlinked folder is the same as its target. */
function realish(p: string): string {
  let cur = p.replace(/^\/system\/volumes\/data(?=\/)/i, '')
  const rest: string[] = []
  for (;;) {
    try {
      return join(realpathSync(cur), ...rest.reverse())
    } catch {
      const up = dirname(cur)
      if (up === cur) return p
      rest.push(basename(cur))
      cur = up
    }
  }
}

/**
 * Whether a call that asks touches MAGI's own guards. It fails closed: `false` only when MAGI fully understands the call.
 * - Shell: a guard is a command MAGI cannot tokenise; an assignment prefix; any command not in QUOTABLE, or one whose arguments
 *   fail argsOk (a leading `cd <worktree root> &&` is ignored; any other `cd` is a guard); BAD_OPTS; any glob; any redirect that is not to `/dev/null` inside the worktree; any word naming GUARD_NAMES; any word with `/`,
 *   `~` or a `..` segment whose pieces (split on `@`, `=`, `:`; an http/https/ssh/git URL is left out only as curl's URL or git's remote argument) leave the worktree, are its root, a protected
 *   path or MAGI's data folder.
 * - Reads: only MAGI's data folder (case-insensitive, real path).
 * - Any other tool: the path it names; an edit tool without a path.
 */
function guardOf(tool: string, input: Record<string, unknown>, wt: string, dataDir?: string): boolean {
  const root = resolve(wt)
  const inside = (p: string) => p === root || p.startsWith(root + sep)
  const data = dataDir ? realish(resolve(dataDir)).toLowerCase() : null
  const secret = (p: string) => {
    if (p.toLowerCase().split(sep).includes('.magi')) return true
    if (data === null) return false
    const r = realish(p).toLowerCase()
    return r === data || r.startsWith(data + sep)
  }
  // `~` is resolved for the secrets check only: anything under home is outside the worktree anyway.
  const abs = (x: string) => (x.startsWith('~') ? resolve(homedir(), x.replace(/^~\/?/, '')) : resolve(root, x))
  const bad = (x: string) => {
    const p = abs(x)
    return !inside(p) || p === root || isGuarded(root, p) || secret(p)
  }
  // Ruling C1: an adapter's synthetic approval (`Codex:permissions`, `Codex:fileChange`, `Gemini:edit`…) or any other unknown shape: MAGI cannot read what it widens.
  if (tool.includes(':')) return true
  if (READ_TOOLS.includes(tool)) {
    const x = input.file_path ?? input.path
    return typeof x === 'string' && x !== '' && secret(abs(x))
  }
  if (tool !== 'Bash') {
    const x = input.file_path ?? input.notebook_path ?? input.path
    if (typeof x === 'string' && x !== '') return bad(x)
    return EDIT_TOOLS.includes(tool)
  }

  const tokens = tokenize(String(input.command ?? ''))
  if (!tokens) return true
  const parts: Array<{ tokens: Token[]; next: string }> = [{ tokens: [], next: '' }]
  for (const t of tokens) {
    if ('op' in t && SEPARATORS.has(t.op)) {
      parts.at(-1)!.next = t.op
      parts.push({ tokens: [], next: '' })
    } else parts.at(-1)!.tokens.push(t)
  }
  // `cd <worktree root> && …` (or `cd . && …`) at the start changes nothing.
  const first = parts[0].tokens
  if (parts.length > 1 && parts[0].next === '&&' && first.length === 2 && first.every((t) => 'word' in t && !t.glob)) {
    const [c, d] = first as Array<{ word: string }>
    if (c.word === 'cd' && !d.word.startsWith('~') && resolve(root, d.word) === root) parts.shift()
  }
  const wordBad = (w: string, url = false): boolean => {
    const local = url ? w.replace(REMOTE_URL, ' ') : w
    // A `~` at the start of a word or of a piece after `@`, `=`, `:` is a home folder; elsewhere only a revision (`HEAD~1`, tokenize) has one.
    if (/(^|[@=:\s])~/.test(local)) return true
    for (const piece of local.split(/[@=:\s]/)) {
      if (!piece) continue
      const segs = piece.toLowerCase().split('/')
      if (segs.some((x) => GUARD_NAMES.has(x) || isEnvFile(x) || x.endsWith('.gitignore') || x.endsWith('.gitattributes'))) return true
      const pathy = piece.includes('/') || segs.includes('..') || piece.startsWith('.')
      if (pathy && bad(piece)) return true
    }
    return false
  }
  for (const part of parts) {
    if (!part.tokens.length) return true
    const words: Word[] = []
    for (let i = 0; i < part.tokens.length; i++) {
      const t = part.tokens[i]
      if ('op' in t) {
        const target = part.tokens[++i]
        if (!target || 'op' in target || target.glob || target.rev) return true
        if (target.word !== '/dev/null' && (wordBad(target.word) || bad(target.word))) return true
      } else words.push(t)
    }
    if (!words.length) return true
    // A glob may match a protected path or the whole worktree (`rm -rf .*`, `rm -rf *`): the check cannot see what it matches.
    if (words.some((w) => w.glob)) return true
    if (words.some((w) => w.rev) && words[0].word !== 'git') return true
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0].word)) return true
    // An allowlist: a command not listed, or written with a path (`/bin/rm`), is a guard.
    const name = words[0].word
    const args = words.slice(1).map((w) => w.word)
    if (!QUOTABLE.has(name)) return true
    const urls = argsOk(name, args, inside, root, bad)
    if (!urls) return true
    const opts = BAD_OPTS[name]
    if (opts && args.some((a) => opts.test(a))) return true
    if (words.some((w, k) => wordBad(w.word, urls.has(k - 1)) || (w.word.startsWith('-') && optionValues(w.word).some((v) => wordBad(v))))) return true
  }
  return false
}

function decide(tool: string, input: Record<string, unknown>, wt: string): Decided {
  const root = resolve(wt)
  const inside = (p: string) => p === root || p.startsWith(root + sep)
  const guarded = (p: string) => isGuarded(root, p)
  const writable = (p: string | null): p is string => p !== null && inside(p) && !guarded(p)
  const at = (cwd: string, p: string) => (p.startsWith('~') ? null : resolve(cwd, p))
  const pathOf = (x: unknown) => (typeof x === 'string' && x ? resolve(root, x) : null)

  if (READ_TOOLS.includes(tool)) {
    const p = pathOf(input.file_path ?? input.path)
    return p === null || inside(p) ? { allow: true, writes: [] } : ASK
  }
  if (EDIT_TOOLS.includes(tool)) {
    const p = pathOf(input.file_path ?? input.notebook_path)
    return writable(p) ? { allow: true, writes: [p] } : ASK
  }
  if (tool !== 'Bash') return ASK

  const tokens = tokenize(String(input.command ?? ''))
  if (!tokens) return ASK
  // Each part with the separator that follows it.
  const parts: Array<{ tokens: Token[]; next: string }> = [{ tokens: [], next: '' }]
  for (const t of tokens) {
    if ('op' in t && SEPARATORS.has(t.op)) {
      parts.at(-1)!.next = t.op
      parts.push({ tokens: [], next: '' })
    } else parts.at(-1)!.tokens.push(t)
  }
  const writes: string[] = []
  let cwd = root
  for (const part of parts) {
    if (!part.tokens.length) return ASK
    const words: Word[] = []
    for (let i = 0; i < part.tokens.length; i++) {
      const t = part.tokens[i]
      if ('op' in t) {
        const target = part.tokens[++i]
        if (!target || 'op' in target || target.glob || target.rev) return ASK
        if (target.word === '/dev/null') continue
        const p = at(cwd, target.word)
        if (!writable(p)) return ASK
        writes.push(p)
      } else words.push(t)
    }
    if (!words.length || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0].word)) return ASK
    if (words.some((w) => w.rev) && words[0].word !== 'git') return ASK
    const cmd = words[0].word
    const args = words.slice(1).map((w) => w.word)
    const plain = words.slice(1).filter((w) => !w.word.startsWith('-'))
    const name = /^pip3?$/.test(basename(cmd)) ? 'pip' : cmd
    if (BAD_OPTS[name] && args.some((a) => BAD_OPTS[name].test(a))) return ASK
    // Every argument that looks like a path, also an option's value (`--file=…`, `-o…`), stays inside the worktree.
    const values = args.filter((a) => a.startsWith('-')).flatMap(optionValues)
    for (const a of [...plain.map((w) => w.word), ...values]) {
      if (a.startsWith('~')) return ASK
      if (a.includes('/') || a.startsWith('.')) {
        const p = at(cwd, a)
        if (!p || !inside(p)) return ASK
      }
    }
    if (cmd === 'cd') {
      // The new directory counts only when the next command runs after cd succeeded.
      // R2-2: bash looks a bare name up in CDPATH first; only ./x, ../x, /x, . and .. are read as written.
      if (args.length !== 1 || args[0].startsWith('-') || !/^(\.\.?|\.\.?\/.*|\/.*)$/.test(args[0]) || plain[0].glob || (part.next && part.next !== '&&')) return ASK
      if (linkOnPath(root, cwd, args[0])) return ASK
      const p = at(cwd, args[0])
      if (!p || !inside(p)) return ASK
      cwd = p
    } else if (LOOK.has(cmd)) {
      if (cmd === 'find' && args.some((a) => FIND_BAD.has(a))) return ASK
      // tail that follows a file never ends on its own.
      if (cmd === 'tail' && args.some((a) => /^(-[A-Za-z0-9]*[fF]|--follow)/.test(a))) return ASK
    } else if (FILES.has(cmd)) {
      if (!plain.length) return ASK
      // R2-3: cp -s makes symbolic links, which `ln` itself would ask for.
      if (cmd === 'cp' && args.some((a) => a === '--symbolic-link' || (a.startsWith('-') && !a.startsWith('--') && a.includes('s')))) return ASK
      for (const w of plain) {
        if (linkOnPath(root, cwd, w.word)) return ASK
        const p = at(cwd, w.word)
        // A glob may match what the check cannot see; the whole worktree has no safe version to go back to.
        if (w.glob || !writable(p) || (p === root && cmd !== 'mkdir' && cmd !== 'touch')) return ASK
        if (cmd !== 'mkdir' && cmd !== 'touch' && (holdsProtected(p) || viaLink(root, p))) return ASK
        writes.push(p)
      }
      for (const t of args.filter((a) => a.startsWith('-')).flatMap(targetValues)) {
        if (linkOnPath(root, cwd, t)) return ASK
        const p = at(cwd, t)
        if (!writable(p) || p === root || holdsProtected(p) || viaLink(root, p)) return ASK
        writes.push(p)
      }
    } else if (!allowedRunner(cmd, args, cwd, inside)) return ASK
    else if (cmd === 'git' && (args[0] === 'restore' || args[0] === 'checkout') && !pathspecsOk(root, cwd, words)) return ASK
  }
  return { allow: true, writes }
}

const STASH_OPTS = new Set(['-m', '--message', '--', '--stat'])

/** Tests, builds, installs into the worktree, and git that touches only the Magus's own work. */
function allowedRunner(cmd: string, args: string[], cwd: string, inside: (p: string) => boolean): boolean {
  const [a0, a1] = args
  switch (cmd) {
    case 'node':
      return args.includes('--test')
    case 'npm':
      return ['test', 't', 'run', 'install', 'i', 'ci'].includes(a0)
    case 'npx':
      return ['tsc', 'vitest', 'eslint', 'prettier'].includes(a0)
    case 'pytest':
      return true
    case 'python':
    case 'python3':
      return a0 === '-m' && a1 === 'pytest'
    case 'go':
      return ['test', 'build', 'vet'].includes(a0)
    case 'cargo':
      return ['test', 'build', 'check'].includes(a0)
    case 'git':
      if (args.some((a) => a === '--global' || a === '--system')) return false
      // Pathspec magic (`:/`, `:(top)…`) reaches the whole repo past the path check; `<rev>:../x` or `<rev>:/x` leaves the worktree.
      // `commit -F -m :/`: git reads `-m` as the value of -F/-C/-c/-t, so what follows is a pathspec: refuse those options (fix round M2).
      if (a0 === 'commit' && withoutMessages(a0, args.slice(1)).some((a) => /^-[A-Za-z]*[FCct]/.test(a) || /^--(file|reuse-message|reedit-message|template|fixup|squash)(=|$)/.test(a))) return false
      if (withoutMessages(a0, args.slice(1)).some((a) => !a.startsWith('-') && (a.startsWith(':') || /:(\/|\.\.(\/|$))/.test(a)))) return false
      if (GIT_SAFE.has(a0)) return true
      // The stash list is shared by every worktree of the project: only save, list or show.
      // Ruling D2: no option that takes the untracked or ignored files (`-u`, `-a`, `--include-untracked`, `--all`, nor any prefix or cluster of them): only these.
      if (a0 === 'stash') return (a1 === undefined || a1.startsWith('-') || ['push', 'list', 'show'].includes(a1)) && args.slice(1).every((a) => !a.startsWith('-') || STASH_OPTS.has(a))
      if (a0 === 'checkout') return a1 === '--'
      if (a0 === 'branch' || a0 === 'tag') return args.slice(1).every((a) => GIT_LIST.has(a))
      return false
    default: {
      // pip only from a virtualenv inside the worktree (e.g. .venv/bin/pip): the install stays local.
      if (!/^pip3?$/.test(basename(cmd)) || !cmd.includes('/')) return false
      return inside(resolve(cwd, cmd)) && a0 === 'install'
    }
  }
}
