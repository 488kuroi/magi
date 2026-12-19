import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { t, useLanguage } from './i18n/index.ts'
import type { Attachment } from './magi/attachments'
import { consoleLog, type ConsoleEntry } from './magi/consoleMock'
import { MagiConsole } from './magi/MagiConsole'
import { MagiDisplay } from './magi/MagiDisplay'
import { MagusDetails } from './magi/MagusDetails'
import { FilesPanel } from './magi/FilesPanel'
import { ServicesPage } from './magi/ServicesPage'
import { FolderCard } from './magi/FolderCard'
import { TicketNoticeCard } from './magi/TicketNoticeCard'
import { ReviewSuggestionCard } from './magi/ReviewSuggestionCard'
import { RetryMergeBar } from './magi/RetryMergeBar'
import { DeleteButtons } from './magi/ConversationHeader'
import type { FileScope } from './magi/fileScope'
import { runningLabel } from './magi/live/services'
import { REAL as LIVE, useMagi } from './magi/live/useMagi'
import { isScenario, mockMagi, now, operationOf, scenarioLog, type Scenario } from './magi/mock'
import type { MagusId, MagusStatus, Operation, ServiceMessage } from './magi/types'
import { APPROVALS, type Resolution } from './prototype/approvals/approvalMock'
import { ApprovalMarker, ApprovalSheet, type ResolvedMap } from './prototype/approvals/ApprovalSheet'
import { ConversationsPage } from './conversations/ConversationsPage'
import { createConversation, openHref } from './conversations/conversationsApi'
import { ProjectsPage } from './projects/ProjectsPage'
import { ClosureReview } from './prototype/closure/ClosureReview'
import { useClosure } from './prototype/closure/closureMock'
import { OperationsPage } from './operations/OperationsPage'
import { ScenarioBar } from './prototype/ScenarioBar'
import { go, useRoute } from './route'
import { AgentsPage } from './settings/AgentsPage'
import { ConnectorsPage } from './settings/ConnectorsPage'
import { McpsPage } from './settings/McpsPage'
import { InfoPage } from './settings/InfoPage'
import { MagiPage } from './settings/MagiPage'
import { ProfilePage } from './settings/ProfilePage'
import { AppShell, type Item } from './shell/AppShell'
import { authState, refreshAuth, subscribeAuth, type AuthState } from './shell/authApi'
import { syncLanguage } from './shell/language'
import { ChoosePasswordPage } from './shell/ChoosePasswordPage'
import { LoginPage } from './shell/LoginPage'
import { TicketsPage } from './tickets/TicketsPage'
import { ticketTag } from './tickets/ticketLink'
import { FileIcon, FolderIcon, ServerIcon, TicketIcon } from './shell/Icons'
import { useIsMobile } from './useIsMobile'
import './App.css'

const initialScenario = (): Scenario => {
  const s = new URLSearchParams(location.search).get('scenario')
  return isScenario(s) ? s : 'standby'
}

const AFTER: Record<Resolution, (action: string, note?: string) => string> = {
  approved: (a) => `Approved. Running ${a}.`,
  denied: () => 'Denied. Skipping that step; the alternative goes in my Report.',
  safer: (_a, n) => `Taking the safer path instead: ${n}`,
}

const MOCK_REPLY: Record<MagusId, string> = {
  melchior: 'On it. Reproducing first, then a failing test before any change.',
  balthasar: 'Checking the cost of each option before recommending one.',
  casper: 'Mapping the question to the acceptance criteria it touches.',
}

/**
 * The API login (server/src/auth.ts) comes first: no password yet → the first-start page; no session, or any API call answered
 * 401 → the sign-in page. The app mounts only once signed in, so nothing calls the API before.
 */
export default function App() {
  const auth = useSyncExternalStore(subscribeAuth, authState)
  // Spec 2026-12-19-languages: this re-renders everything below when the language changes. Before sign-in the browser's language
  // applies; once signed in, the saved one (read before the app shows, so it never opens in the wrong language).
  const language = useLanguage()
  const [languageFor, setLanguageFor] = useState<AuthState | null>(null)
  useEffect(() => void refreshAuth(), [])
  useEffect(() => {
    if (auth === 'unknown') return
    let off = false
    void syncLanguage(auth).then(() => !off && setLanguageFor(auth))
    return () => {
      off = true
    }
  }, [auth])
  useEffect(() => void (document.documentElement.lang = language), [language])
  if (auth === 'unknown' || languageFor !== auth) return null
  if (auth === 'change') return <ChoosePasswordPage />
  if (auth !== 'app') return <LoginPage setup={auth === 'setup'} down={auth === 'down'} />
  return <Main />
}

function Main() {
  const route = useRoute()
  const isMobile = useIsMobile()
  const [scenario, setScenarioRaw] = useState<Scenario>(initialScenario)
  const [overrides, setOverrides] = useState<Partial<Record<MagusId, MagusStatus>>>({})
  const [opOverride, setOpOverride] = useState<Operation | null>(null)
  const [extraLog, setExtraLog] = useState<ServiceMessage[]>([])
  const [extraConsole, setExtraConsole] = useState<ConsoleEntry[]>([])
  const [selected, setSelected] = useState<MagusId | null>(null)
  const [pinsFor, setPinsFor] = useState<MagusId | null>(null)
  const [details, setDetails] = useState<MagusId | null>(null)
  const [resolved, setResolved] = useState<ResolvedMap>({})

  const setScenario = (s: Scenario) => {
    setScenarioRaw(s)
    setOverrides({})
    setOpOverride(null)
    setExtraLog([])
    setExtraConsole([])
    setPinsFor(null)
    setResolved({})
  }

  // PROTOTYPE (ticket 17): the closure review is the final "proceed or stop?" step after a passing verdict.
  const closure = useClosure((how, summary) => {
    setExtraLog((l) => [...l, { time: now(), text: summary, level: how === 'proceed' ? 'ok' : 'warn' }])
    setExtraConsole((c) => [...c, { kind: 'system', text: summary.toLowerCase() }])
  })
  const showClosure = scenario === 'verdict-pass'

  // The home is driven by the MAGI server (three real Claude Magi); `?scenario=…` or `?mock` shows the mock scenarios.
  const live = useMagi(LIVE)
  const magi = LIVE ? live.magi : mockMagi(scenario, overrides)
  const operation = LIVE ? live.operation : (opOverride ?? operationOf[scenario])
  const log = LIVE ? live.log : [...scenarioLog[scenario], ...extraLog]
  const entries = LIVE ? live.entries : [...consoleLog[scenario], ...extraConsole]
  const approvals = LIVE ? live.approvals : APPROVALS
  const res = LIVE ? live.resolved : resolved
  const byId = (id: MagusId) => magi.find((m) => m.id === id)!

  // The sidebar after MAGI and Conversations: Files (the open Conversation's files panel, #/files), Projects, Tickets, Services
  // (#/services) with a pulsing dot while a service runs. `live` is this page's one connection, shared with the sidebar.
  const extraMain: Item[] = [
    { route: { name: 'files' }, label: live.files.length ? t('shell.nav.filesCount', { count: live.files.length }) : t('shell.nav.files'), icon: <FileIcon /> },
    { route: { name: 'projects' }, label: t('shell.nav.projects'), icon: <FolderIcon /> },
    { route: { name: 'tickets' }, label: t('shell.nav.tickets'), icon: <TicketIcon /> },
    { route: { name: 'services' }, label: t('shell.nav.services'), icon: <ServerIcon />, dot: runningLabel(live.services) },
  ]
  const showFiles = route.name === 'files'
  const onQuestion = (text: string, files: Attachment[], scope: FileScope = 'shared') => {
    if (LIVE) {
      void live.send(text, files, selected ?? 'all', scope)
      return
    }
    const q = text || (files.length ? `[${files.length} file${files.length > 1 ? 's' : ''}]` : '')
    const short = q.length > 18 ? `${q.slice(0, 18)}…` : q
    const targets: MagusId[] = selected ? [selected] : ['melchior', 'balthasar', 'casper']
    if (selected) {
      setOverrides((o) => ({ ...o, [selected]: 'working' }))
      setOpOverride('priority')
      setExtraLog((l) => [...l, { time: now(), text: `PRIORITY → ${byId(selected).name}: "${short}"`, level: 'ok' }])
      setExtraConsole((c) => [...c, { kind: 'user', to: selected, text, files }])
    } else {
      setScenario('working')
      setExtraLog([{ time: now(), text: `QUESTION → ALL: "${short}"`, level: 'ok' }])
      setExtraConsole([{ kind: 'user', to: 'all', text, files }])
    }
    // PROTOTYPE: fake replies so the stream feels alive.
    targets.forEach((id, i) =>
      setTimeout(() => setExtraConsole((c) => [...c, { kind: 'say', magus: id, text: MOCK_REPLY[id] }]), 900 + i * 700),
    )
  }

  // PROTOTYPE (ticket 14): answering an approval on this device.
  const onResolve = useCallback((id: string, as: Resolution, note?: string) => {
    const r = APPROVALS.find((x) => x.id === id)!
    setResolved((m) => {
      const next = { ...m, [id]: { as, by: 'this device', at: now(), note } }
      const stillPending = APPROVALS.some((x) => x.magus === r.magus && !x.resolved && !next[x.id])
      if (!stillPending) setOverrides((o) => ({ ...o, [r.magus]: 'working' }))
      return next
    })
    setExtraLog((l) => [...l, { time: now(), text: `APPROVAL ${as.toUpperCase()}: ${r.magus.toUpperCase()}`, level: as === 'approved' ? 'ok' : 'warn' }])
    setExtraConsole((c) => [...c, { kind: 'say', magus: r.magus, text: AFTER[as](r.action, note) }])
  }, [])

  const showApprovals = LIVE || scenario === 'needs-approval'
  const nameOf = (id: MagusId) => byId(id).name
  // A click on a pending marker opens its card in the sheet (live cards are keyed by group id).
  const [focus, setFocus] = useState<{ id: string; n: number } | null>(null)
  const openCard = (r: { id: string; group?: string }) => () => setFocus((f) => ({ id: r.group ?? r.id, n: (f?.n ?? 0) + 1 }))
  const renderApproval = (id: string, tab: MagusId | 'all') => {
    const r = approvals.find((x) => x.id === id)
    if (!r) return null
    if (!r.group) return <ApprovalMarker r={r} res={res} name={nameOf} self={tab !== 'all'} onOpen={openCard(r)} />
    // PROTOTYPE (live Magi): one marker per outcome, naming every Magus that asked for this same request
    // (e.g. MELCHIOR · CASPER approved, BALTHASAR denied).
    const buckets = new Map<string, typeof approvals>()
    // In a Magus tab the marker tells only that Magus's outcome; ALL names everyone.
    for (const x of approvals.filter((a) => a.group === r.group && (tab === 'all' || a.magus === tab))) {
      const k = res[x.id]?.as ?? 'pending'
      buckets.set(k, [...(buckets.get(k) ?? []), x])
    }
    return (
      <>
        {[...buckets.values()].map((b) => (
          <ApprovalMarker key={b[0].id} r={{ ...b[0], magi: b.map((x) => x.magus) }} res={res} name={nameOf} self={tab !== 'all'} onOpen={openCard(b[0])} />
        ))}
      </>
    )
  }

  // Some Magus is at work: STOP has something to stop (Archive interrupts on the server, fixes3).
  const busy = magi.some((m) => m.status === 'working' || m.status === 'input')

  /** The composer's NEW: a new Conversation on this Project, opened (the Conversations page's "+ New conversation"). */
  const newConversation = async (): Promise<string | null> => {
    const r = await createConversation()
    if ('error' in r) return t('shell.app.noNewConversation', { why: r.error })
    location.assign(openHref(location.href, r.id))
    return null
  }

  const onDetails = (id: MagusId) => {
    setPinsFor(null)
    setDetails(id)
  }

  let page
  switch (route.name) {
    case 'agents':
      page = <AgentsPage />
      break
    case 'magi':
      page = <MagiPage />
      break
    case 'connectors':
      page = <ConnectorsPage />
      break
    case 'mcps':
      page = <McpsPage />
      break
    case 'operations':
      page = <OperationsPage />
      break
    case 'profile':
      page = <ProfilePage />
      break
    case 'info':
      page = <InfoPage />
      break
    case 'conversations':
      page = <ConversationsPage onArchive={(id) => live.archiveConversation(id)} />
      break
    case 'projects':
      page = <ProjectsPage />
      break
    case 'tickets':
      page = <TicketsPage open={route.open} create={route.create} home={{ conv: LIVE ? live.conv : null, ticket: LIVE ? live.ticket : null }} />
      break
    case 'services':
      page = <ServicesPage services={live.services} onAction={live.serviceAction} onLog={live.serviceLog} />
      break
    default:
      page = (
        <main className="home">
          {LIVE && <FolderCard view={live.folder} onApply={live.applyFolder} />}
          <MagiDisplay
            magi={magi}
            operation={operation}
            log={log}
            selected={isMobile ? null : selected}
            pinsFor={isMobile ? pinsFor : null}
            onMagus={(id) => {
              if (isMobile) setPinsFor((p) => (p === id ? null : id))
              else setSelected((s) => (s === id ? null : id))
            }}
            onMagiWord={() => {
              setSelected(null)
              setPinsFor(null)
            }}
            onDetails={onDetails}
            onMagusDetails={isMobile ? undefined : onDetails}
            onQuestion={onQuestion}
            running={LIVE && (operation === 'deliberating' || operation === 'awaiting')}
            canStop={LIVE && busy}
            onStop={LIVE ? () => live.interrupt() : undefined}
            onNew={LIVE ? newConversation : undefined}
            auto={live.auto}
            onAuto={LIVE ? live.setAuto : undefined}
            partial={LIVE ? live.partial : null}
            notices={LIVE ? live.notices : []}
            console={
              <>
                {/* The linked Ticket (spec 2026-12-08-ticket-to-conversation): its key and title; ↗ opens it in the tracker. */}
                {LIVE && live.ticket && (
                  <div className="home-ticket" aria-label={t('shell.app.linkedTicket')}>
                    <a href={`#/tickets/${live.ticket.source}/${encodeURIComponent(live.ticket.key)}`}>{ticketTag(live.ticket)}</a>
                    <a href={live.ticket.url} target="_blank" rel="noreferrer noopener" aria-label={t('shell.app.openInTracker', { key: live.ticket.key })}>
                      ↗
                    </a>
                  </div>
                )}
                {/* A changed Ticket waiting for the user (spec 2026-12-08-requirements-watcher). */}
                {LIVE && live.notice && live.conv && <TicketNoticeCard conv={live.conv} notice={live.notice} />}
                {/* Merged version published in a Conversation linked to a Ticket (spec 2026-12-18-ticket-review-suggestion). */}
                {LIVE && live.review && live.conv && <ReviewSuggestionCard conv={live.conv} review={live.review} />}
                <MagiConsole magi={magi} entries={entries} renderApproval={renderApproval} />
                {/* The last turn ended FAILED because its merge failed (update 2026-12-19, spec 2026-11-16-one-merged-version). */}
                {LIVE && live.canRetryMerge && <RetryMergeBar onRetry={live.retryMerge} />}
              </>
            }
          />
          {/* Desktop opens MagusDetails by a double-click on a Magus (update 2026-12-19; mobile: its pin), and a selected Magus's
              private delete also stays below the main box. Archive is on the Conversations page. */}
          {LIVE && live.connected && !isMobile && selected && (
            <div className="conv-deletes" role="toolbar" aria-label={t('shell.app.conversation')}>
              <DeleteButtons view={selected} onPrivate={live.deletePrivate} />
            </div>
          )}
          {showClosure && !LIVE && <ClosureReview api={closure} />}
          {details && (
            <MagusDetails
              magus={byId(details)}
              onClose={() => setDetails(null)}
              actions={LIVE && live.connected ? <DeleteButtons view={details} onPrivate={live.deletePrivate} /> : undefined}
            />
          )}
          {LIVE && showFiles && (
            <FilesPanel
              files={live.files}
              onDeleteFile={live.deleteFile}
              onClose={() => go({ name: 'home' })}
            />
          )}
          {showApprovals && <ApprovalSheet items={LIVE ? live.cards : approvals} res={res} name={nameOf} onResolve={LIVE ? live.resolve : onResolve} focus={focus} />}
          {!LIVE && import.meta.env.DEV && <ScenarioBar scenario={scenario} onScenario={setScenario} />}
        </main>
      )
  }

  return (
    <AppShell route={route} extraMain={extraMain}>
      {page}
    </AppShell>
  )
}
