import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DIALECTS, runAcp, type AcpStart } from './acp/driver.js'
import type { AgentKind, MagiEntry } from './catalog.js'
import { isolationFor } from './files.js'
import { gitSafeEnv, type Launcher } from './launch.js'
import type { Agent, AgentKind as Kind, AgentStart, MagusId, StartAgent } from './types.js'
import type { SynthSession } from '../runtime/synthesizer.js'
import type { InstalledAgent } from '../store/agents.js'

/** Host variables a Magus process may see; everything else comes from MAGI (ticket 07: no inherited secrets). */
export const PASS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM']

export const NOT_INSTALLED = 'adapter not installed: press Install on the Agents page'

export interface StartDeps {
  /** The agent's MAGI entry (catalog.ts); null for a registry agent without one, or a custom agent. */
  entry: MagiEntry | null
  /** The agent as the user installed it (store/agents.ts); null = not installed. */
  installed: InstalledAgent | null
  /** Starts the agent as its Magus's Linux user (agents/launch.ts): sudo in the container, direct in tests. */
  launcher: Launcher
  /** MAGI's data folder: a custom agent's command must be inside `<dataDir>/agents/<id>/` (S-41, re-checked at every start). */
  dataDir?: string
}

/** `p` is strictly inside `dir` (not `dir` itself). */
const within = (dir: string, p: string): boolean => {
  const r = relative(dir, p)
  return r !== '' && r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r)
}

/**
 * Why a custom agent's command may not run, or null: it must be an absolute path inside `<dataDir>/agents/<id>/` (spec §3), where
 * MAGI places its files. Checked as written (`..` resolved) and, when the path exists, again after links are resolved.
 * In the container, magi-launch also refuses anything outside /data/agents at start.
 */
export function commandProblem(dataDir: string, id: string, command: string): string | null {
  const dir = resolve(dataDir, 'agents', id)
  const why = `command must be inside the agent's folder ${dir}/`
  if (!isAbsolute(command) || !within(dir, resolve(command))) return why
  let exists = true
  try {
    lstatSync(command)
  } catch {
    exists = false
  }
  if (!exists) return null
  try {
    if (!within(realpathSync(dir), realpathSync(command))) return why
  } catch {
    // A link that leads nowhere (or a folder MAGI cannot read): refused, it cannot be checked.
    return why
  }
  return null
}

/**
 * Why this agent cannot start, or null: it is not installed, or (S-41) it is a custom agent whose command is outside its folder
 * (a row saved before the folder rule is re-checked here, not only at save and Install).
 */
export function refusal(d: Pick<StartDeps, 'entry' | 'installed' | 'dataDir'>): string | null {
  if (!d.installed || d.installed.status !== 'installed') return NOT_INSTALLED
  if (d.installed.source === 'custom' && d.dataDir !== undefined) return commandProblem(d.dataDir, d.installed.id, d.installed.command)
  return null
}

/** A saved legacy Claude model id `claude-<family>-…` is sent as the adapter's short name `<family>` (ruling 4, Task 1 probe). */
const LEGACY_CLAUDE = /^claude-([a-z]+)-/
const modelValue = (kind: AgentKind, model: string): string => {
  const m = kind === 'claude' ? LEGACY_CLAUDE.exec(model) : null
  return m ? m[1]! : model
}

/** The Project's own instruction file in the worktree, when it is a regular file (a symlink could point outside the worktree). */
function projectText(cwd: string, file: string | null): string | null {
  if (!file) return null
  const p = join(cwd, file)
  try {
    if (!lstatSync(p).isFile()) return null
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

/**
 * The upload folders as launch flags (an entry with `readDirsFlag`: Gemini). One flag per folder; a folder with a comma is left out,
 * since Gemini splits the flag's value on commas.
 */
const readDirArgs = (flag: string | undefined, dirs: string[] | undefined): string[] =>
  flag ? (dirs ?? []).filter((d) => !d.includes(',')).flatMap((d) => [flag, d]) : []

/**
 * The ACP start of one Magus: the spawn (PASS env + the key under its variable + the entry's isolation env), the dialect,
 * the options (model), the required ACP mode (the entry's askMode) and the instructions.
 * The instructions go as `systemPrompt` when the entry writes native files (MAGI's rules, then the worktree's project file under
 * "## Project instructions"); the driver itself falls back to a message when the agent does not advertise systemPrompt.
 * An entry with `native: null`, or an agent without an entry, gets them as `instructionsAsMessage` instead. Never both.
 * The spawn is already wrapped by the launcher for the Magus `s.id`.
 */
/**
 * Review part 1 Minor 6 (S-03): the sentinel before the rules are left to the native file (Gemini's GEMINI_CLI_HOME/.gemini/GEMINI.md,
 * written locked by agents/files.ts): a regular, non-empty file. Otherwise the start sends them as the first message, so the Magus never
 * runs without them. Whether Gemini loads that file in ACP mode stays the paid live run's check.
 */
function rulesFileOk(configDir: string): boolean {
  try {
    const st = lstatSync(join(configDir, '.gemini', 'GEMINI.md'))
    return st.isFile() && st.size > 0
  } catch {
    return false
  }
}

export function buildAcpStart(s: AgentStart, d: StartDeps, parentEnv: NodeJS.ProcessEnv): AcpStart {
  const installed = d.installed
  if (!installed) throw new Error(NOT_INSTALLED)
  const entry = d.entry
  const env: Record<string, string> = {}
  for (const k of PASS) if (parentEnv[k] !== undefined) env[k] = parentEnv[k]!
  // The key reaches the agent only through its own variable; the /mcp token only inside session/new (the driver).
  env[entry?.keyEnv ?? installed.keyEnv] = s.apiKey
  Object.assign(env, isolationFor(entry?.native ?? null, s.configDir, s.cwd, s.id).env)
  // The agent's own git in its clone (made by magi): safe.directory for that clone only.
  Object.assign(env, gitSafeEnv(s.cwd))

  const options: AcpStart['options'] = []
  if (s.model.trim()) options.push({ category: 'model', value: modelValue(s.kind, s.model.trim()) })

  const project = projectText(s.cwd, entry?.projectFile ?? null)
  const text = project === null ? s.instructions : `${s.instructions}\n\n## Project instructions\n\n${project}`
  const native = entry !== null && entry.native !== null

  return {
    ...s,
    dialect: DIALECTS[entry?.dialect ?? 'generic'],
    spawn: d.launcher.wrap(s.id, { cmd: installed.command, args: [...installed.args, ...readDirArgs(entry?.readDirsFlag, s.readDirs)], env }),
    options,
    // S-03: an entry whose rules are in its native file (Gemini 0.72 does not advertise systemPrompt) gets neither.
    ...(entry?.rulesInFile && rulesFileOk(s.configDir) ? {} : native && !entry?.rulesInFile ? { systemPrompt: text } : { instructionsAsMessage: text }),
    ...(entry?.sessionMeta ? { sessionMeta: entry.sessionMeta } : {}),
    ...(entry?.askMode ? { mode: entry.askMode } : {}),
  }
}

/**
 * The agent, reaped once it ends (ruling 6): at its exit, whatever ended it, `reap` kills the rest of its Magus user's processes.
 * stop() resolves only after that reap, so MAGI's next start of this Magus (which always awaits the old one's stop) is never reaped.
 * A failed reap is logged by name only and never fails the stop.
 */
export function reaping(agent: Agent, reap: () => Promise<void>): Agent {
  let reaped: Promise<void> | null = null
  const once = () =>
    (reaped ??= reap().catch((e) => void process.stderr.write(`[${agent.id}] reap failed: ${e instanceof Error ? e.message : String(e)}\n`)))
  agent.on((e) => {
    if (e.kind === 'exit') void once()
  })
  return {
    id: agent.id,
    alive: () => agent.alive(),
    send: (c) => agent.send(c),
    interrupt: () => agent.interrupt(),
    answer: (r, d) => agent.answer(r, d),
    async stop() {
      // S-44: a stop that rejects still reaps.
      try {
        await agent.stop()
      } finally {
        await once()
      }
    },
    on: (fn) => agent.on(fn),
  }
}

/** The StartAgent for one kind: refuses what may not start here (nothing is spawned then), else runs the ACP driver, reaped at its end. */
export function startFor(kind: AgentKind, deps: StartDeps): StartAgent {
  return (s) => {
    const why = refusal(deps)
    if (why) throw new Error(why)
    return reaping(runAcp(buildAcpStart({ ...s, kind }, deps, process.env)), () => deps.launcher.reap(s.id))
  }
}

/**
 * The Synthesizer's session (spec 2026-12-09-synthesizer-any-agent): the same ACP start as a Magus's (its key only in its environment,
 * Codex's authenticate and full-access mode, the model option), run as the Linux user `synth`, in its own empty run folder, with no MCP,
 * no upload folders and no resume. The instructions are the Synthesizer's (SYNTH_SYSTEM).
 */
export function buildSynthStart(kind: Kind, a: SynthSession, d: StartDeps, parentEnv: NodeJS.ProcessEnv): AcpStart {
  return buildAcpStart({ id: 'synth', kind, cwd: a.cwd, configDir: a.configDir, instructions: a.instructions, model: a.model, budgetUsd: '0', apiKey: a.apiKey }, d, parentEnv)
}

/** The Synthesizer's start for one kind: refused like a Magus's (nothing is spawned then); reaped as synth once it ends. */
export function startSynth(kind: Kind, deps: StartDeps): (a: SynthSession) => Agent {
  return (a) => {
    const why = refusal(deps)
    if (why) throw new Error(why)
    return reaping(runAcp(buildSynthStart(kind, a, deps, process.env)), () => deps.launcher.reap('synth'))
  }
}

/**
 * Which Magi have an agent alive now (main.ts tracks every start): a reap of that Magus user would kill it. The model listing reaps
 * melchior only when none is (agentsHttp.ts, Task 4 m1). An agent counts until its process has exited.
 */
export function liveAgents() {
  const live = new Map<MagusId, Set<Agent>>()
  return {
    track(id: MagusId, a: Agent): Agent {
      let set = live.get(id)
      if (!set) live.set(id, (set = new Set()))
      set.add(a)
      return a
    },
    alive(id: MagusId): boolean {
      const set = live.get(id)
      if (!set) return false
      for (const a of set) if (!a.alive()) set.delete(a)
      return set.size > 0
    },
  }
}
