import { useEffect, useState } from 'react'
import { t } from '../i18n/index.ts'
import { deleteMcp, listMcps, saveMcp, testMcp, type ExtTool, type McpInput, type McpView, type MagusId, type TestResult } from './mcpsApi'
import { argsOf, hasMasked, maskedHint, parsePairs, parseRules, pairsText, rulesText, testTargets, timeoutOf, timeoutText, urlOf } from './mcpsForm'
import { Btn, Field, KV, Page, Panel, Status, Toggle } from './ui'

const MAGI: MagusId[] = ['melchior', 'balthasar', 'casper']

interface Draft {
  id?: string
  name: string
  kind: 'command' | 'url'
  command: string
  args: string
  env: string
  url: string
  headers: string
  rules: string
  timeout: string
  /** The timeout as the server sent it; sent back unchanged while the field is untouched. */
  timeoutReceived?: number | null
  /** The stored args, kept byte for byte while their lines are untouched (m1). */
  argsReceived?: string[]
  magi: Record<MagusId, { on: boolean; rules: string }>
}

const blank = (): Draft => ({
  name: '',
  kind: 'command',
  command: '',
  args: '',
  env: '',
  url: '',
  headers: '',
  rules: '',
  timeout: '',
  magi: { melchior: { on: false, rules: '' }, balthasar: { on: false, rules: '' }, casper: { on: false, rules: '' } },
})

function draftOf(v: McpView): Draft {
  const c = v.connection
  const base = 'command' in c ? { kind: 'command' as const, command: c.command, args: (c.args ?? []).join('\n'), env: pairsText(c.env, '='), url: '', headers: '' } : { kind: 'url' as const, command: '', args: '', env: '', url: c.url, headers: pairsText(c.headers, ':') }
  return { ...blank(), ...base, ...('command' in c && { argsReceived: c.args ?? [] }), id: v.id, name: v.name, rules: rulesText(v.rules), timeout: timeoutText(v.timeoutMs), timeoutReceived: v.timeoutMs, magi: Object.fromEntries(MAGI.map((m) => [m, { on: v.magi[m].on, rules: rulesText(v.magi[m].rules) }])) as Draft['magi'] }
}

/** The body for the server, or the first thing wrong with the form. */
function inputOf(d: Draft): { ok: true; value: McpInput } | { ok: false; error: string } {
  const general = parseRules(d.rules)
  if (!general.ok) return { ok: false, error: t('settings.mcps.rulesErr', { error: general.error }) }
  const magi = {} as McpInput['magi']
  for (const m of MAGI) {
    const r = parseRules(d.magi[m].rules)
    if (!r.ok) return { ok: false, error: t('settings.mcps.magusRulesErr', { magus: m.toUpperCase(), error: r.error }) }
    magi[m] = { on: d.magi[m].on, rules: r.value }
  }
  const timeout = timeoutOf(d.timeout, d.timeoutReceived)
  if (!timeout.ok) return { ok: false, error: timeout.error }
  let connection: McpInput['connection']
  if (d.kind === 'command') {
    const env = parsePairs(d.env, '=')
    if (!env.ok) return { ok: false, error: t('settings.mcps.envErr', { error: env.error }) }
    const args = argsOf(d.args, d.argsReceived)
    connection = { command: d.command.trim(), ...(args.length && { args }), ...(Object.keys(env.value).length && { env: env.value }) }
  } else {
    const headers = parsePairs(d.headers, ':')
    if (!headers.ok) return { ok: false, error: t('settings.mcps.headersErr', { error: headers.error }) }
    connection = { url: urlOf(d.url), ...(Object.keys(headers.value).length && { headers: headers.value }) }
  }
  return { ok: true, value: { ...(d.id && { id: d.id }), name: d.name.trim(), connection, rules: general.value ?? {}, ...(timeout.value !== undefined && { timeoutMs: timeout.value }), magi } }
}

const hintOf = (tool: ExtTool) => (tool.annotations?.destructiveHint ? t('settings.mcps.hintDestructive') : tool.annotations?.readOnlyHint ? t('settings.mcps.hintReadOnly') : t('settings.mcps.hintNone'))

function ToolList({ tools }: { tools: ExtTool[] }) {
  if (!tools.length) return <Status level="warn">{t('settings.mcps.noTools')}</Status>
  return (
    <KV
      rows={tools.map((tool) => [
        tool.name,
        <span key={tool.name}>
          <strong>{hintOf(tool)}</strong>
          {tool.description ? ` · ${tool.description}` : ''}
        </span>,
      ])}
    />
  )
}

function McpForm({ initial, onSaved, onCancel }: { initial: Draft; onSaved: (v: McpView) => void; onCancel: () => void }) {
  const [d, setD] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const set = (p: Partial<Draft>) => setD({ ...d, ...p })
  const setMagus = (m: MagusId, p: Partial<Draft['magi'][MagusId]>) => setD({ ...d, magi: { ...d.magi, [m]: { ...d.magi[m], ...p } } })

  const save = async () => {
    const body = inputOf(d)
    if (!body.ok) return setError(body.error)
    setBusy(true)
    setError('')
    try {
      onSaved(await saveMcp(body.value))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel
      title={d.id ? t('settings.mcps.editTitle', { name: d.name.toUpperCase() }) : t('settings.mcps.addTitle')}
      accent="orange"
      actions={
        <>
          <Btn primary onClick={() => void save()}>
            {busy ? t('settings.saving') : t('settings.save')}
          </Btn>
          <Btn onClick={onCancel}>{t('settings.cancel')}</Btn>
        </>
      }
    >
      {error && <Status level="err">{error}</Status>}
      {hasMasked([d.args, d.env, d.url, d.headers, d.rules, ...MAGI.map((m) => d.magi[m].rules)]) && <p className="sfield-hint">{maskedHint()}</p>}
      <div className="sgrid">
        <Field label={t('settings.mcps.name')} hint={t('settings.mcps.nameHint')}>
          <input value={d.name} placeholder="github" autoComplete="off" onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label={t('settings.mcps.connType')}>
          <div className="toggles">
            <Toggle label={t('settings.command')} checked={d.kind === 'command'} onChange={() => set({ kind: 'command' })} />
            <Toggle label="URL" checked={d.kind === 'url'} onChange={() => set({ kind: 'url' })} />
          </div>
        </Field>
        {d.kind === 'command' ? (
          <>
            <Field label={t('settings.command')}>
              <input value={d.command} placeholder="npx" autoComplete="off" onChange={(e) => set({ command: e.target.value })} />
            </Field>
            <Field label={t('settings.arguments')} hint={t('settings.onePerLine')}>
              <textarea className="magi-code" value={d.args} placeholder={'-y\n@modelcontextprotocol/server-github'} onChange={(e) => set({ args: e.target.value })} />
            </Field>
            <Field label={t('settings.mcps.environment')} hint={t('settings.mcps.envHint')}>
              <textarea className="magi-code" value={d.env} placeholder="GITHUB_TOKEN=…" autoComplete="off" onChange={(e) => set({ env: e.target.value })} />
            </Field>
          </>
        ) : (
          <>
            <Field label="URL">
              <input value={d.url} placeholder="https://example.com/mcp" autoComplete="off" onChange={(e) => set({ url: e.target.value })} />
            </Field>
            <Field label={t('settings.mcps.headers')} hint={t('settings.mcps.headersHint')}>
              <textarea className="magi-code" value={d.headers} placeholder="Authorization: Bearer …" autoComplete="off" onChange={(e) => set({ headers: e.target.value })} />
            </Field>
          </>
        )}
        <Field label={t('settings.mcps.timeout')} hint={t('settings.mcps.timeoutHint')}>
          <input value={d.timeout} inputMode="numeric" placeholder="15000" autoComplete="off" onChange={(e) => set({ timeout: e.target.value })} />
        </Field>
        <Field label={t('settings.mcps.rules')} hint={t('settings.mcps.rulesHint')}>
          <textarea className="magi-code" value={d.rules} placeholder={'{\n  "args": ["--read-only"]\n}'} onChange={(e) => set({ rules: e.target.value })} />
        </Field>
        {MAGI.map((m) => (
          <div key={m}>
            <Toggle label={m.toUpperCase()} checked={d.magi[m].on} onChange={(on) => setMagus(m, { on })} />
            <Field label={t('settings.mcps.magusRules', { magus: m.toUpperCase() })} hint={t('settings.mcps.magusRulesHint')}>
              <textarea className="magi-code" value={d.magi[m].rules} placeholder={d.rules.trim() || t('settings.mcps.noGeneralRules')} aria-label={t('settings.mcps.magusRulesAria', { magus: m })} onChange={(e) => setMagus(m, { rules: e.target.value })} />
            </Field>
          </div>
        ))}
      </div>
    </Panel>
  )
}

function McpPanel({ view, onEdit, onGone }: { view: McpView; onEdit: () => void; onGone: () => void }) {
  /** One result per Magus with the MCP on ('GENERAL' when none is on). */
  const [results, setResults] = useState<Array<[string, TestResult]> | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(false)
  const c = view.connection
  const on = MAGI.filter((m) => view.magi[m].on).map((m) => m.toUpperCase())

  const test = async () => {
    setBusy(true)
    setError('')
    try {
      const targets = testTargets(view.magi)
      setResults(
        await Promise.all(
          targets.map(async (m): Promise<[string, TestResult]> => {
            const label = m ? m.toUpperCase() : t('settings.mcps.general')
            try {
              return [label, await testMcp(view.id, m ?? undefined)]
            } catch (e) {
              return [label, { ok: false, tools: null, error: (e as Error).message }]
            }
          }),
        ),
      )
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    if (!confirm) return setConfirm(true)
    try {
      await deleteMcp(view.id)
      onGone()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <Panel
      title={view.name.toUpperCase()}
      accent={on.length ? 'cyan' : 'grey'}
      status={on.length ? <Status level="ok">{t('settings.mcps.onFor', { names: on.join(' · ') })}</Status> : <Status level="off">{t('settings.mcps.offForAll')}</Status>}
      actions={
        <>
          <Btn onClick={() => void test()}>{busy ? t('settings.testing') : t('settings.test')}</Btn>
          <Btn onClick={onEdit}>{t('settings.edit')}</Btn>
          <Btn danger onClick={() => void remove()}>
            {confirm ? t('settings.mcps.confirmDelete') : t('settings.delete')}
          </Btn>
        </>
      }
    >
      {error && <Status level="err">{error}</Status>}
      <KV rows={[[t('settings.mcps.connection'), 'command' in c ? [c.command, ...(c.args ?? [])].join(' ') : c.url]]} />
      {results?.map(([label, r]) => (
        <div key={label}>
          <KV rows={[[t('settings.mcps.testedAs'), label]]} />
          {r.ok && r.tools ? <ToolList tools={r.tools} /> : <Status level="err">{r.error ?? t('settings.mcps.serverNoAnswer')}</Status>}
        </div>
      ))}
    </Panel>
  )
}

export function McpsPage() {
  const [views, setViews] = useState<McpView[] | null>(null)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<Draft | null>(null)

  useEffect(() => {
    listMcps().then(setViews, (e: Error) => setError(e.message))
  }, [])

  const saved = (v: McpView) => {
    setViews((all) => [...(all ?? []).filter((x) => x.id !== v.id), v].sort((a, b) => (a.name < b.name ? -1 : 1)))
    setEditing(null)
  }

  return (
    <Page title="MCPs" lead={t('settings.mcps.lead')}>
      {error && <Status level="err">{error}</Status>}
      {editing ? (
        <McpForm key={editing.id ?? 'new'} initial={editing} onSaved={saved} onCancel={() => setEditing(null)} />
      ) : (
        <div>
          <Btn primary onClick={() => setEditing(blank())}>
            {t('settings.mcps.addMcp')}
          </Btn>
        </div>
      )}
      {views?.filter((v) => v.id !== editing?.id).map((v) => <McpPanel key={v.id} view={v} onEdit={() => setEditing(draftOf(v))} onGone={() => setViews((all) => (all ?? []).filter((x) => x.id !== v.id))} />)}
      {views?.length === 0 && !editing && <Status level="off">{t('settings.mcps.none')}</Status>}
    </Page>
  )
}
