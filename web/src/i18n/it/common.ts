// common: Italian; same keys as ../en/common.ts (a missing or extra key is a tsc error).
import type { common as en } from '../en/common.ts'

export const common: Record<keyof typeof en, string> = {
  'common.save': 'Salva',
  'common.items.one': '{count} elemento',
  'common.items.other': '{count} elementi',
}
