import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { MagusId } from '../agents/types.js'
import { IDS } from '../runtime/roles.js'
import { open, seal } from '../secrets.js'
import { USER } from './conversations.js'

export type Connection = { command: string; args?: string[]; env?: Record<string, string> } | { url: string; headers?: Record<string, string> }
export type Rules = { args?: string[]; env?: Record<string, string>; headers?: Record<string, string> }
export interface McpEntry {
  id: string
  name: string
  connection: Connection
  rules: Rules
  magi: Record<MagusId, { on: boolean; rules: Rules | null }>
  /** How long MAGI waits for this server's answer to one call, in ms (ruling C1); absent = the pool's default (15 s). */
  timeoutMs?: number
}

/** The range a per-MCP timeout may take: a second to five minutes (the pool clamps to the same top). */
export const TIMEOUT_MIN_MS = 1_000
export const TIMEOUT_MAX_MS = 300_000

/** Lowercase, digits and single underscores: `__` separates the MCP name from the tool in `<name>__<tool>`. */
export const NAME_RE = /^[a-z](?:[a-z0-9]|_(?!_)){0,23}$/
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** The connection a Magus gets: null when off; else the connection with the Magus's rules (or the general ones when its own are null). */
export function effective(e: McpEntry, magus: MagusId): Connection | null {
  const m = e.magi[magus]
  if (!m?.on) return null
  const r = m.rules ?? e.rules
  const c = e.connection
  if ('command' in c) return { command: c.command, args: [...(c.args ?? []), ...(r.args ?? [])], env: { ...c.env, ...r.env } }
  return { url: c.url, headers: { ...c.headers, ...r.headers } }
}

/** Names that say a value is a credential: redacted whatever the value. `pat` and `sig` only as whole words (not PATH, not DESIGN). */
const SECRET_NAME = /token|key|secret|pass|pwd|(?:^|[^a-z])pat(?:$|[^a-z])|dsn|webhook|creds?|auth|cookie|bearer|session|signature|(?:^|[^a-z])sig(?:$|[^a-z])|private/i
/** Names that end in a credential word: a real credential, redacted from 4 characters. Other secret names (AUTH_ENABLED, TOKEN_TTL) only from 8. */
const STRONG_NAME = /(?:token|key|secret|pass|password|pwd|dsn|webhook|creds?)$|(?:^|[^a-z])(?:pat|sig)$/i
/** Names (env, headers, query keys) whose values are known to be ordinary: a folder, a level, a port, a content type, a format. */
const BENIGN_NAME = /(?:^|[_-])(?:dir|dirs|directory|directories|path|paths|root|folder|home|level|region|mode|toolsets|port|host|accept|content-type|user-agent|format|lang|locale|page|limit|offset|sort|order|type|version|fields|include|expand|debug)$/i
const SCHEME = /^(?:bearer|basic|token|digest)\s+(\S.*)$/i
const USERINFO = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:([^/\s@]+)@/i
/** The shortest value redacted: 4 under a strong secret name, 8 under any other name (shorter would garble ordinary text). */
const MIN_NAMED = 4
const MIN_ANY = 8

const safeDecode = (v: string): string => {
  try {
    return decodeURIComponent(v.replace(/\+/g, ' '))
  } catch {
    return v
  }
}
const strictDecode = (v: string): string => {
  try {
    return decodeURIComponent(v)
  } catch {
    return v
  }
}
/** An absolute or `~/` path, or a list of them (`:`, `,` or `;` apart). A path has a second `/` or a dot: `/aB3dEfGh9iJk` alone is not one. */
const isPathList = (v: string): boolean => v.split(/[:,;]/).every((p) => p.trim() === '' || (/^(?:~|\/)\S*$/.test(p.trim()) && p.trim().slice(1).includes('/')))
/** A short ordinary word under a benign name (fix round 4, R3-3): 12 characters or fewer, and not a mix of letters and digits. */
const isShortWord = (v: string): boolean => v.length <= 12 && !(/[A-Za-z]/.test(v) && /\d/.test(v))
const isBool = (v: string): boolean => /^(?:true|false|yes|no|on|off)$/i.test(v)
const isNumber = (v: string): boolean => /^\d+(?:\.\d+)?$/.test(v)

/** A value that is likely a secret whatever its name: a scheme prefix, a password in a URL, or a long unbroken mixed token that is not a path. */
const looksSecret = (v: string): boolean =>
  SCHEME.test(v) || USERINFO.test(v) || (!isPathList(v) && /^[A-Za-z0-9_\-+/=.]{20,}$/.test(v) && /[A-Za-z]/.test(v) && /\d/.test(v))

/** The parts of one value to redact: the value itself and, inside it, the bare token after a scheme and the password of a URL. */
const partsOf = (v: string): string[] => [v, SCHEME.exec(v)?.[1], USERINFO.exec(v)?.[1]].filter((x): x is string => !!x)

/** Values known to be ordinary by name and shape (fix round 4, ruling 2): a media type, a User-Agent, a region, a toolsets list. Other shapes under these names follow the usual rules. */
const KNOWN_SHAPE: [RegExp, (v: string) => boolean][] = [
  [/^(?:accept|content-type)$/i, (v) => /^[a-z]+\/[a-z0-9.+-]+(\s*;\s*[a-z-]+=[A-Za-z0-9.-]+)*$/.test(v)],
  [/^user-agent$/i, (v) => /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)?(\s+[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)?)*$/.test(v) && !/[A-Za-z0-9]{16,}/.test(v)],
  [/_region$/i, (v) => /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/.test(v)],
  [/_toolsets$/i, (v) => /^[a-z_]+(,[a-z_]+)*$/.test(v)],
]
const knownShape = (name: string, v: string): boolean => KNOWN_SHAPE.some(([n, ok]) => n.test(name) && ok(v))

/** The secret value of an env, headers, query or flag entry, with what is inside it: none for an ordinary one. */
function valueSecrets(name: string, v: unknown): string[] {
  if (typeof v !== 'string') return []
  // A value that carries a credential is redacted before any exemption.
  if (looksSecret(v)) return partsOf(v).filter((x) => x.length >= MIN_NAMED)
  if (isBool(v)) return []
  if (SECRET_NAME.test(name)) {
    if (STRONG_NAME.test(name)) return v.length >= MIN_NAMED ? [v] : []
    return v.length >= (isNumber(v) ? 6 : MIN_ANY) ? [v] : []
  }
  if (knownShape(name, v)) return []
  if (v.length < MIN_ANY || isPathList(v) || (BENIGN_NAME.test(name) && (isNumber(v) || isShortWord(v)))) return []
  return partsOf(v)
}
const isSecretValue = (name: string, v: string): boolean => valueSecrets(name, v).length > 0

/** A URL taken apart so a part can be found by position: its password, path segments and query values. */
interface ParsedUrl {
  head: string
  user: string
  pw: string | undefined
  at: boolean
  hostport: string
  path: string[]
  query: [string, string | null][] | null
  frag: string
}
function parseUrl(raw: string): ParsedUrl | null {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)([^?#]*)(?:\?([^#]*))?(#.*)?$/i.exec(raw)
  if (!m) return null
  const authority = m[2]!
  const at = authority.lastIndexOf('@')
  const info = at >= 0 ? authority.slice(0, at) : ''
  const colon = info.indexOf(':')
  return {
    head: m[1]!,
    user: colon >= 0 ? info.slice(0, colon) : info,
    pw: colon >= 0 ? info.slice(colon + 1) : undefined,
    at: at >= 0,
    hostport: authority.slice(at + 1),
    path: m[3]!.split('/'),
    query: m[4] === undefined ? null : m[4].split('&').map((pair) => (pair.indexOf('=') < 0 ? [pair, null] : [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)])),
    frag: m[5] ?? '',
  }
}
function renderUrl(p: ParsedUrl): string {
  const info = p.at ? `${p.user}${p.pw !== undefined ? `:${p.pw}` : ''}@` : ''
  const q = p.query ? `?${p.query.map(([k, v]) => (v === null ? k : `${k}=${v}`)).join('&')}` : ''
  return `${p.head}${info}${p.hostport}${p.path.join('/')}${q}${p.frag}`
}
/**
 * Where a URL's secrets live: scheme, host and port, as the WHATWG parser the transport uses (`new URL`) reads them. null when it does not parse, or when
 * this file's own parser reads another host (a backslash or a tab can make the two disagree): then nothing is restored.
 */
export const urlOrigin = (raw: string): string | null => {
  const p = parseUrl(raw)
  if (!p) return null
  try {
    const u = new URL(raw)
    const mine = p.hostport.replace(/:\d*$/, '').toLowerCase()
    return mine === u.hostname.toLowerCase() ? u.origin : null
  } catch {
    return null
  }
}

/** Every part of a URL that can carry a secret, by position: `pw`, `p:<segment index>`, `q:<key>:<n>`; `secret` says whether this one is. */
interface Slot {
  id: string
  value: string
  secret: boolean
  set(v: string): void
}
function slotsOf(p: ParsedUrl): Slot[] {
  const out: Slot[] = []
  if (p.pw) out.push({ id: 'pw', value: p.pw, secret: p.pw.length >= MIN_NAMED, set: (v) => void (p.pw = v) })
  p.path.forEach((seg, i) => {
    if (seg) out.push({ id: `p:${i}`, value: seg, secret: seg.includes('••••') || /^[A-Za-z0-9_-]{16,}$/.test(seg) || (/^[A-Za-z0-9_\-.~%]{20,}$/.test(seg) && /\d/.test(seg) && /[A-Za-z]/.test(seg)), set: (v) => void (p.path[i] = v) })
  })
  const seen = new Map<string, number>()
  p.query?.forEach((pair, i) => {
    const [k, v] = pair
    if (v === null || v === '') return
    const n = seen.get(k) ?? 0
    seen.set(k, n + 1)
    out.push({ id: `q:${k}:${n}`, value: v, secret: isSecretValue(safeDecode(k), safeDecode(v)), set: (x) => void (p.query![i] = [k, x]) })
  })
  return out
}

/** A URL slot as the user reads it in an error: `password`, `path segment 2`, `query api_key`. */
function slotName(id: string): string {
  if (id === 'pw') return 'password'
  if (id.startsWith('p:')) return `path segment ${id.slice(2)}`
  const m = /^q:(.*):(\d+)$/.exec(id)!
  return `query ${safeDecode(m[1]!)}${m[2] === '0' ? '' : ` (${Number(m[2]) + 1})`}`
}
/** The slots of a URL that carry a mask, by name (`url` when the mask is somewhere that is not a slot). */
export function maskedUrlSlots(raw: string, bullets: string): string[] {
  if (!raw.includes(bullets)) return []
  const p = parseUrl(raw)
  const names = p ? slotsOf(p).filter((s) => s.value.includes(bullets)).map((s) => slotName(s.id)) : []
  return names.length ? names : ['url']
}

/** The raw secret parts of a URL, as written in it. */
export function urlParts(raw: string): string[] {
  const p = parseUrl(raw)
  if (!p) return USERINFO.test(raw) ? partsOf(raw).filter((x) => x.length >= MIN_NAMED) : []
  return [...new Set(slotsOf(p).filter((x) => x.secret).map((x) => x.value))]
}

/** A URL as the page sees it: each secret part masked, the rest readable. */
export function maskUrl(raw: string, mask: (v: string) => string): string {
  const p = parseUrl(raw)
  if (!p) return raw
  for (const s of slotsOf(p)) if (s.secret) s.set(mask(s.value))
  return renderUrl(p)
}

/**
 * A URL sent back with masks: each masked part gets the stored secret of the SAME position, and only when the origin is unchanged and the mask is
 * exactly the stored one's. Anything else still carrying a mask is an error (returned, never guessed).
 */
export function restoreUrl(incoming: string, stored: string | undefined, mask: (v: string) => string, bullets: string): { url: string; error?: string } {
  const pi = parseUrl(incoming)
  if (!pi) return { url: incoming, ...(incoming.includes(bullets) && { error: 'a masked value matches nothing stored; type the value again' }) }
  const masked = slotsOf(pi).filter((s) => s.value.includes(bullets))
  if (masked.length) {
    const ps = stored ? parseUrl(stored) : null
    if (!ps) return { url: incoming, error: 'a masked value matches nothing stored; type the value again' }
    const oi = urlOrigin(incoming)
    if (oi === null || oi !== urlOrigin(stored!)) return { url: incoming, error: 'the address changed: type the secrets again' }
    const old = new Map(slotsOf(ps).filter((s) => s.secret).map((s) => [s.id, s.value]))
    for (const s of masked) {
      const was = old.get(s.id)
      if (was === undefined || s.value !== mask(was)) return { url: incoming, error: 'a masked value matches nothing stored; type the value again' }
      s.set(was)
    }
  }
  const url = renderUrl(pi)
  return url.includes(bullets) ? { url, error: 'a masked value matches nothing stored; type the value again' } : { url }
}

/** Flags that take no value (fix round 4, ruling 1), so `npx -y <package>` stays readable. */
const NO_VALUE = /^(?:-y|--yes|-q|--quiet|-v|--verbose)$/

/** Where an args list holds a secret: the arg's index, the secret's span inside it (`start` to `end`), and what to redact. Several per arg are allowed. */
interface ArgSlot {
  index: number
  start: number
  end: number
  parts: string[]
}
/** The secret spans of an http(s) URL, by offset in the raw text (fix round 5, R4-1 (a)): the same slots as `maskUrl`. */
function urlSpans(raw: string): { start: number; end: number; parts: string[] }[] | null {
  const p = parseUrl(raw)
  if (!p || renderUrl(p) !== raw) return null
  const out: { start: number; end: number; parts: string[] }[] = []
  slotsOf(p).forEach((s, n) => {
    if (!s.secret) return
    const q = parseUrl(raw)!
    slotsOf(q)[n]!.set('\u0000')
    const start = renderUrl(q).indexOf('\u0000')
    out.push({ start, end: start + s.value.length, parts: [s.value, safeDecode(s.value), strictDecode(s.value)] })
  })
  return out
}
/** `password=`, `pwd=`, `secret=`, `token=`, `key=` inside an arg (a connection string), R4-1 (c). */
const NAMED_PART = /(?:password|pwd|secret|token|key)=([^;&\s]+)/gi
/**
 * `NAME=value` (an env pair, as for `env`, docker's `-e`/`--env`, or positional), R5-1: the value is judged under its name with `valueSecrets`,
 * and the span starts after `=`, so the bare value and its parts (a URL password) are redacted and the mask sits in place. null when not a pair.
 */
function envPairSpans(x: string): { start: number; end: number; parts: string[] }[] | null {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(x)
  if (!m) return null
  const parts = valueSecrets(m[1]!, m[2]!)
  return parts.length ? [{ start: m[1]!.length + 1, end: x.length, parts }] : []
}
/**
 * The secret spans of one arg (or the text after `--flag=`), judged on its own (fix round 5, R4-1): an http(s) URL by its slots; a `Name: value`
 * header by its name and value (so `Authorization: Bearer x` is found); `password=x` style parts; else the whole text when it looks secret.
 */
function textSpans(x: string): { start: number; end: number; parts: string[] }[] {
  if (/^https?:\/\//i.test(x)) {
    const spans = urlSpans(x)
    if (spans) return spans
  }
  const header = /^([A-Za-z0-9_-]+):[ \t]*/.exec(x)
  if (header && !/^[a-z][a-z0-9+.-]*:\/\//i.test(x)) {
    const value = x.slice(header[0].length)
    const parts = valueSecrets(header[1]!, value)
    return parts.length ? [{ start: header[0].length, end: x.length, parts }] : []
  }
  // An env pair, unless its value is itself a list of named parts (a connection string `Server=db;Password=x`), which (c) splits finer.
  const pair = /(?:password|pwd|secret|token|key)=[^;&\s]/i.test(x.slice(x.indexOf('=') + 1)) ? null : envPairSpans(x)
  if (pair) return pair
  const named = [...x.matchAll(NAMED_PART)].filter((m) => m[1]!.length >= MIN_NAMED)
  if (named.length) return named.map((m) => ({ start: m.index! + m[0].length - m[1]!.length, end: m.index! + m[0].length, parts: [m[1]!] }))
  return looksSecret(x) ? [{ start: 0, end: x.length, parts: partsOf(x) }] : []
}
/**
 * The secrets in an args list: the value after a flag whose name says credential (`--api-key X`, `--token=X`), the value after any short flag
 * (`-k X`) from 8 characters unless it is a path or a number (R3-3), and, in any other arg or `--flag=` value, the spans `textSpans` finds. Paths stay.
 */
function argSlots(args: string[] | undefined): ArgSlot[] {
  const out: ArgSlot[] = []
  const a = args ?? []
  const whole = (index: number, parts: string[]) => out.push({ index, start: 0, end: a[index]!.length, parts })
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const next = a[i + 1]
    const flag = /^--?([^=\s]+)(?:=(.*))?$/.exec(x)
    if (flag && SECRET_NAME.test(flag[1]!)) {
      if (flag[2] !== undefined) {
        const parts = valueSecrets(flag[1]!, flag[2])
        if (parts.length) out.push({ index: i, start: x.indexOf('=') + 1, end: x.length, parts })
      } else if (next !== undefined && !next.startsWith('-')) {
        const parts = valueSecrets(flag[1]!, next)
        if (parts.length) whole(++i, parts)
      }
    } else if (NO_VALUE.test(x)) {
      // Takes no value (ruling 1): the next arg is judged on its own at the next step.
    } else if (/^-[A-Za-z]$/.test(x)) {
      const pair = next !== undefined && !next.startsWith('-') ? envPairSpans(next) : null
      if (pair) {
        i++
        for (const sp of pair) out.push({ index: i, ...sp })
      } else if (next !== undefined && !next.startsWith('-') && next.length >= MIN_ANY && !isPathList(next) && !isNumber(next)) whole(++i, partsOf(next))
    } else if (flag && flag[2] !== undefined) {
      const at = x.indexOf('=') + 1
      for (const sp of textSpans(flag[2])) out.push({ index: i, start: at + sp.start, end: at + sp.end, parts: sp.parts })
    } else if (!flag) for (const sp of textSpans(x)) out.push({ index: i, ...sp })
  }
  return out
}
const argSecrets = (args: string[] | undefined): string[] => argSlots(args).flatMap((s) => s.parts)

/** An args list as the page sees it: each secret span masked in place (right to left, so offsets hold), the rest readable. */
export function maskArgs(args: string[], mask: (v: string) => string): string[] {
  const out = [...args]
  for (const s of argSlots(args).sort((p, q) => p.index - q.index || q.start - p.start)) out[s.index] = out[s.index]!.slice(0, s.start) + mask(out[s.index]!.slice(s.start, s.end)) + out[s.index]!.slice(s.end)
  return out
}

/**
 * The secrets of the entries, redacted from stored events (ruling R1, rewritten by the C5 fix round). Redaction is the default: an env or
 * headers value of 8 characters or more is redacted unless it is clearly ordinary (a path, a value under a benign name such as a directory,
 * level or port, a number or a boolean). A value under a name that says credential is always redacted, from 4 characters. Also redacted: the
 * bare token after `Bearer `, the password and secret query values of a URL (raw and decoded), and the secret values in args.
 */
export function secretValues(entries: McpEntry[]): string[] {
  const of = (m: Record<string, string> | undefined) => Object.entries(m ?? {}).flatMap(([k, v]) => valueSecrets(k, v))
  const rules = (r: Rules | null | undefined) => [...of(r?.env), ...of(r?.headers), ...argSecrets(r?.args)]
  const urls = (u: string) => urlParts(u).flatMap((p) => [p, safeDecode(p), strictDecode(p)])
  return [
    ...new Set(
      entries
        .flatMap((e) => [
          ...('command' in e.connection ? [...of(e.connection.env), ...argSecrets(e.connection.args)] : [...of(e.connection.headers), ...urls(e.connection.url)]),
          ...rules(e.rules),
          ...IDS.flatMap((id) => rules(e.magi[id]?.rules)),
        ])
        .filter((x) => x.length >= MIN_NAMED),
    ),
  ]
}

/** External MCP servers. Name in the clear; connection, rules and switches sealed with the master key. */
export class McpStore {
  constructor(
    private pool: Pool,
    private key: Buffer | null,
    private userId = USER,
  ) {}

  async list(): Promise<McpEntry[]> {
    const { rows } = await this.pool.query<{ id: string; name: string; secret: Buffer }>('select id, name, secret from mcps where user_id = $1 order by name', [this.userId])
    const out: McpEntry[] = []
    for (const r of rows) {
      if (!this.key) continue
      try {
        const body = JSON.parse(open(this.key, r.secret)) as Omit<McpEntry, 'id' | 'name'>
        out.push({ id: r.id, name: r.name, ...body })
      } catch {
        // Cannot be opened with this master key: skipped, and said (the name only, never the content).
        process.stderr.write(`[mcps] "${r.name}" cannot be opened with this master key: skipped\n`)
      }
    }
    return out
  }

  async save(e: Omit<McpEntry, 'id'> & { id?: string }): Promise<{ ok: true; id: string } | { ok: false; errors: string[] }> {
    if (!this.key) throw new Error('no master key: MAGI cannot store secrets')
    const errors: string[] = []
    if (!NAME_RE.test(e.name)) errors.push('name must be lowercase letters, digits or single underscores (no "__"), start with a letter, at most 24 characters')
    const c = e.connection as Record<string, unknown>
    if (!(typeof c?.command === 'string' && c.command) && !(typeof c?.url === 'string' && c.url)) errors.push('connection needs a command or a url')
    // An env key with a space or "=" is not a valid variable name; a command with a leading dash would be read as an option.
    if (typeof c?.command === 'string' && c.command.startsWith('-')) errors.push('command must not start with "-"')
    const badKeys = (where: string, env: unknown) => {
      for (const k of Object.keys((env ?? {}) as object)) if (!ENV_KEY_RE.test(k)) errors.push(`${where}: "${k}" is not a valid environment variable name`)
    }
    const shape = (where: string, v: unknown) => {
      if (v === undefined) return
      const r = v as Record<string, unknown> | null
      if (r === null || typeof r !== 'object' || Array.isArray(r)) return void errors.push(`${where}: expected an object`)
      args(`${where}.args`, r.args)
      strMap(`${where}.env`, r.env)
      strMap(`${where}.headers`, r.headers)
    }
    const args = (where: string, v: unknown) => {
      if (v !== undefined && !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) errors.push(`${where}: expected a list of strings`)
    }
    const strMap = (where: string, v: unknown) => {
      if (v === undefined) return
      if (v === null || typeof v !== 'object' || Array.isArray(v) || !Object.values(v).every((x) => typeof x === 'string')) errors.push(`${where}: expected an object of strings`)
    }
    if (c && typeof c === 'object') shape('connection', c)
    shape('rules', e.rules)
    for (const id of IDS) if (e.magi?.[id]?.rules != null) shape(`${id} rules`, e.magi[id].rules)
    if (e.timeoutMs !== undefined && !(Number.isInteger(e.timeoutMs) && e.timeoutMs >= TIMEOUT_MIN_MS && e.timeoutMs <= TIMEOUT_MAX_MS))
      errors.push(`timeoutMs must be a whole number of milliseconds between ${TIMEOUT_MIN_MS} and ${TIMEOUT_MAX_MS}`)
    if (typeof c?.url === 'string' && /[\\\t\r\n]/.test(c.url)) errors.push('connection.url must not contain a backslash, a tab or a line break')
    badKeys('connection env', c?.env)
    badKeys('rules env', e.rules?.env)
    for (const id of IDS) {
      if (!e.magi?.[id]) errors.push(`magi.${id} is missing`)
      else badKeys(`${id} rules env`, e.magi[id].rules?.env)
    }
    if (errors.length) return { ok: false, errors }
    if (e.id !== undefined) {
      const own = await this.pool.query('select 1 from mcps where id = $1 and user_id = $2', [e.id, this.userId])
      if (!own.rowCount) return { ok: false, errors: [`no MCP with id "${e.id}"`] }
    }
    const dup = await this.pool.query('select 1 from mcps where user_id = $1 and name = $2 and id <> $3', [this.userId, e.name, e.id ?? ''])
    if (dup.rowCount) return { ok: false, errors: [`an MCP named "${e.name}" already exists`] }
    const id = e.id ?? randomUUID()
    const sealed = seal(this.key, JSON.stringify({ connection: e.connection, rules: e.rules ?? {}, magi: e.magi, ...(e.timeoutMs !== undefined && { timeoutMs: e.timeoutMs }) }))
    try {
      await this.pool.query(
        `insert into mcps (id, user_id, name, secret) values ($1, $2, $3, $4)
         on conflict (id) do update set name = excluded.name, secret = excluded.secret, updated_at = now() where mcps.user_id = excluded.user_id`,
        [id, this.userId, e.name, sealed],
      )
    } catch (err) {
      if ((err as { code?: string }).code === '23505') return { ok: false, errors: [`an MCP named "${e.name}" already exists`] }
      throw err
    }
    return { ok: true, id }
  }

  async remove(id: string): Promise<void> {
    await this.pool.query('delete from mcps where user_id = $1 and id = $2', [this.userId, id])
  }
}
