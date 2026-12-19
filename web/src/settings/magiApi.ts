// Settings > Magi against the MAGI server (/api/magi/config). The server never returns a key.
import { apiFetch } from '../shell/authApi'
import { t } from '../i18n/index.ts'
import type { AgentKind, MagiConfig, MagusId } from './magiForm'

export type { AgentKind, MagiConfig, MagusId } from './magiForm'

export interface MagiConfigView extends Omit<MagiConfig, 'synthesizer'> {
  /** The saved Synthesizer setting (spec 2026-12-09-synthesizer-any-agent); null = none: Melchior's agent and model. */
  synthesizer?: MagiConfig['synthesizer']
  /** MAGI's locked part per MAGI entry (claude, codex, gemini), as read-only text. */
  locked: Record<AgentKind, string>
  /** Per agent (MAGI entries and installed agents): whether it can start, else why ("adapter not installed: …", "no key: …"). */
  agents: Record<AgentKind, { available: boolean; why?: string }>
  /** Advanced keys that are saved but ignored, because the locked part wins. Keyed by MAGI entry. */
  ignored: Record<MagusId, Record<AgentKind, string[]>>
  /** Stored texts that no longer parse (the server still answers 200). */
  errors?: string[]
}

/** Thrown by save() with the server's messages. */
export class SaveErrors extends Error {
  readonly errors: string[]
  constructor(errors: string[]) {
    super(errors.join('\n'))
    this.errors = errors
  }
}

export async function loadMagiConfig(): Promise<MagiConfigView> {
  let res: Response
  try {
    res = await apiFetch('/api/magi/config')
  } catch {
    throw new Error(t('settings.err.unreachable'))
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as MagiConfigView
}

export async function saveMagiConfig(cfg: MagiConfig): Promise<void> {
  let res: Response
  try {
    res = await apiFetch('/api/magi/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ general: cfg.general, magi: cfg.magi, synthesizer: cfg.synthesizer }) })
  } catch {
    throw new Error(t('settings.err.unreachable'))
  }
  if (res.status === 204) return
  const body = (await res.json().catch(() => null)) as { errors?: string[] } | null
  throw new SaveErrors(body?.errors ?? [`HTTP ${res.status}`])
}
