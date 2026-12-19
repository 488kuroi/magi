// UI localization (spec 2026-12-19-languages): English by default plus Italian, French, German and Spanish. No dependency.
// `t('area.key', { name })` returns the text in the current language; `{name}` is replaced; `tn('area.key', n)` picks `.one` or `.other`.
// The language is chosen on Profile and saved on the server (PUT /api/login/language); before sign-in the browser's language picks
// among the five (detectLanguage), else English. Text from the server and the Magi's own replies are not translated.
//
// Call t() while rendering, never at module load (a constant built at load stays in the first language). App re-renders when the
// language changes (useLanguage), so every component below it shows the new text at once.
import { useSyncExternalStore } from 'react'
import { de } from './de.ts'
import { en } from './en.ts'
import type { Dict } from './en.ts'
import { es } from './es.ts'
import { fr } from './fr.ts'
import { it } from './it.ts'

export const LANGUAGES = ['en', 'it', 'fr', 'de', 'es'] as const
export type Language = (typeof LANGUAGES)[number]
/** Each language written in its own language (the select on Profile). */
export const LANGUAGE_NAMES: Record<Language, string> = { en: 'English', it: 'Italiano', fr: 'Français', de: 'Deutsch', es: 'Español' }

export type Key = keyof typeof en
/** The base of every `base.one` / `base.other` pair. */
export type PluralKey = { [K in Key]: K extends `${infer B}.other` ? B : never }[Key]
export type Vars = Record<string, string | number>

const DICTS: Record<Language, Dict> = { en, it, fr, de, es }

export const isLanguage = (v: unknown): v is Language => typeof v === 'string' && (LANGUAGES as readonly string[]).includes(v)

/** The first of the browser's languages (`navigator.languages`) that is one of the five; English when none is. */
export function detectLanguage(preferred: readonly string[] | undefined): Language {
  for (const tag of preferred ?? []) {
    const base = tag.toLowerCase().split('-')[0]
    if (isLanguage(base)) return base
  }
  return 'en'
}
/** The browser's language, as detectLanguage reads it (English where there is no navigator, as in tests). */
export const browserLanguage = (): Language => detectLanguage(typeof navigator === 'undefined' ? undefined : navigator.languages?.length ? navigator.languages : [navigator.language])

/** Replaces each `{name}` with vars.name in one pass (a value is never expanded again); an unknown `{name}` stays. */
export function format(template: string, vars?: Vars): string {
  if (!vars) return template
  return template.replace(/\{(\w+)\}/g, (m, name: string) => (Object.hasOwn(vars, name) ? String(vars[name]) : m))
}

/** `one` or `other` for n in a language (French counts 0 as one). Other CLDR categories fall to `other`: the UI has two forms. */
export function pluralKey(lang: Language, n: number): 'one' | 'other' {
  return new Intl.PluralRules(lang).select(n) === 'one' ? 'one' : 'other'
}

let current: Language = 'en'
const listeners = new Set<() => void>()
export const getLanguage = (): Language => current
export function setLanguage(next: Language): void {
  if (next === current) return
  current = next
  for (const fn of listeners) fn()
}
/** For useSyncExternalStore. */
export function subscribeLanguage(fn: () => void): () => void {
  listeners.add(fn)
  return () => void listeners.delete(fn)
}
/** Re-renders the component when the language changes; App calls it once and everything under it follows. */
export const useLanguage = (): Language => useSyncExternalStore(subscribeLanguage, getLanguage)

/** The text for `key` in the current language; English when a language lacks it; the key itself when nobody has it. */
export function t(key: Key, vars?: Vars): string {
  const text = DICTS[current][key] ?? en[key] ?? key
  return format(text, vars)
}
/** A counted text: `key.one` or `key.other` by n; `{count}` is n unless vars say otherwise. */
export function tn(key: PluralKey, n: number, vars?: Vars): string {
  return t(`${key}.${pluralKey(current, n)}` as Key, { count: n, ...vars })
}

/**
 * The last language used in MAGI in this browser (2026-12-19, user): the login page showed the browser's language after another was
 * chosen on Profile. Kept in localStorage; read before sign-in, written when the user's language is known or saved.
 */
const REMEMBERED = 'magi.language'
export function rememberedLanguage(): Language | null {
  try {
    const v = typeof localStorage === 'undefined' ? null : localStorage.getItem(REMEMBERED)
    return isLanguage(v) ? v : null
  } catch {
    return null
  }
}
export function rememberLanguage(lang: Language): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(REMEMBERED, lang)
  } catch {
    // A browser that refuses storage keeps following its own language.
  }
}
