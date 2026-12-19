// Requirements watcher (spec 2026-12-08-requirements-watcher): reads the Ticket of each active linked Conversation of the Project and
// hands the read to the notices module. A Conversation is due every 2 minutes while a Magus works in it, every 15 minutes while idle;
// archived ones are never listed. One read per Ticket per tick, for all its due Conversations. A tracker error is not a change: it is
// logged and the Ticket is read again at the next tick. Polling only: no tracker webhook.
import type { TicketLink, TicketSnapshot } from '../store/conversationTickets.js'

/** How often the watcher looks for due Conversations. */
export const TICK_MS = 30_000
export const BUSY_MS = 2 * 60_000
export const IDLE_MS = 15 * 60_000

type Ref = { source: TicketLink['source']; key: string }
type Read = { link: TicketLink; snap: TicketSnapshot }

export interface WatcherDeps {
  /** The active linked Conversations of the Project (store watchedTickets). */
  list(): Promise<Array<{ convId: string } & Ref>>
  read(ref: Ref): Promise<Read>
  observe(convId: string, t: Read): Promise<unknown>
  /** A Magus is working in this Conversation now. */
  working(convId: string): boolean
  tickMs?: number
  log?(line: string): void
}

export function createWatcher(d: WatcherDeps) {
  const last = new Map<string, number>()
  const log = d.log ?? ((l: string) => console.warn(l))
  let timer: ReturnType<typeof setInterval> | null = null
  let running = false

  const refKey = (r: Ref) => `${r.source}\n${r.key}`
  const due = (convId: string, now: number) => {
    const at = last.get(convId)
    return at === undefined || now - at >= (d.working(convId) ? BUSY_MS : IDLE_MS)
  }

  /** Reads one Ticket and gives the read to each of these Conversations; on a tracker error, logs it and leaves them due. */
  async function check(ref: Ref, convs: string[]): Promise<void> {
    let t: Read
    try {
      t = await d.read(ref)
    } catch (err) {
      log(`Ticket ${ref.key}: could not read it from the tracker (${(err as Error).message}); trying again at the next check`)
      return
    }
    const now = Date.now()
    for (const c of convs) {
      last.set(c, now)
      try {
        await d.observe(c, t)
      } catch (err) {
        log(`Ticket ${ref.key}: could not compare it with the snapshot (${(err as Error).message})`)
      }
    }
  }

  async function tick(): Promise<void> {
    if (running) return
    running = true
    try {
      const rows = await d.list()
      const live = new Set(rows.map((r) => r.convId))
      for (const c of [...last.keys()]) if (!live.has(c)) last.delete(c)
      const now = Date.now()
      const byTicket = new Map<string, { ref: Ref; convs: string[] }>()
      for (const r of rows) {
        if (!due(r.convId, now)) continue
        const k = refKey(r)
        const g = byTicket.get(k) ?? { ref: { source: r.source, key: r.key }, convs: [] }
        g.convs.push(r.convId)
        byTicket.set(k, g)
      }
      for (const g of byTicket.values()) await check(g.ref, g.convs)
    } catch (err) {
      log(`Ticket watcher: ${(err as Error).message}`)
    } finally {
      running = false
    }
  }

  /** A Ticket just edited from MAGI's Ticket view: read it now for all its Conversations. */
  async function checkTicket(source: Ref['source'], key: string): Promise<void> {
    const convs = (await d.list()).filter((r) => r.source === source && r.key === key).map((r) => r.convId)
    if (convs.length) await check({ source, key }, convs)
  }

  return {
    start() {
      if (!timer) timer = setInterval(() => void tick(), d.tickMs ?? TICK_MS)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
    },
    tick,
    checkTicket,
  }
}

export type Watcher = ReturnType<typeof createWatcher>
