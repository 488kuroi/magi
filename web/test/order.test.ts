// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { latest, serial } from '../src/tickets/order.ts'

test('serial runs each call after the one before has finished, in call order', async () => {
  const run = serial()
  const log: string[] = []
  let release!: () => void
  const slow = run(async () => {
    log.push('a start')
    await new Promise<void>((r) => (release = r))
    log.push('a end')
  })
  const fast = run(async () => {
    log.push('b')
  })
  await Promise.resolve()
  assert.deepEqual(log, ['a start'])
  release()
  await Promise.all([slow, fast])
  assert.deepEqual(log, ['a start', 'a end', 'b'])
})

test('serial goes on after a failed call, and the failure reaches its caller', async () => {
  const run = serial()
  await assert.rejects(run(async () => Promise.reject(new Error('no'))), /no/)
  assert.equal(await run(async () => 2), 2)
})

test('latest: only the newest request is still current', () => {
  const take = latest()
  const first = take()
  const second = take()
  assert.equal(first(), false)
  assert.equal(second(), true)
})
