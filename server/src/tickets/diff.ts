// Requirements watcher (spec 2026-12-08-requirements-watcher): the requirements snapshot against the Ticket now, field by field (title,
// description, attachments), the description line by line. Pure: no tracker, no store. The raw text goes to the Magi as it is (WORK-02).
import type { TicketSnapshot } from '../store/conversationTickets.js'

type File = TicketSnapshot['files'][number]
/** ' ' context, '-' only in the snapshot, '+' only in the Ticket now, '…' unchanged lines left out. */
export interface DiffLine { op: ' ' | '+' | '-' | '…'; text: string }
export interface TicketDiff {
  title?: { from: string; to: string }
  md?: DiffLine[]
  files?: { added: File[]; removed: File[] }
}

/** Context lines kept around each change. */
const CONTEXT = 2
/** Above this many LCS cells, the description is shown as all removed then all added (no quadratic work on huge texts). */
const MAX_CELLS = 4_000_000

const fileKey = (f: File) => `${f.name}\n${f.url}`
const norm = (s: TicketSnapshot) => JSON.stringify([s.title, s.md, s.files.map(fileKey)])

export const sameSnapshot = (a: TicketSnapshot, b: TicketSnapshot): boolean => norm(a) === norm(b)

/** The line edit from `a` to `b`, every line marked (LCS). */
function lineEdit(a: string[], b: string[]): DiffLine[] {
  if (a.length * b.length > MAX_CELLS) return [...a.map((text) => ({ op: '-' as const, text })), ...b.map((text) => ({ op: '+' as const, text }))]
  const n = a.length
  const m = b.length
  // lcs[i][j]: the longest common subsequence of a[i..] and b[j..].
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      out.push({ op: ' ', text: a[i] })
      i++
      j++
    } else if (j < m && (i === n || lcs[i][j + 1] > lcs[i + 1][j])) out.push({ op: '+', text: b[j++] })
    else out.push({ op: '-', text: a[i++] })
  }
  return out
}

/** Only the changed lines and CONTEXT lines around them; each run of left-out lines is one '…'. */
function withContext(lines: DiffLine[]): DiffLine[] {
  const keep = lines.map(() => false)
  lines.forEach((l, k) => {
    if (l.op === ' ') return
    for (let x = Math.max(0, k - CONTEXT); x <= Math.min(lines.length - 1, k + CONTEXT); x++) keep[x] = true
  })
  const out: DiffLine[] = []
  lines.forEach((l, k) => {
    if (keep[k]) out.push(l)
    else if (out.at(-1)?.op !== '…') out.push({ op: '…', text: '' })
  })
  return out
}

/** What changed from the snapshot `a` to the Ticket now `b`; null when nothing did. */
export function snapshotDiff(a: TicketSnapshot, b: TicketSnapshot): TicketDiff | null {
  const d: TicketDiff = {}
  if (a.title !== b.title) d.title = { from: a.title, to: b.title }
  if (a.md !== b.md) d.md = withContext(lineEdit(a.md.split('\n'), b.md.split('\n')))
  const before = new Set(a.files.map(fileKey))
  const after = new Set(b.files.map(fileKey))
  const added = b.files.filter((f) => !before.has(fileKey(f)))
  const removed = a.files.filter((f) => !after.has(fileKey(f)))
  if (added.length || removed.length) d.files = { added, removed }
  return d.title || d.md || d.files ? d : null
}

/** The fields a difference touches, as the Operations log names them (never their text). */
export const changedFields = (d: TicketDiff): string[] => [...(d.title ? ['title'] : []), ...(d.md ? ['description'] : []), ...(d.files ? ['attachments'] : [])]

/** The raw difference as the Magi read it: one section per changed field, `- ` the snapshot, `+ ` the Ticket now. */
export function diffText(d: TicketDiff): string {
  const parts: string[] = []
  if (d.title) parts.push(`Title:\n- ${d.title.from}\n+ ${d.title.to}`)
  if (d.md) parts.push(`Description:\n${d.md.map((l) => (l.op === '…' ? '…' : `${l.op} ${l.text}`)).join('\n')}`)
  if (d.files) parts.push(`Attachments:\n${[...d.files.removed.map((f) => `- ${f.name}: ${f.url}`), ...d.files.added.map((f) => `+ ${f.name}: ${f.url}`)].join('\n')}`)
  return parts.join('\n\n')
}
