/** The service line in ALL for each merge event (spec 2026-11-16-one-merged-version); null for any other event. */
import { t } from '../../i18n/index.ts'

const ORDER = ['melchior', 'balthasar', 'casper']
const up = (x: unknown) => String(x).toUpperCase()

/** Where a merge line shows: a one-Magus publish also in that Magus's tab, every other merge line only in ALL. */
export function mergeOnly(e: { type: string; alone?: unknown }): 'all' | undefined {
  return e.type === 'merge-done' && e.alone === true ? undefined : 'all'
}

export function mergeLine(e: { type: string; [k: string]: unknown }): string | null {
  switch (e.type) {
    case 'merge-start':
      return t('magi.merge.start', { names: (e.changers as string[]).map(up).join(', ') })
    // Update 2026-12-19: "Retry merge" reruns only the merge: no scoring, so the integrator is named at once.
    case 'merge-retry':
      return t(e.integrator ? 'magi.merge.retryBy' : 'magi.merge.retry', { names: (e.changers as string[]).map(up).join(', '), who: e.integrator ? up(e.integrator) : '' })
    case 'merge-scores': {
      const totals = e.totals as Record<string, number>
      const who = String(e.integrator)
      const ids = [who, ...ORDER.filter((id) => id !== who && id in totals)]
      return t('magi.merge.scores', { who: up(who), scores: ids.map((id) => `${up(id)} ${totals[id] ?? 0}`).join(', ') })
    }
    case 'merge-round':
      return Number(e.round) === 1 ? t('magi.merge.round1', { who: up(e.integrator) }) : t('magi.merge.roundN', { round: String(e.round), who: up(e.integrator) })
    case 'merge-check':
      return t('magi.merge.check', { magus: up(e.magus), score: e.agreement === null ? t('magi.noValidScore') : `${e.agreement}%`, why: String(e.why) })
    case 'merge-dropped':
      return t('magi.merge.dropped', { magus: up(e.magus) })
    case 'merge-done':
      // Server S-07: a folder without git has no branch for the user; MAGI keeps the version and the card's Apply takes it.
      if (e.folder === true)
        return e.single ? t('magi.merge.folderSingle', { magus: up(e.magus) }) : t('magi.merge.folder', { applied: String(e.applied), rejected: String(e.rejected) })
      return e.single ? t('magi.merge.branchSingle', { magus: up(e.magus), branch: String(e.branch) }) : t('magi.merge.branch', { branch: String(e.branch), applied: String(e.applied), rejected: String(e.rejected) })
    case 'merge-blocked':
      return t('magi.merge.blocked', { names: (e.objectors as string[]).map(up).join(', ') })
    case 'merge-failed':
      return t('magi.merge.failed', { text: String(e.text) })
    default:
      return null
  }
}
