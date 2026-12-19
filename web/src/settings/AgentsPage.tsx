// Settings > Agents (spec 2026-11-23-acp-agents, goals 2-3). Real: /api/agents. An agent's key is saved here, encrypted (spec
// 2026-12-09-agent-keys-in-page), or read from its file in the MAGI data folder; the page says which one is in use, never the key.
import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n/index.ts'
import { addAgent, listAgents, refreshModels, registry, removeAgent, removeAgentKey, setAgentKey, updateAgent, type AddBody, type ApiAgent, type RegistryView } from './agentsApi'
import { addChoices, agentKeyError, agentNote, customArgs, customFormError, keyCheckView, keyFormError, keyText, registryNote, removeConfirmText, removeBlock, rowError, staleModels, statusOf, type AddChoice } from './agentsForm'
import type { KeyCheck } from './agentsForm'
import { Btn, Field, KV, Page, Panel, Status } from './ui'

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const without = <T,>(o: Record<string, T>, key: string): Record<string, T> => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key))

/** Runs one request per agent id at a time: a second click while one is in flight does nothing (no two installs in one folder). */
type Run = (id: string, label: string, fn: () => Promise<void>) => Promise<boolean>

function AgentPanel({ a, busy, error, run, reload }: { a: ApiAgent; busy?: string; error?: string; run: Run; reload: () => Promise<void> }) {
  const [confirm, setConfirm] = useState(false)
  const s = statusOf(a)
  const block = removeBlock(a)
  const used = a.usedBy.map((m) => m.toUpperCase())
  const shownError = rowError(a, error)
  /** The request, then the list again (status, version, models, update). */
  const act = (req: () => Promise<unknown>) => async () => {
    await req()
    await reload()
  }
  const remove = () => {
    if (!confirm) return setConfirm(true)
    setConfirm(false)
    void run(a.id, t('settings.agents.removing'), act(() => removeAgent(a.id)))
  }

  return (
    <Panel
      title={a.name.toUpperCase()}
      accent={a.status === 'installed' ? 'cyan' : s.canInstall ? 'orange' : 'grey'}
      status={<Status level={s.level}>{s.label.toUpperCase()}</Status>}
      actions={
        <>
          {busy && <Status level="warn">{busy}</Status>}
          {s.canInstall && (
            <Btn primary disabled={!!busy} onClick={() => void run(a.id, t('settings.agents.installing'), act(() => addAgent({ id: a.id })))}>
              {t('settings.agents.install')}
            </Btn>
          )}
          {a.update && (
            <Btn disabled={!!busy} onClick={() => void run(a.id, t('settings.agents.updating'), act(() => updateAgent(a.id)))}>
              {t('settings.agents.updateTo', { version: a.update })}
            </Btn>
          )}
          {a.status === 'installed' && (
            <Btn disabled={!!busy} onClick={() => void run(a.id, t('settings.agents.listingModels'), act(() => refreshModels(a.id)))}>
              {t('settings.agents.refreshModels')}
            </Btn>
          )}
          {a.status !== 'not installed' && (
            <Btn danger disabled={!!busy || !!block} title={block ?? undefined} onClick={remove}>
              {block ? t('settings.agents.removeWith', { why: block }) : confirm ? t('settings.agents.confirmRemove') : t('settings.agents.remove')}
            </Btn>
          )}
        </>
      }
    >
      {shownError && <Status level="err">{shownError}</Status>}
      {confirm && <Status level="warn">{removeConfirmText(a)}</Status>}
      {agentNote(a) && <div className="sfield-hint">{agentNote(a)}</div>}
      <KV
        rows={[
          [t('settings.version'), a.version || '—'],
          [t('settings.status'), s.label],
          [t('settings.agents.tested'), a.tested ? t('settings.agents.testedYes') : t('settings.agents.testedNo')],
          [t('settings.agents.key'), keyText(a)],
          [t('settings.agents.models'), a.models?.length ? a.models.join(' · ') : t('settings.agents.modelsNotListed')],
          [t('settings.agents.usedBy'), used.length ? used.join(' · ') : '—'],
        ]}
      />
      <AgentKey a={a} busy={busy} run={run} reload={reload} />
    </Panel>
  )
}

/**
 * The agent's API key (spec 2026-12-09-agent-keys-in-page), like a Connector's secret field: Save stores it encrypted, installs the agent
 * if needed and checks the key by listing the models. The key is never shown again: Change key opens the field, Remove key deletes it.
 */
function AgentKey({ a, busy, run, reload }: { a: ApiAgent; busy?: string; run: Run; reload: () => Promise<void> }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [invalid, setInvalid] = useState('')
  /** The last Save's check, shown next to the field until the next Save or Remove key. */
  const [checked, setChecked] = useState<KeyCheck | null>(null)
  const fromPage = a.keySource === 'page'
  const view = checked ? keyCheckView(checked) : null

  const save = () => {
    const why = agentKeyError(draft)
    setInvalid(why ?? '')
    if (why) return
    const key = draft.trim()
    setChecked(null)
    void run(a.id, t('settings.agents.savingKey'), async () => {
      const r = await setAgentKey(a.id, key)
      // Saved, whatever the check says: the field closes and never shows the key again; a failed install or check shows as an error here.
      setDraft('')
      setEditing(false)
      setChecked(r.check)
      await reload()
    })
  }
  const remove = () => {
    setChecked(null)
    void run(a.id, t('settings.agents.removingKey'), async () => {
      await removeAgentKey(a.id)
      await reload()
    })
  }

  return (
    <>
      {view && <Status level={view.level}>{view.text}</Status>}
      {fromPage && !editing ? (
        <div className="panel-actions">
          <Btn disabled={!!busy} onClick={() => setEditing(true)}>
            {t('settings.agents.changeKey')}
          </Btn>
          <Btn danger disabled={!!busy} onClick={remove}>
            {t('settings.agents.removeKey')}
          </Btn>
        </div>
      ) : (
        <>
          {invalid && <Status level="err">{invalid}</Status>}
          <form
            className="sgrid"
            onSubmit={(e) => {
              e.preventDefault()
              save()
            }}
          >
            <Field label={t('settings.apiKey')} hint={t('settings.agents.keyHint')}>
              <input type="password" name="key" placeholder={fromPage ? t('settings.agents.newKey') : t('settings.agents.pasteKey')} autoComplete="off" value={draft} onChange={(e) => setDraft(e.target.value)} />
            </Field>
            <button type="submit" hidden />
          </form>
          <div className="panel-actions">
            <Btn primary disabled={!!busy} onClick={save}>
              {t('settings.save')}
            </Btn>
            {editing && (
              <Btn
                onClick={() => {
                  setEditing(false)
                  setDraft('')
                  setInvalid('')
                }}
              >
                {t('settings.cancel')}
              </Btn>
            )}
          </div>
        </>
      )}
    </>
  )
}

function KeyForm({ id, error, busy, onAdd, onCancel }: { id: string; error?: string; busy?: string; onAdd: (b: AddBody) => void; onCancel: () => void }) {
  const [keyEnv, setKeyEnv] = useState('')
  const [keyFile, setKeyFile] = useState('')
  const [invalid, setInvalid] = useState('')
  const add = () => {
    const why = keyFormError(keyEnv, keyFile)
    setInvalid(why ?? '')
    if (!why) onAdd({ id, keyEnv: keyEnv.trim(), keyFile: keyFile.trim() })
  }
  return (
    <div className="agent-form">
      <p className="sfield-hint">{t('settings.agents.noEntry')}</p>
      {(invalid || error) && <Status level="err">{invalid || error}</Status>}
      <div className="sgrid">
        <Field label={t('settings.agents.keyVariable')} hint={t('settings.agents.keyVariableHint')}>
          <input value={keyEnv} placeholder="XAI_API_KEY" autoComplete="off" onChange={(e) => setKeyEnv(e.target.value)} />
        </Field>
        <Field label={t('settings.agents.keyFile')} hint={t('settings.agents.keyFileHintPage')}>
          <input value={keyFile} placeholder={`${id}.key`} autoComplete="off" onChange={(e) => setKeyFile(e.target.value)} />
        </Field>
      </div>
      <div className="panel-actions">
        <Btn primary disabled={!!busy} onClick={add}>
          {busy ?? t('settings.agents.add')}
        </Btn>
        <Btn onClick={onCancel}>{t('settings.cancel')}</Btn>
      </div>
    </div>
  )
}

function CustomForm({ errorOf, busyOf, onAdd, onCancel }: { errorOf: (id: string) => string | undefined; busyOf: (id: string) => string | undefined; onAdd: (b: AddBody) => void; onCancel: () => void }) {
  const [d, setD] = useState({ id: '', command: '', args: '', keyEnv: '', keyFile: '' })
  const [invalid, setInvalid] = useState('')
  const set = (p: Partial<typeof d>) => setD({ ...d, ...p })
  const id = d.id.trim()
  const add = () => {
    const why = customFormError(d)
    setInvalid(why ?? '')
    if (!why) onAdd({ custom: { id, command: d.command.trim(), args: customArgs(d.args), keyEnv: d.keyEnv.trim(), keyFile: d.keyFile.trim() } })
  }
  const error = invalid || (id ? errorOf(id) : undefined)
  const busy = id ? busyOf(id) : undefined
  return (
    <div className="agent-form">
      <p className="sfield-hint">{t('settings.agents.customNote')}</p>
      {error && <Status level="err">{error}</Status>}
      <div className="sgrid">
        <Field label={t('settings.agents.id')} hint={t('settings.agents.idHint')}>
          <input value={d.id} placeholder="my-agent" autoComplete="off" onChange={(e) => set({ id: e.target.value })} />
        </Field>
        <Field label={t('settings.command')}>
          <input value={d.command} placeholder="my-agent" autoComplete="off" onChange={(e) => set({ command: e.target.value })} />
        </Field>
        <Field label={t('settings.arguments')} hint={t('settings.onePerLine')}>
          <textarea className="magi-code" value={d.args} placeholder="--acp" onChange={(e) => set({ args: e.target.value })} />
        </Field>
        <Field label={t('settings.agents.keyVariable')} hint={t('settings.agents.keyVariableHint')}>
          <input value={d.keyEnv} placeholder="MY_AGENT_API_KEY" autoComplete="off" onChange={(e) => set({ keyEnv: e.target.value })} />
        </Field>
        <Field label={t('settings.agents.keyFile')} hint={t('settings.agents.keyFileHint')}>
          <input value={d.keyFile} placeholder="my-agent.key" autoComplete="off" onChange={(e) => set({ keyFile: e.target.value })} />
        </Field>
      </div>
      <div className="panel-actions">
        <Btn primary disabled={!!busy} onClick={add}>
          {busy ?? t('settings.agents.addCustom')}
        </Btn>
        <Btn onClick={onCancel}>{t('settings.cancel')}</Btn>
      </div>
    </div>
  )
}

function Choice({ c, busy, error, open, run, onOpen }: { c: AddChoice; busy?: string; error?: string; open: boolean; run: (id: string, b: AddBody) => void; onOpen: (o: boolean) => void }) {
  return (
    <div className="agent-choice">
      <div className="agent-choice-head">
        <div className="agent-choice-text">
          <strong>{c.agent.name}</strong> <span className="sfield-hint">{c.agent.version}</span>
          {c.agent.description && <div className="sfield-hint">{c.agent.description}</div>}
        </div>
        {c.kind === 'install' && (
          <Btn primary disabled={!!busy} onClick={() => run(c.magiId!, { id: c.magiId! })}>
            {busy ?? t('settings.agents.install')}
          </Btn>
        )}
        {c.kind === 'added' && <Status level="ok">{t('settings.agents.added')}</Status>}
        {c.kind === 'form' && !open && <Btn onClick={() => onOpen(true)}>{t('settings.add')}</Btn>}
      </div>
      {c.kind !== 'form' && error && <Status level="err">{error}</Status>}
      {c.kind === 'form' && open && <KeyForm id={c.agent.id} error={error} busy={busy} onAdd={(b) => run(c.agent.id, b)} onCancel={() => onOpen(false)} />}
    </div>
  )
}

export function AgentsPage() {
  const [rows, setRows] = useState<ApiAgent[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [reg, setReg] = useState<RegistryView | null>(null)
  const [regBusy, setRegBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  /** The registry id whose key form is open, or 'custom'. */
  const [form, setForm] = useState<string | null>(null)
  const [busy, setBusy] = useState<Record<string, string>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const inFlight = useRef(new Set<string>())
  /** Agents whose models this page already listed on its own (each once per visit). */
  const autoListed = useRef(new Set<string>())

  const reload = async () => {
    try {
      const list = await listAgents()
      setRows(list)
      setLoadError('')
      // A changed key or version (the server marks the row stale): MAGI lists the models itself, the user never has to press Refresh.
      for (const id of staleModels(list, autoListed.current))
        void run(id, t('settings.agents.listingModels'), async () => {
          await refreshModels(id)
          await reload()
        })
    } catch (e) {
      setLoadError(msg(e))
    }
  }
  const loadRegistry = async (refresh: boolean) => {
    setRegBusy(true)
    try {
      setReg(await registry(refresh))
    } catch (e) {
      setReg({ agents: [], fetchedAt: null, error: msg(e) })
    } finally {
      setRegBusy(false)
    }
  }
  useEffect(() => {
    void reload()
    // Update is offered from the server's cached registry: refresh it first, then read the list again.
    void loadRegistry(true).then(reload)
  }, [])

  const run: Run = async (id, label, fn) => {
    if (inFlight.current.has(id)) return false
    inFlight.current.add(id)
    setBusy((b) => ({ ...b, [id]: label }))
    setErrors((e) => without(e, id))
    try {
      await fn()
      return true
    } catch (e) {
      setErrors((x) => ({ ...x, [id]: msg(e) }))
      return false
    } finally {
      inFlight.current.delete(id)
      setBusy((b) => without(b, id))
    }
  }
  const add = (id: string, body: AddBody) =>
    void run(id, 'id' in body && !('keyEnv' in body) ? t('settings.agents.installing') : t('settings.agents.adding'), async () => {
      await addAgent(body)
      await reload()
    }).then((ok) => ok && setForm(null))

  const note = reg ? registryNote(reg) : null

  return (
    <Page title={t('settings.agents.title')} lead={t('settings.agents.lead')}>
      {loadError && <Status level="err">{t('settings.agents.loadError', { error: loadError })}</Status>}
      {!rows && !loadError && <p className="sfield-hint">{t('settings.loading')}</p>}

      {adding ? (
        <Panel
          title={t('settings.agents.addAgentTitle')}
          accent="orange"
          actions={
            <>
              <Btn disabled={regBusy} onClick={() => void loadRegistry(true)}>
                {regBusy ? t('settings.agents.readingRegistryBtn') : t('settings.agents.refreshRegistry')}
              </Btn>
              <Btn
                onClick={() => {
                  setAdding(false)
                  setForm(null)
                }}
              >
                {t('settings.agents.close')}
              </Btn>
            </>
          }
        >
          {note && <Status level="warn">{note}</Status>}
          {reg?.error && <p className="sfield-hint">{reg.error}</p>}
          {!reg && <p className="sfield-hint">{t('settings.agents.readingRegistry')}</p>}
          {reg &&
            rows &&
            addChoices(reg.agents, rows).map((c) => {
              const key = c.magiId ?? c.agent.id
              return <Choice key={c.agent.id} c={c} busy={busy[key]} error={errors[key]} open={form === c.agent.id} run={add} onOpen={(o) => setForm(o ? c.agent.id : null)} />
            })}
          <div className="agent-choice">
            {form === 'custom' ? (
              <CustomForm errorOf={(id) => errors[id]} busyOf={(id) => busy[id]} onAdd={(b) => 'custom' in b && add(b.custom.id, b)} onCancel={() => setForm(null)} />
            ) : (
              <div className="agent-choice-head">
                <div className="agent-choice-text">
                  <strong>{t('settings.agents.customTitle')}</strong>
                  <div className="sfield-hint">{t('settings.agents.customHint')}</div>
                </div>
                <Btn onClick={() => setForm('custom')}>{t('settings.add')}</Btn>
              </div>
            )}
          </div>
        </Panel>
      ) : (
        <div>
          <Btn
            primary
            onClick={() => {
              setAdding(true)
              if (!reg && !regBusy) void loadRegistry(false)
            }}
          >
            {t('settings.agents.addAgent')}
          </Btn>
        </div>
      )}

      {rows?.map((a) => <AgentPanel key={a.id} a={a} busy={busy[a.id]} error={errors[a.id]} run={run} reload={reload} />)}
    </Page>
  )
}
