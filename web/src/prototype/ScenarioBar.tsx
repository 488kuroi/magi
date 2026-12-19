// PROTOTYPE ONLY: dev-time switcher between mock scenarios. Never shipped (gated by import.meta.env.DEV).
import { useEffect, type CSSProperties } from 'react'
import { SCENARIOS, type Scenario } from '../magi/mock'

interface Props {
  scenario: Scenario
  onScenario: (s: Scenario) => void
}

export function ScenarioBar({ scenario, onScenario }: Props) {
  const idx = SCENARIOS.findIndex((s) => s.key === scenario)
  const go = (delta: number) => {
    const next = SCENARIOS[(idx + delta + SCENARIOS.length) % SCENARIOS.length].key
    const url = new URL(location.href)
    url.searchParams.set('scenario', next)
    history.replaceState(null, '', url)
    onScenario(next)
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      if (t.closest('input, textarea, [contenteditable]')) return
      if (e.key === 'ArrowLeft') go(-1)
      if (e.key === 'ArrowRight') go(1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  return (
    <div style={bar} role="toolbar" aria-label="Prototype scenario switcher">
      <button style={btn} onClick={() => go(-1)} aria-label="Previous scenario">←</button>
      <span style={{ minWidth: 150, textAlign: 'center' }}>
        {idx + 1}/{SCENARIOS.length} · {SCENARIOS[idx]?.label}
      </span>
      <button style={btn} onClick={() => go(1)} aria-label="Next scenario">→</button>
    </div>
  )
}

const bar: CSSProperties = {
  position: 'fixed',
  bottom: 16,
  right: 16,
  display: 'flex',
  gap: 8,
  alignItems: 'center',
  padding: '6px 10px',
  background: '#fff',
  color: '#111',
  borderRadius: 999,
  boxShadow: '0 4px 16px rgba(0,0,0,.5)',
  font: '13px system-ui, sans-serif',
  zIndex: 10,
}

const btn: CSSProperties = {
  border: '1px solid #ccc',
  background: '#f4f4f4',
  color: '#111',
  borderRadius: 999,
  padding: '3px 10px',
  cursor: 'pointer',
  font: 'inherit',
}
