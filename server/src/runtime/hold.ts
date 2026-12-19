// Requirements watcher (spec 2026-12-08-requirements-watcher): while a Conversation's Ticket notice waits for the user ('pending', then
// 'review' after "Notify the Magi" until "Confirm update"), MAGI's hard-to-undo steps wait: the merge, Apply to folder, a Connector write
// by a Magus, a service publish. One registry per server, by Conversation; the notices module sets it, the Hub and the runtime read it.

export type HoldState = 'pending' | 'review'

/** The reason a pushing or deploying shell command shows on its approval card while a notice waits. */
export const TICKET_HOLD = 'Ticket changed: waiting for your answer'

/**
 * A Magus's Connector write or delete, or magi_open_port, while a notice waits: refused at once with this text (the MCP call never
 * waits for the user, so it cannot run into the MCP timeout); the Magus tries again after the user answers.
 */
export const HELD_TOOL = 'held: the Ticket changed, waiting for the user; try again after the user answers'

export class Holds {
  private states = new Map<string, HoldState>()
  private waiters = new Map<string, Array<{ go: () => void; stop: (e: Error) => void }>>()

  state(convId: string): HoldState | null {
    return this.states.get(convId) ?? null
  }

  /** null: the notice was answered (Ignore, Confirm, withdrawn): every waiting step goes on. */
  set(convId: string, s: HoldState | null): void {
    if (s) return void this.states.set(convId, s)
    this.states.delete(convId)
    const w = this.waiters.get(convId) ?? []
    this.waiters.delete(convId)
    for (const x of w) x.go()
  }

  /** Resolves when no notice waits (at once if none); rejects if the waiting step is dropped. */
  wait(convId: string): Promise<void> {
    if (!this.states.has(convId)) return Promise.resolve()
    return new Promise((go, stop) => {
      const list = this.waiters.get(convId) ?? []
      list.push({ go, stop })
      this.waiters.set(convId, list)
    })
  }

  /** "Notify the Magi": the steps waiting now are not done (their work was on the old requirements); later ones wait again. */
  drop(convId: string, why: string): void {
    const w = this.waiters.get(convId) ?? []
    this.waiters.delete(convId)
    for (const x of w) x.stop(new Error(why))
  }
}
