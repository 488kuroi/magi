import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Which agent: MAGI's own ('claude' | 'codex' | 'gemini') or an installed registry or custom id. agents/types.ts re-exports it. */
export type AgentKind = string

export interface MagiEntry {
  id: string
  /** Id of the agent in the public ACP registry. */
  registryId: string
  name: string
  /** File in the data dir (~/.magi) holding the API key. */
  keyFile: string
  keyEnv: string
  /** files.ts logic that writes the agent's own instruction files; null = instructions go as a message. */
  native: 'claude' | 'codex' | 'gemini' | null
  dialect: 'claude' | 'codex' | 'gemini' | 'generic'
  advancedFormat: 'json' | 'toml' | null
  /**
   * The ACP session mode MAGI requires (AcpStart.mode): set with session/set_mode after session/new, resume or load; missing or refused,
   * the Magus does not start. `label` names it in that error. null = no mode is set (Claude's default is "Manual: always ask").
   */
  askMode: { modeId: string; label: string } | null
  /** `_meta` for session/new. */
  sessionMeta: Record<string, unknown> | null
  /** The Project's instruction file in the worktree, appended to the systemPrompt under "Project instructions"; null when the agent reads it itself. */
  projectFile: string | null
  /**
   * The launch flag that declares one extra readable folder (the Conversation's upload folders, runtime/uploads.ts), repeated per
   * folder; absent = the agent takes them in session/new (`additionalDirectories`, when advertised) or not at all.
   */
  readDirsFlag?: string
  /**
   * S-03: MAGI's rules reach the agent in its own native instruction file (Gemini's global memory GEMINI.md, written locked by
   * agents/files.ts): the ACP start carries neither a systemPrompt nor an instructions message, so they arrive exactly once.
   */
  rulesInFile?: boolean
  tested: boolean
}

export const MAGI_ENTRIES: MagiEntry[] = [
  {
    id: 'claude',
    registryId: 'claude-acp',
    name: 'Claude Code',
    keyFile: 'anthropic.key',
    keyEnv: 'ANTHROPIC_API_KEY',
    native: 'claude',
    dialect: 'claude',
    advancedFormat: 'json',
    askMode: null,
    // Task 1 probe: keeps the worktree's settings.json out and removes bypassPermissions.
    sessionMeta: { claudeCode: { options: { settingSources: ['user'], allowDangerouslySkipPermissions: false } } },
    projectFile: 'CLAUDE.md',
    tested: true,
  },
  {
    id: 'codex',
    registryId: 'codex-acp',
    name: 'Codex',
    keyFile: 'openai.key',
    keyEnv: 'CODEX_API_KEY',
    native: 'codex',
    dialect: 'codex',
    advancedFormat: 'toml',
    // Decision A (2026-12-09, .superpowers/sdd/2026-12-04-reachable-services/codex-sandbox-probe.md): codex-acp sends the ACP mode's
    // sandbox and approvals on every turn, overriding config.toml. The default `agent` mode runs bwrap, which fails in the container, and
    // Codex's own reviewer then approves an unsandboxed retry without asking. Full access: no Codex sandbox and no per-command approval;
    // MAGI's boundaries are the real ones (own Linux user, own copy, no keys, firewall, Apply).
    askMode: { modeId: 'agent-full-access', label: 'full-access' },
    sessionMeta: null,
    // null: Codex reads the worktree's AGENTS.md itself (research/2026-11-19-agent-isolation.md); appending it would send it twice.
    projectFile: null,
    tested: false,
  },
  {
    id: 'gemini',
    registryId: 'gemini',
    name: 'Gemini CLI',
    keyFile: 'gemini.key',
    keyEnv: 'GEMINI_API_KEY',
    native: 'gemini',
    dialect: 'gemini',
    advancedFormat: 'json',
    askMode: null,
    sessionMeta: null,
    // null: Gemini's ACP mode loads the worktree's GEMINI.md itself (research/2026-12-02-gemini-project-file.md); appending it would send it twice.
    projectFile: null,
    // Gemini 0.72.0's ACP newSession takes no extra folders, but each session's config reads this flag from the process argv
    // (gemini-3QGW7DCE.js: newSessionConfig → loadCliConfig(settings, id, this.argv); includeDirectories = settings ∪ argv).
    readDirsFlag: '--include-directories',
    rulesInFile: true,
    tested: false,
  },
]

export interface RegistryAgent {
  id: string
  name: string
  version: string
  description: string
  distribution: {
    npx?: { package: string; args?: string[] }
    uvx?: { package: string; args?: string[] }
    binary?: Record<string, { archive: string; cmd: string; args?: string[]; env?: Record<string, string>; sha256?: string }>
  }
}

export const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const strList = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined)

function pkgOf(v: unknown): { package: string; args?: string[] } | undefined {
  if (!isObj(v) || !str(v.package)) return undefined
  const args = strList(v.args)
  return { package: v.package, ...(args ? { args } : {}) }
}

function binaryOf(v: unknown): RegistryAgent['distribution']['binary'] {
  if (!isObj(v)) return undefined
  const out: NonNullable<RegistryAgent['distribution']['binary']> = {}
  for (const [platform, t] of Object.entries(v)) {
    if (!isObj(t) || !str(t.archive) || !str(t.cmd)) continue
    const args = strList(t.args)
    const env = isObj(t.env) && Object.values(t.env).every((x) => typeof x === 'string') ? (t.env as Record<string, string>) : undefined
    out[platform] = { archive: t.archive, cmd: t.cmd, ...(args ? { args } : {}), ...(env ? { env } : {}), ...(str(t.sha256) ? { sha256: t.sha256 } : {}) }
  }
  return Object.keys(out).length ? out : undefined
}

/** Reads the registry JSON. A top level that is not `{ agents: [] }` throws `registry: <why>`; a single bad agent is skipped. */
export function parseRegistry(json: unknown): RegistryAgent[] {
  if (!isObj(json)) throw new Error('registry: not an object')
  if (!Array.isArray(json.agents)) throw new Error('registry: "agents" is not an array')
  const out: RegistryAgent[] = []
  for (const a of json.agents) {
    if (!isObj(a) || !str(a.id) || !isObj(a.distribution)) continue
    const npx = pkgOf(a.distribution.npx)
    const uvx = pkgOf(a.distribution.uvx)
    const binary = binaryOf(a.distribution.binary)
    if (!npx && !uvx && !binary) continue
    out.push({
      id: a.id,
      name: str(a.name) || a.id,
      version: str(a.version),
      description: str(a.description),
      distribution: { ...(npx ? { npx } : {}), ...(uvx ? { uvx } : {}), ...(binary ? { binary } : {}) },
    })
  }
  return out
}

const cacheFile = (dataDir: string) => join(dataDir, 'agents', 'registry.json')

function readCache(dataDir: string): { agents: RegistryAgent[]; fetchedAt: string } | null {
  try {
    const c = JSON.parse(readFileSync(cacheFile(dataDir), 'utf8'))
    if (!isObj(c) || typeof c.fetchedAt !== 'string') return null
    return { agents: parseRegistry({ agents: c.agents }), fetchedAt: c.fetchedAt }
  } catch {
    return null
  }
}

/**
 * The registry's agents. `refresh` fetches; otherwise the cache (`<dataDir>/agents/registry.json`) is used when there is one.
 * The cache is replaced only after a successful fetch and parse; on any failure the last cache is returned with the error.
 */
export async function readRegistry(
  dataDir: string,
  fetchFn: typeof fetch,
  refresh: boolean,
): Promise<{ agents: RegistryAgent[]; fetchedAt: string | null; error?: string }> {
  const cached = readCache(dataDir)
  if (!refresh && cached) return cached
  try {
    const res = await fetchFn(REGISTRY_URL)
    if (!res.ok) throw new Error(`registry: HTTP ${res.status}`)
    const agents = parseRegistry(await res.json())
    const fetchedAt = new Date().toISOString()
    const file = cacheFile(dataDir)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(`${file}.tmp`, JSON.stringify({ fetchedAt, agents }))
    renameSync(`${file}.tmp`, file)
    return { agents, fetchedAt }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    return cached ? { agents: cached.agents, fetchedAt: cached.fetchedAt, error } : { agents: [], fetchedAt: null, error }
  }
}

/** The cached registry (no fetch), or null when there is none yet. */
export const cachedRegistry = readCache
