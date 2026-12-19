// Settings > Profile (spec 2026-12-18-profile-and-info): the display name, the password change, and what the login stores
// (GET /api/login/session, server/src/auth.ts) with Sign out. MAGI has one user; the name is not used to sign in.
import { useEffect, useState } from 'react'
import { getLanguage, isLanguage, LANGUAGE_NAMES, LANGUAGES, t } from '../i18n/index.ts'
import { NAME_EVENT } from '../shell/AppShell'
import { signOut } from '../shell/authApi'
import { changePassword, getSession, saveLanguage, sessionRows, setDisplayName, type SessionInfo } from './profileApi'
import { Btn, Field, KV, Page, Panel, SelectField, Status } from './ui'

export function ProfilePage() {
  const [session, setSession] = useState<{ session: SessionInfo } | { error: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [langNote, setLangNote] = useState<string | null>(null)
  // Bumped when a save is refused, so the select shows the language that is really in use again.
  const [langKey, setLangKey] = useState(0)
  const [nameNote, setNameNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [pw, setPw] = useState({ current: '', next: '', again: '' })
  const [pwNote, setPwNote] = useState<{ ok: boolean; text: string } | null>(null)
  const read = () => getSession().then((x) => (setSession(x), x))
  useEffect(() => {
    let off = false
    void getSession().then((x) => {
      if (off) return
      setSession(x)
      if ('session' in x) setName(x.session.displayName)
    })
    return () => {
      off = true
    }
  }, [])
  const saveName = async () => {
    setBusy(true)
    setNameNote(null)
    const why = await setDisplayName(name)
    setBusy(false)
    if (why) return setNameNote({ ok: false, text: t('profile.notSaved', { why }) })
    setNameNote({ ok: true, text: t('profile.saved') })
    window.dispatchEvent(new CustomEvent(NAME_EVENT, { detail: name.trim() }))
  }
  const savePassword = async () => {
    setBusy(true)
    setPwNote(null)
    const why = await changePassword(pw.current, pw.next, pw.again)
    setBusy(false)
    if (why) return setPwNote({ ok: false, text: t('profile.notChanged', { why }) })
    setPw({ current: '', next: '', again: '' })
    setPwNote({ ok: true, text: t('profile.changed') })
    void read()
  }
  // POST /api/logout, then the login page (App shows it once the auth state changes).
  const out = async () => {
    setBusy(true)
    setError(null)
    const why = await signOut()
    setBusy(false)
    if (why) setError(t('profile.notSignedOut', { why }))
  }
  // The language applies at once (saveLanguage sets it once the server has it); a refusal is said and the select goes back.
  const pickLanguage = async (v: string) => {
    if (!isLanguage(v)) return
    setLangNote(null)
    const why = await saveLanguage(v)
    if (why) {
      setLangNote(t('profile.notSaved', { why }))
      setLangKey((k) => k + 1)
    }
  }
  const note = (n: { ok: boolean; text: string } | null) => n && <p role={n.ok ? 'status' : 'alert'}>{n.ok ? <Status level="ok">{n.text}</Status> : n.text}</p>
  return (
    <Page title={t('shell.nav.profile')}>
      <Panel title={t('profile.panel.you')} accent="orange">
        <Field label={t('profile.displayName')} hint={t('profile.displayNameHint')}>
          <input value={name} maxLength={40} placeholder="magi" autoComplete="nickname" onChange={(e) => setName(e.target.value)} />
        </Field>
        <div className="panel-actions">
          <Btn primary disabled={busy} onClick={() => void saveName()}>
            {t('common.save')}
          </Btn>
        </div>
        {note(nameNote)}
        <SelectField
          key={langKey}
          label={t('profile.language')}
          hint={t('profile.languageHint')}
          options={LANGUAGES.map((l) => ({ value: l, label: LANGUAGE_NAMES[l] }))}
          defaultValue={getLanguage()}
          onChange={(v) => void pickLanguage(v)}
        />
        {langNote && <p role="alert">{langNote}</p>}
      </Panel>
      <Panel title={t('profile.panel.password')} accent="cyan">
        <Field label={t('profile.currentPassword')}>
          <input type="password" value={pw.current} autoComplete="current-password" onChange={(e) => setPw({ ...pw, current: e.target.value })} />
        </Field>
        <Field label={t('profile.newPassword')} hint={t('shell.login.minChars', { min: 12 })}>
          <input type="password" value={pw.next} autoComplete="new-password" onChange={(e) => setPw({ ...pw, next: e.target.value })} />
        </Field>
        <Field label={t('profile.newPasswordAgain')}>
          <input type="password" value={pw.again} autoComplete="new-password" onChange={(e) => setPw({ ...pw, again: e.target.value })} />
        </Field>
        <div className="panel-actions">
          <Btn primary disabled={busy || !pw.current || !pw.next} onClick={() => void savePassword()}>
            {t('profile.changePassword')}
          </Btn>
        </div>
        {note(pwNote)}
      </Panel>
      <Panel title={t('profile.panel.security')} accent="grey">
        {session && 'session' in session && <KV rows={sessionRows(session.session)} />}
        {session && 'error' in session && <Status level="err">{t('profile.sessionNotRead', { error: session.error })}</Status>}
        <div className="panel-actions">
          <Btn danger disabled={busy} onClick={() => void out()}>
            {t('profile.signOut')}
          </Btn>
        </div>
        {error && <p role="alert">{error}</p>}
      </Panel>
    </Page>
  )
}
