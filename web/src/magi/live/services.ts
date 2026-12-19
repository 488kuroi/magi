// The services the Magi build (spec 2026-12-04-reachable-services §3, §6): the card's list as GET /api/conversations/:id/services
// sends it, the live `service` events that change one state, the address the card shows and the buttons per owner.
import { t, tn } from '../../i18n/index.ts'
import type { MagusId } from '../types'

export type ServiceState = 'starting' | 'running' | 'not-listening' | 'failed' | 'stopped'

/** One service as the server lists it (server/src/hub.ts ServiceView). */
export interface Service {
  id: string
  owner: 'merged' | MagusId
  name: string
  kind: 'http' | 'tcp'
  path: string
  port: number
  state: ServiceState
}

/** A path kept in a link: one leading `/` (never `//host`), no backslash, no space or control character; else the port root. */
// oxlint-disable-next-line no-control-regex -- control characters are exactly what the path must not hold
const SAFE_PATH = /^\/(?![/\\])[^\s\\\u0000-\u001f\u007f]*$/

/** An IPv6 literal (location.hostname gives it with or without brackets) in brackets, as a URL authority needs it. */
const hostOf = (hostname: string) => (hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname)

/**
 * The address the card shows (spec §3), built from the page's own host so it also works through an SSH tunnel. Only `http`
 * gets a link (always http:, whatever the page's protocol); a `tcp` service shows `<host>:<port>` with a copy button.
 */
export function serviceAddress(loc: { protocol: string; hostname: string }, s: Pick<Service, 'kind' | 'path' | 'port'>): { href: string | null; text: string } {
  const host = hostOf(loc.hostname)
  const portOk = Number.isInteger(s.port) && s.port > 0 && s.port < 65536
  if (s.kind !== 'http') return { href: null, text: `${host}:${s.port}` }
  const href = `http://${host}:${s.port}${typeof s.path === 'string' && SAFE_PATH.test(s.path) ? s.path : '/'}`
  return { href: portOk ? href : null, text: href }
}

/** A live `service` event ({ id, state }): only that service changes; an unknown id leaves the list (the same array) as it is. */
export function applyServiceEvent(list: Service[], e: { id: string; state: ServiceState }): Service[] {
  if (!list.some((s) => s.id === e.id)) return list
  return list.map((s) => (s.id === e.id ? { ...s, state: e.state } : s))
}

export type ServiceOp = 'stop' | 'start' | 'release'

/**
 * The buttons (spec §6): a merged service is MAGI's to Stop, Start and Remove; a Magus's own service can only be released.
 * Stop is disabled when nothing runs (stopped, failed), Start while it runs (starting, running, not listening).
 */
export function serviceButtons(s: Pick<Service, 'owner' | 'state'>): Array<{ op: ServiceOp; label: string; disabled: boolean }> {
  if (s.owner !== 'merged') return [{ op: 'release', label: t('magi.service.release'), disabled: false }]
  const down = s.state === 'stopped' || s.state === 'failed'
  return [
    { op: 'stop', label: t('magi.service.stop'), disabled: down },
    { op: 'start', label: t('magi.service.start'), disabled: !down },
    { op: 'release', label: t('magi.service.remove'), disabled: false },
  ]
}

export const stateLabel = (s: ServiceState) => t(`magi.service.state.${s}`)

/** The sidebar's Services dot, shown while at least one service is `running`: its accessible label ("1 service running",
 * "2 services running"), or null when none runs (no dot). */
export function runningLabel(list: Pick<Service, 'state'>[]): string | null {
  const n = list.filter((s) => s.state === 'running').length
  return n === 0 ? null : tn('magi.service.running', n)
}

/**
 * The card's list with what keeps it right across races (review I1, I2): the Conversation it belongs to, and the `service` events
 * numbered as they arrive. A list fetch takes a ticket (fetchStart) and its response (servicesFetched) is dropped when the
 * Conversation changed meanwhile or a newer fetch already landed; the events that arrived while it was in flight are applied again on
 * top of it, so an older response never hides a newer state.
 */
export interface ServicesStore {
  conv: string | null
  list: Service[]
  /** The number of the last event received. */
  seq: number
  /** The ticket of the last fetch applied (an older one landing later is dropped). */
  listedAt: number
  /** The start order of the last fetch applied: of two fetches with the same event number, the one started first never wins. */
  listedN: number
  /** The recent events, with their numbers, applied again over a fetch that started before them. */
  events: Array<{ seq: number; id: string; state: ServiceState }>
}
export type FetchTicket = { conv: string | null; seq: number; n?: number }

/** Events kept for re-applying over a fetch in flight: far more than can arrive during one request. */
const KEPT_EVENTS = 500

/** A new Conversation (or none): an empty list, so the previous Conversation's cards never show on this one. */
export const servicesInit = (conv: string | null): ServicesStore => ({ conv, list: [], seq: 0, listedAt: 0, listedN: 0, events: [] })

/** A `service` event of `conv`: applied when `conv` is the store's; `unknown` says the list does not have it yet (list again). */
export function servicesEvent(st: ServicesStore, conv: string | null, e: { id: string; state: ServiceState }): { store: ServicesStore; unknown: boolean } {
  if (conv !== st.conv) return { store: st, unknown: false }
  const seq = st.seq + 1
  const list = applyServiceEvent(st.list, e)
  return { store: { ...st, seq, list, events: [...st.events, { seq, id: e.id, state: e.state }].slice(-KEPT_EVENTS) }, unknown: list === st.list }
}

/** Every fetch's start order (Task 6 review: two fetches with the same event number are ordered by it). */
let fetches = 0

/** Taken when a list fetch starts: which Conversation, how many events had arrived, and its start order. */
export const fetchStart = (st: ServicesStore): FetchTicket => ({ conv: st.conv, seq: st.seq, n: ++fetches })

/** A list fetch's response: dropped for another Conversation or an older ticket; the events newer than its ticket win. */
export function servicesFetched(st: ServicesStore, t: FetchTicket, rows: Service[]): ServicesStore {
  const n = t.n ?? 0
  if (t.conv !== st.conv || t.seq < st.listedAt || (t.seq === st.listedAt && n < st.listedN)) return st
  const list = st.events.filter((e) => e.seq > t.seq).reduce((l, e) => applyServiceEvent(l, e), rows)
  return { ...st, list, listedAt: t.seq, listedN: n }
}

/**
 * The services card's wiring in useMagi (W-14): the store above, the list fetch and the live events. `apiFetch` is authApi.apiFetch (a fake in tests); `show`
 * gets every new list. A Conversation switch empties the list at once; an event for a service not listed yet lists them again.
 */
export function createServicesSync(apiFetch: (path: string) => Promise<Response>, show: (list: Service[]) => void) {
  let store = servicesInit(null)
  const commit = (next: ServicesStore) => {
    store = next
    show(next.list)
  }
  const refresh = async () => {
    const ticket = fetchStart(store)
    if (!ticket.conv) return
    try {
      const res = await apiFetch(`/api/conversations/${ticket.conv}/services`)
      if (res.ok) commit(servicesFetched(store, ticket, (await res.json()) as Service[]))
    } catch {
      // unreachable: the list stays as it was; the stream's reconnect says the server is gone
    }
  }
  return {
    setConv: (conv: string | null) => commit(servicesInit(conv)),
    refresh,
    /** A `service` event (live, never stored) of the Conversation `from`. */
    event: (from: string, e: { id: string; state: ServiceState }) => {
      const { store: next, unknown } = servicesEvent(store, from, e)
      commit(next)
      if (unknown) void refresh()
    },
  }
}
