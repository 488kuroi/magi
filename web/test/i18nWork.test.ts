// Run with: node --test web/test/*.test.ts
// Spec 2026-12-19-languages: the texts built in the web for Tickets, Conversations, Projects and Operations follow the language.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { whenOf } from '../src/conversations/conversationsApi.ts'
import { setLanguage } from '../src/i18n/index.ts'
import { byLabel, dayLabel, KIND_LABEL, KINDS } from '../src/operations/operationsApi.ts'
import { conversationsLabel, kindLabel } from '../src/projects/projects.ts'
import { noticeHead, noticeMark } from '../src/tickets/ticketNotice.ts'

afterEach(() => setLanguage('en'))

test('Italian: plurals, labels, kinds and the day words', () => {
  setLanguage('it')
  assert.equal(conversationsLabel(0), 'Nessuna conversazione')
  assert.equal(conversationsLabel(1), '1 conversazione')
  assert.equal(conversationsLabel(3), '3 conversazioni')
  assert.equal(kindLabel('folder'), 'CARTELLA SEMPLICE')
  assert.equal(KINDS.find((k) => k.key === 'ticket')?.label, 'Ticket')
  assert.equal(KIND_LABEL.conversation, 'CONVERSAZIONE')
  assert.equal(byLabel('user'), 'Te')
  assert.equal(byLabel('system'), 'MAGI')
  const now = new Date(2026, 11, 7, 12)
  assert.equal(whenOf(new Date(2026, 11, 7, 9, 5).toISOString(), now), 'Oggi 09:05')
  assert.equal(whenOf(new Date(2026, 11, 6, 23, 59).toISOString(), now), 'Ieri 23:59')
  assert.match(dayLabel(new Date(2026, 11, 7, 9).toISOString(), now), /^Oggi · /)
  assert.equal(noticeHead({ source: 'jira', key: 'KAN-31' }), 'Il Ticket KAN-31 è cambiato in Jira')
  assert.equal(noticeMark('pending'), 'Ticket modificato')
})

test('the language change is read at once, and English comes back', () => {
  setLanguage('fr')
  assert.equal(conversationsLabel(0), 'Aucune conversation')
  assert.equal(conversationsLabel(1), '1 conversation')
  setLanguage('en')
  assert.equal(conversationsLabel(2), '2 conversations')
})
