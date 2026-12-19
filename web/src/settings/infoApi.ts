// Settings > Info against the MAGI server (GET /api/info, server/src/http.ts): only facts the server answers. MAGI has no version
// number (server/package.json has none), so none is shown. The `.ts` extension lets node --test load this file without a bundler.
import { apiFetch } from '../shell/authApi.ts'
import type { MagiConfig, MagusId } from './magiForm.ts'
import { t } from '../i18n/index.ts'

export interface Info {
  startedAt: string
  uptimeSeconds: number
  project: { name: string } | null
  database: boolean
}

const whyOf = async (res: Response) => ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? t('settings.err.server', { status: res.status })

export async function getInfo(): Promise<{ info: Info } | { error: string }> {
  try {
    const res = await apiFetch('/api/info')
    return res.ok ? { info: (await res.json()) as Info } : { error: await whyOf(res) }
  } catch {
    return { error: t('settings.err.unreachableThe') }
  }
}

const two = (n: number) => String(n).padStart(2, '0')
/** An ISO time as local `YYYY-MM-DD HH:MM`. */
export function dateTime(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

/** Seconds as "42 s", "5 min", "3 h 7 min" or "2 d 5 h". */
export function uptimeText(s: number): string {
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} h ${m % 60} min`
  return `${Math.floor(h / 24)} d ${h % 24} h`
}

/** The page's rows. With no answer, only what the page itself knows: the server's refusal and the web build. */
export function infoRows(r: { info: Info } | { error: string }, build: string, version: string): [string, string][] {
  if ('error' in r) return [[t('settings.version'), version], [t('settings.server'), t('settings.info.notAnsweringWhy', { error: r.error })], [t('settings.info.webBuild'), build]]
  const i = r.info
  return [
    [t('settings.version'), version],
    [t('settings.server'), t('settings.info.answeringUp', { uptime: uptimeText(i.uptimeSeconds) })],
    [t('settings.info.started'), dateTime(i.startedAt)],
    [t('settings.info.database'), i.database ? t('settings.info.answering') : t('settings.info.notAnswering')],
    [t('settings.info.project'), i.project?.name ?? t('settings.info.none')],
    [t('settings.info.webBuild'), build],
  ]
}

const MAGI_ORDER: MagusId[] = ['melchior', 'balthasar', 'casper']
const agentModel = (agent: string, model: string) => `${agent} · ${model || t('settings.info.defaultModel')}`

/** Spec 2026-12-18-profile-and-info: one line per Magus and the Synthesizer, from Settings > Magi as saved. */
export function magiRows(cfg: MagiConfig): [string, string][] {
  const rows: [string, string][] = MAGI_ORDER.map((id) => [id.toUpperCase(), agentModel(cfg.magi[id].agent, cfg.magi[id].model)])
  const s = cfg.synthesizer
  const mel = cfg.magi.melchior
  rows.push(['SYNTHESIZER', s ? agentModel(s.agent, s.model) : t('settings.info.melchiorsSuffix', { agentModel: agentModel(mel.agent, mel.model) })])
  return rows
}
