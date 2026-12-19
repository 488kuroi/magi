import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { apiKeyMethod, redact } from './acp/driver.js'
import { noOwnership, type Ownership } from '../runtime/owner.js'
import type { Launcher } from './launch.js'

type Json = Record<string, any>

export interface ProbeStart {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  /** `_meta` for session/new (the MAGI entry's). */
  meta?: Record<string, unknown> | null
  timeoutMs?: number
  /** MAGI has the agent's key (in env): an advertised "api-key" auth method is used (ACP authenticate) before session/new. */
  hasKey?: boolean
  /** The agent's key (and any other secret): removed from every error text, which reaches the HTTP response and the page. */
  secrets?: string[]
  /** Who the listing runs as (agents/launch.ts). */
  launcher: Launcher
}

const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)

/** The values of the `model` config option: flat `{value}` items, or groups `{options: [...]}`. */
function modelValues(configOptions: unknown): string[] {
  if (!Array.isArray(configOptions)) return []
  const model = configOptions.find((c) => isObj(c) && c.category === 'model')
  if (!model || !Array.isArray(model.options)) return []
  const out: string[] = []
  for (const o of model.options) {
    if (isObj(o) && Array.isArray(o.options)) for (const g of o.options) isObj(g) && typeof g.value === 'string' && out.push(g.value)
    else if (isObj(o) && typeof o.value === 'string') out.push(o.value)
  }
  return out
}

/** The folders of one model listing: `work` holds the agent's empty config folder `cfg` and its working folder `cwd`. */
export interface ProbeFolders {
  work: string
  cfg: string
  cwd: string
}

/**
 * Makes the listing's empty folders. Without `base`: a private temp folder (tests, the Mac). With `base` (Docker:
 * `<dataDir>/models/melchior`, magi's, group g-melchior, setgid and sticky, made by the entrypoint): the folders are handed to melchior through
 * own.magusDir (ruling 5), so the agent running as melchior can use them, MAGI can remove what it left, and no other Magus can reach them.
 */
export function probeFolders(base: string | null, own: Ownership = noOwnership): ProbeFolders {
  const work = mkdtempSync(join(base ?? tmpdir(), 'magi-models-'))
  const cfg = join(work, 'config')
  const cwd = join(work, 'cwd')
  mkdirSync(cfg, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  // `work` is made 700 by mkdtemp: melchior cannot enter it until magusDir, which sets cfg and cwd first and `work` last (review C1).
  // The base is sticky, so melchior cannot rename `work` and put a link at its name; the walk also goes through descriptors.
  if (base) own.magusDir('melchior', work)
  return { work, cfg, cwd }
}

/**
 * Starts the agent, runs `initialize`, `authenticate` (only with the key and an "api-key" method) and `session/new` with no prompt, reads the `model` option's values and stops it.
 * Rejects with `models: <why>` on an error answer, an exit, or no answer within the timeout, redacted (`secrets` and anything shaped
 * like a key). The process never outlives the call: the promise settles once it has exited (at most 3 s after the answer), so the
 * caller can remove its folders.
 * It runs as the Magus user `melchior` (ruling 2): never as `installer`, which runs untrusted install scripts under the same uid and
 * could read this process's environment (the key); spec §9 says installer reads no key.
 */
export function probeModels(s: ProbeStart): Promise<string[]> {
  return new Promise<string[]>((resolve, reject) => {
    const run = s.launcher.wrap('melchior', { cmd: s.command, args: s.args, env: s.env })
    const child = spawn(run.cmd, run.args, { cwd: s.cwd, env: run.env, stdio: ['pipe', 'pipe', 'ignore'] })
    let done = false
    let exited = false
    let step: 'initialize' | 'authenticate' | 'session/new' = 'initialize'
    const gone = new Promise<void>((r) => {
      child.on('exit', () => {
        exited = true
        r()
      })
      // A process that never started has no exit to wait for.
      child.on('error', () => child.pid === undefined && r())
    })
    const finish = (err: Error | null, models?: string[]) => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.stdin.end()
      if (!exited) {
        child.kill('SIGTERM')
        setTimeout(() => exited || child.kill('SIGKILL'), 2000).unref()
      }
      const settle = () => (err ? reject(new Error(redact(err.message, '', ...(s.secrets ?? [])))) : resolve(models!))
      // Settles at the exit; a kill that never lands (both signals refused) cannot hold the caller for ever.
      void Promise.race([gone, new Promise((r) => setTimeout(r, 3000).unref())]).then(settle)
    }
    const timer = setTimeout(() => finish(new Error(`models: no answer to ${step}`)), s.timeoutMs ?? 30_000)
    const write = (o: Json) => child.stdin.writable && child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n')
    child.stdin.on('error', () => {})
    child.on('error', (e) => finish(new Error(`models: ${e.message}`)))
    child.on('exit', (code) => finish(new Error(`models: the agent exited (${code}) before answering`)))
    createInterface({ input: child.stdout }).on('line', (line) => {
      let m: Json
      try {
        m = JSON.parse(line)
      } catch {
        return
      }
      if (!isObj(m)) return
      // MAGI offers nothing to the agent: any request from it is refused, never left hanging.
      if (typeof m.method === 'string' && m.id !== undefined) return void write({ id: m.id, error: { code: -32601, message: `MAGI does not handle ${m.method}` } })
      if (m.id !== 1 && m.id !== 2 && m.id !== 3) return
      if (m.error && step === 'authenticate') return finish(new Error(`models: API key authentication failed: ${String(m.error.message ?? 'error')}`))
      if (m.error) return finish(new Error(`models: ${step} failed: ${String(m.error.message ?? 'error')}`))
      const newSession = () => {
        step = 'session/new'
        write({ id: 2, method: 'session/new', params: { cwd: s.cwd, mcpServers: [], ...(s.meta ? { _meta: s.meta } : {}) } })
      }
      if (m.id === 1 && step === 'initialize') {
        // Only the method id: the agent reads the key from its env, so the key never travels in a JSON message.
        const methodId = s.hasKey ? apiKeyMethod(m.result) : null
        if (!methodId) return newSession()
        step = 'authenticate'
        write({ id: 3, method: 'authenticate', params: { methodId } })
      } else if (m.id === 3 && step === 'authenticate') {
        newSession()
      } else if (m.id === 2 && step === 'session/new') {
        const models = modelValues(m.result?.configOptions)
        if (!models.length) return finish(new Error('models: the agent offers no model option'))
        finish(null, models)
      }
    })
    write({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })
  })
}
