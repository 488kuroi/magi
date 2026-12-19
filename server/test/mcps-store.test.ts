import { randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { effective, maskArgs, McpStore, secretValues, urlParts as urlPartsOf, type McpEntry } from '../src/store/mcps.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
let pool: Pool
const key = randomBytes(32)
const off = { on: false, rules: null }
const entry = (over: Partial<McpEntry> = {}): Omit<McpEntry, 'id'> => ({
  name: 'github',
  connection: { command: 'gh-mcp', args: ['stdio'], env: { TOKEN: 'SECRETTOKEN9' } },
  rules: { args: ['--read-only'] },
  magi: { melchior: { on: true, rules: null }, balthasar: off, casper: { on: true, rules: { args: ['--toolsets', 'issues'] } } },
  ...over,
})

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(() => pool.end())
beforeEach(async () => {
  await pool.query('truncate mcps')
})

describe('McpStore', () => {
  test('round-trips an entry and leaves no secret in the raw row', async () => {
    const s = new McpStore(pool, key)
    const r = await s.save(entry())
    expect(r.ok).toBe(true)
    const listed = await s.list()
    expect(listed).toEqual([{ id: (r as { id: string }).id, ...entry() }])
    const raw = (await pool.query<{ secret: Buffer }>('select secret from mcps')).rows[0]!.secret
    expect(raw.includes(Buffer.from('SECRETTOKEN9'))).toBe(false)
    expect(raw.includes(Buffer.from('gh-mcp'))).toBe(false)
  })

  test.each(['', 'Github', '1gh', 'git-hub', 'git hub', 'a'.repeat(25), 'a__b', 'a___b', 'ab__'])('refuses the name %j', async (name) => {
    const r = await new McpStore(pool, key).save(entry({ name }))
    expect(r.ok).toBe(false)
    expect((await pool.query('select 1 from mcps')).rowCount).toBe(0)
  })

  test.each([
    ['an env key that breaks env -i', { connection: { command: 'gh-mcp', env: { 'BAD-KEY': 'x' } } }],
    ['an env key with a space', { connection: { command: 'gh-mcp', env: { 'A B': 'x' } } }],
    ['an env key starting with a digit', { rules: { env: { '1A': 'x' } } }],
    ['a Magus rules env key with =', { magi: { melchior: { on: true, rules: { env: { 'A=B': 'x' } } }, balthasar: off, casper: off } }],
    ['a command starting with a dash', { connection: { command: '-rf' } }],
  ] as [string, Partial<McpEntry>][])('refuses %s', async (_n, over) => {
    const r = await new McpStore(pool, key).save(entry(over))
    expect(r.ok).toBe(false)
    expect((await pool.query('select 1 from mcps')).rowCount).toBe(0)
  })

  test.each([
    ['args that are not a list of strings', { connection: { command: 'x', args: 'nope' as never } }],
    ['an arg that is not a string', { connection: { command: 'x', args: [1 as never] } }],
    ['an env value that is not a string', { connection: { command: 'x', env: { A: 5 as never } } }],
    ['headers that are not an object', { connection: { url: 'http://x', headers: ['a'] as never } }],
    ['a header value that is not a string', { rules: { headers: { A: null as never } } }],
    ['rules args that are not a list', { rules: { args: 'x' as never } }],
    ['a Magus rules env that is an array', { magi: { melchior: { on: true, rules: { env: [] as never } }, balthasar: off, casper: off } }],
    ['a URL with a backslash', { connection: { url: 'https://evil.io\\@good.io/mcp' } }],
    ['a URL with a tab', { connection: { url: 'https://good.io/mc\tp' } }],
    ['a URL with a newline', { connection: { url: 'https://good.io/mcp\n' } }],
    ['a timeoutMs of NaN', { timeoutMs: NaN }],
    ['a timeoutMs of zero', { timeoutMs: 0 }],
    ['a timeoutMs that is a string', { timeoutMs: '5000' as never }],
    ['a timeoutMs above 5 minutes', { timeoutMs: 300_001 }],
    ['a timeoutMs below 1 second', { timeoutMs: 999 }],
    ['a fractional timeoutMs', { timeoutMs: 1500.5 }],
  ] as [string, Partial<McpEntry>][])('C1: refuses %s', async (_n, over) => {
    const r = await new McpStore(pool, key).save(entry(over))
    expect(r.ok).toBe(false)
    expect((await pool.query('select 1 from mcps')).rowCount).toBe(0)
  })

  test('C1: timeoutMs is stored sealed with the entry and comes back; absent stays absent', async () => {
    const s = new McpStore(pool, key)
    const a = (await s.save(entry({ timeoutMs: 120_000 }))) as { id: string }
    const b = (await s.save(entry({ name: 'other' }))) as { id: string }
    const list = await s.list()
    expect(list.find((e) => e.id === a.id)!.timeoutMs).toBe(120_000)
    expect('timeoutMs' in list.find((e) => e.id === b.id)!).toBe(false)
  })

  test('C1: an entry that cannot be opened with this key is skipped and named on stderr, never its content', async () => {
    await new McpStore(pool, randomBytes(32)).save(entry())
    const out: string[] = []
    const w = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((c: string) => (out.push(String(c)), true)) as never
    try {
      expect(await new McpStore(pool, key).list()).toEqual([])
    } finally {
      process.stderr.write = w
    }
    expect(out.join('')).toMatch(/"github".*cannot be opened.*skipped/)
    expect(out.join('')).not.toContain('SECRETTOKEN9')
  })

  test('accepts env keys with underscores and digits', async () => {
    expect((await new McpStore(pool, key).save(entry({ connection: { command: 'x', env: { _A1_b: 'v' } } }))).ok).toBe(true)
  })

  test('accepts a 24-character name with digits and underscores', async () => {
    expect((await new McpStore(pool, key).save(entry({ name: 'a' + '1_'.repeat(11) + 'z' }))).ok).toBe(true)
  })

  test('refuses a duplicate name for the same user, allows it for another user', async () => {
    const s = new McpStore(pool, key)
    await s.save(entry())
    const dup = await s.save(entry())
    expect(dup).toEqual({ ok: false, errors: ['an MCP named "github" already exists'] })
    expect((await new McpStore(pool, key, 'other-user').save(entry())).ok).toBe(true)
    expect(await s.list()).toHaveLength(1)
  })

  test('saving with an id updates the entry, and renaming onto another name is refused', async () => {
    const s = new McpStore(pool, key)
    const a = (await s.save(entry())) as { id: string }
    await s.save(entry({ name: 'other' }))
    expect((await s.save({ ...entry({ rules: { args: ['x'] } }), id: a.id })).ok).toBe(true)
    expect((await s.list()).find((e) => e.id === a.id)!.rules).toEqual({ args: ['x'] })
    expect((await s.save({ ...entry({ name: 'other' }), id: a.id })).ok).toBe(false)
  })

  test('save with an id of another user or a missing id is refused and writes nothing', async () => {
    const s = new McpStore(pool, key)
    const a = (await s.save(entry())) as { id: string }
    const other = new McpStore(pool, key, 'other-user')
    expect((await other.save({ ...entry({ name: 'mine' }), id: a.id })).ok).toBe(false)
    expect((await s.save({ ...entry({ name: 'ghost' }), id: 'does-not-exist' })).ok).toBe(false)
    expect(await other.list()).toEqual([])
    expect((await s.list()).map((e) => e.name)).toEqual(['github'])
  })

  test('list is scoped to the user and remove deletes', async () => {
    const s = new McpStore(pool, key)
    const a = (await s.save(entry())) as { id: string }
    expect(await new McpStore(pool, key, 'other-user').list()).toEqual([])
    await new McpStore(pool, key, 'other-user').remove(a.id)
    expect(await s.list()).toHaveLength(1)
    await s.remove(a.id)
    expect(await s.list()).toEqual([])
  })
})

describe('effective', () => {
  const e: McpEntry = { id: 'i', ...entry() }
  test('off returns null', () => expect(effective(e, 'balthasar')).toBeNull())
  test('null Magus rules mean the general rules', () =>
    expect(effective(e, 'melchior')).toEqual({ command: 'gh-mcp', args: ['stdio', '--read-only'], env: { TOKEN: 'SECRETTOKEN9' } }))
  test('Magus rules replace the general ones, not mixed', () =>
    expect(effective(e, 'casper')).toEqual({ command: 'gh-mcp', args: ['stdio', '--toolsets', 'issues'], env: { TOKEN: 'SECRETTOKEN9' } }))
  test('env and headers are merged over the connection', () => {
    const u: McpEntry = { id: 'i', ...entry({ connection: { url: 'http://x', headers: { A: '1', B: '1' } }, rules: { headers: { B: '2' } } }) }
    expect(effective(u, 'melchior')).toEqual({ url: 'http://x', headers: { A: '1', B: '2' } })
  })
})

describe('secretValues (rulings R1, C5)', () => {
  const mk = (over: Partial<McpEntry>): McpEntry => ({ id: 'x', name: 'gh', connection: { command: 'gh-mcp' }, rules: {}, magi: { melchior: off, balthasar: off, casper: off }, ...over })

  test('values under secret-looking names, from the connection, the general rules and each Magus rules; never args or names', () => {
    const e = mk({
      connection: { command: 'gh-mcp', args: ['--argvalue'], env: { GITHUB_TOKEN: 'conn-env-secret' } },
      rules: { args: ['--ruleargs'], env: { API_KEY: 'rules-env-secret' }, headers: { 'X-Api-Key': 'rules-header-secret' } },
      magi: { melchior: { on: true, rules: { env: { DB_PASSWORD: 'melchior-env-secret' } } }, balthasar: { on: false, rules: { headers: { 'X-Auth': 'balthasar-header-secret' } } }, casper: { on: true, rules: null } },
    })
    const u = mk({ id: 'y', name: 'web', connection: { url: 'https://x', headers: { Authorization: 'Bearer url-header-secret' } } })
    expect(secretValues([e, u]).sort()).toEqual(['Bearer url-header-secret', 'balthasar-header-secret', 'conn-env-secret', 'melchior-env-secret', 'rules-env-secret', 'rules-header-secret', 'url-header-secret'])
  })

  test('C5: an ordinary value (a folder, a level, a list) is not redacted, however long', () => {
    const e = mk({ connection: { command: 'x', env: { ALLOWED_DIRECTORY: '/Users/someone/Projects', LOG_LEVEL: 'warn-only', GITHUB_TOOLSETS: 'issues,pull_requests' } }, rules: { headers: { Accept: 'application/json', 'X-Region': 'eu-central' } } })
    expect(secretValues([e])).toEqual([])
  })

  test('C5: a bare token after Bearer, Basic or Token is redacted too', () => {
    const e = mk({ connection: { url: 'https://x', headers: { Authorization: 'Bearer abc123tokenXYZ', Proxy: 'Basic dXNlcjpwYXNzd29yZA==' } } })
    const v = secretValues([e])
    expect(v).toContain('abc123tokenXYZ')
    expect(v).toContain('dXNlcjpwYXNzd29yZA==')
    expect(v).toContain('Bearer abc123tokenXYZ')
  })

  test('C5: when unsure, redact: a long random-looking value or a URL with a password under an innocent name', () => {
    const e = mk({ connection: { command: 'x', env: { DATABASE_URL: 'postgres://app:hunter2hunter2@db.local/app', SOMETHING: 'Zk3Jd9Qw8Lm2Xv7Rt5Bn1Hc4' } } })
    const v = secretValues([e])
    expect(v).toContain('postgres://app:hunter2hunter2@db.local/app')
    expect(v).toContain('hunter2hunter2')
    expect(v).toContain('Zk3Jd9Qw8Lm2Xv7Rt5Bn1Hc4')
  })

  test('C5: a URL connection redacts its password and its secret-looking query values, not the whole address', () => {
    const e = mk({ connection: { url: 'https://user:pw-in-url-99@mcp.example.com/sse?api_key=querysecret123&mode=fast' } })
    const v = secretValues([e])
    expect(v).toContain('pw-in-url-99')
    expect(v).toContain('querysecret123')
    expect(v).not.toContain('fast')
    expect(v.some((x) => x.startsWith('https://mcp'))).toBe(false)
  })

  test('fix round C1: redact by default: a value of 8+ characters under any other name is redacted; names that say credential always are, even short', () => {
    const e = mk({
      connection: {
        command: 'x',
        env: {
          SOMETHING: 'correct-horse-battery',
          SMTP_PASS: 'summervacation',
          MYSQL_PWD: 'Tr0ub4dor&3xyz',
          CONFLUENCE_PAT: 'abcdefghijKLMNOPqrst',
          SLACK_WEBHOOK: 'https://hooks.slack.com/services/T0001/B0001/XXXXXXXX',
          SENTRY_DSN: 'https://abcdef123456@o1.ingest.sentry.io/1',
          DB_PASS: 'pw12',
          DB_USER: 'tiny',
        },
      },
    })
    const v = secretValues([e])
    for (const x of ['correct-horse-battery', 'summervacation', 'Tr0ub4dor&3xyz', 'abcdefghijKLMNOPqrst', 'https://hooks.slack.com/services/T0001/B0001/XXXXXXXX', 'https://abcdef123456@o1.ingest.sentry.io/1', 'pw12']) expect(v).toContain(x)
    expect(v).not.toContain('tiny') // short, not under a secret name
  })

  test('fix round C1: paths, benign names, numbers and booleans stay readable; a secret name wins even over a path', () => {
    const e = mk({
      connection: { command: 'x', env: { ALLOWED_DIRECTORY: '/Users/someone/Projects', HOME_DIRS: '~/work/one:/srv/two/three', SERVER_PORT: '1234567890', DEBUG_ENABLED: 'false', SECRET_FILE: '/Users/someone/secret.json' } },
      rules: { headers: { Accept: 'application/json', 'Content-Type': 'application/json; charset=utf-8', 'User-Agent': 'my-agent/1.0' } },
    })
    expect(secretValues([e])).toEqual(['/Users/someone/secret.json'])
  })

  test('fix round I1: the raw forms of URL secrets are redacted too (%40, +)', () => {
    const e = mk({ connection: { url: 'https://u:p%40ssw0rd99@x.io/mcp?api_key=abc+def/ghi12345&other=1' } })
    const v = secretValues([e])
    for (const x of ['p%40ssw0rd99', 'p@ssw0rd99', 'abc+def/ghi12345', 'abc def/ghi12345']) expect(v).toContain(x)
  })

  test('fix round I4: args: the value after a secret-named flag, --flag=value, and a secret-looking arg are redacted; paths and plain args stay', () => {
    const e = mk({
      connection: { command: 'x', args: ['--api-key', 'sk-live-0123', '--token=tok-abc-9876', '--root', '/Users/someone/proj', '-y', 'stdio', 'Zk3Jd9Qw8Lm2Xv7Rt5Bn1Hc4'] },
      rules: { args: ['--password', 'hunter22'] },
    })
    const v = secretValues([e]).sort()
    expect(v).toEqual(['Zk3Jd9Qw8Lm2Xv7Rt5Bn1Hc4', 'hunter22', 'sk-live-0123', 'tok-abc-9876'].sort())
  })

  test('fix round N3: a URL with credentials is redacted even under a benign name', () => {
    const v = secretValues([mk({ connection: { command: 'x', env: { DB_HOST: 'postgres://u:pw1234@h/db', APP_ROOT: 'https://a:secretpw99@h.io/x' } } })])
    expect(v).toContain('pw1234')
    expect(v).toContain('secretpw99')
  })

  test('fix round N4: a value starting with / is a path only with a second / or a dot; long numbers are redacted unless the name is benign', () => {
    const v = secretValues([mk({ connection: { command: 'x', env: { CONFIG_PATH: '/aB3dEfGh9iJkLmNoPqRsTuV', ACCOUNT_PIN: '12345678', SERVER_PORT: '12345678', LOG_DIR: '/var/log/app', CONF: '/etc/app.conf' } } })])
    expect(v).toContain('/aB3dEfGh9iJkLmNoPqRsTuV')
    expect(v).toContain('12345678')
    expect(v.filter((x) => x === '12345678')).toHaveLength(1)
    expect(v).not.toContain('/var/log/app')
    expect(v).not.toContain('/etc/app.conf')
  })

  test('fix round N5: under secret names, booleans, short numbers and short words are left alone; real credentials keep a 4-character minimum', () => {
    const v = secretValues([mk({ connection: { command: 'x', env: { AUTH_ENABLED: 'true', TOKEN_TTL: '3600', SESSION_MODE: 'strict', DB_PASS: 'abcd', API_KEY: 'k3y', GH_TOKEN: 'ab12' } } })])
    expect(v.sort()).toEqual(['ab12', 'abcd'])
  })

  test('fix round N6: query values follow redact-by-default; benign keys stay; sig is a secret name', () => {
    const v = secretValues([mk({ connection: { url: 'https://x.io/mcp?sig=abcdefghijklmnop&code=qwertyuiopas&format=json-lines&lang=italiano&sig2=ab&n=12' } })])
    expect(v).toContain('abcdefghijklmnop')
    expect(v).toContain('qwertyuiopas')
    expect(v).not.toContain('json-lines')
    expect(v).not.toContain('italiano')
    expect(urlPartsOf('https://x.io/mcp?sig=abcd')).toEqual(['abcd'])
  })

  test('fix round R2-3: odd shapes are not exempt: a digitless token under a benign name, ~ or / values without a later slash, a 6+ digit number under a secret name', () => {
    const v = secretValues([
      mk({ connection: { command: 'x', env: { SLACK_HOME: 'xoxbabcdefghijklmnopqrstuv', SOMETHING: '~secret.value.here', JWT_LIKE: '/eyJhbGciOi.eyJzdWIi.sig', AUTH_CODE: '48213957', OTP_CODE_AUTH: '123456', AUTH_TTL: '3600', ALLOWED_DIRECTORY: '~/work/one', LOG_LEVEL: 'warn-only' } } }),
      mk({ id: 'u', connection: { url: 'https://x.io/mcp?type=abcdefghijklmnopqrstuvwx&format=json' } }),
    ])
    for (const x of ['xoxbabcdefghijklmnopqrstuv', '~secret.value.here', '/eyJhbGciOi.eyJzdWIi.sig', '48213957', '123456', 'abcdefghijklmnopqrstuvwx']) expect(v).toContain(x)
    for (const x of ['3600', '~/work/one', 'warn-only', 'json']) expect(v).not.toContain(x)
  })

  test('fix round R2-4: a path segment of 16+ [A-Za-z0-9_-] characters is secret even without digits', () => {
    expect(urlPartsOf('https://hooks.slack.com/services/TABCDEFGH/BABCDEFGH/abcdefghijklmnopqrstuvwx')).toEqual(['abcdefghijklmnopqrstuvwx'])
    expect(urlPartsOf('https://x.io/mcp/short-path')).toEqual([])
  })

  test('fix round 4 R3-3: a benign name exempts only paths, numbers and values of 12 characters or fewer without a letter-digit mix', () => {
    const v = secretValues([
      mk({
        connection: { command: 'x', env: { APP_HOME: '/a/b:hunter2hunter2', X_REGION: 'eu central secret pass phrase', LOG_LEVEL: 'verbose-logging', DATA_DIR: '/srv/data/x', SERVER_PORT: '1234567890', LOG_MODE: 'warn-only' } },
        rules: { headers: { Accept: 'not a media type at all' } },
      }),
    ])
    for (const x of ['/a/b:hunter2hunter2', 'eu central secret pass phrase', 'verbose-logging', 'not a media type at all']) expect(v).toContain(x)
    for (const x of ['/srv/data/x', '1234567890', 'warn-only']) expect(v).not.toContain(x)
  })

  test('fix round 4 ruling 2: media types, User-Agent product tokens, _REGION and _TOOLSETS shapes stay readable; other shapes under those names do not', () => {
    const v = secretValues([
      mk({
        connection: { command: 'x', env: { AWS_REGION: 'eu-central-1', GITHUB_TOOLSETS: 'issues,pull_requests,repos', OTHER_REGION: 'eu-central-1-secretish', MCP_TOOLSETS: 'Issues,Repos2024x' } },
        rules: { headers: { Accept: 'application/json', 'Content-Type': 'application/json; charset=utf-8', 'User-Agent': 'my-agent/1.0 node/20.1' } },
        magi: { melchior: { on: true, rules: { headers: { 'User-Agent': 'agent/Zk3Jd9Qw8Lm2Xv7Rt5Bn', 'content-type': 'application/vnd.api+json' } } }, balthasar: off, casper: off },
      }),
    ])
    for (const x of ['eu-central-1', 'issues,pull_requests,repos', 'application/json', 'application/json; charset=utf-8', 'my-agent/1.0 node/20.1', 'application/vnd.api+json']) expect(v).not.toContain(x)
    for (const x of ['eu-central-1-secretish', 'Issues,Repos2024x', 'agent/Zk3Jd9Qw8Lm2Xv7Rt5Bn']) expect(v).toContain(x)
  })

  test('fix round 4 ruling 1: -y, --yes, -q, --quiet, -v and --verbose take no value: the next arg is judged on its own', () => {
    const v = secretValues([mk({ connection: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github', '-q', 'abcdefghijklmnop', '--verbose', 'some-long-plain-word', '-v', 'Zk3Jd9Qw8Lm2Xv7Rt5Bn1Hc4'] } })])
    expect(v).toEqual(['Zk3Jd9Qw8Lm2Xv7Rt5Bn1Hc4'])
  })

  test('fix round 5 R4-1: a URL arg, a Name: value header arg and a password= part are found by offset, masked in place and redacted', () => {
    const m = (v: string) => (v.length > 8 ? '••••' + v.slice(-4) : '••••')
    const cases: [string[], string[], string[]][] = [
      [
        ['-y', 'mcp-remote', 'https://mcp.example.com/sse?api_key=abcdEFGHijkl5678', '--header', 'Authorization: Bearer sk_live_51HxyzABCdef'],
        ['-y', 'mcp-remote', 'https://mcp.example.com/sse?api_key=••••5678', '--header', 'Authorization: ••••Cdef'],
        ['abcdEFGHijkl5678', 'sk_live_51HxyzABCdef'],
      ],
      [['--header', 'Authorization:Bearer sk_live_51HxyzABCdef'], ['--header', 'Authorization:••••Cdef'], ['sk_live_51HxyzABCdef']],
      [['--header=X-Api-Key: abcdefgh12345678'], ['--header=X-Api-Key: ••••5678'], ['abcdefgh12345678']],
      [['--connection-string', 'Server=db;User Id=sa;Password=Hunter2pass!'], ['--connection-string', 'Server=db;User Id=sa;Password=••••ass!'], ['Hunter2pass!']],
    ]
    for (const [args, masked, secrets] of cases) {
      expect(maskArgs(args, m)).toEqual(masked)
      const v = secretValues([mk({ connection: { command: 'npx', args } })])
      for (const x of secrets) expect(v).toContain(x)
      for (const plain of ['mcp-remote', 'https://mcp.example.com/sse', 'Server=db']) expect(v).not.toContain(plain)
    }
  })

  test('R5-1: NAME=value args are env pairs: the value is judged under its name, masked after the =, and redacted bare', () => {
    const m = (v: string) => (v.length > 8 ? '••••' + v.slice(-4) : '••••')
    const DB = 'postgres://u:pw1234@h/db'
    const cases: [string[], string[], string[]][] = [
      [['-y', 'some-mcp', `DATABASE_URL=${DB}`], ['-y', 'some-mcp', 'DATABASE_URL=••••h/db'], [DB, 'pw1234']],
      [['run', '--env', `DATABASE_URL=${DB}`, 'img'], ['run', '--env', 'DATABASE_URL=••••h/db', 'img'], [DB, 'pw1234']],
      [['run', '-e', `DATABASE_URL=${DB}`, 'img'], ['run', '-e', 'DATABASE_URL=••••h/db', 'img'], [DB, 'pw1234']],
      [['run', '--env=DATABASE_URL=' + DB, 'img'], ['run', '--env=DATABASE_URL=••••h/db', 'img'], [DB, 'pw1234']],
      [[`DATABASE_URL=${DB}`, 'node', 'server.js'], ['DATABASE_URL=••••h/db', 'node', 'server.js'], [DB, 'pw1234']],
      [['run', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN=ghp_abcdefghijklmnop1234', 'img'], ['run', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN=••••1234', 'img'], ['ghp_abcdefghijklmnop1234']],
    ]
    for (const [args, masked, secrets] of cases) {
      expect(maskArgs(args, m)).toEqual(masked)
      const v = secretValues([mk({ connection: { command: 'x', args } })])
      for (const x of secrets) expect(v).toContain(x)
      for (const x of v) expect(x.includes('DATABASE_URL') || x.includes('GITHUB_PERSONAL')).toBe(false)
    }
    const benign = ['run', '-e', 'LOG_LEVEL=debug', '--env', 'ALLOWED_DIRECTORY=/srv/data/x', 'LOG_LEVEL=debug']
    expect(maskArgs(benign, m)).toEqual(benign)
    expect(secretValues([mk({ connection: { command: 'x', args: benign } })])).toEqual([])
  })

  test('fix round 4 R3-3: the value after any short flag is secret from 8 characters, unless it is a path or a number', () => {
    const v = secretValues([mk({ connection: { command: 'x', args: ['-k', 'abcdefghijklmnop', '-p', '/srv/data/x', '-t', '123456789', '-v', 'short'] }, rules: { args: ['-s', 'rules-short-flag-value'] } })])
    expect(v.sort()).toEqual(['abcdefghijklmnop', 'rules-short-flag-value'])
  })
})
