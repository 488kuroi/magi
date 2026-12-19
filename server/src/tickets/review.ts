// Ticket review suggestion (spec 2026-12-18-ticket-review-suggestion): after a merged version is published in a Conversation linked to a
// Ticket, a notice "<KEY> is ready for review" offers to move the Ticket. MAGI never changes a status by itself: only Move does, with the
// Ticket's own statuses, through the Tickets page's writes (so the tracker call and the Operations rows are the same as theirs).
import type { Pool } from 'pg'
import type { ConnectorStore } from '../store/connectors.js'
import { reviewOf, setReview, ticketOf, type LinkedTicket } from '../store/conversationTickets.js'
import type { EventStore } from '../store/events.js'
import { branchOf } from '../runtime/versions.js'
import type { TicketWrites } from './http.js'
import type { Source, TicketFull, Tracker } from './types.js'

export interface ReviewDeps {
  pool: Pool
  store: Pick<EventStore, 'append'>
  connectors: Pick<ConnectorStore, 'secret'>
  trackerFor: (kind: Source, secret: unknown) => Tracker
  writes: TicketWrites
}

export type Refusal = { code: number; error: string }
export interface Menu { key: string; source: Source; current: string; choices: string[]; preselected: string }

/** A status named "In Review", case ignored. */
export const isInReview = (status: string) => status.trim().toLowerCase() === 'in review'

/** The one comment Move adds (spec 2026-12-18). */
export const reviewComment = (convId: string, folder: boolean) =>
  folder ? "MAGI published the merged version in MAGI's version store; Apply writes it to the folder." : `MAGI published the merged version on branch \`${branchOf(convId)}\`.`

export function ticketReview(d: ReviewDeps) {
  // One step at a time per Conversation: a double press of Move never writes twice.
  const chains = new Map<string, Promise<unknown>>()
  const serial = <T>(convId: string, fn: () => Promise<T>): Promise<T> => {
    const run = (chains.get(convId) ?? Promise.resolve()).catch(() => {}).then(fn)
    chains.set(convId, run)
    return run
  }

  /** The Ticket as its tracker has it now; null when the tracker is not connected. Throws the tracker's own error. */
  async function read(t: LinkedTicket): Promise<TicketFull | null> {
    const secret = await d.connectors.secret(t.source)
    if (!secret) return null
    return d.trackerFor(t.source, secret).get(t.key)
  }

  const clear = async (convId: string, t: LinkedTicket) => {
    await setReview(d.pool, convId, null)
    await d.store.append(convId, { type: 'review-suggestion', state: 'none', source: t.source, key: t.key })
  }

  /**
   * A merged version was published in `convId` (`folder`: a folder without git). Raises or replaces the notice; a Ticket already in
   * "In Review" gets none (and loses one shown before). A Ticket that cannot be read still gets the notice: the menu says why.
   */
  const suggest = (convId: string, folder: boolean): Promise<'raised' | 'none'> =>
    serial(convId, async () => {
      const t = await ticketOf(d.pool, convId)
      if (!t) return 'none'
      let full: TicketFull | null
      try {
        full = await read(t)
      } catch (err) {
        console.warn(`Ticket ${t.key}: status not read for the review suggestion (${(err as Error).message})`)
        full = { status: '' } as TicketFull
      }
      if (!full) return 'none'
      if (isInReview(full.status)) {
        if (await reviewOf(d.pool, convId)) await clear(convId, t)
        return 'none'
      }
      await setReview(d.pool, convId, { folder, branch: branchOf(convId) })
      await d.store.append(convId, { type: 'review-suggestion', state: 'ready', source: t.source, key: t.key, folder, branch: branchOf(convId) })
      return 'raised'
    })

  /** The status menu: the Ticket's own statuses, "In Review" preselected when one has that name, else the current status. */
  async function menu(convId: string): Promise<Menu | Refusal> {
    const t = await ticketOf(d.pool, convId)
    if (!t || !(await reviewOf(d.pool, convId))) return { code: 409, error: 'no review suggestion is waiting' }
    let full: TicketFull | null
    try {
      full = await read(t)
    } catch (err) {
      return { code: 502, error: (err as Error).message }
    }
    if (!full) return { code: 404, error: `${t.source === 'jira' ? 'Jira' : 'Linear'} is not connected` }
    const choices = full.statusChoices.includes(full.status) ? full.statusChoices : [full.status, ...full.statusChoices]
    return { key: t.key, source: t.source, current: full.status, choices, preselected: choices.find(isInReview) ?? full.status }
  }

  /** Move: the status change (skipped when it is the current one) and the one comment. Nothing is retried by itself. */
  const move = (convId: string, status: unknown): Promise<Refusal | null> =>
    serial(convId, async () => {
      const t = await ticketOf(d.pool, convId)
      const review = t ? await reviewOf(d.pool, convId) : null
      if (!t || !review) return { code: 409, error: 'no review suggestion is waiting' }
      if (typeof status !== 'string' || !status) return { code: 400, error: 'choose a status' }
      let full: TicketFull | null
      try {
        full = await read(t)
      } catch (err) {
        return { code: 502, error: (err as Error).message }
      }
      if (!full) return { code: 404, error: `${t.source === 'jira' ? 'Jira' : 'Linear'} is not connected` }
      if (!full.statusChoices.includes(status) && status !== full.status) return { code: 400, error: `"${status}" is not a status of ${t.key}` }
      const changes = status !== full.status
      if (changes) {
        try {
          await d.writes.setStatus(t.source, t.key, status)
        } catch (err) {
          return { code: 502, error: (err as Error).message }
        }
      }
      try {
        await d.writes.addComment(t.source, t.key, reviewComment(convId, review.folder))
      } catch (err) {
        return { code: 502, error: `${changes ? `The status was changed to ${status}, but ` : ''}the comment was not added: ${(err as Error).message}` }
      }
      await d.store.append(convId, { type: 'system', text: `Ticket ${t.key} ${changes ? `moved to ${status}` : 'commented'} · the review notice is done` })
      await clear(convId, t)
      return null
    })

  /** Dismiss: hides the notice; nothing else. */
  const dismiss = (convId: string): Promise<Refusal | null> =>
    serial(convId, async () => {
      const t = await ticketOf(d.pool, convId)
      if (!t || !(await reviewOf(d.pool, convId))) return { code: 409, error: 'no review suggestion is waiting' }
      await clear(convId, t)
      return null
    })

  return { suggest, menu, move, dismiss }
}

export type TicketReview = ReturnType<typeof ticketReview>
