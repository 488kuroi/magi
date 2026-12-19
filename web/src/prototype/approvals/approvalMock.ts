// PROTOTYPE (ticket 14): mock approval requests. No backend.
import type { MagusId } from '../../magi/types'

export type ApprovalKind = 'bash' | 'connector' | 'git' | 'edit' | 'other'
export type Resolution = 'approved' | 'denied' | 'safer'

export interface ApprovalRequest {
  id: string
  magus: MagusId
  ticket: string
  kind: ApprovalKind
  /** Command or resource, exactly as it will run. */
  action: string
  reason: string
  impact: string
  /** Less risky alternative proposed by the Magus (SEC-03). */
  alternative: string
  /** Why this one always asks, even with a write grant. */
  rule?: string
  time: string
  /** Pre-resolved on another device (ticket 06: first answer wins). */
  resolved?: { as: Resolution; by: string; at: string; note?: string }
  /** PROTOTYPE (live Magi): every Magus asking for this same request (one answer covers them all). */
  magi?: MagusId[]
  /** PROTOTYPE (live Magi): requests with the same group are the same tool call from different Magi. */
  group?: string
}

export const APPROVALS: ApprovalRequest[] = [
  {
    id: 'ap1',
    magus: 'melchior',
    ticket: 'AG-3023',
    kind: 'bash',
    action: 'npm install date-fns-tz@3.2.0',
    reason: 'Needs a timezone-aware formatter to keep the source offset in the CSV export.',
    impact: 'Changes package.json and package-lock.json in the MELCHIOR worktree. Downloads 1 package (48 kB) from the npm registry.',
    alternative: 'Use Intl.DateTimeFormat with no new dependency: about 20 more lines.',
    time: '03:24:02',
  },
  {
    id: 'ap2',
    magus: 'casper',
    ticket: 'AG-3023',
    kind: 'connector',
    action: 'Linear · delete comment on AG-3023 ("draft repro steps")',
    reason: 'The draft repro comment it posted earlier is now wrong and confuses the acceptance criteria.',
    impact: 'Permanently removes 1 comment on AG-3023. Visible to the whole Linear team.',
    alternative: 'Edit the comment and mark it "superseded" instead of deleting it.',
    rule: 'Delete always asks, even with write',
    time: '03:24:31',
  },
  {
    id: 'ap3',
    magus: 'melchior',
    ticket: 'AG-3023',
    kind: 'git',
    action: 'git push origin magus/melchior',
    reason: 'Share the failing DST test so BALTHASAR and CASPER can run it.',
    impact: 'Publishes 2 commits to the remote branch magus/melchior. No PR, no merge.',
    alternative: 'Keep it local: MAGI copies the test into the other two worktrees.',
    rule: 'Push always asks',
    time: '03:24:40',
  },
  {
    id: 'ap0',
    magus: 'balthasar',
    ticket: 'AG-3023',
    kind: 'bash',
    action: 'rm -rf node_modules/.cache',
    reason: 'Stale build cache gives a wrong bundle size estimate.',
    impact: 'Deletes the build cache in the BALTHASAR worktree. Rebuilt on next build (~40 s).',
    alternative: 'Run the size estimate with --no-cache.',
    time: '03:23:15',
    resolved: { as: 'approved', by: 'iPhone', at: '03:23:20' },
  },
]

// The kind and resolution labels are translated: shell.approval.kind-* and shell.approval.res.* (spec 2026-12-19-languages).
