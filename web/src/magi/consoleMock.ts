// PROTOTYPE: mock console stream per scenario.
import type { Attachment } from './attachments'
import type { Scenario } from './mock'
import type { MagusId } from './types'

export type ConsoleEntry = (
  /** `startFailed`: the line of a Magus that could not start (server `start-failed`), dropped once it starts. */
  | { kind: 'system'; text: string; startFailed?: MagusId }
  | { kind: 'user'; text: string; to: MagusId | 'all'; files?: Attachment[] }
  | { kind: 'say'; magus: MagusId; text: string }
  | { kind: 'ask'; magus: MagusId; text: string }
  | { kind: 'fail'; magus: MagusId; text: string }
  | { kind: 'tool'; magus: MagusId; call: string; result: string; ok: boolean }
  | { kind: 'verdict'; text: string; ok: boolean }
  /** PROTOTYPE (ticket 14): approval request, rendered by the active variant. */
  | { kind: 'approval'; magus: MagusId; id: string }
  /** PROTOTYPE (live Magi): the Synthesizer's single reply to the operator. */
  | { kind: 'synth'; text: string }
) & {
  /** PROTOTYPE (live Magi): 'all' = only in the ALL view, 'tab' = only in the Magus's own tab. Unset = both. */
  only?: 'all' | 'tab'
}

const ready: ConsoleEntry = { kind: 'system', text: 'MAGI ready · 3/3 Magi online · project MAGI_SYS' }
const ask: ConsoleEntry = { kind: 'user', to: 'all', text: 'Fix AG-3023: the CSV export loses the original timezone.' }
const deliberation: ConsoleEntry[] = [
  ready,
  ask,
  { kind: 'tool', magus: 'casper', call: 'Read(AG-3023)', result: '4 acceptance criteria found', ok: true },
  { kind: 'say', magus: 'casper', text: 'AC-2 is the core: exported timestamps must keep the source offset, including across DST changes.' },
  { kind: 'tool', magus: 'melchior', call: 'Read(src/export/csv.ts)', result: 'Read 182 lines', ok: true },
  { kind: 'say', magus: 'melchior', text: 'The writer calls toISOString(), which converts to UTC. Writing a failing test first.' },
  { kind: 'say', magus: 'balthasar', text: 'Keeping the offset changes no downstream consumer. Normalising to UTC would break two reports. Prefer keeping it.' },
]
const testing: ConsoleEntry[] = [
  ...deliberation,
  { kind: 'tool', magus: 'melchior', call: 'Bash(npm test -- export)', result: '41 passed · 1 failed (dst-boundary.spec.ts)', ok: false },
  { kind: 'say', magus: 'melchior', text: 'Red as expected. Context at 91%: compacting after this step.' },
]

const firstDone: ConsoleEntry[] = [
  ...deliberation,
  { kind: 'tool', magus: 'melchior', call: 'Bash(npm test)', result: '42 passed', ok: true },
  { kind: 'say', magus: 'melchior', text: 'Done. Report written. Waiting for BALTHASAR and CASPER.' },
]

export const consoleLog: Record<Scenario, ConsoleEntry[]> = {
  standby: [ready],
  working: deliberation,
  'first-done': firstDone,
  'needs-input': [
    ...firstDone,
    { kind: 'ask', magus: 'casper', text: 'AC-3 says "keep the original timezone" but does not say what to do for naive timestamps with no offset. Assume UTC, or reject the row?' },
  ],
  'needs-approval': [
    ...deliberation,
    { kind: 'approval', magus: 'balthasar', id: 'ap0' },
    { kind: 'tool', magus: 'balthasar', call: 'Bash(rm -rf node_modules/.cache)', result: 'done', ok: true },
    { kind: 'approval', magus: 'melchior', id: 'ap1' },
    { kind: 'tool', magus: 'casper', call: 'Linear.listComments(AG-3023)', result: '3 comments', ok: true },
    { kind: 'approval', magus: 'casper', id: 'ap2' },
    { kind: 'approval', magus: 'melchior', id: 'ap3' },
  ],
  failed: [
    ...firstDone,
    { kind: 'fail', magus: 'balthasar', text: 'FAILED · budget exhausted (200k tokens). The run cannot continue and was not recovered.' },
  ],
  'context-high': testing,
  'verdict-pass': [
    ...testing,
    { kind: 'tool', magus: 'melchior', call: 'Bash(npm test)', result: '42 passed', ok: true },
    { kind: 'say', magus: 'casper', text: 'AC-1 … AC-4 verified against executed tests. Nothing missing.' },
    { kind: 'verdict', text: 'VERDICT 3/3 · APPROVED', ok: true },
  ],
  'verdict-blocked': [
    ...testing,
    { kind: 'tool', magus: 'melchior', call: 'Bash(npm test)', result: '42 passed', ok: true },
    { kind: 'tool', magus: 'casper', call: 'Bash(npm test -- --tz=Europe/Rome)', result: '41 passed · 1 failed (dst-boundary.spec.ts)', ok: false },
    { kind: 'say', magus: 'casper', text: 'AC-2 not met: the DST boundary still shifts by one hour under Europe/Rome.' },
    { kind: 'verdict', text: 'VERDICT 2/3 · BLOCKED BY CASPER', ok: false },
  ],
}
