// PROTOTYPE ONLY: bottom-centre switcher between UI variants, kept in ?<param>=. Keys [ and ] cycle. Never shipped.
import { useEffect, type CSSProperties } from 'react'

export function VariantBar<K extends string>({ param, variants, current, onChange }: { param: string; variants: { key: K; label: string }[]; current: K; onChange: (k: K) => void }) {
  const idx = Math.max(0, variants.findIndex((v) => v.key === current))
  const go = (d: number) => {
    const next = variants[(idx + d + variants.length) % variants.length].key
    const url = new URL(location.href)
    url.searchParams.set(param, next)
    history.replaceState(null, '', url)
    onChange(next)
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, [contenteditable]')) return
      if (e.key === '[') go(-1)
      if (e.key === ']') go(1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })
  if (!import.meta.env.DEV) return null
  return (
    <div style={bar} role="toolbar" aria-label="Prototype variant switcher">
      <button style={btn} onClick={() => go(-1)} aria-label="Previous variant">←</button>
      <span style={{ minWidth: 130, textAlign: 'center' }}>
        {variants[idx].key} ({variants[idx].label})
      </span>
      <button style={btn} onClick={() => go(1)} aria-label="Next variant">→</button>
    </div>
  )
}

const bar: CSSProperties = {
  position: 'fixed', bottom: 16, left: 'calc(50% + var(--nav-w, 0px) / 2)', transform: 'translateX(-50%)', display: 'flex', gap: 8, alignItems: 'center',
  padding: '6px 10px', background: '#fff', color: '#111', borderRadius: 999, boxShadow: '0 4px 16px rgba(0,0,0,.5)', font: '13px system-ui, sans-serif', zIndex: 30,
}
const btn: CSSProperties = { border: '1px solid #ccc', background: '#f4f4f4', color: '#111', borderRadius: 999, padding: '3px 10px', cursor: 'pointer', font: 'inherit' }
