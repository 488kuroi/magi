import { lstatSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { cachedRegistry, type MagiEntry, MAGI_ENTRIES, readRegistry, type RegistryAgent } from './agents/catalog.js'
import { isolationFor } from './agents/files.js'
import { install, type InstallIo, uninstall } from './agents/install.js'
import type { Launcher } from './agents/launch.js'
import { redact } from './agents/acp/driver.js'
import { probeFolders, probeModels } from './agents/models.js'
import { type KeyCheck, vendorKeyCheck } from './agents/keyCheck.js'
import { removeTree } from './runtime/workspace.js'
import { commandProblem, PASS, refusal } from './agents/start.js'
import type { MagusId } from './agents/types.js'
import { noOwnership, type Ownership } from './runtime/owner.js'
import { IDS } from './runtime/roles.js'
import type { AgentKeyStore } from './store/agentKeys.js'
import type { AgentStore, InstalledAgent } from './store/agents.js'
import type { MagiConfigStore } from './store/magiConfig.js'
import { noOps, type OpLog } from './store/operations.js'

/** S-39, review part 1 Minor 3: variable names that make a runtime load or run code (a prefix for the loaders and git). */
const LOADS_CODE_PREFIX = /^(LD_|DYLD_|GIT_)/
const LOADS_CODE = new Set([
  'NODE_OPTIONS', 'NODE_PATH', 'BASH_ENV', 'ENV', 'PROMPT_COMMAND', 'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME', 'PYTHONINSPECT',
  'PERL5OPT', 'PERL5LIB', 'PERLLIB', 'RUBYOPT', 'RUBYLIB', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS',
])
/** Every variable MAGI sets in an agent's start besides PASS (agents/start.ts: isolationFor of each kind, gitSafeEnv's GIT_*). */
const MAGI_SETS = new Set([
  ...(['claude', 'codex', 'gemini'] as const).flatMap((k) => Object.keys(isolationFor(k, '/c', '/w', 'melchior').env)),
  // Gemini's own system-prompt override (not set by MAGI, but it would replace MAGI's rules).
  'GEMINI_SYSTEM_MD',
])

/** An install error as the operations history keeps it: its message only (store/operations.ts redacts secret-shaped text). */
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** Settings > Agents (spec 2026-11-23-acp-agents, goals 2-3, decisions 3 and 7). */
export interface AgentsDeps {
  store: Pick<AgentStore, 'list' | 'get' | 'save' | 'setModels' | 'remove'>
  /** Which Magus uses which agent. */
  magi: Pick<MagiConfigStore, 'get'>
  /**
   * The keys set from this page (spec 2026-12-09-agent-keys-in-page), sealed with the master key: they win over the key files. The same
   * store main.ts reads at every Magus start. Default: none (only the key files; setting a key is refused).
   */
  keys?: Pick<AgentKeyStore, 'value' | 'savedAt' | 'set' | 'remove' | 'forget'>
  dataDir: string
  /** Where the key files are (config.ts keysDir). Default: dataDir. */
  keysDir?: string
  io: InstallIo
  /** Who the model listing runs as (agents/launch.ts): sudo in the container, direct in tests. */
  launcher: Launcher
  fetch: typeof fetch
  /** Registry platform key, e.g. `darwin-aarch64`. Default: this machine's. */
  platform?: string
  /** Default 10 s. */
  registryTimeoutMs?: number
  /** Default 30 s. */
  probeTimeoutMs?: number
  /** Where the model listing makes its folders (models.ts probeFolders); Docker: `<dataDir>/models/melchior`. Default: a private temp folder. */
  probeDir?: string
  /** Docker: opens an installed agent to the Magi read-only, and hands the listing's folders to melchior (runtime/owner.ts). Default: none. */
  own?: Ownership
  /** Extra variables for the process that lists models (tests only). */
  probeEnv?: Record<string, string>
  /**
   * Whether a Conversation's melchior agent is alive now (main.ts, agents/start.ts liveAgents): the reap after a listing kills every
   * melchior process, so it is skipped then (Task 4 m1). Default: none is.
   */
  melchiorBusy?: () => boolean
  /** The installed list changed: the server reads it again. */
  changed?: () => Promise<void>
  /** The operations history (ticket 18): installs, updates and removals. */
  ops?: OpLog
}

type Status = InstalledAgent['status'] | 'not installed'

/** An id, key variable or key file: letters, digits, `.`, `_`, `-`. */
const NAME = /^[A-Za-z0-9._-]+$/
/** An agent id also starts with a letter or digit (it becomes a folder name under <dataDir>/agents). */
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const REGISTRY_ERROR_TIMEOUT_S = 10

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

const platformKey = (): string => {
  const os = process.platform === 'win32' ? 'windows' : process.platform
  const arch = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : process.arch
  return `${os}-${arch}`
}

/** `1.10.0` > `1.9.0`. Non-numeric parts compare as text. */
function newer(a: string, b: string): boolean {
  const pa = a.split(/[.+-]/)
  const pb = b.split(/[.+-]/)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '0'
    const y = pb[i] ?? '0'
    const nx = Number(x)
    const ny = Number(y)
    if (Number.isInteger(nx) && Number.isInteger(ny)) {
      if (nx !== ny) return nx > ny
    } else if (x !== y) return x > y
  }
  return false
}

/** Stems (the part before `.key`) of MAGI's own credentials: never an agent's key file. One line per new connector. */
export const RESERVED_KEY_STEMS = ['master', 'jira', 'notion', 'linear', 'google', 'gmail', 'slack', 'github', 'atlassian', 'mcp']
/** An agent key file: `<stem>.key`, letters, digits and `-`. */
const KEY_FILE = /^[a-z0-9][a-z0-9-]*\.key$/i

/** Why this key file name may not be used, or null. It would otherwise put a MAGI secret into the agent's environment. */
function keyFileProblem(keysDir: string, id: string, keyFile: string): string | null {
  if (!KEY_FILE.test(keyFile)) return 'keyFile must be a plain file name like my-agent.key (letters, digits, -)'
  // Compared lower-case: on macOS `Master.Key` is the master key too.
  const lower = keyFile.toLowerCase()
  if (RESERVED_KEY_STEMS.includes(lower.slice(0, -'.key'.length))) return `keyFile ${keyFile} is a MAGI secret (reserved)`
  const other = MAGI_ENTRIES.find((e) => e.keyFile.toLowerCase() === lower && e.id !== id)
  if (other) return `keyFile ${keyFile} is the key of ${other.name}: it is a MAGI secret (reserved)`
  try {
    if (!lstatSync(join(keysDir, keyFile)).isFile()) return `keyFile ${keyFile} is not a plain file in the keys folder`
  } catch {
    // does not exist yet: fine
  }
  return null
}

const upper = (m: MagusId) => m.toUpperCase()

export function registerAgents(app: FastifyInstance, d: AgentsDeps): void {
  const ops = d.ops ?? noOps
  /** An agent install, update or removal in the operations history (ticket 18). */
  const logAgent = (outcome: 'ok' | 'failed', title: string, id: string, extra: Array<[string, string]> = []) =>
    ops.record({ kind: 'agent', outcome, title: `${title} · ${id}`, by: 'user', details: [['Agent', id], ...extra] })
  const platform = d.platform ?? platformKey()
  const own = d.own ?? noOwnership
  const registryMs = d.registryTimeoutMs ?? REGISTRY_ERROR_TIMEOUT_S * 1000

  /** fetch with a deadline: an error the page can show, never a request that hangs. */
  const timedFetch = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    try {
      return await d.fetch(url, { ...init, signal: AbortSignal.timeout(registryMs) })
    } catch (e) {
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new Error(`registry: timed out after ${Math.round(registryMs / 1000)} s`)
      throw e
    }
  }) as typeof fetch
  const registry = (refresh: boolean) => readRegistry(d.dataDir, timedFetch, refresh)
  const changed = async () => void (await d.changed?.())
  const keysDir = d.keysDir ?? d.dataDir

  const entryOf = (id: string): MagiEntry | null => MAGI_ENTRIES.find((e) => e.id === id) ?? null
  const usedBy = async (id: string): Promise<MagusId[]> => {
    const c = await d.magi.get()
    return IDS.filter((m) => c.magi[m].agent === id)
  }
  /** The key in use for an agent: the one saved from the page wins over its key file (spec 2026-12-09). Never leaves the server. */
  const keyOf = (id: string, keyFile: string): { key: string; source: 'page' | 'file' } | null => {
    const page = d.keys?.value(id) ?? null
    if (page) return { key: page, source: 'page' }
    try {
      const key = readFileSync(join(keysDir, keyFile), 'utf8').trim()
      return key ? { key, source: 'file' } : null
    } catch {
      return null
    }
  }
  const regOf = (list: RegistryAgent[], a: { id: string; registryId?: string }) => list.find((r) => r.id === (a.registryId ?? a.id))

  /**
   * The model list is filled by MAGI on its own (spec goal 4): after Install, after Update, and when the key changes (the page lists a
   * stale row as soon as it reads it). The last failed listing per agent (already redacted) is shown on its row, like a manual one.
   */
  const modelsError = new Map<string, string>()
  /** The stamp of the last listing that failed, per agent: the same version and key are not tried again in a loop. */
  const triedWith = new Map<string, string>()
  const keyFileOf = (a: InstalledAgent) => join(keysDir, entryOf(a.id)?.keyFile ?? a.keyFile)
  /** The version and, for a key saved from the page, when it was saved; else the key file's modification time and size: never the key. */
  const stampOf = (a: InstalledAgent): string => {
    const saved = d.keys?.savedAt(a.id) ?? null
    if (saved) return `${a.version}|page:${saved.getTime()}`
    try {
      const st = statSync(keyFileOf(a))
      return `${a.version}|${st.mtimeMs}:${st.size}`
    } catch {
      return `${a.version}|no key`
    }
  }
  /** Installed, may start here, and the models were not listed (nor tried) with this version and key. */
  const modelsStale = (a: InstalledAgent | null): boolean => {
    if (!a || refusal({ entry: entryOf(a.id), installed: a, dataDir: d.dataDir })) return false
    const stamp = stampOf(a)
    return stamp !== (a.modelsFor ?? null) && stamp !== triedWith.get(a.id)
  }
  /**
   * Starts the agent in empty folders, reads its model option with no prompt (probeModels), and saves the list with its stamp.
   * Rejects with the redacted reason, which also stays on the agent's row. The caller checks refusal() first.
   */
  async function listModels(a: InstalledAgent): Promise<string[]> {
    const entry = entryOf(a.id)
    const stamp = stampOf(a)
    triedWith.set(a.id, stamp)
    let key = ''
    // An empty folder for the agent's own config and one as its working folder: it reads nothing of the user's.
    const { work, cfg, cwd } = probeFolders(d.probeDir ?? null, own)
    try {
      const env: Record<string, string> = {}
      for (const k of PASS) if (process.env[k] !== undefined) env[k] = process.env[k]!
      // The listing runs as melchior (ruling 2): Gemini reads melchior's system settings.
      Object.assign(env, isolationFor(entry?.native ?? null, cfg, cwd, 'melchior').env, d.probeEnv ?? {})
      // The page's key, else the file's (spec 2026-12-09); with none, the agent may answer without one, or say why not.
      key = keyOf(a.id, entry?.keyFile ?? a.keyFile)?.key ?? ''
      if (key) env[entry?.keyEnv ?? a.keyEnv] = key
      const models = await probeModels({ command: a.command, args: a.args, cwd, env, meta: entry?.sessionMeta ?? null, timeoutMs: d.probeTimeoutMs, hasKey: !!key, secrets: key ? [key] : [], launcher: d.launcher })
      await d.store.setModels(a.id, models, stamp)
      modelsError.delete(a.id)
      return models
    } catch (e) {
      const why = redact(e instanceof Error ? e.message : String(e), key)
      modelsError.set(a.id, why)
      throw new Error(why)
    } finally {
      // The listing's process is gone here (probeModels settles after its exit), but what it started as melchior may live on, with
      // the key in its environment (Task 4 m1): melchior is reaped first, unless a Conversation's melchior agent is alive (the reap
      // would kill it too; its own stop reaps melchior later). A failed reap is only logged.
      if (!(d.melchiorBusy?.() ?? false))
        await d.launcher.reap('melchior').catch((e: unknown) => console.error(`reap melchior after a model listing failed: ${e instanceof Error ? e.message : String(e)}`))
      // What it wrote as melchior is in g-melchior with the Magi's umask 007, so magi removes it (ruling 5), with the no-follow
      // descriptor walk (final review C1): melchior can write and rename in this folder, and a live melchior process could swap a
      // subfolder for a link mid-removal; a path-based rm would then delete what the link points at, as magi. Best effort: what
      // cannot go (a file the agent locked on purpose) stays inside melchior's models folder, which no other Magus can open.
      // Never turns a listing into a failure.
      try {
        removeTree(work)
      } catch {
        // left in place
      }
    }
  }
  /** After Install or Update: a failed listing never fails them (its error is on the row). */
  const listQuietly = async (id: string) => {
    const a = await d.store.get(id)
    if (a && !refusal({ entry: entryOf(id), installed: a, dataDir: d.dataDir })) await listModels(a).catch(() => {})
  }

  /** One row of the page. Never carries a key. */
  async function view(a: InstalledAgent | null, entry: MagiEntry | null, cache: RegistryAgent[], used: MagusId[]) {
    const id = (a?.id ?? entry?.id)!
    const reg = regOf(cache, { id, registryId: entry?.registryId })
    const keyFile = entry?.keyFile ?? a!.keyFile
    const status: Status = a ? a.status : 'not installed'
    const inUse = keyOf(id, keyFile)
    return {
      id,
      /** The page matches registry rows to MAGI entries by it (claude -> claude-acp). */
      registryId: entry?.registryId ?? null,
      name: entry?.name ?? reg?.name ?? id,
      version: a?.version ?? '',
      status,
      tested: entry?.tested ?? false,
      keyPresent: inUse !== null,
      /** Which key is in use (spec 2026-12-09): the one saved from this page, the key file, or none. */
      keySource: inUse?.source ?? null,
      /** When the page's key was saved; null when the key in use is not one from the page. */
      keySavedAt: inUse?.source === 'page' ? (d.keys?.savedAt(id)?.toISOString() ?? null) : null,
      keyFile,
      /** Where the key goes: shown on the page, the key itself never is. */
      keyPath: join(keysDir, keyFile),
      usedBy: used,
      models: a?.models ?? null,
      /** The last automatic or manual listing failed: why (redacted). */
      modelsError: modelsError.get(id) ?? null,
      /** The version or the key changed since the models were listed: the page lists them again on its own. */
      modelsStale: modelsStale(a),
      update: a && a.status === 'installed' && a.source === 'registry' && reg && newer(reg.version, a.version) ? reg.version : null,
    }
  }
  async function viewOf(id: string) {
    const [a, cache, c] = [await d.store.get(id), cachedRegistry(d.dataDir)?.agents ?? [], await d.magi.get()]
    return view(a, entryOf(id), cache, IDS.filter((m) => c.magi[m].agent === id))
  }

  app.get('/api/agents', async () => {
    const [list, cache, c] = [await d.store.list(), cachedRegistry(d.dataDir)?.agents ?? [], await d.magi.get()]
    const used = (id: string) => IDS.filter((m) => c.magi[m].agent === id)
    const rows = []
    for (const e of MAGI_ENTRIES) rows.push(await view(list.find((a) => a.id === e.id) ?? null, e, cache, used(e.id)))
    for (const a of list) if (!entryOf(a.id)) rows.push(await view(a, null, cache, used(a.id)))
    return { agents: rows }
  })

  app.get<{ Querystring: { refresh?: string } }>('/api/agents/registry', async (req) => {
    const r = await registry(req.query.refresh === '1')
    return { agents: r.agents, fetchedAt: r.fetchedAt, ...(r.error ? { error: r.error } : {}) }
  })

  /** Installs a registry agent into the agents folder; the key file and variable are the MAGI entry's, or the ones given. */
  async function installHost(k: { id: string; keyFile: string; keyEnv: string }, reg: RegistryAgent): Promise<InstalledAgent> {
    const r = await install(d.dataDir, reg, platform, d.io)
    // MAGI runs with umask 007: the installed files reach the Magi and the Synthesizer only through this (read and run, never write).
    own.agentsReadOnly(join(d.dataDir, 'agents', reg.id))
    return { id: k.id, version: r.version, source: 'registry', status: 'installed', command: r.command, args: r.args, keyFile: k.keyFile, keyEnv: k.keyEnv, models: null }
  }

  /** Saves an added or installed agent and records it in the operations history (its models are not listed here). */
  async function keep(a: InstalledAgent): Promise<void> {
    await d.store.save(a)
    // S-43: MAGI runs with umask 007, so a custom agent's folder reaches the Magi only through this (read and run, never write).
    if (a.source === 'custom') {
      const agentDir = join(d.dataDir, 'agents', a.id)
      let isDir = false
      try {
        isDir = lstatSync(agentDir).isDirectory()
      } catch {
        // no folder yet
      }
      if (isDir) own.agentsReadOnly(agentDir)
    }
    await logAgent('ok', a.source === 'custom' ? 'Custom agent added' : 'Agent installed', a.id, a.version ? [['Version', a.version]] : [])
  }

  /**
   * The Install of a MAGI entry, or of a row left by the old "to install in Docker" status (it keeps its key file and variable): the agent
   * to keep, or why not with its HTTP code. A failed install is recorded in the operations history.
   */
  async function installKnown(id: string, entry: MagiEntry | null, legacy: InstalledAgent | null): Promise<{ agent: InstalledAgent } | { code: number; error: string }> {
    if (legacy?.source === 'custom') {
      // Saved before the folder rule: Install checks the command too, and leaves the row as it was when it is outside.
      const outside = commandProblem(d.dataDir, id, legacy.command)
      return outside ? { code: 400, error: outside } : { agent: { ...legacy, status: 'installed' } }
    }
    const keys = entry ?? legacy!
    const r = await registry(false)
    const reg = entry ? regOf(r.agents, entry) : r.agents.find((x) => x.id === id)
    if (!reg) return { code: r.error ? 502 : 404, error: r.error ?? `not in the registry: ${entry?.registryId ?? id}` }
    try {
      return { agent: await installHost({ id, keyFile: keys.keyFile, keyEnv: keys.keyEnv }, reg) }
    } catch (e) {
      await logAgent('failed', 'Agent install failed', id, [['Error', errorText(e)]])
      return { code: 502, error: e instanceof Error ? e.message : String(e) }
    }
  }

  app.post<{ Body: unknown }>('/api/agents', async (req, reply) => {
    const b = req.body
    if (!isObj(b)) return reply.code(400).send({ error: 'expected { id } or { id, keyEnv, keyFile } or { custom: {…} }' })
    const bad = (error: string) => reply.code(400).send({ error })
    const created = async (a: InstalledAgent) => {
      await keep(a)
      if (a.status === 'installed') await listQuietly(a.id)
      await changed()
      return reply.code(201).send({ agent: await viewOf(a.id) })
    }
    const checkNames = (id: unknown, keyEnv: unknown, keyFile: unknown): string | null => {
      if (typeof id !== 'string' || !AGENT_ID.test(id)) return 'id must be letters, digits, . _ - and start with a letter or digit'
      if (typeof keyEnv !== 'string' || !NAME.test(keyEnv)) return 'keyEnv must be letters, digits, . _ -'
      if (PASS.includes(keyEnv)) return `keyEnv ${keyEnv} is a variable MAGI already passes`
      // Review part 1 Minor 3: nor one MAGI sets itself in the start (the isolation folders, git's safe.directory): set after them it
      // would move the agent off its locked config.
      if (MAGI_SETS.has(keyEnv)) return `keyEnv ${keyEnv} is a variable MAGI sets for the agent: choose another name`
      // S-39: the key's variable must not be one the loader, Node, git, a shell or another runtime reads to run code (macOS's DYLD_*
      // too, outside Docker).
      if (LOADS_CODE_PREFIX.test(keyEnv) || LOADS_CODE.has(keyEnv)) return `keyEnv ${keyEnv} would load code into the agent: choose another name`
      if (typeof keyFile !== 'string' || keyFile === '') return 'keyFile must be a plain file name (letters, digits, . _ -)'
      return keyFileProblem(keysDir, id, keyFile)
    }

    // A custom agent: saved as installed with its command, which must be inside <dataDir>/agents/<id>/ (spec §3).
    if (b.custom !== undefined) {
      const c = b.custom
      if (!isObj(c)) return bad('custom must be an object')
      const why = checkNames(c.id, c.keyEnv, c.keyFile)
      if (why) return bad(why)
      if (typeof c.command !== 'string' || c.command.trim() === '') return bad('command must be a non-empty string')
      if (!Array.isArray(c.args) || !c.args.every((x) => typeof x === 'string')) return bad('args must be a list of strings')
      const id = c.id as string
      if (entryOf(id) || MAGI_ENTRIES.some((e) => e.registryId === id)) return reply.code(409).send({ error: `${id} is a MAGI agent: add it with { id }` })
      if (await d.store.get(id)) return reply.code(409).send({ error: `${id} is already added` })
      const outside = commandProblem(d.dataDir, id, c.command.trim())
      if (outside) return bad(outside)
      return created({ id, version: '', source: 'custom', status: 'installed', command: c.command.trim(), args: c.args as string[], keyFile: c.keyFile as string, keyEnv: c.keyEnv as string, models: null })
    }

    const id = b.id
    if (typeof id !== 'string' || !AGENT_ID.test(id)) return bad('id must be letters, digits, . _ - and start with a letter or digit')
    const entry = entryOf(id)
    const existing = await d.store.get(id)
    // A row left by the old "to install in Docker" status is installed in place: it keeps its key file and variable.
    const legacy = existing?.status === 'to install in Docker' ? existing : null
    if (existing && !legacy) return reply.code(409).send({ error: `${entry?.name ?? id} is already added` })
    if (entry || legacy) {
      const r = await installKnown(id, entry, legacy)
      return 'agent' in r ? created(r.agent) : reply.code(r.code).send({ error: r.error })
    }

    // A registry agent without a MAGI entry: installed with the key variable and file given.
    const why = checkNames(id, b.keyEnv, b.keyFile)
    if (why) return bad(why)
    if (MAGI_ENTRIES.some((e) => e.registryId === id)) return reply.code(409).send({ error: `${id} is a MAGI agent: add it with its MAGI id` })
    const r = await registry(false)
    const reg = r.agents.find((x) => x.id === id)
    if (!reg) return reply.code(r.error ? 502 : 404).send({ error: r.error ?? `not in the registry: ${id}` })
    try {
      return created(await installHost({ id, keyFile: b.keyFile as string, keyEnv: b.keyEnv as string }, reg))
    } catch (e) {
      await logAgent('failed', 'Agent install failed', id, [['Error', errorText(e)]])
      return reply.code(502).send({ error: e instanceof Error ? e.message : String(e) })
    }
  })

  app.post<{ Params: { id: string } }>('/api/agents/:id/update', async (req, reply) => {
    const a = await d.store.get(req.params.id)
    if (!a) return reply.code(404).send({ error: 'unknown agent' })
    const entry = entryOf(a.id)
    if (a.status !== 'installed' || a.source !== 'registry') return reply.code(409).send({ error: 'nothing installed here to update' })
    const r = await registry(false)
    const reg = regOf(r.agents, { id: a.id, registryId: entry?.registryId })
    if (!reg) return reply.code(r.error ? 502 : 404).send({ error: r.error ?? `not in the registry: ${entry?.registryId ?? a.id}` })
    if (!newer(reg.version, a.version)) return reply.code(409).send({ error: `already up to date (${a.version})` })
    try {
      const done = await installHost(a, reg)
      await d.store.save({ ...a, version: done.version, command: done.command, args: done.args })
      // Only the old version's folder: the new one lives beside it. A version that is not a plain name is never turned into a path.
      if (AGENT_ID.test(a.version) && a.version !== done.version) rmSync(join(d.dataDir, 'agents', reg.id, a.version), { recursive: true, force: true })
      await logAgent('ok', 'Agent updated', a.id, [['From', a.version], ['To', done.version]])
    } catch (e) {
      await logAgent('failed', 'Agent update failed', a.id, [['From', a.version], ['To', reg.version], ['Error', errorText(e)]])
      return reply.code(502).send({ error: e instanceof Error ? e.message : String(e) })
    }
    await listQuietly(a.id)
    await changed()
    return { agent: await viewOf(a.id) }
  })

  app.delete<{ Params: { id: string } }>('/api/agents/:id', async (req, reply) => {
    const a = await d.store.get(req.params.id)
    if (!a) return reply.code(404).send({ error: 'unknown agent' })
    // A Magus set to a missing agent would lock Settings > Magi: the agent stays while one uses it.
    const used = await usedBy(a.id)
    if (used.length) return reply.code(409).send({ error: `in use by ${used.map(upper).join(', ')}` })
    // Everything about the agent goes (user, 2026-12-09): its row, its saved key and each Magus's preset, in one transaction; then what
    // MAGI keeps in memory for it (the key, the last listing's error and stamp). Its key file is the user's own: never touched.
    await d.store.remove(a.id, [])
    d.keys?.forget(a.id)
    modelsError.delete(a.id)
    triedWith.delete(a.id)
    // The adapter's folder is named after its registry id (install.ts), which differs from the MAGI id for claude and codex.
    uninstall(d.dataDir, entryOf(a.id)?.registryId ?? a.id)
    await ops.record({ kind: 'agent', outcome: 'ok', title: `Agent removed · ${a.id} (key and presets deleted)`, by: 'user', details: [['Agent', a.id], ...(a.version ? [['Version', a.version] as [string, string]] : [])] })
    await changed()
    return { ok: true }
  })

  app.post<{ Params: { id: string } }>('/api/agents/:id/models', async (req, reply) => {
    const a = await d.store.get(req.params.id)
    if (!a) return reply.code(404).send({ error: 'unknown agent' })
    const entry = entryOf(a.id)
    const why = refusal({ entry, installed: a, dataDir: d.dataDir })
    if (why) return reply.code(409).send({ error: why })
    try {
      return { models: await listModels(a) }
    } catch (e) {
      // Already redacted by listModels.
      return reply.code(502).send({ error: e instanceof Error ? e.message : String(e) })
    }
  })

  // Spec 2026-12-09-agent-keys-in-page: the API key set from this page, sealed with the master key. It is never echoed back, logged or
  // recorded; it applies at the next start of each Magus (running Magi are not restarted).
  /** The agent the key is for: a MAGI entry or an added agent; null when unknown. */
  const keyTarget = async (id: string) => {
    const entry = entryOf(id)
    const a = await d.store.get(id)
    return entry || a ? { entry, a, name: entry?.name ?? id } : null
  }
  const logKey = (what: 'set' | 'changed' | 'removed', id: string, name: string) =>
    ops.record({ kind: 'credential', outcome: 'ok', title: `Agent key ${what} · ${name}`, by: 'user', details: [['Agent', id]] })

  /** Sets or replaces the key, installs the agent when it is not installed (the existing Install), then checks the key by listing the models. */
  app.put<{ Params: { id: string }; Body: unknown }>('/api/agents/:id/key', async (req, reply) => {
    const t = await keyTarget(req.params.id)
    if (!t) return reply.code(404).send({ error: 'unknown agent' })
    const b = req.body
    if (!isObj(b) || typeof b.key !== 'string') return reply.code(400).send({ error: 'expected { key }' })
    const key = b.key.trim()
    if (!key) return reply.code(400).send({ error: 'the key is empty' })
    if (/\s/.test(key)) return reply.code(400).send({ error: 'the key has spaces or line breaks inside: paste the key alone' })
    if (!d.keys) return reply.code(503).send({ error: 'no master key: MAGI cannot store secrets' })
    const id = req.params.id
    let was: 'set' | 'changed'
    try {
      was = await d.keys.set(id, key)
    } catch (e) {
      // The store's own message (no master key, a database error): never the key.
      return reply.code(503).send({ error: redact(errorText(e), key) })
    }
    await logKey(was, id, t.name)

    let a = t.a
    let check: KeyCheck
    if (!a || a.status !== 'installed') {
      const r = await installKnown(id, t.entry, a)
      if ('agent' in r) {
        await keep(r.agent)
        a = r.agent
      } else check = { status: 'failed', error: redact(r.error, key) }
    }
    if (a?.status === 'installed') {
      const why = refusal({ entry: t.entry, installed: a, dataDir: d.dataDir })
      if (why) check = { status: 'failed', error: why }
      else {
        try {
          // The model list for Settings > Magi; a failure here (the agent cannot start with this key) is the check's answer.
          await listModels(a)
          // "Key OK" only when the vendor accepted the key (its free model-list endpoint); an agent with no known check: not checked.
          check = (await vendorKeyCheck(id, key, d.fetch, registryMs)) ?? { status: 'unchecked' }
        } catch (e) {
          // Already redacted by listModels.
          check = { status: 'failed', error: errorText(e) }
        }
      }
    }
    await changed()
    return { agent: await viewOf(id), check: check! }
  })

  /** Deletes the key saved from the page: the key file, if any, is used again. */
  app.delete<{ Params: { id: string } }>('/api/agents/:id/key', async (req, reply) => {
    const t = await keyTarget(req.params.id)
    if (!t) return reply.code(404).send({ error: 'unknown agent' })
    if (d.keys && (await d.keys.remove(req.params.id))) await logKey('removed', req.params.id, t.name)
    return { agent: await viewOf(req.params.id) }
  })
}
