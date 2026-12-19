// Settings > Info (spec 2026-12-18-profile-and-info): what MAGI is, the Magi as configured now (GET /api/magi/config), the facts the
// server answers (GET /api/info), and the disclaimer. The version is web/package.json's, set at build time (__MAGI_VERSION__ in vite.config.ts).
import { useEffect, useState } from 'react'
import { t } from '../i18n/index.ts'
import { tx } from '../i18n/rich.tsx'
import { LOGO } from '../shell/AppShell'
import { getInfo, infoRows, magiRows, type Info } from './infoApi'
import { loadMagiConfig, type MagiConfigView } from './magiApi'
import { KV, Page, Panel, Status } from './ui'

export function InfoPage() {
  const [r, setR] = useState<{ info: Info } | { error: string } | null>(null)
  const [cfg, setCfg] = useState<MagiConfigView | { error: string } | null>(null)
  useEffect(() => {
    let off = false
    void getInfo().then((x) => !off && setR(x))
    loadMagiConfig().then(
      (c) => !off && setCfg(c),
      (e: unknown) => !off && setCfg({ error: e instanceof Error ? e.message : String(e) }),
    )
    return () => {
      off = true
    }
  }, [])
  const build = import.meta.env.DEV ? t('settings.info.development') : t('settings.info.production')
  return (
    <Page title={t('settings.info.title')}>
      <Panel title="MAGI" wordmark accent="orange">
        <div className="info-hero">
          <img className="info-logo" src={LOGO} alt={t('settings.info.logoAlt')} />
          <div className="info-story">
            <p className="info-tag wordmark">{t('settings.info.tagline')}</p>
            <p>{t('settings.info.story1')}</p>
            <p>{t('settings.info.story2')}</p>
            <p>{t('settings.info.story3')}</p>
            <p className="info-motto">{t('settings.info.motto')}</p>
          </div>
        </div>
      </Panel>
      <Panel title={t('settings.info.magiNow')} accent="cyan" status={cfg && 'error' in cfg ? <Status level="err">{t('settings.info.notRead')}</Status> : undefined}>
        {cfg === null && <KV rows={[['Magi', t('settings.info.asking')]]} />}
        {cfg && 'error' in cfg && <p role="alert">{t('settings.info.cfgNotRead', { error: cfg.error })}</p>}
        {cfg && !('error' in cfg) && <KV rows={magiRows({ ...cfg, synthesizer: cfg.synthesizer ?? null })} />}
      </Panel>
      <Panel title={t('settings.info.system')} accent="grey" status={r && 'error' in r ? <Status level="err">{t('settings.info.noAnswer')}</Status> : undefined}>
        {r === null ? <KV rows={[[t('settings.version'), __MAGI_VERSION__], [t('settings.server'), t('settings.info.asking')], [t('settings.info.webBuild'), build]]} /> : <KV rows={infoRows(r, build, __MAGI_VERSION__)} />}
      </Panel>
      <Panel title={t('settings.info.disclaimerTitle')} accent="grey">
        <p className="info-disclaimer">
          {tx('settings.info.disclaimer', { series: <i>Neon Genesis Evangelion</i> })}
        </p>
      </Panel>
    </Page>
  )
}
