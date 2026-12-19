import { describe, expect, test } from 'vitest'
import { ASK_LIMIT, checkAsk, cutDiff, filesOf, MERGE_ASK_LIMIT, MERGE_ROUNDS, mergeAsk, mergeSummary, parseImprovements, parseScores, pickIntegrator, scoreAsk, type VersionInfo } from '../src/runtime/merge.js'

/** One file's section of a `git diff`, about `n` characters long. */
const fileDiff = (path: string, n: number) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+${'y'.repeat(n)}`
const ver = (magus: VersionInfo['magus'], diff = `+${magus} line`): VersionInfo => ({ magus, branch: `magus/${magus}-c1`, commit: `${magus}123`, diff })

describe('merge rules', () => {
  test('limits come from the spec', () => {
    expect(MERGE_ROUNDS).toBe(3)
    // Quick fix Q4 + fix round 1 (I2): one budget per ask, all versions and lists together (~30k tokens), smaller for the merge ask
    // (re-sent every round; the integrator can read the rest with git show): score + 3 merge asks stay far under a 200k-token session.
    expect(ASK_LIMIT).toBe(120_000)
    expect(MERGE_ASK_LIMIT).toBe(48_000)
  })

  test('pickIntegrator takes the highest total from the other Magi', () => {
    const who = pickIntegrator(['melchior', 'balthasar', 'casper'], {
      melchior: { balthasar: 80, casper: 50 },
      balthasar: { melchior: 60, casper: 90 },
      casper: { balthasar: 75, melchior: 70 },
    })
    // balthasar 155, casper 140, melchior 130
    expect(who).toBe('balthasar')
  })

  test('pickIntegrator ignores a non-changer and breaks ties in MELCHIOR, BALTHASAR, CASPER order', () => {
    const who = pickIntegrator(['casper', 'balthasar'], {
      melchior: { balthasar: 70, casper: 70, melchior: 100 },
      balthasar: { casper: 50 },
      casper: { balthasar: 50 },
    })
    expect(who).toBe('balthasar')
    // A Magus's score of itself never counts.
    expect(pickIntegrator(['melchior', 'casper'], { melchior: { melchior: 100, casper: 10 }, casper: { melchior: 0 } })).toBe('casper')
  })

  test('pickIntegrator treats a missing scorer as 0', () => {
    expect(pickIntegrator(['melchior', 'casper'], { melchior: null, casper: null, balthasar: { casper: 40 } })).toBe('casper')
    expect(pickIntegrator(['melchior', 'casper'], {})).toBe('melchior')
  })

  test('parseScores reads the scores and rejects out-of-range, missing expected Magi, or non-JSON', () => {
    const ok = parseScores('Sure: {"scores":{"melchior":{"score":80,"why":"good"},"casper":{"score":40.4,"why":"thin"}}}', ['melchior', 'casper'])
    expect(ok).toEqual({ melchior: { score: 80, why: 'good' }, casper: { score: 40, why: 'thin' } })
    expect(parseScores('{"scores":{"melchior":{"score":120,"why":""},"casper":{"score":1,"why":""}}}', ['melchior', 'casper'])).toBeNull()
    expect(parseScores('{"scores":{"melchior":{"score":80,"why":""}}}', ['melchior', 'casper'])).toBeNull()
    expect(parseScores('no json', ['melchior'])).toBeNull()
  })

  test("parseImprovements accepts the spec's list and rejects a rejected item without why", () => {
    const text = '{"improvements":[{"from":"casper","what":"zero case","status":"applied","why":""},{"from":"melchior","what":"NaN case","status":"rejected","why":"add() never gets NaN"}]}'
    expect(parseImprovements(text)).toEqual([
      { from: 'casper', what: 'zero case', status: 'applied', why: '' },
      { from: 'melchior', what: 'NaN case', status: 'rejected', why: 'add() never gets NaN' },
    ])
    expect(parseImprovements('{"improvements":[{"from":"casper","what":"x","status":"rejected","why":""}]}')).toBeNull()
    expect(parseImprovements('{"improvements":[{"from":"bob","what":"x","status":"applied","why":""}]}')).toBeNull()
    expect(parseImprovements('{"improvements":[{"from":"casper","what":"x","status":"maybe","why":""}]}')).toBeNull()
    expect(parseImprovements('nothing')).toBeNull()
    // Live run 2026-11-16: the prompt names the Magi in capitals, and the Magus answered that way.
    expect(parseImprovements('{"improvements":[{"from":"BALTHASAR","what":"x","status":"applied","why":"already present"}]}')).toEqual([{ from: 'balthasar', what: 'x', status: 'applied', why: 'already present' }])
    expect(parseScores('{"scores":{"MELCHIOR":{"score":70,"why":""}}}', ['melchior'])).toEqual({ melchior: { score: 70, why: '' } })
    expect(parseImprovements('{"improvements":[]}')).toEqual([])
    // Final review: braces in the prose before the JSON must not hide it.
    expect(parseImprovements('I kept {a, b} and the object { x: 1 }. Done.\n```json\n{"improvements":[{"from":"casper","what":"x","status":"applied","why":""}]}\n```')).toEqual([{ from: 'casper', what: 'x', status: 'applied', why: '' }])
  })

  // 2026-12-19, Conversation 761d0a5a seq 92: the ask says an improvement the version already has "counts as applied, with
  // "already present" as why"; BALTHASAR put "already present" in status, and the whole list was refused (merge failed).
  test('parseImprovements: "already present" as status counts as applied, with "already present" as why', () => {
    expect(parseImprovements('{"improvements":[{"from":"MELCHIOR","what":"x","status":"already present","why":"it has it"},{"from":"CASPER","what":"y","status":"Already Present"}]}')).toEqual([
      { from: 'melchior', what: 'x', status: 'applied', why: 'it has it' },
      { from: 'casper', what: 'y', status: 'applied', why: 'already present' },
    ])
    expect(parseImprovements('{"improvements":[{"from":"casper","what":"x","status":"maybe","why":"?"}]}')).toBeNull()
  })

  test('cutDiff leaves a short diff alone and names its files', () => {
    expect(cutDiff('short', 'abc123', 1000)).toBe('short')
    const d = `${fileDiff('src/a.ts', 10)}\n${fileDiff('src/b.ts', 10)}`
    expect(cutDiff(d, 'abc123', 1000)).toBe(`Files changed (2): src/a.ts, src/b.ts\n${d}`)
  })

  test('cutDiff over its limit: whole file diffs are kept, what is left out is named, never cut silently, and the total fits', () => {
    const limit = 50_000
    const d = [fileDiff('counter-app/src/App.jsx', 2000), fileDiff('package-lock.json', limit), fileDiff('counter-app/package.json', 500)].join('\n')
    const out = cutDiff(d, 'abc123', limit)
    expect(out.length).toBeLessThanOrEqual(limit)
    expect(out.startsWith('Files changed (3): counter-app/src/App.jsx, package-lock.json, counter-app/package.json\n')).toBe(true)
    expect(out).toContain(fileDiff('counter-app/src/App.jsx', 2000))
    expect(out).toContain(fileDiff('counter-app/package.json', 500))
    expect(out).not.toContain('diff --git a/package-lock.json')
    expect(out).toContain(`[Not shown, to keep this ask within its size limit (${limit} characters for this version): the diff of package-lock.json (`)
    expect(out).toContain('git show abc123 -- <file>')
  })

  test('cutDiff of one text over its limit with no file headers says how much was left out', () => {
    const out = cutDiff('x'.repeat(60_000), 'abc123', 50_000)
    expect(out.length).toBeLessThanOrEqual(50_000)
    expect(out).toMatch(/the last \d+ characters of this diff\. Read them with git show abc123\.\]$/)
  })

  // Fix round 1 (I1): a Magus that commits node_modules (snapshot is `git add -A`) gives tens of thousands of paths.
  test('10 000 paths: the lists are bounded ("K more files") and counted inside the limit', () => {
    const many = Array.from({ length: 10_000 }, (_, k) => fileDiff(`node_modules/pkg${k}/index.js`, 80)).join('\n')
    const out = cutDiff(many, 'abc123', 50_000)
    expect(out.length).toBeLessThanOrEqual(50_000)
    expect(out).toMatch(/^Files changed \(10000\): node_modules\/pkg0\/index\.js, .* and \d+ more files\n/)
    expect(out).toMatch(/Not shown.*and \d+ more files \(\d+ characters\)/)
    const ask = scoreAsk('q', [ver('melchior', many), ver('casper', many)])
    expect(ask.length).toBeLessThanOrEqual(ASK_LIMIT + 1_000)
    const sum = mergeSummary({ branch: 'magi/c1', integrator: 'casper', list: [], files: Array.from({ length: 10_000 }, (_, k) => `node_modules/pkg${k}/index.js`) })
    expect(sum.length).toBeLessThan(5_000)
    expect(sum).toMatch(/\n… and \d+ more files\n<\/merged_files>/)
  })

  // Fix round 1 (I2): one budget per ask, not per version.
  test('two big versions: score, check and merge asks stay within one budget each, omitted files named', () => {
    const big = (m: string) => [fileDiff(`${m}/a.js`, 40_000), fileDiff(`${m}/b.js`, 40_000), fileDiff(`${m}/c.js`, 40_000), fileDiff(`${m}/d.js`, 40_000)].join('\n')
    const score = scoreAsk('q', [ver('melchior', big('m')), ver('casper', big('c'))])
    expect(score.length).toBeLessThanOrEqual(ASK_LIMIT + 1_000)
    expect(score).toMatch(/Not shown[^\]]*m\/[a-d]\.js \(/)
    expect(score).toMatch(/Not shown[^\]]*c\/[a-d]\.js \(/)
    const check = checkAsk(ver('balthasar', big('m')), ver('casper', big('c')), [])
    expect(check.length).toBeLessThanOrEqual(ASK_LIMIT + 1_000)
    const merge = mergeAsk('q', ver('balthasar'), [ver('melchior', big('m')), ver('casper', big('c'))], [])
    expect(merge.length).toBeLessThanOrEqual(MERGE_ASK_LIMIT + 2_000)
    expect(merge).toContain('c/a.js')
  })

  test('checkAsk holds the whole merged diff of a version well over the old 20000 cut', () => {
    const merged = ver('balthasar', fileDiff('counter-app/src/App.jsx', 50_000))
    const p = checkAsk(merged, ver('casper', '+mine'), [])
    expect(p).toContain(merged.diff)
    expect(p).not.toContain('Not shown')
  })

  test("scoreAsk shows each other version and asks for the scores JSON", () => {
    const p = scoreAsk('Add cases', [ver('melchior'), ver('casper')])
    expect(p).toContain('Add cases')
    expect(p).toContain('<version magus="MELCHIOR" branch="magus/melchior-c1" commit="melchior123">')
    expect(p).toContain('+casper line')
    expect(p).toContain('"scores"')
    expect(p).toContain('Do not use any tool')
  })

  test("mergeAsk names each other version's branch and commit, asks for the JSON list, and lists the objections when given", () => {
    const p = mergeAsk('Add cases', ver('balthasar'), [ver('melchior'), ver('casper')], [])
    expect(p).toContain('magus/melchior-c1')
    expect(p).toContain('casper123')
    expect(p).toContain('git show')
    expect(p).toContain('"improvements"')
    expect(p).toContain('already present')
    expect(p).not.toContain('objection')
    const again = mergeAsk('Add cases', ver('balthasar'), [ver('casper')], [{ magus: 'casper', why: 'my zero case is missing' }])
    expect(again).toContain('CASPER')
    expect(again).toContain('my zero case is missing')
  })

  // R2 (user, 2026-12-04): the merge kept counter-app/ and contatore/, two copies of the same app.
  // Review I3 (spec 2026-12-04-reachable-services §5): with a port pool the integrator is told to declare the merged service.
  test('mergeAsk with a port pool names the integrator and asks for magi_declare_service; without one it does not', () => {
    const on = mergeAsk('q', ver('balthasar'), [ver('melchior')], [], true)
    expect(on).toContain('You are the integrator.')
    expect(on).toContain('If the merged result is a service the user should reach (web app, API, database), call magi_declare_service with its name, cwd and command (listening on $HOST:$PORT) before you finish; if it is no service, call it with only none: true (that drops the services you proposed in your answer).')
    for (const off of [mergeAsk('q', ver('balthasar'), [ver('melchior')], []), mergeAsk('q', ver('balthasar'), [ver('melchior')], [], false)]) {
      expect(off).not.toContain('magi_declare_service')
      expect(off).not.toContain('integrator')
    }
  })

  test('mergeAsk: when versions put the same thing in different folders, keep ONE (the best, with the others ported), not both', () => {
    const p = mergeAsk('Add cases', ver('balthasar'), [ver('melchior')], [])
    expect(p).toMatch(/same thing in different folders/)
    expect(p).toMatch(/keep ONE: the best of them, with the others' improvements ported into it/)
    expect(p).toMatch(/Do not keep both/)
  })

  test("checkAsk holds the merged diff, the list and the checker's own diff, and asks for agreement JSON", () => {
    const p = checkAsk(ver('balthasar', '+merged'), ver('casper', '+mine'), [{ from: 'casper', what: 'zero case', status: 'rejected', why: 'dup' }])
    expect(p).toContain('+merged')
    expect(p).toContain('+mine')
    expect(p).toContain('zero case')
    expect(p).toContain('dup')
    expect(p).toContain('"agreement"')
    expect(p).toContain('Do not use any tool')
  })

  test('mergeSummary for a plain folder names no branch (S-07 ruling 15)', () => {
    const sum = mergeSummary({ branch: 'magi/c1', folder: true, integrator: 'casper', list: [], files: ['a.js'] })
    expect(sum).not.toContain('magi/c1')
    expect(sum).not.toContain('branch')
    expect(sum).toContain('CASPER merged the versions into the merged version MAGI keeps of this folder (applied to the folder only when the user presses Apply): 0 applied, 0 rejected.')
  })

  test('mergeSummary names the branch and the counts, or says there is no merged version and why', () => {
    const ok = mergeSummary({
      branch: 'magi/c1',
      integrator: 'balthasar',
      files: [],
      list: [
        { from: 'casper', what: 'a', status: 'applied', why: '' },
        { from: 'melchior', what: 'b', status: 'applied', why: '' },
        { from: 'melchior', what: 'c', status: 'rejected', why: 'no' },
      ],
    })
    expect(ok).toContain('<merge_result>')
    expect(ok).toContain('magi/c1')
    expect(ok).toContain('BALTHASAR')
    expect(ok).toContain('2 applied')
    expect(ok).toContain('1 rejected')
    // Quick fix Q3: the merged result's facts reach the Synthesizer: its files and each improvement applied or rejected.
    const facts = mergeSummary({
      branch: 'magi/c1',
      integrator: 'casper',
      files: ['counter-app/src/App.jsx', 'counter-app/package.json'],
      list: [
        { from: 'melchior', what: 'reset button', status: 'applied', why: '' },
        { from: 'balthasar', what: 'own vite config', status: 'rejected', why: 'not needed' },
      ],
    })
    expect(facts).toContain('<merged_files>\ncounter-app/src/App.jsx\ncounter-app/package.json\n</merged_files>')
    expect(facts).toContain('- from MELCHIOR: reset button — applied')
    expect(facts).toContain('- from BALTHASAR: own vite config — rejected (not needed)')
    expect(facts).toContain('CASPER merged the versions on branch magi/c1: 1 applied, 1 rejected.')
    const no = mergeSummary({ blocked: 'CASPER objects after 3 rounds: zero case missing' })
    expect(no).toContain('no merged version')
    expect(no).toContain('zero case missing')
  })
})

describe('defects A1 (merge asks)', () => {
  test('S-01: the merge ask keeps what the question asks for; the check ask carries the question and scores a dropped requirement below 50', () => {
    const m = mergeAsk('Add a dark mode toggle', ver('balthasar'), [ver('melchior')], [])
    expect(m).toContain('A change the question asks for is a requirement: keep it, never reject it as not an improvement.')
    const c = checkAsk(ver('balthasar', '+merged'), ver('casper', '+mine'), [], [], { question: 'Add a dark mode toggle' })
    expect(c).toContain('<question>\nAdd a dark mode toggle\n</question>')
    expect(c).toContain('Score below 50 when the merge drops something the question requires.')
  })

  test('S-16: paths come right from the diff: a space before b/, and a quoted non-ASCII or escaped path', () => {
    const spaced = 'diff --git a/a b/c b/a b/c\nnew file mode 100644\n--- /dev/null\n+++ b/a b/c\n@@ -0,0 +1 @@\n+x'
    expect(filesOf(spaced)).toEqual(['a b/c'])
    const quoted = 'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\n--- "a/caf\\303\\251.txt"\n+++ "b/caf\\303\\251.txt"\n@@ -1 +1 @@\n-a\n+b'
    expect(filesOf(quoted)).toEqual(['café.txt'])
    // A binary or mode-only change has no ---/+++ lines: the header's two equal halves.
    expect(filesOf('diff --git a/x y.bin b/x y.bin\nBinary files a/x y.bin and b/x y.bin differ')).toEqual(['x y.bin'])
    // A deleted file: where it was.
    expect(filesOf('diff --git a/gone.js b/gone.js\ndeleted file mode 100644\n--- a/gone.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-x')).toEqual(['gone.js'])
    // A rename: where it is now.
    expect(filesOf('diff --git a/old.js b/new.js\nsimilarity index 100%\nrename from old.js\nrename to new.js')).toEqual(['new.js'])
  })

  test('review part 1 Minor 7 (S-16): a copy is named by its `copy to` line; a quoted path mixing raw multibyte text and octal escapes decodes as UTF-8', () => {
    expect(filesOf('diff --git a/a b/one.txt b/a b/two.txt\nsimilarity index 100%\ncopy from a b/one.txt\ncopy to a b/two.txt')).toEqual(['a b/two.txt'])
    expect(filesOf('diff --git "a/x" "b/\\"q\\" \\303\\251"\nsimilarity index 100%\ncopy from x\ncopy to "\\"q\\" \\303\\251"')).toEqual(['"q" é'])
    const mixed = 'diff --git "a/日本\\303\\251.txt" "b/日本\\303\\251.txt"\n--- "a/日本\\303\\251.txt"\n+++ "b/日本\\303\\251.txt"\n@@ -1 +1 @@\n-a\n+b'
    expect(filesOf(mixed)).toEqual(['日本é.txt'])
  })

  test('S-18: the score and check asks allow a read-only git show (their cut-diff notes say to use it)', () => {
    for (const p of [scoreAsk('q', [ver('melchior')]), checkAsk(ver('balthasar'), ver('casper'), [])]) {
      expect(p).toContain('Do not use any tool, except a read-only `git show <commit>` to read what a diff here leaves out.')
      expect(p).not.toMatch(/Do not use any tool\. /)
    }
  })

  test('S-19: after round 1 a check ask uses the smaller merge budget', () => {
    const big = (m: string) => [fileDiff(`${m}/a.js`, 40_000), fileDiff(`${m}/b.js`, 40_000), fileDiff(`${m}/c.js`, 40_000)].join('\n')
    expect(checkAsk(ver('balthasar', big('m')), ver('casper', big('c')), [], [], { round: 1 }).length).toBeGreaterThan(MERGE_ASK_LIMIT + 2_000)
    expect(checkAsk(ver('balthasar', big('m')), ver('casper', big('c')), [], [], { round: 2 }).length).toBeLessThanOrEqual(MERGE_ASK_LIMIT + 2_000)
  })

  test('S-20: cutDiff stays within a small limit too', () => {
    const d = Array.from({ length: 30 }, (_, k) => fileDiff(`src/file-number-${k}.ts`, 300)).join('\n')
    for (const limit of [1_000, 2_000, 5_000, 9_000]) expect(cutDiff(d, 'abc123', limit).length, String(limit)).toBeLessThanOrEqual(limit)
    expect(cutDiff('x'.repeat(5_000), 'abc123', 200).length).toBeLessThanOrEqual(200)
  })
})
