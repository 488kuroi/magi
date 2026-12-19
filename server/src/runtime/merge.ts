import type { MagusId } from '../agents/types.js'
import { IDS } from './roles.js'

/** Spec 2026-11-16-one-merged-version: at most 3 merge rounds (ticket 08's limit). */
export const MERGE_ROUNDS = 3
/**
 * Characters of diff (file lists and notes included) one ask holds, all its versions together (quick fix Q4, fix round 1 I2): about
 * 30–35k tokens, so a score or check ask stays well under 50k tokens. 20000 per version had left a checker unable to verify the merge.
 */
export const ASK_LIMIT = 120_000
/**
 * The same for the merge ask, smaller: it is re-sent every round in the integrator's session (score ask + 3 merge asks ≈ 264 000
 * characters, under 80k tokens) and the integrator may read the rest with git show.
 */
export const MERGE_ASK_LIMIT = 48_000
/** A list of paths in a prompt names at most this many, and spends at most LIST_CHARS characters on them (fix round 1, I1). */
const LIST_MAX = 50
const LIST_CHARS = 4_000

export interface VersionInfo { magus: MagusId; branch: string; commit: string; diff: string }
export interface Improvement { from: MagusId; what: string; status: 'applied' | 'rejected'; why: string }
/** scorer → (scored → 0..100); null = the scorer gave no valid scores. */
export type PeerScores = Partial<Record<MagusId, Partial<Record<MagusId, number>> | null>>

const up = (id: MagusId) => id.toUpperCase()
const isId = (x: unknown): x is MagusId => IDS.includes(x as MagusId)
/** Index of the brace closing the one at `i` (strings respected), or -1. */
const closing = (s: string, i: number) => {
  let depth = 0
  let str = false
  let esc = false
  for (let k = i; k < s.length; k++) {
    const c = s[k]
    if (str) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') str = false
    } else if (c === '"') str = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return k
  }
  return -1
}
/** The last JSON object in the text that holds `key`: braces in the prose around it do not hide it. */
const jsonIn = (text: unknown, key: string): any => {
  const s = String(text ?? '')
  let found: any = null
  for (let i = s.indexOf('{'); i >= 0; i = s.indexOf('{', i + 1)) {
    const end = closing(s, i)
    if (end < 0) continue
    try {
      const j = JSON.parse(s.slice(i, end + 1))
      if (j && typeof j === 'object' && key in j) found = j
    } catch {
      // not JSON: prose braces
    }
  }
  return found
}
const score = (x: unknown) => {
  const n = Math.round(Number(x))
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null
}

const ESCAPES: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, '\\': 92 }
/** A path as git prints it: a C-quoted one ("…", with \ooo octal bytes and \n, \t, \", \\) is unquoted (S-16). */
function unquote(p: string): string {
  if (p.length < 2 || !p.startsWith('"') || !p.endsWith('"')) return p
  const chars = Array.from(p.slice(1, -1))
  const bytes: number[] = []
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'))
      continue
    }
    const n = chars[++i] ?? ''
    if (/[0-7]/.test(n)) {
      let oct = n
      while (oct.length < 3 && /[0-7]/.test(chars[i + 1] ?? '')) oct += chars[++i]
      bytes.push(parseInt(oct, 8))
    } else bytes.push(ESCAPES[n] ?? n.charCodeAt(0))
  }
  return Buffer.from(bytes).toString('utf8')
}

/** `a/<p>` or `b/<p>` (quoted or not) → `<p>`. */
const side = (raw: string, prefix: 'a/' | 'b/'): string | null => {
  const p = unquote(raw)
  return p.startsWith(prefix) ? p.slice(2) : null
}

/**
 * A file section's path: where the file is now (S-16). Taken from the lines that hold one path each (`rename to`, `copy to`, `+++ b/`, for a
 * deletion `--- a/`), never by splitting the header at ' b/' (wrong for `a b/c`); a section without them (binary, mode only) has the
 * same path on both sides of its header.
 */
function pathOf(text: string): string {
  const lines = text.split('\n')
  const head = lines[0].slice('diff --git '.length)
  let plus: string | null = null
  let minus: string | null = null
  for (const l of lines.slice(1)) {
    if (l.startsWith('@@') || l.startsWith('Binary files ')) break
    if (l.startsWith('rename to ')) return unquote(l.slice('rename to '.length))
    // Review part 1 Minor 7: a copy (diff -C) names its new path the same way.
    if (l.startsWith('copy to ')) return unquote(l.slice('copy to '.length))
    if (l.startsWith('+++ ')) plus = l.slice(4)
    else if (l.startsWith('--- ')) minus = l.slice(4)
  }
  const b = plus !== null ? side(plus, 'b/') : null
  if (b !== null) return b
  const a = minus !== null ? side(minus, 'a/') : null
  if (a !== null) return a
  if (head.startsWith('"')) {
    // Two quoted halves (or one quoted, one not): the second one is where the file is now.
    const end = head.indexOf('" ', 1)
    if (end > 0) return side(head.slice(end + 2), 'b/') ?? unquote(head.slice(end + 2))
  }
  // `a/<p> b/<p>`: both halves are the same path.
  const n = (head.length - 5) / 2
  if (Number.isInteger(n) && n > 0 && head.startsWith('a/') && head.slice(n + 2, n + 5) === ' b/' && head.slice(2, n + 2) === head.slice(n + 5)) return head.slice(2, n + 2)
  const at = head.lastIndexOf(' b/')
  return at < 0 ? head : head.slice(at + 3)
}

/** One file's section of a `git diff` and its path (where the file is now). */
function sections(diff: string): Array<{ path: string; text: string }> {
  const starts: number[] = []
  const re = /^diff --git /gm
  for (let m = re.exec(diff); m; m = re.exec(diff)) starts.push(m.index)
  return starts.map((at, k) => {
    const text = diff.slice(at, k + 1 < starts.length ? starts[k + 1] : diff.length).replace(/\n$/, '')
    return { path: pathOf(text), text }
  })
}

/** The files a diff changes, in its order. */
export function filesOf(diff: string): string[] {
  return sections(diff).map((x) => x.path)
}

/** The first paths of a list, bounded in count and characters; `more(k)` says what is left (fix round 1, I1). */
export function bounded(items: string[], more: (k: number) => string): string[] {
  const out: string[] = []
  let used = 0
  for (const x of items) {
    if (out.length >= LIST_MAX || used + x.length > LIST_CHARS) break
    out.push(x)
    used += x.length + 2
  }
  return out.length < items.length ? [...out, more(items.length - out.length)] : out
}

/**
 * The diff as a prompt shows it, in at most `limit` characters (quick fix Q4, fix round 1): the list of changed files first (bounded,
 * "and K more files"), then whole file diffs while they fit (a large file is skipped, later smaller ones still kept), then a closing
 * line naming what was left out (bounded too). Never a silent cut, never half a file. With a small limit (S-20) the list goes first,
 * then the file diffs; what still does not fit is a short note (cut to the limit as the very last resort).
 */
export function cutDiff(diff: string, commit: string, limit: number): string {
  const files = sections(diff)
  const list = files.length ? `Files changed (${files.length}): ${bounded(files.map((f) => f.path), (k) => `and ${k} more files`).join(', ')}\n` : ''
  if (list.length + diff.length <= limit) return list + diff
  const note = (what: string, how: string) => `[Not shown, to keep this ask within its size limit (${limit} characters for this version): ${what}. ${how}]`
  const fit = (text: string) => (text.length <= limit ? text : text.slice(0, limit))
  if (!files.length) {
    const tail = (keep: number) => `\n${note(`the last ${diff.length - keep} characters of this diff`, `Read them with git show ${commit}.`)}`
    const keep = Math.max(0, Math.min(limit - 300, limit - tail(0).length))
    return fit(`${diff.slice(0, keep)}${tail(keep)}`)
  }
  const whole = cutFiles(files, list, commit, limit, note)
  if (whole.length <= limit) return whole
  const noList = cutFiles(files, '', commit, limit, note)
  if (noList.length <= limit) return noList
  return fit(note(`the diff of ${files.length} files`, `Read it with git show ${commit}.`))
}

/** cutDiff's file-by-file cut, after `list`. */
function cutFiles(files: Array<{ path: string; text: string }>, list: string, commit: string, limit: number, note: (what: string, how: string) => string): string {
  // Room for the closing line: its list is bounded by LIST_CHARS plus the sizes and words around it.
  let room = Math.max(0, limit - list.length - (LIST_CHARS + LIST_MAX * 24 + 400))
  const shown: string[] = []
  const left: Array<{ path: string; size: number }> = []
  for (const f of files) {
    if (f.text.length + 1 <= room) {
      shown.push(f.text)
      room -= f.text.length + 1
    } else left.push({ path: f.path, size: f.text.length })
  }
  // How many left-out files are named one by one (same bound as the list); the rest are counted.
  const n = bounded(left.map((f) => f.path), () => '').filter(Boolean).length
  const rest = left.slice(n)
  const parts = left.slice(0, n).map((f) => `${f.path} (${f.size} characters)`)
  if (rest.length) parts.push(`and ${rest.length} more files (${rest.reduce((a, f) => a + f.size, 0)} characters)`)
  return `${list}${shown.join('\n')}${shown.length ? '\n' : ''}${note(`the diff of ${parts.join(', ')}`, `Read it with git show ${commit} -- <file>.`)}`
}

/** The changer with the highest total from the other Magi; missing scores count 0; ties go to the first in IDS order. */
export function pickIntegrator(changers: MagusId[], scores: PeerScores): MagusId {
  const total = (id: MagusId) => IDS.filter((s) => s !== id).reduce((a, s) => a + (scores[s]?.[id] ?? 0), 0)
  return IDS.filter((id) => changers.includes(id)).reduce((best, id) => (total(id) > total(best) ? id : best))
}

export function parseScores(text: unknown, expected: MagusId[]): Partial<Record<MagusId, { score: number; why: string }>> | null {
  const raw = jsonIn(text, 'scores')?.scores
  if (!raw || typeof raw !== 'object') return null
  // The prompts name the Magi in capitals; a Magus may answer that way.
  const j = Object.fromEntries(Object.entries(raw).map(([k, x]) => [k.toLowerCase(), x])) as Record<string, any>
  const out: Partial<Record<MagusId, { score: number; why: string }>> = {}
  for (const id of expected) {
    const n = score(j[id]?.score)
    if (n === null) return null
    out[id] = { score: n, why: String(j[id]?.why ?? '') }
  }
  return out
}

export function parseImprovements(text: unknown): Improvement[] | null {
  const list = jsonIn(text, 'improvements')?.improvements
  if (!Array.isArray(list)) return null
  const out: Improvement[] = []
  for (const x of list) {
    const from = String(x?.from ?? '').toLowerCase()
    // 2026-12-19: the ask says an improvement the version already has "counts as applied, with "already present" as why"; a Magus
    // that writes "already present" as the status means the same (Conversation 761d0a5a: the whole list was refused for it).
    const present = String(x?.status ?? '').trim().toLowerCase() === 'already present'
    const status = present ? 'applied' : x?.status
    const why = String(x?.why ?? '').trim() || (present ? 'already present' : '')
    if (!isId(from) || (status !== 'applied' && status !== 'rejected') || (status === 'rejected' && !why)) return null
    out.push({ from, what: String(x.what ?? ''), status, why })
  }
  return out
}

/**
 * The versions of one ask within one budget (fix round 1, I2): the smallest first, each gets an equal share of what is left, so what
 * a small version does not use goes to the larger ones.
 */
function blocks(versions: VersionInfo[], budget: number): string[] {
  const out = new Map<VersionInfo, string>()
  let left = budget
  const bySize = [...versions].sort((a, b) => a.diff.length - b.diff.length)
  bySize.forEach((v, k) => {
    const head = `<version magus="${up(v.magus)}" branch="${v.branch}" commit="${v.commit}">\n`
    const share = Math.floor(left / (bySize.length - k)) - head.length - 12
    const text = `${head}${cutDiff(v.diff, v.commit, Math.max(share, 1_000))}\n</version>`
    out.set(v, text)
    left -= text.length
  })
  return versions.map((v) => out.get(v)!)
}

/** S-18: the cut-diff notes say "read it with git show"; the score and check asks allow exactly that. */
const READ_ONLY = 'Do not use any tool, except a read-only `git show <commit>` to read what a diff here leaves out.'

export function scoreAsk(question: string, others: VersionInfo[]): string {
  return [
    "The Magi changed files to answer the operator's question:",
    `<question>\n${question}\n</question>`,
    'These are the other Magi\'s versions, each as a diff from the last published version (it may hold work from an earlier turn that was never published):',
    ...blocks(others, ASK_LIMIT),
    "From your role's perspective, score each version 0–100 for how well it meets the question. Do not score your own.",
    `${READ_ONLY} Answer ONLY with JSON: {"scores":{${others.map((v) => `"${v.magus}":{"score":<0-100>,"why":"<one short sentence>"}`).join(',')}}}`,
  ].join('\n')
}

/**
 * The integrator's merge ask. `services`: MAGI has a service port pool, so the integrator is told to declare the merged service
 * (spec 2026-12-04-reachable-services §5; review I3: otherwise it is never declared).
 */
export function mergeAsk(question: string, own: VersionInfo, others: VersionInfo[], objections: Array<{ magus: MagusId; why: string }>, services = false): string {
  return [
    "You are merging the Magi's versions into ONE version that holds every improvement from all of them.",
    `<question>\n${question}\n</question>`,
    // S-01: the integrator had rejected what the question asked each Magus to add ("not an improvement").
    'A change the question asks for is a requirement: keep it, never reject it as not an improvement.',
    `Start from your own version: it is already in your worktree (branch ${own.branch}, commit ${own.commit}). Add every improvement of the other versions to it.`,
    'The other versions are commits in this same repository: you can read them with git show <commit>.',
    ...blocks(others, MERGE_ASK_LIMIT),
    // R2 (user, 2026-12-04): a merge kept counter-app/ and contatore/, two copies of the same app.
    "When the versions put the same thing in different folders (or files), keep ONE: the best of them, with the others' improvements ported into it. Do not keep both.",
    ...(objections.length
      ? ['The other Magi checked your last merge and object:', ...objections.map((o) => `- ${up(o.magus)}: ${o.why}`), 'Fix the merge for these objections.']
      : []),
    ...(services
      ? ['You are the integrator. If the merged result is a service the user should reach (web app, API, database), call magi_declare_service with its name, cwd and command (listening on $HOST:$PORT) before you finish; if it is no service, call it with only none: true (that drops the services you proposed in your answer).']
      : []),
    'List every improvement of the other versions, one by one. For each one say "applied" or "rejected"; a rejection needs a written reason. Something your version already has counts as applied, with "already present" as why.',
    'End with a final answer that is ONLY this JSON: {"improvements":[{"from":"<magus>","what":"<one line>","status":"applied|rejected","why":"<reason, required when rejected>"}]}',
  ].join('\n')
}

/**
 * A checker's ask. `question` (S-01): what the operator asked, so a dropped requirement scores below 50. `round` (S-19): after round 1
 * the smaller merge budget, since every round's ask stays in the checker's session.
 */
export function checkAsk(
  merged: VersionInfo,
  own: VersionInfo,
  list: Improvement[],
  services: Array<{ name: string; cwd: string; command: string }> = [],
  opts: { question?: string; round?: number } = {},
): string {
  const [mergedBlock, ownBlock] = blocks([merged, own], (opts.round ?? 1) > 1 ? MERGE_ASK_LIMIT : ASK_LIMIT)
  return [
    ...(opts.question !== undefined ? ['The operator asked:', `<question>\n${opts.question}\n</question>`] : []),
    `${up(merged.magus)} merged the Magi's versions into one. This is the merged version, as a diff from the last published version:`,
    mergedBlock,
    'This is its list of the improvements it applied or rejected:',
    ...list.map((i) => `- from ${up(i.from)}: ${i.what} — ${i.status}${i.why ? ` (${i.why})` : ''}`),
    // Review M4 (task 4): the command MAGI runs from the merged branch is part of the merged version.
    ...(services.length
      ? [`${up(merged.magus)} declared the services MAGI runs from the merged version once it is published (name, folder, command):`, ...services.map((x) => `- ${x.name}, in ${x.cwd}: ${x.command}`)]
      : []),
    'This is your own version:',
    ownBlock,
    'How far are your own improvements in the merged version, from 0 (none) to 100 (all)? A rejection whose reason you accept does not lower the score.',
    'Score below 50 when the merge drops something the question requires.',
    `${READ_ONLY} Answer ONLY with JSON: {"agreement": <0-100>, "why": "<one short sentence>"}`,
  ].join('\n')
}

/**
 * The merge outcome for the Synthesizer. With a merged version it carries that result's facts (quick fix Q3): the files it changes and
 * each improvement applied or rejected, so the reply describes the one merged result, not the three separate answers.
 */
export function mergeSummary(r: { branch: string; folder?: boolean; integrator: MagusId; list: Improvement[]; files: string[] } | { blocked: string }): string {
  if ('blocked' in r) return `\n<merge_result>\nThere is no merged version: ${r.blocked}\n</merge_result>`
  const applied = r.list.filter((i) => i.status === 'applied').length
  return [
    '',
    '<merge_result>',
    // S-07 ruling 15: a plain folder has no branch for the user.
    `${up(r.integrator)} merged the versions ${r.folder ? 'into the merged version MAGI keeps of this folder (applied to the folder only when the user presses Apply)' : `on branch ${r.branch}`}: ${applied} applied, ${r.list.length - applied} rejected.`,
    '<merged_files>',
    ...bounded(r.files, (k) => `… and ${k} more files`),
    '</merged_files>',
    '<improvements>',
    ...r.list.map((i) => `- from ${up(i.from)}: ${i.what} — ${i.status}${i.status === 'rejected' && i.why ? ` (${i.why})` : ''}`),
    '</improvements>',
    '</merge_result>',
  ].join('\n')
}
