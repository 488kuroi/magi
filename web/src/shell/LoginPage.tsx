// The API login page (server/src/auth.ts): the first start sets the password, later starts sign in. Shown outside the app shell.
import { useState } from 'react'
import { t } from '../i18n/index.ts'
import { tx } from '../i18n/rich.tsx'
import { MIN_PASSWORD, refreshAuth, setupNeedsToken, setupPassword, signIn } from './authApi'
import './login.css'

/** Lets browser password managers file the password under one fixed account name. */
const Username = () => <input className="lg-sr" type="text" name="username" autoComplete="username" value="magi" readOnly tabIndex={-1} aria-hidden />

function Pw({ label, value, onChange, isNew, disabled }: { label: string; value: string; onChange: (v: string) => void; isNew: boolean; disabled: boolean }) {
  const [show, setShow] = useState(false)
  return (
    <span className="lg-pw">
      <input
        type={show ? 'text' : 'password'}
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete={isNew ? 'new-password' : 'current-password'}
        disabled={disabled}
      />
      <button type="button" className="lg-eye" onClick={() => setShow((s) => !s)} aria-label={show ? t('shell.login.hide') : t('shell.login.show')}>
        {show ? t('shell.login.hideWord') : t('shell.login.showWord')}
      </button>
    </span>
  )
}

/** `down`: the server could not be asked whether a password exists; the page offers to ask again. */
export function LoginPage({ setup, down }: { setup: boolean; down?: boolean }) {
  const [pw, setPw] = useState('')
  const [again, setAgain] = useState('')
  const [token, setToken] = useState('')
  // S-53: the first password needs the server's one-time setup token.
  const askToken = setup && setupNeedsToken()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async () => {
    if (setup && pw.length < MIN_PASSWORD) return setError(t('shell.login.minChars', { min: MIN_PASSWORD }))
    if (setup && pw !== again) return setError(t('shell.login.differ'))
    if (askToken && !token.trim()) return setError(t('shell.login.pasteToken'))
    setBusy(true)
    const err = await (setup ? setupPassword(pw, askToken ? token : undefined) : signIn(pw))
    setBusy(false)
    if (err) {
      setError(err)
      if (!setup) setPw('')
    }
  }

  return (
    <div className="lg-root">
      <main className="lg-a">
        <section className="lg-a-card" aria-label={setup ? t('shell.login.setTitle') : t('shell.login.signIn')}>
          <h1 className="wordmark">
            <img className="lg-logo" src="/brand/magi-logo-480.png" alt="MAGI" />
          </h1>
          {down ? (
            <>
              <p className="lg-a-sub">{t('shell.login.unreachable')}</p>
              <button className="lg-btn" onClick={() => void refreshAuth()}>
                {t('shell.login.tryAgain')}
              </button>
            </>
          ) : (
            <>
              <p className="lg-a-sub">{setup ? t('shell.login.firstStart') : t('shell.login.signIn')}</p>
              <form
                className="lg-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  void submit()
                }}
              >
                <Username />
                <Pw label={setup ? t('shell.login.newPassword') : t('shell.login.password')} value={pw} onChange={setPw} isNew={setup} disabled={busy} />
                {setup && <Pw label={t('shell.login.repeat')} value={again} onChange={setAgain} isNew disabled={busy} />}
                {askToken && (
                  <input
                    className="lg-token"
                    type="text"
                    aria-label={t('shell.login.tokenLabel')}
                    placeholder={t('shell.login.tokenLabel')}
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                  />
                )}
                <button className="lg-btn" disabled={busy || !pw}>
                  {setup ? t('shell.login.setPassword') : t('shell.login.signIn')}
                </button>
                {error && (
                  <p className="lg-err" role="alert">
                    {error}
                  </p>
                )}
              </form>
              <p className="lg-note">
                {setup ? `${t('shell.login.minChars', { min: MIN_PASSWORD })} ` : ''}
                {t('shell.login.stays')}
              </p>
              {askToken && (
                <p className="lg-note">
                  {tx('shell.login.tokenNote', {
                    file: <code>setup-token</code>,
                    home: <code>~/.magi</code>,
                    docker: <code>/data</code>,
                  })}
                </p>
              )}
            </>
          )}
        </section>
      </main>
    </div>
  )
}
