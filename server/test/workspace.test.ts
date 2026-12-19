import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { linuxOwnership, noOwnership, type Ownership } from '../src/runtime/owner.js'
import { gated, directLauncher } from '../src/agents/launch.js'
import { CLEAR_TIMEOUT_MS, folderNoticeOf, inboxOf, magusTranscriptRemover, mirrorOf, prepareWorkspace, removeTranscript, removeTree, removeWorkspace, sourceOf } from '../src/runtime/workspace.js'
import { storeOf } from '../src/runtime/folderStore.js'

const gitOut = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

/** Every regular file under `dir` (no link followed). */
function filesUnder(dir: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...filesUnder(p))
    else if (e.isFile()) out.push(p)
  }
  return out
}

describe('prepareWorkspace', () => {
  test('creates the sample repo and one worktree plus config dir per Magus, idempotently', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-ws-'))
    const project = join(root, 'projects', 'sample')
    const ws = await prepareWorkspace(project, root, 'conv1', noOwnership)
    expect(ws.casper.cwd).toBe(join(root, 'work', 'conv1', 'wt-casper'))
    expect(ws.casper.configDir).toBe(join(root, 'work', 'conv1', 'cfg-casper'))
    expect(readFileSync(join(ws.melchior.cwd, 'add.js'), 'utf8')).toContain('a - b')
    expect(existsSync(ws.balthasar.configDir)).toBe(true)
    const branch = execFileSync('git', ['-C', ws.casper.cwd, 'branch', '--show-current'], { encoding: 'utf8' }).trim()
    expect(branch).toBe('magus/casper-conv1')
    const again = await prepareWorkspace(project, root, 'conv1', noOwnership)
    expect(again).toEqual(ws)
  })

  test('a second conversation gets its own worktrees from the same project', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-ws-'))
    const project = join(root, 'projects', 'sample')
    const a = await prepareWorkspace(project, root, 'c1', noOwnership)
    const b = await prepareWorkspace(project, root, 'c2', noOwnership)
    expect(a.casper.cwd).not.toBe(b.casper.cwd)
    expect(existsSync(join(b.casper.cwd, 'add.test.js'))).toBe(true)
  })

  test('each Magus config dir is created empty; the native files come from agents/files.ts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-ws-'))
    const ws = await prepareWorkspace(join(root, 'projects', 'sample'), root, 'c1', noOwnership)
    for (const id of ['melchior', 'balthasar', 'casper'] as const) {
      expect(readdirSync(ws[id].configDir)).toEqual([])
    }
  })

  test('prepareWorkspace calls own.magusDir per clone and own.lockedDir per config dir; the Conversation folder is traverse-only (711)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-ws-'))
    const calls: string[] = []
    const own: Ownership = {
      magusDir: (id, p) => void calls.push(`magusDir ${id} ${p}`),
      lockedDir: (id, p) => void calls.push(`lockedDir ${id} ${p}`),
      readOnlyDir: (id, p) => void calls.push(`readOnlyDir ${id} ${p}`),
      sharedReadOnly: (p) => void calls.push(`sharedReadOnly ${p}`),
    }
    const ws = await prepareWorkspace(join(root, 'projects', 'sample'), root, 'c1', own)
    for (const id of ['melchior', 'balthasar', 'casper'] as const) {
      expect(calls).toContain(`magusDir ${id} ${ws[id].cwd}`)
      expect(calls).toContain(`lockedDir ${id} ${ws[id].configDir}`)
    }
    expect(calls.filter((c) => c.startsWith('magusDir'))).toHaveLength(3)
    expect(statSync(join(root, 'work', 'c1')).mode & 0o777).toBe(0o711)
  })

  test('each Magus gets its inbox for outside files, read-only for it (own.readOnlyDir)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-ws-'))
    const calls: string[] = []
    const own: Ownership = { magusDir: () => {}, lockedDir: () => {}, readOnlyDir: (id, p) => void calls.push(`${id} ${p}`), sharedReadOnly: () => {} }
    await prepareWorkspace(join(root, 'projects', 'sample'), root, 'c1', own)
    for (const id of ['melchior', 'balthasar', 'casper'] as const) {
      expect(inboxOf(root, 'c1', id)).toBe(join(root, 'work', 'c1', `inbox-${id}`))
      expect(existsSync(inboxOf(root, 'c1', id))).toBe(true)
      expect(calls).toContain(`${id} ${inboxOf(root, 'c1', id)}`)
    }
  })

  test('I1: the clone is handed to its Magus once, at creation; a later open never walks it (a Magus-owned 700 folder inside cannot block the Conversation)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-ws-'))
    const project = join(root, 'projects', 'sample')
    const calls: string[] = []
    const own: Ownership = {
      magusDir: (id, p) => void calls.push(`magusDir ${id} ${p}`),
      lockedDir: () => {},
      readOnlyDir: () => {},
      sharedReadOnly: () => {},
    }
    const ws = await prepareWorkspace(project, root, 'c1', own)
    expect(calls).toHaveLength(3)
    // What a Magus may leave in its clone: a folder MAGI cannot read.
    mkdirSync(join(ws.melchior.cwd, 'private', 'deep'), { recursive: true })
    chmodSync(join(ws.melchior.cwd, 'private'), 0o000)
    try {
      calls.length = 0
      const gids = new Map(['g-melchior', 'g-balthasar', 'g-casper', 'g-magi-all', 'g-agents', 'g-synth'].map((g) => [g, process.getgid!()]))
      await expect(prepareWorkspace(project, root, 'c1', linuxOwnership(gids, { devPathWalk: true }))).resolves.toEqual(ws)
      expect(await prepareWorkspace(project, root, 'c1', own)).toEqual(ws)
      expect(calls).toEqual([])
    } finally {
      chmodSync(join(ws.melchior.cwd, 'private'), 0o700)
    }
  })

  test('clones are independent: no shared .git, no worktree', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-ws-'))
    const project = join(root, 'projects', 'sample')
    const ws = await prepareWorkspace(project, root, 'c1', noOwnership)
    const mirror = mirrorOf(root, 'c1')
    expect(mirror).toBe(join(root, 'work', 'c1', 'mirror'))
    // MAGI's own copy: a bare clone of the Project, only MAGI's.
    expect(gitOut(mirror, 'rev-parse', '--is-bare-repository')).toBe('true')
    expect(statSync(mirror).mode & 0o777).toBe(0o700)
    // The Project has no worktree and no Magus branch: the clones are not made from it.
    expect(gitOut(project, 'worktree', 'list').split('\n')).toHaveLength(1)
    expect(gitOut(project, 'branch', '--list', 'magus/*')).toBe('')
    for (const id of ['melchior', 'balthasar', 'casper'] as const) {
      const dotGit = join(ws[id].cwd, '.git')
      // Its own repository (a folder, not a worktree's `.git` file pointing elsewhere), on its own branch, with no remote.
      expect(statSync(dotGit).isDirectory()).toBe(true)
      expect(existsSync(join(dotGit, 'commondir'))).toBe(false)
      expect(gitOut(ws[id].cwd, 'branch', '--show-current')).toBe(`magus/${id}-c1`)
      expect(gitOut(ws[id].cwd, 'remote')).toBe('')
      // No object file shared with the mirror or another clone (a hardlink would carry one Magus's group to the others).
      for (const f of filesUnder(join(dotGit, 'objects'))) expect(statSync(f).nlink).toBe(1)
    }
    // The hand-over folders: one in, one out per Magus.
    for (const id of ['melchior', 'balthasar', 'casper'] as const) {
      expect(existsSync(join(root, 'work', 'c1', `in-${id}`))).toBe(true)
      expect(existsSync(join(root, 'work', 'c1', `out-${id}`))).toBe(true)
    }
  })

  test('hand-over folders: the outbox is locked for its Magus (it adds, never replaces), the inbox read-only for it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-ws-'))
    const calls: string[] = []
    const own: Ownership = {
      magusDir: () => {},
      lockedDir: (id, p) => void calls.push(`lockedDir ${id} ${p}`),
      readOnlyDir: (id, p) => void calls.push(`readOnlyDir ${id} ${p}`),
      sharedReadOnly: () => {},
    }
    await prepareWorkspace(join(root, 'projects', 'sample'), root, 'c1', own)
    for (const id of ['melchior', 'balthasar', 'casper'] as const) {
      expect(calls).toContain(`lockedDir ${id} ${join(root, 'work', 'c1', `out-${id}`)}`)
      expect(calls).toContain(`readOnlyDir ${id} ${join(root, 'work', 'c1', `in-${id}`)}`)
    }
  })
})

describe('plain-folder Projects (S-07)', () => {
  test('plain folder Conversation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-ws-'))
    const folder = join(root, 'share', 'proj')
    mkdirSync(join(folder, 'src'), { recursive: true })
    writeFileSync(join(folder, 'README.md'), '# plain\n')
    writeFileSync(join(folder, 'src', 'a.js'), 'export const a = 1\n')
    writeFileSync(join(folder, '.env'), 'TOKEN=secret\n')
    const store = storeOf(root, 'p1')
    const ws = await prepareWorkspace(folder, root, 'c1', noOwnership, { store })
    // The user's folder never gets a .git; the store is MAGI's, under the data dir.
    expect(existsSync(join(folder, '.git'))).toBe(false)
    expect(store.startsWith(join(root, 'store'))).toBe(true)
    expect(statSync(store).mode & 0o777).toBe(0o700)
    const snapTree = execFileSync('git', [`--git-dir=${store}`, 'rev-parse', 'refs/heads/folder^{tree}'], { encoding: 'utf8' }).trim()
    expect(gitOut(mirrorOf(root, 'c1'), 'rev-parse', 'HEAD^{tree}')).toBe(snapTree)
    for (const id of ['melchior', 'balthasar', 'casper'] as const) {
      expect(readFileSync(join(ws[id].cwd, 'README.md'), 'utf8')).toBe('# plain\n')
      expect(readFileSync(join(ws[id].cwd, 'src', 'a.js'), 'utf8')).toBe('export const a = 1\n')
      expect(existsSync(join(ws[id].cwd, '.env'))).toBe(false)
      expect(gitOut(ws[id].cwd, 'branch', '--show-current')).toBe(`magus/${id}-c1`)
    }
    expect(readFileSync(join(root, 'work', 'c1', 'source'), 'utf8').trim()).toBe('folder')
    expect(sourceOf(root, 'c1')).toBe('folder')
    expect(folderNoticeOf(root, 'c1')).toEqual({ credentials: ['.env'], nested: [] })
    // A later open keeps the Conversation's base: no new snapshot, same clones.
    writeFileSync(join(folder, 'later.txt'), 'later\n')
    expect(await prepareWorkspace(folder, root, 'c1', noOwnership, { store })).toEqual(ws)
    expect(execFileSync('git', [`--git-dir=${store}`, 'rev-parse', 'refs/heads/folder^{tree}'], { encoding: 'utf8' }).trim()).toBe(snapTree)
    // A new Conversation takes a fresh snapshot.
    const ws2 = await prepareWorkspace(folder, root, 'c2', noOwnership, { store })
    expect(readFileSync(join(ws2.casper.cwd, 'later.txt'), 'utf8')).toBe('later\n')
    expect(existsSync(join(folder, '.git'))).toBe(false)
  })

  test('a git Project writes source git and no store; an old Conversation without a source file is git', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-ws-'))
    const store = storeOf(root, 'p1')
    await prepareWorkspace(join(root, 'projects', 'sample'), root, 'c1', noOwnership, { store })
    expect(sourceOf(root, 'c1')).toBe('git')
    expect(existsSync(store)).toBe(false)
    expect(folderNoticeOf(root, 'c1')).toBeNull()
    expect(sourceOf(root, 'never-opened')).toBe('git')
  })

  test('a plain folder over the size cap does not start the Conversation and leaves no mirror', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-ws-'))
    const folder = join(root, 'share', 'proj')
    mkdirSync(join(folder, 'media'), { recursive: true })
    writeFileSync(join(folder, 'media', 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 1))
    await expect(prepareWorkspace(folder, root, 'c1', noOwnership, { store: storeOf(root, 'p1'), limits: { maxBytes: 1024 * 1024 } })).rejects.toThrow(/media\//)
    expect(existsSync(mirrorOf(root, 'c1'))).toBe(false)
    expect(existsSync(join(root, 'work', 'c1', 'source'))).toBe(false)
  })
})

describe('removing a Conversation\'s work folder (Task 10 review I1)', () => {
  test('the walk never follows a link: a link to an outside folder or file inside the tree is removed, its target survives', () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-rm-'))
    const outside = join(root, 'outside')
    mkdirSync(join(outside, 'deep'), { recursive: true })
    writeFileSync(join(outside, 'deep', 'keep.txt'), 'keep')
    writeFileSync(join(root, 'keep-file.txt'), 'keep')
    const tree = join(root, 'work', 'c1')
    mkdirSync(join(tree, 'wt-melchior', 'a', 'b'), { recursive: true })
    writeFileSync(join(tree, 'wt-melchior', 'a', 'b', 'f.txt'), 'x')
    symlinkSync(outside, join(tree, 'wt-melchior', 'a', 'to-dir'))
    symlinkSync(join(root, 'keep-file.txt'), join(tree, 'wt-melchior', 'to-file'))
    symlinkSync(join(outside, 'deep'), join(tree, 'link-top'))
    expect(removeTree(tree)).toEqual([])
    expect(existsSync(tree)).toBe(false)
    expect(readFileSync(join(outside, 'deep', 'keep.txt'), 'utf8')).toBe('keep')
    expect(readFileSync(join(root, 'keep-file.txt'), 'utf8')).toBe('keep')
  })

  test('each Magus first clears its own folders as itself, then MAGI removes the rest; what stays is reported, never looped on', async () => {
    const data = mkdtempSync(join(tmpdir(), 'magi-rmw-'))
    const base = join(data, 'work', 'c2')
    for (const n of ['mirror', 'wt-melchior', 'cfg-melchior', 'out-casper', 'inbox-casper']) mkdirSync(join(base, n), { recursive: true })
    // A folder MAGI cannot enter (a Magus locked it with its own group, 700): here, mode 000 for MAGI's own user.
    const locked = join(base, 'wt-melchior', 'locked')
    mkdirSync(locked)
    writeFileSync(join(locked, 'secret.txt'), 'x')
    chmodSync(locked, 0o000)
    const calls: Array<[string, string[]]> = []
    // A Magus that clears nothing: the delete fails, names what is left, and asks each Magus twice at most.
    await expect(removeWorkspace(data, 'c2', async (id, paths) => void calls.push([id, paths]))).rejects.toThrow(/could not be removed.*locked/)
    // S-64: the failure says the Conversation is half gone, so the user deletes it again.
    await expect(removeWorkspace(data, 'c2', async () => {})).rejects.toThrow(/the Conversation is partly removed: delete it again$/)
    // Round 2 asks only the Magus whose folder is still there (casper's out- folder went in round 1).
    expect(calls.map(([id]) => id)).toEqual(['melchior', 'casper', 'melchior'])
    expect(calls[0]![1]).toEqual([join(base, 'wt-melchior'), join(base, 'cfg-melchior')])
    expect(calls[1]![1]).toEqual([join(base, 'out-casper')])
    // MAGI removed everything it could: only the locked folder's path is left.
    expect(existsSync(join(base, 'mirror'))).toBe(false)
    expect(existsSync(join(base, 'inbox-casper'))).toBe(false)
    // The Magus clears its own folder (as itself it can: it owns it): the delete succeeds.
    await removeWorkspace(data, 'c2', async (id, paths) => {
      for (const p of paths) if (existsSync(join(p, 'locked'))) {
        chmodSync(join(p, 'locked'), 0o700)
        removeTree(join(p, 'locked'))
      }
    })
    expect(existsSync(base)).toBe(false)
  })

  test('S-65: the clear of a Magus\'s folders may take ten minutes (a big clone with node_modules), not two', () => {
    expect(CLEAR_TIMEOUT_MS).toBe(600_000)
  })

  const transcripts = () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-tr-'))
    const cfg = join(root, 'work', 'c1', 'cfg-melchior')
    mkdirSync(join(cfg, 'projects', '-w-wt-melchior'), { recursive: true })
    writeFileSync(join(cfg, 'projects', '-w-wt-melchior', 'sess-1.jsonl'), 'forgotten text')
    writeFileSync(join(cfg, 'projects', '-w-wt-melchior', 'sess-2.jsonl'), 'another session')
    mkdirSync(join(cfg, 'sessions', '2026', '12', '04'), { recursive: true })
    writeFileSync(join(cfg, 'sessions', '2026', '12', '04', 'rollout-2026-12-04-sess-1.jsonl'), 'forgotten text')
    // A link a Magus planted, named after the session, leading out of its folder: removed as a link, its target kept.
    writeFileSync(join(root, 'keep-sess-1.txt'), 'keep')
    symlinkSync(join(root, 'keep-sess-1.txt'), join(cfg, 'link-sess-1'))
    return { root, cfg }
  }

  test('S-63: a private delete removes that session\'s transcript files from the Magus\'s config folder, never following a link', async () => {
    const { root, cfg } = transcripts()
    removeTranscript(cfg, 'sess-1')
    expect(existsSync(join(cfg, 'projects', '-w-wt-melchior', 'sess-1.jsonl'))).toBe(false)
    expect(existsSync(join(cfg, 'sessions', '2026', '12', '04', 'rollout-2026-12-04-sess-1.jsonl'))).toBe(false)
    expect(readFileSync(join(cfg, 'projects', '-w-wt-melchior', 'sess-2.jsonl'), 'utf8')).toBe('another session')
    expect(existsSync(join(cfg, 'link-sess-1'))).toBe(false)
    expect(readFileSync(join(root, 'keep-sess-1.txt'), 'utf8')).toBe('keep')
    // A session id that is not a plain name is refused, never used as a pattern.
    expect(() => removeTranscript(cfg, '*')).toThrow(/not a session id/)
    expect(() => removeTranscript(cfg, '../x')).toThrow(/not a session id/)
  })

  test('S-63: in the container the same removal runs as the Magus, through its launcher', async () => {
    const { root, cfg } = transcripts()
    const as: string[] = []
    const inner = { ...directLauncher, wrap: (who: Parameters<typeof directLauncher.wrap>[0], s: Parameters<typeof directLauncher.wrap>[1]) => (as.push(String(who)), s) }
    await magusTranscriptRemover(gated(inner), 'git')('melchior', cfg, 'sess-1')
    expect(as).toEqual(['melchior'])
    expect(existsSync(join(cfg, 'projects', '-w-wt-melchior', 'sess-1.jsonl'))).toBe(false)
    expect(existsSync(join(cfg, 'sessions', '2026', '12', '04', 'rollout-2026-12-04-sess-1.jsonl'))).toBe(false)
    expect(existsSync(join(cfg, 'projects', '-w-wt-melchior', 'sess-2.jsonl'))).toBe(true)
    expect(readFileSync(join(root, 'keep-sess-1.txt'), 'utf8')).toBe('keep')
    await expect(magusTranscriptRemover(gated(inner), 'git')('melchior', cfg, '-delete')).rejects.toThrow(/not a session id/)
  })

  test('I-2: a folder named after the session goes whole, though its files are not, as the Magus and by MAGI alike', async () => {
    for (const remove of [
      async (cfg: string) => removeTranscript(cfg, 'sess-1'),
      async (cfg: string) => magusTranscriptRemover(gated(directLauncher), 'git')('melchior', cfg, 'sess-1'),
    ]) {
      const { root, cfg } = transcripts()
      mkdirSync(join(cfg, 'file-history', 'sess-1', 'deep'), { recursive: true })
      writeFileSync(join(cfg, 'file-history', 'sess-1', 'deep', 'a1b2c3'), 'old text')
      mkdirSync(join(cfg, 'projects', '-w-wt-melchior', 'sess-1', 'subagents'), { recursive: true })
      writeFileSync(join(cfg, 'projects', '-w-wt-melchior', 'sess-1', 'subagents', 'agent-x.jsonl'), 'old text')
      // A link to a folder, named after the session: the link goes, the folder it leads to stays.
      mkdirSync(join(root, 'keepdir'))
      writeFileSync(join(root, 'keepdir', 'f'), 'keep')
      symlinkSync(join(root, 'keepdir'), join(cfg, 'dirlink-sess-1'))
      await remove(cfg)
      expect(existsSync(join(cfg, 'file-history', 'sess-1'))).toBe(false)
      expect(existsSync(join(cfg, 'projects', '-w-wt-melchior', 'sess-1'))).toBe(false)
      expect(existsSync(join(cfg, 'projects', '-w-wt-melchior', 'sess-1.jsonl'))).toBe(false)
      expect(existsSync(join(cfg, 'file-history'))).toBe(true)
      expect(readFileSync(join(cfg, 'projects', '-w-wt-melchior', 'sess-2.jsonl'), 'utf8')).toBe('another session')
      expect(existsSync(join(cfg, 'dirlink-sess-1'))).toBe(false)
      expect(readFileSync(join(root, 'keepdir', 'f'), 'utf8')).toBe('keep')
      expect(readFileSync(join(root, 'keep-sess-1.txt'), 'utf8')).toBe('keep')
    }
  })
})
