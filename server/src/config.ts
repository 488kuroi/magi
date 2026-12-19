import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { MAGI_ENTRIES } from './agents/catalog.js'
import { NOT_INSTALLED, refusal } from './agents/start.js'
import type { AgentKind } from './agents/types.js'
import type { InstalledAgent } from './store/agents.js'

export interface Config {
  port: number
  /**
   * The port of MAGI's /mcp, the Magi's only way into MAGI (D-08): its own listener on 127.0.0.1 (the Magi run in the same container or
   * on the same computer), never published, so the container's firewall can keep the Magi off the web port. From MAGI_MCP_PORT, 5176.
   */
  mcpPort: number
  host: '127.0.0.1'
  /** The address the HTTP server binds: loopback by default; the container sets 0.0.0.0 so the published port reaches it. From MAGI_LISTEN_HOST. */
  listenHost: string
  databaseUrl: string
  dataDir: string
  /** Where the key files are (one per agent). From MAGI_KEYS_DIR; the container mounts the host's keys folder there. Default: the data dir. */
  keysDir: string
  /** The folder shared with the host (MAGI_SHARE_DIR); null when none is mounted. */
  shareDir: string | null
  budgetUsd: string
  projectDir: string
  /** The port pool of the services the Magi build (MAGI_SERVICE_PORTS, `A-B`, at most 20 ports); null when empty: no services. */
  servicePorts: { first: number; last: number } | null
  /** The host name written in a service's address in text (MAGI_SERVICE_HOST). Default 127.0.0.1. */
  serviceHost: string
  /** S-07 ruling 6: the snapshot cap of a Project folder without git (MAGI_FOLDER_MAX_MB, default 500; MAGI_FOLDER_MAX_FILES, default 50 000). */
  folderLimits: { maxBytes: number; maxFiles: number }
}

/** The key file of each MAGI entry, in the keys dir (catalog.ts). */
export const KEY_FILE: Record<AgentKind, string> = Object.fromEntries(MAGI_ENTRIES.map((e) => [e.id, e.keyFile]))

/** The agents MAGI knows: its own entries, then the installed agents without an entry. */
type Known = Pick<InstalledAgent, 'id' | 'keyFile'>
const known = (installed: Known[]): Array<{ id: AgentKind; keyFile: string }> => [
  ...MAGI_ENTRIES.map((e) => ({ id: e.id, keyFile: e.keyFile })),
  ...installed.filter((a) => !MAGI_ENTRIES.some((e) => e.id === a.id)).map((a) => ({ id: a.id, keyFile: a.keyFile })),
]

/** The key file of an agent: its MAGI entry's, else the one recorded at install. */
export function keyFileOf(kind: AgentKind, installed: Known[] = []): string | undefined {
  return known(installed).find((a) => a.id === kind)?.keyFile
}

/** The installed adapter's command (store/agents.ts), or null: what AGENT_CLI was for the old CLIs. */
export function agentCli(kind: AgentKind, installed: Array<Pick<InstalledAgent, 'id' | 'command'>>): string | null {
  return installed.find((a) => a.id === kind)?.command || null
}

const readKey = (file: string): string | null => {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return null
  }
}

/** Why an agent has no key, and where to set it (spec 2026-12-09): Settings > Agents, or its key file. Never the key. */
export const noKey = (keyPath: string): string => `no key: set it on Settings > Agents, or put it in ${keyPath}`

/**
 * The API key per agent (MAGI entries and installed agents): the key saved from Settings > Agents (`stored`, store/agentKeys.ts) when
 * there is one (spec 2026-12-09-agent-keys-in-page: the page wins), else its key file in the keys dir, trimmed; null when neither.
 * Read again at every Magus start (B1), never logged.
 */
export function readKeys(keysDir: string, installed: Known[] = [], stored: (id: AgentKind) => string | null = () => null): Record<AgentKind, string | null> {
  return Object.fromEntries(known(installed).map((a) => [a.id, stored(a.id) ?? readKey(join(keysDir, a.keyFile))]))
}

/**
 * The database URL: built from the password file (MAGI_DATABASE_PASSWORD_FILE, the container's secret) when it is set, so the password is
 * never in an environment variable; else MAGI_DATABASE_URL; else the local development database. A missing or empty file stops MAGI:
 * it never falls back to another password.
 */
function databaseUrl(env: NodeJS.ProcessEnv): string {
  const file = env.MAGI_DATABASE_PASSWORD_FILE
  if (!file) return env.MAGI_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi'
  const password = readKey(file)
  if (!password) throw new Error(`database password file missing: ${file}`)
  // MAGI_DATABASE_NAME: another database on the same Postgres (the check list's end-to-end server, docker/check.sh). Default magi.
  const name = env.MAGI_DATABASE_NAME ?? 'magi'
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error('MAGI_DATABASE_NAME must be letters, digits and _')
  return `postgres://magi:${encodeURIComponent(password)}@${env.MAGI_DATABASE_HOST ?? 'postgres'}:5432/${name}`
}

/**
 * A folder inside the share, written relative to it, checked (spec 2026-12-02 §6; spec 2026-12-18-several-projects: the same rules for
 * MAGI_PROJECT_FOLDER and for "+ New Project"): no absolute path, no `..` or `\\`, it exists and is a folder, it is not the share itself
 * and it stays inside the share even after links. Returns the checked folder (links resolved); throws a message starting with `label`.
 */
export function shareFolder(shareDir: string, folder: string, label = 'MAGI_PROJECT_FOLDER'): string {
  // Relative, forward slashes only, no `..`: the same text means the same folder on every host.
  if (folder.startsWith('/') || /^[A-Za-z]:/.test(folder) || folder.includes('\\') || folder.includes('\0') || folder.split('/').includes('..'))
    throw new Error(`${label} must be a folder inside the shared folder, written relative to it with / (like my-repo or work/my-repo), got "${folder}"`)
  const dir = resolve(shareDir, folder)
  let real: string
  try {
    real = realpathSync(dir)
    if (!statSync(real).isDirectory()) throw new Error('not a folder')
  } catch {
    throw new Error(`${label}: no folder ${folder} in the shared folder (${dir})`)
  }
  const root = realpathSync(shareDir)
  if (real === root) throw new Error(`${label} ${folder} is the shared folder itself: name a folder inside it (like my-repo)`)
  if (!real.startsWith(root + sep)) throw new Error(`${label} ${folder} is outside the shared folder (it leads to ${real})`)
  // The checked folder, not the link: re-pointing a link after start must not move the Project.
  return real
}

/**
 * The starting Project's folder (spec 2026-12-02 §6; spec 2026-12-18-several-projects: MAGI_PROJECT_FOLDER only says which Project MAGI
 * starts on). MAGI_PROJECT_FOLDER (docker/.env) names a folder inside the share, written relative to it. Else MAGI_PROJECT_DIR; empty or
 * missing means the sample Project in the data dir.
 */
function projectDir(env: NodeJS.ProcessEnv, dataDir: string, shareDir: string | null): string {
  const folder = (env.MAGI_PROJECT_FOLDER ?? '').trim()
  if (!folder) return env.MAGI_PROJECT_DIR || join(dataDir, 'projects', 'sample')
  if (!shareDir) throw new Error('MAGI_PROJECT_FOLDER needs MAGI_SHARE_DIR: the Project folder is a folder inside the shared folder')
  return shareFolder(shareDir, folder)
}

/**
 * MAGI_SERVICE_PORTS: `A-B`, both 1024-65535, A <= B, at most 20 ports; unset is 5180-5189, empty is no services. It must not hold MAGI's
 * own port (5175 inside the container, MAGI_PORT outside): compose would fail on `up`, and in dev the pool would include MAGI.
 */
function servicePorts(env: NodeJS.ProcessEnv, magiPort: number, mcpPort: number): { first: number; last: number } | null {
  const raw = (env.MAGI_SERVICE_PORTS ?? '5180-5189').trim()
  if (!raw) return null
  const m = /^(\d{1,5})-(\d{1,5})$/.exec(raw)
  const bad = (why: string): never => {
    throw new Error(`MAGI_SERVICE_PORTS must be a range like 5180-5189 of at most 20 ports between 1024 and 65535 (${why}), got "${raw}"`)
  }
  if (!m) return bad('not A-B')
  const first = Number(m[1])
  const last = Number(m[2])
  if (first < 1024 || last > 65535) return bad('port out of range')
  if (first > last) return bad('first is above last')
  if (last - first + 1 > 20) return bad('more than 20 ports')
  for (const own of new Set([5175, magiPort]))
    if (own >= first && own <= last)
      throw new Error(`MAGI_SERVICE_PORTS ${raw} holds MAGI's own port ${own} (MAGI_PORT, 5175 by default): choose a range without it, got "${raw}"`)
  if (mcpPort >= first && mcpPort <= last)
    throw new Error(`MAGI_SERVICE_PORTS ${raw} holds MAGI's /mcp port ${mcpPort} (MAGI_MCP_PORT, 5176 by default): choose a range without it, got "${raw}"`)
  return { first, last }
}

/** A positive whole number from `name`, `fallback` when unset or empty. */
function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = (env[name] ?? '').trim()
  if (!raw) return fallback
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Error(`${name} must be a positive whole number, got "${raw}"`)
  return Number(raw)
}

/** MAGI_MCP_PORT (D-08): a port number, 5176 when unset, never MAGI's web port (both listeners would want it). */
function mcpPort(env: NodeJS.ProcessEnv, magiPort: number): number {
  const raw = env.MAGI_MCP_PORT ?? '5176'
  const port = /^\d{1,5}$/.test(raw.trim()) ? Number(raw.trim()) : NaN
  if (!(port >= 1 && port <= 65535)) throw new Error(`MAGI_MCP_PORT must be a port number (1-65535), got "${raw}"`)
  if (port === magiPort) throw new Error(`MAGI_MCP_PORT ${port} is MAGI_PORT too: the /mcp port must differ from the web page's`)
  return port
}

/**
 * MAGI_INITIAL_PASSWORD (spec 2026-12-19-initial-password): returns the value (null when unset or empty) and REMOVES it from `env`, so
 * no process MAGI starts afterwards (git, services, the Magi's launchers) inherits it. It is never part of Config, never logged.
 */
export function takeInitialPassword(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env.MAGI_INITIAL_PASSWORD
  delete env.MAGI_INITIAL_PASSWORD
  return v ? v : null
}

/** The /mcp URL the Magi are given (agent configs, the locked part on the page): loopback, on the /mcp port (D-08). */
export const mcpUrl = (c: Pick<Config, 'host' | 'mcpPort'>): string => `http://${c.host}:${c.mcpPort}/mcp`

/**
 * Everything MAGI needs at start. No key is read here: every agent's key, the Synthesizer's included (it runs on an agent, spec
 * 2026-12-09-synthesizer-any-agent), is read at each start (readKeys), and a missing key file is not a start failure.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = env.MAGI_DATA_DIR ?? join(homedir(), '.magi')
  const keysDir = env.MAGI_KEYS_DIR ?? dataDir
  // The password file first: with both missing, the database error is the one to fix first (S-37).
  const dbUrl = databaseUrl(env)
  const budgetUsd = env.MAGI_BUDGET_USD ?? '0.30'
  // A NaN budget would make the budget watch never fire (every comparison is false): refused here.
  if (!Number.isFinite(Number(budgetUsd)) || Number(budgetUsd) <= 0 || budgetUsd.trim() === '') throw new Error(`MAGI_BUDGET_USD must be a positive number of USD, got "${budgetUsd}"`)
  const port = Number(env.MAGI_PORT ?? 5175)
  const mcp = mcpPort(env, port)
  return {
    port,
    mcpPort: mcp,
    host: '127.0.0.1',
    listenHost: env.MAGI_LISTEN_HOST ?? '127.0.0.1',
    databaseUrl: dbUrl,
    dataDir,
    keysDir,
    shareDir: env.MAGI_SHARE_DIR || null,
    budgetUsd,
    projectDir: projectDir(env, dataDir, env.MAGI_SHARE_DIR || null),
    servicePorts: servicePorts(env, port, mcp),
    serviceHost: (env.MAGI_SERVICE_HOST ?? '').trim() || '127.0.0.1',
    folderLimits: { maxBytes: positiveInt(env, 'MAGI_FOLDER_MAX_MB', 500) * 1024 * 1024, maxFiles: positiveInt(env, 'MAGI_FOLDER_MAX_FILES', 50_000) },
  }
}

export type AgentAvailability = { available: boolean; why?: string }

const executable = (p: string): boolean => {
  try {
    accessSync(p, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Which agents can run now (spec goal 3), for every MAGI entry and every installed agent: its adapter is installed (agents/start.ts
 * refusal) and its command is there, and its key file has a key.
 */
export function agentsAvailable(
  installed: InstalledAgent[],
  keys: Record<AgentKind, string | null>,
  keysDir: string,
  /** The data dir: a custom agent's command must be inside its folder there (agents/start.ts refusal, S-41), as at its start. */
  dataDir: string,
): Record<AgentKind, AgentAvailability> {
  const one = (kind: AgentKind, keyFile: string): AgentAvailability => {
    const entry = MAGI_ENTRIES.find((e) => e.id === kind) ?? null
    const inst = installed.find((a) => a.id === kind) ?? null
    const why = refusal({ entry, installed: inst, dataDir })
    if (why) return { available: false, why }
    if (!executable(inst!.command)) return { available: false, why: NOT_INSTALLED }
    if (!keys[kind]) return { available: false, why: noKey(join(keysDir, keyFile)) }
    return { available: true }
  }
  return Object.fromEntries(known(installed).map((a) => [a.id, one(a.id, a.keyFile)]))
}
