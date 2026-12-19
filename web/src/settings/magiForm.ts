// Pure helpers for Settings > Magi. node --test runs this file directly (the .ts extension on imports).
import { t } from '../i18n/index.ts'
import type { ApiAgent } from './agentsForm'

/** A MAGI entry id ('claude' | 'codex' | 'gemini') or an installed registry or custom agent id. */
export type AgentKind = string
export type MagusId = 'melchior' | 'balthasar' | 'casper'

export interface MagusConfig {
  agent: AgentKind
  model: string
  role: string
  /** Raw text per MAGI entry: JSON for claude and gemini, TOML for codex. Other agents have none. */
  advanced: Record<AgentKind, string>
}
/** Settings > Magi > SYNTHESIZER (spec 2026-12-09-synthesizer-any-agent): the agent and model the Synthesizer runs on. */
export interface SynthConfig {
  agent: AgentKind
  model: string
}
export interface MagiConfig {
  general: string
  magi: Record<MagusId, MagusConfig>
  /** The saved Synthesizer setting; null = none saved: Melchior's agent and model. */
  synthesizer: SynthConfig | null
}

/** The agents with an advanced text (the MAGI entries) and its format. */
export const ADVANCED_FORMAT: Record<AgentKind, 'JSON' | 'TOML'> = { claude: 'JSON', codex: 'TOML', gemini: 'JSON' }

/**
 * The model menu: the agent's listed models, plus the saved model first when it is not in the list (E1), so the box never
 * misreports it. null = the agent lists none: a free text field (empty = the agent's default model).
 */
export function modelOptions(agent: ApiAgent | undefined, saved: string): string[] | null {
  const list = agent?.models
  if (!list || list.length === 0) return null
  return saved && !list.includes(saved) ? [saved, ...list] : [...list]
}
/** The errors GET /api/magi/config sent with the stored config (a text that no longer parses). The text itself stays as stored. */
export const storedErrors = (v: { errors?: string[] }): string[] => v.errors ?? []

/**
 * Changes one Magus's agent. The model stays when the new agent lists it, else the first listed one, else '' (the agent's default).
 * Every kind's advanced text stays, so switching A -> B -> A restores A.
 */
export function switchAgent(cfg: MagiConfig, id: MagusId, kind: AgentKind, models: string[] | null): MagiConfig {
  const m = cfg.magi[id]
  const model = models?.includes(m.model) ? m.model : (models?.[0] ?? '')
  return { ...cfg, magi: { ...cfg.magi, [id]: { ...m, agent: kind, model } } }
}

export const dirty = (saved: MagiConfig, edited: MagiConfig): boolean => JSON.stringify(saved) !== JSON.stringify(edited)

/** The agent and model the Synthesizer runs on: the saved setting, else Melchior's; `saved` says which. */
export function synthOf(cfg: MagiConfig): SynthConfig & { saved: boolean } {
  return cfg.synthesizer ? { ...cfg.synthesizer, saved: true } : { agent: cfg.magi.melchior.agent, model: cfg.magi.melchior.model, saved: false }
}

/** Chooses the Synthesizer's agent (now saved): the model stays when the agent lists it, else the first listed one, else ''. */
export function switchSynthAgent(cfg: MagiConfig, kind: AgentKind, models: string[] | null): MagiConfig {
  const cur = synthOf(cfg)
  const model = models?.includes(cur.model) ? cur.model : (models?.[0] ?? '')
  return { ...cfg, synthesizer: { agent: kind, model } }
}

/** Whether the Synthesizer can answer now: its agent is installed and has a key (the server's availability), else why. */
export function synthStatus(cfg: MagiConfig, agents: Record<AgentKind, { available: boolean; why?: string }>, nameOf: (id: AgentKind) => string): { ok: boolean; text: string } {
  const s = synthOf(cfg)
  const a = agents[s.agent]
  if (a?.available) return { ok: true, text: t('settings.magi.synthReady', { name: nameOf(s.agent) }) }
  return { ok: false, text: t('settings.magi.synthCannotWhy', { name: nameOf(s.agent), why: a?.why ?? t('settings.unavailable') }) }
}
