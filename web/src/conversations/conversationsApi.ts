// The Conversations page against the MAGI server (server/src/http.ts): GET /api/conversations, POST /api/conversations,
// DELETE /api/conversations/:id, POST /api/conversations/:id/archive and /unarchive. A Conversation opens on the home through `?c=<id>` (useMagi reads it once per page load).
// The `.ts` extension lets node --test load this file without a bundler.
import { getLanguage, t } from '../i18n/index.ts'
import { apiFetch } from '../shell/authApi.ts'
import type { TicketLink } from '../tickets/ticketLink.ts'

/** One row as the server lists it (server/src/store/conversations.ts ConversationRow). */
export interface ConversationRow {
  id: string
  /** The first message's start, or '' before any message. */
  title: string
  status: 'active' | 'archived'
  updatedAt: string
  /** The last reply or message. */
  lastLine: string
  /** The linked Ticket (spec 2026-12-08-ticket-to-conversation), or null. */
  ticket?: TicketLink | null
  /** A changed-Ticket notice waiting for the user (spec 2026-12-08-requirements-watcher), or null. */
  notice?: 'pending' | 'review' | null
}

/** Client-built messages, read when needed (the language may change). */
const unreachable = () => t('conversations.unreachable')
const whyOf = async (res: Response) => ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? t('conversations.serverError', { status: res.status })

export async function listConversations(): Promise<{ rows: ConversationRow[] } | { error: string }> {
  try {
    const res = await apiFetch('/api/conversations')
    return res.ok ? { rows: (await res.json()) as ConversationRow[] } : { error: await whyOf(res) }
  } catch {
    return { error: unreachable() }
  }
}

/** "+ New conversation": its id, or why not. `project`: the Project picked (spec 2026-12-18-several-projects); none = the Project in use. */
export async function createConversation(project?: string): Promise<{ id: string } | { error: string }> {
  try {
    const res = await apiFetch('/api/conversations', project ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project }) } : { method: 'POST' })
    return res.ok ? { id: ((await res.json()) as { id: string }).id } : { error: await whyOf(res) }
  } catch {
    return { error: unreachable() }
  }
}

/** Deletes a Conversation (messages, files, sessions): null when done, else why not. */
export async function deleteConversation(id: string): Promise<string | null> {
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' })
    return res.ok ? null : await whyOf(res)
  } catch {
    return unreachable()
  }
}

/** Archive (the Archived tab) or Unarchive (back to Active): null when done, else why not. */
async function setArchived(id: string, op: 'archive' | 'unarchive'): Promise<string | null> {
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(id)}/${op}`, { method: 'POST' })
    return res.ok ? null : await whyOf(res)
  } catch {
    return unreachable()
  }
}
export const archiveConversation = (id: string) => setArchived(id, 'archive')
export const unarchiveConversation = (id: string) => setArchived(id, 'unarchive')

/** The home with this Conversation open: `?c=<id>`, the rest of the query kept. */
export function openHref(current: string, id: string): string {
  const url = new URL(current)
  url.searchParams.set('c', id)
  url.hash = '#/'
  return url.toString()
}

const DAY = 86_400_000
const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()

/** English keeps en-GB; the other languages write the weekday and month in their own language. */
export const dateLocale = () => (getLanguage() === 'en' ? 'en-GB' : getLanguage())

/** "Today 09:05", "Yesterday 23:59", "Tue 3 Nov" this year, else "3 Nov 2025" (local time; words in the current language). */
export function whenOf(iso: string, now = new Date()): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const days = Math.round((startOf(now) - startOf(d)) / DAY)
  if (days === 0) return t('conversations.today', { time: hhmm(d) })
  if (days === 1) return t('conversations.yesterday', { time: hhmm(d) })
  const month = d.toLocaleString(dateLocale(), { month: 'short' })
  if (d.getFullYear() === now.getFullYear()) return `${d.toLocaleString(dateLocale(), { weekday: 'short' })} ${d.getDate()} ${month}`
  return `${d.getDate()} ${month} ${d.getFullYear()}`
}

export const matches = (c: ConversationRow, q: string) => {
  const s = q.trim().toLowerCase()
  return !s || [c.title, c.lastLine].some((x) => x.toLowerCase().includes(s))
}

/** The Project in use (GET /api/project): its name is its folder's name unless the user gave another. */
export interface ProjectInfo {
  id: string
  name: string
  folder: string
  /** Git repository or plain folder; null where the server did not look (a folder outside the share, or gone). */
  kind?: 'git' | 'folder' | null
}

export async function getProject(): Promise<{ project: ProjectInfo } | { error: string }> {
  try {
    const res = await apiFetch('/api/project')
    return res.ok ? { project: (await res.json()) as ProjectInfo } : { error: await whyOf(res) }
  } catch {
    return { error: unreachable() }
  }
}
