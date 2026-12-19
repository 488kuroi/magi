// Spec 2026-12-08-requirements-watcher: while a Ticket notice waits, MAGI's hard-to-undo steps wait for the user's answer.
import { describe, expect, test } from 'vitest'
import { Holds } from '../src/runtime/hold.js'

describe('Holds', () => {
  test('no notice: wait goes on at once', async () => {
    const h = new Holds()
    expect(h.state('c1')).toBeNull()
    await expect(h.wait('c1')).resolves.toBeUndefined()
  })

  test('a waiting step goes on when the notice is answered (state back to none), not before; other Conversations are free', async () => {
    const h = new Holds()
    h.set('c1', 'pending')
    let done = false
    const w = h.wait('c1').then(() => (done = true))
    await h.wait('c2')
    await Promise.resolve()
    expect(done).toBe(false)
    h.set('c1', 'review')
    await Promise.resolve()
    expect(done).toBe(false)
    h.set('c1', null)
    await w
    expect(done).toBe(true)
  })

  test('drop refuses the steps waiting now with the reason; the hold stays for later ones', async () => {
    const h = new Holds()
    h.set('c1', 'review')
    const w = h.wait('c1')
    h.drop('c1', 'the Magi review the Ticket change')
    await expect(w).rejects.toThrow('the Magi review the Ticket change')
    expect(h.state('c1')).toBe('review')
    let later = false
    void h.wait('c1').then(() => (later = true))
    await Promise.resolve()
    expect(later).toBe(false)
    h.set('c1', null)
    await Promise.resolve()
    expect(later).toBe(true)
  })
})
