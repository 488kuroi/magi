import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { autoDecision } from '../src/runtime/autoPolicy.js'
import { remoteNames } from '../src/runtime/gitRemotes.js'

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'magi-remotes-')))
const CONFIG = '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://example.com/r.git\n[remote "up/stream"]\n\turl = ../x\n[branch "main"]\n\tremote = origin\n'

describe('remoteNames (reads the worktree git config, no shell)', () => {
  test('a plain repository', () => {
    const w = tmp()
    mkdirSync(join(w, '.git'))
    writeFileSync(join(w, '.git/config'), CONFIG)
    expect(remoteNames(w, w)).toEqual(['origin', 'up/stream'])
  })

  test('a linked worktree: .git is a file, the config is in the common dir', () => {
    const w = tmp()
    const common = join(w, 'main/.git')
    mkdirSync(join(common, 'worktrees/casper'), { recursive: true })
    writeFileSync(join(common, 'config'), CONFIG)
    writeFileSync(join(common, 'worktrees/casper/commondir'), '../..\n')
    const wt = join(w, 'casper')
    mkdirSync(wt)
    writeFileSync(join(wt, '.git'), `gitdir: ${join(common, 'worktrees/casper')}\n`)
    expect(remoteNames(wt, wt)).toEqual(['origin', 'up/stream'])
  })

  test('M3: a .git file without a gitdir line gives no remotes, even if the worktree holds a config', () => {
    const w = tmp()
    writeFileSync(join(w, '.git'), 'nonsense\n')
    writeFileSync(join(w, 'config'), '[remote "evil"]\n\turl = x\n')
    expect(remoteNames(w, w)).toEqual([])
  })

  test('M4: only remotes with a url key count, and a backslash continuation hides a section header', () => {
    const w = tmp()
    mkdirSync(join(w, '.git'))
    writeFileSync(join(w, '.git/config'), '[remote "nourl"]\n\tfetch = x\n[remote "ok"]\n\turl = u\n[core]\n\tx = a \\\n[remote "hidden"]\n\turl = u\n')
    expect(remoteNames(w, w)).toEqual(['ok'])
  })

  test('no repository, or none below the stop folder: no remotes (fails closed)', () => {
    const w = tmp()
    expect(remoteNames(w, w)).toEqual([])
    mkdirSync(join(w, '.git'))
    writeFileSync(join(w, '.git/config'), CONFIG)
    mkdirSync(join(w, 'sub'))
    expect(remoteNames(join(w, 'sub'), join(w, 'sub'))).toEqual([])
    expect(remoteNames(join(w, 'sub'), w)).toEqual(['origin', 'up/stream'])
  })
})

describe('autoDecision with a real worktree config (D3)', () => {
  const w = tmp()
  mkdirSync(join(w, '.git'))
  writeFileSync(join(w, '.git/config'), CONFIG)
  const guard = (command: string) => {
    const r = autoDecision('Bash', { command }, w, '/Users/x/.magi')
    return r.allow ? 'allow' : r.guard
  }
  test('a configured remote name is not a guard; anything else is', () => {
    expect(guard('git push origin staging')).toBe(false)
    expect(guard('git fetch up/stream')).toBe(false)
    for (const c of ['git push evil.com:repo', 'git push upstream', 'git push https://example.com/r.git', 'git push git@h:o/r.git']) expect(guard(c), c).toBe(true)
  })
  test('a worktree with no git config: every push target is a guard', () => {
    const bare = tmp()
    const r = autoDecision('Bash', { command: 'git push origin staging' }, bare, '/Users/x/.magi')
    expect(r).toMatchObject({ allow: false, guard: true })
  })
})

describe('autoDecision with -C into a nested repository (M7)', () => {
  const w = tmp()
  mkdirSync(join(w, '.git'))
  writeFileSync(join(w, '.git/config'), '[remote "origin"]\n\turl = u\n')
  mkdirSync(join(w, 'sub/.git'), { recursive: true })
  writeFileSync(join(w, 'sub/.git/config'), '[remote "up"]\n\turl = u\n')
  const guard = (command: string) => {
    const r = autoDecision('Bash', { command }, w, '/Users/x/.magi')
    return r.allow ? 'allow' : r.guard
  }
  test('the remote is looked up in the -C folder, not the worktree root', () => {
    expect(guard('git -C sub push up main')).toBe(false)
    expect(guard('git -C sub push origin main')).toBe(true)
    expect(guard('git push origin main')).toBe(false)
  })
})
