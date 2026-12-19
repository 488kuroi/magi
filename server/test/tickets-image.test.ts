import { deflateSync } from 'node:zlib'
import { describe, expect, test } from 'vitest'
import { imageSize, isImage } from '../src/tickets/image.js'

const DOT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')

function png(w: number, h: number): Buffer {
  const chunk = (t: string, d: Buffer) => {
    const l = Buffer.alloc(4)
    l.writeUInt32BE(d.length)
    return Buffer.concat([l, Buffer.from(t), d, Buffer.alloc(4)])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.alloc((w * 3 + 1) * h))), chunk('IEND', Buffer.alloc(0))])
}

function jpeg(w: number, h: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0])
  const sof = Buffer.from([0xff, 0xc2, 0x00, 0x11, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1])
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])])
}

function gif(w: number, h: number): Buffer {
  const b = Buffer.alloc(13)
  b.write('GIF89a')
  b.writeUInt16LE(w, 6)
  b.writeUInt16LE(h, 8)
  return b
}

function riff(chunk: string, body: Buffer): Buffer {
  const head = Buffer.alloc(20)
  head.write('RIFF')
  head.writeUInt32LE(12 + body.length, 4)
  head.write('WEBP', 8)
  head.write(chunk, 12)
  head.writeUInt32LE(body.length, 16)
  return Buffer.concat([head, body])
}
const u24 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255]
const webpX = (w: number, h: number) => riff('VP8X', Buffer.from([0, 0, 0, 0, ...u24(w - 1), ...u24(h - 1)]))
const webpL = (w: number, h: number) => {
  const bits = (w - 1) | ((h - 1) << 14)
  return riff('VP8L', Buffer.from([0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >>> 24) & 255]))
}
const webpLossy = (w: number, h: number) => riff('VP8 ', Buffer.from([0, 0, 0, 0x9d, 0x01, 0x2a, w & 255, w >> 8, h & 255, h >> 8]))

describe('isImage', () => {
  test('png, jpeg, gif, webp by type; by extension when the type is empty', () => {
    expect(isImage({ name: 'a.png', type: 'image/png' })).toBe(true)
    expect(isImage({ name: 'shot', type: 'image/webp' })).toBe(true)
    expect(isImage({ name: 'a.JPG', type: '' })).toBe(true)
    expect(isImage({ name: 'a.gif', type: '' })).toBe(true)
  })
  test('svg, heic, pdf and unknown are files', () => {
    expect(isImage({ name: 'a.svg', type: 'image/svg+xml' })).toBe(false)
    expect(isImage({ name: 'a.heic', type: 'image/heic' })).toBe(false)
    expect(isImage({ name: 'a.pdf', type: 'application/pdf' })).toBe(false)
    expect(isImage({ name: 'a.svg', type: '' })).toBe(false)
    expect(isImage({ name: 'a.png', type: 'application/pdf' })).toBe(false)
  })
})

describe('imageSize', () => {
  test('png', () => {
    expect(imageSize(DOT)).toEqual({ width: 1, height: 1 })
    expect(imageSize(png(40, 20))).toEqual({ width: 40, height: 20 })
  })
  test('jpeg (progressive SOF after APP0)', () => expect(imageSize(jpeg(640, 480))).toEqual({ width: 640, height: 480 }))
  test('gif', () => expect(imageSize(gif(300, 7))).toEqual({ width: 300, height: 7 }))
  test('webp VP8X, VP8L and VP8', () => {
    expect(imageSize(webpX(1920, 1080))).toEqual({ width: 1920, height: 1080 })
    expect(imageSize(webpL(33, 17))).toEqual({ width: 33, height: 17 })
    expect(imageSize(webpLossy(100, 50))).toEqual({ width: 100, height: 50 })
  })
  test('truncated or unknown bytes give null', () => {
    expect(imageSize(png(40, 20).subarray(0, 18))).toBeNull()
    expect(imageSize(jpeg(10, 10).subarray(0, 12))).toBeNull()
    expect(imageSize(Buffer.from('%PDF-1.7'))).toBeNull()
    expect(imageSize(Buffer.alloc(0))).toBeNull()
  })
})
