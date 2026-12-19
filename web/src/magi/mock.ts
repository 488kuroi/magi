// PROTOTYPE: in-memory mock data. No backend yet.
import type { MagusStatus, MagusView, Operation, ServiceMessage } from './types'

export type Scenario = 'standby' | 'working' | 'first-done' | 'needs-input' | 'failed' | 'context-high' | 'verdict-pass' | 'verdict-blocked' | 'needs-approval'

export const SCENARIOS: { key: Scenario; label: string }[] = [
  { key: 'standby', label: 'Standby' },
  { key: 'working', label: 'Deliberating' },
  { key: 'first-done', label: 'MELCHIOR waiting' },
  { key: 'needs-input', label: 'CASPER needs input' },
  { key: 'needs-approval', label: 'Approvals pending' },
  { key: 'failed', label: 'BALTHASAR failed' },
  { key: 'context-high', label: 'Context high' },
  { key: 'verdict-pass', label: 'Verdict: pass' },
  { key: 'verdict-blocked', label: 'Verdict: 2/3' },
]

export const isScenario = (s: string | null): s is Scenario => SCENARIOS.some((x) => x.key === s)

const base: MagusView[] = [
  { id: 'melchior', name: 'MELCHIOR', number: 1, role: 'Engineering', agent: 'Claude Code', provider: 'Anthropic', model: 'opus', status: 'idle', contextUsed: 0.08, tokens: 16_200, lastCheckpoint: '03:18:40' },
  { id: 'balthasar', name: 'BALTHASAR', number: 2, role: 'Product & Economics', agent: 'Claude Code', provider: 'Anthropic', model: 'sonnet', status: 'idle', contextUsed: 0.05, tokens: 9_800, lastCheckpoint: '03:18:41' },
  { id: 'casper', name: 'CASPER', number: 3, role: 'Requirements & QA', agent: 'Claude Code', provider: 'Anthropic', model: 'opus', status: 'idle', contextUsed: null, tokens: null, lastCheckpoint: null },
]

type Patch = Partial<Pick<MagusView, 'status' | 'contextUsed' | 'tokens' | 'agreement'>>

const patches: Record<Scenario, [Patch, Patch, Patch]> = {
  standby: [{}, {}, {}],
  working: [
    { status: 'working', contextUsed: 0.34, tokens: 68_000 },
    { status: 'working', contextUsed: 0.21, tokens: 42_000 },
    { status: 'working', contextUsed: null },
  ],
  'first-done': [
    { status: 'waiting', contextUsed: 0.52, tokens: 104_000 },
    { status: 'working', contextUsed: 0.38, tokens: 76_000 },
    { status: 'working', contextUsed: null },
  ],
  'needs-input': [
    { status: 'waiting', contextUsed: 0.52, tokens: 104_000 },
    { status: 'working', contextUsed: 0.44, tokens: 88_000 },
    { status: 'input', contextUsed: null },
  ],
  'needs-approval': [
    { status: 'input', contextUsed: 0.47, tokens: 94_000 },
    { status: 'working', contextUsed: 0.3, tokens: 61_000 },
    { status: 'input', contextUsed: null },
  ],
  failed: [
    { status: 'waiting', contextUsed: 0.52, tokens: 104_000 },
    { status: 'failed', contextUsed: 1, tokens: 200_000 },
    { status: 'working', contextUsed: null },
  ],
  'context-high': [
    { status: 'working', contextUsed: 0.91, tokens: 182_000 },
    { status: 'working', contextUsed: 0.63, tokens: 126_000 },
    { status: 'working', contextUsed: 0.47, tokens: 94_000 },
  ],
  'verdict-pass': [
    { status: 'pass', contextUsed: 0.58, tokens: 116_000, agreement: 92 },
    { status: 'pass', contextUsed: 0.4, tokens: 80_000, agreement: 88 },
    { status: 'pass', contextUsed: 0.52, tokens: 104_000, agreement: 74 },
  ],
  'verdict-blocked': [
    { status: 'pass', contextUsed: 0.58, tokens: 116_000, agreement: 90 },
    { status: 'pass', contextUsed: 0.4, tokens: 80_000, agreement: 85 },
    { status: 'blocked', contextUsed: 0.66, tokens: 132_000, agreement: 40 },
  ],
}

export const operationOf: Record<Scenario, Operation> = {
  standby: 'standby',
  working: 'deliberating',
  'first-done': 'deliberating',
  'needs-input': 'awaiting',
  'needs-approval': 'awaiting',
  failed: 'failed',
  'context-high': 'deliberating',
  'verdict-pass': 'approved',
  'verdict-blocked': 'rejected',
}

export function mockMagi(s: Scenario, overrides: Partial<Record<MagusView['id'], MagusStatus>>): MagusView[] {
  return base.map((m, i) => {
    const v = { ...m, ...patches[s][i] }
    const o = overrides[m.id]
    return o ? { ...v, status: o } : v
  })
}

const msg = (time: string, text: string, level: ServiceMessage['level'] = 'ok'): ServiceMessage => ({ time, text, level })

export const scenarioLog: Record<Scenario, ServiceMessage[]> = {
  standby: [msg('03:18:02', 'SYS BOOT OK'), msg('03:18:40', 'MAGI ONLINE 3/3'), msg('03:18:41', 'AWAITING QUESTION')],
  working: [
    msg('03:20:11', 'TICKET AG-3023 LOADED'),
    msg('03:20:12', 'PREFLIGHT OK · 4 AC FOUND'),
    msg('03:20:15', 'WORKTREES READY 3/3'),
    msg('03:20:16', 'DISPATCHED TO 3 MAGI'),
  ],
  'first-done': [
    msg('03:22:40', 'MELCHIOR DONE · WAITING 2/3'),
    msg('03:22:41', 'BALTHASAR WORKING'),
    msg('03:22:41', 'CASPER WORKING'),
  ],
  'needs-input': [
    msg('03:23:10', 'MELCHIOR DONE · WAITING 2/3'),
    msg('03:23:52', 'CASPER ASKS A QUESTION', 'warn'),
    msg('03:23:52', 'INPUT NEEDED: CASPER', 'warn'),
  ],
  'needs-approval': [
    msg('03:23:20', 'BALTHASAR APPROVED ON IPHONE'),
    msg('03:24:02', 'APPROVAL NEEDED: MELCHIOR', 'warn'),
    msg('03:24:31', 'APPROVAL NEEDED: CASPER', 'warn'),
    msg('03:24:40', 'APPROVAL NEEDED: MELCHIOR', 'warn'),
  ],
  failed: [
    msg('03:23:10', 'MELCHIOR DONE · WAITING 2/3'),
    msg('03:24:05', 'BALTHASAR BUDGET EXHAUSTED', 'err'),
    msg('03:24:05', 'BALTHASAR FAILED · UNRECOVERABLE', 'err'),
  ],
  'context-high': [
    msg('03:24:51', 'TESTS RUNNING (MELCHIOR)'),
    msg('03:25:30', 'BALTHASAR CTX 63%'),
    msg('03:26:02', 'MELCHIOR CTX 91% · COMPACT SOON', 'warn'),
  ],
  'verdict-pass': [
    msg('03:31:40', 'TESTS 42/42 PASS'),
    msg('03:31:58', 'CROSS REVIEW 3/3 PASS'),
    msg('03:32:01', 'VERDICT: APPROVED'),
  ],
  'verdict-blocked': [
    msg('03:31:40', 'TESTS 41/42 PASS', 'warn'),
    msg('03:31:58', 'CASPER: AC-2 NOT MET', 'err'),
    msg('03:32:01', 'VERDICT: BLOCKED 2/3', 'err'),
  ],
}

export const now = () => new Date().toTimeString().slice(0, 8)
