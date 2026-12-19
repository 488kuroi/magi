// Pure helpers for Settings > Agents. node --test runs this file directly (the .ts extension on imports).
import { t } from '../i18n/index.ts'
export type MagusId = 'melchior' | 'balthasar' | 'casper'

/** One row of GET /api/agents (server/src/agentsHttp.ts). Never carries a key. */
export interface ApiAgent {
  id: string
  /** The registry id of MAGI's entry (claude -> claude-acp); null for an agent without a MAGI entry. */
  registryId: string | null
  name: string
  version: string
  status: 'installed' | 'to install in Docker' | 'not installed'
  tested: boolean
  keyPresent: boolean
  /** Which key is in use (spec 2026-12-09-agent-keys-in-page): saved from this page, the key file, or none. */
  keySource: 'page' | 'file' | null
  /** When the page's key was saved (ISO); null unless the key in use is the page's. */
  keySavedAt: string | null
  keyFile: string
  /** Full path of the key file, to tell the user where to put the key. */
  keyPath: string
  usedBy: MagusId[]
  /** The agent's model list; null = not known (free text). */
  models: string[] | null
  /** Why the last listing (automatic or manual) failed, already redacted by the server; null = no failure. */
  modelsError: string | null
  /** The version or the key changed since the models were listed: the page lists them again on its own (no Refresh needed). */
  modelsStale: boolean
  /** A newer registry version, when there is one. */
  update: string | null
}

export interface RegistryAgent {
  id: string
  name: string
  version: string
  description: string
  distribution: Record<string, unknown>
}

/** GET /api/agents/registry. On an error the last copy (if any) still comes with it. */
export interface RegistryView {
  agents: RegistryAgent[]
  fetchedAt: string | null
  error?: string
}

/** Same rules as the server (agentsHttp.ts): the server stays the judge, this only answers before a round trip. */
const NAME = /^[A-Za-z0-9._-]+$/
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const KEY_FILE = /^[a-z0-9][a-z0-9-]*\.key$/i

/** The first thing wrong with the key variable and key file of the add form, or null. */
export function keyFormError(keyEnv: string, keyFile: string): string | null {
  const env = keyEnv.trim()
  const file = keyFile.trim()
  if (!env) return t('settings.agents.keyVarRequired')
  if (!NAME.test(env)) return t('settings.agents.keyVarFormat')
  if (!file) return t('settings.agents.keyFileRequired')
  if (/[/\\]/.test(file)) return t('settings.agents.keyFileNoSlash')
  if (!KEY_FILE.test(file)) return t('settings.agents.keyFileFormat')
  return null
}

export function customFormError(c: { id: string; command: string; keyEnv: string; keyFile: string }): string | null {
  const id = c.id.trim()
  if (!id) return t('settings.agents.idRequired')
  if (!AGENT_ID.test(id)) return t('settings.agents.idFormat')
  if (!c.command.trim()) return t('settings.agents.commandRequired')
  return keyFormError(c.keyEnv, c.keyFile)
}

/** The args textarea: one argument per line. */
export const customArgs = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')

/** What a panel shows. Every agent can be installed; a row an older version left as "to install in Docker" shows as not installed, with Install. */
export function statusOf(a: ApiAgent): { label: string; level: 'ok' | 'warn' | 'off'; canInstall: boolean } {
  if (a.status === 'installed') return { label: t('settings.agents.installed'), level: 'ok', canInstall: false }
  return { label: t('settings.agents.notInstalled'), level: 'warn', canInstall: true }
}

/**
 * The ids whose models MAGI lists on its own now: the rows the server marks stale, each id at most once per page (`tried` keeps
 * them), so a listing that keeps failing never loops.
 */
export function staleModels(rows: ApiAgent[], tried: Set<string>): string[] {
  const ids = rows.filter((a) => a.modelsStale && !tried.has(a.id)).map((a) => a.id)
  for (const id of ids) tried.add(id)
  return ids
}

/** The error a row shows: the last action's on this page, else why the last model listing (automatic or manual) failed. */
export const rowError = (a: ApiAgent, pageError: string | undefined): string | null => pageError ?? a.modelsError ?? null

/** Why Remove is disabled, or null. */
export function removeBlock(a: ApiAgent): string | null {
  if (a.status === 'not installed') return t('settings.agents.notInstalled')
  if (a.usedBy.length) return t('settings.agents.inUseBy', { names: a.usedBy.map((m) => m.toUpperCase()).join(', ') })
  return null
}

/**
 * The line a MAGI agent's card shows about how it runs commands, or null. Codex runs in ACP mode agent-full-access (decision A, 2026-12-09,
 * server/src/agents/catalog.ts askMode): no Codex sandbox and no per-command approval, so MAGI's own boundaries are the ones that hold.
 */
export function agentNote(a: Pick<ApiAgent, 'id'>): string | null {
  return a.id === 'codex' ? t('settings.agents.codexNote') : null
}

/** The line above the registry list when the registry could not be read. */
export function registryNote(r: RegistryView): string | null {
  if (!r.error) return null
  return r.fetchedAt ? t('settings.agents.copyFrom', { date: r.fetchedAt.slice(0, 10) }) : t('settings.agents.registryUnavailable')
}

export interface AddChoice {
  agent: RegistryAgent
  /**
   * install: a MAGI entry (or a row left "to install in Docker") not installed yet, one click.
   * form: no MAGI entry, asks for the key variable and file.
   * added: already on the page.
   */
  kind: 'install' | 'form' | 'added'
  /** The id to POST (the MAGI id), or null for a form choice (its registry id). */
  magiId: string | null
}

/** The "Add agent" list: every registry agent, with what pressing it does. */
export function addChoices(registry: RegistryAgent[], rows: ApiAgent[]): AddChoice[] {
  return registry.map((agent) => {
    const r = rows.find((x) => x.registryId === agent.id) ?? rows.find((x) => x.id === agent.id)
    if (!r) return { agent, kind: 'form', magiId: null }
    if (r.status === 'installed') return { agent, kind: 'added', magiId: r.id }
    return { agent, kind: 'install', magiId: r.id }
  })
}

/** Same rule as the server (PUT /api/agents/:id/key): the edges are trimmed, nothing empty, no whitespace inside. */
export function agentKeyError(key: string): string | null {
  const k = key.trim()
  if (!k) return t('settings.agents.pasteKeyFirst')
  if (/\s/.test(k)) return t('settings.agents.keyHasSpaces')
  return null
}

/** The Key row: which key is in use and, for the page's, when it was saved. Never the key. */
export function keyText(a: ApiAgent): string {
  if (a.keySource === 'page') return t('settings.agents.keySetPage', { date: (a.keySavedAt ?? '').slice(0, 10) || '—' })
  if (a.keySource === 'file' || a.keyPresent) return t('settings.agents.keySetFile', { file: a.keyFile, path: a.keyPath })
  return t('settings.agents.keyNone', { path: a.keyPath })
}

/** Save's check (PUT /api/agents/:id/key): checked by the vendor, not checkable for this agent, or failed (the key is saved anyway). */
export type KeyCheck = { status: 'ok' } | { status: 'unchecked' } | { status: 'failed'; error: string }

/** What the page shows next to the key field after Save: "Key OK" only for a key the vendor accepted. */
export function keyCheckView(c: KeyCheck): { level: 'ok' | 'warn' | 'err'; text: string } {
  if (c.status === 'ok') return { level: 'ok', text: t('settings.agents.keyOk') }
  if (c.status === 'unchecked') return { level: 'warn', text: t('settings.agents.keySavedUnchecked') }
  return { level: 'err', text: t('settings.agents.keySavedFailed', { error: c.error }) }
}

/** The Remove confirmation (user, 2026-12-09): everything about the agent goes; the user's own key file does not. */
export const removeConfirmText = (a: ApiAgent): string => t('settings.agents.removeConfirm', { name: a.name, file: a.keyFile })
