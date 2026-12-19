// Apply to folder (server S-07, spec 2026-12-04-plain-folder-projects): in a Conversation on a folder without git, MAGI keeps the
// merged version itself and the user takes it with one button. The card's view as GET /api/conversations/:id/folder-changes sends
// it, the button, the changed-file list and what POST /api/conversations/:id/apply answered.

import { t, tn } from '../../i18n/index.ts'

export type ChangeStatus = 'A' | 'M' | 'D'
export interface FolderChange {
  path: string
  status: ChangeStatus
}
/** server/src/hub.ts folderChanges. */
export interface FolderView {
  kind: 'folder' | 'git'
  /** The merged version's commit the list was read from; null before the first merge. */
  sha: string | null
  changes: FolderChange[]
  applied: boolean
}
/** server/src/runtime/folderStore.ts ApplyResult. */
export type ApplyResult = { ok: true; written: number } | { ok: false; conflicts: Array<{ path: string; why: string }>; stale?: true; error?: string }

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const STATUSES: readonly string[] = ['A', 'M', 'D']

/** The server's answer, checked; null when it is not one (the card then shows nothing). A change of another shape is dropped. */
export function parseFolderView(json: unknown): FolderView | null {
  if (!json || typeof json !== 'object') return null
  const j = json as Record<string, unknown>
  if (j.kind !== 'folder' && j.kind !== 'git') return null
  if (j.sha !== null && (typeof j.sha !== 'string' || !SHA.test(j.sha))) return null
  if (!Array.isArray(j.changes) || typeof j.applied !== 'boolean') return null
  const changes = j.changes.filter((c): c is FolderChange => !!c && typeof c.path === 'string' && STATUSES.includes(c.status))
  return { kind: j.kind, sha: j.sha as string | null, changes: changes.map((c) => ({ path: c.path, status: c.status })), applied: j.applied }
}

/** The card's button: none for a git Conversation, before a merge or with nothing to write; "Applied" once this version is applied. */
export function folderButton(v: FolderView | null): { show: boolean; label: string; disabled: boolean } {
  if (!v || v.kind !== 'folder' || !v.sha || v.changes.length === 0) return { show: false, label: '', disabled: true }
  return v.applied ? { show: true, label: t('magi.folder.appliedBtn'), disabled: true } : { show: true, label: t('magi.folder.apply'), disabled: false }
}

export const changesSummary = (v: FolderView) => tn('magi.folder.changed', v.changes.length)
/** One row of the list: A (added), M (modified) or D (deleted), then the path. */
export const changeLine = (c: FolderChange) => `${c.status}  ${c.path}`

/** What the card says after Apply: the outcome, and one line per colliding path with its reason. */
export function applyMessage(r: ApplyResult): { ok: boolean; text: string; lines: string[] } {
  if (r.ok) return { ok: true, text: r.written ? tn('magi.folder.written', r.written) : t('magi.folder.already'), lines: [] }
  if (r.stale) return { ok: false, text: t('magi.folder.stale'), lines: [] }
  const n = r.conflicts.length
  return {
    ok: false,
    text: n ? tn('magi.folder.collide', n) : t('magi.folder.refused', { why: r.error ?? t('magi.folder.serverRefused') }),
    lines: r.conflicts.map((c) => `${c.path}: ${c.why}`),
  }
}

/** A stored event after which the card reads the changes again: a merge of a plain-folder Conversation, or an Apply. */
export const refreshesFolder = (e: { type: string; folder?: unknown }) => (e.type === 'merge-done' && e.folder === true) || e.type === 'folder-applied'

/**
 * The card's reads (review m9): one request at a time per page, and a refresh asked while one runs is folded into one more after it,
 * so the replay of many stored merges costs two requests and the answers land in order. An answer for a Conversation left meanwhile
 * is dropped; `setConv` empties the card at once.
 */
export function createFolderSync(fetchFn: (url: string) => Promise<Response>, set: (v: FolderView | null) => void) {
  let conv: string | null = null
  let running = false
  let again = false
  async function refresh(): Promise<void> {
    if (!conv) return
    if (running) {
      again = true
      return
    }
    running = true
    try {
      do {
        again = false
        const at: string | null = conv
        if (!at) break
        try {
          const res = await fetchFn(`/api/conversations/${at}/folder-changes`)
          if (res.ok) {
            const v = parseFolderView(await res.json())
            if (conv === at) set(v)
          }
        } catch {
          // unreachable: the card stays as it was; the stream's reconnect says the server is gone
        }
      } while (again)
    } finally {
      running = false
    }
  }
  return {
    refresh,
    setConv(c: string | null) {
      if (c === conv) return
      conv = c
      set(null)
    },
  }
}
