// Requirements watcher (spec 2026-12-08-requirements-watcher): the notice of a changed Ticket above the home console, its diff, the
// answers (Notify the Magi / Ignore, then Confirm update) and the Conversations page's mark. `.ts` extensions: node --test loads it.
import { t } from '../i18n/index.ts'
import { apiFetch } from '../shell/authApi.ts'

/** server/src/tickets/diff.ts TicketDiff. */
export interface DiffLine { op: ' ' | '+' | '-' | '…'; text: string }
export interface TicketDiff {
  title?: { from: string; to: string }
  md?: DiffLine[]
  files?: { added: Array<{ name: string; url: string }>; removed: Array<{ name: string; url: string }> }
}
export interface Notice {
  /** pending: waiting for Notify or Ignore; review: the Magi were notified, waiting for Confirm update. */
  state: 'pending' | 'review'
  source: 'jira' | 'linear'
  key: string
  diff: TicketDiff | null
}
export type NoticeAnswer = 'notify' | 'ignore' | 'confirm'

const TRACKER = { jira: 'Jira', linear: 'Linear' } as const

/** A `ticket-notice` stream event: the notice, null when it was answered or withdrawn; undefined for any other event. */
export function noticeOfEvent(e: { type: string; [k: string]: unknown }): Notice | null | undefined {
  if (e.type !== 'ticket-notice') return undefined
  if (e.state === 'none') return null
  if ((e.state !== 'pending' && e.state !== 'review') || (e.source !== 'jira' && e.source !== 'linear') || typeof e.key !== 'string') return undefined
  return { state: e.state, source: e.source, key: e.key, diff: (e.diff as TicketDiff | undefined) ?? null }
}

/** "Ticket KAN-31 changed in Jira". */
export const noticeHead = (n: Pick<Notice, 'source' | 'key'>) => t('tickets.noticeHead', { key: n.key, tracker: TRACKER[n.source] })

/** One row per diff line, by field: the title's old and new, the description's lines, the attachments added (+) and removed (-). */
export function diffRows(d: TicketDiff | null): Array<{ field: string; op: DiffLine['op']; text: string }> {
  if (!d) return []
  const [title, description, attachments] = [t('tickets.field.title'), t('tickets.field.description'), t('tickets.field.attachments')]
  return [
    ...(d.title ? [{ field: title, op: '-' as const, text: d.title.from }, { field: title, op: '+' as const, text: d.title.to }] : []),
    ...(d.md ?? []).map((l) => ({ field: description, op: l.op, text: l.text })),
    ...(d.files ? [...d.files.removed.map((f) => ({ field: attachments, op: '-' as const, text: f.name })), ...d.files.added.map((f) => ({ field: attachments, op: '+' as const, text: f.name }))] : []),
  ]
}

/** The Conversations page's mark of a Conversation whose Ticket notice waits. */
export const noticeMark = (state: Notice['state'] | null | undefined): string | null =>
  state === 'pending' ? t('tickets.noticePending') : state === 'review' ? t('tickets.noticeReview') : null

/** Posts the user's answer to the notice: ok, or why not (409: no notice, or not in that state). */
export async function answerNotice(conv: string, answer: NoticeAnswer): Promise<{ ok: true } | { error: string }> {
  try {
    const res = await apiFetch(`/api/conversations/${encodeURIComponent(conv)}/ticket/${answer}`, { method: 'POST' })
    if (res.ok) return { ok: true }
    return { error: ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? t('conversations.serverError', { status: res.status }) }
  } catch {
    return { error: t('conversations.unreachable') }
  }
}
