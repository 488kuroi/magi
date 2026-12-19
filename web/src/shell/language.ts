// Which language the UI shows (spec 2026-12-19-languages). Before sign-in (login, first start, server down) the browser's language picks
// among the five if one matches, else English; once signed in, the one saved with the user (GET /api/login/session) wins.
import { detectLanguage, isLanguage, setLanguage } from '../i18n/index.ts'
import { getSession } from '../settings/profileApi.ts'
import type { AuthState } from './authApi.ts'

/** The browser's languages, in its order (`navigator.languages`); empty where there is no navigator. */
const browserLanguages = (): readonly string[] =>
  typeof navigator === 'undefined' ? [] : navigator.languages?.length ? navigator.languages : navigator.language ? [navigator.language] : []

/** Sets the UI language for this auth state. `preferred` stands in for the browser's languages (tests). Resolves once it is set. */
export async function syncLanguage(auth: AuthState, preferred: readonly string[] = browserLanguages()): Promise<void> {
  const fallback = detectLanguage(preferred)
  if (auth !== 'app' && auth !== 'change') return setLanguage(fallback)
  const r = await getSession()
  setLanguage('session' in r && isLanguage(r.session.language) ? r.session.language : fallback)
}
