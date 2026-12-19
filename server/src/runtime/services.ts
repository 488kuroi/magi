import { type ChildProcess, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join, sep } from 'node:path'
import type { Readable } from 'node:stream'
import type { Launcher, Spawn } from '../agents/launch.js'
import type { ServiceRow } from '../store/services.js'
import { branchOf } from './versions.js'
import { projectGitEnv } from './workspace.js'

/** What a service card shows (spec 2026-12-04-reachable-services §6). */
export type ServiceState = 'starting' | 'running' | 'not-listening' | 'failed' | 'stopped'

/** One path segment, as docker/magi-serve checks it (`seg`): no slash, no `..`, no leading dot or dash. */
const SEG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/** A probe: a TCP connect to the probe host's <port> every 1 s, up to 120 s (spec §4). */
const PROBE_EVERY = 1_000
/** Review part 1 Minor 5: the busy probe's timeout (it runs inside the lease's advisory lock). */
const BUSY_PROBE_MS = 300
const PROBE_FOR = 120_000
/** Ruling S14: past the 120 s window, a merged service whose run is alive is probed every 5 s until it listens. */
const PROBE_LATE_EVERY = 5_000
/** Update 2026-12-18: the log of a service is written to the store at most this often (ms). */
const LOG_WRITE_EVERY = 2_000
/** The last 200 output lines per merged service (spec §6). */
const LOG_LINES = 200
/** A longer line without a newline is cut there (a service that prints no newline cannot grow MAGI's memory). */
const LINE_MAX = 4_000
/** magi-serve's first stderr line of `run` (task-1-review M6): the pgid is taken from the first match only, never from service output. */
const PGID_LINE = /^magi-serve: pgid ([0-9]+)$/

export const validName = (s: string): boolean => typeof s === 'string' && SEG.test(s)

/** A folder relative to the exported tree: not empty, no NUL, no leading `/` or `\`, no `..` segment (either separator). `.` is allowed. */
export function validCwd(s: string): boolean {
  if (typeof s !== 'string' || !s || s.includes('\0') || s.startsWith('/') || s.startsWith('\\')) return false
  return !s.split(/[\\/]/).includes('..')
}

/** A branch git takes as a tree-ish, never as an option. */
const validBranch = (s: string) => typeof s === 'string' && !!s && !s.startsWith('-') && !/[\0\s]/.test(s)

/**
 * `git archive --format=tar <branch>` on the Project (or MAGI's store for a plain folder, S-07), as MAGI (never wrapped: MAGI's own git, never a Magus's clone), with git's
 * safe.directory for exactly the Project (runtime/workspace.ts projectGitEnv). The Project's core.autocrlf / core.eol never apply
 * (final review I4: a Windows Project with autocrlf=true would export CRLF scripts); an `eol` set in .gitattributes still does.
 */
export function archiveSpawn(projectDir: string, branch: string): Spawn {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(projectGitEnv(projectDir))) if (v !== undefined) env[k] = v
  return { cmd: 'git', args: ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-C', projectDir, 'archive', '--format=tar', branch], env }
}

/**
 * Ruling S15: the address a probe reaches inside the container, the one Docker forwards a published port to: the first non-internal
 * IPv4 address of this host; 127.0.0.1 when there is none.
 */
export function ownAddress(): string {
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address
  return '127.0.0.1'
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
/** A wait that does not keep MAGI alive on its own (a probe's pause, a cap on a wait; review M2). */
const idle = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref())

/** The default probe: something accepts a TCP connection on <host>:<port>. */
function tcpProbe(host: string, port: number, timeoutMs = PROBE_EVERY): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host, port })
    const done = (ok: boolean) => {
      s.destroy()
      resolve(ok)
    }
    s.setTimeout(timeoutMs, () => done(false))
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })
}

/** Calls `onLine` for each line of `stream` (the last one too, without its newline). */
function eachLine(stream: Readable | null, onLine: (line: string) => void): void {
  if (!stream) return
  let part = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    part += chunk
    let nl: number
    while ((nl = part.indexOf('\n')) >= 0) {
      onLine(part.slice(0, nl).replace(/\r$/, ''))
      part = part.slice(nl + 1)
    }
    while (part.length > LINE_MAX) {
      onLine(part.slice(0, LINE_MAX))
      part = part.slice(LINE_MAX)
    }
  })
  stream.on('end', () => {
    if (part) onLine(part)
    part = ''
  })
}

/** The exit code of `child` (-1 when it could not start or died by a signal). */
function exitOf(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    child.once('error', () => resolve(-1))
    child.once('close', (code) => resolve(code ?? -1))
  })
}

interface Run {
  child: ChildProcess
  /** The process group to stop: resolves when known, or null when the run ended without one. */
  pgid: Promise<number | null>
  /** Resolves when the run's process has ended. */
  ended: Promise<void>
  /** MAGI is stopping it: its end is not a failure. */
  stopping: boolean
}

interface Deps {
  launcher: Launcher
  dataDir: string
  /**
   * The repository holding a Conversation's `magi/<conv>` (S-07): the Project for a git Conversation, MAGI's store for a plain folder
   * (runtime/workspace.ts repoOf). Read at every start.
   */
  repoOf: (convId: string) => string | Promise<string>
  probe?: (port: number) => Promise<boolean>
  now?: () => number
  /** Update 2026-12-18: stores a merged service's last log lines (the database); a failure is logged to the console, never thrown. */
  saveLog?: (id: string, lines: string[]) => Promise<void>
  /** Update 2026-12-18: at most one log write per service in this many ms (default 2000); a state change and `stopAll` write at once. */
  logEvery?: number
  /**
   * Ruling S15, decided once in main.ts: the HOST a merged service is told to listen on (in the container 0.0.0.0, where Docker
   * forwards the published port; outside Docker 127.0.0.1, never the user's LAN). Default: 127.0.0.1 with directLauncher, else 0.0.0.0.
   */
  bindHost?: string
  /** Ruling S15: the address the default probe connects to (in the container its own network address, see ownAddress). Default 127.0.0.1. */
  probeHost?: string
}

/**
 * Runs the merged services of three-Magi mode (spec §5) and probes every service's port (§4, §6).
 * - In the container (sudoLauncher): each step is a docker/magi-serve subcommand as `runner`: `prepare <conv> <name>` reads the tar of
 *   `git archive` (MAGI's own git on the Project), `run <conv> <name> <cwd>` gets only HOST, PORT and MAGI_SERVICE_COMMAND, `stop <pgid>`
 *   ends one service, `clean <conv>` removes a Conversation's folder. Never `reap('runner')` here: it ends every Conversation's services
 *   (task-1-review M5); main.ts calls it at MAGI's start only.
 * - With directLauncher (dev, the Mac): the same steps as MAGI under `<dataDir>/services`: `tar -x`, then `bash -c` as the leader of a
 *   new process group.
 * Every operation on one service runs after the previous one on it (a start waits for a stop, and the other way round).
 * Emits `change` (id, state) whenever a service's state changes.
 */
export class ServiceRunner extends EventEmitter<{ change: [id: string, state: ServiceState] }> {
  private readonly launcher: Launcher
  private readonly dataDir: string
  private readonly repoOf: (convId: string) => string | Promise<string>
  private readonly probe: (port: number) => Promise<boolean>
  /** S-25 (review part 1 Minor 5): the lease's busy probe, run inside the lease lock, so short. */
  private readonly busyProbe: (port: number) => Promise<boolean>
  private readonly now: () => number
  private readonly bindHost: string
  private readonly states = new Map<string, ServiceState>()
  private readonly logs = new Map<string, string[]>()
  private readonly runs = new Map<string, Run>()
  /** The current probe loop of each service: a loop whose token is no longer here stops. */
  private readonly probing = new Map<string, object>()
  private readonly convOf = new Map<string, string>()
  private readonly queues = new Map<string, Promise<void>>()
  /** The starts queued or running per service (S-32): a watch is refused meanwhile. */
  private readonly starting = new Map<string, number>()
  /** The current log of each service (S-31): a line written for an older log token (an old run's late output) is dropped. */
  private readonly logTokens = new Map<string, object>()
  private readonly saveLog: ((id: string, lines: string[]) => Promise<void>) | undefined
  private readonly logEvery: number
  /** Services whose log changed since its last write, with the timer that will write it. */
  private readonly dirty = new Map<string, ReturnType<typeof setTimeout> | null>()
  /** The last log write of each service: a later write waits for it, so the store never gets lines out of order. */
  private readonly writes = new Map<string, Promise<void>>()

  constructor(d: Deps) {
    super()
    this.launcher = d.launcher
    this.dataDir = d.dataDir
    this.repoOf = d.repoOf
    const probeHost = d.probeHost ?? '127.0.0.1'
    this.probe = d.probe ?? ((port) => tcpProbe(probeHost, port))
    // Review part 1 Minor 5: at most BUSY_PROBE_MS (it runs inside the global lease lock), on the service address and on 127.0.0.1 too
    // (a leftover listening only on loopback in the container still holds the port).
    this.busyProbe = d.probe ?? (async (port) => {
      const hosts = [...new Set([probeHost, '127.0.0.1'])]
      return (await Promise.all(hosts.map((h) => tcpProbe(h, port, BUSY_PROBE_MS)))).some(Boolean)
    })
    this.now = d.now ?? Date.now
    this.saveLog = d.saveLog
    this.logEvery = d.logEvery ?? LOG_WRITE_EVERY
    this.bindHost = d.bindHost ?? (d.launcher.direct ? '127.0.0.1' : '0.0.0.0')
  }

  state(id: string): ServiceState {
    return this.states.get(id) ?? 'stopped'
  }

  /** The last output lines of the service's current or last run (at most 200), with MAGI's own notes marked `[magi]`. */
  log(id: string): string[] {
    return [...(this.logs.get(id) ?? [])]
  }

  /**
   * Stops the old run, exports `branch` into the service's folder and runs its command there. Resolves once the command is started
   * and its process group known (state `starting`; the probe then says `running` or `not-listening`, and an early exit `failed`). A failed export or run is
   * `failed` with the reason in the log, not a rejection. Rejects, before any spawn, an invalid conversation id, name, cwd, command,
   * port or branch.
   */
  async start(row: ServiceRow, branch: string, opts: { log?: string[] } = {}): Promise<void> {
    const cwd = row.cwd ?? '.'
    if (!validName(row.conversationId)) throw new Error(`service: conversation '${row.conversationId}' is not a plain name`)
    if (!validName(row.name)) throw new Error(`service: name '${row.name}' is not a plain name`)
    if (!validCwd(cwd)) throw new Error(`service: cwd '${cwd}' must be relative, without '..'`)
    if (typeof row.command !== 'string' || !row.command.trim()) throw new Error('service: command is empty')
    if (!Number.isInteger(row.port) || row.port < 1 || row.port > 65535) throw new Error(`service: port ${row.port} is not a port number`)
    if (!validBranch(branch)) throw new Error(`service: branch '${branch}' is not a branch name`)
    const command = row.command
    this.starting.set(row.id, (this.starting.get(row.id) ?? 0) + 1)
    return this.serial(row.id, async () => {
      await this.halt(row.id)
      this.convOf.set(row.id, row.conversationId)
      // Update 2026-12-18: a start after MAGI's restart keeps the stored lines; any other start begins with an empty log.
      this.logs.set(row.id, (opts.log ?? []).slice(-LOG_LINES))
      this.touch(row.id)
      const token = {}
      this.logTokens.set(row.id, token)
      this.set(row.id, 'starting')
      if (!(await this.prepare(row, branch, token))) return this.set(row.id, 'failed')
      const run = this.launch(row, cwd, command, token)
      if (!run) return this.set(row.id, 'failed')
      this.runs.set(row.id, run)
      void run.ended.then(() => this.ended(row.id, run))
      this.watchPort(row.id, row.port)
      // Started means magi-serve has passed its checks and named the process group (or the run already ended).
      await Promise.race([run.pgid, idle(10_000)])
    }).finally(() => {
      const n = (this.starting.get(row.id) ?? 1) - 1
      if (n > 0) this.starting.set(row.id, n)
      else this.starting.delete(row.id)
    })
  }

  /**
   * Probes a service that MAGI does not run (one-Magus mode): `running`, or `not-listening` after 120 s. Called again, it probes again.
   * Refused for a service MAGI runs (a merged one), also while its start is queued: its probe belongs to its run.
   */
  watch(row: ServiceRow): void {
    if (this.runs.has(row.id) || this.starting.has(row.id)) throw new Error(`service: ${row.id} is a merged service MAGI runs; watch is for one-Magus services`)
    this.convOf.set(row.id, row.conversationId)
    this.set(row.id, 'starting')
    this.watchPort(row.id, row.port)
  }

  /** Ends the service's run (magi-serve `stop <pgid>`) or probe; the state is `stopped`. */
  stop(id: string): Promise<void> {
    return this.serial(id, async () => {
      await this.halt(id)
      this.set(id, 'stopped')
    })
  }

  /**
   * Stops every run MAGI started (magi-serve `stop <pgid>`, or direct, the group kill) and every probe, including a start still in
   * progress (it is stopped right after it). For MAGI's shutdown (Task 5).
   */
  async stopAll(): Promise<void> {
    const ids = new Set([...this.runs.keys(), ...this.probing.keys(), ...this.queues.keys()])
    await Promise.all([...ids].map((id) => this.stop(id)))
    // Update 2026-12-18: whatever the debounce still holds goes to the store before MAGI ends.
    for (const id of [...this.dirty.keys()]) this.flush(id)
    await Promise.all([...this.writes.values()])
  }

  /**
   * Update 2026-12-11: the one source rule of every merged start (the no-change serve and the card's Start): `magi/<conv>` when that
   * branch exists in the Conversation's repository (repoOf), else `HEAD`, the Project's current head. MAGI's own git, read only.
   */
  async source(conversationId: string): Promise<string> {
    if (!validName(conversationId)) throw new Error(`service: conversation '${conversationId}' is not a plain name`)
    const branch = branchOf(conversationId)
    const repo = await this.repoOf(conversationId)
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(projectGitEnv(repo))) if (v !== undefined) env[k] = v
    const child = spawn('git', ['-C', repo, 'rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`], { env, stdio: 'ignore' })
    return (await exitOf(child)) === 0 ? branch : 'HEAD'
  }

  /** Whether something accepts a connection on `port` now (S-25: a lease skips a free port a released Magus service still holds). */
  busy(port: number): Promise<boolean> {
    return this.busyProbe(port).catch(() => false)
  }

  /** Forgets a released or deleted service (S-23): its state, its log and its Conversation. Call it after its stop. */
  forget(id: string): void {
    const timer = this.dirty.get(id)
    if (timer) clearTimeout(timer)
    this.dirty.delete(id)
    this.states.delete(id)
    this.logs.delete(id)
    this.logTokens.delete(id)
    this.convOf.delete(id)
  }

  /** Stops every service of the Conversation, then removes its folder (magi-serve `clean <conv>`). */
  async clean(conversationId: string): Promise<void> {
    if (!validName(conversationId)) throw new Error(`service: conversation '${conversationId}' is not a plain name`)
    for (const [id, conv] of [...this.convOf]) if (conv === conversationId) await this.stop(id)
    if (this.launcher.direct) {
      rmSync(join(this.dataDir, 'services', conversationId), { recursive: true, force: true })
      return
    }
    const s = this.launcher.wrap('runner', { cmd: 'clean', args: [conversationId], env: {} })
    const errors: string[] = []
    const child = spawn(s.cmd, s.args, { env: s.env, stdio: ['ignore', 'ignore', 'pipe'] })
    eachLine(child.stderr, (l) => errors.push(l))
    const code = await exitOf(child)
    if (code !== 0) throw new Error(`service: clean ${conversationId} failed: ${errors.join(' ').trim() || `exit ${code}`}`)
  }

  private serial(id: string, fn: () => Promise<void>): Promise<void> {
    const next = (this.queues.get(id) ?? Promise.resolve()).then(fn)
    const tail = next.catch(() => {})
    this.queues.set(id, tail)
    void tail.then(() => {
      if (this.queues.get(id) === tail) this.queues.delete(id)
    })
    return next
  }

  private set(id: string, state: ServiceState): void {
    if (this.states.get(id) === state) return
    this.states.set(id, state)
    this.flush(id)
    this.emit('change', id, state)
  }

  /** Marks the log of `id` as changed: it is written after the debounce. */
  private touch(id: string): void {
    if (!this.saveLog || this.dirty.get(id)) return
    const timer = setTimeout(() => this.flush(id), this.logEvery)
    timer.unref?.()
    this.dirty.set(id, timer)
  }

  /** Writes the log of `id` now if it changed since the last write. */
  private flush(id: string): void {
    const save = this.saveLog
    if (!save || !this.dirty.has(id)) return
    const timer = this.dirty.get(id)
    if (timer) clearTimeout(timer)
    this.dirty.delete(id)
    const lines = [...(this.logs.get(id) ?? [])]
    const write = (this.writes.get(id) ?? Promise.resolve())
      .then(() => save(id, lines))
      .catch((e) => console.error(`service log of ${id} not stored: ${e instanceof Error ? e.message : String(e)}`))
    this.writes.set(id, write)
    void write.then(() => {
      if (this.writes.get(id) === write) this.writes.delete(id)
    })
  }

  private note(id: string, line: string, token?: object): void {
    if (token && this.logTokens.get(id) !== token) return
    let log = this.logs.get(id)
    if (!log) this.logs.set(id, (log = []))
    log.push(line)
    if (log.length > LOG_LINES) log.splice(0, log.length - LOG_LINES)
    this.touch(id)
  }

  private folder(row: ServiceRow): string {
    return join(this.dataDir, 'services', row.conversationId, row.name)
  }

  /** `git archive` piped into magi-serve `prepare` (or, direct, `tar -x` into a fresh folder). True when both succeeded. */
  private async prepare(row: ServiceRow, branch: string, token: object): Promise<boolean> {
    let target: Spawn
    if (this.launcher.direct) {
      const dir = this.folder(row)
      try {
        mkdirSync(join(this.dataDir, 'services', row.conversationId), { recursive: true, mode: 0o700 })
        rmSync(dir, { recursive: true, force: true })
        mkdirSync(dir, { mode: 0o700 })
      } catch (e) {
        this.note(row.id, `[magi] cannot prepare ${dir}: ${e instanceof Error ? e.message : String(e)}`)
        return false
      }
      target = { cmd: 'tar', args: ['-x', '-C', dir, '-f', '-'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } }
    } else {
      target = this.launcher.wrap('runner', { cmd: 'prepare', args: [row.conversationId, row.name], env: {} })
    }
    let git: Spawn
    try {
      git = archiveSpawn(await this.repoOf(row.conversationId), branch)
    } catch (e) {
      this.note(row.id, `[magi] cannot read the Project: ${e instanceof Error ? e.message : String(e)}`)
      return false
    }
    const g = spawn(git.cmd, git.args, { env: git.env, stdio: ['ignore', 'pipe', 'pipe'] })
    const t = spawn(target.cmd, target.args, { env: target.env, stdio: ['pipe', 'ignore', 'pipe'] })
    t.stdin?.on('error', () => {})
    if (g.stdout && t.stdin) g.stdout.pipe(t.stdin)
    else t.stdin?.end()
    eachLine(g.stderr, (l) => this.note(row.id, `[git] ${l}`, token))
    eachLine(t.stderr, (l) => this.note(row.id, `[prepare] ${l}`, token))
    const alive = (c: ChildProcess) => c.exitCode === null && c.signalCode === null
    const gDone = exitOf(g)
    const tDone = exitOf(t)
    // Review I1: a prepare that ends without reading everything (refused, tar failed) would leave git blocked on a full pipe for good.
    // Once the prepare has ended, git's output is drained (tar may stop reading at the end-of-archive blocks, before git's exit is
    // seen: review I3), and git is killed only when the prepare failed. A failed git ends the prepare. Success needs both exits 0.
    let gitCut = false
    void tDone.then((code) => {
      g.stdout?.unpipe()
      g.stdout?.resume()
      if (code !== 0 && alive(g)) {
        gitCut = true
        g.kill('SIGKILL')
      }
    })
    void gDone.then((code) => {
      if (code !== 0 && alive(t)) t.kill('SIGTERM')
    })
    const [gc, tc] = await Promise.all([gDone, tDone])
    if (gc !== 0 && !gitCut) this.note(row.id, `[magi] git archive ${branch} failed (exit ${gc})`)
    if (tc !== 0) this.note(row.id, `[magi] preparing the service folder failed (exit ${tc})`)
    return gc === 0 && tc === 0
  }

  /** Starts the command: magi-serve `run` as runner, or (direct) `bash -c` leading a new process group in the checked cwd. */
  private launch(row: ServiceRow, cwd: string, command: string, token: object): Run | null {
    const env = { HOST: this.bindHost, PORT: String(row.port), MAGI_SERVICE_COMMAND: command }
    let s: Spawn
    let here: string | undefined
    if (this.launcher.direct) {
      try {
        const root = realpathSync(this.folder(row))
        here = realpathSync(join(root, cwd))
        if (here !== root && !here.startsWith(root + sep)) throw new Error(`cwd '${cwd}' leaves the service folder`)
        if (!statSync(here).isDirectory()) throw new Error(`cwd '${cwd}' is not a folder`)
      } catch (e) {
        this.note(row.id, `[magi] ${e instanceof Error ? e.message : String(e)}`)
        return null
      }
      // What magi-serve passes: the three plus HOME, PATH and LANG; nothing else of MAGI's environment (NODE_ENV, PYTHON*, keys).
      const lang = process.env.LANG
      s = { cmd: 'bash', args: ['-c', command], env: { ...env, HOME: process.env.HOME ?? '/', PATH: process.env.PATH ?? '/usr/bin:/bin', ...(lang ? { LANG: lang } : {}) } }
    } else {
      s = this.launcher.wrap('runner', { cmd: 'run', args: [row.conversationId, row.name, cwd], env })
    }
    const child = spawn(s.cmd, s.args, { cwd: here, env: s.env, detached: !!this.launcher.direct, stdio: ['ignore', 'pipe', 'pipe'] })
    let settlePgid: (p: number | null) => void = () => {}
    const pgid = new Promise<number | null>((r) => (settlePgid = r))
    if (this.launcher.direct) settlePgid(child.pid ?? null)
    let pgidSeen = !!this.launcher.direct
    // S-31: every line of this run carries its log token; once a newer start has a log of its own, a late line of this run is dropped.
    const note = (l: string) => this.note(row.id, l, token)
    eachLine(child.stdout, note)
    eachLine(child.stderr, (l) => {
      if (!pgidSeen) {
        const m = PGID_LINE.exec(l)
        if (m) {
          pgidSeen = true
          settlePgid(Number(m[1]))
          return
        }
      }
      note(l)
    })
    // 'close' waits for the output to be read; a process the command left in the background may hold the pipes open, so the exit
    // counts too, half a second later.
    const ended = new Promise<void>((resolve) => {
      child.once('close', () => resolve())
      child.once('exit', () => setTimeout(resolve, 500))
      child.once('error', (e) => {
        note(`[magi] cannot start: ${e.message}`)
        resolve()
      })
    })
    void ended.then(() => settlePgid(null))
    const run: Run = { child, pgid, ended, stopping: false }
    void ended.then(() => {
      if (!run.stopping) {
        const c = child.exitCode
        note(`[magi] the service exited${c === null ? (child.signalCode ? ` (${child.signalCode})` : '') : ` with code ${c}`}`)
      }
    })
    return run
  }

  /**
   * The run ended on its own: `failed`, and whatever it left in its process group goes too (it may hold the port). The kill runs in
   * the service's queue (Task 3 review M3), so a Start right after waits for it.
   */
  private ended(id: string, run: Run): void {
    if (run.stopping || this.runs.get(id) !== run) return
    this.runs.delete(id)
    this.probing.delete(id)
    this.set(id, 'failed')
    void this.serial(id, () => this.kill(id, run)).catch(() => {})
  }

  /** Stops the probe and the run of `id` (if any), and waits for the run's end. */
  private async halt(id: string): Promise<void> {
    this.probing.delete(id)
    const run = this.runs.get(id)
    if (!run) return
    this.runs.delete(id)
    run.stopping = true
    await this.kill(id, run)
    let over = false
    await Promise.race([run.ended, delay(2_000).then(() => (over = true))])
    if (over) this.note(id, '[magi] the run had not ended 2 s after its stop')
  }

  /** Ends the run's process group: magi-serve `stop <pgid>` as runner, or (direct) TERM, then KILL after 5 s. */
  private async kill(id: string, run: Run): Promise<void> {
    const pgid = await Promise.race([run.pgid, idle(10_000).then(() => null)])
    if (pgid === null) {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGTERM')
      return
    }
    if (this.launcher.direct) return killGroup(pgid)
    const s = this.launcher.wrap('runner', { cmd: 'stop', args: [String(pgid)], env: {} })
    const child = spawn(s.cmd, s.args, { env: s.env, stdio: ['ignore', 'ignore', 'pipe'] })
    const errors: string[] = []
    eachLine(child.stderr, (l) => errors.push(l))
    const code = await exitOf(child)
    if (code !== 0) {
      // Fallback (task-1-review M1): sudo passes a TERM on to the command it runs, the group's leader.
      this.note(id, `[magi] stop ${pgid} failed: ${errors.join(' ').trim() || `exit ${code}`}`)
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGTERM')
    }
  }

  private watchPort(id: string, port: number): void {
    const token = {}
    this.probing.set(id, token)
    void this.probeLoop(id, port, token)
  }

  private async probeLoop(id: string, port: number, token: object): Promise<void> {
    const deadline = this.now() + PROBE_FOR
    for (;;) {
      if (this.probing.get(id) !== token) return
      const up = await this.probe(port).catch(() => false)
      if (this.probing.get(id) !== token) return
      if (up) {
        this.probing.delete(id)
        return this.set(id, 'running')
      }
      const late = this.now() >= deadline
      if (late) {
        this.set(id, 'not-listening')
        // Ruling S14: a merged run still alive is probed every 5 s; halt and a natural end take the token away. Else the probe ends.
        if (!this.runs.has(id)) {
          this.probing.delete(id)
          return
        }
      }
      await idle(late ? PROBE_LATE_EVERY : PROBE_EVERY)
    }
  }
}

/** TERM to the group, then KILL if any of it is still there after 5 s. */
async function killGroup(pgid: number): Promise<void> {
  try {
    process.kill(-pgid, 'SIGTERM')
  } catch {
    return
  }
  for (let i = 0; i < 25; i++) {
    await delay(200)
    try {
      process.kill(-pgid, 0)
    } catch {
      return
    }
  }
  try {
    process.kill(-pgid, 'SIGKILL')
  } catch {}
}
