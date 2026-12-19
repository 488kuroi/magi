// Settings > Operations (ticket 18) against the MAGI server: GET /api/operations?kinds=…&onlyProblems=1&before=<cursor>&limit=…
// (server/src/http.ts, server/src/store/operations.ts). Newest first, by pages; the server keeps the log with no expiry.
// The `.ts` extension lets node --test load this file without a bundler.
import { dateLocale } from '../conversations/conversationsApi.ts'
import { t } from '../i18n/index.ts'
import { apiFetch } from '../shell/authApi.ts'

export type OpKind = 'login' | 'conversation' | 'apply' | 'service' | 'agent' | 'credential' | 'ticket'
export type Outcome = 'ok' | 'warn' | 'failed'

/** One row as the server lists it (server/src/store/operations.ts OpRow). */
export interface Op {
  id: string
  at: string
  kind: OpKind
  outcome: Outcome
  title: string
  /** 'user', 'system', a Magus name, or the address of a failed login. */
  by: string
  details: [string, string][]
}
export interface OpPage {
  items: Op[]
  /** The cursor of the next (older) page, or null. */
  next: string | null
}
export interface OpQuery {
  kinds?: OpKind[]
  onlyProblems?: boolean
  before?: string
  limit?: number
}

/** The kinds MAGI records, as the filters show them. */
// The labels are getters: read when shown, in the language of that moment.
export const KINDS: { key: OpKind; readonly label: string }[] = [
  { key: 'login', get label() { return t('operations.filter.login') } },
  { key: 'conversation', get label() { return t('operations.filter.conversation') } },
  { key: 'apply', get label() { return t('operations.filter.apply') } },
  { key: 'service', get label() { return t('operations.filter.service') } },
  { key: 'agent', get label() { return t('operations.filter.agent') } },
  { key: 'credential', get label() { return t('operations.filter.credential') } },
  { key: 'ticket', get label() { return t('operations.filter.ticket') } },
]
export const KIND_LABEL: Record<OpKind, string> = {
  get login() { return t('operations.kind.login') },
  get conversation() { return t('operations.kind.conversation') },
  get apply() { return t('operations.kind.apply') },
  get service() { return t('operations.kind.service') },
  get agent() { return t('operations.kind.agent') },
  get credential() { return t('operations.kind.credential') },
  get ticket() { return t('operations.kind.ticket') },
}

export const PAGE_SIZE = 50
const whyOf = async (res: Response) => {
  const b = (await res.json().catch(() => null)) as { error?: unknown } | null
  return typeof b?.error === 'string' ? b.error : t('conversations.serverError', { status: res.status })
}

export function operationsUrl(q: OpQuery): string {
  const p = new URLSearchParams()
  if (q.kinds?.length) p.set('kinds', q.kinds.join(','))
  if (q.onlyProblems) p.set('onlyProblems', '1')
  if (q.before) p.set('before', q.before)
  if (q.limit) p.set('limit', String(q.limit))
  const s = p.toString()
  return s ? `/api/operations?${s}` : '/api/operations'
}

export async function listOperations(q: OpQuery): Promise<OpPage | { error: string }> {
  try {
    const res = await apiFetch(operationsUrl(q))
    return res.ok ? ((await res.json()) as OpPage) : { error: await whyOf(res) }
  } catch {
    return { error: t('conversations.unreachable') }
  }
}

const DAY = 24 * 3600 * 1000
const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
const two = (n: number) => String(n).padStart(2, '0')

/** HH:MM in local time. */
export const timeOf = (iso: string) => {
  const d = new Date(iso)
  return `${two(d.getHours())}:${two(d.getMinutes())}`
}

/** The timeline's day heading: `Today · Mon 7 Dec`, `Yesterday · …`, `Mon 30 Nov`, with the year when it is not this one. */
export function dayLabel(iso: string, now = new Date()): string {
  const d = new Date(iso)
  const base = `${d.toLocaleString(dateLocale(), { weekday: 'short' })} ${d.getDate()} ${d.toLocaleString(dateLocale(), { month: 'short' })}`
  const days = Math.round((startOf(now) - startOf(d)) / DAY)
  if (days === 0) return t('operations.today', { date: base })
  if (days === 1) return t('operations.yesterday', { date: base })
  return d.getFullYear() === now.getFullYear() ? base : `${base} ${d.getFullYear()}`
}

/** The rows by day, in the order given (the server's: newest first). */
export function byDay(ops: Op[], now = new Date()): Array<{ day: string; ops: Op[] }> {
  const out: Array<{ day: string; ops: Op[] }> = []
  for (const o of ops) {
    const day = dayLabel(o.at, now)
    const last = out.at(-1)
    if (last?.day === day) last.ops.push(o)
    else out.push({ day, ops: [o] })
  }
  return out
}

/** Who started it, as the page says it. */
export const byLabel = (by: string) => (by === 'user' ? t('operations.you') : by === 'system' ? 'MAGI' : by)
