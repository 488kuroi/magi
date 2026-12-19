// Ticket → Conversation (spec 2026-12-08-ticket-to-conversation): the Ticket panel's "New conversation" and "Link to current
// conversation", its "→ <Conversation>" links, and the home's tag. The `.ts` extensions let node --test load this file without a bundler.
import { t } from '../i18n/index.ts'
import { apiFetch } from '../shell/authApi.ts'

/** A Conversation's Ticket as the server returns it (server/src/store/conversationTickets.ts TicketLink). */
export interface TicketLink {
  source: 'jira' | 'linear'
  key: string
  title: string
  url: string
}
export interface TicketConversation {
  id: string
  title: string
  status: 'active' | 'archived'
}

const whyOf = async (res: Response) => ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? t('conversations.serverError', { status: res.status })
const post = (path: string, body: unknown) => apiFetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

/** The tag above the home console: "KAN-31 · <title>". */
export const ticketTag = (l: TicketLink) => `${l.key} · ${l.title}`

const isLink = (v: unknown): v is TicketLink => {
  const o = v as Record<string, unknown> | null
  return !!o && typeof o === 'object' && (o.source === 'jira' || o.source === 'linear') && ['key', 'title', 'url'].every((k) => typeof o[k] === 'string')
}

/** The Ticket a stream event links ("Ticket KAN-31 linked · requirements snapshot saved" carries it), or null. */
export const ticketOfEvent = (e: { type: string; ticket?: unknown }): TicketLink | null => (e.type === 'system' && isLink(e.ticket) ? e.ticket : null)

/** "Link to current conversation" shows only when a Conversation is open on the home and it has no Ticket. */
export const canLinkCurrent = (home: { conv: string | null; ticket: TicketLink | null }) => home.conv !== null && home.ticket === null

/** A new Conversation linked to the Ticket, in standby: its id, or why not (the tracker's error included). */
export async function newConversationFor(source: TicketLink['source'], key: string): Promise<{ id: string } | { error: string }> {
  try {
    const res = await post('/api/conversations', { ticket: { source, key } })
    return res.ok ? { id: ((await res.json()) as { id: string }).id } : { error: await whyOf(res) }
  } catch {
    return { error: t('conversations.unreachable') }
  }
}

/** Links the Ticket to the open Conversation: the link, or why not (409 when it already has one). */
export async function linkConversation(conv: string, source: TicketLink['source'], key: string): Promise<{ ticket: TicketLink } | { error: string }> {
  try {
    const res = await post(`/api/conversations/${encodeURIComponent(conv)}/ticket`, { source, key })
    return res.ok ? { ticket: (await res.json()) as TicketLink } : { error: await whyOf(res) }
  } catch {
    return { error: t('conversations.unreachable') }
  }
}

/** This Project's Conversations linked to the Ticket. */
export async function conversationsOfTicket(source: TicketLink['source'], key: string): Promise<{ rows: TicketConversation[] } | { error: string }> {
  try {
    const res = await apiFetch(`/api/tickets/${source}/${encodeURIComponent(key)}/conversations`)
    return res.ok ? { rows: (await res.json()) as TicketConversation[] } : { error: await whyOf(res) }
  } catch {
    return { error: t('conversations.unreachable') }
  }
}
