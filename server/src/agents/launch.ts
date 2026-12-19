import { execFile } from 'node:child_process'
import type { MagusId } from './types.js'

/**
 * The Linux user a process runs as: a Magus, the user that runs install scripts (Task 6), the keyless user that runs merged
 * services (`runner`, spec 2026-12-04-reachable-services §5), or the Synthesizer's own user (`synth`, spec 2026-12-09-synthesizer-any-agent),
 * which starts its agent through magi-launch like a Magus.
 */
export type RunAs = MagusId | 'installer' | 'runner' | 'synth'

export interface Spawn {
  cmd: string
  args: string[]
  env: Record<string, string>
}

/** The one seam every agent process starts through (spec 2026-12-02-docker-runtime §3). */
export interface Launcher {
  /** The command line that runs `spawn` as `as`. Env stays in `env`; never moved into args. */
  wrap(as: RunAs, spawn: Spawn): Spawn
  /**
   * Kills every process of that user (ruling 6): what an agent started itself (tool subprocesses) outlives the agent, with the
   * key in its environment. Called after each of its agents ends and at MAGI's start. For `installer` (task-6-review I1): after each
   * install command, so nothing an install script left keeps changing staging while MAGI copies or removes it. For `runner`: only at
   * MAGI's start (it ends every merged service of every Conversation); one service is stopped with magi-serve's `stop <pgid>`.
   * Resolves when done; rejects when it could not run.
   */
  reap(as: RunAs): Promise<void>
  /**
   * True when every spawn runs as MAGI's own user, unchanged (directLauncher: dev, the Mac). There is no other user then, so code that
   * normally goes through a root-owned helper (runtime/services.ts and magi-serve) does the helper's steps itself, as MAGI.
   */
  readonly direct?: boolean
}

/**
 * Git's safe.directory for exactly one clone, as command-scope config in the environment (git honours safe.directory only from
 * protected config: system, global, command line). A clone is made by `magi` and used by its Magus, so git as the Magus would
 * otherwise refuse it as owned by someone else. Never '*'. Given to the agent (its own git) and to MAGI's git calls as the Magus.
 */
export function gitSafeEnv(clone: string): Record<string, string> {
  return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: clone }
}

/** A launcher whose reap of a Magus never overlaps MAGI's own git calls as that Magus (runtime/versions.ts). */
export interface GatedLauncher extends Launcher {
  /** Runs `fn` (a git call as `as`) outside any reap of `as`: it waits for a running reap, and a reap waits for it. */
  hold<T>(as: MagusId, fn: () => Promise<T>): Promise<T>
  /** MAGI's git calls as `as` running now. */
  inFlight(as: MagusId): number
}

/**
 * Task 5 review I1: since MAGI's git in a clone runs as that Magus, the reap (`kill -KILL -1` as the Magus, ruling 6) would kill it
 * mid-write and leave `.git/index.lock` behind. Here a reap first waits for that Magus's in-flight MAGI git calls, and a call that
 * arrives during the reap starts after it. One reap at a time per Magus; other Magi are never held up. Failures release the gate.
 */
export function gated(inner: Launcher): GatedLauncher {
  type Gate = { n: number; reaping: Promise<void> | null; drained: Array<() => void> }
  const gates = new Map<RunAs, Gate>()
  const gate = (id: RunAs) => {
    let g = gates.get(id)
    if (!g) gates.set(id, (g = { n: 0, reaping: null, drained: [] }))
    return g
  }
  const settled = (p: Promise<void>) => p.then(() => {}, () => {})
  return {
    wrap: (as, spawn) => inner.wrap(as, spawn),
    direct: inner.direct,
    inFlight: (as) => gate(as).n,
    async hold(as, fn) {
      const g = gate(as)
      while (g.reaping) await settled(g.reaping)
      g.n++
      try {
        return await fn()
      } finally {
        if (--g.n === 0) for (const done of g.drained.splice(0)) done()
      }
    },
    async reap(as) {
      const g = gate(as)
      while (g.reaping) await settled(g.reaping)
      // Set before any await: from here on a new git call of this Magus waits for the reap.
      const run = (async () => {
        if (g.n > 0) await new Promise<void>((r) => g.drained.push(r))
        await inner.reap(as)
      })()
      g.reaping = run
      try {
        await run
      } finally {
        if (g.reaping === run) g.reaping = null
      }
    },
  }
}

/** Tests and the Mac: the spawn runs as MAGI's own user, unchanged; nothing is reaped (there is no Magus user). */
export const directLauncher: Launcher = { wrap: (_as, spawn) => spawn, reap: async () => {}, direct: true }

/**
 * The reap as a command: `sudo -n -u <magus> /usr/local/bin/magi-reap`, no argument (sudoers-magi allows none), nothing preserved.
 * magi-reap runs as that Magus, so the kernel lets it signal only that user's processes: never magi's, root's or another Magus's.
 */
export function reapSpawn(as: RunAs, reapPath = '/usr/local/bin/magi-reap'): Spawn {
  return { cmd: 'sudo', args: ['-n', '-u', as, reapPath], env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' } }
}

/** A name sudo's comma-separated `--preserve-env=` list can carry as one variable. */
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/

/**
 * In the container: `sudo -n -u <user> --preserve-env=<env's names> <launchPath> <cmd> <args…>` (docker/sudoers-magi, docker/magi-launch).
 * The values stay in the environment of the sudo process, which hands exactly the named ones to the agent: a key is never in argv.
 * `installer` goes through `installPath` instead (docker/magi-install: only npm, uv, tar or unzip, inside a staging folder).
 * `runner` goes through `servePath` (docker/magi-serve): the spawn's `cmd` is the magi-serve subcommand (prepare, run, stop, clean).
 */
export function sudoLauncher(
  launchPath = '/usr/local/bin/magi-launch',
  reapPath = '/usr/local/bin/magi-reap',
  installPath = '/usr/local/bin/magi-install',
  servePath = '/usr/local/bin/magi-serve',
): Launcher {
  return {
    reap(as) {
      const r = reapSpawn(as, reapPath)
      return new Promise((resolve, reject) =>
        execFile(r.cmd, r.args, { env: r.env, timeout: 15_000 }, (err, _out, stderr) =>
          err ? reject(new Error(`reap ${as}: ${stderr.trim() || err.message}`)) : resolve(),
        ),
      )
    },
    wrap(as, spawn) {
      const names = Object.keys(spawn.env).sort()
      // Only the name is shown: a value may be a key.
      for (const n of names) if (!VAR_NAME.test(n)) throw new Error(`launch: variable name sudo cannot pass: ${JSON.stringify(n)}`)
      // No names: no flag at all (a bare --preserve-env would keep sudo's whole environment).
      const keep = names.length ? ['--preserve-env=' + names.join(',')] : []
      const helper = as === 'installer' ? installPath : as === 'runner' ? servePath : launchPath
      return { cmd: 'sudo', args: ['-n', '-u', as, ...keep, helper, spawn.cmd, ...spawn.args], env: spawn.env }
    },
  }
}
