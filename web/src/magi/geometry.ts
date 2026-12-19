import type { MagusId } from './types'

export type Pt = [number, number]

/** Display coordinate space: 1000 x 500 (SVG viewBox). */
export const VIEW_W = 1000
export const VIEW_H = 500

export const SHAPES: Record<MagusId, Pt[]> = {
  balthasar: [[348, 30], [656, 30], [656, 228], [616, 268], [388, 268], [348, 228]],
  casper: [[42, 250], [288, 250], [424, 386], [424, 478], [42, 478]],
  melchior: [[958, 250], [712, 250], [576, 386], [576, 478], [958, 478]],
}

/** Where the name/status text block is centred inside each shape. */
export const LABEL_ANCHOR: Record<MagusId, Pt> = {
  balthasar: [502, 128],
  casper: [218, 372],
  melchior: [782, 372],
}

/** Text plate behind each label; stable objects so memoised overlays don't recompute. */
export const PLATE: Record<MagusId, { x: number; y: number; w: number; h: number }> = {
  balthasar: { x: 352, y: 96, w: 300, h: 90 },
  casper: { x: 68, y: 340, w: 300, h: 90 },
  melchior: { x: 632, y: 340, w: 300, h: 90 },
}

export const toPoints = (pts: Pt[]) => pts.map((p) => p.join(',')).join(' ')

export function pointInPolygon([x, y]: Pt, poly: Pt[]): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

export function bbox(poly: Pt[]) {
  const xs = poly.map((p) => p[0])
  const ys = poly.map((p) => p[1])
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) }
}
