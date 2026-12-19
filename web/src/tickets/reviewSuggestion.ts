// Ticket review suggestion (spec 2026-12-18-ticket-review-suggestion): the notice "KAN-2 is ready for review" on the home of a linked
// Conversation after a publish, its status menu, Move and Dismiss. `.ts` extensions: node --test loads it.
import { t } from '../i18n/index.ts'
import { apiFetch } from '../shell/authApi.ts'

export interface Review {
  source: 'jira' | 'linear'
  key: string
  /** A folder without git: the version is in MAGI's store and Apply writes it. */
  folder: boolean
}
/** The Ticket's own statuses; `preselected` is "In Review" when one has that name, else the current status. */
export interface ReviewMenu { key: string; source: 'jira' | 'linear'; current: string; choices: string[]; preselected: string }
export type Result = { ok: true } | { error: string }

/** A `review-suggestion` stream event: the notice, null when it was answered or replaced by none; undefined for any other event. */
export function reviewOfEvent(e: { type: string; [k: string]: unknown }): Review | null | undefined {
  if (e.type !== 'review-suggestion') return undefined
  if (e.state === 'none') return null
  if (e.state !== 'ready' || (e.source !== 'jira' && e.source !== 'linear') || typeof e.key !== 'string') return undefined
  return { source: e.source, key: e.key, folder: e.folder === true }
}

/** "KAN-2 is ready for review". */
export const reviewHead = (r: Pick<Review, 'key'>) => t('tickets.reviewHead', { key: r.key })

const base = (conv: string) => `/api/conversations/${encodeURIComponent(conv)}/ticket/review`
const errorOf = async (res: Response) => ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? t('conversations.serverError', { status: res.status })

export async function readMenu(conv: string): Promise<ReviewMenu | { error: string }> {
  try {
    const res = await apiFetch(base(conv))
    return res.ok ? ((await res.json()) as ReviewMenu) : { error: await errorOf(res) }
  } catch {
    return { error: t('conversations.unreachable') }
  }
}

async function post(url: string, body?: unknown): Promise<Result> {
  try {
    const res = await apiFetch(url, { method: 'POST', ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) })
    return res.ok ? { ok: true } : { error: await errorOf(res) }
  } catch {
    return { error: t('conversations.unreachable') }
  }
}

/** Move: the Ticket's status becomes `status` and MAGI adds one comment. */
export const moveTicket = (conv: string, status: string) => post(`${base(conv)}/move`, { status })
/** Dismiss: hides the notice. */
export const dismissReview = (conv: string) => post(`${base(conv)}/dismiss`)
