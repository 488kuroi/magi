import { redact } from './acp/driver.js'

/** What Save on Settings > Agents says about a key (spec 2026-12-09-agent-keys-in-page). */
export type KeyCheck = { status: 'ok' } | { status: 'unchecked' } | { status: 'failed'; error: string }

/**
 * The vendor's model-list endpoint per MAGI entry: free, no prompt. MAGI's server calls it with the key in a header (never in the URL),
 * and never logs it. Codex too: codex-acp's ACP `authenticate` only takes the key from its environment, it does not ask OpenAI.
 */
const CHECKS: Record<string, (key: string) => { url: string; headers: Record<string, string> }> = {
  claude: (key) => ({ url: 'https://api.anthropic.com/v1/models', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } }),
  gemini: (key) => ({ url: 'https://generativelanguage.googleapis.com/v1beta/models', headers: { 'x-goog-api-key': key } }),
  codex: (key) => ({ url: 'https://api.openai.com/v1/models', headers: { authorization: `Bearer ${key}` } }),
}

const MAX_MSG = 120

/**
 * Asks the vendor whether it accepts the key. 401/403: "key rejected"; any other failure: "could not check: <short msg>" (the key
 * redacted). null: no known check for this agent (custom and other registry agents).
 */
export async function vendorKeyCheck(agentId: string, key: string, fetchFn: typeof fetch, timeoutMs = 10_000): Promise<KeyCheck | null> {
  const make = Object.hasOwn(CHECKS, agentId) ? CHECKS[agentId] : undefined
  if (!make) return null
  const { url, headers } = make(key)
  try {
    const res = await fetchFn(url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) })
    if (res.ok) return { status: 'ok' }
    if (res.status === 401 || res.status === 403) return { status: 'failed', error: 'key rejected' }
    return { status: 'failed', error: `could not check: HTTP ${res.status}` }
  } catch (e) {
    if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) return { status: 'failed', error: 'could not check: timed out' }
    const msg = redact(e instanceof Error ? e.message : String(e), key)
    return { status: 'failed', error: `could not check: ${msg.length > MAX_MSG ? `${msg.slice(0, MAX_MSG - 1)}…` : msg}` }
  }
}
