import { t } from '../../i18n/index.ts'

/** The agent, provider and model a Magus's card shows: from the server's `agent` events (at each start, then the model the process reports). */
export interface AgentLabel { agent: string; provider: string; model: string }

/** Before the server says which agent a Magus runs, the card guesses nothing. */
export const UNKNOWN_AGENT: AgentLabel = { agent: '—', provider: '—', model: '—' }

const PROVIDER: Record<string, string> = { claude: 'Anthropic', codex: 'OpenAI', gemini: 'Google' }

export function agentLabel(e: { [k: string]: unknown }): AgentLabel {
  const kind = String(e.kind ?? '')
  // No `model` yet: the process has not reported what it runs. null or empty: the agent runs its own default (fix round 1, I1).
  const reported = !('model' in e) ? '—' : String(e.model ?? '') || t('magi.agent.defaultModel')
  // S-11: the earlier model, re-sent for a resumed session that named none: as far as MAGI knows it still runs it.
  const model = e.resumed === true && reported !== '—' ? t('magi.agent.resumed', { model: reported }) : reported
  return { agent: String(e.name ?? '') || kind || '—', provider: PROVIDER[kind] ?? '—', model }
}
