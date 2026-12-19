/** Which files go inside Ticket text as images, and their pixel size (read from the file header, no dependency). */

const TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const EXT = /\.(png|jpe?g|gif|webp)$/i

/** PNG, JPEG, GIF or WebP: by MIME type, or by extension when the type is empty. */
export function isImage(f: { name: string; type: string }): boolean {
  const type = f.type.split(';')[0]!.trim().toLowerCase()
  return type ? TYPES.has(type) : EXT.test(f.name)
}

type Size = { width: number; height: number }
const ok = (width: number, height: number): Size | null => (width > 0 && height > 0 ? { width, height } : null)

/** The pixel size of a PNG, JPEG, GIF or WebP, or null when the bytes are none of these or are cut short. */
export function imageSize(b: Buffer): Size | null {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('latin1', 12, 16) === 'IHDR') return ok(b.readUInt32BE(16), b.readUInt32BE(20))
  if (b.length >= 10 && (b.toString('latin1', 0, 6) === 'GIF87a' || b.toString('latin1', 0, 6) === 'GIF89a')) return ok(b.readUInt16LE(6), b.readUInt16LE(8))
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) return jpeg(b)
  if (b.length >= 16 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return webp(b)
  return null
}

function jpeg(b: Buffer): Size | null {
  let i = 2
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null
    const marker = b[i + 1]!
    if (marker === 0xff) {
      i++
      continue
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2
      continue
    }
    const len = b.readUInt16BE(i + 2)
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 9 > b.length) return null
      return ok(b.readUInt16BE(i + 7), b.readUInt16BE(i + 5))
    }
    if (marker === 0xd9 || marker === 0xda) return null
    i += 2 + len
  }
  return null
}

function webp(b: Buffer): Size | null {
  const chunk = b.toString('latin1', 12, 16)
  const d = 20
  if (chunk === 'VP8X' && b.length >= d + 10) return ok(b.readUIntLE(d + 4, 3) + 1, b.readUIntLE(d + 7, 3) + 1)
  if (chunk === 'VP8L' && b.length >= d + 5 && b[d] === 0x2f) {
    const bits = b.readUInt32LE(d + 1)
    return ok((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)
  }
  if (chunk === 'VP8 ' && b.length >= d + 10 && b[d + 3] === 0x9d && b[d + 4] === 0x01 && b[d + 5] === 0x2a)
    return ok(b.readUInt16LE(d + 6) & 0x3fff, b.readUInt16LE(d + 8) & 0x3fff)
  return null
}
