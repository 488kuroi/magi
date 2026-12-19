// Run with: node --test web/test/*.test.ts
// Spec 2026-12-19-languages: the dictionaries, t(), plurals, and the language chosen before sign-in.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { de } from '../src/i18n/de.ts'
import { en } from '../src/i18n/en.ts'
import { es } from '../src/i18n/es.ts'
import { fr } from '../src/i18n/fr.ts'
import { detectLanguage, format, getLanguage, LANGUAGE_NAMES, LANGUAGES, pluralKey, setLanguage, subscribeLanguage, t, tn } from '../src/i18n/index.ts'
import { it as itDict } from '../src/i18n/it.ts'

const DICTS = { en, it: itDict, fr, de, es } as const
const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort()

test('the five languages, each named in its own language', () => {
  assert.deepEqual([...LANGUAGES], ['en', 'it', 'fr', 'de', 'es'])
  assert.deepEqual(LANGUAGE_NAMES, { en: 'English', it: 'Italiano', fr: 'Français', de: 'Deutsch', es: 'Español' })
})

test('the dictionaries have identical key sets, no empty text, and the same {placeholders}', () => {
  const keys = Object.keys(en).sort()
  assert.ok(keys.length > 0)
  for (const [lang, dict] of Object.entries(DICTS)) {
    assert.deepEqual(Object.keys(dict).sort(), keys, `${lang} keys differ from en`)
    for (const k of keys) {
      const v = (dict as Record<string, string>)[k]!
      assert.ok(v.trim() !== '', `${lang}.${k} is empty`)
      assert.deepEqual(vars(v), vars((en as Record<string, string>)[k]!), `${lang}.${k} placeholders differ from en`)
    }
  }
})

test('every plural key has both .one and .other', () => {
  for (const k of Object.keys(en)) {
    if (k.endsWith('.one')) assert.ok(`${k.slice(0, -4)}.other` in en, `${k} has no .other`)
    if (k.endsWith('.other')) assert.ok(`${k.slice(0, -6)}.one` in en, `${k} has no .one`)
  }
})

test('format: {name} is replaced, numbers are written, an unknown {name} is left as it is', () => {
  assert.equal(format('Hello {name}, {n} new', { name: 'Ada', n: 3 }), 'Hello Ada, 3 new')
  assert.equal(format('{a} and {a}', { a: 'x' }), 'x and x')
  assert.equal(format('Hi {who}', {}), 'Hi {who}')
  assert.equal(format('No vars'), 'No vars')
  // a value that looks like a placeholder is not expanded again
  assert.equal(format('{a} {b}', { a: '{b}', b: 'B' }), '{b} B')
})

test('pluralKey: one for 1, other for the rest (French: 0 and 1 are singular)', () => {
  assert.equal(pluralKey('en', 1), 'one')
  assert.equal(pluralKey('en', 0), 'other')
  assert.equal(pluralKey('en', 2), 'other')
  assert.equal(pluralKey('it', 1), 'one')
  assert.equal(pluralKey('it', 5), 'other')
  assert.equal(pluralKey('fr', 0), 'one')
  assert.equal(pluralKey('fr', 1), 'one')
  assert.equal(pluralKey('fr', 2), 'other')
  assert.equal(pluralKey('de', 1), 'one')
  // es: 1,000,000 is "many" in CLDR; the UI has only one and other
  assert.equal(pluralKey('es', 1_000_000), 'other')
})

test('t(): English by default, the language switches at once, {vars} and plurals work, an unknown key shows the key', () => {
  assert.equal(getLanguage(), 'en')
  assert.equal(t('common.save'), 'Save')
  const seen: string[] = []
  const off = subscribeLanguage(() => seen.push(getLanguage()))
  setLanguage('it')
  assert.equal(t('common.save'), 'Salva')
  assert.equal(tn('common.items', 1), '1 elemento')
  assert.equal(tn('common.items', 3), '3 elementi')
  setLanguage('it')
  assert.deepEqual(seen, ['it'], 'listeners are told only of a real change')
  setLanguage('en')
  assert.equal(tn('common.items', 1), '1 item')
  assert.equal(tn('common.items', 0), '0 items')
  assert.equal(t('common.missingFor' as never), 'common.missingFor')
  off()
  assert.equal(getLanguage(), 'en')
})

test('detectLanguage: the browser language picks among the five when it matches, else English', () => {
  assert.equal(detectLanguage(['it-IT', 'en']), 'it')
  assert.equal(detectLanguage(['fr']), 'fr')
  assert.equal(detectLanguage(['de-AT']), 'de')
  assert.equal(detectLanguage(['ES-mx']), 'es')
  assert.equal(detectLanguage(['en-GB']), 'en')
  assert.equal(detectLanguage(['pt-BR']), 'en')
  assert.equal(detectLanguage(['ja', 'it']), 'it', 'the first one that matches wins')
  assert.equal(detectLanguage([]), 'en')
  assert.equal(detectLanguage(undefined), 'en')
})
