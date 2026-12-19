/**
 * The verdict line in ALL, the PARTIAL marker of the vote panel and the operation a verdict leaves (user decision 2026-12-04):
 * a Magus that could not vote (no credit, error, interrupted) does not count; fewer than three voters make a PARTIAL answer.
 */
import { t } from '../../i18n/index.ts'
import type { MagusStatus, Operation } from '../types'

const ORDER = ['melchior', 'balthasar', 'casper']
const up = (x: string) => x.toUpperCase()
type VerdictEvent = { [k: string]: unknown }

const abstainedOf = (e: VerdictEvent) => (e.abstained as Record<string, string> | undefined) ?? {}

/** "PARTIAL · 2/3 — BALTHASAR did not vote: <why>" when some Magi voted and some could not; else null. */
export function partialOf(e: VerdictEvent): string | null {
  if (!e.partial) return null
  const ab = abstainedOf(e)
  const out = ORDER.filter((id) => id in ab)
  return t('magi.verdict.partial', { voted: ORDER.length - out.length, total: ORDER.length, who: out.map((id) => t('magi.verdict.didNotVote', { name: up(id), why: ab[id]! })).join('; ') })
}

/** The verdict line; `agreement` holds the scores of the Magi that voted. */
export function verdictText(e: VerdictEvent, agreement: Partial<Record<string, number>>): string {
  const objectors = (e.objectors as string[] | undefined) ?? []
  const partial = partialOf(e)
  // The card was dropped because the lone Magus exited (server: gone), not because the user said no.
  if (typeof e.declined === 'string' && e.gone) return t('magi.verdict.stoppedGone', { name: up(e.declined) })
  if (typeof e.declined === 'string') return t('magi.verdict.stoppedDeclined', { name: up(e.declined) })
  if (!e.ok) {
    if (e.failed === true) {
      const who = failedMagiOf(e)
      return `${t('magi.verdict.failed')}${who.length ? ` · ${who.map(up).join(', ')}` : ''}${typeof e.failedAt === 'string' ? ` (${e.failedAt})` : ''}`
    }
    if (!objectors.length && ORDER.every((id) => id in abstainedOf(e))) return t('magi.verdict.noVote')
    const head = objectors.length ? t('magi.verdict.blockedBy', { names: objectors.map(up).join(', ') }) : t('magi.verdict.blocked')
    return partial ? `${head} · ${partial}` : head
  }
  // Update 2026-12-19: a retried merge was published; no reply vote ran, so there is no agreement to show.
  if (e.retried === true) return t('magi.verdict.mergedRetried')
  if (partial) return partial
  const scores = ORDER.filter((id) => agreement[id] !== undefined).map((id) => ({ id, n: agreement[id]! }))
  const mean = Math.round(scores.reduce((a, x) => a + x.n, 0) / Math.max(1, scores.length))
  const low = scores.reduce((a, x) => (x.n < a.n ? x : a), scores[0])
  return `${t('magi.verdict.agreed')}${low && low.n < 100 ? ` · ${t('magi.verdict.agr', { mean, name: up(low.id), n: low.n })}` : ''}`
}

/**
 * 2026-12-08: a negative verdict because a Magus failed or was interrupted (server `failed: true`), not because one objected: the
 * Magi to blame, in display order. Empty for an old stored verdict without the field (it renders as before).
 */
export function failedMagiOf(e: VerdictEvent): string[] {
  if (e.failed !== true) return []
  const named = (e.failedMagi as string[] | undefined) ?? []
  return ORDER.filter((id) => named.includes(id))
}

/** What the display shows after a verdict: PARTIAL when fewer than three voted and it passed; FAILED when nothing could be decided; VOTE FAILED when a Magus failed (server `failed`). */
export function operationOf(e: VerdictEvent): Operation {
  if (e.ok) return e.partial ? 'partial' : 'approved'
  if (typeof e.declined === 'string') return 'failed'
  if (e.failed === true) return 'vote-failed'
  const objectors = (e.objectors as string[] | undefined) ?? []
  return !objectors.length && ORDER.every((id) => id in abstainedOf(e)) ? 'failed' : 'rejected'
}

/**
 * The SYS agreement figure (user, 2026-11-12), over the Magi that voted (an abstainer has no score): only when every voter agrees
 * (score ≥ 50) but not fully (some score < 100). With a dissent the verdict already says who objects.
 */
export function agreementFigure(magi: Array<{ name: string; agreement?: number }>): string | null {
  const voters = magi.filter((m) => m.agreement !== undefined) as Array<{ name: string; agreement: number }>
  if (!voters.length || voters.some((m) => m.agreement < 50) || voters.every((m) => m.agreement >= 100)) return null
  const low = voters.reduce((a, b) => (b.agreement < a.agreement ? b : a))
  return t('magi.verdict.agr', { mean: Math.round(voters.reduce((s, m) => s + m.agreement, 0) / voters.length), name: low.name, n: low.agreement })
}

/**
 * The PARTIAL marker's text: who did not vote, without the reasons (those go in its title: a long quota reason filled it).
 * Reads the stored line whatever its language: the head is what comes before the dash, the names are the Magi at the start of each
 * "; "-separated part after it.
 */
export function partialLabel(partial: string): string {
  const [head, ...rest] = partial.split(' — ')
  const names = rest.join(' — ').split('; ').map((p) => /^(MELCHIOR|BALTHASAR|CASPER)\b/.exec(p)?.[1]).filter((n): n is string => !!n)
  return head && names.length ? `${head} — ${t('magi.verdict.partialWho', { names: names.join(', ') })}` : partial
}

/**
 * 2026-12-18: what a Magus shows after the verdict. In a failed turn (`vote-failed`) a Magus whose own part passed shows NOT MERGED:
 * a plain PASS beside FAILED reads as a contradiction, since nothing was published. FAILED and BLOCKED are kept.
 */
export function shownStatus(status: MagusStatus, operation: Operation | null): MagusStatus {
  return status === 'pass' && operation === 'vote-failed' ? 'unmerged' : status
}

/**
 * What a Magus at rest shows: its vote's outcome when it is idle or offline (STANDBY would hide PASS/BLOCKED after a restart), and
 * (2026-12-19, Conversation b17ff480) a FAILED outcome also over "waiting": a stopped turn leaves the Magi waiting, and the panels
 * stayed yellow with DELIBERATION on top although the verdict named them failed. A working Magus keeps working.
 */
export function restStatus(status: MagusStatus, outcome: 'pass' | 'blocked' | 'failed' | undefined): MagusStatus {
  if (!outcome) return status
  if (status === 'idle' || status === 'offline') return outcome
  return status === 'waiting' && outcome === 'failed' ? 'failed' : status
}
