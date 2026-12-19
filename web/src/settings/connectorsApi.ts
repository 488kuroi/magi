// Settings > Connectors against the MAGI server (/api/connectors). The server never returns a secret.
import { apiFetch } from '../shell/authApi'
import { t } from '../i18n/index.ts'
export type Kind = 'linear' | 'jira' | 'notion'
export type Grant = 'off' | 'read' | 'write'
export type MagusId = 'melchior' | 'balthasar' | 'casper'
export type Grants = Record<MagusId, Grant>

export interface ConnectorView {
  kind: Kind
  connected: boolean
  usable: boolean
  account: Record<string, unknown> | null
  grants: Grants
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await apiFetch(`/api/connectors${path}`, {
      method,
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    })
  } catch {
    throw new Error(t('settings.err.unreachable'))
  }
  if (!res.ok) {
    const msg = ((await res.json().catch(() => null)) as { error?: string } | null)?.error
    throw new Error(msg ?? `HTTP ${res.status}`)
  }
  return (res.status === 204 ? undefined : await res.json()) as T
}

export const listConnectors = () => call<ConnectorView[]>('GET', '')
export const connect = (kind: Kind, secret: Record<string, string>) => call<ConnectorView>('POST', `/${kind}`, secret)
export const testConnector = (kind: Kind) => call<ConnectorView>('POST', `/${kind}/test`)
export const setGrants = (kind: Kind, g: Grants) => call<void>('PUT', `/${kind}/grants`, g)
export const disconnect = (kind: Kind) => call<void>('DELETE', `/${kind}`)
