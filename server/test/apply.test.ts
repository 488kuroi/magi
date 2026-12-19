import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { directLauncher, gated } from '../src/agents/launch.js'
import { lockStore, snapshotFolder, storeOf } from '../src/runtime/folderStore.js'
import { noOwnership } from '../src/runtime/owner.js'
import { gitVersions } from '../src/runtime/versions.js'
import { folderStateOf, mirrorOf, prepareWorkspace } from '../src/runtime/workspace.js'

const gitIn = (gitDir: string, ...args: string[]) => execFileSync('git', [`--git-dir=${gitDir}`, ...args], { encoding: 'utf8' }).trim()

/** Every entry under `dir` (links not followed) with its content hash. */
function listing(dir: string, rel = ''): string[] {
  const out: string[] = []
  for (const n of readdirSync(join(dir, rel)).sort()) {
    const r = rel ? `${rel}/${n}` : n
    const p = join(dir, r)
    const st = lstatSync(p)
    if (st.isSymbolicLink()) out.push(`L ${r} -> ${readlinkSync(p)}`)
    else if (st.isDirectory()) out.push(`D ${r}`, ...listing(dir, r))
    else out.push(`F ${r} ${createHash('sha256').update(readFileSync(p)).digest('hex')}`)
  }
  return out
}

/**
 * A plain folder with a.txt, b.txt, keep.txt; a Conversation on it; casper modifies a.txt, deletes b.txt, adds new/d.txt, and that
 * version is published as magi/c1 in the store. `files`: more files in the folder before the Conversation.
 */
async function setup(files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'magi-apply-'))
  const folder = join(root, 'share', 'proj')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'a.txt'), 'a\n')
  writeFileSync(join(folder, 'b.txt'), 'b\n')
  writeFileSync(join(folder, 'keep.txt'), 'keep\n')
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, p)), { recursive: true })
    writeFileSync(join(folder, p), c)
  }
  const store = storeOf(root, 'p1')
  const ws = await prepareWorkspace(folder, root, 'c1', noOwnership, { store })
  const v = gitVersions(store, ws, 'c1', mirrorOf(root, 'c1'), gated(directLauncher), 'git', folder)
  const cwd = ws.casper.cwd
  writeFileSync(join(cwd, 'a.txt'), 'a merged\n')
  unlinkSync(join(cwd, 'b.txt'))
  mkdirSync(join(cwd, 'new'))
  writeFileSync(join(cwd, 'new', 'd.txt'), 'd\n')
  const sha = await v.snapshot('casper', 'merged')
  await v.publish(sha)
  /** Casper changes its clone again (`edit`), and that version is published: the Conversation's next merge, a child of the last. */
  const mergeAgain = async (edit: (cwd: string) => void) => {
    edit(cwd)
    const next = await v.snapshot('casper', 'merged again')
    await v.publish(next)
    return next
  }
  return { root, folder, store, v, sha, f: v.folder!, mergeAgain }
}

/** A child of `parent` in the store with `entries` added ([mode, path, content]) and `removed` paths gone, moved to magi/c1 as a publish would. */
function commitWith(store: string, parent: string, entries: Array<[string, string, string]>, removed: string[] = []): string {
  const env = { ...process.env, GIT_INDEX_FILE: join(mkdtempSync(join(tmpdir(), 'magi-apply-idx-')), 'index') }
  const g = (args: string[], input?: string) => execFileSync('git', [`--git-dir=${store}`, ...args], { encoding: 'utf8', env, input }).trim()
  g(['read-tree', parent])
  if (removed.length) g(['update-index', '--index-info'], removed.map((path) => `0 ${'0'.repeat(40)}\t${path}\n`).join(''))
  for (const [mode, path, content] of entries) g(['update-index', '--add', '--cacheinfo', `${mode},${g(['hash-object', '-w', '--stdin'], content)},${path}`])
  const sha = g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', g(['write-tree']), '-p', parent, '-m', 'odd names'])
  g(['update-ref', 'refs/heads/magi/c1', sha])
  return sha
}

describe('Apply to folder (S-07 rulings 10-13)', () => {
  test('clean apply', async () => {
    const { folder, store, sha, f } = await setup()
    // An unrelated user edit since the Conversation began.
    writeFileSync(join(folder, 'keep.txt'), 'keep, edited by the user\n')
    const before = await f.changes()
    expect(before).toEqual({ sha, changes: [{ path: 'a.txt', status: 'M' }, { path: 'b.txt', status: 'D' }, { path: 'new/d.txt', status: 'A' }], applied: false })
    expect(await f.apply(sha)).toEqual({ ok: true, written: 3 })
    expect(readFileSync(join(folder, 'a.txt'), 'utf8')).toBe('a merged\n')
    expect(existsSync(join(folder, 'b.txt'))).toBe(false)
    expect(readFileSync(join(folder, 'new', 'd.txt'), 'utf8')).toBe('d\n')
    expect(readFileSync(join(folder, 'keep.txt'), 'utf8')).toBe('keep, edited by the user\n')
    expect(existsSync(join(folder, '.git'))).toBe(false)
    expect((await f.changes()).applied).toBe(true)
    expect(gitIn(store, 'rev-parse', 'refs/magi/applied/c1')).toBe(sha)
  })

  test('user edit on a merged path refuses', async () => {
    const { folder, sha, f } = await setup()
    writeFileSync(join(folder, 'a.txt'), 'the user changed a\n')
    const before = listing(folder)
    const r = await f.apply(sha)
    expect(r.ok).toBe(false)
    expect(r.ok ? [] : r.conflicts).toEqual([{ path: 'a.txt', why: 'you changed it since this Conversation began' }])
    expect(listing(folder)).toEqual(before)
    // A user who deleted a file the merge changes has edited it too.
    unlinkSync(join(folder, 'a.txt'))
    const r2 = await f.apply(sha)
    expect(r2.ok ? [] : r2.conflicts).toEqual([{ path: 'a.txt', why: 'you changed it since this Conversation began' }])
    expect((await f.changes()).applied).toBe(false)
  })

  test('P19: a path the user deleted that the merge also deletes is not a conflict', async () => {
    const { folder, sha, f } = await setup()
    unlinkSync(join(folder, 'b.txt'))
    expect(await f.apply(sha)).toEqual({ ok: true, written: 3 })
    expect(existsSync(join(folder, 'b.txt'))).toBe(false)
    expect(readFileSync(join(folder, 'a.txt'), 'utf8')).toBe('a merged\n')
  })

  test('P20: an ignored or credential file in the folder, not in the base, is never overwritten', async () => {
    const { folder, store, sha, f } = await setup({ '.gitignore': '.env\ncache\n', '.env': 'TOKEN=mine\n', cache: 'ignored file\n' })
    const merged = commitWith(store, sha, [
      ['100644', '.env', 'TOKEN=from a Magus\n'],
      ['100644', 'cache/x.txt', 'x\n'],
    ])
    const before = listing(folder)
    const r = await f.apply(merged)
    expect(r.ok ? [] : r.conflicts).toEqual(
      expect.arrayContaining([
        { path: '.env', why: 'a file is already there' },
        { path: 'cache', why: 'a file is already there' },
      ]),
    )
    expect(listing(folder)).toEqual(before)
    expect(readFileSync(join(folder, '.env'), 'utf8')).toBe('TOKEN=mine\n')
  })

  test('P18: the folder state is read from the store and the mirror, with no Versions (no open Conversation)', async () => {
    const { root, store, sha, f } = await setup()
    expect(await folderStateOf(root, 'c1', store)).toEqual(await f.changes())
    expect((await folderStateOf(root, 'c1', store))?.sha).toBe(sha)
    expect(await folderStateOf(root, 'never-opened', store)).toBeNull()
  })

  test('unknown file at an added path refuses', async () => {
    const { folder, sha, f } = await setup()
    mkdirSync(join(folder, 'new'))
    writeFileSync(join(folder, 'new', 'd.txt'), 'the user made this\n')
    const before = listing(folder)
    const r = await f.apply(sha)
    expect(r.ok ? [] : r.conflicts).toEqual([{ path: 'new/d.txt', why: 'a file is already there' }])
    expect(listing(folder)).toEqual(before)
  })

  test('stale sha refuses', async () => {
    const { folder, sha, f } = await setup()
    const before = listing(folder)
    const other = sha.replace(/^./, (c) => (c === 'a' ? 'b' : 'a'))
    const r = await f.apply(other)
    expect(r).toEqual({ ok: false, conflicts: [], stale: true })
    expect(listing(folder)).toEqual(before)
  })

  test('second apply is a no-op', async () => {
    const { folder, sha, f } = await setup()
    expect((await f.apply(sha)).ok).toBe(true)
    // The user edits an applied file afterwards: a repeated click neither refuses nor rewrites.
    writeFileSync(join(folder, 'a.txt'), 'edited after apply\n')
    expect(await f.apply(sha)).toEqual({ ok: true, written: 0 })
    expect(readFileSync(join(folder, 'a.txt'), 'utf8')).toBe('edited after apply\n')
  })

  test('symlink, case clash, Windows name refuse', async () => {
    const { folder, store, sha, f } = await setup()
    // Written into the merged commit with git's plumbing: a case-insensitive test disk (macOS) could not hold A.TXT beside a.txt.
    const merged = commitWith(store, sha, [
      ['120000', 'link', 'a.txt'],
      ['100644', 'A.TXT', 'clash\n'],
      ['100644', 'aux.txt', 'x\n'],
      ['100644', 'what?.txt', 'x\n'],
      ['100644', 'trail.', 'x\n'],
    ])
    const before = listing(folder)
    const r = await f.apply(merged)
    expect(r.ok).toBe(false)
    const conflicts = r.ok ? [] : r.conflicts
    expect(conflicts).toEqual(
      expect.arrayContaining([
        { path: 'link', why: 'symlink' },
        { path: 'A.TXT', why: 'two names that differ only by case' },
        { path: 'aux.txt', why: 'name not valid on Windows' },
        { path: 'what?.txt', why: 'name not valid on Windows' },
        { path: 'trail.', why: 'name not valid on Windows' },
      ]),
    )
    expect(listing(folder)).toEqual(before)
  })

  test('C1+C2: apply, merge again, apply: the second Apply writes only the new changes, with a second backup', async () => {
    const { folder, store, f, sha, mergeAgain } = await setup()
    expect(await f.apply(sha)).toEqual({ ok: true, written: 3 })
    const sha2 = await mergeAgain((cwd) => {
      writeFileSync(join(cwd, 'new', 'e.txt'), 'e\n')
      writeFileSync(join(cwd, 'a.txt'), 'a merged twice\n')
    })
    // The card lists what is still to apply, not every change since the Conversation began.
    expect(await f.changes()).toEqual({ sha: sha2, changes: [{ path: 'a.txt', status: 'M' }, { path: 'new/e.txt', status: 'A' }], applied: false })
    expect(await f.apply(sha2)).toEqual({ ok: true, written: 2 })
    expect(readFileSync(join(folder, 'a.txt'), 'utf8')).toBe('a merged twice\n')
    expect(readFileSync(join(folder, 'new', 'e.txt'), 'utf8')).toBe('e\n')
    expect(readFileSync(join(folder, 'new', 'd.txt'), 'utf8')).toBe('d\n')
    // Once applied, the card names what that Apply wrote.
    expect(await f.changes()).toEqual({ sha: sha2, changes: [{ path: 'a.txt', status: 'M' }, { path: 'new/e.txt', status: 'A' }], applied: true })
    expect(gitIn(store, 'for-each-ref', '--format=%(refname)', 'refs/magi/before-apply/').split('\n')).toEqual(['refs/magi/before-apply/c1/1', 'refs/magi/before-apply/c1/2'])
    expect(gitIn(store, 'show', 'refs/magi/before-apply/c1/2:a.txt')).toBe('a merged')
    // A third merge and Apply: the count goes on.
    const sha3 = await mergeAgain((cwd) => writeFileSync(join(cwd, 'third.txt'), '3\n'))
    expect(await f.apply(sha3)).toEqual({ ok: true, written: 1 })
    expect(gitIn(store, 'for-each-ref', '--format=%(refname)', 'refs/magi/before-apply/').split('\n')).toHaveLength(3)
  })

  test('C1: a user edit made after the first Apply is still refused by the next one', async () => {
    const { folder, f, sha, mergeAgain } = await setup()
    expect((await f.apply(sha)).ok).toBe(true)
    writeFileSync(join(folder, 'a.txt'), 'the user, after the Apply\n')
    const sha2 = await mergeAgain((cwd) => writeFileSync(join(cwd, 'a.txt'), 'a merged twice\n'))
    const before = listing(folder)
    expect(await f.apply(sha2)).toEqual({ ok: false, conflicts: [{ path: 'a.txt', why: 'you changed it since the last Apply' }] })
    expect(listing(folder)).toEqual(before)
  })

  test('m1: a modified file keeps the executable bit the user gave it', async () => {
    const { folder, f, sha } = await setup()
    chmodSync(join(folder, 'a.txt'), 0o755)
    chmodSync(join(folder, 'keep.txt'), 0o755)
    expect(await f.apply(sha)).toEqual({ ok: true, written: 3 })
    expect(readFileSync(join(folder, 'a.txt'), 'utf8')).toBe('a merged\n')
    expect(statSync(join(folder, 'a.txt')).mode & 0o111).toBe(0o111)
    expect(statSync(join(folder, 'keep.txt')).mode & 0o111).toBe(0o111)
    expect(statSync(join(folder, 'new', 'd.txt')).mode & 0o111).toBe(0)
  })

  test('m2: a file the merge turns into a folder, and a folder it turns into a file, apply', async () => {
    const { folder, store, sha, f } = await setup({ 'dir/one.txt': '1\n', 'dir/two.txt': '2\n' })
    const merged = commitWith(store, sha, [['100644', 'keep.txt/inner.txt', 'inner\n'], ['100644', 'dir', 'now a file\n']], ['keep.txt', 'dir/one.txt', 'dir/two.txt'])
    expect(await f.apply(merged)).toEqual({ ok: true, written: 8 })
    expect(readFileSync(join(folder, 'keep.txt', 'inner.txt'), 'utf8')).toBe('inner\n')
    expect(readFileSync(join(folder, 'dir'), 'utf8')).toBe('now a file\n')
  })

  test('m2: a folder the merge turns into a file still refuses when it holds a file of the user', async () => {
    const { folder, store, sha, f } = await setup({ '.gitignore': 'dir/local.txt\n', 'dir/one.txt': '1\n', 'dir/local.txt': 'mine\n' })
    const merged = commitWith(store, sha, [['100644', 'dir', 'now a file\n']], ['dir/one.txt'])
    const before = listing(folder)
    const r = await f.apply(merged)
    expect(r.ok ? [] : r.conflicts).toEqual([{ path: 'dir', why: 'a file is already there' }])
    expect(listing(folder)).toEqual(before)
  })

  test('m2: a case-only rename applies (on a case-insensitive disk too)', async () => {
    const { folder, store, sha, f } = await setup({ 'Foo.txt': 'foo\n' })
    const merged = commitWith(store, sha, [['100644', 'foo.txt', 'foo\n']], ['Foo.txt'])
    expect(await f.apply(merged)).toEqual({ ok: true, written: 5 })
    expect(readdirSync(folder)).toContain('foo.txt')
    expect(readdirSync(folder)).not.toContain('Foo.txt')
    expect(readFileSync(join(folder, 'foo.txt'), 'utf8')).toBe('foo\n')
  })

  test('m5: a merged path with a .git look-alike segment refuses', async () => {
    const { folder, store, sha, f } = await setup()
    // Built with mktree: update-index refuses such names itself.
    const g = (args: string[], input?: string) => execFileSync('git', [`--git-dir=${store}`, ...args], { encoding: 'utf8', input }).trim()
    const blob = g(['hash-object', '-w', '--stdin'], '[core]\n')
    const tree = (entries: string[]) => g(['mktree'], entries.join('\n') + '\n')
    const look = (name: string) => `040000 tree ${tree([`040000 tree ${tree([`100644 blob ${blob}\tconfig`])}\t${name}`])}\tsub-${name.replace(/[^a-z0-9]/gi, '_')}`
    const root = tree([...g(['ls-tree', sha]).split('\n'), look('.GIT'), look('git~1'), look('.git‌')])
    const merged = g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', root, '-p', sha, '-m', 'look-alikes'])
    g(['update-ref', 'refs/heads/magi/c1', merged])
    const before = listing(folder)
    const r = await f.apply(merged)
    expect(r.ok).toBe(false)
    const named = (r.ok ? [] : r.conflicts).filter((c) => c.why === 'a name git reserves (.git)').map((c) => c.path)
    expect(named).toEqual(expect.arrayContaining(['sub-_GIT/.GIT/config', 'sub-git_1/git~1/config', 'sub-_git_/.git‌/config']))
    expect(listing(folder)).toEqual(before)
  })

  test('m3: a new Conversation gets only its base: no backup, no other Conversation\'s merge, in its mirror or the clones', async () => {
    const { root, folder, store, f, sha } = await setup()
    writeFileSync(join(folder, 'keep.txt'), 'only in the backup\n')
    expect((await f.apply(sha)).ok).toBe(true)
    const backup = gitIn(store, 'rev-parse', 'refs/magi/before-apply/c1/1')
    writeFileSync(join(folder, 'keep.txt'), 'keep at c2\n')
    const ws2 = await prepareWorkspace(folder, root, 'c2', noOwnership, { store })
    const has = (repo: string, obj: string) => {
      try {
        execFileSync('git', [`--git-dir=${repo}`, 'cat-file', '-e', obj], { stdio: 'ignore' })
        return true
      } catch {
        return false
      }
    }
    for (const repo of [mirrorOf(root, 'c2'), join(ws2.casper.cwd, '.git')]) {
      expect(has(repo, sha)).toBe(false)
      expect(has(repo, backup)).toBe(false)
      expect(has(repo, `${backup}:keep.txt`)).toBe(false)
      expect(gitIn(repo, 'for-each-ref', '--format=%(refname)', 'refs/magi/', 'refs/heads/magi/')).toBe('')
    }
    expect(gitIn(mirrorOf(root, 'c2'), 'show', 'HEAD:keep.txt')).toBe('keep at c2')
  })

  test('m4: a snapshot and an Apply wait for the store\'s lock', async () => {
    const { folder, store, f, sha } = await setup()
    let release!: () => void
    const held = lockStore(store, () => new Promise<void>((r) => (release = r)))
    const order: string[] = []
    const snap = snapshotFolder({ folder, store }).then(() => void order.push('snapshot'))
    const applied = f.apply(sha).then(() => void order.push('apply'))
    await new Promise((r) => setTimeout(r, 400))
    expect(order).toEqual([])
    order.push('released')
    release()
    await Promise.all([held, snap, applied])
    expect(order[0]).toBe('released')
    expect(order.sort()).toEqual(['apply', 'released', 'snapshot'])
  })

  test('backup ref', async () => {
    const { folder, store, sha, f } = await setup()
    writeFileSync(join(folder, 'keep.txt'), 'keep, edited by the user\n')
    expect((await f.apply(sha)).ok).toBe(true)
    const refs = gitIn(store, 'for-each-ref', '--format=%(refname)', 'refs/magi/before-apply/').split('\n')
    expect(refs).toEqual(['refs/magi/before-apply/c1/1'])
    expect(gitIn(store, 'show', 'refs/magi/before-apply/c1/1:keep.txt')).toBe('keep, edited by the user')
    expect(gitIn(store, 'show', 'refs/magi/before-apply/c1/1:a.txt')).toBe('a')
    expect(gitIn(store, 'show', 'refs/magi/before-apply/c1/1:b.txt')).toBe('b')
    // The backup never moves the folder's own snapshot branch.
    expect(gitIn(store, 'rev-parse', 'refs/heads/folder')).toBe(gitIn(mirrorOf(join(store, '..', '..'), 'c1'), 'rev-parse', 'HEAD'))
  })
})
