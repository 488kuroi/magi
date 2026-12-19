import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { FolderTooLarge, projectKind, reachableKind, snapshotFolder, storeOf } from '../src/runtime/folderStore.js'
import { directLauncher, gated } from '../src/agents/launch.js'
import { noOwnership } from '../src/runtime/owner.js'
import { gitVersions } from '../src/runtime/versions.js'
import { mirrorOf, prepareWorkspace } from '../src/runtime/workspace.js'

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const gitIn = (gitDir: string, ...args: string[]) => execFileSync('git', [`--git-dir=${gitDir}`, ...args], { encoding: 'utf8' }).trim()
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

/** Every entry under `dir` (links not followed) with its kind and content hash (a link: its target text). */
function listing(dir: string, rel = ''): string[] {
  const out: string[] = []
  for (const n of readdirSync(join(dir, rel)).sort()) {
    const r = rel ? `${rel}/${n}` : n
    const p = join(dir, r)
    const st = lstatSync(p)
    if (st.isSymbolicLink()) out.push(`L ${r} -> ${readlinkSync(p)}`)
    else if (st.isDirectory()) out.push(`D ${r} ${st.mode & 0o777}`, ...listing(dir, r))
    else out.push(`F ${r} ${st.mode & 0o777} ${createHash('sha256').update(readFileSync(p)).digest('hex')}`)
  }
  return out
}

/** A fresh plain folder (no .git) with the given files, and a store path under a fresh data dir. */
function setup(files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'magi-fs-'))
  const folder = join(root, 'share', 'proj')
  mkdirSync(folder, { recursive: true })
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(folder, p, '..'), { recursive: true })
    writeFileSync(join(folder, p), c)
  }
  const store = storeOf(join(root, 'data'), 'p1')
  return { root, folder, store }
}

/** The paths of a commit's tree. */
const treePaths = (store: string, sha: string) => gitIn(store, 'ls-tree', '-r', '--name-only', sha).split('\n').filter(Boolean)

describe('folderStore', () => {
  test('detects plain vs git', async () => {
    const { root, folder } = setup({ 'a.txt': 'a' })
    expect(projectKind(folder)).toBe('folder')
    const withDir = join(root, 'repo')
    mkdirSync(join(withDir, '.git'), { recursive: true })
    expect(projectKind(withDir)).toBe('git')
    const withFile = join(root, 'wt')
    mkdirSync(withFile)
    writeFileSync(join(withFile, '.git'), 'gitdir: /elsewhere\n')
    expect(projectKind(withFile)).toBe('git')
  })

  test('Projects page: a known folder\'s kind only inside the share, never through a link out or in a credential folder', () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-kind-'))
    const share = join(root, 'share')
    const plain = join(share, 'notes')
    const repo = join(share, 'work', 'repo')
    const outside = join(root, 'outside')
    mkdirSync(plain, { recursive: true })
    mkdirSync(join(repo, '.git'), { recursive: true })
    mkdirSync(join(outside, '.git'), { recursive: true })
    mkdirSync(join(share, '.ssh', 'keys'), { recursive: true })
    symlinkSync(outside, join(share, 'escape'))
    symlinkSync(repo, join(share, 'inner'))
    expect(reachableKind(plain, share)).toBe('folder')
    expect(reachableKind(repo, share)).toBe('git')
    // A link that stays inside the share is read where it leads; one that leads out is not read at all.
    expect(reachableKind(join(share, 'inner'), share)).toBe('git')
    expect(reachableKind(join(share, 'escape'), share)).toBeNull()
    expect(reachableKind(outside, share)).toBeNull()
    expect(reachableKind(join(share, 'work', '..', '..', 'outside'), share)).toBeNull()
    expect(reachableKind(join(share, '.ssh', 'keys'), share)).toBeNull()
    expect(reachableKind(join(share, '.SSH', 'keys'), share)).toBeNull()
    expect(reachableKind(share, share)).toBeNull()
    expect(reachableKind(join(share, 'gone'), share)).toBeNull()
    expect(reachableKind(plain, null)).toBeNull()
    // The Project MAGI runs on was checked at start (config.ts): read wherever it is, unless it is gone.
    expect(reachableKind(outside, null, true)).toBe('git')
    expect(reachableKind(join(root, 'gone'), null, true)).toBeNull()
  })

  test('snapshot never writes into the folder', async () => {
    const { folder, store } = setup({ 'a.txt': 'a', 'src/b.js': 'b', '.gitignore': 'dist/\n', 'dist/x.js': 'x' })
    const before = listing(folder)
    const s = await snapshotFolder({ folder, store })
    expect(listing(folder)).toEqual(before)
    expect(() => lstatSync(join(folder, '.git'))).toThrow()
    // A second snapshot (seeded index) writes nothing either, and moves `folder` even with no change.
    const s2 = await snapshotFolder({ folder, store })
    expect(listing(folder)).toEqual(before)
    expect(s2.sha).not.toBe(s.sha)
    expect(s2.tree).toBe(s.tree)
    expect(gitIn(store, 'rev-parse', 'refs/heads/folder')).toBe(s2.sha)
    expect(gitIn(store, 'symbolic-ref', 'HEAD')).toBe('refs/heads/folder')
    expect(gitIn(store, 'rev-parse', 'refs/heads/folder^')).toBe(s.sha)
  })

  test('snapshot honours .gitignore', async () => {
    const { folder, store } = setup({ 'a.txt': 'a', '.gitignore': 'secret.log\nbuild/\n', 'secret.log': 's', 'build/out.js': 'o', 'sub/.gitignore': '*.tmp\n', 'sub/k.tmp': 'k', 'sub/keep.js': 'k' })
    const s = await snapshotFolder({ folder, store })
    expect(treePaths(store, s.sha).sort()).toEqual(['.gitignore', 'a.txt', 'sub/.gitignore', 'sub/keep.js'])
  })

  test('snapshot leaves out credentials', async () => {
    const { folder, store } = setup({ 'a.txt': 'a', '.env': 'TOKEN=1', 'conf/id_rsa': 'key', 'conf/app.json': '{}', '.gitignore': '!.env\n' })
    const s = await snapshotFolder({ folder, store })
    const paths = treePaths(store, s.sha)
    expect(paths).not.toContain('.env')
    expect(paths).not.toContain('conf/id_rsa')
    expect(paths).toContain('conf/app.json')
    expect(s.credentials.sort()).toEqual(['.env', 'conf/id_rsa'])
  })

  test('snapshot of an empty folder', async () => {
    const { folder, store } = setup()
    const s = await snapshotFolder({ folder, store })
    expect(gitIn(store, 'cat-file', '-t', s.sha)).toBe('commit')
    expect(s.tree).toBe(EMPTY_TREE)
    expect(gitIn(store, 'rev-parse', `${s.sha}^{tree}`)).toBe(EMPTY_TREE)
  })

  test('symlink kept as link', async () => {
    const { root, folder, store } = setup({ 'a.txt': 'a' })
    const outside = join(root, 'outside-secret.txt')
    writeFileSync(outside, 'THE-OUTSIDE-CONTENT')
    symlinkSync(outside, join(folder, 'link.txt'))
    const s = await snapshotFolder({ folder, store })
    const line = gitIn(store, 'ls-tree', s.sha, 'link.txt')
    expect(line.startsWith('120000 blob ')).toBe(true)
    // No blob in the store holds the target's content.
    const blobs = gitIn(store, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)').split('\n').filter((l) => l.endsWith(' blob')).map((l) => l.split(' ')[0]!)
    for (const b of blobs) expect(gitIn(store, 'cat-file', '-p', b)).not.toContain('THE-OUTSIDE-CONTENT')
  })

  test('nested repo left out', async () => {
    const { folder, store } = setup({ 'a.txt': 'a', 'vendor/lib/x.js': 'x' })
    git(join(folder, 'vendor', 'lib'), 'init', '-q')
    const s = await snapshotFolder({ folder, store })
    expect(treePaths(store, s.sha)).toEqual(['a.txt'])
    expect(gitIn(store, 'ls-tree', '-r', s.sha)).not.toContain('160000')
    expect(s.nested).toEqual(['vendor/lib'])
  })

  test('size cap refuses', async () => {
    const { folder, store } = setup({ 'a.txt': 'a', 'small/x.txt': 'x' })
    const first = await snapshotFolder({ folder, store })
    mkdirSync(join(folder, 'assets', 'img'), { recursive: true })
    writeFileSync(join(folder, 'assets', 'img', 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 7))
    const refsBefore = gitIn(store, 'for-each-ref')
    let err: unknown
    try {
      await snapshotFolder({ folder, store, maxBytes: 1024 * 1024 })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(FolderTooLarge)
    expect((err as Error).message).toContain('assets/')
    expect((err as Error).message).toContain('.gitignore')
    expect(gitIn(store, 'for-each-ref')).toBe(refsBefore)
    expect(gitIn(store, 'rev-parse', 'refs/heads/folder')).toBe(first.sha)
    // The file count cap too.
    await expect(snapshotFolder({ folder, store, maxFiles: 2 })).rejects.toThrow(FolderTooLarge)
  })

  test('folder inside another repo', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magi-fs-outer-'))
    const outer = join(root, 'outer')
    mkdirSync(join(outer, 'inner', 'src'), { recursive: true })
    writeFileSync(join(outer, 'top.txt'), 't')
    writeFileSync(join(outer, 'inner', 'src', 'a.js'), 'a')
    git(outer, 'init', '-q', '-b', 'main')
    git(outer, 'add', 'top.txt')
    git(outer, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'outer')
    const folder = join(outer, 'inner')
    expect(projectKind(folder)).toBe('folder')
    const status = git(outer, 'status', '--porcelain')
    const refs = git(outer, 'for-each-ref')
    const index = readFileSync(join(outer, '.git', 'index'))
    const s = await snapshotFolder({ folder, store: storeOf(join(root, 'data'), 'p1') })
    expect(treePaths(storeOf(join(root, 'data'), 'p1'), s.sha)).toEqual(['src/a.js'])
    expect(readFileSync(join(outer, '.git', 'index')).equals(index)).toBe(true)
    expect(git(outer, 'status', '--porcelain')).toBe(status)
    expect(git(outer, 'for-each-ref')).toBe(refs)
    // Apply: a Conversation on the inner folder, a merged change, Apply; the outer repo is still untouched.
    const data = join(root, 'data')
    const store = storeOf(data, 'p1')
    const ws = await prepareWorkspace(folder, data, 'c1', noOwnership, { store })
    const v = gitVersions(store, ws, 'c1', mirrorOf(data, 'c1'), gated(directLauncher), 'git', folder)
    writeFileSync(join(ws.casper.cwd, 'src', 'a.js'), 'merged')
    const sha = await v.snapshot('casper', 'merged')
    await v.publish(sha)
    expect(await v.folder!.apply(sha)).toEqual({ ok: true, written: 1 })
    expect(readFileSync(join(folder, 'src', 'a.js'), 'utf8')).toBe('merged')
    expect(() => lstatSync(join(folder, '.git'))).toThrow()
    expect(readFileSync(join(outer, '.git', 'index')).equals(index)).toBe(true)
    expect(git(outer, 'status', '--porcelain')).toBe(status)
    expect(git(outer, 'for-each-ref')).toBe(refs)
  })

  test('snapshot to another ref (the before-apply backup) leaves refs/heads/folder where it was', async () => {
    const { folder, store } = setup({ 'a.txt': 'a' })
    const first = await snapshotFolder({ folder, store })
    writeFileSync(join(folder, 'a.txt'), 'changed')
    const b = await snapshotFolder({ folder, store, ref: 'refs/magi/before-apply/c1/1' })
    expect(gitIn(store, 'rev-parse', 'refs/heads/folder')).toBe(first.sha)
    expect(gitIn(store, 'rev-parse', 'refs/magi/before-apply/c1/1')).toBe(b.sha)
    expect(gitIn(store, 'show', `${b.sha}:a.txt`)).toBe('changed')
  })

  test('I1: the automatic gc runs in the foreground: when the snapshot returns, the store is packed and no gc is left running', async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 300; i++) files[`f${i}.txt`] = `file ${i}\n`
    const { folder, store } = setup(files)
    const change = (n: number) => {
      for (let i = 0; i < 300; i++) writeFileSync(join(folder, `f${i}.txt`), `file ${i}, change ${n}\n`)
    }
    // Two packs in the store, and a store whose automatic gc then triggers for sure (more packs than gc.autoPackLimit) and would
    // detach (the default) unless MAGI says otherwise.
    await snapshotFolder({ folder, store })
    gitIn(store, 'repack', '-q')
    change(1)
    await snapshotFolder({ folder, store })
    gitIn(store, 'repack', '-q')
    gitIn(store, 'config', 'gc.autoPackLimit', '1')
    gitIn(store, 'config', 'gc.autoDetach', 'true')
    change(2)
    await snapshotFolder({ folder, store })
    expect(gitIn(store, 'count-objects', '-v').split('\n').filter((l) => /^(count|packs):/.test(l))).toEqual(['count: 0', 'packs: 1'])
    expect(existsSync(join(store, 'gc.pid'))).toBe(false)
  })
})
