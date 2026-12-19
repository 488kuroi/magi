// Ticket → Conversation (spec 2026-12-08-ticket-to-conversation, ticket 16): link a Conversation to one tracker Ticket and save its
// requirements snapshot, read through the user's Connector as the Tickets page reads it. Nothing goes to the Magi here: the snapshot
// goes with the first message the user sends after the link (runtime/conversation.ts).
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Pool } from 'pg'
import type { ConnectorStore } from '../store/connectors.js'
import { conversationsOfTicket, linkTicket, ticketOf, ticketText, type TicketLink, type TicketSnapshot } from '../store/conversationTickets.js'
import type { EventStore } from '../store/events.js'
import type { OpLog } from '../store/operations.js'
import { SOURCES, type Source, type TicketFull, type Tracker, TRACKER_NAME } from './types.js'

const KEY = /^[A-Za-z0-9]+-\d+$/

export class LinkError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message)
  }
}

/** The snapshot of ticket 16: title, description, attachments (name and link). Comments are left out. */
export const snapshotOf = (full: TicketFull): TicketSnapshot => ({ title: full.title, md: full.md, files: full.files.map((f) => ({ name: f.name, url: f.url })) })

export interface TicketLinkDeps {
  pool: Pool
  /** The Project in use, read at each call (spec 2026-12-18-several-projects). */
  projectId: () => string
  connectors: ConnectorStore
  trackerFor: (kind: Source, secret: unknown) => Tracker
  store: EventStore
  ops: OpLog
  /** The open Conversation's Magi take the snapshot at their next prompt (Hub.ticketLinked). */
  linked: (convId: string, text: string) => void
}

/** `{ source, key }` checked: the source a tracker, the key a Ticket key (upper case). Throws 400/404. */
export function ticketRef(v: unknown): { source: Source; key: string } {
  const o = (v ?? {}) as Record<string, unknown>
  if (typeof v !== 'object' || v === null || typeof o.source !== 'string' || typeof o.key !== 'string') throw new LinkError(400, 'expected { source: "jira" | "linear", key }')
  if (!SOURCES.includes(o.source as Source)) throw new LinkError(404, 'unknown tracker')
  if (!KEY.test(o.key)) throw new LinkError(400, 'bad ticket key')
  return { source: o.source as Source, key: o.key.toUpperCase() }
}

export function ticketLinker(d: TicketLinkDeps) {
  /** The Ticket as the tracker has it now; a tracker that is not connected is 404, a tracker failure 502 with its own text. */
  async function read(ref: { source: Source; key: string }): Promise<{ link: TicketLink; snap: TicketSnapshot }> {
    const secret = await d.connectors.secret(ref.source)
    if (!secret) throw new LinkError(404, `${TRACKER_NAME[ref.source]} is not connected`)
    let full: TicketFull
    try {
      full = await d.trackerFor(ref.source, secret).get(ref.key)
    } catch (err) {
      throw new LinkError(502, (err as Error).message)
    }
    return { link: { source: ref.source, key: full.key || ref.key, title: full.title, url: full.url }, snap: snapshotOf(full) }
  }

  /** Stores the link; false when the Conversation already has a Ticket. Logs it, says it in the stream, tells the Hub. */
  async function link(convId: string, t: { link: TicketLink; snap: TicketSnapshot }): Promise<boolean> {
    if (!(await linkTicket(d.pool, convId, t.link, t.snap))) return false
    const { key, source } = t.link
    await d.ops.record({ kind: 'conversation', outcome: 'ok', title: `Ticket ${key} linked`, by: 'user', details: [['Conversation', convId], ['Ticket', key], ['Tracker', TRACKER_NAME[source]]] })
    await d.store.append(convId, { type: 'system', text: `Ticket ${key} linked · requirements snapshot saved`, ticket: t.link })
    d.linked(convId, ticketText({ ...t.link, snapshot: t.snap }))
    return true
  }
  return { read, link }
}

const fail = (reply: FastifyReply, err: unknown) => {
  if (err instanceof LinkError) return reply.code(err.code).send({ error: err.message })
  throw err
}

/** POST /api/conversations/:id/ticket and GET /api/tickets/:source/:key/conversations. `refused`: http.ts's Project check. */
export function registerTicketConversations(
  app: FastifyInstance,
  d: TicketLinkDeps,
  linker: ReturnType<typeof ticketLinker>,
  refused: (id: string, reply: FastifyReply) => Promise<boolean>,
): void {
  app.post<{ Params: { id: string }; Body: unknown }>('/api/conversations/:id/ticket', async (req, reply) => {
    const { id } = req.params
    try {
      const ref = ticketRef(req.body)
      if (await refused(id, reply)) return reply
      const had = await ticketOf(d.pool, id)
      if (had) return reply.code(409).send({ error: `this Conversation is already linked to Ticket ${had.key}: a new Ticket needs a new Conversation` })
      const t = await linker.read(ref)
      if (!(await linker.link(id, t))) {
        const now = await ticketOf(d.pool, id)
        return reply.code(409).send({ error: `this Conversation is already linked to Ticket ${now?.key ?? ''}: a new Ticket needs a new Conversation` })
      }
      return t.link
    } catch (err) {
      return fail(reply, err)
    }
  })

  app.get<{ Params: { source: string; key: string } }>('/api/tickets/:source/:key/conversations', async (req, reply) => {
    try {
      const ref = ticketRef(req.params)
      return conversationsOfTicket(d.pool, d.projectId(), ref.source, ref.key)
    } catch (err) {
      return fail(reply, err)
    }
  })
}
