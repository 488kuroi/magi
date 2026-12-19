import { describe, expect, test } from 'vitest'
import { shutdown } from '../src/shutdown.js'

describe('shutdown (soft kill)', () => {
  test('runs every step in order and exits 0', async () => {
    const ran: string[] = []
    const code = await shutdown([['a', async () => void ran.push('a')], ['b', async () => void ran.push('b')]], { deadlineMs: 1000, log: () => {} })
    expect(ran).toEqual(['a', 'b'])
    expect(code).toBe(0)
  })

  test('a failing step is logged, the next steps still run, exit code 1', async () => {
    const ran: string[] = []
    const logs: string[] = []
    const code = await shutdown(
      [['stop Magi', async () => Promise.reject(new Error('boom'))], ['close db', async () => void ran.push('db')]],
      { deadlineMs: 1000, log: (l) => void logs.push(l) },
    )
    expect(ran).toEqual(['db'])
    expect(code).toBe(1)
    expect(logs.join('\n')).toContain('stop Magi failed: boom')
  })

  test('a step that hangs is abandoned at the deadline, exit code 1', async () => {
    const logs: string[] = []
    const t0 = Date.now()
    const code = await shutdown([['stop Magi', () => new Promise<void>(() => {})]], { deadlineMs: 200, log: (l) => void logs.push(l) })
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(code).toBe(1)
    expect(logs.join('\n')).toContain('did not finish in 0.2 s')
  })
})
