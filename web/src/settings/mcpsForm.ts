// Pure helpers for Settings > MCPs. node --test runs this file directly (the .ts extension on imports).
import { t } from '../i18n/index.ts'
export type MagusId = 'melchior' | 'balthasar' | 'casper'
export interface Rules {
  args?: string[]
  env?: Record<string, string>
  headers?: Record<string, string>
}
export type Connection = { command: string; args?: string[]; env?: Record<string, string> } | { url: string; headers?: Record<string, string> }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The rules box: JSON with only `args` (a list of strings), `env` and `headers` (objects of strings).
 * An empty box is no rules (value null): a Magus with an empty box uses the general rules.
 */
export function parseRules(text: string): { ok: true; value: Rules | null } | { ok: false; error: string } {
  if (text.trim() === '') return { ok: true, value: null }
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch (e) {
    return { ok: false, error: t('settings.mcps.notJson', { message: (e as Error).message }) }
  }
  if (!isObj(v)) return { ok: false, error: t('settings.mcps.expectObject') }
  for (const k of Object.keys(v)) if (!['args', 'env', 'headers'].includes(k)) return { ok: false, error: t('settings.mcps.notAllowed', { key: k }) }
  if (v.args !== undefined && !(Array.isArray(v.args) && v.args.every((x) => typeof x === 'string'))) return { ok: false, error: t('settings.mcps.argsList') }
  for (const k of ['env', 'headers'] as const) {
    const m = v[k]
    if (m !== undefined && !(isObj(m) && Object.values(m).every((x) => typeof x === 'string'))) return { ok: false, error: t('settings.mcps.objOfStrings', { key: k }) }
  }
  return { ok: true, value: v as Rules }
}

/** Who the Test button tests (ruling I4): each Magus with the MCP on, in MAGI order; with none on, once with the general settings (null). */
export function testTargets(magi: Partial<Record<MagusId, { on: boolean }>>): Array<MagusId | null> {
  const on = (['melchior', 'balthasar', 'casper'] as const).filter((m) => magi[m]?.on)
  return on.length ? on : [null]
}

export const rulesText = (r: Rules | null | undefined): string => (r && Object.keys(r).length ? JSON.stringify(r, null, 2) : '')

const BULLETS = '••••'
/** A masked secret from the server. It is sent back byte for byte: never trimmed, unmasked or re-encoded (batch C). */
const masked = (s: string): boolean => s.includes(BULLETS)
export const hasMasked = (texts: string[]): boolean => texts.some(masked)
export const maskedHint = (): string => t('settings.mcps.maskedHint')

/** One `KEY=value` (env) or `Name: value` (headers) per line; blank lines are skipped. A masked value is kept exactly as shown. */
export function parsePairs(text: string, sep: '=' | ':'): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  const out: Record<string, string> = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const i = raw.indexOf(sep)
    if (i <= 0 || raw.slice(0, i).trim() === '') return { ok: false, error: t('settings.mcps.pairShape', { line, example: sep === '=' ? 'KEY=value' : 'Name: value' }) }
    const rest = raw.slice(i + 1)
    // pairsText writes one space after the colon: take that one back, keep the rest as it is.
    out[raw.slice(0, i).trim()] = masked(rest) ? (sep === ':' && rest.startsWith(' ') ? rest.slice(1) : rest) : rest.trim()
  }
  return { ok: true, value: out }
}
export const pairsText = (m: Record<string, string> | undefined, sep: '=' | ':'): string => Object.entries(m ?? {}).map(([k, v]) => (sep === '=' ? `${k}=${v}` : `${k}: ${v}`)).join('\n')
/**
 * One argument per line. A line with a masked value is kept as it is.
 * `received` are the stored args: a line that is still one of them is kept byte for byte (empty, spaced or masked);
 * only a line the user typed or edited is trimmed, and dropped when blank.
 */
export const argsOf = (text: string, received: string[] = []): string[] => {
  const left = new Map<string, number>()
  for (const a of received) left.set(a, (left.get(a) ?? 0) + 1)
  return text.split('\n').flatMap((l) => {
    const n = left.get(l) ?? 0
    if (n > 0) {
      left.set(l, n - 1)
      return [l]
    }
    return masked(l) ? [l] : l.trim() === '' ? [] : [l.trim()]
  })
}
/** The URL as typed; trimmed only when it holds no masked value. */
export const urlOf = (text: string): string => (masked(text) ? text : text.trim())

/** MCP timeout: whole milliseconds from 1000 to 300000; empty is null (the default of 15 s). */
export function parseTimeout(text: string): { ok: true; value: number | null } | { ok: false; error: string } {
  const raw = text.trim()
  if (raw === '') return { ok: true, value: null }
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN
  if (!Number.isInteger(n) || n < 1000 || n > 300000) return { ok: false, error: t('settings.mcps.timeoutBad') }
  return { ok: true, value: n }
}
export const timeoutText = (v: number | null | undefined): string => (typeof v === 'number' ? String(v) : '')
/** What to send: the received value when the field was not touched (absent stays absent), else the parsed text. */
export function timeoutOf(text: string, received: number | null | undefined): { ok: true; value: number | null | undefined } | { ok: false; error: string } {
  return text === timeoutText(received) ? { ok: true, value: received } : parseTimeout(text)
}
/** DELETE answered 404: the MCP is already gone, so remove it from the list and show no error. */
export const isAlreadyGone = (status: number): boolean => status === 404
