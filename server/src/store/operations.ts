// The operations history (ticket 18, Settings > Operations): an append-only log of what MAGI did, kept with no expiry
// (migrations/014_operations.sql, 015_operations_ticket.sql). A row never holds a secret: secret-named details are dropped and secret-shaped text is redacted
// here, before any write. Writing a row never fails the action that made it: record() catches and logs to the console.
import type { Pool } from 'pg'

export const OP_KINDS = ['login', 'conversation', 'apply', 'service', 'agent', 'credential', 'ticket'] as const
export type OpKind = (typeof OP_KINDS)[number]
export type OpOutcome = 'ok' | 'warn' | 'failed'

/** A row to record. `by`: 'user', 'system', a Magus name, or the address of a failed login. */
export interface OpEntry {
  kind: OpKind
  outcome: OpOutcome
  title: string
  by: string
  /** Ordered [label, value] pairs; never a secret. */
  details?: Array<[string, string | number]>
}
export interface OpRow {
  id: string
  at: string
  kind: OpKind
  outcome: OpOutcome
  title: string
  by: string
  details: Array<[string, string]>
}
/** What the routes and the Hub call: never throws. */
export interface OpLog {
  record(e: OpEntry): Promise<void>
}

/** A detail whose label names a secret is never kept, whatever its value. */
const SECRET_LABEL = /pass(word|phrase)?|token|secret|\bkey\b|api.?key|cookie|auth|credential|session|bearer/i
/** Text that looks like a secret: long hex, known key prefixes, a Bearer value, a long unbroken token-like run. */
const SECRET_TEXT = [
  /\bBearer\s+\S+/gi,
  /\b(sk|pk|rk|ghp|gho|ghs|ghu|github_pat|lin_api|xox[abposr]|AKIA|AIza|ntn|secret)[-_][A-Za-z0-9_\-.]{6,}/g,
  /\b[0-9a-f]{32,}\b/gi,
]
/** A long run of token characters holding both letters and digits (a key, a JWT part); a UUID (an id MAGI shows) is kept. */
const TOKEN_RUN = /[A-Za-z0-9+_=.-]{32,}/g
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_TEXT = 500

/** `s` with anything secret-shaped replaced by `[redacted]`, and cut to a sane length. */
export function cleanText(s: string): string {
  let out = String(s)
  for (const re of SECRET_TEXT) out = out.replace(re, '[redacted]')
  out = out.replace(TOKEN_RUN, (m) => (UUID.test(m) || !/[0-9]/.test(m) || !/[A-Za-z]/.test(m) ? m : '[redacted]'))
  return out.length > MAX_TEXT ? `${out.slice(0, MAX_TEXT - 1)}…` : out
}

/** The details as stored: secret-named labels dropped, every value cleaned. */
export function cleanDetails(details: OpEntry['details']): Array<[string, string]> {
  return (details ?? []).filter(([k]) => !SECRET_LABEL.test(k)).map(([k, v]) => [cleanText(k), cleanText(String(v))])
}

export class OperationLog implements OpLog {
  constructor(private pool: Pick<Pool, 'query'>) {}

  async record(e: OpEntry): Promise<void> {
    try {
      await this.pool.query('insert into operations (kind, outcome, title, by, details) values ($1, $2, $3, $4, $5)', [
        e.kind,
        e.outcome,
        cleanText(e.title),
        cleanText(e.by),
        JSON.stringify(cleanDetails(e.details)),
      ])
    } catch (err) {
      // The action already happened: a missing log row must not turn it into a failure.
      console.error(`[operations] not recorded (${e.kind}: ${cleanText(e.title)}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

/** A log that records nothing (route modules built alone, in tests). */
export const noOps: OpLog = { record: async () => {} }

export interface OpQuery {
  kinds?: OpKind[]
  onlyProblems?: boolean
  /** The cursor: rows older than this id. */
  before?: string
  /** 1..200, default 50. */
  limit?: number
}
export const MAX_LIMIT = 200
export const DEFAULT_LIMIT = 50

/** Newest first; `next` is the cursor of the following page, or null when there is none. */
export async function listOperations(pool: Pick<Pool, 'query'>, q: OpQuery): Promise<{ items: OpRow[]; next: string | null }> {
  const limit = Math.min(Math.max(q.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT)
  const where: string[] = []
  const args: unknown[] = []
  if (q.kinds?.length) where.push(`kind = any($${args.push(q.kinds)})`)
  if (q.onlyProblems) where.push("outcome <> 'ok'")
  if (q.before !== undefined) where.push(`id < $${args.push(q.before)}`)
  const { rows } = await pool.query<{ id: string; at: Date; kind: OpKind; outcome: OpOutcome; title: string; by: string; details: Array<[string, string]> }>(
    `select id, at, kind, outcome, title, by, details from operations ${where.length ? `where ${where.join(' and ')}` : ''} order by id desc limit $${args.push(limit + 1)}`,
    args,
  )
  const page = rows.slice(0, limit)
  return {
    items: page.map((r) => ({ id: String(r.id), at: r.at.toISOString(), kind: r.kind, outcome: r.outcome, title: r.title, by: r.by, details: r.details })),
    next: rows.length > limit ? String(page.at(-1)!.id) : null,
  }
}
