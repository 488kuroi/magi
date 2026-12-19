// Where an uploaded file goes (spec 2026-12-02-docker-runtime §8): to all three it is always shared; to one Magus the composer offers
// "This Magus only" or "Shared", Shared by default.
import { t } from '../i18n/index.ts'
import type { MagusId } from './types'

export type ScopeChoice = 'shared' | 'magus'
/** The server's scope of a file: the shared folder, or one Magus's own folder. */
export type FileScope = 'shared' | MagusId

export const DEFAULT_SCOPE: ScopeChoice = 'shared'

/** The choices the composer shows, or null when there is no choice (talking to all three). */
export function scopeChoices(to: MagusId | null): Array<{ value: ScopeChoice; label: string }> | null {
  if (!to) return null
  return [
    { value: 'shared', label: t('magi.scope.shared') },
    { value: 'magus', label: t('magi.scope.magus') },
  ]
}

/** The server scope for a choice: "This Magus only" is that Magus's folder; to all three it is always shared. */
export function scopeOf(to: MagusId | null, choice: ScopeChoice): FileScope {
  return to && choice === 'magus' ? to : 'shared'
}
