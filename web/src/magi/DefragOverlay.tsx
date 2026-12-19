import { useMemo } from 'react'
import { bbox, pointInPolygon, type Pt } from './geometry'

const CELL = 12
const STEP = 14

/** Deterministic hash → [0,1). Same seed + cell always gives the same value. */
function hash(seed: number, a: number, b: number) {
  let h = (seed * 374761393 + a * 668265263 + b * 2147483647) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  h ^= h >>> 16
  return (h >>> 0) / 4294967296
}

interface Props {
  shape: Pt[]
  seed: number
  /** 0..1 */
  used: number
  color: string
  /** Area kept free of cells (the text plate). Cells under it are not counted. */
  exclude?: { x: number; y: number; w: number; h: number }
}

/**
 * Defrag-style cells filling the shape. The number of filled cells is exactly
 * round(used * cellsInsideShape), so the area reads as the real percentage.
 * Cells fill in clumps (coarse noise + fine jitter), like an old defragmenter.
 */
export function DefragOverlay({ shape, seed, used, color, exclude }: Props) {
  const ordered = useMemo(() => {
    const hidden = (x: number, y: number) =>
      !!exclude &&
      x + CELL > exclude.x &&
      x < exclude.x + exclude.w &&
      y + CELL > exclude.y &&
      y < exclude.y + exclude.h
    const { x0, y0, x1, y1 } = bbox(shape)
    const cells: { x: number; y: number; rank: number }[] = []
    for (let y = y0 + 2; y + CELL <= y1; y += STEP) {
      for (let x = x0 + 2; x + CELL <= x1; x += STEP) {
        const corners: Pt[] = [[x, y], [x + CELL, y], [x, y + CELL], [x + CELL, y + CELL]]
        if (!corners.every((c) => pointInPolygon(c, shape))) continue
        if (hidden(x, y)) continue
        const gx = Math.floor((x - x0) / STEP)
        const gy = Math.floor((y - y0) / STEP)
        const coarse = hash(seed, Math.floor(gx / 4), Math.floor(gy / 3))
        const fine = hash(seed + 7, gx, gy)
        cells.push({ x, y, rank: coarse * 0.75 + fine * 0.25 })
      }
    }
    return cells.sort((a, b) => a.rank - b.rank)
  }, [shape, seed, exclude])

  const filled = Math.round(Math.max(0, Math.min(1, used)) * ordered.length)

  return (
    <g className="defrag" aria-hidden>
      {ordered.map((c, i) => (
        <rect
          key={`${c.x}-${c.y}`}
          x={c.x}
          y={c.y}
          width={CELL}
          height={CELL}
          fill={color}
          style={{ opacity: i < filled ? 0.92 : 0, transitionDelay: `${(i % 40) * 12}ms` }}
        />
      ))}
    </g>
  )
}
