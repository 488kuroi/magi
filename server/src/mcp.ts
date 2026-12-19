import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { type CallCtx, toolsFor } from './connectors/tools.js'
import type { ListedTool } from './mcps/ext.js'
import type { MagusId } from './agents/types.js'
import type { Grants, Kind } from './store/connectors.js'

/**
 * One token per Magus process. It names the (Conversation, Magus) a call acts for; it is not a vendor credential,
 * so a Magus that reads its own token can do exactly what its Grant allows and nothing more.
 */
export class McpTokens {
  private byToken = new Map<string, CallCtx>()

  issue(ctx: CallCtx): string {
    const token = randomBytes(32).toString('hex')
    this.byToken.set(token, ctx)
    return token
  }

  lookup(token: string): CallCtx | null {
    return this.byToken.get(token) ?? null
  }

  revoke(conversationId: string): void {
    for (const [t, c] of this.byToken) if (c.conversationId === conversationId) this.byToken.delete(t)
  }
}

export interface McpDeps {
  tokens: McpTokens
  grantsOf: () => Promise<Partial<Record<Kind, Grants>>>
  runner: { call(ctx: CallCtx, name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> }
  /** External MCP servers (Settings > MCPs): their tools are listed as `<mcpName>__<tool>`. */
  ext?: { list(magus: MagusId): Promise<ListedTool[]>; call(magus: MagusId, name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string } | null> }
  /** Stores a `magi_declare` call in the token owner's open Conversation (Hub.declare). */
  declare?: (ctx: CallCtx, args: Record<string, unknown>) => Promise<{ ok: boolean; text: string }>
  /** A `magi_request_file` call (Hub.requestFile); absent = MAGI has no shared host folder, the tool is not listed. */
  requestFile?: (ctx: CallCtx, args: Record<string, unknown>) => Promise<{ ok: boolean; text: string }>
  /** A `magi_open_port` call (Hub.openPort); absent = no service port pool, the tool is not listed (spec 2026-12-04-reachable-services §4). */
  openPort?: (ctx: CallCtx, args: Record<string, unknown>) => Promise<{ ok: boolean; text: string }>
  /** A `magi_declare_service` call (Hub.declareService); absent = no service port pool, the tool is not listed (spec §5). */
  declareService?: (ctx: CallCtx, args: Record<string, unknown>) => Promise<{ ok: boolean; text: string }>
  /** Ruling S15 (Hub.serviceBind): where a service listens, as the tool descriptions say it: 0.0.0.0 in the container, else 127.0.0.1. */
  serviceBind?: string
}

/** MAGI's own tool, always listed: the Magus declares a dangerous call, or quotes its own rule, just before the call (spec goal 5). */
export const DECLARE = 'magi_declare'
const DECLARE_TOOL = {
  name: DECLARE,
  description:
    'Call this on its own, and wait for its answer, just before an action that touches production, a database, money, customers or sensitive data: MAGI asks the user first, with your reason. To skip a card, quote in `rule` one exact sentence of your own specific rules that authorises the action. It applies only to your next call that is exactly `call`, and is dropped at the end of the turn.',
  inputSchema: {
    type: 'object',
    properties: {
      call: { type: 'string', description: 'The exact action you are about to take: the shell command text, or the tool name, a space and its main argument (file path, key or id; the tool name alone when it has none).' },
      danger: { type: 'string', description: 'Why the action is dangerous. MAGI shows the user a card with this reason.' },
      rule: { type: 'string', description: 'One exact sentence of your own specific rules that authorises the action, copied word for word.' },
    },
    required: ['call'],
  },
}

/** MAGI's own tool when a shared host folder is set: ask the user for one file outside the Project (spec 2026-12-02-docker-runtime §7). */
export const REQUEST_FILE = 'magi_request_file'
const REQUEST_FILE_TOOL = {
  name: REQUEST_FILE,
  description:
    "Ask the user for one file outside your Project, inside the user's shared host folder. MAGI shows the user a card with the path and your reason; on Approve it copies the file into your inbox and answers with its path, on Deny it answers `the user refused this file`. Credentials (keys, .ssh, .env files, cloud and agent logins) are refused without asking.",
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'The file, relative to the shared host folder, with / between folder names (for example `notes/plan.md`).' },
      why: { type: 'string', description: 'Why you need it, in one sentence. The user reads it on the card.' },
    },
    required: ['path', 'why'],
  },
}

const KIND = { type: 'string', enum: ['http', 'tcp'], description: '`http` (the default): a page or an API, shown as a link. `tcp`: anything else (a database), shown as host:port.' }
const PATH = { type: 'string', description: 'For http: the path the link opens, for example `/app` (default: the root).' }
const NAME = { type: 'string', description: 'A short name for the service, for example `web` or `api`: letters, digits, `.`, `_`, `-`. The same name keeps the same port.' }

/** MAGI's own tool with a service port pool, one-Magus mode only: a port the user can reach (spec 2026-12-04-reachable-services §4). */
export const OPEN_PORT = 'magi_open_port'
const openPortTool = (bind: string) => ({
  name: OPEN_PORT,
  description: `In a turn addressed to you alone: get a port the user can open from their computer for a service you run in your clone. ${
    bind === '0.0.0.0' ? 'Listen on 0.0.0.0 at that port (127.0.0.1 is unreachable from outside the container).' : `Listen on ${bind} at that port (any other address would open it to the user's network).`
  } MAGI answers with the port and the user's address, probes the port for 120 s and shows the user a service card once something listens; call it again to probe again. Refused in a three-Magi turn.`,
  inputSchema: { type: 'object', properties: { name: NAME, kind: KIND, path: PATH }, required: ['name'] },
})

/** MAGI's own tool with a service port pool, in three-Magi mode: how MAGI runs the published result (spec §5, ruling S11). */
export const DECLARE_SERVICE = 'magi_declare_service'
const declareServiceTool = (bind: string) => ({
  name: DECLARE_SERVICE,
  description: `Three-Magi mode: declare how MAGI runs the result as a service the user can open, during your answer in a three-Magi turn or, as the integrator, during the merge; only the declaration of the version MAGI publishes is kept. After that version is published, MAGI exports the merged branch and runs \`command\` in \`cwd\` with HOST=${bind} and PORT=<a leased port>. When no Magus changed a file, MAGI starts the last declaration of each name as soon as all answers are in, from the current version. Never give its address as live before MAGI reports it running. The last call with a name wins; the declaration stays for later turns. Name, cwd and command are required, unless you call it with only \`none: true\` to say the result is no service.`,
  inputSchema: {
    type: 'object',
    properties: {
      name: NAME,
      cwd: { type: 'string', description: 'The folder to run in, relative to the repository root (`.` for the root): no `..`, not absolute.' },
      command: { type: 'string', description: 'A shell command line that installs what it needs and starts the service on $HOST:$PORT, for example `npm install && npm run dev -- --host $HOST --port $PORT`.' },
      kind: KIND,
      path: PATH,
      none: { type: 'boolean', description: 'Instead of a service: `true` alone (no name, cwd or command) declares that the result is no service; as the integrator during the merge it drops the services you proposed earlier in this turn.' },
    },
    // name, cwd and command are required unless `none` is true (checked by MAGI).
  },
})

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

/** MAGI's own MCP server for the Magi: JSON-RPC 2.0 over HTTP POST, JSON responses only (MCP streamable HTTP without streams). */
export function registerMcp(app: FastifyInstance, d: McpDeps): void {
  const ctxOf = (req: FastifyRequest) => {
    const auth = req.headers.authorization ?? ''
    return auth.startsWith('Bearer ') ? d.tokens.lookup(auth.slice(7)) : null
  }
  // S-56: the token is checked before the body is read (onRequest), and a body is at most 1 MiB (the server's own limit is 30 MB, for
  // uploads): a Magus cannot make MAGI parse a huge body.
  const onRequest = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!ctxOf(req)) return reply.code(401).send({ error: 'unknown MAGI token' })
  }
  app.post('/mcp', { bodyLimit: 1_048_576, onRequest }, async (req, reply) => {
    const ctx = ctxOf(req)
    if (!ctx) return reply.code(401).send({ error: 'unknown MAGI token' })
    const m = (req.body ?? {}) as Rpc
    if (m.id === undefined) return reply.code(202).send() // a notification needs no answer
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result })
    switch (m.method) {
      case 'initialize':
        return ok({
          protocolVersion: typeof m.params?.protocolVersion === 'string' ? m.params.protocolVersion : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'magi', version: '0.2.0' },
          instructions: 'Tools for the services connected to MAGI. You see only what your Grant allows; delete tools ask the user every time.',
        })
      case 'ping':
        return ok({})
      case 'tools/list':
      {
        const own = toolsFor(await d.grantsOf(), ctx.magus).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
        const bind = d.serviceBind ?? '127.0.0.1'
        const services = [...(d.openPort ? [openPortTool(bind)] : []), ...(d.declareService ? [declareServiceTool(bind)] : [])]
        return ok({ tools: [DECLARE_TOOL, ...(d.requestFile ? [REQUEST_FILE_TOOL] : []), ...services, ...own, ...((await d.ext?.list(ctx.magus)) ?? [])] })
      }
      case 'tools/call': {
        const name = String(m.params?.name ?? '')
        const args = (m.params?.arguments ?? {}) as Record<string, unknown>
        // External tools are never in AgentStart.mcp.allowed, so Claude Code raises an approval for each call before it gets here.
        const r =
          name === DECLARE
            ? ((await d.declare?.(ctx, args)) ?? { ok: false, text: 'Not stored: MAGI cannot take declarations right now.' })
            : name === REQUEST_FILE && d.requestFile
              ? await d.requestFile(ctx, args)
              : name === OPEN_PORT && d.openPort
                ? await d.openPort(ctx, args)
                : name === DECLARE_SERVICE && d.declareService
                  ? await d.declareService(ctx, args)
                  : ((name.includes('__') ? await d.ext?.call(ctx.magus, name, args) : null) ?? (await d.runner.call(ctx, name, args)))
        return ok({ content: [{ type: 'text', text: r.text }], isError: !r.ok })
      }
      default:
        return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } }
    }
  })
}
