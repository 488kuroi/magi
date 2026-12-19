// Settings > Connectors: the line a passed Test leaves in the panel. Pure: node --test runs this file directly.
import { t } from '../i18n/index.ts'

/** "Connection OK · 16:20", in local time. */
export function testedText(at: Date): string {
  return t('settings.connectors.testedOk', { time: `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}` })
}
