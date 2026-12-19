import { createHmac, randomBytes } from 'node:crypto'
import type { AgentKind, MagusId } from '../agents/types.js'
import { redact } from '../runtime/conversation.js'
import { effective, secretValues, type McpEntry, type McpStore } from '../store/mcps.js'
import { connectionKey, type ExtTool, type McpPool } from './client.js'

/** Ruling I2: Codex's own approval of MCP tool calls is not verified live yet, so a Codex Magus gets no external tools until it is. */
export const CODEX_EXT_WHY = 'external MCPs not yet verified for Codex'

/** m8: an MCP's error text can echo its own header or query; the agent (and so its provider) only sees it with the entry's secrets redacted, as in POST /api/mcps/:id/test. */
const clean = (text: string, e: McpEntry) => redact(text, secretValues([e]).sort((a, b) => b.length - a.length))

export interface ListedTool {
  name: string
  description?: string
  inputSchema: object
}

/**
 * The external MCP servers as the Magi see them through MAGI's /mcp. A tool is named `<mcpName>__<tool>`;
 * each Magus gets its own effective connection (its rules, or the general ones), and an MCP that cannot be reached
 * is left out of its list while the rest still lists.
 */
export class ExtTools {
  /** Hints of the external tools each Magus was last given, by qualified name; null = listed with no hints. */
  private hints = new Map<MagusId, Map<string, ExtTool['annotations'] | null>>()
  /** Why an MCP could not list its tools to a Magus, by `<magus>:<mcpName>`; cleared when it works again. */
  private down = new Map<string, string>()
  /** Salts the signature: a weak secret cannot be guessed from it by hashing candidates. Lives as long as the process: no Magus survives a MAGI restart, so a new salt restarts nothing. */
  private salt = randomBytes(16)

  constructor(
    private store: Pick<McpStore, 'list'>,
    private pool: Pick<McpPool, 'tools' | 'call'>,
    /** The agent kind of each Magus (its saved config); absent = never Codex. */
    private kindOf?: (magus: MagusId) => Promise<AgentKind>,
  ) {}

  private async isCodex(magus: MagusId): Promise<boolean> {
    return (await this.kindOf?.(magus)) === 'codex'
  }

  /** undefined = not an external tool MAGI listed to this Magus; null = external, with no hints. */
  hintsOf(magus: MagusId, name: string): ExtTool['annotations'] | null | undefined {
    return this.hints.get(magus)?.get(name)
  }

  /** MCPs were saved or deleted: every Magus's hints for them go (the next listing fills them again). */
  forget(mcpNames: string[]): void {
    for (const mine of this.hints.values()) for (const k of [...mine.keys()]) if (mcpNames.some((n) => k.startsWith(`${n}__`))) mine.delete(k)
  }

  private mine(magus: MagusId): Map<string, ExtTool['annotations'] | null> {
    let m = this.hints.get(magus)
    if (!m) this.hints.set(magus, (m = new Map()))
    return m
  }

  async list(magus: MagusId): Promise<ListedTool[]> {
    if (await this.isCodex(magus)) {
      this.hints.delete(magus)
      return []
    }
    const per = await Promise.all(
      (await this.store.list()).map(async (e) => {
        const conn = effective(e, magus)
        const mine = this.mine(magus)
        const forgetMine = () => {
          for (const k of [...mine.keys()]) if (k.startsWith(`${e.name}__`)) mine.delete(k)
        }
        if (!conn) {
          forgetMine()
          return []
        }
        try {
          const tools = await this.pool.tools(conn, { timeoutMs: e.timeoutMs })
          this.down.delete(`${magus}:${e.name}`)
          forgetMine()
          return tools.map((t) => {
            const name = `${e.name}__${t.name}`
            mine.set(name, t.annotations ?? null)
            return { name, ...(t.description !== undefined && { description: t.description }), inputSchema: t.inputSchema }
          })
        } catch (err) {
          this.down.set(`${magus}:${e.name}`, clean(err instanceof Error ? err.message : String(err), e))
          return []
        }
      }),
    )
    return per.flat()
  }

  /** null = the name is not an external tool of any MCP (the caller treats it as a Connector tool). */
  async call(magus: MagusId, name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string } | null> {
    const entries = (await this.store.list()).filter((e) => name.startsWith(`${e.name}__`) && name.length > e.name.length + 2).sort((a, b) => b.name.length - a.name.length)
    const e = entries[0]
    if (!e) return null
    if (await this.isCodex(magus)) return { ok: false, text: `The MCP "${e.name}" is unavailable: ${CODEX_EXT_WHY}` }
    const conn = effective(e, magus)
    if (!conn) return { ok: false, text: `The MCP "${e.name}" is not enabled for ${magus.toUpperCase()}.` }
    const raw = await this.pool.call(conn, name.slice(e.name.length + 2), args, { timeoutMs: e.timeoutMs })
    // Every text that reaches the agent is redacted: ok, isError and call failures alike (I1).
    const r = { ...raw, text: clean(raw.text, e) }
    const key = `${magus}:${e.name}`
    if (r.ok) {
      this.down.delete(key)
      return r
    }
    const why = this.down.get(key)
    return why ? { ok: false, text: `The MCP "${e.name}" is unavailable: ${r.text || why}` } : r
  }

  /** The enabled MCPs of one Magus, and a signature that changes when one is added, removed or its connection changes (never carries a secret). */
  async access(magus: MagusId): Promise<{ names: string[]; sig: string }> {
    // A Codex Magus gets no external MCP (ruling I2), so its access line names none and MCP saves never restart it.
    if (await this.isCodex(magus)) return { names: [], sig: '' }
    const on = (await this.store.list()).flatMap((e) => {
      const conn = effective(e, magus)
      return conn ? [{ name: e.name, conn: connectionKey(conn) }] : []
    })
    const sig = on.length ? createHmac('sha256', this.salt).update(JSON.stringify(on)).digest('hex').slice(0, 16) : ''
    return { names: on.map((o) => o.name), sig }
  }
}

/** What happens when MCPs are saved or deleted (the wiring main.ts hands to /api/mcps): fresh secrets for redaction, stale hints dropped, then the open Conversation's Magi are told. */
export const onMcpsChanged =
  (d: { readSecrets: () => Promise<void>; ext: Pick<ExtTools, 'forget'>; grantsChanged: () => Promise<void> }) =>
  async (names: string[]): Promise<void> => {
    await d.readSecrets()
    d.ext.forget(names)
    return d.grantsChanged()
  }
