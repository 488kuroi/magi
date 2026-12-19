import { SOURCES, type Source, type TicketRow } from './types.js'

/** Where each tracker's list stands: the page token it was fetched with and how many of its rows are already shown. */
export type Cursor = Partial<Record<Source, { token: string | null; skip: number } | 'done'>>
type Page = { rows: TicketRow[]; next: string | null }

export const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c)).toString('base64url')

export function decodeCursor(s: string | null | undefined): Cursor {
  if (!s) return {}
  try {
    const c = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as unknown
    if (!c || typeof c !== 'object' || Array.isArray(c)) return {}
    for (const [k, v] of Object.entries(c)) {
      if (!SOURCES.includes(k as Source)) return {}
      if (v === 'done') continue
      const ok =
        v && typeof v === 'object' && (v.token === null || typeof v.token === 'string') && Number.isInteger(v.skip) && v.skip >= 0
      if (!ok) return {}
    }
    return c as Cursor
  } catch {
    return {}
  }
}

const newer = (a: TicketRow, b: TicketRow) => b.updatedAt.localeCompare(a.updatedAt) || a.source.localeCompare(b.source)

/**
 * Merges each tracker's fetched page (fetched from `from[k].token`, its first `from[k].skip` rows already shown)
 * into one page of `size`, newest first. Each tracker keeps its own order, so what is taken is always a prefix
 * of its page. The page stops early when a tracker's fetched page is used up and it has more: its next page
 * may hold rows newer than the others' remaining ones. A tracker in `held` (it failed this time) keeps its place.
 */
export function mergePage(
  pages: Partial<Record<Source, Page>>,
  from: Cursor,
  size: number,
  held: Source[] = [],
): { rows: TicketRow[]; next: Cursor | null } {
  const active = SOURCES.filter((s) => pages[s])
  const pos: Partial<Record<Source, number>> = {}
  for (const s of active) {
    const c = from[s]
    pos[s] = c && c !== 'done' ? c.skip : 0
  }
  const rows: TicketRow[] = []
  while (rows.length < size) {
    let best: Source | null = null
    let stop = false
    for (const s of active) {
      const p = pages[s]!
      if (pos[s]! >= p.rows.length) {
        if (p.next !== null) stop = true
        continue
      }
      if (!best || newer(p.rows[pos[s]!]!, pages[best]!.rows[pos[best]!]!) < 0) best = s
    }
    if (stop || !best) break
    rows.push(pages[best]!.rows[pos[best]!]!)
    pos[best]!++
  }
  const next: Cursor = {}
  for (const s of SOURCES) {
    const p = pages[s]
    if (!p) {
      if (from[s] === 'done' || (held.includes(s) && from[s])) next[s] = from[s]!
      continue
    }
    const c = from[s]
    const token = c && c !== 'done' ? c.token : null
    if (pos[s]! >= p.rows.length) next[s] = p.next === null ? 'done' : { token: p.next, skip: 0 }
    else next[s] = { token, skip: pos[s]! }
  }
  return { rows, next: Object.values(next).every((v) => v === 'done') ? null : next }
}
