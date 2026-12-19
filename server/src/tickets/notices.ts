// Requirements watcher (spec 2026-12-08-requirements-watcher): a read of the Ticket against the requirements snapshot raises, replaces
// or withdraws the Conversation's notice (at most one), and the user answers it: Notify the Magi (then Confirm update) or Ignore.
// The notice and the ignored version live on the link row (store/conversationTickets.ts); the hold (runtime/hold.ts) follows the notice.
// Operations (kind ticket) never carry the description: the Ticket's key, tracker and the changed fields only.
import type { Pool } from 'pg'
import type { HoldState, Holds } from '../runtime/hold.js'
import {
  confirmSnapshot, ignoreVersion, noticeOf, noticesOf, setNotice, setNoticeState, ticketOf, ticketText, type TicketLink, type TicketSnapshot,
} from '../store/conversationTickets.js'
import type { EventStore } from '../store/events.js'
import type { OpLog } from '../store/operations.js'
import { changedFields, diffText, sameSnapshot, snapshotDiff } from './diff.js'
import { TRACKER_NAME } from './types.js'

export interface NoticeDeps {
  pool: Pool
  store: Pick<EventStore, 'append'>
  ops: OpLog
  holds: Holds
  /** "Notify the Magi": interrupt the Conversation and send the text to each Magus (Hub.ticketReview). */
  review(convId: string, text: string): Promise<void>
  /** "Confirm update": the open Conversation's Ticket text is the new snapshot, sent again to each Magus (Hub.ticketUpdated). */
  snapshotChanged(convId: string, text: string): void
  /** Why Notify may not run now (another Conversation is open: Hub.reviewRefusal), or null. Checked before any change. */
  canReview?(convId: string): string | null
}

export type Observed = 'none' | 'same' | 'raised' | 'withdrawn'
export type Answer = null | { code: 409; error: string }

/** The fixed instruction before the raw diff (not generated: WORK-02). */
export const reviewAsk = (key: string, tracker: string) =>
  `MAGI: Ticket ${key} changed in ${tracker}. Below is the raw difference between the requirements snapshot you worked from and the Ticket now ("- " the snapshot, "+ " the Ticket now). Read it from your Role. Say which changes are effective (a changed requirement or acceptance criterion, not a reworded text); for each one, what already-done work it affects and what you would redo or add. Do not change files or run anything now: the user confirms the update and gives the plan.`

export function ticketNotices(d: NoticeDeps) {
  // One step at a time per Conversation: a watcher read never interleaves with the user's answer.
  const chains = new Map<string, Promise<unknown>>()
  const serial = <T>(convId: string, fn: () => Promise<T>): Promise<T> => {
    const run = (chains.get(convId) ?? Promise.resolve()).catch(() => {}).then(fn)
    chains.set(convId, run)
    return run
  }
  const name = (l: TicketLink) => TRACKER_NAME[l.source]
  const details = (convId: string, l: TicketLink): Array<[string, string]> => [['Conversation', convId], ['Ticket', l.key], ['Tracker', name(l)]]
  const hold = (convId: string, s: HoldState | null) => d.holds.set(convId, s)
  const cleared = async (convId: string, l: TicketLink) => {
    await d.store.append(convId, { type: 'ticket-notice', state: 'none', source: l.source, key: l.key })
    hold(convId, null)
  }

  function observe(convId: string, read: { link: TicketLink; snap: TicketSnapshot }): Promise<Observed> {
    return serial(convId, async () => {
      const t = await ticketOf(d.pool, convId)
      if (!t) return 'none'
      const { notice, ignored } = await noticeOf(d.pool, convId)
      const diff = snapshotDiff(t.snapshot, read.snap)
      if (!diff || (ignored && sameSnapshot(ignored, read.snap))) {
        if (!notice) return 'none'
        await setNotice(d.pool, convId, null)
        await cleared(convId, t)
        return 'withdrawn'
      }
      if (notice && sameSnapshot(notice.snap, read.snap)) return 'same'
      // A newer change replaces the notice (diffed against the snapshot); after Notify it waits for the user's answer again.
      await setNotice(d.pool, convId, { link: read.link, snap: read.snap, state: 'pending' })
      hold(convId, 'pending')
      await d.ops.record({ kind: 'ticket', outcome: 'warn', title: `Ticket ${t.key} changed`, by: 'system', details: [...details(convId, t), ['Changed', changedFields(diff).join(', ')]] })
      await d.store.append(convId, { type: 'system', text: `Ticket ${t.key} changed in ${name(t)}` })
      await d.store.append(convId, { type: 'ticket-notice', state: 'pending', source: t.source, key: t.key, diff })
      return 'raised'
    })
  }

  const notify = (convId: string): Promise<Answer> =>
    serial(convId, async () => {
      const t = await ticketOf(d.pool, convId)
      const { notice } = await noticeOf(d.pool, convId)
      if (!t || !notice) return { code: 409, error: 'no Ticket change is waiting' }
      if (notice.state !== 'pending') return { code: 409, error: 'the Magi were already notified: confirm the update' }
      const busy = d.canReview?.(convId)
      if (busy) return { code: 409, error: busy }
      const diff = snapshotDiff(t.snapshot, notice.snap)
      await setNoticeState(d.pool, convId, 'review')
      hold(convId, 'review')
      await d.ops.record({ kind: 'ticket', outcome: 'ok', title: `Ticket ${t.key} change notified`, by: 'user', details: details(convId, t) })
      await d.store.append(convId, { type: 'ticket-notice', state: 'review', source: t.source, key: t.key, diff })
      await d.review(convId, `${reviewAsk(t.key, name(t))}\n\n${diff ? diffText(diff) : ''}`)
      return null
    })

  const ignore = (convId: string): Promise<Answer> =>
    serial(convId, async () => {
      const t = await ticketOf(d.pool, convId)
      const { notice } = await noticeOf(d.pool, convId)
      if (!t || !notice) return { code: 409, error: 'no Ticket change is waiting' }
      if (notice.state !== 'pending') return { code: 409, error: 'the Magi were already notified: confirm the update' }
      await ignoreVersion(d.pool, convId, notice.snap)
      await d.ops.record({ kind: 'ticket', outcome: 'ok', title: `Ticket ${t.key} change ignored`, by: 'user', details: details(convId, t) })
      await d.store.append(convId, { type: 'system', text: `Ticket ${t.key} change ignored · the requirements snapshot stays` })
      await cleared(convId, t)
      return null
    })

  const confirm = (convId: string): Promise<Answer> =>
    serial(convId, async () => {
      const t = await ticketOf(d.pool, convId)
      const { notice } = await noticeOf(d.pool, convId)
      if (!t || !notice) return { code: 409, error: 'no Ticket change is waiting' }
      if (notice.state !== 'review') return { code: 409, error: 'Notify the Magi first, or ignore the change' }
      if (!(await confirmSnapshot(d.pool, convId))) return { code: 409, error: 'no Ticket change is waiting' }
      const link: TicketLink = { source: t.source, key: t.key, title: notice.link.title, url: notice.link.url }
      await d.ops.record({ kind: 'ticket', outcome: 'ok', title: `Ticket ${t.key} snapshot updated`, by: 'user', details: details(convId, t) })
      // `snapshotUpdated`: after this line no Magus has the Ticket text any more (store ticketHadOf), so each gets the new one.
      await d.store.append(convId, { type: 'system', text: `Ticket ${t.key} · requirements snapshot updated`, ticket: link, snapshotUpdated: true })
      const now = await ticketOf(d.pool, convId)
      d.snapshotChanged(convId, ticketText(now ?? { ...link, snapshot: notice.snap }))
      await cleared(convId, t)
      return null
    })

  /** At start: every stored notice holds again before any Magus acts. */
  async function load(): Promise<void> {
    for (const n of await noticesOf(d.pool)) hold(n.convId, n.state)
  }

  return { observe, notify, ignore, confirm, load }
}

export type TicketNotices = ReturnType<typeof ticketNotices>
