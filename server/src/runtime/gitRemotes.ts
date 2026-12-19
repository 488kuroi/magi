import { readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

/**
 * The remote names configured for the repository holding `dir`, read from the git config file (no shell, no git process).
 * It looks for `.git` from `dir` up to `stopAt` only (a worktree that is not a repository gets no remotes: fails closed).
 * A linked worktree has a `.git` file pointing at its own folder, whose `commondir` holds the shared `config`.
 * `include` directives are not followed: a remote that only an included file defines is unknown, so a push to it is a guard.
 */
export function remoteNames(dir: string, stopAt: string): string[] {
  const stop = resolve(stopAt)
  let d = resolve(dir)
  for (;;) {
    const dotGit = join(d, '.git')
    try {
      let gitDir = dotGit
      if (!statSync(dotGit).isDirectory()) {
        // A `.git` file without a `gitdir:` line is invalid (git fails on it): no remotes, never the worktree's own files.
        const target = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m)?.[1]
        if (!target) return []
        gitDir = resolve(d, target)
      }
      let common = gitDir
      try {
        common = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim())
      } catch {
        // no commondir: a plain repository
      }
      return parse(readFileSync(join(common, 'config'), 'utf8'))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return []
    }
    const up = dirname(d)
    if (d === stop || up === d || !(d + sep).startsWith(stop + sep)) return []
    d = up
  }
}

function parse(config: string): string[] {
  const out: string[] = []
  let current: string | null = null
  // A trailing backslash continues the value on the next line: that line is not a section header.
  for (const line of config.replace(/\\\r?\n/g, '').split('\n')) {
    const m = line.match(/^\s*\[(.*?)\]/)
    if (m) {
      const r = m[1].match(/^remote\s+"([^"\\]+)"$/i)
      current = r && !/[:@\s]/.test(r[1]) ? r[1] : null
    } else if (current !== null && /^\s*url\s*=/i.test(line)) {
      // Only a remote with a url key is configured: git reads any other name as a path or URL.
      if (!out.includes(current)) out.push(current)
    }
  }
  return out
}
