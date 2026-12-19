// Settings > Magi. Agent, model, role, advanced texts, general rules and the Synthesizer's agent and model are real
// (/api/magi/config); the agent list and the model lists come from Settings > Agents (/api/agents). Budget, Compact, Max fix
// iterations and Permissions are still prototype fields.
import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n/index.ts'
import { listAgents, refreshModels, type ApiAgent } from './agentsApi'
import { staleModels } from './agentsForm'
import { loadMagiConfig, saveMagiConfig, SaveErrors, type MagiConfigView } from './magiApi'
import { ADVANCED_FORMAT, dirty, modelOptions, storedErrors, switchAgent, switchSynthAgent, synthOf, synthStatus, type MagiConfig, type MagusId } from './magiForm'
import { Btn, Field, Page, Panel, SelectField, Status, Toggle } from './ui'

/** The roles are looked up at render time (they follow the language). */
const magiList = (): { id: MagusId; name: string; role: string }[] => [
  { id: 'melchior', name: 'MELCHIOR • 1', role: t('settings.magi.roleMelchior') },
  { id: 'balthasar', name: 'BALTHASAR • 2', role: t('settings.magi.roleBalthasar') },
  { id: 'casper', name: 'CASPER • 3', role: t('settings.magi.roleCasper') },
]

export function MagiPage() {
  const [active, setActive] = useState<MagusId>('melchior')
  const [view, setView] = useState<MagiConfigView | null>(null)
  const [agents, setAgents] = useState<ApiAgent[]>([])
  const [saved, setSaved] = useState<MagiConfig | null>(null)
  const [edited, setEdited] = useState<MagiConfig | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [errors, setErrors] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [perms, setPerms] = useState({ read: true, write: true, tests: true, network: false, connWrite: false })
  const autoListed = useRef(new Set<string>())

  const load = async () => {
    try {
      const [v, list] = await Promise.all([loadMagiConfig(), listAgents()])
      const cfg: MagiConfig = { general: v.general, magi: v.magi, synthesizer: v.synthesizer ?? null }
      setAgents(list)
      setView(v)
      setSaved(cfg)
      setEdited(cfg)
      setLoadError(null)
      // A changed key or version: MAGI lists the models itself, then the model menus are read again. A failure shows on the Agents page.
      const stale = staleModels(list, autoListed.current)
      if (stale.length)
        void Promise.allSettled(stale.map((id) => refreshModels(id)))
          .then(() => listAgents())
          .then(setAgents, () => {})
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e))
    }
  }
  useEffect(() => {
    void load()
  }, [])

  if (!view || !saved || !edited) {
    return (
      <Page title={t('settings.magi.title')}>
        <p className="sfield-hint">{loadError ? t('settings.magi.loadError', { error: loadError }) : t('settings.loading')}</p>
      </Page>
    )
  }

  const MAGI = magiList()
  const m = MAGI.find((x) => x.id === active)!
  const c = edited.magi[active]
  // A save error is about what was sent: any edit makes it stale (E2).
  const change = (next: MagiConfig) => {
    setErrors([])
    setEdited(next)
  }
  const edit = (patch: Partial<typeof c>) => change({ ...edited, magi: { ...edited.magi, [active]: { ...c, ...patch } } })
  const isDirty = dirty(saved, edited)

  const save = async () => {
    setBusy(true)
    setErrors([])
    try {
      await saveMagiConfig(edited)
      await load()
    } catch (e) {
      setErrors(e instanceof SaveErrors ? e.errors : [e instanceof Error ? e.message : String(e)])
    } finally {
      setBusy(false)
    }
  }
  const saveBtn = <Btn primary onClick={busy || !isDirty ? undefined : save}>{busy ? t('settings.saving') : t('settings.save')}</Btn>
  const ignored = view.ignored[active]?.[c.agent] ?? []
  const current = agents.find((a) => a.id === c.agent)
  const nameOf = (id: string) => agents.find((a) => a.id === id)?.name ?? id
  // Every agent of Settings > Agents; one that cannot start here is greyed out with the server's reason. The saved one is always listed.
  const agentIds = agents.some((a) => a.id === c.agent) ? agents.map((a) => a.id) : [c.agent, ...agents.map((a) => a.id)]
  const models = modelOptions(current, c.model)
  const format = ADVANCED_FORMAT[c.agent]
  // SYNTHESIZER (spec 2026-12-09-synthesizer-any-agent): any installed agent, default Melchior's; the check says whether it can answer.
  const synth = synthOf(edited)
  const synthIds = agents.some((a) => a.id === synth.agent) ? agents.map((a) => a.id) : [synth.agent, ...agents.map((a) => a.id)]
  const synthModels = modelOptions(agents.find((a) => a.id === synth.agent), synth.model)
  const synthCan = synthStatus(edited, view.agents, nameOf)

  return (
    <Page title={t('settings.magi.title')} lead={t('settings.magi.lead')}>
      <div className="tabs" role="tablist" aria-label={t('settings.magi.magusAria')}>
        {MAGI.map((x) => (
          <button key={x.id} role="tab" className="tab" aria-selected={x.id === active} onClick={() => setActive(x.id)}>
            {x.name}
          </button>
        ))}
      </div>

      {storedErrors(view).length > 0 && (
        <div className="magi-errors" role="alert">
          <p>{t('settings.magi.storedErrors')}</p>
          {storedErrors(view).map((e) => (
            <p key={e}>{e}</p>
          ))}
        </div>
      )}
      {errors.length > 0 && (
        <div className="magi-errors" role="alert">
          {errors.map((e) => (
            <p key={e}>{e}</p>
          ))}
        </div>
      )}

      <Panel title={m.name} status={<Status level={isDirty ? 'warn' : 'ok'}>{isDirty ? t('settings.magi.unsaved') : t('settings.magi.saved')}</Status>} actions={saveBtn}>
        <div className="sgrid">
          <Field label={t('settings.magi.role')}>
            <input value={m.role} readOnly />
          </Field>
          <SelectField
            key={`p-${active}-${c.agent}`}
            label={t('settings.agent')}
            defaultValue={c.agent}
            onChange={(v) => change(switchAgent(edited, active, v, agents.find((a) => a.id === v)?.models ?? null))}
            options={agentIds.map((k) => {
              const a = view.agents[k] ?? { available: false, why: t('settings.unavailable') }
              return { value: k, label: a.available ? nameOf(k) : t('settings.magi.agentUnavailable', { name: nameOf(k), why: a.why ?? t('settings.unavailable') }), disabled: !a.available }
            })}
          />
          {models ? (
            <SelectField
              key={`m-${active}-${c.agent}-${c.model}`}
              label={t('settings.model')}
              defaultValue={c.model}
              onChange={(v) => edit({ model: v })}
              options={models.map((x) => ({ value: x, label: x }))}
            />
          ) : (
            <Field label={t('settings.model')} hint={t('settings.agentNoModels')}>
              <input value={c.model} placeholder={t('settings.default')} autoComplete="off" onChange={(e) => edit({ model: e.target.value })} />
            </Field>
          )}
          <Field label={t('settings.magi.budget')} hint={t('settings.magi.budgetHint')}>
            <input key={`b-${m.id}`} type="number" defaultValue={5} min={0} step={0.5} />
          </Field>
          <Field label={t('settings.magi.compact')} hint={t('settings.magi.compactHint')}>
            <input key={`c-${m.id}`} type="number" defaultValue={80} min={10} max={95} />
          </Field>
          <Field label={t('settings.magi.maxFix')}>
            <input key={`i-${m.id}`} type="number" defaultValue={3} min={1} max={10} />
          </Field>
        </div>
        <Field label={t('settings.magi.roleInstr')} hint={t('settings.magi.roleInstrHint')}>
          <textarea value={c.role} onChange={(e) => edit({ role: e.target.value })} />
        </Field>

        {format && (
          <details className="magi-adv" open>
            <summary>{t('settings.magi.advanced', { agent: nameOf(c.agent), format })}</summary>
            <Field label={t('settings.magi.agentSettings', { agent: c.agent, format })} hint={t('settings.magi.agentSettingsHint')}>
              <textarea
                className="magi-code"
                spellCheck={false}
                value={c.advanced[c.agent] ?? ''}
                onChange={(e) => edit({ advanced: { ...c.advanced, [c.agent]: e.target.value } })}
              />
            </Field>
            {ignored.length > 0 && (
              <div className="magi-ignored">
                <span className="sfield-label">{t('settings.magi.ignoredKeys')}</span>
                <ul>
                  {ignored.map((k) => (
                    <li key={k}>
                      <code>{k}</code>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <span className="sfield-label">{t('settings.magi.locked')}</span>
            <pre className="magi-locked" aria-label={t('settings.magi.lockedAria')}>{view.locked[c.agent] ?? ''}</pre>
          </details>
        )}
      </Panel>

      <Panel title={t('settings.magi.generalRulesTitle')} actions={saveBtn}>
        <Field label={t('settings.magi.generalRules')} hint={t('settings.magi.generalRulesHint')}>
          <textarea className="magi-code" value={edited.general} onChange={(e) => change({ ...edited, general: e.target.value })} />
        </Field>
      </Panel>

      <Panel title={t('settings.magi.permissions')} accent="orange">
        <div className="toggles">
          <Toggle label={t('settings.magi.permRead')} checked={perms.read} onChange={(v) => setPerms({ ...perms, read: v })} />
          <Toggle label={t('settings.magi.permWrite')} checked={perms.write} onChange={(v) => setPerms({ ...perms, write: v })} />
          <Toggle label={t('settings.magi.permTests')} checked={perms.tests} onChange={(v) => setPerms({ ...perms, tests: v })} />
          <Toggle label={t('settings.magi.permNetwork')} checked={perms.network} onChange={(v) => setPerms({ ...perms, network: v })} />
          <Toggle label={t('settings.magi.permConnWrite')} checked={perms.connWrite} onChange={(v) => setPerms({ ...perms, connWrite: v })} />
          <Toggle label={t('settings.magi.permPush')} checked={false} locked={t('settings.magi.alwaysApproval')} />
        </div>
      </Panel>

      {/* Ticket 08 addendum (user, 2026-11-12): the Synthesizer answers as MAGI, so its agent and model are set here, next to the Magi's. */}
      <Panel title={t('settings.magi.synthTitle')} status={<Status level={synthCan.ok ? 'ok' : 'err'}>{synthCan.ok ? t('settings.magi.ready') : t('settings.magi.cannotAnswer')}</Status>} actions={saveBtn}>
        <p className="sfield-hint">{t('settings.magi.synthIntro')}</p>
        <div className="sgrid">
          <SelectField
            key={`sa-${synth.agent}-${synth.saved}`}
            label={t('settings.agent')}
            hint={synth.saved ? undefined : t('settings.magi.synthDefault', { name: nameOf(synth.agent) })}
            defaultValue={synth.agent}
            onChange={(v) => change(switchSynthAgent(edited, v, agents.find((a) => a.id === v)?.models ?? null))}
            options={synthIds.map((k) => {
              const a = view.agents[k] ?? { available: false, why: t('settings.unavailable') }
              return { value: k, label: a.available ? nameOf(k) : t('settings.magi.agentUnavailable', { name: nameOf(k), why: a.why ?? t('settings.unavailable') }), disabled: !a.available && k !== synth.agent }
            })}
          />
          {synthModels ? (
            <SelectField
              key={`sm-${synth.agent}-${synth.model}`}
              label={t('settings.model')}
              defaultValue={synth.model}
              onChange={(v) => change({ ...edited, synthesizer: { agent: synth.agent, model: v } })}
              options={synthModels.map((x) => ({ value: x, label: x }))}
            />
          ) : (
            <Field label={t('settings.model')} hint={t('settings.agentNoModels')}>
              <input value={synth.model} placeholder={t('settings.default')} autoComplete="off" onChange={(e) => change({ ...edited, synthesizer: { agent: synth.agent, model: e.target.value } })} />
            </Field>
          )}
        </div>
        {!synthCan.ok && (
          <p className="sfield-hint" role="alert">
            {t('settings.magi.synthCannot', { text: synthCan.text })}
          </p>
        )}
      </Panel>
    </Page>
  )
}
