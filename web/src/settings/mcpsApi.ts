// Settings > MCPs against the MAGI server (/api/mcps). Secret values (env, headers) come back masked: "••••" and their last 4 characters.
import { apiFetch } from '../shell/authApi'
import { t } from '../i18n/index.ts'
import { isAlreadyGone, type Connection, type MagusId, type Rules } from './mcpsForm'

export type { Connection, MagusId, Rules }
export interface McpView {
  id: string
  name: string
  connection: Connection
  rules: Rules
  /** 1000 to 300000 ms; null or absent is the default (15 s). Sent back as received when untouched. */
  timeoutMs?: number | null
  magi: Record<MagusId, { on: boolean; rules: Rules | null }>
}
export type McpInput = Omit<McpView, 'id'> & { id?: string }
export interface ExtTool {
  name: string
  description?: string
  inputSchema: object
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
}
export interface TestResult {
  ok: boolean
  tools: ExtTool[] | null
  error?: string
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await apiFetch(`/api/mcps${path}`, {
      method,
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    })
  } catch {
    throw new Error(t('settings.err.unreachable'))
  }
  if (!res.ok) {
    const msg = ((await res.json().catch(() => null)) as { error?: string } | null)?.error
    throw Object.assign(new Error(msg ?? `HTTP ${res.status}`), { status: res.status })
  }
  return (res.status === 204 ? undefined : await res.json()) as T
}

export const listMcps = () => call<McpView[]>('GET', '')
export const saveMcp = (m: McpInput) => call<McpView>('POST', '', m)
/** A 404 means it is already gone: that is a success. */
export const deleteMcp = (id: string) =>
  call<void>('DELETE', `/${id}`).catch((e: Error & { status?: number }) => {
    if (e.status !== undefined && isAlreadyGone(e.status)) return
    throw e
  })
/** Tests with that Magus's effective settings (its rules, or the general ones); without a magus, with the general settings. */
export const testMcp = (id: string, magus?: MagusId) => call<TestResult>('POST', `/${id}/test`, magus ? { magus } : undefined)
