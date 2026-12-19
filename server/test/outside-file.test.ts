import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { noOwnership } from '../src/runtime/owner.js'
import { checkRequest, copyToInbox, DENIED, MAX_BYTES, NOT_AVAILABLE, requestOutsideFile } from '../src/runtime/outsideFile.js'

/** A shared host folder with an ordinary file, credentials the deny list must keep out, and a file just outside it. */
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'magi-of-')))
  const share = join(root, 'share')
  const put = (rel: string, text = `content of ${rel}\n`) => {
    mkdirSync(join(share, rel, '..'), { recursive: true })
    writeFileSync(join(share, rel), text)
  }
  put('notes/plan.txt', 'the plan\n')
  put('notes/.env.local', 'SECRET=fake\n')
  put('.ssh/id_ed25519', 'FAKE PRIVATE KEY\n')
  put('.Aws/Credentials', 'fake aws\n')
  put('.config/gcloud/application_default_credentials.json', '{}\n')
  put('.docker/config.json', '{}\n')
  put('.magi/anthropic.key', 'sk-ant-FAKE\n')
  put('certs/server.PEM', 'fake pem\n')
  put('ID_rsa', 'fake\n')
  writeFileSync(join(root, 'outside.txt'), 'outside\n')
  // Innocent names that lead to a credential, or out of the share.
  symlinkSync(join(share, '.ssh', 'id_ed25519'), join(share, 'notes', 'readme.txt'))
  symlinkSync(join(share, '.Aws', 'Credentials'), join(share, 'Notes.txt'))
  symlinkSync('../.config', join(share, 'notes', 'cfg'))
  symlinkSync(join(root, 'outside.txt'), join(share, 'notes', 'away.txt'))
  const inbox = join(root, 'work', 'c1', 'inbox-melchior')
  return { root, share, inbox, put }
}

const refused = (r: ReturnType<typeof checkRequest>) => (r.ok ? `ok ${r.real}` : r.why)

describe('outside-file requests (spec §7)', () => {
  test('deny list is checked on the resolved, case-folded path', () => {
    const f = fixture()
    // `..` segments: out of the share, or back in to a credential.
    expect(refused(checkRequest(f.share, '../outside.txt'))).toMatch(/outside the shared folder/)
    expect(refused(checkRequest(f.share, 'notes/../../outside.txt'))).toMatch(/outside the shared folder/)
    expect(refused(checkRequest(f.share, 'notes/../.ssh/id_ed25519'))).toMatch(/\.ssh/)
    // A link inside the share with an innocent name pointing at a key.
    expect(refused(checkRequest(f.share, 'notes/readme.txt'))).toMatch(/\.ssh|id_/)
    // A link whose target differs only in case from a denied name (resolved path folded).
    expect(refused(checkRequest(f.share, 'Notes.txt'))).toMatch(/\.aws/)
    // A link to a denied folder, then a file inside it.
    expect(refused(checkRequest(f.share, 'notes/cfg/gcloud/application_default_credentials.json'))).toMatch(/gcloud/)
    // Another case on the requested path (a case-insensitive host serves `.SSH` as `.ssh`).
    expect(refused(checkRequest(f.share, '.SSH/x'))).toMatch(/\.ssh/)
    expect(refused(checkRequest(f.share, '.SSH/id_ed25519'))).toMatch(/\.ssh/)
    // Trailing slash: a folder, never a file; a denied one names its reason.
    expect(refused(checkRequest(f.share, '.ssh/'))).toMatch(/\.ssh/)
    expect(refused(checkRequest(f.share, 'notes/'))).toMatch(/folder/)
    expect(refused(checkRequest(f.share, 'notes/plan.txt/'))).toMatch(/folder|not a file/)
    // A secret's name anywhere in the path.
    expect(refused(checkRequest(f.share, 'notes/.env.local'))).toMatch(/\.env/)
    expect(refused(checkRequest(f.share, 'certs/server.PEM'))).toMatch(/\.pem/)
    expect(refused(checkRequest(f.share, 'ID_rsa'))).toMatch(/id_/)
    expect(refused(checkRequest(f.share, '.docker/config.json'))).toMatch(/docker/)
    expect(refused(checkRequest(f.share, '.magi/anthropic.key'))).toMatch(/\.magi|\.key/)
    // A refusal never carries the file's content.
    for (const rel of ['notes/readme.txt', 'notes/.env.local', '.magi/anthropic.key']) expect(refused(checkRequest(f.share, rel))).not.toMatch(/FAKE|SECRET|sk-ant/)
    // The ordinary file passes, resolved.
    expect(checkRequest(f.share, 'notes/plan.txt')).toEqual({ ok: true, real: join(f.share, 'notes', 'plan.txt') })
  })

  test('fix round 1 I1: Unicode case variants (long s, fullwidth, Kelvin, NFD) of a credential are refused without a card', async () => {
    const f = fixture()
    // On a case-insensitive host these open the real credential; the container's realpath keeps the request's spelling.
    f.put('.awſ/credentials', 'fake aws\n')
    f.put('.docker/config.jſon', '{}\n')
    f.put('.git-credentialſ', 'fake\n')
    f.put('.ſſh/github', 'FAKE KEY\n')
    let asked = 0
    const o = { shareDir: f.share, inbox: f.inbox, own: noOwnership, magus: 'melchior' as const, ask: async () => (asked++, true) }
    const cases: Array<[string, RegExp]> = [
      ['.awſ/credentials', /\.aws/],
      ['.docker/config.jſon', /docker/],
      ['.git-credentialſ', /git-credentials/],
      ['.ſſh/github', /\.ssh/],
      ['.\u1e9eh/github', /\.ssh/],
      ['.\u1e9eh/no-such-key', /\.ssh/], // capital sharp s: `.ẞh` opens `.ssh` on APFS (fix round 2); a name with no on-disk twin, so only the requested-path fold can refuse it
      ['．ｓｓｈ/id_ed25519', /\.ssh/], // fullwidth ．ｓｓｈ
      ['.Kube/config', /\.kube/], // Kelvin sign
    ]
    for (const [path, why] of cases) {
      const r = await requestOutsideFile(o, { path, why: 'x' })
      expect(r.ok, path).toBe(false)
      expect(r.text, path).toMatch(why)
    }
    // NFD-spelled `.env` variants (a macOS host's decomposed names), plain, upper case and with a fullwidth `ｅ`.
    f.put('notes/.env.cafe\u0301', 'SECRET=fake\n')
    for (const path of ['notes/.env.cafe\u0301', 'notes/.\uff45nv.cafe\u0301', 'notes/.ENV.CAFE\u0301'])
      expect((await requestOutsideFile(o, { path, why: 'x' })).text, path).toMatch(/\.env/)
    // A link with an innocent name to a long-s spelled credential: the resolved path is folded too.
    symlinkSync(join(f.share, '.awſ', 'credentials'), join(f.share, 'notes', 'aws.txt'))
    // S-58: what the file system says (here: a link leading to a credential) is not told to the Magus.
    expect((await requestOutsideFile(o, { path: 'notes/aws.txt', why: 'x' })).text).toBe(`refused: ${NOT_AVAILABLE}`)
    expect(asked).toBe(0)
  })

  test('fix round 1 I2: a link\'s card names the file it leads to', async () => {
    const f = fixture()
    f.put('Documents/taxes-2025.pdf', 'fake pdf\n')
    symlinkSync(join(f.share, 'Documents', 'taxes-2025.pdf'), join(f.share, 'notes', 'docs.txt'))
    const cards: Array<{ action: string }> = []
    const o = { shareDir: f.share, inbox: f.inbox, own: noOwnership, magus: 'casper' as const, ask: async (c: { action: string }) => (cards.push(c), false) }
    await requestOutsideFile(o, { path: 'notes/docs.txt', why: 'need it' })
    expect(cards[0]!.action).toBe('CASPER asks for notes/docs.txt (→ Documents/taxes-2025.pdf): need it')
    // A path that is its own file keeps the plain text.
    await requestOutsideFile(o, { path: 'notes/plan.txt', why: 'need it' })
    expect(cards[1]!.action).toBe('CASPER asks for notes/plan.txt: need it')
  })

  test('DENIED is one list covering every name of the spec', () => {
    const names = ['.magi/a', '.ssh/a', '.aws/a', '.config/gcloud/a', '.azure/a', '.kube/config', '.docker/config.json', '.claude/a', '.codex/a', '.gemini/a', 'a.key', 'a.pem', 'id_rsa', '.env', '.env.prod', '.netrc', '.git-credentials']
    for (const n of names) expect(DENIED.some((d) => d.pattern.test(n)), n).toBe(true)
    for (const n of ['notes/plan.txt', '.config/other/a', '.docker/other.json', 'keyboard.txt', 'environment.md', 'hidden/.envy']) {
      // `.envy` starts with `.env`: refused ("when in doubt, refuse"); the rest pass.
      expect(DENIED.some((d) => d.pattern.test(n)), n).toBe(n === 'hidden/.envy')
    }
  })

  test('outside the share → refused', () => {
    const f = fixture()
    expect(refused(checkRequest(f.share, 'notes/away.txt'))).toMatch(/outside the shared folder/)
    expect(refused(checkRequest(f.share, join(f.root, 'outside.txt')))).toMatch(/relative/)
    expect(refused(checkRequest(f.share, '/etc/passwd'))).toMatch(/relative/)
    expect(refused(checkRequest(f.share, 'notes/plan.txt\0.png'))).toMatch(/control character/)
    expect(refused(checkRequest(f.share, 'notes\\plan.txt'))).toMatch(/\//)
    expect(refused(checkRequest(f.share, ''))).toMatch(/empty|name a file/)
    expect(refused(checkRequest(f.share, 'notes/missing.txt'))).toMatch(/no such file/)
  })

  test('folders and special files are refused; a file over the size cap is refused with the cap named', () => {
    const f = fixture()
    expect(refused(checkRequest(f.share, 'notes'))).toMatch(/folder/)
    execFileSync('mkfifo', [join(f.share, 'notes', 'pipe')])
    expect(refused(checkRequest(f.share, 'notes/pipe'))).toMatch(/not a regular file/)
    f.put('big.bin', 'x'.repeat(2048))
    expect(refused(checkRequest(f.share, 'big.bin', 1024))).toMatch(/1 KB|limit/)
    expect(MAX_BYTES).toBe(50 * 1024 * 1024)
  })

  test('approve copies one file into the inbox and returns its path', async () => {
    const f = fixture()
    const cards: unknown[] = []
    const ask = async (c: unknown) => (cards.push(c), true)
    const o = { shareDir: f.share, inbox: f.inbox, own: noOwnership, magus: 'melchior' as const, ask }
    const r = await requestOutsideFile(o, { path: 'notes/plan.txt', why: 'need the plan' })
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({ action: 'MELCHIOR asks for notes/plan.txt: need the plan', reason: 'need the plan' })
    expect(r).toEqual({ ok: true, text: join(f.inbox, 'plan.txt') })
    expect(readFileSync(join(f.inbox, 'plan.txt'), 'utf8')).toBe('the plan\n')
    expect(statSync(join(f.inbox, 'plan.txt')).mode & 0o777).toBe(0o640)
    // Same name again: never overwrites the first copy.
    writeFileSync(join(f.share, 'notes', 'plan.txt'), 'the new plan\n')
    const again = await requestOutsideFile(o, { path: 'notes/plan.txt', why: 'again' })
    expect(again.ok).toBe(true)
    expect(again.text).not.toBe(join(f.inbox, 'plan.txt'))
    expect(readFileSync(join(f.inbox, 'plan.txt'), 'utf8')).toBe('the plan\n')
    expect(readFileSync(again.text, 'utf8')).toBe('the new plan\n')
    expect(readdirSync(f.inbox).sort()).toHaveLength(2) // no temp file left behind
  })

  test('deny returns the refusal', async () => {
    const f = fixture()
    const r = await requestOutsideFile({ shareDir: f.share, inbox: f.inbox, own: noOwnership, magus: 'casper', ask: async () => false }, { path: 'notes/plan.txt', why: 'x' })
    expect(r).toEqual({ ok: false, text: 'the user refused this file' })
    expect(existsSync(f.inbox) ? readdirSync(f.inbox) : []).toEqual([])
  })

  test('S-57: a card that went away (the Conversation was closed) is not reported as the user refusing the file', async () => {
    const f = fixture()
    const r = await requestOutsideFile({ shareDir: f.share, inbox: f.inbox, own: noOwnership, magus: 'casper', ask: async () => 'gone' as const }, { path: 'notes/plan.txt', why: 'x' })
    expect(r).toEqual({ ok: false, text: 'the request was cancelled (the Conversation was closed)' })
  })

  test('no card for a denied path', async () => {
    const f = fixture()
    let asked = 0
    const o = { shareDir: f.share, inbox: f.inbox, own: noOwnership, magus: 'balthasar' as const, ask: async () => (asked++, true) }
    for (const path of ['notes/readme.txt', '.SSH/id_ed25519', '../outside.txt', 'notes/.env.local', '.ssh/', 'notes/away.txt']) {
      const r = await requestOutsideFile(o, { path, why: 'x' })
      expect(r.ok, path).toBe(false)
      expect(r.text, path).toMatch(/^refused: \S/)
    }
    expect((await requestOutsideFile({ ...o, shareDir: null }, { path: 'notes/plan.txt', why: 'x' })).text).toMatch(/^refused: /)
    expect((await requestOutsideFile(o, { why: 'x' })).text).toMatch(/^refused: /)
    expect(asked).toBe(0)
  })

  test('the card carries only the path and the why, which is flattened and cut', async () => {
    const f = fixture()
    const cards: Array<{ action: string; reason: string }> = []
    const o = { shareDir: f.share, inbox: f.inbox, own: noOwnership, magus: 'melchior' as const, ask: async (c: { action: string; reason: string }) => (cards.push(c), false) }
    await requestOutsideFile(o, { path: 'notes/plan.txt', why: `line one\nline two\u0007 ${'w'.repeat(2000)}` })
    expect(cards[0]!.action).not.toMatch(/[\u0000-\u001f\u007f]/)
    expect(cards[0]!.action.startsWith('MELCHIOR asks for notes/plan.txt: line one line two ')).toBe(true)
    expect(cards[0]!.reason.length).toBeLessThanOrEqual(500)
    expect(cards[0]!.action).not.toContain('the plan') // never the file's content
  })

  test('Task 9 M2: a path with a bidi or format character (Unicode Cf) is refused without a card, the reason named', async () => {
    const f = fixture()
    f.put('notes/txt.exe', 'x\n')
    let asked = 0
    const o = { shareDir: f.share, inbox: f.inbox, own: noOwnership, magus: 'casper' as const, ask: async () => (asked++, true) }
    // RLO makes "notes/‮exe.txt" show as "notes/txt.exe" reversed; the others hide or reorder text the same way.
    const marks = ['‪', '‫', '‬', '‭', '‮', '⁦', '⁧', '⁨', '⁩', '​', '‌', '‍', '‎', '‏', '﻿', '­', '؜', '⁠']
    for (const m of marks) {
      const path = `notes/${m}plan.txt`
      f.put(path, 'the plan\n')
      const r = checkRequest(f.share, path)
      expect(refused(r), `U+${m.codePointAt(0)!.toString(16)}`).toBe('the path holds an invisible formatting character (bidi or zero-width)')
      const answer = await requestOutsideFile(o, { path, why: 'x' })
      expect(answer.text).toBe('refused: the path holds an invisible formatting character (bidi or zero-width)')
    }
    expect(asked).toBe(0)
  })

  test('Task 9 M2: bidi and format characters are stripped from the why on the card', async () => {
    const f = fixture()
    const cards: Array<{ action: string; reason: string }> = []
    const o = { shareDir: f.share, inbox: f.inbox, own: noOwnership, magus: 'melchior' as const, ask: async (c: { action: string; reason: string }) => (cards.push(c), false) }
    await requestOutsideFile(o, { path: 'notes/plan.txt', why: 'read ‮txt.nalp‬ the ​plan⁦⁩﻿ now' })
    expect(cards[0]!.action).not.toMatch(/\p{Cf}/u)
    expect(cards[0]!.action).toBe('MELCHIOR asks for notes/plan.txt: read txt.nalp the plan now')
    await requestOutsideFile(o, { path: 'notes/plan.txt', why: '‮​﻿' })
    expect(cards[1]!.action).toBe('MELCHIOR asks for notes/plan.txt: no reason given')
  })

  test('a file swapped for a link to a key between the card and the copy is not copied', async () => {
    const f = fixture()
    const o = {
      shareDir: f.share,
      inbox: f.inbox,
      own: noOwnership,
      magus: 'melchior' as const,
      ask: async () => {
        // While the user looks at the card, a host process replaces the file with a link to a key.
        rmSync(join(f.share, 'notes', 'plan.txt'))
        symlinkSync(join(f.share, '.ssh', 'id_ed25519'), join(f.share, 'notes', 'plan.txt'))
        return true
      },
    }
    const r = await requestOutsideFile(o, { path: 'notes/plan.txt', why: 'x' })
    expect(r.ok).toBe(false)
    expect(r.text).toMatch(/^refused: /)
    expect(r.text).not.toContain('FAKE PRIVATE KEY')
    expect(existsSync(f.inbox) ? readdirSync(f.inbox) : []).toEqual([])
  })

  test('copyToInbox opens the approved file without following a link put in its place', () => {
    const f = fixture()
    const c = checkRequest(f.share, 'notes/plan.txt')
    if (!c.ok) throw new Error(c.why)
    rmSync(c.real)
    symlinkSync(join(f.share, '.ssh', 'id_ed25519'), c.real)
    const r = copyToInbox({ shareDir: f.share, rel: 'notes/plan.txt', real: c.real, inbox: f.inbox, own: noOwnership, magus: 'melchior' })
    expect(r.ok).toBe(false)
    expect(existsSync(f.inbox) ? readdirSync(f.inbox) : []).toEqual([])
  })

  test('S-58: every refusal that depends on the file system gives the Magus one generic answer, with no card (it cannot map the share)', async () => {
    const f = fixture()
    f.put('big.bin', 'x'.repeat(2048))
    let asked = 0
    const o = { shareDir: f.share, inbox: f.inbox, own: noOwnership, magus: 'casper' as const, ask: async () => (asked++, true), maxBytes: 1024 }
    for (const path of ['notes/missing.txt', 'notes', 'notes/away.txt', 'big.bin', 'notes/readme.txt', 'notes/plan.txt/x', 'missing/plan.txt'])
      expect(await requestOutsideFile(o, { path, why: 'x' }), path).toEqual({ ok: false, text: `refused: ${NOT_AVAILABLE}` })
    expect(asked).toBe(0)
    // What the request itself says is still named: a credential's name, an absolute path, a control character.
    expect((await requestOutsideFile(o, { path: '.ssh/id_ed25519', why: 'x' })).text).toBe('refused: never shared: SSH keys (.ssh)')
    expect((await requestOutsideFile(o, { path: '/etc/passwd', why: 'x' })).text).toMatch(/relative/)
  })

  test('S-59: a hard link (a file with more than one name) is refused, at the check and at the copy', async () => {
    const f = fixture()
    linkSync(join(f.share, '.ssh', 'id_ed25519'), join(f.share, 'notes', 'innocent.txt'))
    expect(refused(checkRequest(f.share, 'notes/innocent.txt'))).toMatch(/hard link/)
    const c = checkRequest(f.share, 'notes/plan.txt')
    if (!c.ok) throw new Error(c.why)
    // A second name made after the re-check, just before the open.
    const r = copyToInbox({ shareDir: f.share, rel: 'notes/plan.txt', real: c.real, inbox: f.inbox, own: noOwnership, magus: 'melchior', io: { beforeOpen: () => linkSync(c.real, join(f.root, 'second-name')) } })
    expect(r.ok).toBe(false)
    expect(existsSync(f.inbox) ? readdirSync(f.inbox) : []).toEqual([])
  })

  test('S-72: a file swapped for a link between the re-check and the open is not copied', () => {
    const f = fixture()
    const c = checkRequest(f.share, 'notes/plan.txt')
    if (!c.ok) throw new Error(c.why)
    const swap = () => {
      rmSync(c.real)
      symlinkSync(join(f.share, '.ssh', 'id_ed25519'), c.real)
    }
    const r = copyToInbox({ shareDir: f.share, rel: 'notes/plan.txt', real: c.real, inbox: f.inbox, own: noOwnership, magus: 'melchior', io: { beforeOpen: swap } })
    expect(r).toEqual({ ok: false, why: 'the file changed since it was approved (it is now a link or gone)' })
    expect(existsSync(f.inbox) ? readdirSync(f.inbox) : []).toEqual([])
  })

  test('S-72: the opened descriptor names another path (/proc/self/fd): not copied', () => {
    const f = fixture()
    const c = checkRequest(f.share, 'notes/plan.txt')
    if (!c.ok) throw new Error(c.why)
    const r = copyToInbox({ shareDir: f.share, rel: 'notes/plan.txt', real: c.real, inbox: f.inbox, own: noOwnership, magus: 'melchior', io: { byFd: true, readlink: () => join(f.share, '.ssh', 'id_ed25519') } })
    expect(r).toEqual({ ok: false, why: 'the file changed since it was approved' })
    // The same path: copied.
    const ok = copyToInbox({ shareDir: f.share, rel: 'notes/plan.txt', real: c.real, inbox: f.inbox, own: noOwnership, magus: 'melchior', io: { byFd: true, readlink: () => c.real } })
    expect(ok.ok).toBe(true)
  })

  test('S-72: a missing inbox parent (work/<conv>) is made 711, so the Magus can reach its inbox through it', () => {
    const f = fixture()
    const c = checkRequest(f.share, 'notes/plan.txt')
    if (!c.ok) throw new Error(c.why)
    expect(copyToInbox({ shareDir: f.share, rel: 'notes/plan.txt', real: c.real, inbox: f.inbox, own: noOwnership, magus: 'melchior' }).ok).toBe(true)
    expect(statSync(join(f.root, 'work', 'c1')).mode & 0o777).toBe(0o711)
  })

  test('the inbox is made through own.readOnlyDir for its Magus', () => {
    const f = fixture()
    const calls: string[] = []
    const own = { ...noOwnership, readOnlyDir: (id: string, p: string) => void calls.push(`${id} ${p}`) }
    const c = checkRequest(f.share, 'notes/plan.txt')
    if (!c.ok) throw new Error(c.why)
    const r = copyToInbox({ shareDir: f.share, rel: 'notes/plan.txt', real: c.real, inbox: f.inbox, own, magus: 'casper' })
    expect(r.ok).toBe(true)
    expect(calls).toEqual([`casper ${f.inbox}`])
  })
})
