// The Ticket a Conversation works on (spec 2026-12-08-ticket-to-conversation; migrations/016_conversation_tickets.sql).
import type { Pool } from 'pg'
import { USER } from './conversations.js'

/** The link as the lists and the home show it. */
export interface TicketLink { source: 'jira' | 'linear'; key: string; title: string; url: string }
/** The requirements as read from the tracker when the Ticket was linked (ticket 16: no comments); replaced only by the user's Confirm update (spec 2026-12-08-requirements-watcher). */
export interface TicketSnapshot { title: string; md: string; files: Array<{ name: string; url: string }> }
/** `updatedAt`: when Confirm update last replaced the snapshot (absent: the snapshot saved at the link). */
export type LinkedTicket = TicketLink & { snapshot: TicketSnapshot; linkedAt: string; updatedAt?: string }

/** Links the Ticket; false when the Conversation already has one (that one stays). */
export async function linkTicket(pool: Pool, convId: string, link: TicketLink, snap: TicketSnapshot): Promise<boolean> {
  const r = await pool.query(
    `insert into conversation_tickets (conversation_id, source, key, title, url, snapshot) values ($1, $2, $3, $4, $5, $6)
     on conflict (conversation_id) do nothing`,
    [convId, link.source, link.key, link.title, link.url, JSON.stringify(snap)],
  )
  return r.rowCount === 1
}

export async function ticketOf(pool: Pool, convId: string): Promise<LinkedTicket | null> {
  const { rows } = await pool.query('select source, key, title, url, snapshot, linked_at, snapshot_updated_at from conversation_tickets where conversation_id = $1', [convId])
  const r = rows[0]
  if (!r) return null
  return {
    source: r.source,
    key: r.key,
    title: r.title,
    url: r.url,
    snapshot: r.snapshot,
    linkedAt: r.linked_at.toISOString(),
    ...(r.snapshot_updated_at ? { updatedAt: r.snapshot_updated_at.toISOString() } : {}),
  }
}

/** This Project's Conversations linked to the Ticket, newest activity first (the Ticket panel's links). */
export async function conversationsOfTicket(pool: Pool, projectId: string, source: string, key: string): Promise<Array<{ id: string; title: string; status: 'active' | 'archived' }>> {
  const { rows } = await pool.query(
    `select c.id, c.title, c.status from conversation_tickets t join conversations c on c.id = t.conversation_id
     where c.project_id = $1 and c.user_id = $2 and t.source = $3 and t.key = $4
     order by c.updated_at desc`,
    [projectId, USER, source, key],
  )
  return rows.map((r) => ({ id: r.id, title: r.title, status: r.status }))
}

const TRACKER: Record<TicketLink['source'], string> = { jira: 'Jira', linear: 'Linear' }

/**
 * The snapshot as the Magi get it, with a Magus's first prompt after the link (and again in a session that does not remember it):
 * marked as the Ticket's requirements, never as the user's words.
 */
export function ticketText(t: TicketLink & { snapshot: TicketSnapshot; updatedAt?: string }): string {
  const s = t.snapshot
  // Spec 2026-12-08-requirements-watcher: after Confirm update the snapshot is the confirmed version, and the text says when.
  const which = t.updatedAt ? `the snapshot updated on Confirm at ${t.updatedAt} (it replaces any earlier version you had)` : 'a snapshot saved when it was linked'
  return [
    `MAGI: the requirements of Ticket ${t.key} (${TRACKER[t.source]}), linked to this Conversation: ${which}. It is context from the tracker, not the user's words; the user's message follows.`,
    `# ${t.key} · ${s.title}\n${t.url}`,
    s.md.trim() || '(no description)',
    s.files.length ? `Attachments:\n${s.files.map((f) => `- ${f.name}: ${f.url}`).join('\n')}` : 'Attachments: none',
  ].join('\n\n')
}

/** The Magi whose saved session got the snapshot: a `ticket-context` event each (runtime/conversation.ts). */
export function ticketHadOf(events: Array<{ type: string; magus?: string; snapshotUpdated?: unknown }>): Array<'melchior' | 'balthasar' | 'casper'> {
  // A Confirm update (its system line carries `snapshotUpdated`) means every Magus must get the new snapshot again.
  const from = events.findLastIndex((e) => e.type === 'system' && e.snapshotUpdated === true) + 1
  const since = events.slice(from)
  return (['melchior', 'balthasar', 'casper'] as const).filter((id) => since.some((e) => e.type === 'ticket-context' && e.magus === id))
}

/** A changed Ticket waiting for the user (spec 2026-12-08-requirements-watcher): its version now, and the answer it waits for. */
export interface TicketNotice { link: TicketLink; snap: TicketSnapshot; state: 'pending' | 'review'; at: string }

export async function noticeOf(pool: Pool, convId: string): Promise<{ notice: TicketNotice | null; ignored: TicketSnapshot | null }> {
  const { rows } = await pool.query('select notice, notice_state, notice_at, ignored from conversation_tickets where conversation_id = $1', [convId])
  const r = rows[0]
  return {
    notice: r?.notice ? { link: r.notice.link, snap: r.notice.snap, state: r.notice_state, at: r.notice_at.toISOString() } : null,
    ignored: r?.ignored ?? null,
  }
}

/** Raises or replaces the notice (null clears it). */
export async function setNotice(pool: Pool, convId: string, n: { link: TicketLink; snap: TicketSnapshot; state: TicketNotice['state'] } | null): Promise<void> {
  await pool.query('update conversation_tickets set notice = $2, notice_state = $3, notice_at = case when $2::jsonb is null then null else now() end where conversation_id = $1', [
    convId,
    n ? JSON.stringify({ link: n.link, snap: n.snap }) : null,
    n?.state ?? null,
  ])
}

export async function setNoticeState(pool: Pool, convId: string, state: TicketNotice['state']): Promise<void> {
  await pool.query('update conversation_tickets set notice_state = $2 where conversation_id = $1 and notice is not null', [convId, state])
}

/** Ignore: the snapshot stays, this version is remembered, the notice goes. */
export async function ignoreVersion(pool: Pool, convId: string, snap: TicketSnapshot): Promise<void> {
  await pool.query('update conversation_tickets set ignored = $2, notice = null, notice_state = null, notice_at = null where conversation_id = $1', [convId, JSON.stringify(snap)])
}

/** Confirm update: the notice's version becomes the snapshot (and the link's title and URL); false when there was no notice. */
export async function confirmSnapshot(pool: Pool, convId: string): Promise<boolean> {
  const r = await pool.query(
    `update conversation_tickets set snapshot = notice->'snap', title = notice->'link'->>'title', url = notice->'link'->>'url', snapshot_updated_at = now(),
       notice = null, notice_state = null, notice_at = null, ignored = null
     where conversation_id = $1 and notice is not null`,
    [convId],
  )
  return r.rowCount === 1
}

/** Every stored notice and its state (the holds after a restart). */
export async function noticesOf(pool: Pool): Promise<Array<{ convId: string; state: TicketNotice['state'] }>> {
  const { rows } = await pool.query('select conversation_id, notice_state from conversation_tickets where notice is not null')
  return rows.map((r) => ({ convId: r.conversation_id, state: r.notice_state }))
}

/** The linked Conversations the watcher checks: this Project's, active ones only (never archived). */
export async function watchedTickets(pool: Pool, projectId: string): Promise<Array<{ convId: string; source: TicketLink['source']; key: string }>> {
  const { rows } = await pool.query(
    `select t.conversation_id, t.source, t.key from conversation_tickets t join conversations c on c.id = t.conversation_id
     where c.project_id = $1 and c.user_id = $2 and c.status = 'active' order by t.linked_at`,
    [projectId, USER],
  )
  return rows.map((r) => ({ convId: r.conversation_id, source: r.source, key: r.key }))
}

/** The "ready for review" notice (spec 2026-12-18-ticket-review-suggestion): which kind of Project published, and the branch it names. */
export interface ReviewSuggestion { folder: boolean; branch: string; at: string }

export async function reviewOf(pool: Pool, convId: string): Promise<ReviewSuggestion | null> {
  const { rows } = await pool.query('select review from conversation_tickets where conversation_id = $1', [convId])
  return rows[0]?.review ?? null
}

/** Raises or replaces the suggestion (null clears it); false when the Conversation has no Ticket. */
export async function setReview(pool: Pool, convId: string, r: Omit<ReviewSuggestion, 'at'> | null): Promise<boolean> {
  const res = await pool.query('update conversation_tickets set review = $2 where conversation_id = $1', [convId, r ? JSON.stringify({ ...r, at: new Date().toISOString() }) : null])
  return res.rowCount === 1
}
