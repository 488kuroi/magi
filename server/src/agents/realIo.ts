import { spawn } from 'node:child_process'
import type { InstallIo } from './install.js'
import { directLauncher, type Launcher } from './launch.js'

const TAIL = 2000
const RUN_TIMEOUT_MS = 10 * 60_000

const DEFAULT_PATH = '/usr/local/bin:/usr/bin:/bin'

/**
 * The real InstallIo (agents/install.ts): argv only, never a shell. Every command runs as `installer` through the launcher (in Docker:
 * sudo + /usr/local/bin/magi-install, spec 2026-12-02-docker-runtime §9), with PATH and the variables install() gives (a home, temp
 * and caches inside staging) and nothing else: no key, no HOME or USER of MAGI's. A failure rejects with the end of the output.
 */
export function realInstallIo(
  fetchFn: typeof fetch,
  parentEnv: NodeJS.ProcessEnv = process.env,
  launcher: Launcher = directLauncher,
  opts: {
    /** In the container: installer is another user, whose leftovers MAGI may not remove until it releases them (magi-install release). */
    contained?: boolean
    /** Default 10 minutes; then the command is killed (SIGKILL to sudo; magi-install and the command die with it). */
    timeoutMs?: number
  } = {},
): InstallIo {
  const timeoutMs = opts.timeoutMs ?? RUN_TIMEOUT_MS
  const run: InstallIo['run'] = (cmd, args, cwd, extra = {}) => {
    const w = launcher.wrap('installer', { cmd, args, env: { PATH: parentEnv.PATH ?? DEFAULT_PATH, ...extra } })
    return new Promise<void>((resolve, reject) => {
      const child = spawn(w.cmd, w.args, { cwd, env: w.env, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      const keep = (b: Buffer) => void (out = (out + b.toString()).slice(-TAIL))
      child.stdout.on('data', keep)
      child.stderr.on('data', keep)
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
      child.on('error', (e) => {
        clearTimeout(timer)
        reject(new Error(`${cmd}: ${e.message}`))
      })
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        if (code === 0) return resolve()
        reject(new Error(`${cmd} failed (${code === null ? `signal ${signal}` : `exit ${code}`}): ${out.trim()}`))
      })
    })
  }
  return {
    run,
    reap: () => launcher.reap('installer'),
    // magi-install release (cwd: the staging folder; HOME: the install's home): installer gives its group g-stage, MAGI, read and
    // write on what it left there. It runs after the reap, so it never depends on the install command reaching its end.
    ...(opts.contained ? { release: (stage: string, home: string) => run('release', [], stage, { HOME: home }) } : {}),
    async download(url) {
      if (!/^https:\/\//i.test(url)) throw new Error('download refused: https only')
      const res = await fetchFn(url)
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    },
  }
}
