// Drives the console home from the MAGI server (server/): one Conversation, its events replayed over SSE from Postgres.
// State is rebuilt from the full replay on every (re)connect. The mock scenarios stay as a dev tool: `?scenario=…` or `?mock`.
import { apiFetch, streamUrl } from '../../shell/authApi'
import { t, useLanguage } from '../../i18n/index.ts'
import { archiveConversation as postArchive } from '../../conversations/conversationsApi'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApprovalRequest, Resolution } from '../../prototype/approvals/approvalMock'
import type { ResolvedMap } from '../../prototype/approvals/ApprovalSheet'
import type { Attachment } from '../attachments'
import type { ConsoleEntry } from '../consoleMock'
import { mockMagi } from '../mock'
import { autoFrom } from './autoState'
import type { FileScope } from '../fileScope'
import { mergeLine, mergeOnly } from './mergeLine'
import { agentLabel, UNKNOWN_AGENT, type AgentLabel } from './agentLabel'
import { failedMagiOf, operationOf, partialOf, shownStatus, verdictText } from './verdict'
import { groupNotices, synthFailure } from './vendorNotice'
import { cardOf } from './approvalCard'
import { canRetryMerge, noRetry, retryAfter, type RetryState } from './retryMerge'
import { addCost, startFailed, started, unsentNotice } from './liveState'
import { createServicesSync, type Service, type ServiceOp, type ServiceState } from './services'
import { createFolderSync, refreshesFolder, type ApplyResult, type FolderView } from './folderApply'
import type { MagusId, MagusStatus, MagusView, Operation, ServiceMessage } from '../types'
import { ticketOfEvent, type TicketLink } from '../../tickets/ticketLink'
import { noticeOfEvent, type Notice } from '../../tickets/ticketNotice'
import { reviewOfEvent, type Review } from '../../tickets/reviewSuggestion'

const params = new URLSearchParams(location.search)
export const REAL = !params.has('scenario') && !params.has('mock')

/**
 * The Conversation in `?c=`, else the most recent active one, else a new one; the id is written back to the URL.
 * Picked once per page load: React runs effects twice in development, and two picks on an empty list created two Conversations.
 */
let picked: Promise<string> | null = null
const pickConversation = () => (picked ??= pick().catch((err) => ((picked = null), Promise.reject(err))))

async function pick(): Promise<string> {
  const wanted = new URLSearchParams(location.search).get('c')
  if (wanted) return wanted
  const list = await listConversations()
  const id = list.find((c) => c.status === 'active')?.id ?? ((await (await apiFetch('/api/conversations', { method: 'POST' })).json()) as { id: string }).id
  const url = new URL(location.href)
  url.searchParams.set('c', id)
  history.replaceState(history.state, '', url)
  return id
}

async function listConversations() {
  const res = await apiFetch('/api/conversations')
  if (!res.ok) throw new Error(`server ${res.status}`)
  return (await res.json()) as Array<{ id: string; status: string }>
}

/** `?c=` names a Conversation that does not exist: drop it, so the next pick opens the most recent one. */
function forget() {
  picked = null
  const url = new URL(location.href)
  url.searchParams.delete('c')
  history.replaceState(history.state, '', url)
}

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
  /** The operation the last verdict leaves (verdict.ts operationOf): approved, partial, rejected, or failed when nothing was decided. */
  verdict: { ok: boolean; operation: Operation } | null
  /** Each Magus's PASS/BLOCKED (FAILED when it failed the merge or its turn) from the last vote: kept until the next operator message, also across a server restart (idle/offline after it). */
  outcome: Partial<Record<MagusId, 'pass' | 'blocked' | 'failed'>>
  /** The Conversation's AUTO switch (spec 2026-11-17-auto-mode). */
  auto: boolean
  /** The agent and model each Magus runs, from the server's last `agent` event (never a default: fix wrong agent label). */
  agent: Record<MagusId, AgentLabel>
  /** The last vote's PARTIAL marker (fewer than three Magi voted), cleared by the next operator message. */
  partial: string | null
  /** Who failed and the stored text, one per distinct pair; shown as notices in plain words, one per cause (vendorNotice.ts groupNotices); cleared when the next turn starts. */
  failures: Array<{ who: string; text: string }>
  /** The Conversation's linked Ticket, from its stream line (spec 2026-12-08-ticket-to-conversation); null when free. */
  ticket: TicketLink | null
  /** The changed-Ticket notice waiting for the user (spec 2026-12-08-requirements-watcher); null when none. */
  notice: Notice | null
  /** The "ready for review" notice after a publish (spec 2026-12-18-ticket-review-suggestion); null when none. */
  review: Review | null
  /** Whether the last turn ended FAILED because its merge failed (retryMerge.ts): the "Retry merge" button. */
  retry: RetryState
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
  outcome: {},
  auto: true,
  agent: per(UNKNOWN_AGENT),
  partial: null,
  failures: [],
  ticket: null,
  notice: null,
  review: null,
  retry: noRetry,
})

const up = (id: MagusId) => id.toUpperCase()
const addFailure = (list: State['failures'], f: { who: string; text: string }) => (list.some((x) => x.who === f.who && x.text === f.text) ? list : [...list, f])

function apply(s: State, e: LiveEvent): State {
  const next = applyOne(s, e)
  const retry = retryAfter(s.retry, e)
  // A retried merge starts over what the failed turn left on the display: the failure notices, the FAILED verdict and its marks.
  const fresh = e.type === 'merge-retry' ? { verdict: null, outcome: {}, partial: null, failures: [], agreement: {} } : {}
  return retry === s.retry && e.type !== 'merge-retry' ? next : { ...next, ...fresh, retry }
}

function applyOne(s: State, e: LiveEvent): State {
  const m = e.magus as MagusId
  const log = (text: string, level: ServiceMessage['level'] = 'ok') => [...s.log, { time: e.t, text, level }]
  // The merge of the Magi's versions shows only as service lines in ALL (spec 2026-11-16-one-merged-version).
  const merge = mergeLine(e)
  // A Magus alone published its version: the line shows in its tab too (spec 2026-11-17-auto-mode).
  if (merge !== null) return { ...s, entries: [...s.entries, { kind: 'system', text: merge, only: mergeOnly(e) }] }
  if (e.type === 'auto') return { ...s, auto: autoFrom([e]) }
  const notice = noticeOfEvent(e)
  if (notice !== undefined) return { ...s, notice }
  const review = reviewOfEvent(e)
  if (review !== undefined) return { ...s, review }
  switch (e.type) {
    case 'system': {
      const text = String(e.text)
      // The notice names the Synthesizer's agent (spec 2026-12-09-synthesizer-any-agent).
      const synth = synthFailure(text)
      return { ...s, entries: [...s.entries, { kind: 'system', text }], failures: synth ? addFailure(s.failures, synth) : s.failures, ticket: ticketOfEvent(e) ?? s.ticket }
    }
    // A Magus that could not start (server S-05): one line per Magus, gone once it starts (its `agent` event).
    case 'start-failed':
      return { ...s, entries: startFailed(s.entries, m, String(e.text)) }
    case 'user': {
      const files = (e.files as string[]) ?? []
      const text = String(e.text) + (files.length ? ` [${files.join(', ')}]` : '')
      const to = e.to as MagusId | 'all'
      const q = text.length > 18 ? `${text.slice(0, 18)}…` : text
      // A new question starts a fresh service log (as the mock home does): SYS reflects this turn, not the last one.
      return { ...s, agreement: {}, verdict: null, outcome: {}, partial: null, failures: [], entries: [...s.entries, { kind: 'user', to, text }], log: [{ time: e.t, level: 'ok', text: to === 'all' ? t('magi.log.question', { q }) : t('magi.log.priority', { name: up(to), q }) }] }
    }
    // The Ticket review (spec 2026-12-08-requirements-watcher): MAGI's fixed text and the raw diff, sent to the three Magi.
    case 'ticket-review':
      return { ...s, entries: [...s.entries, { kind: 'system', text: t('magi.ticketReview', { text: String(e.text) }) }] }
    case 'queued': {
      const files = (e.files as string[]) ?? []
      const to = e.to === 'all' ? t('magi.all') : up(e.to as MagusId)
      return { ...s, entries: [...s.entries, { kind: 'system', text: t('magi.queued', { to, text: String(e.text), files: files.length ? ` [${files.join(', ')}]` : '' }) }] }
    }
    // What each Magus says and does stays in its own tab; ALL gets one reply (ticket 08 addendum, 2026-11-12).
    case 'say':
      return { ...s, entries: [...s.entries, { kind: 'say', magus: m, text: String(e.text), only: 'tab' }] }
    case 'tool':
      return { ...s, entries: [...s.entries, { kind: 'tool', magus: m, call: String(e.call), result: String(e.result), ok: Boolean(e.ok), only: 'tab' }] }
    case 'reply':
      return { ...s, entries: [...s.entries, { kind: 'say', magus: m, text: String(e.text), only: 'all' }] }
    case 'synth-start':
      return { ...s, entries: [...s.entries, { kind: 'system', text: t('magi.synthStart'), only: 'all' }] }
    case 'vote-start':
      return { ...s, entries: [...s.entries, { kind: 'system', text: t('magi.voteStart'), only: 'all' }] }
    case 'agent':
      return { ...s, agent: { ...s.agent, [m]: agentLabel(e) }, entries: started(s.entries, m) }
    case 'vote': {
      // An abstainer has no score: it adds nothing to the agreement figure.
      if (e.abstained) return { ...s, entries: [...s.entries, { kind: 'say', magus: m, text: t('magi.vote.abstains', { why: String(e.why) }), only: 'tab' }] }
      const n = e.agreement === null ? 0 : Number(e.agreement)
      return {
        ...s,
        agreement: { ...s.agreement, [m]: n },
        entries: [...s.entries, { kind: 'say', magus: m, text: `${e.agreement === null ? t('magi.noValidScore') : `${n}%`} · ${String(e.why)}`, only: 'tab' }],
      }
    }
    case 'verdict': {
      const objectors = (e.objectors as MagusId[]) ?? []
      // Blocked: the objectors' reasons go to ALL too, so the operator can reconcile them (ticket 08).
      const reasons = (e.reasons as Partial<Record<MagusId, string>> | undefined) ?? null
      const why = objectors.map((id) => {
        // A blocked merge carries its own reasons; otherwise the objector's last scoring line says why.
        if (reasons?.[id]) return { kind: 'say' as const, magus: id, text: t('magi.vote.objects', { why: reasons[id]! }), only: 'all' as const }
        const last = [...s.entries].reverse().find((x) => x.kind === 'say' && x.magus === id && x.only === 'tab')
        return { kind: 'say' as const, magus: id, text: t('magi.vote.objects', { why: last && last.kind === 'say' ? last.text : t('magi.noValidScore') }), only: 'all' as const }
      })
      const text = verdictText(e, s.agreement)
      const partial = partialOf(e)
      const operation = operationOf(e)
      // A Magus that failed (server `failed`, 2026-12-08) shows FAILED, not BLOCKED; an old stored verdict has none.
      const failedMagi = failedMagiOf(e) as MagusId[]
      const abstainers = IDS.filter((id) => e.abstained && id in (e.abstained as object)).map(up)
      const head =
        typeof e.declined === 'string' ? t('magi.head.stopped')
        : operation === 'vote-failed' ? `${t('magi.head.failed')}${failedMagi.length ? `: ${failedMagi.map(up).join(', ')}` : ''}`
        : e.ok ? (partial ? t('magi.head.partial', { voted: IDS.length - abstainers.length, total: IDS.length }) : e.retried === true ? t('magi.head.merged') : t('magi.verdict.agreed'))
        : objectors.length ? t('magi.head.blocked', { names: objectors.map(up).join(', ') })
        : operation === 'failed' ? t('magi.head.noVote')
        : t('magi.verdict.blocked')
      return {
        ...s,
        verdict: { ok: Boolean(e.ok), operation },
        outcome: failedMagi.length ? { ...s.outcome, ...Object.fromEntries(failedMagi.map((id) => [id, 'failed' as const])) } : s.outcome,
        partial,
        entries: [...s.entries, ...why, { kind: 'verdict', text, ok: Boolean(e.ok) }],
        log: [
          ...log(head, e.ok ? (partial ? 'warn' : 'ok') : 'err'),
          ...(abstainers.length ? [{ time: e.t, text: t('magi.head.didNotVote', { names: abstainers.join(', ') }), level: 'warn' as const }] : []),
        ],
      }
    }
    case 'synth':
      return { ...s, synthCost: s.synthCost + Number(e.cost), entries: [...s.entries, { kind: 'synth', text: String(e.text), only: 'all' }], log: log(t('magi.log.replyReady')) }
    case 'fail':
      return { ...s, entries: [...s.entries, { kind: 'fail', magus: m, text: String(e.text) }], log: log(t('magi.log.failed', { name: up(m) }), 'err'), failures: addFailure(s.failures, { who: up(m), text: String(e.text) }) }
    case 'status':
      if (e.ifWaiting && s.status[m] !== 'waiting') return s
      if (e.status === 'pass' || e.status === 'blocked') return { ...s, status: { ...s.status, [m]: e.status }, outcome: { ...s.outcome, [m]: e.status } }
      return { ...s, status: { ...s.status, [m]: e.status as MagusStatus } }
    case 'usage':
      return { ...s, ctx: { ...s.ctx, [m]: Number(e.contextTokens) } }
    case 'result':
      return {
        ...s,
        cost: addCost(s.cost, m, Number(e.cost)),
        window: { ...s.window, [m]: Number(e.contextWindow) || s.window[m] },
        log: log(t('magi.log.done', { name: up(m), cost: `$${Number(e.cost).toFixed(3)}` }), e.ok ? 'ok' : 'warn'),
      }
    case 'approval': {
      const r: ApprovalRequest = cardOf(e)
      // A request another Magus already asked for joins its card: its marker shows only in its own tab.
      const joins = s.approvals.some((x) => x.group === r.group && !s.resolved[x.id])
      return {
        ...s,
        approvals: [...s.approvals, r],
        entries: [...s.entries, { kind: 'approval', magus: m, id: r.id, ...(joins ? { only: 'tab' as const } : {}) }],
        log: log(t('magi.log.approvalNeeded', { name: up(m) }), 'warn'),
      }
    }
    case 'approval-done':
      return {
        ...s,
        resolved: { ...s.resolved, [String(e.id)]: { as: e.as as Resolution, by: t('magi.approval.thisDevice'), at: e.t, note: e.note as string | undefined } },
        log: log(t(`magi.log.approval.${String(e.as) === 'approved' ? 'approved' : String(e.as) === 'safer' ? 'safer' : 'denied'}`), e.as === 'approved' ? 'ok' : 'warn'),
      }
    case 'approval-gone':
      return { ...s, resolved: { ...s.resolved, [String(e.id)]: { as: 'denied', by: t('magi.approval.turnEnded'), at: e.t } } }
    default:
      return s
  }
}

/** A file from the composer, read back from its object URL as base64 (its upload body). */
async function encode(f: Attachment) {
  const buf = new Uint8Array(await (await fetch(f.url)).arrayBuffer())
  let bin = ''
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000))
  return btoa(bin)
}

/** A file uploaded to the Conversation (server/src/runtime/uploads.ts): saved once, given to the Magi as a path. */
export interface UploadedFile { id: string; name: string; scope: FileScope; size: number; createdAt: string; path: string }

/** The server's reason for a refused request. */
async function whyOf(res: Response) {
  if (res.status === 413) return t('magi.err.tooLarge')
  return ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? t('magi.err.server', { status: res.status })
}

export function useMagi(enabled: boolean) {
  const [s, setS] = useState<State>(empty)
  const [connected, setConnected] = useState(false)
  const [conv, setConv] = useState<string | null>(null)

  /** Bumped to pick again: after a missing Conversation, or while the server cannot be reached. */
  const [attempt, setAttempt] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    if (!enabled) return
    let off = false
    let retry: ReturnType<typeof setTimeout> | undefined
    pickConversation().then(
      (id) => !off && setConv(id),
      () => {
        setConnected(false)
        if (!off) retry = setTimeout(() => setAttempt((n) => n + 1), 2000)
      },
    )
    return () => {
      off = true
      clearTimeout(retry)
    }
  }, [enabled, attempt])

  /** A request the server refused or never received is said in the console: otherwise nothing tells the operator it failed. */
  const report = useCallback((text: string) => setS((st) => ({ ...st, entries: [...st.entries, { kind: 'system', text }] })), [])
  const post = useCallback(
    async (path: string, body: unknown, what: string) => {
      let res: Response
      try {
        res = await apiFetch(`/api/conversations/${conv}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      } catch {
        report(t('magi.err.notSentUnreachable', { what }))
        return false
      }
      if (res.ok) return true
      report(t('magi.err.notSent', { what, why: await whyOf(res) }))
      return false
    },
    [conv, report],
  )

  /** The Conversation's uploaded files (the files panel). */
  const [files, setFiles] = useState<UploadedFile[]>([])
  const refreshFiles = useCallback(async () => {
    if (!conv) return setFiles([])
    try {
      const res = await apiFetch(`/api/conversations/${conv}/files`)
      if (res.ok) setFiles((await res.json()) as UploadedFile[])
    } catch {
      // unreachable: the list stays as it was; the stream's reconnect says the server is gone
    }
  }, [conv])

  /**
   * The merged version of a Conversation on a folder without git (server S-07): read when the stream opens and after a plain-folder
   * merge or an Apply. One read at a time, a burst folded into one more, a response for a Conversation left meanwhile dropped (m9).
   */
  const [folder, setFolder] = useState<FolderView | null>(null)
  const [folderSync] = useState(() => createFolderSync(apiFetch, setFolder))
  useEffect(() => folderSync.setConv(conv), [conv, folderSync])
  const refreshFolder = folderSync.refresh
  /** Apply to folder with the merged commit the user saw; the card is read again whatever the answer. */
  const applyFolder = useCallback(
    async (sha: string): Promise<ApplyResult> => {
      let r: ApplyResult
      try {
        const res = await apiFetch(`/api/conversations/${conv}/apply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sha }) })
        r = res.ok ? ((await res.json()) as ApplyResult) : { ok: false, conflicts: [], error: await whyOf(res) }
      } catch {
        r = { ok: false, conflicts: [], error: t('magi.err.unreachable') }
      }
      void refreshFolder()
      return r
    },
    [conv, refreshFolder],
  )

  /** The Conversation's services (spec 2026-12-04-reachable-services §6): listed when the stream opens, kept live by `service` events. */
  // The store (services.ts) drops a response for another Conversation or an older fetch, and keeps the events newer than a fetch.
  const [services, setServicesState] = useState<Service[]>([])
  const [sync] = useState(() => createServicesSync(apiFetch, setServicesState))
  // A Conversation switch empties the list at once: the previous Conversation's cards never show on this one.
  useEffect(() => sync.setConv(conv), [conv, sync])
  const refreshServices = sync.refresh
  /** A `service` event (live, never stored): one state changes; a service not listed yet (just declared or leased) lists them again. */
  const onService = sync.event

  // A refused stream (server down behind the dev proxy, unknown Conversation) is closed for good by the browser:
  // reconnect ourselves every 2 s, and leave a Conversation that no longer exists.
  const [stream, setStream] = useState(0)
  // The console's lines are built from the events in the language of the moment: a language change replays them in the new one.
  const lang = useLanguage()
  const langSeen = useRef(lang)
  useEffect(() => {
    if (langSeen.current === lang) return
    langSeen.current = lang
    setStream((n) => n + 1)
  }, [lang])
  useEffect(() => {
    if (!enabled || !conv) return
    let off = false
    let retry: ReturnType<typeof setTimeout> | undefined
    const es = new EventSource(streamUrl(`/api/conversations/${conv}/events`))
    es.onopen = () => {
      setS({ ...empty(), entries: notice ? [{ kind: 'system', text: notice }] : [] })
      setConnected(true)
      void refreshFiles()
      void refreshServices()
      void refreshFolder()
    }
    es.onerror = () => {
      setConnected(false)
      if (es.readyState !== EventSource.CLOSED) return
      listConversations().then(
        (list) => {
          if (off) return
          if (list.some((c) => c.id === conv)) retry = setTimeout(() => setStream((n) => n + 1), 2000)
          else {
            // Not listed: gone, or of another Project than the one MAGI runs on now (the server refuses its stream, 409).
            setNotice(t('magi.notice.convGone', { id: conv.slice(0, 8) }))
            forget()
            setConv(null)
            setAttempt((n) => n + 1)
          }
        },
        () => {
          if (!off) retry = setTimeout(() => setStream((n) => n + 1), 2000)
        },
      )
    }
    es.onmessage = (msg) => {
      const e = JSON.parse(msg.data) as LiveEvent
      if (e.type === 'service') return onService(conv, { id: String(e.id), state: e.state as ServiceState })
      if (refreshesFolder(e)) void refreshFolder()
      setS((st) => apply(st, e))
    }
    return () => {
      off = true
      clearTimeout(retry)
      es.close()
    }
    // notice is read when the stream opens; it must not reopen the stream by itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, conv, stream])

  const magi: MagusView[] = mockMagi('standby', {}).map((v) => ({
    ...v,
    // What the server launched for this Magus, never the mock's Claude Code (fix: BALTHASAR on Gemini showed CLAUDE CODE · HAIKU).
    ...s.agent[v.id],
    // A Magus at rest after a vote shows that vote's outcome (STANDBY would hide PASS/BLOCKED after a restart).
    // In a failed turn a PASS shows NOT MERGED (verdict.ts shownStatus).
    status: shownStatus(!connected ? 'offline' : (s.status[v.id] === 'idle' || s.status[v.id] === 'offline') && s.outcome[v.id] ? s.outcome[v.id]! : s.status[v.id], s.verdict?.operation ?? null),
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
    : s.verdict ? s.verdict.operation
    : st.includes('failed') ? 'failed'
    : 'standby'

  /**
   * Each file is uploaded first (saved once on the server), then the message names them by id: the Magi get their paths, never
   * their bytes. A file that cannot be uploaded stops the message.
   */
  const send = useCallback(
    async (text: string, attachments: Attachment[], to: MagusId | 'all', scope: FileScope = 'shared') => {
      const fileIds: string[] = []
      // A later upload or the message failed: the files already uploaded are saved but not sent (W-16); say so and list them.
      const stop = (why: string) => {
        report(why)
        if (!fileIds.length) return
        report(unsentNotice(fileIds.length))
        void refreshFiles()
      }
      for (const f of attachments) {
        let data: string
        try {
          data = await encode(f)
        } catch {
          return stop(t('magi.err.unreadable', { name: f.name }))
        }
        let res: Response
        try {
          res = await apiFetch(`/api/conversations/${conv}/files`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: f.name, type: f.type, data, scope: to === 'all' ? 'shared' : scope }),
          })
        } catch {
          return stop(t('magi.err.notSentUnreachable', { what: t('magi.what.message') }))
        }
        if (!res.ok) return stop(t('magi.err.fileRefused', { name: f.name, why: await whyOf(res) }))
        fileIds.push(((await res.json()) as UploadedFile).id)
      }
      if (fileIds.length) void refreshFiles()
      if (!(await post('/say', { text, to, fileIds }, t('magi.what.message'))) && fileIds.length) report(unsentNotice(fileIds.length))
    },
    [conv, post, report, refreshFiles],
  )

  /** A DELETE on the open Conversation: null when done, else why not. */
  const remove = useCallback(
    async (path: string) => {
      try {
        const res = await apiFetch(`/api/conversations/${conv}${path}`, { method: 'DELETE' })
        return res.ok ? null : await whyOf(res)
      } catch {
        return t('magi.err.unreachable')
      }
    },
    [conv],
  )

  const deleteFile = useCallback(
    async (id: string) => {
      const why = await remove(`/files/${id}`)
      void refreshFiles()
      return why
    },
    [remove, refreshFiles],
  )

  /**
   * Archives a Conversation (the Conversations page's Archive, after its confirm). The server interrupts a Magus at work in it first
   * (fixes3, spec §4), whichever tab it runs in; a failed interrupt archives nothing. Then, if it was the open one, the home forgets it
   * and picks the most recent active one (or a new one) again. Null when done, else why not.
   */
  const archiveConversation = useCallback(
    async (id: string) => {
      const open = id === conv
      const why = await postArchive(id)
      if (why || !open) return why
      setNotice(t('magi.notice.archived', { id: id.slice(0, 8) }))
      forget()
      setConv(null)
      setFiles([])
      sync.setConv(null)
      setAttempt((n) => n + 1)
      return null
    },
    [conv, sync],
  )

  /** A service button (Stop, Start, Remove/Release): null when done, else why not; the list is read again either way. */
  const serviceAction = useCallback(
    async (sid: string, op: ServiceOp) => {
      let why: string | null = null
      try {
        const res = await apiFetch(`/api/conversations/${conv}/services/${encodeURIComponent(sid)}/${op}`, { method: 'POST' })
        if (!res.ok) why = await whyOf(res)
      } catch {
        why = t('magi.err.unreachable')
      }
      void refreshServices()
      return why
    },
    [conv, refreshServices],
  )

  /** A merged service's last output lines (the card's Log toggle), or why they could not be read. */
  const serviceLog = useCallback(
    async (sid: string): Promise<{ lines: string[] } | { error: string }> => {
      try {
        const res = await apiFetch(`/api/conversations/${conv}/services/${encodeURIComponent(sid)}/log`)
        if (!res.ok) return { error: await whyOf(res) }
        const lines = ((await res.json()) as { lines?: unknown }).lines
        return { lines: Array.isArray(lines) ? lines.map(String) : [] }
      } catch {
        return { error: t('magi.err.unreachable') }
      }
    },
    [conv],
  )

  /** Deletes one Magus's private exchange; the stream is replayed so the deleted turns leave the console. */
  const deletePrivate = useCallback(
    async (magus: MagusId) => {
      const why = await remove(`/magi/${magus}/private`)
      if (!why) setStream((n) => n + 1)
      return why
    },
    [remove],
  )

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
      void post('/approve', { ids, as, note, auto: as === 'approved' && note?.startsWith('auto-approve') }, t('magi.what.approval'))
    },
    [approvals, resolved, post],
  )

  const interrupt = useCallback((magus?: MagusId) => void post('/interrupt', { magus }, t('magi.what.interrupt')), [post])
  const setAuto = useCallback((on: boolean) => void post('/auto', { on }, t('magi.what.auto')), [post])
  /** "Retry merge" (update 2026-12-19): only the merge and the publish run again; a refusal (409) is said in the console with its reason. */
  const retryMerge = useCallback(() => void post('/retry-merge', {}, t('magi.what.retry')), [post])
  const canRetry = connected && canRetryMerge(s.retry) && operation !== 'deliberating' && operation !== 'awaiting'

  const cost = IDS.reduce((a, id) => a + s.cost[id], 0) + s.synthCost
  return {
    connected, magi, operation, entries: s.entries, log: s.log, approvals, cards, resolved, send, resolve, interrupt, retryMerge, canRetryMerge: canRetry, cost, auto: s.auto, setAuto, partial: s.partial, notices: groupNotices(s.failures),
    files, deleteFile, archiveConversation, deletePrivate, services, serviceAction, serviceLog, folder, applyFolder,
    conv, ticket: s.ticket, notice: s.notice, review: s.review,
  }
}
