// "Choose your password" (spec 2026-12-19-initial-password): the only page after signing in with the password from MAGI_INITIAL_PASSWORD,
// until it is changed. The same change as Profile's (current, new, new again); the server refuses every other call meanwhile.
import { useState } from 'react'
import { t } from '../i18n/index.ts'
import { choosePassword } from '../settings/profileApi'
import { signOut } from './authApi'
import './login.css'

export function ChoosePasswordPage() {
  const [pw, setPw] = useState({ current: '', next: '', again: '' })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async () => {
    setBusy(true)
    setError(null)
    const why = await choosePassword(pw.current, pw.next, pw.again)
    setBusy(false)
    if (why) setError(t('profile.notChanged', { why }))
  }
  const field = (key: keyof typeof pw, label: string, autoComplete: string) => (
    <span className="lg-pw">
      <input type="password" aria-label={label} placeholder={label} value={pw[key]} autoComplete={autoComplete} disabled={busy} onChange={(e) => setPw({ ...pw, [key]: e.target.value })} />
    </span>
  )

  return (
    <div className="lg-root">
      <main className="lg-a">
        <section className="lg-a-card" aria-label={t('shell.choose.title')}>
          <h1 className="wordmark">
            <img className="lg-logo" src="/brand/magi-logo-480.png" alt="MAGI" />
          </h1>
          <p className="lg-a-sub">{t('shell.choose.title')}</p>
          <p className="lg-note">{t('shell.choose.intro')}</p>
          <form
            className="lg-form"
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <input className="lg-sr" type="text" name="username" autoComplete="username" value="magi" readOnly tabIndex={-1} aria-hidden />
            {field('current', t('profile.currentPassword'), 'current-password')}
            {field('next', t('profile.newPassword'), 'new-password')}
            {field('again', t('profile.newPasswordAgain'), 'new-password')}
            <button className="lg-btn" disabled={busy || !pw.current || !pw.next}>
              {t('shell.choose.submit')}
            </button>
            {error && (
              <p className="lg-err" role="alert">
                {error}
              </p>
            )}
          </form>
          <p className="lg-note">{t('shell.choose.note')}</p>
          <button className="lg-btn" type="button" disabled={busy} onClick={() => void signOut()}>
            {t('profile.signOut')}
          </button>
        </section>
      </main>
    </div>
  )
}
