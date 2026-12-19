import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The master key (ticket 07): a 32-byte file in MAGI's data folder, owner-only, created at first start.
 * It is never logged and never handed to a Magus.
 */
export function loadMasterKey(dataDir: string): Buffer {
  const file = join(dataDir, 'master.key')
  if (!existsSync(file)) {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' })
  }
  const key = readFileSync(file)
  if (key.length !== 32) throw new Error(`${file} is not a MAGI master key (expected 32 bytes)`)
  return key
}

/** AES-256-GCM: 12-byte IV ‖ 16-byte tag ‖ ciphertext. */
export function seal(key: Buffer, plain: string): Buffer {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), body])
}

export function open(key: Buffer, sealed: Buffer): string {
  try {
    const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12))
    d.setAuthTag(sealed.subarray(12, 28))
    return Buffer.concat([d.update(sealed.subarray(28)), d.final()]).toString('utf8')
  } catch {
    throw new Error('secret cannot be decrypted with this master key')
  }
}
