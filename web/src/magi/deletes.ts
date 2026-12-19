// Where each delete is offered (spec 2026-12-02-docker-runtime decision 12, revised 2026-12-07): the whole Conversation is deleted
// only from the Conversations page; one Magus's view (its details sheet) offers only the private exchange with that Magus. Every
// delete asks first, in the page.
import { t } from '../i18n/index.ts'
import type { MagusId } from './types'

export type DeleteAction = { kind: 'private'; magus: MagusId; label: string; question: string; yes: string }

export function deletesFor(view: MagusId): DeleteAction[] {
  const name = view.toUpperCase()
  return [
    {
      kind: 'private',
      magus: view,
      label: t('magi.delete.private', { name }),
      question: t('magi.delete.privateAsk', { name }),
      yes: t('magi.delete.yes'),
    },
  ]
}
