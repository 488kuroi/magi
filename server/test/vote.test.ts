import { describe, expect, test } from 'vitest'
import { SYNTH_SYSTEM } from '../src/runtime/synthesizer.js'
import { decisionsOf, parseVote, STOP_BELOW, voteAsk } from '../src/runtime/vote.js'

describe('parseVote', () => {
  test('accepts JSON wrapped in prose', () => {
    expect(parseVote('Here: {"agreement": 72, "why": "ok"} thanks')).toEqual({ agreement: 72, why: 'ok' })
  })
  test('rounds and keeps 0 and 100', () => {
    expect(parseVote('{"agreement": 99.6}')).toEqual({ agreement: 100, why: '' })
    expect(parseVote('{"agreement": 0, "why": "no"}')).toEqual({ agreement: 0, why: 'no' })
  })
  test('rejects out of range and non-JSON', () => {
    expect(parseVote('{"agreement": 101}')).toBeNull()
    expect(parseVote('{"agreement": -1}')).toBeNull()
    expect(parseVote('I agree')).toBeNull()
    expect(parseVote('')).toBeNull()
  })
  test('stop threshold is 50', () => expect(STOP_BELOW).toBe(50))
})

describe('decisionsOf', () => {
  test('empty for no decisions', () => expect(decisionsOf([])).toBe(''))
  test('groups by action, then by outcome, naming the Magi', () => {
    const s = decisionsOf([
      { magus: 'casper', action: 'node --test', as: 'approved' },
      { magus: 'balthasar', action: 'node --test', as: 'denied' },
      { magus: 'melchior', action: 'node --test', as: 'denied' },
    ])
    expect(s).toBe('\n<operator_decisions>\nnode --test: approved for CASPER; denied for BALTHASAR, MELCHIOR\n</operator_decisions>')
  })
})

// Live run 2026-11-12 (seq 154–230): with no decisions in the turn, the Synthesizer wrote "no Magus was denied a step";
// the Magi remembered a denial from an earlier turn and all blocked a trivial reply.
describe('the reply and its score cover this turn only', () => {
  test('the Synthesizer says nothing about approvals when the turn has no decisions', () => {
    expect(SYNTH_SYSTEM).toContain('The <operator_decisions> list, when present, says what the operator approved or denied to each Magus in this turn.')
    expect(SYNTH_SYSTEM).toContain('When there is no <operator_decisions> list, say nothing about approvals, denials or tool steps.')
  })

  test('each Magus scores the reply against this turn, not earlier turns', () => {
    const ask = voteAsk('<answer magus="CASPER">ok</answer>', 'All say ok.')
    expect(ask).toContain('Judge the reply against these answers only: earlier turns of this Conversation are not part of it.')
  })
})

// Live run 2026-11-13 (seq 753–802): only MELCHIOR could read Notion; the Synthesizer described its table
// ("MELCHIOR ha compilato la tabella con 13 elementi…") instead of giving it, so the operator got the content only from MELCHIOR.
describe('the reply carries the content, not a report on the answers', () => {
  test('the Synthesizer gives the content itself, even when one Magus alone has it', () => {
    expect(SYNTH_SYSTEM).toContain('Give the operator the content itself (the list, the table, the figures, the text), taken from the answers; never just describe what a Magus produced.')
    expect(SYNTH_SYSTEM).toContain('When only some Magi could answer, give the content from those that could, and say in one short line which Magi could not and why.')
  })
  test('the Synthesizer may use Markdown, and keeps a table as a table', () => {
    expect(SYNTH_SYSTEM).toContain('Markdown is allowed (tables, lists, bold); keep a table as a table.')
    expect(SYNTH_SYSTEM).not.toContain('Plain text, no headings.')
  })
})

describe('Synthesizer and the merged version', () => {
  test('SYNTH_SYSTEM says how to report a <merge_result>', () => {
    expect(SYNTH_SYSTEM).toContain('<merge_result>')
    expect(SYNTH_SYSTEM).toContain('applied or rejected')
  })
})
