import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import { loadMasterKey, open, seal } from '../src/secrets.js'

describe('secrets', () => {
  const key = randomBytes(32)

  test('seal then open gives the text back', () => {
    expect(open(key, seal(key, 'lin_api_secret'))).toBe('lin_api_secret')
  })

  test('two seals of the same text differ and hide it', () => {
    const a = seal(key, 'same')
    const b = seal(key, 'same')
    expect(a.equals(b)).toBe(false)
    expect(a.includes(Buffer.from('same'))).toBe(false)
  })

  test('opening with another master key fails with a clear message', () => {
    expect(() => open(randomBytes(32), seal(key, 'x'))).toThrow('secret cannot be decrypted with this master key')
  })

  test('the master key file is created once, 32 bytes, owner-only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'magi-mk-'))
    const k1 = loadMasterKey(dir)
    expect(k1).toHaveLength(32)
    expect(statSync(join(dir, 'master.key')).mode & 0o777).toBe(0o600)
    expect(loadMasterKey(dir).equals(k1)).toBe(true)
    expect(readFileSync(join(dir, 'master.key')).equals(k1)).toBe(true)
  })
})
