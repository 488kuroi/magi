// Settings > Profile against the MAGI server (server/src/auth.ts): what the login stores, the display name (PUT /api/login/name) and
// the password change (POST /api/login/password), spec 2026-12-18-profile-and-info. MAGI has one user; the name is not used to sign
// in. The `.ts` extension lets node --test load this file without a bundler.
import { rememberLanguage, setLanguage, t, type Language } from '../i18n/index.ts'
import { apiFetch, refreshAuth } from '../shell/authApi.ts'
import { dateTime } from './infoApi.ts'

export interface SessionInfo {
  method: 'password'
  /** The display name; '' = none set. */
  displayName: string
  /** The UI language saved with the user (spec 2026-12-19-languages). */
  language: Language
  signedInAt: string | null
  expiresAt: string | null
  /** Live (unexpired) sessions, this one included. */
  sessions: number
  /** The password still has to be changed (it came from MAGI_INITIAL_PASSWORD, spec 2026-12-19-initial-password). */
  mustChange: boolean
}

const whyOf = async (res: Response) => ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? t('profile.serverError', { status: res.status })

export async function getSession(): Promise<{ session: SessionInfo } | { error: string }> {
  try {
    const res = await apiFetch('/api/login/session')
    return res.ok ? { session: (await res.json()) as SessionInfo } : { error: await whyOf(res) }
  } catch {
    return { error: t('profile.unreachable') }
  }
}

export function sessionRows(s: SessionInfo): [string, string][] {
  return [
    [t('profile.row.signIn'), t('profile.row.method')],
    [t('profile.row.signedIn'), s.signedInAt ? dateTime(s.signedInAt) : t('profile.unknown')],
    [t('profile.row.sessionEnds'), s.expiresAt ? dateTime(s.expiresAt) : t('profile.unknown')],
    [t('profile.row.liveSessions'), String(s.sessions)],
  ]
}

/** The name to show: the display name, else MAGI's one user, "magi". */
export const shownName = (displayName: string): string => displayName || 'magi'

/** Null when saved, else why not. */
export async function setDisplayName(name: string): Promise<string | null> {
  try {
    const res = await apiFetch('/api/login/name', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) })
    return res.ok ? null : await whyOf(res)
  } catch {
    return t('profile.unreachable')
  }
}

/**
 * Saves the UI language (PUT /api/login/language) and, once the server has it, shows it at once. Null when saved, else why not (the
 * language stays as it was).
 */
export async function saveLanguage(language: Language): Promise<string | null> {
  try {
    const res = await apiFetch('/api/login/language', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ language }) })
    if (!res.ok) return await whyOf(res)
    rememberLanguage(language)
    setLanguage(language)
    return null
  } catch {
    return t('profile.unreachable')
  }
}

/** The new password's shortest length, as at setup (server/src/auth.ts MIN_PASSWORD). */
const MIN_PASSWORD = 12

/** Null when changed (every other session has ended), else why not. The two new ones are checked here first. */
export async function changePassword(current: string, next: string, again: string): Promise<string | null> {
  if (next !== again) return t('profile.pwDiffer')
  if (next.length < MIN_PASSWORD) return t('profile.pwShort', { min: MIN_PASSWORD })
  try {
    const res = await apiFetch('/api/login/password', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ current, password: next }) })
    return res.ok ? null : await whyOf(res)
  } catch {
    return t('profile.unreachable')
  }
}

/** The "Choose your password" page: the same change as Profile's; once it is done the server no longer asks, so the app opens. */
export async function choosePassword(current: string, next: string, again: string): Promise<string | null> {
  const why = await changePassword(current, next, again)
  if (why === null) await refreshAuth()
  return why
}
