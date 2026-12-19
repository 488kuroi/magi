import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, rmSync, writeSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import { noOwnership, type Ownership } from '../runtime/owner.js'
import type { MagiEntry } from './catalog.js'
import type { MagusId } from './types.js'

/** Which native files a MAGI entry writes (`MagiEntry.native`); null = none, the instructions go as a message. */
export type Native = MagiEntry['native']
type Kind = NonNullable<Native>

/** What MAGI fixes in every Magus's native files, whatever the user's advanced text says (spec goal 3). */
export interface Locked {
  mcp: { url: string; token: string }
  dataDir: string
  /** Absolute worktree path: Claude's isolation key needs it. */
  worktree: string
}
type Obj = Record<string, unknown>

/**
 * Codex keys MAGI drops from the user's text, because each can loosen the lock: approvals are the ACP asking mode (never this file),
 * a sandbox or permission key (`sandbox_workspace_write`, `default_permissions`, `permissions`) would bring back Codex's own sandbox,
 * which MAGI keeps off in Docker (the ACP mode agent-full-access turns it off, catalog.ts askMode; `sandbox_mode` alone does not), a profile layers other settings, the reviewer could answer
 * in MAGI's place, the shell env policy could pass MAGI's token to commands, a model provider (`model_providers`, `model_provider`,
 * `openai_base_url`) could send the key and the work to another host (and the price table would not apply), and `mcp_servers`: MAGI's MCP
 * goes only in the ACP session/new request (agents/acp/driver.ts), like Claude's and Gemini's, and a user MCP server would bypass MAGI's.
 * `projects` and `sandbox_mode` are locked instead (see lockedObject).
 */
const CODEX_DROPPED = ['approval_policy', 'sandbox_workspace_write', 'default_permissions', 'permissions', 'profile', 'profiles', 'approvals_reviewer', 'shell_environment_policy', 'model_providers', 'model_provider', 'openai_base_url', 'mcp_servers']
/**
 * Where each Magus's Gemini system settings live: `<dir>/<magus>/system-settings.json`, made by docker/entrypoint.sh (root's, 644, in
 * root-owned 755 folders) from the image's copy of geminiSystemSettingsText(). Gemini 0.72.0 loads a system settings file only when the
 * file and every folder above it belong to root and are not group or other writable (research/2026-12-02-gemini-project-file.md), so
 * neither MAGI nor the Magus can write it. It is the layer merged last, above the worktree's `.gemini/settings.json`.
 */
export const GEMINI_SYSTEM_DIR = '/etc/magi/gemini'
/** The per-Magus folders (under `<cfg>/.gemini`) that hold MAGI's Gemini policy: admin tier, then user tier. */
const GEMINI_POLICY_DIRS = ['magi-policies', 'policies'] as const
/**
 * Every shell command asks. Read in Gemini CLI 0.70.0 (chunk-UF44X63P.js, PolicyEngine.check): a matching rule with an
 * argsPattern skips applyShellHeuristics, which otherwise turns ask_user into allow for "known safe" commands (echo, cat, ls…),
 * and checkShellCommand never upgrades an argsPattern rule's ask_user to allow. Priority 999 is the top of its tier
 * (admin 5.999, user 4.999): above tools.allowed (4.3), mcp.allowed (4.1), "always allow" rules (3.x) and the defaults (1.x).
 */
export const GEMINI_SHELL_POLICY = `# Written by MAGI: every shell command asks the user. Edits are overwritten at the next start.
[[rule]]
toolName = "run_shell_command"
argsPattern = '"command":'
decision = "ask_user"
priority = 999
`
/** Backslash-escapes the glob metacharacters of a path (picomatch: a backslash makes the next character literal), so it matches only itself. */
const globEscape = (p: string) => p.replace(/[\\,{}[\]()*?!+@|]/g, '\\$&')
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A service port pool (config.servicePorts); null = none. */
/** The service port pool; `bind` (ruling S15) is where a service listens: 0.0.0.0 in the container, else (the default) 127.0.0.1. */
export type ServicePorts = { first: number; last: number; bind?: string } | null

export function renderInstructions(general: string, role: string, ports: ServicePorts = null): string {
  return [
    '# MAGI instructions',
    '',
    "Precedence: your own rules (specific) come first, then MAGI's general rules, then the MCP configurations. If two of them conflict, the one listed first wins.",
    '',
    '## Your own rules (specific)',
    '',
    role,
    '',
    "## MAGI's general rules",
    '',
    general,
    '',
    '## Where you work',
    '',
    whereYouWork(ports),
    '',
  ].join('\n')
}

/**
 * Quick fix Q2 (user, 2026-12-04): MAGI's own fixed text, not part of the editable general rules, so every Magus gets it. Without a
 * service port pool the user's computer has no way into the container: an address there is unreachable, and a server left on dies
 * with the turn (Q1). With a pool (spec 2026-12-04-reachable-services §7) the only addresses the user can open are the ones MAGI's
 * service tools give; the pool's range is named, since every Magus and every service share one network (the container's, or this
 * computer's outside Docker).
 */
export function whereYouWork(ports: ServicePorts): string {
  const range = ports ? `${ports.first}-${ports.last}` : ''
  const bind = ports?.bind ?? '127.0.0.1'
  // S-29: with a pool, bind says where MAGI runs (ruling S15: 127.0.0.1 only outside Docker); without one, MAGI's runtime is the container.
  const outside = !!ports && bind === '127.0.0.1'
  return [
    outside ? 'You work outside a container (MAGI runs directly on this computer), in your own copy of the Project.' : 'You work inside a container, in your own copy of the Project.',
    ...(ports
      ? [
          // S-30: right in one-Magus mode too, where the Magus does start a server the user reaches.
          "Never give an address of your own (localhost, 127.0.0.1, a port you chose): the only addresses the user can open are the ones MAGI's service tools give you.",
          // S-17: the review's text (Q1 kills servers at turn end; before any merge there is no merged result).
          'Servers you start stop when the turn ends, except a service you opened with magi_open_port (one-Magus mode); give the command the user runs on their own computer from the result branch.',
        ]
      : [
          'The user cannot reach servers inside the container (localhost, 127.0.0.1, any port): never give such a URL as a result.',
          'Servers you start stop when the turn ends; give the command the user runs on their own computer from the result branch.',
        ]),
    // R2 (user, 2026-12-04): in turn 2 a Magus built a new folder for the same app, and the merge kept both.
    'Build on the merged result already in your clone: it already holds the merged version of the earlier turns.',
    'Do not start a parallel new folder or project for the same request.',
    'If your clone holds several versions of the same thing, propose consolidating them into one.',
    ...(ports
      ? [
          `The user reaches a service only through MAGI's service ports, ${range}.`,
          // Review I3: the terms below are defined before they are used.
          'One-Magus mode means the user wrote to you alone; three-Magi mode means all three Magi answer, then one of them merges the versions; the integrator is the Magus MAGI asks to merge.',
          `One-Magus mode: call magi_open_port and listen on ${bind} at the port it gives.`,
          // Review M8 (task 5): the S11 wording, not "as the integrator" alone.
          `Three-Magi mode: test on a port outside ${range} inside your clone and stop it; to let the user reach the result, declare it with magi_declare_service, during your answer or, as the integrator, during the merge.`,
          // Ruling S11: with a single changer there is no merge and no integrator; its own declaration is the published one.
          'In three-Magi mode, if your answer is a service the user should reach, declare it with magi_declare_service; MAGI keeps the one that is published.',
          // Update 2026-12-11 (spec 2026-12-04-reachable-services): no dead links, and the other Magi do not insist.
          'MAGI starts a declared service itself, also when no Magus changed a file; until MAGI reports it running its address is not live: never give it as live, say that MAGI starts it.',
          'If magi_open_port is refused in a three-Magi turn, declare the service and stop trying other ways to start it or open a port.',
          "An API meant for the user's own front-end must allow cross-origin calls (CORS) from http://localhost:* and http://127.0.0.1:*.",
          // 2026-12-19 (Conversation 761d0a5a): a service declared with python3 failed, the image has no Python.
          ...(outside ? [] : ['A declared service runs in the container, which has Node.js and npm but no Python: start it with Node (for static files, npx --yes serve -l tcp://$HOST:$PORT).']),
          `Never use the service ports (${range}) for anything else, not even for a test: every Magus shares ${outside ? "this computer's" : "the container's"} network.`,
        ]
      : []),
  ].join(' ')
}

/** The locked part per agent, as a plain object. `exclusive` lists the objects that hold only MAGI's keys. */
function lockedObject(kind: Kind, l: Locked, cfgDir: string): { value: Obj; exclusive: string[] } {
  if (kind === 'claude') {
    // Claude Code reads '//' as an absolute path in permission rules.
    return {
      exclusive: ['mcpServers'],
      value: {
        permissions: { deny: [`Read(/${l.dataDir}/*.key)`, `Read(/${l.dataDir}/jira.*)`], defaultMode: 'default' },
        // Claude's MCP is passed in the ACP session/new request, never through this file; a user mcpServers is dropped.
        mcpServers: {},
        // ONE negated brace pattern: excludes every CLAUDE.md outside the worktree and this Magus's own config folder.
        claudeMdExcludes: [`!{${globEscape(l.worktree)},${globEscape(cfgDir)}}/**`],
      },
    }
  }
  if (kind === 'codex') {
    // No approval_policy here: codex 0.149.1 exits on `approval_policy = "untrusted"` in config.toml ("no longer supported").
    // Under ACP the approvals are the agent's ACP mode (the entry's askMode: agent-full-access, decision A 2026-12-09), never this file.
    // No mcp_servers either: MAGI's MCP travels only in the ACP session/new request, so the token never touches this file.
    // Codex's own sandbox is off (spec 2026-12-02-docker-runtime §2) because the ACP mode agent-full-access turns it off: codex-acp sends the mode's sandbox every turn, overriding sandbox_mode.
    return {
      exclusive: ['projects'],
      value: {
        sandbox_mode: 'danger-full-access',
        project_root_markers: ['.git'],
        // The worktree is explicitly untrusted. Probed on 0.149.1: without this entry, thread/start writes
        // `trust_level = "trusted"` for its cwd into this file, and the next config load merges <worktree>/.codex/config.toml,
        // which the Magus can write (it could change these settings). With "untrusted", Codex keeps it and does not merge that layer.
        projects: { [l.worktree]: { trust_level: 'untrusted' } },
      },
    }
  }
  return {
    exclusive: ['mcpServers'],
    value: {
      ...geminiSystemObject(),
      // MAGI's shell policy (GEMINI_SHELL_POLICY) at the admin tier, and again at the user tier in case a root-owned
      // system policy folder makes Gemini ignore adminPolicyPaths. The user's text cannot point either list elsewhere.
      adminPolicyPaths: [join(cfgDir, '.gemini', GEMINI_POLICY_DIRS[0])],
      policyPaths: [join(cfgDir, '.gemini', GEMINI_POLICY_DIRS[1])],
      // Gemini's MCP is declared only in ACP session/new (agents/acp/driver.ts), never in this file, so the token stays off disk; a user mcpServers is dropped.
      mcpServers: {},
    },
  }
}

/**
 * MAGI's locked Gemini keys that are the same for every Conversation and every Magus (no per-Conversation path): they go in the
 * user-tier settings.json and, in Docker, in the root-owned system settings, the layer that wins over the worktree's own settings.
 */
function geminiSystemObject(): Obj {
  return {
    // Key names verified in the Gemini CLI 0.70.0 settings schema (bundle/chunk-*.js, schema objects `general`, `security`, `context`).
    general: { defaultApprovalMode: 'default' },
    security: { disableYoloMode: true, disableAlwaysAllow: true },
    // No extra workspace roots: Gemini's file tools read only inside the worktree (plus its own temp dir under GEMINI_CLI_HOME).
    context: { memoryBoundaryMarkers: ['.git'], fileName: 'GEMINI.md', includeDirectories: [] },
    // A .env in or above the worktree is not loaded into Gemini's env (0.70.0 findEnvFile). It still loads <dir>/.gemini/.env of a trusted folder.
    advanced: { ignoreLocalEnv: true },
  }
}

/** The text of every Magus's Gemini system settings: written into the image at build (docker/Dockerfile), installed by the entrypoint. */
export function geminiSystemSettingsText(): string {
  return JSON.stringify(geminiSystemObject(), null, 2) + '\n'
}

/** Key order does not matter inside objects (array order does). */
const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v)
const same = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b))

/** Sets the locked keys over the user's object; every user key that was overridden or dropped goes to `ignored`. */
function layer(user: Obj, locked: Obj, exclusive: string[], path = ''): { out: Obj; ignored: string[] } {
  const out: Obj = { ...user }
  const ignored: string[] = []
  for (const [k, lv] of Object.entries(locked)) {
    const p = path ? `${path}.${k}` : k
    const uv = user[k]
    if (isObj(lv) && exclusive.includes(p)) {
      if (isObj(uv)) {
        for (const [uk, v] of Object.entries(uv)) if (!same(v, lv[uk])) ignored.push(`${p}.${uk}`)
      } else if (uv !== undefined) ignored.push(p)
      out[k] = lv
    } else if (isObj(lv)) {
      const r = layer(isObj(uv) ? uv : {}, lv, exclusive, p)
      if (uv !== undefined && !isObj(uv)) ignored.push(p)
      out[k] = r.out
      ignored.push(...r.ignored)
    } else {
      if (uv !== undefined && !same(uv, lv)) ignored.push(p)
      out[k] = lv
    }
  }
  return { out, ignored }
}

function parseAdvanced(kind: Kind, text: string): { user: Obj; root: boolean } {
  if (text.trim() === '') return { user: {}, root: false }
  const v: unknown = kind === 'codex' ? parseToml(text) : JSON.parse(text)
  return isObj(v) ? { user: v, root: false } : { user: {}, root: true }
}

const real = (p: string) => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/** The one layering both the files and the page's "ignored" list come from: the user's advanced text under MAGI's locked part. Writes nothing. */
function layered(kind: Kind, advanced: string, locked: Locked, dir: string): { out: Obj; ignored: string[] } {
  const { user, root } = parseAdvanced(kind, advanced)
  const { value, exclusive } = lockedObject(kind, { ...locked, worktree: real(locked.worktree) }, real(dir))
  const { out, ignored } = layer(user, value, exclusive)
  if (kind !== 'codex') delete out.mcpServers
  if (kind === 'codex')
    for (const k of CODEX_DROPPED)
      if (k in out) {
        delete out[k]
        ignored.push(k)
      }
  if (root) ignored.unshift('(root)')
  return { out, ignored }
}

/**
 * The advanced keys MAGI saves but ignores because its locked part wins (spec goal 3), for the page.
 * Same layering as writeAgentFiles, over placeholder locked values: a user key that merely equals a real locked value is not listed here.
 * Throws on text that does not parse (the store refuses such text on save).
 */
export function ignoredKeys(kind: Native, advanced: string): string[] {
  if (kind === null) return []
  const placeholder: Locked = { mcp: { url: '<mcp url>', token: '<per-process token>' }, dataDir: '<data dir>', worktree: '<worktree>' }
  return layered(kind, advanced, placeholder, '<config folder>').ignored
}

/** A name next to `p` that nothing uses yet, for what stood where MAGI's own file or folder goes; random, so a Magus cannot pre-create it (S-46). */
const aside = (p: string) => `${p}.moved-${Date.now()}-${process.pid}-${randomBytes(6).toString('hex')}`

/** Moves `p` aside; a name already taken (EEXIST, ENOTEMPTY, or EISDIR for a non-folder over a folder) gets one retry with a new name. */
function moveAside(p: string) {
  try {
    renameSync(p, aside(p))
  } catch (e) {
    if (!['EEXIST', 'ENOTEMPTY', 'EISDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
    renameSync(p, aside(p))
  }
}

/**
 * A folder MAGI owns at `p`: made when missing; anything else there (a link, a file, a folder of another user — a Magus can create
 * names in its config folder) is moved aside first, never followed. MAGI owns the config folder, so the sticky bit does not stop it.
 * `only` (Gemini's policy folders): MAGI's own folder is kept only while it holds nothing but those names; a folder holding anything
 * else (a policy a Magus planted) is moved aside too, so the active folder holds MAGI's files alone (re-review round 1, Focus 1).
 * A new folder is made 700: closed to the Magus until ownership opens it (no window to plant a file in it).
 */
function ownDir(p: string, only?: readonly string[]) {
  let st
  try {
    st = lstatSync(p)
  } catch {
    mkdirSync(p, { mode: 0o700 })
    return
  }
  const me = process.getuid?.()
  const mine = st.isDirectory() && !st.isSymbolicLink() && (me === undefined || st.uid === me)
  if (mine && (!only || readdirSync(p).every((n) => only.includes(n)))) return
  moveAside(p)
  mkdirSync(p, { mode: 0o700 })
}

/**
 * Writes one of MAGI's locked files: a new file of MAGI's own (mode 644) renamed over the name, so whatever stood there (a link, a
 * Magus's file or folder) is replaced, never written through. In the locked (sticky) config folder the Magus can then neither
 * rewrite, rename nor delete it (spec §2, Review Focus 1).
 */
function writeLocked(p: string, text: string) {
  const tmp = `${p}.magi-tmp`
  // S-42: a folder a Magus planted at the temporary name is moved aside (never a recursive rm on a Magus-writable path).
  let atTmp
  try {
    atTmp = lstatSync(tmp)
  } catch {
    // nothing there
  }
  if (atTmp?.isDirectory()) moveAside(tmp)
  else rmSync(tmp, { force: true })
  // 'wx': fails on anything at the temporary name, a link included.
  const fd = openSync(tmp, 'wx', 0o644)
  try {
    writeSync(fd, text)
  } finally {
    closeSync(fd)
  }
  chmodSync(tmp, 0o644)
  try {
    const st = lstatSync(p)
    // A folder at the name: rename cannot replace it.
    if (st.isDirectory()) moveAside(p)
  } catch {
    // nothing there yet
  }
  renameSync(tmp, p)
}

/**
 * Writes the agent's native instruction and settings files into `dir`. `kind` null (no native files): writes nothing.
 * `owner` (Docker): the config folder is locked for that Magus (own.lockedDir: it writes its own state there, not MAGI's files).
 * Locked per agent: Claude `CLAUDE.md`, `settings.json`; Codex `config.toml`; Gemini `.gemini/settings.json`,
 * the policy folders with their `magi.toml` (read-only folders: the Magus cannot add a policy). Gemini's system settings are root's (GEMINI_SYSTEM_DIR).
 */
export function writeAgentFiles(
  kind: Native,
  dir: string,
  cfg: { general: string; role: string; advanced: string; ports?: ServicePorts },
  locked: Locked,
  owner: { own: Ownership; id: MagusId } = { own: noOwnership, id: 'melchior' },
): { ignored: string[] } {
  if (kind === null) return { ignored: [] }
  const { own, id } = owner
  parseAdvanced(kind, cfg.advanced) // a text that does not parse throws here, before any folder exists
  mkdirSync(dir, { recursive: true }) // before layering: the config folder's real path is part of the locked text
  own.lockedDir(id, dir)
  const { out, ignored } = layered(kind, cfg.advanced, locked, dir)
  const text = renderInstructions(cfg.general, cfg.role, cfg.ports ?? null)
  if (kind === 'claude') {
    writeLocked(join(dir, 'CLAUDE.md'), text)
    writeLocked(join(dir, 'settings.json'), JSON.stringify(out, null, 2) + '\n')
  } else if (kind === 'codex') {
    // No AGENTS.md: Codex reads CODEX_HOME/AGENTS.md as its global instructions, and the same text already reaches it in the ACP start
    // (systemPrompt, or the first message): it would arrive twice. One written by an older MAGI is removed.
    rmSync(join(dir, 'AGENTS.md'), { force: true })
    writeLocked(join(dir, 'config.toml'), stringifyToml(out) + '\n')
  } else {
    const g = join(dir, '.gemini')
    ownDir(g)
    // Gemini keeps its own state in .gemini too: locked like the config folder.
    own.lockedDir(id, g)
    // S-03: MAGI's rules as Gemini's global memory (GEMINI_CLI_HOME/.gemini/GEMINI.md, its own system-instructions channel): Gemini 0.72
    // does not advertise an ACP systemPrompt, and a message is less reliable. The gemini entry has rulesInFile, so the ACP start
    // carries no copy (agents/start.ts). Locked; whatever stood at the name is replaced, never written through.
    writeLocked(join(g, 'GEMINI.md'), text)
    writeLocked(join(g, 'settings.json'), JSON.stringify(out, null, 2) + '\n')
    for (const sub of GEMINI_POLICY_DIRS) {
      ownDir(join(g, sub), ['magi.toml', 'magi.toml.magi-tmp'])
      own.readOnlyDir(id, join(g, sub))
      writeLocked(join(g, sub, 'magi.toml'), GEMINI_SHELL_POLICY)
    }
    // The system layer is root's, under GEMINI_SYSTEM_DIR (see isolationFor). An empty one an older MAGI kept here is removed: Gemini
    // skipped it anyway (not root's, research/2026-11-20-gemini-live-safety-probe.md).
    rmSync(join(dir, 'system-settings.json'), { force: true })
  }
  return { ignored }
}

/** The locked part as the read-only text the page shows. The token is masked. Empty for an agent with no native files. */
export function lockedKeys(kind: Native, locked: Locked, cfgDir = '<config folder>'): string {
  if (kind === null) return ''
  const { value } = lockedObject(kind, locked, cfgDir)
  if (kind === 'claude') {
    const { mcpServers: _m, ...rest } = value
    return JSON.stringify(rest, null, 2) + `\n\nMCP server "magi" (${locked.mcp.url}) is passed by MAGI in the ACP session/new request, not in this file.\n`
  }
  if (kind === 'codex')
    return (
      stringifyToml(value) +
      `\n\nMCP server "magi" (${locked.mcp.url}) is passed by MAGI in the ACP session/new request, not in this file; mcp_servers in your text is dropped.\n` +
      `Approvals and Codex's own sandbox come from the ACP mode MAGI sets, agent-full-access (no sandbox, no per-command approval), not this file; approval, sandbox and permission keys in your text are dropped.\n` +
      `MAGI runs each Magus as its own Linux user in the container, on its own copy of the Project; that user is the boundary.\n`
    )
  const { mcpServers: _g, ...rest } = value
  return (
    JSON.stringify(rest, null, 2) +
    `\n\nMCP server "magi" (${locked.mcp.url}) is passed by MAGI in the ACP session/new request, not in this file.\nBoth policy folders hold MAGI's magi.toml: every shell command (run_shell_command) asks.\n` +
    `The same general, security, context and advanced keys are also in the Magus's system settings (${GEMINI_SYSTEM_DIR}/<magus>/system-settings.json, root's), which win over the worktree's own .gemini/settings.json.\n`
  )
}

/**
 * Env and args that make each agent read only MAGI's per-Magus folder (Task 1 table, research/2026-11-19-agent-isolation.md).
 * The ACP start (agents/start.ts) uses only `env`: the args were the old CLIs' flags, and the Project's instruction file now reaches
 * the Magus in the systemPrompt. `kind` null: no isolation known. `id`: the Magus whose Linux user runs the agent (Gemini's system settings).
 */
export function isolationFor(kind: Native, cfgDir: string, worktree: string, id: MagusId | 'synth'): { env: Record<string, string>; args: string[] } {
  if (kind === null) return { env: {}, args: [] }
  // --setting-sources user (I1) also drops the Project's CLAUDE.md; adding the worktree as a dir with CLAUDE.md loading on
  // brings it back without loading <worktree>/.claude/settings*.json (live probe 2026-11-20, Claude Code 2.1.328).
  if (kind === 'claude') return { env: { CLAUDE_CONFIG_DIR: cfgDir, CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' }, args: ['--add-dir', worktree] }
  if (kind === 'codex') return { env: { CODEX_HOME: cfgDir }, args: [] }
  return {
    env: { GEMINI_CLI_HOME: cfgDir, GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(GEMINI_SYSTEM_DIR, id, 'system-settings.json'), GEMINI_CLI_TRUST_WORKSPACE: 'true' },
    args: [],
  }
}
