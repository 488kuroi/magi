import { describe, expect, test } from 'vitest'
import { autoOf, lastMergeOf, magiWithTurns, mergeRetryOf, modelsOf, notesOf, turnsOf } from '../src/hub.js'

const ev = (type: string, more: Record<string, unknown> = {}) => ({ seq: 1, at: '', type, ...more })

describe('stored Conversation state', () => {
  test('turnsOf counts every message, to one Magus or to all', () => {
    expect(turnsOf([ev('user', { to: 'all' }), ev('user', { to: 'casper' }), ev('say'), ev('user', { to: 'all' })])).toBe(3)
  })

  test('fixes3: magiWithTurns names each Magus a stored message went to (to all = all three); none with no message', () => {
    expect(magiWithTurns([])).toEqual([])
    expect(magiWithTurns([ev('user', { to: 'casper' }), ev('say', { magus: 'melchior' }), ev('user', { to: 'casper' })])).toEqual(['casper'])
    expect(magiWithTurns([ev('user', { to: 'balthasar' }), ev('user', { to: 'all' })])).toEqual(['melchior', 'balthasar', 'casper'])
  })

  test('lastMergeOf is the turn of the last merge-done (R1), 0 when none', () => {
    expect(lastMergeOf([ev('user', { to: 'all' })])).toBe(0)
    expect(lastMergeOf([ev('user', { to: 'all' }), ev('merge-done'), ev('user', { to: 'all' }), ev('merge-done'), ev('user', { to: 'all' }), ev('synth')])).toBe(2)
  })

  test('autoOf is true with no auto event and follows the last one', () => {
    expect(autoOf([ev('user', { to: 'all' })])).toBe(true)
    expect(autoOf([ev('auto', { on: false }), ev('auto', { on: true }), ev('auto', { on: false })])).toBe(false)
  })

  test('S-04: notesOf reads the start notes from the stored history (old text-only lines and other system lines are ignored)', () => {
    expect(
      notesOf([
        ev('system', { text: 'CASPER instructions sent as a message, less reliable', note: 'instructions-as-message', about: 'casper', kind: 'gemini' }),
        ev('system', { text: 'x', note: 'session-lost', about: 'melchior', kind: 'claude' }),
        ev('system', { text: 'BALTHASAR instructions sent as a message, less reliable' }),
        ev('system', { text: 'y', note: 'other', about: 'casper', kind: 'claude' }),
        ev('system', { text: 'z', note: 'session-lost', about: 'nobody', kind: 'claude' }),
      ]),
    ).toEqual([
      { magus: 'casper', kind: 'gemini', note: 'instructions-as-message' },
      { magus: 'melchior', kind: 'claude', note: 'session-lost' },
    ])
  })

  test('S-11: modelsOf is the last model each Magus reported, with its agent kind (a line without a model is skipped)', () => {
    expect(
      modelsOf([
        ev('agent', { magus: 'casper', kind: 'claude', model: 'a' }),
        ev('agent', { magus: 'casper', kind: 'claude', model: null }),
        ev('agent', { magus: 'melchior', kind: 'gemini', model: 'g' }),
        ev('agent', { magus: 'casper', kind: 'gemini', model: 'b' }),
      ]),
    ).toEqual({ casper: { kind: 'gemini', model: 'b' }, melchior: { kind: 'gemini', model: 'g' } })
  })

  test('update 2026-12-19: mergeRetryOf says whether the last turn ended FAILED because its merge failed, and what it needs', () => {
    const failed = [ev('user', { to: 'all', text: 'Add cases' }), ev('merge-start'), ev('merge-scores', { integrator: 'casper' }), ev('merge-failed', { text: 'x' }), ev('synth'), ev('verdict', { ok: false }), ev('turn-end')]
    expect(mergeRetryOf(failed)).toEqual({ ok: true, question: 'Add cases', integrator: 'casper' })
    // Closing lines after the turn (a restart, the Magi going offline) do not hide it.
    expect(mergeRetryOf([...failed, ev('system', { text: 'MAGI paused' }), ev('status', { magus: 'casper', status: 'offline' })])).toMatchObject({ ok: true })
    // A failed retry is retryable again, with the integrator it used.
    const again = [...failed, ev('merge-retry', { integrator: 'melchior' }), ev('merge-failed', { text: 'y' }), ev('verdict', { ok: false }), ev('turn-end')]
    expect(mergeRetryOf(again)).toEqual({ ok: true, question: 'Add cases', integrator: 'melchior' })
    const no = (events: ReturnType<typeof ev>[]) => {
      const r = mergeRetryOf(events)
      return r.ok ? null : r.reason
    }
    expect(no([])).toContain('no turn')
    // Not the last turn any more (a later message), running, the merge did not fail, or it was published.
    expect(no([...failed, ev('user', { to: 'all', text: 'next' }), ev('synth'), ev('verdict', { ok: true }), ev('turn-end')])).toContain('merge failed')
    expect(no([...failed, ev('user', { to: 'casper', text: 'one' }), ev('reply'), ev('turn-end')])).toContain('to all three')
    expect(no([...failed, ev('ticket-review', { text: 'r' }), ev('turn-end')])).toContain('to all three')
    expect(no(failed.slice(0, -1))).toContain('running')
    expect(no([...failed, ev('merge-retry', { integrator: 'casper' })])).toContain('running')
    expect(no([ev('user', { to: 'all', text: 'q' }), ev('verdict', { ok: false, objectors: ['casper'] }), ev('turn-end')])).toContain('merge failed')
    expect(no([ev('user', { to: 'all', text: 'q' }), ev('merge-blocked'), ev('verdict', { ok: false }), ev('turn-end')])).toContain('merge failed')
    expect(no([...failed, ev('merge-retry', { integrator: 'casper' }), ev('merge-done'), ev('verdict', { ok: true, retried: true }), ev('turn-end')])).toContain('merge failed')
  })
})
