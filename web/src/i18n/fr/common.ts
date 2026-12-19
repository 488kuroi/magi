// common: French; same keys as ../en/common.ts (a missing or extra key is a tsc error).
import type { common as en } from '../en/common.ts'

export const common: Record<keyof typeof en, string> = {
  'common.save': 'Enregistrer',
  'common.items.one': '{count} élément',
  'common.items.other': '{count} éléments',
}
