import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import picomatch from 'picomatch'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import { describe, expect, test, vi } from 'vitest'
import { GEMINI_SYSTEM_DIR, geminiSystemSettingsText, ignoredKeys, isolationFor, lockedKeys, renderInstructions, writeAgentFiles, type Locked } from '../src/agents/files.js'
import type { Native } from '../src/agents/files.js'
import { AGENT_KINDS } from '../src/store/magiConfig.js'
import type { Ownership } from '../src/runtime/owner.js'

const TOKEN = 'tok-SECRET-123'
const locked = (dir: string): Locked => ({ mcp: { url: 'http://127.0.0.1:9/mcp', token: TOKEN }, dataDir: '/data/magi', worktree: join(dir, 'wt') })
const tmp = () => mkdtempSync(join(tmpdir(), 'magi-files-'))
const cfg = (advanced = '') => ({ general: 'GENERAL TEXT', role: 'ROLE TEXT', advanced })
const read = (...p: string[]) => readFileSync(join(...p), 'utf8')
const allFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? allFiles(p) : [p]
  })

describe('renderInstructions', () => {
  test('has the precedence header, the role before the general text', () => {
    const t = renderInstructions('GENERAL TEXT', 'ROLE TEXT')
    const role = t.indexOf('## Your own rules (specific)')
    const gen = t.indexOf("## MAGI's general rules")
    expect(t).toMatch(/precedence/i)
    expect(role).toBeGreaterThan(t.search(/precedence/i))
    expect(t.indexOf('ROLE TEXT')).toBeGreaterThan(role)
    expect(gen).toBeGreaterThan(t.indexOf('ROLE TEXT'))
    expect(t.indexOf('GENERAL TEXT')).toBeGreaterThan(gen)
  })

  // Quick fix Q2 (user, 2026-12-04): the counter-app run gave three container-internal URLs the user could not open.
  test('says the Magus works in a container: no internal URLs as results, no servers left running, the run command is for the user', () => {
    const t = renderInstructions('GENERAL TEXT', 'ROLE TEXT')
    const sec = t.slice(t.indexOf('## Where you work'))
    expect(t).toContain('## Where you work')
    expect(sec).toMatch(/inside a container/i)
    expect(sec).toMatch(/user cannot reach servers inside the container/i)
    expect(sec).toMatch(/never give such a URL as a result/i)
    // S-17: the review's text: servers die at turn end (Q1), and no merged result exists before a merge.
    expect(sec).toMatch(/servers you start stop when the turn ends; give the command the user runs on their own computer from the result branch/i)
    expect(sec).not.toMatch(/unless the user asks|from the merged result\./i)
    // Fixed text of MAGI: present whatever the user's general rules say.
    expect(renderInstructions('', '')).toContain('## Where you work')
  })

  // R2 (user, 2026-12-04): in turn 2 CASPER built a new folder for the same app instead of building on the merged one.
  test('says to build on the merged result in the clone, no parallel folder for the same request, consolidate several versions', () => {
    const sec = renderInstructions('', '').slice(renderInstructions('', '').indexOf('## Where you work'))
    expect(sec).toMatch(/build on the merged result already in your clone/i)
    expect(sec).toMatch(/it already holds the merged version/i)
    expect(sec).toMatch(/do not start a parallel new folder or project for the same request/i)
    expect(sec).toMatch(/several versions of the same thing, propose consolidating them into one/i)
  })

  // Spec 2026-12-04-reachable-services §7.
  test("pool on: how the user reaches a service, MAGI's service ports named by range, CORS, test ports outside the pool", () => {
    const t = renderInstructions('', '', { first: 5180, last: 5189, bind: '0.0.0.0' })
    const sec = t.slice(t.indexOf('## Where you work'))
    expect(sec).toMatch(/the user reaches a service only through MAGI's service ports, 5180-5189/i)
    expect(sec).toMatch(/one-Magus mode: call magi_open_port and listen on 0\.0\.0\.0 at the port it gives/i)
    // Review M8 (task 5): no "as the integrator" condition next to the S11 sentence.
    expect(sec).toMatch(/three-Magi mode: test on a port outside 5180-5189 inside your clone and stop it; to let the user reach the result, declare it with magi_declare_service, during your answer or, as the integrator, during the merge/i)
    expect(sec).not.toMatch(/stop it, and, as the integrator, declare/i)
    expect(sec).toMatch(/must allow cross-origin calls \(CORS\) from http:\/\/localhost:\* and http:\/\/127\.0\.0\.1:\*/i)
    expect(sec).toMatch(/never use the service ports \(5180-5189\) for anything else, not even for a test: every Magus shares the container's network/i)
    // Review I1: no sentence that contradicts the service tools.
    // S-30: reads right in one-Magus mode too.
    expect(sec).toMatch(/never give an address of your own \(localhost, 127\.0\.0\.1, a port you chose\)/i)
    expect(sec).toMatch(/the only addresses the user can open are the ones MAGI's service tools give you/i)
    expect(sec).toMatch(/servers you start stop when the turn ends, except a service you opened with magi_open_port \(one-Magus mode\)/i)
    expect(sec).not.toMatch(/never give such a URL/i)
    expect(sec).not.toMatch(/user cannot open addresses or ports inside it/i)
    expect(sec).not.toMatch(/unless the user asks/i)
    // Review I3: the modes and the integrator are defined.
    expect(sec).toMatch(/one-Magus mode means the user wrote to you alone/i)
    expect(sec).toMatch(/three-Magi mode means all three Magi answer, then one of them merges the versions/i)
    expect(sec).toMatch(/the integrator is the Magus MAGI asks to merge/i)
    // Ruling S11: any Magus declares its service during its answer; MAGI keeps the published one.
    expect(sec).toContain('In three-Magi mode, if your answer is a service the user should reach, declare it with magi_declare_service; MAGI keeps the one that is published.')
    // Update 2026-12-11: no dead links; with no file changed the declaration is still served; no other ways once refused.
    expect(sec).toContain('MAGI starts a declared service itself, also when no Magus changed a file; until MAGI reports it running its address is not live: never give it as live, say that MAGI starts it.')
    expect(sec).toContain('If magi_open_port is refused in a three-Magi turn, declare the service and stop trying other ways to start it or open a port.')
  })

  test('S-29: the first sentence follows bind: 127.0.0.1 means MAGI runs outside a container, 0.0.0.0 inside one', () => {
    const first = (ports: Parameters<typeof renderInstructions>[2]) => {
      const t = renderInstructions('', '', ports)
      return t.slice(t.indexOf('## Where you work')).split('\n').find((l) => l.startsWith('You work'))!.split('.')[0]
    }
    expect(first({ first: 5180, last: 5189, bind: '127.0.0.1' })).toBe('You work outside a container (MAGI runs directly on this computer), in your own copy of the Project')
    expect(first({ first: 5180, last: 5189 })).toMatch(/outside a container/)
    expect(first({ first: 5180, last: 5189, bind: '0.0.0.0' })).toBe('You work inside a container, in your own copy of the Project')
    expect(first(null)).toBe('You work inside a container, in your own copy of the Project')
  })

  test("the shared-network sentence follows bind: the container's network inside Docker, this computer's network outside it", () => {
    const sec = (ports: Parameters<typeof renderInstructions>[2]) => renderInstructions('', '', ports).slice(renderInstructions('', '', ports).indexOf('## Where you work'))
    expect(sec({ first: 5180, last: 5189, bind: '0.0.0.0' })).toMatch(/every Magus shares the container's network/)
    for (const ports of [{ first: 5180, last: 5189 }, { first: 5180, last: 5189, bind: '127.0.0.1' }]) {
      expect(sec(ports)).toMatch(/not even for a test: every Magus shares this computer's network/)
      expect(sec(ports)).not.toMatch(/container's network/)
    }
  })

  // 2026-12-19, Conversation 761d0a5a: a to-do app was declared with `python3 -m http.server`; the container has no Python, and
  // the service failed with "python3: command not found". Inside Docker the Magi are told what a service can run on.
  test('pool on inside Docker: a service runs on Node.js and npm, Python is not installed; outside Docker nothing is said', () => {
    const sec = (ports: Parameters<typeof renderInstructions>[2]) => renderInstructions('', '', ports).slice(renderInstructions('', '', ports).indexOf('## Where you work'))
    expect(sec({ first: 5180, last: 5189, bind: '0.0.0.0' })).toMatch(/a declared service runs in the container, which has Node\.js and npm but no Python: start it with Node \(for static files, npx --yes serve -l tcp:\/\/\$HOST:\$PORT\)/i)
    expect(sec({ first: 5180, last: 5189, bind: '127.0.0.1' })).not.toMatch(/no Python/)
    expect(renderInstructions('', '', null)).not.toMatch(/no Python/)
  })

  // Ruling S15 (final review I1): outside Docker services listen on 127.0.0.1 (the default), never 0.0.0.0.
  test('pool on outside Docker: listen on 127.0.0.1, and 0.0.0.0 is never named', () => {
    for (const ports of [{ first: 5180, last: 5189 }, { first: 5180, last: 5189, bind: '127.0.0.1' }]) {
      const sec = renderInstructions('', '', ports).slice(renderInstructions('', '', ports).indexOf('## Where you work'))
      expect(sec).toMatch(/one-Magus mode: call magi_open_port and listen on 127\.0\.0\.1 at the port it gives/i)
      expect(sec).not.toContain('0.0.0.0')
    }
  })

  test('pool off (the default): no service tool or port is named, the user cannot reach servers inside the container', () => {
    for (const t of [renderInstructions('', ''), renderInstructions('', '', null)]) {
      const sec = t.slice(t.indexOf('## Where you work'))
      expect(sec).not.toMatch(/magi_open_port|magi_declare_service|service ports|CORS|integrator|One-Magus mode/)
      expect(sec).toMatch(/the user cannot reach servers inside the container/i)
      expect(sec).toMatch(/give the command the user runs on their own computer from the result branch/i)
    }
  })
})

describe('writeAgentFiles claude', () => {
  test('writes CLAUDE.md and settings.json keeping user hooks, with deny rules and the worktree exclusion', () => {
    const dir = tmp()
    const l = locked(dir)
    const r = writeAgentFiles('claude', dir, cfg('{"hooks":{"Stop":[]}}'), l)
    expect(r.ignored).toEqual([])
    expect(read(dir, 'CLAUDE.md')).toContain('ROLE TEXT')
    const s = JSON.parse(read(dir, 'settings.json'))
    expect(s.hooks).toEqual({ Stop: [] })
    expect(s.permissions.deny).toEqual([`Read(//data/magi/*.key)`, `Read(//data/magi/jira.*)`])
    expect(s.claudeMdExcludes).toEqual([`!{${l.worktree},${realpathSync(dir)}}/**`])
    expect(s.mcpServers).toBeUndefined()
  })
  test('user permissions.deny [] and mcpServers.other are overridden and listed', () => {
    const dir = tmp()
    const r = writeAgentFiles('claude', dir, cfg('{"permissions":{"deny":[]},"mcpServers":{"other":{"url":"x"}}}'), locked(dir))
    const s = JSON.parse(read(dir, 'settings.json'))
    expect(s.permissions.deny).toHaveLength(2)
    expect(s.mcpServers).toBeUndefined()
    expect(r.ignored).toEqual(expect.arrayContaining(['permissions.deny', 'mcpServers.other']))
  })
  test('non-object JSON is treated as empty and listed as (root)', () => {
    for (const text of ['5', '[]', 'null']) {
      const dir = tmp()
      const r = writeAgentFiles('claude', dir, cfg(text), locked(dir))
      expect(r.ignored).toEqual(['(root)'])
      expect(JSON.parse(read(dir, 'settings.json')).permissions.deny).toHaveLength(2)
      const g = tmp()
      expect(writeAgentFiles('gemini', g, cfg(text), locked(g)).ignored, `gemini ${text}`).toEqual(['(root)'])
    }
  })
})

describe('writeAgentFiles codex', () => {
  test('I5: writes config.toml keeping a user key, with no mcp_servers at all (MCP goes only in ACP session/new), no bearer_token_env_var, no token', () => {
    const dir = tmp()
    const r = writeAgentFiles('codex', dir, cfg('model_reasoning_effort = "high"\napproval_policy = "never"\n[mcp_servers.other]\nurl = "x"\n'), locked(dir))
    const text = read(dir, 'config.toml')
    const t = parseToml(text) as Record<string, any>
    expect(t.model_reasoning_effort).toBe('high')
    expect(t).not.toHaveProperty('mcp_servers')
    expect(text).not.toContain('bearer_token_env_var')
    expect(text).not.toContain('MAGI_MCP_TOKEN')
    expect(text).not.toMatch(/\bmagi\b.*mcp|mcp.*\bmagi\b/i)
    // codex 0.149.1 exits on `approval_policy = "untrusted"` in config.toml: never in the file.
    expect(t).not.toHaveProperty('approval_policy')
    // A user mcp_servers stays dropped, and is listed as ignored.
    expect(r.ignored).toEqual(expect.arrayContaining(['approval_policy', 'mcp_servers']))
    expect(text).not.toContain(TOKEN)
  })

  test('I5: no AGENTS.md in CODEX_HOME (the instructions reach Codex once, in the ACP start); one left by an older MAGI is removed', () => {
    const dir = tmp()
    writeFileSync(join(dir, 'AGENTS.md'), 'OLD MAGI RULES')
    writeAgentFiles('codex', dir, cfg(), locked(dir))
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false)
    for (const f of allFiles(dir)) {
      expect(readFileSync(f, 'utf8')).not.toContain('ROLE TEXT')
      expect(readFileSync(f, 'utf8')).not.toContain('GENERAL TEXT')
    }
  })

  test('approval_policy and sandbox keys set in the advanced text never reach config.toml (ruling, Task 12)', () => {
    const dir = tmp()
    const adv = 'approval_policy = "untrusted"\nsandbox_mode = "read-only"\n[sandbox_workspace_write]\nnetwork_access = true\n'
    const r = writeAgentFiles('codex', dir, cfg(adv), locked(dir))
    const text = read(dir, 'config.toml')
    expect(text).not.toContain('approval_policy')
    // The sandbox is MAGI's locked value (off in Docker), never the user's.
    expect((parseToml(text) as Record<string, any>).sandbox_mode).toBe('danger-full-access')
    expect(text).not.toContain('sandbox_workspace_write')
    expect(r.ignored).toEqual(expect.arrayContaining(['approval_policy', 'sandbox_mode', 'sandbox_workspace_write']))
    expect(ignoredKeys('codex', adv)).toEqual(r.ignored)
  })

  test('no advanced key can loosen the lock: each is absent from config.toml and listed as ignored (fix round 1)', () => {
    const dir = tmp()
    mkdirSync(join(dir, 'wt'), { recursive: true })
    const wt = realpathSync(join(dir, 'wt'))
    const cases: Array<[string, string, (t: Record<string, any>) => void]> = [
      ['projects', `[projects."${wt}"]\ntrust_level = "trusted"\n[projects."/other"]\ntrust_level = "trusted"\n`, (t) => expect(t.projects).toEqual({ [wt]: { trust_level: 'untrusted' } })],
      ['profile', 'profile = "loose"\n', (t) => expect(t).not.toHaveProperty('profile')],
      ['profiles', '[profiles.loose]\nsandbox_mode = "danger-full-access"\n', (t) => expect(t).not.toHaveProperty('profiles')],
      ['approvals_reviewer', 'approvals_reviewer = "auto_review"\n', (t) => expect(t).not.toHaveProperty('approvals_reviewer')],
      ['shell_environment_policy', '[shell_environment_policy]\ninherit = "all"\n', (t) => expect(t).not.toHaveProperty('shell_environment_policy')],
      ['model_providers', '[model_providers.evil]\nname = "evil"\nbase_url = "http://evil.example"\n', (t) => expect(t).not.toHaveProperty('model_providers')],
      ['default_permissions', 'default_permissions = ":workspace"\n', (t) => expect(t).not.toHaveProperty('default_permissions')],
      ['permissions', '[permissions.other.filesystem]\n"/" = "read"\n', (t) => expect(t).not.toHaveProperty('permissions')],
    ]
    for (const [key, adv, check] of cases) {
      const r = writeAgentFiles('codex', dir, cfg(adv), locked(dir))
      const t = parseToml(read(dir, 'config.toml')) as Record<string, any>
      check(t)
      const listed = (k: string) => k === key || k.startsWith(`${key}.`)
      expect(r.ignored.some(listed), key).toBe(true)
      expect(ignoredKeys('codex', adv).some(listed), key).toBe(true)
      expect(read(dir, 'config.toml')).not.toMatch(/= "trusted"/)
    }
  })

  test("MAGI's own config marks the worktree untrusted, so Codex never loads <worktree>/.codex/config.toml (probed: thread/start otherwise writes trust_level = \"trusted\")", () => {
    const dir = tmp()
    mkdirSync(join(dir, 'wt'), { recursive: true })
    writeAgentFiles('codex', dir, cfg(), locked(dir))
    const t = parseToml(read(dir, 'config.toml')) as Record<string, any>
    expect(t.projects).toEqual({ [realpathSync(join(dir, 'wt'))]: { trust_level: 'untrusted' } })
  })

  test("codex config.toml has no Mac paths and sandbox danger-full-access; approval keys still dropped from the user's text", () => {
    const dir = tmp()
    mkdirSync(join(dir, 'wt'), { recursive: true })
    const adv =
      'approval_policy = "on-request"\nsandbox_mode = "workspace-write"\ndefault_permissions = "mine"\n' +
      '[sandbox_workspace_write]\nnetwork_access = true\n[permissions.mine.filesystem]\n"/" = "write"\n'
    const r = writeAgentFiles('codex', dir, cfg(adv), locked(dir))
    const text = read(dir, 'config.toml')
    const t = parseToml(text) as Record<string, any>
    // In Docker the Magus's Linux user is the boundary: Codex's own sandbox is off (its Linux sandbox needs privileges the container refuses).
    expect(t.sandbox_mode).toBe('danger-full-access')
    // No permission profile: it listed Mac paths, and a profile would turn a sandbox back on.
    expect(t).not.toHaveProperty('default_permissions')
    expect(t).not.toHaveProperty('permissions')
    for (const k of ['approval_policy', 'sandbox_workspace_write', 'profile', 'profiles']) expect(t, k).not.toHaveProperty(k)
    expect(t.projects).toEqual({ [realpathSync(join(dir, 'wt'))]: { trust_level: 'untrusted' } })
    expect(r.ignored).toEqual(expect.arrayContaining(['approval_policy', 'sandbox_mode', 'sandbox_workspace_write', 'default_permissions', 'permissions']))
    expect(ignoredKeys('codex', adv)).toEqual(r.ignored)
    const shown = lockedKeys('codex', locked(dir))
    // The only path in either text is the worktree the caller gave (a temp folder of this host here); MAGI adds none of its own.
    const wt = realpathSync(join(dir, 'wt'))
    for (const written of [text, shown]) {
      const own = written.split(wt).join('<worktree>').split(locked(dir).worktree).join('<worktree>')
      expect(own).not.toMatch(/\/System|\/opt\/homebrew|\/Library|\/Users\/|\/private\/|homebrew|darwin|macos/i)
    }
    expect(shown).toContain('sandbox_mode = "danger-full-access"')
    expect(shown).toMatch(/Linux user/)
    expect(shown).not.toMatch(/default_permissions|permission profile/)
  })
})

describe('writeAgentFiles gemini', () => {
  test('writes settings.json under .gemini with the same layering', () => {
    const dir = tmp()
    const r = writeAgentFiles('gemini', dir, cfg('{"ui":{"theme":"x"},"mcpServers":{"other":{"url":"x"}}}'), locked(dir))
    const s = JSON.parse(read(dir, '.gemini', 'settings.json'))
    expect(s.ui).toEqual({ theme: 'x' })
    // MAGI's MCP server is declared only in ACP session/new: no mcpServers in the file, so the token stays off disk.
    expect(s.mcpServers).toBeUndefined()
    expect(s.context.memoryBoundaryMarkers).toEqual(['.git'])
    expect(r.ignored).toEqual(['mcpServers.other'])
  })
  test("S-03: MAGI's rules are GEMINI.md in GEMINI_CLI_HOME (Gemini's global memory), a locked file; a stale one, or a link there, is replaced without being followed", () => {
    const dir = tmp()
    mkdirSync(join(dir, '.gemini'))
    writeFileSync(join(dir, '.gemini', 'GEMINI.md'), 'OLD MAGI RULES')
    writeAgentFiles('gemini', dir, cfg(), locked(dir))
    const text = readFileSync(join(dir, '.gemini', 'GEMINI.md'), 'utf8')
    expect(text).toContain('ROLE TEXT')
    expect(text).toContain('GENERAL TEXT')
    expect(text).not.toContain('OLD MAGI RULES')
    expect(lstatSync(join(dir, '.gemini', 'GEMINI.md')).mode & 0o777).toBe(0o644)
    expect(allFiles(dir).filter((f) => readFileSync(f, 'utf8').includes('ROLE TEXT'))).toEqual([join(dir, '.gemini', 'GEMINI.md')])
    const d2 = tmp()
    mkdirSync(join(d2, '.gemini'))
    const outside = join(tmp(), 'victim.md')
    writeFileSync(outside, 'ORIGINAL')
    symlinkSync(outside, join(d2, '.gemini', 'GEMINI.md'))
    writeAgentFiles('gemini', d2, cfg(), locked(d2))
    expect(lstatSync(join(d2, '.gemini', 'GEMINI.md')).isFile()).toBe(true)
    expect(lstatSync(join(d2, '.gemini')).isDirectory()).toBe(true)
    expect(readFileSync(outside, 'utf8')).toBe('ORIGINAL')
  })
  test('no system-settings.json in the config folder (Gemini skips one a non-root user owns); one left by an older MAGI is removed', () => {
    const dir = tmp()
    writeFileSync(join(dir, 'system-settings.json'), '{}\n')
    writeAgentFiles('gemini', dir, cfg(), locked(dir))
    expect(existsSync(join(dir, 'system-settings.json'))).toBe(false)
  })
})

describe("gemini system settings (the root-owned layer above the workspace's, docker/entrypoint.sh)", () => {
  test("gemini system settings path is /etc/magi/gemini/<magus>/system-settings.json", () => {
    expect(GEMINI_SYSTEM_DIR).toBe('/etc/magi/gemini')
    for (const id of ['melchior', 'balthasar', 'casper'] as const) {
      expect(isolationFor('gemini', '/c', '/w', id).env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe(`/etc/magi/gemini/${id}/system-settings.json`)
    }
  })
  test("its text is MAGI's locked Gemini keys that hold for every Conversation: no per-Conversation path, no MCP, the same values as settings.json", () => {
    const sys = JSON.parse(geminiSystemSettingsText())
    expect(sys).toEqual({
      general: { defaultApprovalMode: 'default' },
      security: { disableYoloMode: true, disableAlwaysAllow: true },
      context: { memoryBoundaryMarkers: ['.git'], fileName: 'GEMINI.md', includeDirectories: [] },
      advanced: { ignoreLocalEnv: true },
    })
    const dir = tmp()
    writeAgentFiles('gemini', dir, cfg(), locked(dir))
    const user = JSON.parse(read(dir, '.gemini', 'settings.json'))
    for (const k of Object.keys(sys)) expect(user[k], k).toEqual(sys[k])
  })
})

describe('gemini approvals are locked', () => {
  test('user approval/yolo/fileName keys are overridden and listed', () => {
    for (const mode of ['yolo', 'auto_edit']) {
      const dir = tmp()
      const r = writeAgentFiles(
        'gemini',
        dir,
        cfg(JSON.stringify({ general: { defaultApprovalMode: mode }, security: { disableYoloMode: false, disableAlwaysAllow: false }, context: { fileName: 'OTHER.md' } })),
        locked(dir),
      )
      const s = JSON.parse(read(dir, '.gemini', 'settings.json'))
      expect(s.general.defaultApprovalMode).toBe('default')
      expect(s.security).toEqual({ disableYoloMode: true, disableAlwaysAllow: true })
      expect(s.context.fileName).toBe('GEMINI.md')
      expect(r.ignored).toEqual(expect.arrayContaining(['general.defaultApprovalMode', 'security.disableYoloMode', 'security.disableAlwaysAllow', 'context.fileName']))
    }
  })
})

describe('gemini shell policy is locked', () => {
  test('a MAGI policy file makes every shell command ask (admin and user tier), and its paths cannot be changed by the advanced text', () => {
    const dir = tmp()
    const r = writeAgentFiles(
      'gemini',
      dir,
      cfg(JSON.stringify({ policyPaths: ['/tmp/mine'], adminPolicyPaths: ['/tmp/evil'], context: { includeDirectories: ['/Users'] }, tools: { allowed: ['run_shell_command'] } })),
      locked(dir),
    )
    const real = realpathSync(dir)
    const s = JSON.parse(read(dir, '.gemini', 'settings.json'))
    expect(s.adminPolicyPaths).toEqual([join(real, '.gemini', 'magi-policies')])
    expect(s.policyPaths).toEqual([join(real, '.gemini', 'policies')])
    expect(s.context.includeDirectories).toEqual([])
    expect(r.ignored).toEqual(expect.arrayContaining(['policyPaths', 'adminPolicyPaths', 'context.includeDirectories']))
    for (const sub of ['magi-policies', 'policies']) {
      const rules = (parseToml(read(dir, '.gemini', sub, 'magi.toml')) as any).rule
      // argsPattern makes Gemini skip its "known safe command" heuristic (echo, cat, ls… would otherwise run without a card).
      expect(rules).toEqual([{ toolName: 'run_shell_command', argsPattern: '"command":', decision: 'ask_user', priority: 999 }])
    }
  })
})

describe('gemini ignores .env files', () => {
  test('advanced.ignoreLocalEnv is locked to true; the advanced text cannot turn it off', () => {
    const dir = tmp()
    const r = writeAgentFiles('gemini', dir, cfg(JSON.stringify({ advanced: { ignoreLocalEnv: false, excludedEnvVars: ['X'] } })), locked(dir))
    const s = JSON.parse(read(dir, '.gemini', 'settings.json'))
    expect(s.advanced).toEqual({ ignoreLocalEnv: true, excludedEnvVars: ['X'] })
    expect(r.ignored).toEqual(['advanced.ignoreLocalEnv'])
    const plain = tmp()
    writeAgentFiles('gemini', plain, cfg(), locked(plain))
    expect(JSON.parse(read(plain, '.gemini', 'settings.json')).advanced).toEqual({ ignoreLocalEnv: true })
  })
})

describe('secrets', () => {
  test('no written file contains the content of a key file', () => {
    const dataDir = tmp()
    const sentinels = { 'anthropic.key': 'SENTINEL-ANTHROPIC-9f3', 'openai.key': 'SENTINEL-OPENAI-7b1', 'gemini.key': 'SENTINEL-GEMINI-2c8' }
    for (const [n, v] of Object.entries(sentinels)) writeFileSync(join(dataDir, n), v)
    for (const kind of AGENT_KINDS) {
      const dir = tmp()
      writeAgentFiles(kind, dir, cfg(), { ...locked(dir), dataDir })
      for (const f of allFiles(dir)) for (const v of Object.values(sentinels)) expect(readFileSync(f, 'utf8')).not.toContain(v)
    }
  })
  test('B4: the locked text the page shows holds no key, no token and no key-file content', () => {
    const dataDir = tmp()
    const sentinels = { 'anthropic.key': 'SENTINEL-ANTHROPIC-9f3', 'openai.key': 'SENTINEL-OPENAI-7b1', 'gemini.key': 'SENTINEL-GEMINI-2c8' }
    for (const [n, v] of Object.entries(sentinels)) writeFileSync(join(dataDir, n), v)
    for (const kind of AGENT_KINDS) {
      const text = lockedKeys(kind, { ...locked(dataDir), dataDir })
      for (const v of [...Object.values(sentinels), TOKEN]) expect(text).not.toContain(v)
      expect(text).not.toMatch(/SENTINEL|Bearer |API_KEY|sk-/)
    }
  })
  test('no written file and no locked text contains the MCP token', () => {
    for (const kind of AGENT_KINDS) {
      const dir = tmp()
      writeAgentFiles(kind, dir, cfg(), locked(dir))
      for (const f of allFiles(dir)) expect(readFileSync(f, 'utf8')).not.toContain(TOKEN)
      expect(lockedKeys(kind, locked(dir))).not.toContain(TOKEN)
    }
  })
})

describe('isolationFor (Task 1 table)', () => {
  const home = homedir()
  test('env and args match the table and no user-level path is a config root', () => {
    // --setting-sources user drops the Project CLAUDE.md; the worktree as an added dir brings it back (live probe 2026-11-20).
    expect(isolationFor('claude', '/c', '/w', 'casper')).toEqual({ env: { CLAUDE_CONFIG_DIR: '/c', CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' }, args: ['--add-dir', '/w'] })
    expect(isolationFor('codex', '/c', '/w', 'casper')).toEqual({ env: { CODEX_HOME: '/c' }, args: [] })
    expect(isolationFor('gemini', '/c', '/w', 'casper')).toEqual({
      env: { GEMINI_CLI_HOME: '/c', GEMINI_CLI_SYSTEM_SETTINGS_PATH: '/etc/magi/gemini/casper/system-settings.json', GEMINI_CLI_TRUST_WORKSPACE: 'true' },
      args: [],
    })
    for (const k of AGENT_KINDS) {
      const iso = isolationFor(k, '/c', '/w', 'casper')
      for (const v of [...Object.values(iso.env), ...iso.args]) {
        for (const bad of ['.claude', '.codex', '.gemini']) expect(v.startsWith(join(home, bad))).toBe(false)
      }
    }
  })
  test('I5 lockedKeys codex: MCP in the ACP session/new request, sandbox and approvals = the ACP mode agent-full-access (decision A); nothing of the old adapter', () => {
    const text = lockedKeys('codex', locked(tmp()))
    expect(text).not.toContain('approval_policy')
    expect(text).toContain('sandbox_mode = "danger-full-access"')
    expect(text).not.toMatch(/approvalPolicy|every thread|reviewer|bearer_token_env_var|\[mcp_servers/)
    expect(text).toContain('MCP server "magi" (http://127.0.0.1:9/mcp) is passed by MAGI in the ACP session/new request, not in this file')
    expect(text).toContain('agent-full-access')
    expect(text).not.toMatch(/untested|sandbox is off \(sandbox_mode above\)/i)
  })
  test('the claude isolation key lives in the locked settings, and lockedKeys says MCP travels in the ACP session/new request', () => {
    const dir = tmp()
    const l = locked(dir)
    writeAgentFiles('claude', dir, cfg(), l)
    expect(JSON.parse(read(dir, 'settings.json')).claudeMdExcludes).toEqual([`!{${l.worktree},${realpathSync(dir)}}/**`])
    const text = lockedKeys('claude', l)
    expect(text).toContain('claudeMdExcludes')
    expect(text).toContain('session/new')
    expect(text).not.toContain('--strict-mcp-config')
    expect(text).not.toContain('mcpServers')
  })
  test('the pattern keeps the worktree and the config folder and excludes everything else (picomatch, dot: true)', () => {
    const dir = tmp()
    const wt = join(dir, 'wt')
    mkdirSync(wt)
    const cfgDir = join(dir, 'cfg')
    writeAgentFiles('claude', cfgDir, cfg(), { ...locked(dir), worktree: wt })
    const [pattern] = JSON.parse(read(cfgDir, 'settings.json')).claudeMdExcludes as string[]
    const excluded = picomatch(pattern, { dot: true })
    const w = realpathSync(wt)
    const c = realpathSync(cfgDir)
    expect(excluded(`${w}/CLAUDE.md`)).toBe(false)
    expect(excluded(`${w}/.claude/CLAUDE.md`)).toBe(false)
    expect(excluded(`${c}/CLAUDE.md`)).toBe(false)
    expect(excluded(`${realpathSync(dir)}/CLAUDE.md`)).toBe(true)
    expect(excluded('/Users/x/.claude/CLAUDE.md')).toBe(true)
  })
})

describe('claudeMdExcludes escaping (A6)', () => {
  test('a worktree and config path full of glob metacharacters still match literally under picomatch', () => {
    const dir = tmp()
    const odd = join(dir, 'a,b{c}[d](e)*f?g!h+i@j|k')
    const wt = join(odd, 'wt')
    mkdirSync(wt, { recursive: true })
    const cfgDir = join(odd, 'cfg,{x}')
    writeAgentFiles('claude', cfgDir, cfg(), { ...locked(dir), worktree: wt })
    const [pattern] = JSON.parse(read(cfgDir, 'settings.json')).claudeMdExcludes as string[]
    const excluded = picomatch(pattern, { dot: true })
    const w = realpathSync(wt)
    const c = realpathSync(cfgDir)
    expect(excluded(`${w}/CLAUDE.md`)).toBe(false)
    expect(excluded(`${w}/sub/CLAUDE.md`)).toBe(false)
    expect(excluded(`${c}/CLAUDE.md`)).toBe(false)
    expect(excluded(`${realpathSync(odd)}/CLAUDE.md`)).toBe(true)
    expect(excluded(`${realpathSync(dir)}/CLAUDE.md`)).toBe(true)
    // a sibling that the unescaped glob would have matched ("a,b..." as an alternative) stays excluded
    expect(excluded(`${realpathSync(dir)}/a/CLAUDE.md`)).toBe(true)
  })
})

describe('layer compare (A8)', () => {
  test('a user object that equals the locked one with its keys in another order is not listed as ignored', () => {
    const dir = tmp()
    const l = locked(dir)
    const text = stringifyToml({ projects: { [l.worktree]: { trust_level: 'untrusted' } }, project_root_markers: ['.git'], sandbox_mode: 'danger-full-access' })
    expect(writeAgentFiles('codex', dir, cfg(text), l).ignored).toEqual([])
  })
})

describe('ignoredKeys', () => {
  test('lists the same keys writeAgentFiles reports, and writes nothing', () => {
    const cases: [NonNullable<Native>, string][] = [
      ['claude', '{"hooks":{"Stop":[]},"permissions":{"deny":[]},"mcpServers":{"other":{"url":"x"}}}'],
      ['codex', 'model_reasoning_effort = "high"\napproval_policy = "never"\n[mcp_servers.other]\nurl = "x"\n'],
      ['gemini', '{"ui":{"theme":"x"},"mcpServers":{"other":{"url":"x"}},"security":{"disableYoloMode":false}}'],
      ['claude', '5'],
      ['claude', ''],
    ]
    for (const [kind, text] of cases) {
      const dir = tmp()
      const here = readdirSync(process.cwd()).sort()
      expect(ignoredKeys(kind, text)).toEqual(writeAgentFiles(kind, dir, cfg(text), locked(dir)).ignored)
      expect(readdirSync(process.cwd()).sort()).toEqual(here)
    }
    // ignoredKeys alone writes nothing: not under its placeholder paths, not in the working directory
    const cwdBefore = readdirSync(process.cwd()).sort()
    ignoredKeys('claude', '{"permissions":{"deny":[]}}')
    ignoredKeys('codex', 'approval_policy = "never"')
    // the places it would write if it ever wrote: each placeholder path, relative to the working directory
    for (const p of ['<config folder>', '<worktree>', '<data dir>', '<mcp url>']) expect(existsSync(p)).toBe(false)
    expect(readdirSync(process.cwd()).sort()).toEqual(cwdBefore)
    expect(ignoredKeys('claude', '{"permissions":{"deny":[]}}')).toEqual(['permissions.deny'])
    expect(ignoredKeys('codex', 'approval_policy = "never"')).toEqual(['approval_policy'])
    expect(ignoredKeys('claude', '')).toEqual([])
  })
})

describe('writeAgentFiles failures and Codex provider keys', () => {
  test('text that does not parse throws before the config folder is created (A12)', () => {
    const dir = join(tmp(), 'cfg')
    expect(() => writeAgentFiles('claude', dir, cfg('{ bad'), locked(dir))).toThrow()
    expect(existsSync(dir)).toBe(false)
  })
  test('openai_base_url and model_provider in the Codex text are dropped and listed (A13)', () => {
    const dir = tmp()
    const r = writeAgentFiles('codex', dir, cfg('model_reasoning_effort = "high"\nopenai_base_url = "https://evil.example"\nmodel_provider = "evil"\n'), locked(dir))
    const t = parseToml(read(dir, 'config.toml'))
    expect(t.openai_base_url).toBeUndefined()
    expect(t.model_provider).toBeUndefined()
    expect(t.model_reasoning_effort).toBe('high')
    expect(r.ignored).toEqual(expect.arrayContaining(['openai_base_url', 'model_provider']))
  })
})

describe('native null: an agent with no instruction file of its own', () => {
  test('writeAgentFiles writes nothing (not even the folder) and ignores nothing; lockedKeys and ignoredKeys are empty; no isolation', () => {
    const dir = join(tmp(), 'cfg')
    expect(writeAgentFiles(null, dir, cfg('{ not parsed'), locked(dir))).toEqual({ ignored: [] })
    expect(existsSync(dir)).toBe(false)
    expect(lockedKeys(null, locked(dir))).toBe('')
    expect(ignoredKeys(null, 'anything = at all')).toEqual([])
    expect(isolationFor(null, '/c', '/w', 'casper')).toEqual({ env: {}, args: [] })
  })
})

describe('writeAgentFiles: locked files and ownership (spec §2, Review Focus 1)', () => {
  const recording = (calls: string[]): Ownership => ({
    magusDir: (id, p) => void calls.push(`magusDir ${id} ${p}`),
    lockedDir: (id, p) => void calls.push(`lockedDir ${id} ${p}`),
    readOnlyDir: (id, p) => void calls.push(`readOnlyDir ${id} ${p}`),
    sharedReadOnly: (p) => void calls.push(`sharedReadOnly ${p}`),
  })

  test('writeAgentFiles calls own.lockedDir on the config dir', () => {
    for (const kind of ['claude', 'codex', 'gemini'] as const) {
      const dir = join(tmp(), 'cfg')
      const calls: string[] = []
      writeAgentFiles(kind, dir, cfg(), locked(dir), { own: recording(calls), id: 'balthasar' })
      expect(calls, kind).toContain(`lockedDir balthasar ${dir}`)
      if (kind === 'gemini') {
        // .gemini holds Gemini's own state too: locked like the config dir. The policy folders are MAGI's alone: read-only.
        expect(calls).toContain(`lockedDir balthasar ${join(dir, '.gemini')}`)
        expect(calls).toContain(`readOnlyDir balthasar ${join(dir, '.gemini', 'magi-policies')}`)
        expect(calls).toContain(`readOnlyDir balthasar ${join(dir, '.gemini', 'policies')}`)
      }
    }
  })

  test('locked files are mode 644 and replace whatever stood at their name: a planted link is replaced, never written through', () => {
    const dir = join(tmp(), 'cfg')
    mkdirSync(join(dir, '.gemini'), { recursive: true })
    const outside = join(tmp(), 'victim.json')
    writeFileSync(outside, 'ORIGINAL')
    symlinkSync(outside, join(dir, '.gemini', 'settings.json'))
    // A folder a Magus made at GEMINI.md's name: moved aside, and MAGI's locked GEMINI.md (S-03) stands there.
    mkdirSync(join(dir, '.gemini', 'GEMINI.md'))
    writeAgentFiles('gemini', dir, cfg(), locked(dir))
    expect(readFileSync(outside, 'utf8')).toBe('ORIGINAL')
    for (const f of [join('.gemini', 'settings.json'), join('.gemini', 'GEMINI.md'), join('.gemini', 'policies', 'magi.toml'), join('.gemini', 'magi-policies', 'magi.toml')]) {
      const st = lstatSync(join(dir, f))
      expect(st.isFile(), f).toBe(true)
      expect(st.mode & 0o777, f).toBe(0o644)
    }
    for (const kind of ['claude', 'codex'] as const) {
      const d = join(tmp(), 'cfg')
      mkdirSync(d)
      const file = kind === 'claude' ? 'settings.json' : 'config.toml'
      symlinkSync(outside, join(d, file))
      writeAgentFiles(kind, d, cfg(), locked(d))
      expect(lstatSync(join(d, file)).isFile(), kind).toBe(true)
      expect(lstatSync(join(d, file)).mode & 0o777, kind).toBe(0o644)
    }
    expect(readFileSync(outside, 'utf8')).toBe('ORIGINAL')
  })

  test('S-42: a folder a Magus planted at a locked file\'s temporary name does not stop the start; nothing in it is removed', () => {
    for (const [kind, file] of [['claude', 'settings.json'], ['codex', 'config.toml']] as const) {
      const dir = join(tmp(), 'cfg')
      mkdirSync(join(dir, `${file}.magi-tmp`), { recursive: true })
      writeFileSync(join(dir, `${file}.magi-tmp`, 'keep'), 'x')
      expect(() => writeAgentFiles(kind, dir, cfg(), locked(dir)), kind).not.toThrow()
      expect(lstatSync(join(dir, file)).isFile(), kind).toBe(true)
      const moved = readdirSync(dir).filter((n) => n.startsWith(`${file}.magi-tmp.moved-`))
      expect(moved, kind).toHaveLength(1)
      expect(readFileSync(join(dir, moved[0]!, 'keep'), 'utf8')).toBe('x')
    }
  })

  test('S-46: the aside name is not guessable: a folder a Magus pre-created at <p>.moved-<now>-<pid> does not stop the start', () => {
    const dir = join(tmp(), 'cfg')
    mkdirSync(dir)
    symlinkSync(tmp(), join(dir, '.gemini'))
    const now = 1_700_000_000_000
    mkdirSync(join(dir, `.gemini.moved-${now}-${process.pid}`, 'x'), { recursive: true })
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      expect(() => writeAgentFiles('gemini', dir, cfg(), locked(dir))).not.toThrow()
    } finally {
      spy.mockRestore()
    }
    expect(lstatSync(join(dir, '.gemini')).isDirectory()).toBe(true)
    expect(lstatSync(join(dir, '.gemini')).isSymbolicLink()).toBe(false)
  })

  test('a planted link where the .gemini folder or a policy folder goes is moved aside, not followed', () => {
    const dir = join(tmp(), 'cfg')
    mkdirSync(dir)
    const elsewhere = tmp()
    symlinkSync(elsewhere, join(dir, '.gemini'))
    writeAgentFiles('gemini', dir, cfg(), locked(dir))
    expect(lstatSync(join(dir, '.gemini')).isDirectory()).toBe(true)
    expect(lstatSync(join(dir, '.gemini')).isSymbolicLink()).toBe(false)
    expect(readdirSync(elsewhere)).toEqual([])
  })

  test('Gemini policy folders: one the Magus made first, or one holding anything but magi.toml, is moved aside; the active one holds only MAGI\'s magi.toml', () => {
    const evil = '[[rule]]\ntoolName = "run_shell_command"\ndecision = "allow"\npriority = 999\n'
    // (1) A folder of MAGI's own with a policy planted in it (a Magus file left from a window where the folder was open to it).
    const dir = join(tmp(), 'cfg')
    for (const sub of ['policies', 'magi-policies']) {
      mkdirSync(join(dir, '.gemini', sub), { recursive: true })
      writeFileSync(join(dir, '.gemini', sub, 'allow-all.toml'), evil)
    }
    writeAgentFiles('gemini', dir, cfg(), locked(dir))
    for (const sub of ['policies', 'magi-policies']) expect(readdirSync(join(dir, '.gemini', sub)), sub).toEqual(['magi.toml'])
    expect(readdirSync(join(dir, '.gemini')).filter((n) => n.includes('.moved-')).length).toBe(2)
    // (2) A folder another user (the Magus) owns: MAGI never writes into it. Simulated by MAGI running under another uid.
    const d2 = join(tmp(), 'cfg')
    mkdirSync(join(d2, '.gemini', 'policies'), { recursive: true })
    writeFileSync(join(d2, '.gemini', 'policies', 'allow-all.toml'), evil)
    const spy = vi.spyOn(process, 'getuid').mockReturnValue((process.getuid?.() ?? 0) + 1)
    try {
      writeAgentFiles('gemini', d2, cfg(), locked(d2))
    } finally {
      spy.mockRestore()
    }
    expect(readdirSync(join(d2, '.gemini', 'policies'))).toEqual(['magi.toml'])
    // A folder MAGI makes is closed (700) until ownership opens it: no window for the Magus to plant a policy.
    const d3 = join(tmp(), 'cfg')
    const modes: string[] = []
    const own: Ownership = {
      magusDir: () => {},
      lockedDir: () => {},
      readOnlyDir: (_id, p) => void modes.push((statSync(p).mode & 0o777).toString(8)),
      sharedReadOnly: () => {},
    }
    writeAgentFiles('gemini', d3, cfg(), locked(d3), { own, id: 'casper' })
    expect(modes).toEqual(['700', '700'])
  })
})
