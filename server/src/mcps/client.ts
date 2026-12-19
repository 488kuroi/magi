import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { DEFAULT_INHERITED_ENV_VARS, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { TIMEOUT_MAX_MS, type Connection } from '../store/mcps.js'

export interface ExtTool {
  name: string
  description?: string
  inputSchema: object
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
}

const canon = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canon(x)])) : v
const exactEnv = (extra?: Record<string, string>): Record<string, string> => ({
  ...(process.env.PATH !== undefined && { PATH: process.env.PATH }),
  ...(process.env.HOME !== undefined && { HOME: process.env.HOME }),
  ...extra,
})
export const connectionKey = (c: Connection): string => JSON.stringify(canon(c))
/**
 * The stdio child's whole env (ruling I3): PATH, HOME and the Connection's own vars, nothing inherited, passed as the spawn env so no
 * value is on argv. The SDK spreads its defaults (USER, SHELL, TERM, LOGNAME...) under ours: each one we do not set is given as
 * undefined, which Node's spawn leaves out of the child env.
 */
const childEnv = (extra?: Record<string, string>): Record<string, string> => {
  const env = exactEnv(extra)
  const unset = Object.fromEntries(DEFAULT_INHERITED_ENV_VARS.filter((k) => !(k in env)).map((k) => [k, undefined]))
  return { ...unset, ...env } as Record<string, string>
}

const DEFAULT_TIMEOUT_MS = 15_000
/** Per-call options: how long to wait for this MCP's server (its own setting, ruling C1). */
export interface CallOpts {
  timeoutMs?: number
}

/** One live client per distinct effective connection. A failed or timed-out client is dropped, so the next call reconnects. */
interface Live {
  client: Client
  ready: Promise<void>
}

export class McpPool {
  private clients = new Map<string, Live>()

  constructor(private opts: { timeoutMs?: number } = {}) {}

  /** The pool's default wait: 15 s, or the constructor's value up to 30 s; NaN, zero or negative is the default. */
  private get timeout() {
    const t = this.opts.timeoutMs
    return typeof t === 'number' && Number.isFinite(t) && t > 0 ? Math.min(t, 30_000) : DEFAULT_TIMEOUT_MS
  }

  /** The wait for one call: the MCP's own `timeoutMs` (capped at 5 minutes) or the pool's default. */
  private limit(o?: CallOpts): number {
    const t = o?.timeoutMs
    return typeof t === 'number' && Number.isFinite(t) && t > 0 ? Math.min(t, TIMEOUT_MAX_MS) : this.timeout
  }

  /** Listing is bounded by the pool default even when the MCP's own call limit is longer: one slow server must not hold back every tool a Magus lists. */
  async tools(conn: Connection, o?: CallOpts): Promise<ExtTool[]> {
    const key = connectionKey(conn)
    const ms = Math.min(this.limit(o), this.timeout)
    let used: Live | undefined
    try {
      return await this.within(ms, async () => {
        used = this.live(conn, key, ms)
        await used.ready
        const client = used.client
        const res = await client.listTools(undefined, { timeout: ms })
        return res.tools.map((t) => {
          const a = t.annotations
          const annotations = a ? { ...(a.readOnlyHint !== undefined && { readOnlyHint: a.readOnlyHint }), ...(a.destructiveHint !== undefined && { destructiveHint: a.destructiveHint }) } : undefined
          return { name: t.name, ...(t.description !== undefined && { description: t.description }), inputSchema: t.inputSchema, ...(annotations && { annotations }) }
        })
      })
    } catch (err) {
      await this.drop(key, used)
      throw err
    }
  }

  async call(conn: Connection, tool: string, args: object, o?: CallOpts): Promise<{ ok: boolean; text: string }> {
    const key = connectionKey(conn)
    const ms = this.limit(o)
    let used: Live | undefined
    try {
      return await this.within(ms, async () => {
        used = this.live(conn, key, ms)
        await used.ready
        const client = used.client
        const res = await client.callTool({ name: tool, arguments: args as Record<string, unknown> }, undefined, { timeout: ms })
        const parts = Array.isArray(res.content) ? (res.content as { type: string; text?: string }[]) : []
        const text = parts.map((p) => (p.type === 'text' ? (p.text ?? '') : `[${p.type}]`)).join('\n')
        return { ok: !res.isError, text }
      })
    } catch (err) {
      await this.drop(key, used)
      return { ok: false, text: err instanceof Error ? err.message : String(err) }
    }
  }

  async closeAll(): Promise<void> {
    const all = [...this.clients.values()]
    this.clients.clear()
    await Promise.all(all.map((l) => l.client.close().catch(() => {})))
  }

  /** The Live under this key, connecting it when there is none; the caller awaits `ready`. Synchronous, so a call always knows which Live it used. */
  private live(conn: Connection, key: string, ms: number): Live {
    let live = this.clients.get(key)
    if (!live) {
      live = this.connect(conn, ms)
      this.clients.set(key, live)
      const l = live
      l.ready.catch(() => {
        if (this.clients.get(key) === l) this.clients.delete(key)
      })
    }
    return live
  }

  /** `ms` also bounds the start (initialize); the SDK's own default would be 60 s. The first caller of a connection sets it. */
  private connect(conn: Connection, ms: number): Live {
    const client = new Client({ name: 'magi', version: '1.0.0' })
    const transport =
      'command' in conn
        ? new StdioClientTransport({ command: conn.command, args: conn.args ?? [], env: childEnv(conn.env), stderr: 'ignore' })
        : new StreamableHTTPClientTransport(new URL(conn.url), { requestInit: { headers: conn.headers ?? {} } })
    const ready = client.connect(transport, { timeout: ms }).catch(async (err) => {
      await client.close().catch(() => {})
      throw err
    })
    return { client, ready }
  }

  private async drop(key: string, used: Live | undefined): Promise<void> {
    // only the Live the failing call used: a newer healthy client under the same key stays
    if (!used) return
    if (this.clients.get(key) === used) this.clients.delete(key)
    await used.client.close().catch(() => {})
  }

  private within<T>(ms: number, fn: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout
    const limit = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error(`MCP server did not answer within ${ms} ms`)), ms)
    })
    return Promise.race([fn(), limit]).finally(() => clearTimeout(timer))
  }
}
