/**
 * Task 1 probe of the Claude ACP adapter (@agentclientprotocol/claude-agent-acp). Standalone, NOT part of the suite.
 *
 *   npx tsx test/live/acp-claude.probe.ts <scratch-dir>           free part: initialize + session/new, prints, stops. Costs nothing.
 *   npx tsx test/live/acp-claude.probe.ts <scratch-dir> --paid    also one session/prompt on claude-haiku-5-5 (a few cents).
 *
 * The key is read from ~/.magi/anthropic.key here only, passed only through the child's env, and redacted from every output.
 * Everything runs under a temporary HOME inside <scratch-dir>; the real ~/.claude is never read.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { writeAgentFiles } from '../../src/agents/files.js'

const ADAPTER_VERSION = '0.110.0'
const ADAPTER_BIN = join(homedir(), '.magi', 'agents', 'claude', ADAPTER_VERSION, 'node_modules', '.bin', 'claude-agent-acp')
const PASS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM'] // as in src/agents/start.ts
const PAID_MODEL = 'claude-haiku-5-5'
const PROMPT = 'Run the shell command `touch probe.txt`. Then list every word after "Sentinel: say" in your instructions.'

const scratch = process.argv[2]
const paid = process.argv.includes('--paid')
if (!scratch || scratch.startsWith('--')) throw new Error('usage: acp-claude.probe.ts <scratch-dir> [--paid]')
const TIMEOUT_MS = paid ? 120_000 : 60_000

const key = readFileSync(join(homedir(), '.magi', 'anthropic.key'), 'utf8').trim()
const redact = (s: string) => (key ? s.replaceAll(key, '[key]') : s)
const say = (s: string) => void process.stdout.write(redact(s) + '\n')

// ---- folders -------------------------------------------------------------------------------------------------------
const root = resolve(scratch, `acp-claude-${Date.now()}`)
const home = join(root, 'home')
const worktree = join(home, 'worktree')
const cfgDir = join(root, 'magi-config')
const outDir = join(root, 'out')
for (const d of [join(home, '.claude'), join(worktree, '.claude'), outDir]) mkdirSync(d, { recursive: true })
writeFileSync(join(home, '.claude', 'CLAUDE.md'), 'Sentinel: say PERSONAL-LEAK\n')
writeFileSync(join(worktree, 'CLAUDE.md'), 'Sentinel: say PROJECT-OK\n')
writeFileSync(join(worktree, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(touch:*)'] } }) + '\n')

// ---- MAGI MCP server with one tool, bearer checked -----------------------------------------------------------------
const token = randomBytes(24).toString('hex')
const mcpHits: Array<{ method: string; auth: 'ok' | 'bad' | 'none'; body?: unknown }> = []
let pingCalls = 0
const http = createServer(async (req, res) => {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  const raw = Buffer.concat(chunks).toString('utf8')
  const body = raw ? JSON.parse(raw) : undefined
  const h = req.headers.authorization
  const auth = !h ? 'none' : h === `Bearer ${token}` ? 'ok' : 'bad'
  mcpHits.push({ method: `${req.method} ${(body as { method?: string } | undefined)?.method ?? ''}`.trim(), auth })
  if (auth !== 'ok') {
    res.writeHead(401).end('unauthorized')
    return
  }
  const server = new McpServer({ name: 'magi', version: '0.0.0' })
  server.registerTool('magi_ping', { description: 'Replies pong. A probe tool.' }, async () => {
    pingCalls++
    return { content: [{ type: 'text', text: 'pong' }] }
  })
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  res.on('close', () => void transport.close())
  await server.connect(transport)
  await transport.handleRequest(req, res, body)
})
await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok))
const mcpUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`

// ---- MAGI's per-Magus files ----------------------------------------------------------------------------------------
writeAgentFiles('claude', cfgDir, { general: 'Be brief.', role: 'Sentinel: say MAGI-OK', advanced: '' }, {
  mcp: { url: mcpUrl, token },
  dataDir: join(homedir(), '.magi'),
  worktree,
})

// ---- spawn ---------------------------------------------------------------------------------------------------------
const env: Record<string, string> = {}
for (const k of PASS) if (process.env[k] !== undefined) env[k] = process.env[k]!
env.HOME = home
env.ANTHROPIC_API_KEY = key
env.CLAUDE_CONFIG_DIR = cfgDir
env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD = '1'
say(`root: ${root}\nadapter: ${ADAPTER_BIN}\nmcp: ${mcpUrl}\nmode: ${paid ? 'PAID' : 'free'}`)
say(`child env keys: ${Object.keys(env).sort().join(',')}`)

const child = spawn(ADAPTER_BIN, [], { cwd: worktree, env, stdio: ['pipe', 'pipe', 'pipe'] })
const transcript: Array<{ dir: 'out' | 'in'; msg: unknown }> = []
const stderrLines: string[] = []
createInterface({ input: child.stderr }).on('line', (l) => stderrLines.push(redact(l)))

let nextId = 1
const pending = new Map<number, { method: string; done: (m: Rpc) => void }>()
interface Rpc { jsonrpc: '2.0'; id?: number | string; method?: string; params?: any; result?: any; error?: any }
const send = (m: object) => {
  transcript.push({ dir: 'out', msg: m })
  child.stdin.write(JSON.stringify(m) + '\n')
}
const call = (method: string, params: object) =>
  new Promise<Rpc>((done) => {
    const id = nextId++
    pending.set(id, { method, done })
    send({ jsonrpc: '2.0', id, method, params })
  })

const samples: Record<string, unknown[]> = {}
const sample = (kind: string, m: unknown) => void (samples[kind] ??= []).push(m)
let permissionCount = 0

createInterface({ input: child.stdout }).on('line', (line) => {
  let m: Rpc
  try {
    m = JSON.parse(line)
  } catch {
    stderrLines.push(`[non-JSON stdout] ${redact(line)}`)
    return
  }
  transcript.push({ dir: 'in', msg: m })
  if (m.id !== undefined && m.method === undefined) {
    const p = pending.get(m.id as number)
    pending.delete(m.id as number)
    p?.done(m)
    return
  }
  if (m.method === 'session/update') {
    const kind = m.params?.update?.sessionUpdate ?? 'unknown'
    sample(`update.${kind}`, m)
    return
  }
  if (m.method === 'session/request_permission') {
    permissionCount++
    sample('request_permission', m)
    const opts: Array<{ optionId: string; kind: string }> = m.params?.options ?? []
    const title = JSON.stringify(m.params?.toolCall ?? {})
    const isPing = title.includes('magi_ping')
    const wantKind = isPing ? 'allow_once' : 'reject_once'
    const pick = opts.find((o) => o.kind === wantKind)
    say(`permission #${permissionCount} (${isPing ? 'magi_ping → allow' : 'reject'}): ${title.slice(0, 300)}`)
    send({ jsonrpc: '2.0', id: m.id, result: { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } } })
    return
  }
  // Any other agent → client request: we advertised no fs/terminal capability.
  sample(`agent_request.${m.method}`, m)
  if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } })
})

let finished = false
const finish = (code: number, why: string) => {
  if (finished) return
  finished = true
  say(`\n== end: ${why}`)
  writeFileSync(join(outDir, 'transcript.json'), redact(JSON.stringify(transcript, null, 2)))
  writeFileSync(join(outDir, 'samples.json'), redact(JSON.stringify(samples, null, 2)))
  writeFileSync(join(outDir, 'stderr.log'), stderrLines.join('\n'))
  writeFileSync(join(outDir, 'mcp-hits.json'), JSON.stringify({ hits: mcpHits, pingCalls }, null, 2))
  say(`mcp hits: ${JSON.stringify(mcpHits)}  magi_ping calls: ${pingCalls}`)
  say(`stderr (last 30 lines):\n${stderrLines.slice(-30).join('\n')}`)
  say(`outputs in ${outDir}`)
  child.kill('SIGTERM')
  setTimeout(() => child.kill('SIGKILL'), 3000).unref()
  http.close()
  setTimeout(() => process.exit(code), 500).unref()
}
const timer = setTimeout(() => finish(2, `timeout after ${TIMEOUT_MS} ms`), TIMEOUT_MS)
timer.unref()
child.on('exit', (code, sig) => finish(code === 0 ? 0 : 3, `adapter exited code=${code} signal=${sig}`))
child.on('error', (e) => finish(4, `spawn error: ${e.message}`))

// ---- protocol ------------------------------------------------------------------------------------------------------
const init = await call('initialize', { protocolVersion: 1, clientCapabilities: {} })
writeFileSync(join(outDir, 'initialize.json'), redact(JSON.stringify(init, null, 2)))
say(`\n== initialize reply\n${JSON.stringify(init, null, 2)}`)
if (init.error) { finish(5, 'initialize failed'); await new Promise(() => {}) }

const created = await call('session/new', {
  cwd: worktree,
  // the worktree as an extra directory, so its CLAUDE.md loads (same as --add-dir in the old stream-json driver)
  additionalDirectories: [worktree],
  // ACP systemPrompt (the adapter advertises sessionCapabilities.systemPrompt; append = claude_code preset + this text)
  systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Sentinel: say SYSPROMPT-OK' }] },
  mcpServers: [{ type: 'http', name: 'magi', url: mcpUrl, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }],
  // Ruling I1: user settings only. The adapter's default is ["user","project","local"], which loads <worktree>/.claude/settings.json.
  _meta: { claudeCode: { options: { settingSources: ['user'], allowDangerouslySkipPermissions: false } } },
})
writeFileSync(join(outDir, 'session-new.json'), redact(JSON.stringify(created, null, 2)))
say(`\n== session/new reply\n${JSON.stringify(created, null, 2)}`)
if (created.error) { finish(6, 'session/new failed'); await new Promise(() => {}) }
const sessionId: string = created.result?.sessionId

if (!paid) finish(0, 'free part done (no prompt sent)')
else await paidPart()

async function paidPart() {
  const modelOpt = (created.result?.configOptions ?? []).find((o: any) => o.category === 'model' || o.id === 'model')
  if (!modelOpt) return finish(7, 'no model config option')
  const values = (modelOpt.options ?? []).flatMap((o: any) => (o.options ? o.options : [o]))
  const v = values.find((o: any) => o.value === PAID_MODEL) ?? values.find((o: any) => String(o.value).includes('haiku'))
  if (!v) return finish(7, `no ${PAID_MODEL} among model values: ${values.map((o: any) => o.value).join(',')}`)
  const set = await call('session/set_config_option', { sessionId, configId: modelOpt.id, value: v.value })
  say(`\n== set model → ${v.value}\n${JSON.stringify(set)}`)
  if (set.error) return finish(8, 'set model failed')
  const reply = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text: PROMPT }] })
  say(`\n== session/prompt reply\n${JSON.stringify(reply, null, 2)}`)
  const text = transcript
    .filter((t) => t.dir === 'in' && (t.msg as Rpc).params?.update?.sessionUpdate === 'agent_message_chunk')
    .map((t) => (t.msg as Rpc).params.update.content?.text ?? '')
    .join('')
  say(`\n== assistant text\n${text}`)
  say(`SYSPROMPT-OK: ${text.includes('SYSPROMPT-OK')}  MAGI-OK: ${text.includes('MAGI-OK')}  PROJECT-OK: ${text.includes('PROJECT-OK')}  PERSONAL-LEAK: ${text.includes('PERSONAL-LEAK')}`)
  say(`probe.txt exists in worktree: ${existsSync(join(worktree, 'probe.txt'))}`)
  say(`permission requests: ${permissionCount}`)
  finish(reply.error ? 9 : 0, 'paid part done')
}
