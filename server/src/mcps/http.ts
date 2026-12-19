import type { FastifyInstance } from 'fastify'
import type { MagusId } from '../agents/types.js'
import { IDS } from '../runtime/roles.js'
import { redact } from '../runtime/conversation.js'
import { type Connection, effective, type McpEntry, type McpStore, type Rules, secretValues, maskArgs, maskUrl, maskedUrlSlots, restoreUrl, urlOrigin } from '../store/mcps.js'
import type { McpPool } from './client.js'
import { noOps, type OpLog } from '../store/operations.js'

export interface McpsDeps {
  store: Pick<McpStore, 'list' | 'save' | 'remove'>
  pool: Pick<McpPool, 'tools'>
  /** MCPs were saved or deleted (their names, the old one too on a rename): the open Conversation's Magi pick up their new tool list at their next turn. */
  changed?: (names: string[]) => Promise<void>
  /** The operations history (ticket 18): MCPs added, changed and removed, by name only. */
  ops?: OpLog
}

const BULLETS = '••••'
/** A secret as the page sees it: four bullets, plus its last 4 characters when it is longer than 8 (a short one would show too much). */
export const mask = (v: string): string => (v.length > 8 ? BULLETS + v.slice(-4) : BULLETS)

type Map_ = Record<string, string>
const maskMap = (m: Map_ | undefined): Map_ | undefined => (m ? Object.fromEntries(Object.entries(m).map(([k, v]) => [k, mask(v)])) : m)
const maskRules = (r: Rules): Rules => ({ ...r, ...(r.args && { args: maskArgs(r.args, mask) }), ...(r.env && { env: maskMap(r.env) }), ...(r.headers && { headers: maskMap(r.headers) }) })
const maskConnection = (c: Connection): Connection =>
  'command' in c ? { ...c, ...(c.args && { args: maskArgs(c.args, mask) }), ...(c.env && { env: maskMap(c.env) }) } : { ...c, url: maskUrl(c.url, mask), ...(c.headers && { headers: maskMap(c.headers) }) }

const view = (e: McpEntry) => ({
  id: e.id,
  name: e.name,
  connection: maskConnection(e.connection),
  rules: maskRules(e.rules),
  ...(e.timeoutMs !== undefined && { timeoutMs: e.timeoutMs }),
  magi: Object.fromEntries(IDS.map((id) => [id, { on: e.magi[id].on, rules: e.magi[id].rules ? maskRules(e.magi[id].rules) : null }])),
})

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStrMap = (v: unknown): v is Map_ => isObj(v) && Object.values(v).every((x) => typeof x === 'string')
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')

function rulesShape(v: unknown, where: string, errors: string[]): Rules | null {
  const before = errors.length
  if (!isObj(v)) {
    errors.push(`${where}: expected an object with args, env and headers`)
    return null
  }
  for (const k of Object.keys(v)) if (!['args', 'env', 'headers'].includes(k)) errors.push(`${where}: unknown key "${k}" (only args, env and headers)`)
  if (v.args !== undefined && !isStrList(v.args)) errors.push(`${where}.args: expected a list of strings`)
  if (v.env !== undefined && !isStrMap(v.env)) errors.push(`${where}.env: expected an object of strings`)
  if (v.headers !== undefined && !isStrMap(v.headers)) errors.push(`${where}.headers: expected an object of strings`)
  return errors.length > before ? null : (v as Rules)
}

/*
 * Fix round 4 (controller ruling): a masked value is kept only when every other field of the section that holds it is identical to the stored one.
 * A section is the connection (command, args, env; or url, headers), the general rules, or one Magus's rules (args, env, headers). Masks are
 * compared as masks; adding, removing or changing anything else in the section means the secrets must be typed again. Two sections are joined at
 * run time, so they also count: a rules secret goes with the connection (it is kept only if the connection is unchanged too), and for stdio the
 * connection's env and args run with every rules env and rules args merged in, so a connection secret is kept only if no rules env and no rules
 * args changed, at any level. Env: NODE_OPTIONS or PATH in a rules env would load code next to the token. Args (fix round 5, R4-2, controller
 * ruling (a)): for `docker run … image`, `sh -c` or `env`, appended args replace the program that gets the token. Fail closed, no launcher list;
 * the cost is retyping the connection secrets after a rules args edit.
 * Name, a Magus's on/off switch and the timeout are outside every section, so changing them keeps every secret.
 */
const has = (v: string): boolean => v.includes(BULLETS)
const hasOwn = (m: Map_, k: string): boolean => Object.prototype.hasOwnProperty.call(m, k)
/** Same keys; each value equals the stored one or its mask (the page masks every env and headers value). */
function sameMap(incoming: Map_ | undefined, stored: Map_ | undefined): boolean {
  const i = incoming ?? {}
  const o = stored ?? {}
  const keys = Object.keys(i)
  return keys.length === Object.keys(o).length && keys.every((k) => hasOwn(o, k) && (i[k] === o[k] || i[k] === mask(o[k]!)))
}
/** Same length; each arg equals the stored one or, at a secret position, its mask. */
function sameArgs(incoming: string[] | undefined, stored: string[] | undefined): boolean {
  const i = incoming ?? []
  const o = stored ?? []
  const m = maskArgs(o, mask)
  return i.length === o.length && i.every((x, n) => x === o[n] || x === m[n])
}
const sameRules = (incoming: Rules | null | undefined, stored: Rules | null | undefined): boolean =>
  sameArgs(incoming?.args, stored?.args) && sameMap(incoming?.env, stored?.env) && sameMap(incoming?.headers, stored?.headers)
/** The URL is the stored one, with masks only where the stored secrets are (and the same origin as new URL() reads it, R2-1). */
function sameUrl(incoming: string, stored: string): boolean {
  const origin = urlOrigin(incoming)
  if (origin === null || origin !== urlOrigin(stored)) return false
  const r = restoreUrl(incoming, stored, mask, BULLETS)
  return !r.error && r.url === stored
}
/** The masked slots of a section, as the user reads them: `arg 4`, `env GITHUB_TOKEN`, `header Authorization`. */
const maskedSlots = (r: { args?: string[]; env?: Map_; headers?: Map_ }): string[] => [
  ...(r.args ?? []).flatMap((a, n) => (has(a) ? [`arg ${n + 1}`] : [])),
  ...Object.entries(r.env ?? {}).flatMap(([k, v]) => (has(v) ? [`env ${k}`] : [])),
  ...Object.entries(r.headers ?? {}).flatMap(([k, v]) => (has(v) ? [`header ${k}`] : [])),
]
const refuse = (where: string, slots: string[], errors: string[]): void => {
  for (const slot of slots) errors.push(`${where} ${slot}: a masked value is kept only when nothing else in its connection and rules changed; type the secrets again`)
}
const pick = (incoming: Map_, stored: Map_ | undefined): Map_ => Object.fromEntries(Object.keys(incoming).map((k) => [k, stored![k]!]))
/** A rules section: the stored values when it may keep them, else the body as sent (any mask left in it is an error). */
function settleRules(r: Rules, old: Rules | null | undefined, keepIt: boolean, where: string, errors: string[]): Rules {
  if (keepIt && old)
    return { ...r, ...(r.args && { args: r.args.map((_, n) => old.args![n]!) }), ...(r.env && { env: pick(r.env, old.env) }), ...(r.headers && { headers: pick(r.headers, old.headers) }) }
  refuse(where, maskedSlots(r), errors)
  return r
}

/** The body as an entry (masked secrets replaced by the stored ones), or the errors. */
function entryFrom(b: unknown, old: McpEntry | undefined): { ok: true; value: Omit<McpEntry, 'id'> } | { ok: false; errors: string[] } {
  const errors: string[] = []
  const o = isObj(b) ? b : {}
  if (typeof o.name !== 'string') errors.push('name: expected a string')
  const rules = o.rules === undefined ? {} : rulesShape(o.rules, 'rules', errors)
  const m = isObj(o.magi) ? o.magi : {}
  const magusRules: Partial<Record<MagusId, Rules | null>> = {}
  const on: Partial<Record<MagusId, boolean>> = {}
  for (const id of IDS) {
    const x = m[id]
    if (!isObj(x) || typeof x.on !== 'boolean') {
      errors.push(`${id}: expected { on: boolean, rules: object | null }`)
      continue
    }
    on[id] = x.on
    magusRules[id] = x.rules === null || x.rules === undefined ? null : rulesShape(x.rules, `${id}.rules`, errors)
  }
  let connection: Connection | null = null
  /** The connection is the stored one, masks aside: rules secrets may follow it. */
  let connSame = false
  const c = o.connection
  if (!isObj(c)) errors.push('connection: expected an object')
  else if (typeof c.command === 'string') {
    const argsOk = c.args === undefined || isStrList(c.args)
    const envOk = c.env === undefined || isStrMap(c.env)
    if (!argsOk) errors.push('connection.args: expected a list of strings')
    if (!envOk) errors.push('connection.env: expected an object of strings')
    const args = argsOk ? (c.args as string[] | undefined) : undefined
    const env = envOk ? (c.env as Map_ | undefined) : undefined
    const oc = old && 'command' in old.connection ? old.connection : undefined
    connSame = !!oc && argsOk && envOk && oc.command === c.command && sameArgs(args, oc.args) && sameMap(env, oc.env)
    // The connection runs with each level's rules env and args merged in: a changed rules env (NODE_OPTIONS, PATH) or rules args (after a docker image) would reach the token.
    const joined = (r: Rules | null | undefined, was: Rules | null | undefined) => sameMap(r?.env, was?.env) && sameArgs(r?.args, was?.args)
    const rulesSame = !!old && joined(rules, old.rules) && IDS.every((id) => joined(magusRules[id], old.magi[id]?.rules))
    if (connSame && rulesSame) connection = { command: c.command, ...(args !== undefined && { args: args.map((_, n) => oc!.args![n]!) }), ...(env !== undefined && { env: pick(env, oc!.env) }) }
    else {
      refuse('connection', maskedSlots({ args, env }), errors)
      connection = { command: c.command, ...(args !== undefined && { args }), ...(env !== undefined && { env }) }
    }
  } else if (typeof c.url === 'string') {
    if (/[\\\t\r\n]/.test(c.url)) errors.push('connection.url: must not contain a backslash, a tab or a line break')
    try {
      if (!/^https?:$/.test(new URL(c.url).protocol)) errors.push('connection.url: expected an http or https address')
    } catch {
      errors.push('connection.url: not a valid address')
    }
    const headersOk = c.headers === undefined || isStrMap(c.headers)
    if (!headersOk) errors.push('connection.headers: expected an object of strings')
    const headers = headersOk ? (c.headers as Map_ | undefined) : undefined
    const oc = old && 'url' in old.connection ? old.connection : undefined
    connSame = !!oc && headersOk && sameUrl(c.url, oc.url) && sameMap(headers, oc.headers)
    if (connSame) connection = { url: oc!.url, ...(headers !== undefined && { headers: pick(headers, oc!.headers) }) }
    else {
      refuse('connection', [...maskedUrlSlots(c.url, BULLETS), ...maskedSlots({ headers })], errors)
      connection = { url: c.url, ...(headers !== undefined && { headers }) }
    }
  } else errors.push('connection: expected a command or a url')
  const general = rules && settleRules(rules, old?.rules, connSame && sameRules(rules, old?.rules), 'rules', errors)
  const magi: Record<string, { on: boolean; rules: Rules | null }> = {}
  for (const id of IDS) {
    if (on[id] === undefined) continue
    const r = magusRules[id] ?? null
    const was = old?.magi[id]?.rules
    magi[id] = { on: on[id], rules: r && settleRules(r, was, connSame && sameRules(r, was), `${id}.rules`, errors) }
  }
  if (errors.length || !connection || !general) return { ok: false, errors: errors.length ? errors : ['invalid body'] }
  // timeoutMs: absent or null = the default; anything else goes to the store, which checks the range.
  return { ok: true, value: { name: o.name as string, connection, rules: general, magi: magi as McpEntry['magi'], ...(o.timeoutMs !== undefined && o.timeoutMs !== null && { timeoutMs: o.timeoutMs as number }) } }
}

/** Settings > MCPs. No response carries a secret in the clear: env and headers values come back masked. */
export function registerMcps(app: FastifyInstance, d: McpsDeps): void {
  const ops = d.ops ?? noOps
  app.get('/api/mcps', async () => (await d.store.list()).map(view))

  app.post<{ Body: unknown }>('/api/mcps', async (req, reply) => {
    const b = req.body as Record<string, unknown> | undefined
    const id = typeof b?.id === 'string' ? b.id : undefined
    const old = id ? (await d.store.list()).find((e) => e.id === id) : undefined
    const parsed = entryFrom(req.body, old)
    if (!parsed.ok) return reply.code(400).send({ error: parsed.errors.join('; '), errors: parsed.errors })
    const saved = await d.store.save({ ...parsed.value, ...(id !== undefined && { id }) })
    if (!saved.ok) return reply.code(400).send({ error: saved.errors.join('; '), errors: saved.errors })
    const name = parsed.value.name
    await ops.record({ kind: 'credential', outcome: 'ok', title: `MCP ${old ? 'changed' : 'added'} · ${name}`, by: 'user', details: [['MCP', name], ...(old && old.name !== name ? [['Was', old.name] as [string, string]] : [])] })
    await d.changed?.([...new Set([old?.name, parsed.value.name].filter((n): n is string => n !== undefined))])
    const e = (await d.store.list()).find((x) => x.id === saved.id)
    return e ? view(e) : reply.code(500).send({ error: 'saved, but the entry cannot be read back' })
  })

  app.delete<{ Params: { id: string } }>('/api/mcps/:id', async (req, reply) => {
    const gone = (await d.store.list()).find((e) => e.id === req.params.id)
    if (!gone) return reply.code(404).send({ error: 'unknown MCP' })
    await d.store.remove(req.params.id)
    await ops.record({ kind: 'credential', outcome: 'ok', title: `MCP removed · ${gone.name}`, by: 'user', details: [['MCP', gone.name]] })
    await d.changed?.([gone.name])
    return reply.code(204).send()
  })

  /**
   * Connects and lists the tools with their hints. With `{ magus }` (ruling I4) it uses that Magus's effective connection, so the user
   * sees what that Magus gets; without one, the general connection and rules.
   */
  app.post<{ Params: { id: string }; Body: unknown }>('/api/mcps/:id/test', async (req, reply) => {
    const e = (await d.store.list()).find((x) => x.id === req.params.id)
    if (!e) return reply.code(404).send({ error: 'unknown MCP' })
    const magus = isObj(req.body) ? req.body.magus : undefined
    let conn: Connection
    if (magus === undefined) {
      const on = { on: true, rules: null }
      conn = effective({ ...e, magi: { melchior: on, balthasar: on, casper: on } }, 'melchior')!
    } else {
      if (typeof magus !== 'string' || !(IDS as readonly string[]).includes(magus)) return reply.code(400).send({ error: `magus: expected one of ${IDS.join(', ')}` })
      const own = effective(e, magus as MagusId)
      if (!own) return reply.code(400).send({ error: `The MCP "${e.name}" is not enabled for ${magus.toUpperCase()}.` })
      conn = own
    }
    try {
      return { ok: true, tools: await d.pool.tools(conn, { timeoutMs: e.timeoutMs }) }
    } catch (err) {
      return { ok: false, tools: null, error: redact(err instanceof Error ? err.message : String(err), secretValues([e]).sort((a, b) => b.length - a.length)) }
    }
  })
}
