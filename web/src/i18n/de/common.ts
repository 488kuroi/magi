// common: German; same keys as ../en/common.ts (a missing or extra key is a tsc error).
import type { common as en } from '../en/common.ts'

export const common: Record<keyof typeof en, string> = {
  'common.save': 'Speichern',
  'common.items.one': '{count} Element',
  'common.items.other': '{count} Elemente',
}
