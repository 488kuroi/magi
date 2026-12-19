// Settings > Agents against the MAGI server (/api/agents, server/src/agentsHttp.ts). The server never returns a key.
import { apiFetch } from '../shell/authApi'
import { t } from '../i18n/index.ts'
import type { ApiAgent, KeyCheck, RegistryView } from './agentsForm'

export type { ApiAgent, RegistryAgent, RegistryView } from './agentsForm'

/** POST /api/agents: a MAGI entry id, a registry id with its key variable and file, or a custom agent. */
export type AddBody = { id: string } | { id: string; keyEnv: string; keyFile: string } | { custom: { id: string; command: string; args: string[]; keyEnv: string; keyFile: string } }

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await apiFetch(`/api/agents${path}`, {
      method,
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    })
  } catch {
    throw new Error(t('settings.err.unreachable'))
  }
  if (!res.ok) {
    // The server's own message ("in use by MELCHIOR", "keyFile master.key is a MAGI secret (reserved)", …) is what the page shows.
    const msg = ((await res.json().catch(() => null)) as { error?: string } | null)?.error
    throw Object.assign(new Error(msg ?? `HTTP ${res.status}`), { status: res.status })
  }
  return (await res.json()) as T
}

export const listAgents = () => call<{ agents: ApiAgent[] }>('GET', '').then((r) => r.agents)
/** `refresh` fetches the registry (10 s timeout); otherwise the server's cached copy. An offline registry still answers 200 with `error`. */
export const registry = (refresh: boolean) => call<RegistryView>('GET', `/registry${refresh ? '?refresh=1' : ''}`)
export const addAgent = (body: AddBody) => call<{ agent: ApiAgent }>('POST', '', body).then((r) => r.agent)
export const updateAgent = (id: string) => call<{ agent: ApiAgent }>('POST', `/${encodeURIComponent(id)}/update`).then((r) => r.agent)
export const removeAgent = (id: string) => call<{ ok: true }>('DELETE', `/${encodeURIComponent(id)}`).then(() => undefined)
export const refreshModels = (id: string) => call<{ models: string[] }>('POST', `/${encodeURIComponent(id)}/models`).then((r) => r.models)
/** PUT /api/agents/:id/key (spec 2026-12-09-agent-keys-in-page): saves the key, installs the agent if needed, checks the key. */
export const setAgentKey = (id: string, key: string) => call<{ agent: ApiAgent; check: KeyCheck }>('PUT', `/${encodeURIComponent(id)}/key`, { key })
export const removeAgentKey = (id: string) => call<{ agent: ApiAgent }>('DELETE', `/${encodeURIComponent(id)}/key`).then((r) => r.agent)
