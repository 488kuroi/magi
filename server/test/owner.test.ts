import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { gidsFrom, linuxOwnership, noOwnership } from '../src/runtime/owner.js'

/** Tests run on macOS too (no /proc/self/fd): the development path walk there. */
const DEV = { devPathWalk: true }
const mode = (p: string) => statSync(p).mode & 0o7777
/** Every group MAGI uses, mapped to this test process's own group: chown to it works without root on any host. */
const mine = () => {
  const gid = process.getgid!()
  return new Map([['g-melchior', gid], ['g-balthasar', gid], ['g-casper', gid], ['g-magi-all', gid], ['g-agents', gid], ['g-synth', gid]])
}

describe('gidsFrom', () => {
  test('reads the group ids of /etc/group lines', () => {
    const m = gidsFrom('root:x:0:\ng-melchior:x:1001:magi,melchior\n\n# x\ng-magi-all:x:1004:magi,melchior,balthasar,casper\n')
    expect(m.get('g-melchior')).toBe(1001)
    expect(m.get('g-magi-all')).toBe(1004)
  })
})

describe('linuxOwnership', () => {
  test('refuses to start when a group is missing', () => {
    expect(() => linuxOwnership(new Map([['g-melchior', 1]]))).toThrow(/g-balthasar/)
  })

  test('S-45: without /proc/self/fd it refuses to start (the walk by path fails open), unless a development path walk is asked for', () => {
    expect(() => linuxOwnership(mine(), { byFd: false })).toThrow(/\/proc\/self\/fd/)
    expect(() => linuxOwnership(mine(), { byFd: false, devPathWalk: true })).not.toThrow()
  })

  test('magusDir: dirs 2770, files get the owner bits for the group, others nothing; links untouched', () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-own-'))
    const clone = join(root, 'wt')
    mkdirSync(join(clone, 'sub'), { recursive: true })
    writeFileSync(join(clone, 'a.txt'), 'a', { mode: 0o644 })
    writeFileSync(join(clone, 'sub', 'run.sh'), 'x', { mode: 0o755 })
    chmodSync(join(clone, 'a.txt'), 0o644)
    chmodSync(join(clone, 'sub', 'run.sh'), 0o755)
    symlinkSync('/etc/hosts', join(clone, 'link'))
    const linkBefore = lstatSync(join(clone, 'link')).mode
    linuxOwnership(mine(), DEV).magusDir('melchior', clone)
    expect(mode(clone)).toBe(0o2770)
    expect(mode(join(clone, 'sub'))).toBe(0o2770)
    expect(mode(join(clone, 'a.txt'))).toBe(0o660)
    expect(mode(join(clone, 'sub', 'run.sh'))).toBe(0o770)
    expect(lstatSync(join(clone, 'link')).mode).toBe(linkBefore)
  })

  test('lockedDir: 3770 (setgid + sticky), not recursive; readOnlyDir: 2750', () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-own-'))
    const cfg = join(root, 'cfg')
    mkdirSync(join(cfg, 'pol'), { recursive: true })
    const own = linuxOwnership(mine(), DEV)
    own.lockedDir('casper', cfg)
    own.readOnlyDir('casper', join(cfg, 'pol'))
    expect(mode(cfg)).toBe(0o3770)
    expect(mode(join(cfg, 'pol'))).toBe(0o2750)
  })

  test('sharedReadOnly: dirs 2750, files 640, executables 750', () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-own-'))
    const dir = join(root, 'agent')
    mkdirSync(join(dir, 'bin'), { recursive: true })
    writeFileSync(join(dir, 'pkg.json'), '{}')
    writeFileSync(join(dir, 'bin', 'agent'), '#!/bin/sh\n')
    chmodSync(join(dir, 'pkg.json'), 0o666)
    chmodSync(join(dir, 'bin', 'agent'), 0o777)
    linuxOwnership(mine(), DEV).sharedReadOnly(dir)
    expect(mode(dir)).toBe(0o2750)
    expect(mode(join(dir, 'bin'))).toBe(0o2750)
    expect(mode(join(dir, 'pkg.json'))).toBe(0o640)
    expect(mode(join(dir, 'bin', 'agent'))).toBe(0o750)
  })

  // Spec 2026-12-09-synthesizer-any-agent: the synth user runs an installed agent but reads no MAGI data (not g-magi-all, which opens
  // the shared uploads); its run folders are g-synth (magi + synth).
  test('linuxOwnership needs the groups g-agents and g-synth too', () => {
    const gid = process.getgid!()
    const base: Array<[string, number]> = [['g-melchior', gid], ['g-balthasar', gid], ['g-casper', gid], ['g-magi-all', gid]]
    expect(() => linuxOwnership(new Map([...base, ['g-synth', gid]]), DEV)).toThrow(/g-agents/)
    expect(() => linuxOwnership(new Map([...base, ['g-agents', gid]]), DEV)).toThrow(/g-synth/)
  })

  test('agentsReadOnly: dirs 2750, files 640, executables 750, in the agents group; synthDir: 2770 over a fresh tree, in the synth group', () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-own-'))
    const dir = join(root, 'agent')
    mkdirSync(join(dir, 'bin'), { recursive: true })
    writeFileSync(join(dir, 'pkg.json'), '{}')
    writeFileSync(join(dir, 'bin', 'agent'), '#!/bin/sh\n')
    chmodSync(join(dir, 'pkg.json'), 0o666)
    chmodSync(join(dir, 'bin', 'agent'), 0o777)
    const set: string[] = []
    const own = linuxOwnership(mine(), { ...DEV, onSet: (p) => void set.push(p) })
    own.agentsReadOnly(dir)
    expect(mode(dir)).toBe(0o2750)
    expect(mode(join(dir, 'pkg.json'))).toBe(0o640)
    expect(mode(join(dir, 'bin', 'agent'))).toBe(0o750)
    const run = join(root, 'run')
    mkdirSync(join(run, 'work'), { recursive: true })
    own.synthDir(run)
    expect(mode(run)).toBe(0o2770)
    expect(mode(join(run, 'work'))).toBe(0o2770)
    expect(set).toContain(run)
  })

  test('noOwnership changes nothing', () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-own-'))
    chmodSync(root, 0o700)
    noOwnership.magusDir('melchior', root)
    noOwnership.lockedDir('melchior', root)
    noOwnership.readOnlyDir('melchior', root)
    noOwnership.sharedReadOnly(root)
    noOwnership.agentsReadOnly(root)
    noOwnership.synthDir(root)
    expect(mode(root)).toBe(0o700)
  })

  test('C1: a symlink at the path, or below it, is never followed by any Ownership method (the target keeps its group and mode)', () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-own-'))
    const secretDir = join(root, 'secret-dir')
    const secretFile = join(root, 'secret.key')
    mkdirSync(secretDir)
    writeFileSync(secretFile, 'k')
    chmodSync(secretDir, 0o700)
    chmodSync(secretFile, 0o600)
    const tree = join(root, 'tree')
    mkdirSync(join(tree, 'sub'), { recursive: true })
    symlinkSync(secretDir, join(tree, 'to-dir'))
    symlinkSync(secretFile, join(tree, 'sub', 'to-file'))
    symlinkSync(secretDir, join(root, 'link-dir'))
    symlinkSync(secretFile, join(root, 'link-file'))
    const own = linuxOwnership(mine(), DEV)
    for (const p of [join(root, 'link-dir'), join(root, 'link-file'), tree]) {
      own.magusDir('melchior', p)
      own.lockedDir('melchior', p)
      own.readOnlyDir('melchior', p)
      own.sharedReadOnly(p)
      own.agentsReadOnly(p)
      own.synthDir(p)
    }
    expect(mode(secretDir)).toBe(0o700)
    expect(mode(secretFile)).toBe(0o600)
  })

  test('C1: magusDir sets the children before the folder, so the folder opens to the Magus last', () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-own-'))
    const work = join(root, 'work')
    mkdirSync(join(work, 'cfg', 'deep'), { recursive: true })
    writeFileSync(join(work, 'cfg', 'f'), 'x')
    const order: string[] = []
    linuxOwnership(mine(), { ...DEV, onSet: (p) => void order.push(p) }).magusDir('melchior', work)
    expect(order).toEqual([join(work, 'cfg', 'deep'), join(work, 'cfg', 'f'), join(work, 'cfg'), work])
  })

  test('I1: a folder MAGI cannot read inside the tree is skipped, never fails the call', () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-own-'))
    const clone = join(root, 'wt')
    mkdirSync(join(clone, 'locked-by-magus', 'deep'), { recursive: true })
    writeFileSync(join(clone, 'a.txt'), 'a')
    chmodSync(join(clone, 'locked-by-magus'), 0o000)
    try {
      expect(() => linuxOwnership(mine(), DEV).magusDir('melchior', clone)).not.toThrow()
      expect(mode(join(clone, 'a.txt'))).toBe(0o660)
      expect(mode(clone)).toBe(0o2770)
    } finally {
      chmodSync(join(clone, 'locked-by-magus'), 0o700)
    }
  })

  // Linux only: the walk descends through each folder's descriptor (/proc/self/fd). macOS has no such path; there the dev fallback walks
  // by path, and Docker (Linux) is the only place linuxOwnership runs for real. Run on Linux: see task-4-report.md, Fix round 2.
  test.skipIf(!existsSync('/proc/self/fd'))(
    'C1: an intermediate folder swapped for a symlink during the walk does not redirect it (the target keeps its group and mode)',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'magi-own-'))
      const target = join(root, 'target')
      mkdirSync(join(target, 'deep'), { recursive: true })
      writeFileSync(join(target, 'master.key'), 'k')
      chmodSync(join(target, 'deep'), 0o700)
      chmodSync(join(target, 'master.key'), 0o600)
      chmodSync(target, 0o700)
      const work = join(root, 'work')
      mkdirSync(join(work, 'a', 'b'), { recursive: true })
      writeFileSync(join(work, 'a', 'f'), 'x')
      let swapped = false
      const onDir = (p: string) => {
        // Between opening `a` and listing it: `a` is renamed away and a link to the target stands at its name.
        if (p === join(work, 'a') && !swapped) {
          renameSync(p, join(root, 'a-moved'))
          symlinkSync(target, p)
          swapped = true
        }
      }
      linuxOwnership(mine(), { ...DEV, onDir }).magusDir('melchior', work)
      expect(swapped).toBe(true)
      expect(mode(target)).toBe(0o700)
      expect(mode(join(target, 'deep'))).toBe(0o700)
      expect(mode(join(target, 'master.key'))).toBe(0o600)
      // What MAGI opened is what it set: the real folder, now at its new name.
      expect(mode(join(root, 'a-moved', 'b'))).toBe(0o2770)
      expect(mode(join(root, 'a-moved', 'f'))).toBe(0o660)
    },
  )
})
