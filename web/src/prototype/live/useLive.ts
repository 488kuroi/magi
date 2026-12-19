// PROTOTYPE (live Magi): drives the console home from the throwaway bridge (prototypes/live-magi-throwaway/bridge.mjs)
// instead of the mock scenarios. Turned on with `?live`. State is rebuilt from the bridge's event replay on every (re)connect.
import { useCallback, useEffect, useState } from 'react'
import type { Attachment } from '../../magi/attachments'
import type { ConsoleEntry } from '../../magi/consoleMock'
import { mockMagi } from '../../magi/mock'
import type { MagusId, MagusStatus, MagusView, Operation, ServiceMessage } from '../../magi/types'
import type { ApprovalKind, ApprovalRequest, Resolution } from '../approvals/approvalMock'
import type { ResolvedMap } from '../approvals/ApprovalSheet'

export const LIVE = new URLSearchParams(location.search).has('live')

const IDS: MagusId[] = ['melchior', 'balthasar', 'casper']
const DEFAULT_WINDOW = 1_000_000

type LiveEvent = { t: string; type: string; magus?: MagusId; [k: string]: unknown }

interface State {
  status: Record<MagusId, MagusStatus>
  ctx: Record<MagusId, number | null>
  window: Record<MagusId, number>
  cost: Record<MagusId, number>
  entries: ConsoleEntry[]
  log: ServiceMessage[]
  approvals: ApprovalRequest[]
  resolved: ResolvedMap
  synthCost: number
  /** Each Magus's score of the last MAGI reply, 0–100 (cleared by the next operator message). */
  agreement: Partial<Record<MagusId, number>>
  verdict: { ok: boolean } | null
}

const per = <T,>(v: T) => ({ melchior: v, balthasar: v, casper: v })
const empty = (): State => ({
  status: per<MagusStatus>('offline'),
  ctx: per<number | null>(null),
  window: per(DEFAULT_WINDOW),
  cost: per(0),
  entries: [],
  log: [],
  approvals: [],
  resolved: {},
  synthCost: 0,
  agreement: {},
  verdict: null,
})

const kindOf = (tool: string): ApprovalKind => (tool === 'Bash' ? 'bash' : ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool) ? 'edit' : 'other')
const up = (id: MagusId) => id.toUpperCase()

function apply(s: State, e: LiveEvent): State {
  const m = e.magus as MagusId
  const log = (text: string, level: ServiceMessage['level'] = 'ok') => [...s.log, { time: e.t, text, level }]
  switch (e.type) {
    case 'system':
      return { ...s, entries: [...s.entries, { kind: 'system', text: String(e.text) }] }
    case 'user': {
      const files = (e.files as string[]) ?? []
      const text = String(e.text) + (files.length ? ` [${files.join(', ')}]` : '')
      const to = e.to as MagusId | 'all'
      const q = text.length > 18 ? `${text.slice(0, 18)}…` : text
      // A new question starts a fresh service log (as the mock home does): SYS reflects this turn, not the last one.
      return { ...s, agreement: {}, verdict: null, entries: [...s.entries, { kind: 'user', to, text }], log: [{ time: e.t, level: 'ok', text: `${to === 'all' ? 'QUESTION → ALL' : `PRIORITY → ${up(to)}`}: "${q}"` }] }
    }
    // What each Magus says and does stays in its own tab; ALL gets one reply (ticket 08 addendum, 2026-11-12).
    case 'say':
      return { ...s, entries: [...s.entries, { kind: 'say', magus: m, text: String(e.text), only: 'tab' }] }
    case 'tool':
      return { ...s, entries: [...s.entries, { kind: 'tool', magus: m, call: String(e.call), result: String(e.result), ok: Boolean(e.ok), only: 'tab' }] }
    case 'reply':
      return { ...s, entries: [...s.entries, { kind: 'say', magus: m, text: String(e.text), only: 'all' }] }
    case 'synth-start':
      return { ...s, entries: [...s.entries, { kind: 'system', text: 'MAGI · the Synthesizer is merging the three answers…', only: 'all' }] }
    case 'vote-start':
      return { ...s, entries: [...s.entries, { kind: 'system', text: 'MAGI · each Magus is scoring the reply…', only: 'all' }] }
    case 'vote': {
      const n = e.agreement === null ? 0 : Number(e.agreement)
      return {
        ...s,
        agreement: { ...s.agreement, [m]: n },
        entries: [...s.entries, { kind: 'say', magus: m, text: `${e.agreement === null ? 'no valid score' : `${n}%`} · ${String(e.why)}`, only: 'tab' }],
      }
    }
    case 'verdict': {
      const scores = IDS.filter((id) => id in s.agreement).map((id) => ({ id, n: s.agreement[id]! }))
      const mean = Math.round(scores.reduce((a, x) => a + x.n, 0) / Math.max(1, scores.length))
      const low = scores.reduce((a, x) => (x.n < a.n ? x : a), scores[0])
      const objectors = (e.objectors as MagusId[]) ?? []
      // Blocked: the objectors' reasons go to ALL too, so the operator can reconcile them (ticket 08).
      const why = objectors.map((id) => {
        const last = [...s.entries].reverse().find((x) => x.kind === 'say' && x.magus === id && x.only === 'tab')
        return { kind: 'say' as const, magus: id, text: `objects: ${last && last.kind === 'say' ? last.text : 'no valid score'}`, only: 'all' as const }
      })
      const text = e.ok ? `AGREED${low.n < 100 ? ` · AGR ${mean}% · ${up(low.id)} ${low.n}%` : ''}` : `BLOCKED BY ${objectors.map(up).join(', ')}`
      return {
        ...s,
        verdict: { ok: Boolean(e.ok) },
        entries: [...s.entries, ...why, { kind: 'verdict', text, ok: Boolean(e.ok) }],
        log: log(e.ok ? 'AGREED' : `BLOCKED: ${objectors.map(up).join(', ')}`, e.ok ? 'ok' : 'err'),
      }
    }
    case 'synth':
      return { ...s, synthCost: s.synthCost + Number(e.cost), entries: [...s.entries, { kind: 'synth', text: String(e.text), only: 'all' }], log: log('MAGI REPLY READY') }
    case 'fail':
      return { ...s, entries: [...s.entries, { kind: 'fail', magus: m, text: String(e.text) }], log: log(`${up(m)} FAILED`, 'err') }
    case 'status':
      if (e.ifWaiting && s.status[m] !== 'waiting') return s
      return { ...s, status: { ...s.status, [m]: e.status as MagusStatus } }
    case 'usage':
      return { ...s, ctx: { ...s.ctx, [m]: Number(e.contextTokens) } }
    case 'result':
      return {
        ...s,
        cost: { ...s.cost, [m]: Number(e.cost) },
        window: { ...s.window, [m]: Number(e.contextWindow) || s.window[m] },
        log: log(`${up(m)} DONE · $${Number(e.cost).toFixed(3)}`, e.ok ? 'ok' : 'warn'),
      }
    case 'approval': {
      const r: ApprovalRequest = {
        id: String(e.id),
        magus: m,
        ticket: 'LIVE',
        kind: kindOf(String(e.tool)),
        action: String(e.action),
        reason: String(e.reason),
        impact: String(e.impact),
        alternative: String(e.alternative),
        time: e.t,
        group: String(e.group),
      }
      // A request another Magus already asked for joins its card: its marker shows only in its own tab.
      const joins = s.approvals.some((x) => x.group === r.group && !s.resolved[x.id])
      return {
        ...s,
        approvals: [...s.approvals, r],
        entries: [...s.entries, { kind: 'approval', magus: m, id: r.id, ...(joins ? { only: 'tab' as const } : {}) }],
        log: log(`APPROVAL NEEDED: ${up(m)}`, 'warn'),
      }
    }
    case 'approval-done':
      return {
        ...s,
        resolved: { ...s.resolved, [String(e.id)]: { as: e.as as Resolution, by: 'this device', at: e.t, note: e.note as string | undefined } },
        log: log(`APPROVAL ${String(e.as).toUpperCase()}`, e.as === 'approved' ? 'ok' : 'warn'),
      }
    case 'approval-gone':
      return { ...s, resolved: { ...s.resolved, [String(e.id)]: { as: 'denied', by: 'MAGI (turn ended)', at: e.t } } }
    default:
      return s
  }
}

/** Files from the composer, read back from their object URLs and sent as base64. */
async function encode(files: Attachment[]) {
  return Promise.all(
    files.map(async (f) => {
      const buf = new Uint8Array(await (await fetch(f.url)).arrayBuffer())
      let bin = ''
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000))
      return { name: f.name, type: f.type, kind: f.kind, data: btoa(bin) }
    }),
  )
}

const post = (path: string, body: unknown) =>
  fetch(`/live${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

export function useLive(enabled: boolean) {
  const [s, setS] = useState<State>(empty)
  const [connected, setConnected] = useState(false)

  useEffect(() => {
    if (!enabled) return
    const es = new EventSource('/live/events')
    es.onopen = () => {
      setS(empty())
      setConnected(true)
    }
    es.onerror = () => setConnected(false)
    es.onmessage = (msg) => setS((st) => apply(st, JSON.parse(msg.data) as LiveEvent))
    return () => es.close()
  }, [enabled])

  const magi: MagusView[] = mockMagi('standby', {}).map((v) => ({
    ...v,
    model: 'haiku',
    status: connected ? s.status[v.id] : 'offline',
    tokens: s.ctx[v.id],
    contextUsed: s.ctx[v.id] === null ? null : s.ctx[v.id]! / s.window[v.id],
    lastCheckpoint: null,
    agreement: s.agreement[v.id],
  }))

  const pending = s.approvals.some((r) => !s.resolved[r.id])
  const st = magi.map((m) => m.status)
  const operation: Operation =
    pending || st.includes('input') ? 'awaiting'
    : st.includes('working') || st.includes('waiting') ? 'deliberating'
    : s.verdict ? (s.verdict.ok ? 'approved' : 'rejected')
    : st.includes('failed') ? 'failed'
    : 'standby'

  const send = useCallback(async (text: string, files: Attachment[], to: MagusId | 'all') => {
    await post('/say', { text, to, files: await encode(files) })
  }, [])

  /** One card per group of identical pending requests (Q4, 2026-11-12): the sheet answers them together. */
  const cards: ApprovalRequest[] = []
  for (const r of s.approvals) {
    if (s.resolved[r.id]) continue
    const card = cards.find((c) => c.id === r.group)
    if (card) card.magi = [...card.magi!, r.magus]
    else cards.push({ ...r, id: r.group ?? r.id, magi: [r.magus] })
  }

  const approvals = s.approvals
  const resolved = s.resolved
  const resolve = useCallback(
    (cardId: string, as: Resolution, note?: string, only?: MagusId[]) => {
      const ids = approvals.filter((r) => (r.group ?? r.id) === cardId && !resolved[r.id] && (!only || only.includes(r.magus))).map((r) => r.id)
      void post('/approve', { ids, as, note, auto: as === 'approved' && note?.startsWith('auto-approve') })
    },
    [approvals, resolved],
  )

  const interrupt = useCallback((magus?: MagusId) => void post('/interrupt', { magus }), [])

  const cost = IDS.reduce((a, id) => a + s.cost[id], 0) + s.synthCost
  return { connected, magi, operation, entries: s.entries, log: s.log, approvals, cards, resolved, send, resolve, interrupt, cost }
}
