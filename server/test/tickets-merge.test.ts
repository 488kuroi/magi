import { describe, expect, test } from 'vitest'
import { type Cursor, decodeCursor, encodeCursor, mergePage } from '../src/tickets/merge.js'
import type { Source, TicketRow } from '../src/tickets/types.js'

const row = (source: Source, key: string, minute: number): TicketRow => ({
  source,
  key,
  title: key,
  status: 'Todo',
  assignee: null,
  updatedAt: new Date(Date.UTC(2026, 10, 14, 0, minute)).toISOString(),
  url: `https://x/${key}`,
})
const keys = (rows: TicketRow[]) => rows.map((r) => r.key)

describe('mergePage', () => {
  test('two sorted pages interleave newest first; both done gives no next cursor', () => {
    const r = mergePage(
      {
        linear: { rows: [row('linear', 'L5', 5), row('linear', 'L3', 3), row('linear', 'L1', 1)], next: null },
        jira: { rows: [row('jira', 'J4', 4), row('jira', 'J2', 2)], next: null },
      },
      {},
      10,
    )
    expect(keys(r.rows)).toEqual(['L5', 'J4', 'L3', 'J2', 'L1'])
    expect(r.next).toBeNull()
  })

  test('a tracker whose last page is all shown becomes done; the other keeps its place', () => {
    const r = mergePage(
      {
        linear: { rows: [row('linear', 'L9', 9), row('linear', 'L8', 8)], next: null },
        jira: { rows: [row('jira', 'J7', 7), row('jira', 'J6', 6), row('jira', 'J5', 5)], next: 'j-page-2' },
      },
      {},
      3,
    )
    expect(keys(r.rows)).toEqual(['L9', 'L8', 'J7'])
    expect(r.next).toEqual({ linear: 'done', jira: { token: null, skip: 1 } })
  })

  test('rows already shown from a page are skipped', () => {
    const r = mergePage({ jira: { rows: [row('jira', 'J7', 7), row('jira', 'J6', 6), row('jira', 'J5', 5)], next: null } }, { linear: 'done', jira: { token: null, skip: 1 } }, 25)
    expect(keys(r.rows)).toEqual(['J6', 'J5'])
    expect(r.next).toBeNull()
  })

  test('the page stops where a tracker runs out of its fetched page, so nothing newer is passed over', () => {
    const r = mergePage(
      {
        linear: { rows: [row('linear', 'L9', 9)], next: 'l2' },
        jira: { rows: [row('jira', 'J8', 8), row('jira', 'J1', 1)], next: null },
      },
      {},
      10,
    )
    // L9 is taken, then Linear's fetched page is used up while it has more: its next page may hold rows newer than J8.
    expect(keys(r.rows)).toEqual(['L9'])
    expect(r.next).toEqual({ linear: { token: 'l2', skip: 0 }, jira: { token: null, skip: 0 } })
  })

  test('equal update times: by source, then the tracker keeps its own order', () => {
    const r = mergePage(
      {
        linear: { rows: [row('linear', 'L-2', 5), row('linear', 'L-1', 5)], next: null },
        jira: { rows: [row('jira', 'J-1', 5)], next: null },
      },
      {},
      10,
    )
    expect(keys(r.rows)).toEqual(['J-1', 'L-2', 'L-1'])
  })

  test('Load more over fixed tracker pages shows every row exactly once, in order', () => {
    const all: Record<Source, TicketRow[]> = {
      linear: [30, 29, 25, 25, 20, 12, 11, 10, 3].map((m, i) => row('linear', `L${i}`, m)),
      jira: [28, 27, 26, 25, 19, 18, 2, 1].map((m, i) => row('jira', `J${i}`, m)),
    }
    // Each tracker serves pages of 3; the token is the offset.
    const fetch = (s: Source, token: string | null) => {
      const at = token ? Number(token) : 0
      const rows = all[s].slice(at, at + 3)
      return { rows, next: at + 3 < all[s].length ? String(at + 3) : null }
    }
    let cursor: Cursor | null = {}
    const shown: TicketRow[] = []
    for (let guard = 0; cursor && guard < 50; guard++) {
      const from: Cursor = decodeCursor(encodeCursor(cursor))
      const pages: Partial<Record<Source, { rows: TicketRow[]; next: string | null }>> = {}
      for (const s of ['linear', 'jira'] as Source[]) {
        const c = from[s]
        if (c === 'done') continue
        pages[s] = fetch(s, c?.token ?? null)
      }
      const r = mergePage(pages, from, 4)
      shown.push(...r.rows)
      cursor = r.next
    }
    const expected = [...all.linear, ...all.jira].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.source.localeCompare(b.source))
    expect(keys(shown)).toEqual(keys(expected))
    expect(new Set(keys(shown)).size).toBe(shown.length)
  })
})

describe('cursor encoding', () => {
  test('round trip and garbage', () => {
    const c: Cursor = { linear: 'done', jira: { token: 'abc', skip: 2 } }
    expect(decodeCursor(encodeCursor(c))).toEqual(c)
    expect(decodeCursor('garbage')).toEqual({})
    expect(decodeCursor(null)).toEqual({})
    expect(decodeCursor(Buffer.from('{"linear":{"token":5}}').toString('base64url'))).toEqual({})
  })
})
