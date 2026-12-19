/**
 * Update 2026-12-19 (spec 2026-11-16-one-merged-version): when the "Retry merge" button shows. Rebuilt from the event replay, so it
 * survives a reload: a turn whose merge failed (`merge-failed`) and ended with a negative verdict, still the last operation.
 */
export interface RetryState {
  /** A merge failed in the last operation and its verdict has not come yet. */
  failed: boolean
  /** That operation's verdict came and was negative: the merge can be retried. */
  ready: boolean
}

export const noRetry: RetryState = { failed: false, ready: false }

/** The state after one event; a new message, a Ticket review or a new merge starts it over. */
export function retryAfter(r: RetryState, e: { type: string; ok?: unknown }): RetryState {
  switch (e.type) {
    case 'user':
    case 'ticket-review':
    case 'merge-start':
    case 'merge-retry':
      return noRetry
    case 'merge-failed':
      return { failed: true, ready: false }
    case 'verdict':
      return { failed: r.failed, ready: r.failed && e.ok === false }
    default:
      return r
  }
}

/** The button shows (the display adds that nothing is running). */
export const canRetryMerge = (r: RetryState) => r.ready
