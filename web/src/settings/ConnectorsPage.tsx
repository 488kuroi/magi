import { useEffect, useState, type ReactNode } from 'react'
import { t, tn } from '../i18n/index.ts'
import { connect, disconnect, listConnectors, setGrants, testConnector, type ConnectorView, type Grant, type Grants, type Kind, type MagusId } from './connectorsApi'
import { testedText } from './connectorTest'
import { Btn, Field, KV, Page, Panel, Status } from './ui'

const MAGI: MagusId[] = ['melchior', 'balthasar', 'casper']
const TITLE: Record<Kind, string> = { linear: 'LINEAR', jira: 'JIRA', notion: 'NOTION' }

/** Credential fields per service; all are secrets except the Jira site and email. Built at render time (the labels follow the language). */
const fieldsOf = (kind: Kind): { name: string; label: string; secret: boolean; placeholder: string; hint?: string }[] => {
  if (kind === 'linear') return [{ name: 'key', label: t('settings.apiKey'), secret: true, placeholder: 'lin_api_…', hint: 'Linear > Settings > Security & access > Personal API keys.' }]
  if (kind === 'jira')
    return [
      { name: 'site', label: t('settings.site'), secret: false, placeholder: 'your-site.atlassian.net' },
      { name: 'email', label: t('settings.connectors.account'), secret: false, placeholder: 'name@example.com' },
      { name: 'token', label: t('settings.connectors.apiToken'), secret: true, placeholder: 'ATATT…', hint: 'id.atlassian.com > Security > API tokens.' },
    ]
  return [{ name: 'token', label: t('settings.connectors.integrationToken'), secret: true, placeholder: 'ntn_…', hint: t('settings.connectors.notionHint') }]
}

const list = (v: unknown) => (Array.isArray(v) ? v.join(' · ') || '—' : String(v ?? '—'))

function accountRows(kind: Kind, a: Record<string, unknown>): [string, ReactNode][] {
  if (kind === 'linear') return [[t('settings.workspace'), `${a.workspace ?? '—'} (${a.urlKey ?? '—'})`], [t('settings.connectors.teams'), list(a.teams)]]
  if (kind === 'jira') return [[t('settings.site'), String(a.site ?? '—')], [t('settings.projects'), list(a.projects)]]
  return [
    [t('settings.connectors.integration'), String(a.integration ?? '—')],
    [t('settings.workspace'), String(a.workspace ?? '—')],
    [t('settings.connectors.shared'), `${tn('settings.connectors.pages', Number(a.pages ?? 0))} · ${tn('settings.connectors.databases', Number(a.databases ?? 0))}`],
  ]
}

/** WRITE on turns READ on; READ off turns WRITE off. */
function next(g: Grant, cell: 'read' | 'write'): Grant {
  if (cell === 'read') return g === 'off' ? 'read' : 'off'
  return g === 'write' ? 'read' : 'write'
}

function GrantGrid({ kind, grants, onChange }: { kind: Kind; grants: Grants; onChange: (g: Grants) => void }) {
  const cell = (m: MagusId, c: 'read' | 'write') => {
    const on = c === 'read' ? grants[m] !== 'off' : grants[m] === 'write'
    return (
      <td key={`${m}-${c}`}>
        <button
          type="button"
          className={`cell cell-btn${on ? ' is-on' : ''}`}
          aria-pressed={on}
          aria-label={t(c === 'read' ? 'settings.connectors.readAria' : 'settings.connectors.writeAria', { magus: m.toUpperCase() })}
          onClick={() => onChange({ ...grants, [m]: next(grants[m], c) })}
        />
      </td>
    )
  }
  return (
    <div className="matrix-scroll">
      <table className="matrix">
        <thead>
          <tr>
            <th>{t('settings.connectors.grant')}</th>
            {MAGI.map((m) => (
              <th key={m} colSpan={2}>
                {m.toUpperCase()}
              </th>
            ))}
          </tr>
          <tr>
            <th />
            {MAGI.map((m) => [<th key={`${m}r`}>{t('settings.connectors.read')}</th>, <th key={`${m}w`}>{t('settings.connectors.write')}</th>])}
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>{kind === 'notion' ? t('settings.connectors.pagesLabel') : t('settings.connectors.issues')}</td>
            {MAGI.map((m) => [cell(m, 'read'), cell(m, 'write')])}
          </tr>
        </tbody>
      </table>
    </div>
  )
}

function ConnectorPanel({ view, onView }: { view: ConnectorView; onView: (v: ConnectorView) => void }) {
  const { kind } = view
  const [form, setForm] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [grantError, setGrantError] = useState('')
  const [confirm, setConfirm] = useState(false)
  // A passed Test, kept with the view it returned: any later change of the panel (a new view) hides it, and so does the next Test.
  const [tested, setTested] = useState<{ view: ConnectorView; at: Date } | null>(null)

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const onConnect = () =>
    run(async () => {
      onView(await connect(kind, form))
      setForm({})
    })
  const onTest = () => {
    setTested(null)
    return run(async () => {
      const v = await testConnector(kind)
      onView(v)
      setTested({ view: v, at: new Date() })
    })
  }
  const onDisconnect = () => {
    if (!confirm) return setConfirm(true)
    setConfirm(false)
    void run(async () => {
      await disconnect(kind)
      onView({ kind, connected: false, usable: false, account: null, grants: { melchior: 'off', balthasar: 'off', casper: 'off' } })
    })
  }
  const onGrants = async (g: Grants) => {
    const before = view.grants
    onView({ ...view, grants: g })
    setGrantError('')
    try {
      await setGrants(kind, g)
    } catch (e) {
      onView({ ...view, grants: before })
      setGrantError((e as Error).message)
    }
  }

  const live = view.connected && view.usable
  const status = live ? (
    <Status level="ok">{t('settings.connectors.connected')}</Status>
  ) : view.connected ? (
    <Status level="err">{t('settings.connectors.cannotDecrypt')}</Status>
  ) : (
    <Status level="off">{t('settings.connectors.notConnected')}</Status>
  )
  const actions = live ? (
    <>
      <Btn onClick={onTest}>{busy ? t('settings.testing') : t('settings.test')}</Btn>
      <Btn danger onClick={onDisconnect}>
        {confirm ? t('settings.connectors.confirmDisconnect') : t('settings.connectors.disconnect')}
      </Btn>
    </>
  ) : (
    <Btn primary onClick={onConnect}>
      {busy ? t('settings.connectors.connecting') : t('settings.connectors.connect')}
    </Btn>
  )

  return (
    <Panel title={TITLE[kind]} accent={live ? 'cyan' : 'grey'} status={status} actions={actions}>
      {error && <Status level="err">{error}</Status>}
      {tested?.view === view && <Status level="ok">{testedText(tested.at)}</Status>}
      {live ? (
        <>
          <KV rows={accountRows(kind, view.account ?? {})} />
          <GrantGrid kind={kind} grants={view.grants} onChange={(g) => void onGrants(g)} />
          {grantError && <Status level="err">{t('settings.connectors.notSaved', { error: grantError })}</Status>}
        </>
      ) : (
        <form
          className="sgrid"
          onSubmit={(e) => {
            e.preventDefault()
            void onConnect()
          }}
        >
          {fieldsOf(kind).map((f) => (
            <Field key={f.name} label={f.label} hint={f.hint}>
              <input
                type={f.secret ? 'password' : 'text'}
                name={f.name}
                placeholder={f.placeholder}
                autoComplete="off"
                value={form[f.name] ?? ''}
                onChange={(e) => setForm({ ...form, [f.name]: e.target.value })}
              />
            </Field>
          ))}
          <button type="submit" hidden />
        </form>
      )}
    </Panel>
  )
}

export function ConnectorsPage() {
  const [views, setViews] = useState<ConnectorView[] | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    listConnectors().then(setViews, (e: Error) => setError(e.message))
  }, [])

  const replace = (v: ConnectorView) => setViews((all) => (all ?? []).map((x) => (x.kind === v.kind ? v : x)))

  return (
    <Page title={t('settings.connectors.title')} lead={t('settings.connectors.lead')}>
      {error && <Status level="err">{error}</Status>}
      {views?.map((v) => <ConnectorPanel key={v.kind} view={v} onView={replace} />)}

      <Panel title="GOOGLE WORKSPACE" accent="grey" status={<Status level="off">{t('settings.connectors.googleLater')}</Status>}>
        <KV rows={[[t('settings.connectors.use'), 'Drive, Docs, Sheets, Gmail, Calendar']]} />
      </Panel>

      <Panel title={t('settings.connectors.catalog')} accent="grey">
        <div className="catalog">
          {['GitHub', 'GitLab', 'Bitbucket', 'Confluence', 'Slack', 'Microsoft 365', 'Google Cloud', 'AWS', 'Azure'].map((c) => (
            <span key={c}>{t('settings.connectors.catalogLater', { name: c })}</span>
          ))}
        </div>
      </Panel>
    </Page>
  )
}
