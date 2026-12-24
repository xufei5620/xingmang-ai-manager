import * as React from 'react'
import type {
  AccountLoginResult,
  AccountSessionState,
  AccountSiteId,
  AccountStatus,
  LegalDocumentKind,
  PlatformCapabilities,
  XingmangApi,
} from '../../../../electron/ipc-contract'
import { normalizeEmailVerificationCode } from '../../../../electron/email-verification-code'
import { packageAccountCopy } from '../../../../src/renderer-v2/features/auth/package-accounts'
import {
  accountSources,
  isEmail,
  isTwoFactorChallenge,
  isTwoFactorExpired,
  normalizeEmail,
  normalizeLoginAccount,
  parseInviteCode,
  parseTwoFactorCode,
  usernameFromEmail,
  type RegistrationDraft,
} from '../../../../src/renderer-v2/features/auth/state'
import { useCooldown } from '../../../../src/renderer-v2/features/auth/useCooldown'
import { useLatestRequest } from '../../../../src/renderer-v2/latest-request'
import { WelcomeScreen } from '../welcome'
import { Legal } from './Legal'
import { checkedSession, failureMessage, registrationAvailable, registrationErrors, type FormErrors, type Operation } from './model'
import './login.css'

export type LoginApi = Pick<XingmangApi,
  'getAccountStatus' | 'getAccountSession' | 'getLegalDocument' | 'loginAccount' |
  'submitTwoFactorCode' | 'registerAccount' | 'sendVerificationCode'>

interface LoginPanelProps {
  api: LoginApi
  onAuthenticated: (session: AccountSessionState) => void
  capabilities: PlatformCapabilities
}

type Mode = 'login' | 'register' | 'totp' | 'backup'
type FieldName = Exclude<keyof RegistrationDraft, 'agreed'>

const emptyDraft: RegistrationDraft = {
  username: '', password: '', code: '', email: '', invite: '', agreed: false,
}

export function LoginPanel({ api, onAuthenticated, capabilities }: LoginPanelProps) {
  const site = packageAccountCopy(capabilities.packageSite).accountSite
  const cooldown = useCooldown()
  return <section className="xm-login" aria-label="账号登录" data-platform={capabilities.platform}>
    <AccountForm key={site} api={api} site={site} cooldown={cooldown} onAuthenticated={onAuthenticated} />
  </section>
}

type Entry = 'login' | 'register' | 'terms' | 'privacy'

export function WelcomeLogin({ api, onAuthenticated, capabilities }: LoginPanelProps) {
  const [entry, setEntry] = React.useState<Entry>()
  const cooldown = useCooldown()
  const site = packageAccountCopy(capabilities.packageSite).accountSite
  const close = () => setEntry(undefined)
  const dialog = React.useRef<HTMLDialogElement>(null)
  React.useLayoutEffect(() => {
    const node = dialog.current
    if (!node || !entry) return
    node.showModal()
    return () => node.close()
  }, [entry])
  const document = entry === 'terms' || entry === 'privacy'
  return <>
    <WelcomeScreen packageSite={capabilities.packageSite} onLogin={() => setEntry('login')}
      onRegister={() => setEntry('register')} onLegal={setEntry} />
    {entry && <dialog ref={dialog} className="xm-entry-dialog"
      aria-label={document ? (entry === 'terms' ? '用户协议' : '隐私政策') : '星芒账号'}
      onCancel={(event) => {
        event.preventDefault()
        if (document) close()
      }}>
      <div className="xm-login" data-platform={capabilities.platform}>
        {document ? <div className="xm-login-body">
          <Legal api={api} kind={entry === 'terms' ? 'user-agreement' : 'privacy-policy'} onBack={close} />
        </div> : <AccountForm key={site} api={api} site={site} cooldown={cooldown} onAuthenticated={onAuthenticated}
          initialMode={entry} onDismiss={close} />}
      </div>
    </dialog>}
  </>
}

function AccountForm({ api, site, cooldown, onAuthenticated, initialMode, onDismiss }: {
  initialMode?: 'login' | 'register'
  onDismiss?: () => void
  api: LoginApi
  site: AccountSiteId
  cooldown: ReturnType<typeof useCooldown>
  onAuthenticated: LoginPanelProps['onAuthenticated']
}) {
  const [mode, setMode] = React.useState<Mode>(initialMode ?? 'login')
  const [legal, setLegal] = React.useState<LegalDocumentKind | null>(null)
  const [status, setStatus] = React.useState<AccountStatus | null>(null)
  const [statusFailed, setStatusFailed] = React.useState(false)
  const [retry, setRetry] = React.useState(0)
  const [draft, setDraft] = React.useState(emptyDraft)
  const [errors, setErrors] = React.useState<FormErrors>({})
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [busy, setBusy] = React.useState<Operation | null>(null)
  const [codeSent, setCodeSent] = React.useState(false)
  const usernameEdited = React.useRef(false)
  const locked = React.useRef(false)
  const latest = useLatestRequest()
  const id = React.useId()
  const historical = site === 'solov-api'
  const registering = mode === 'register'
  const challenge = mode === 'totp' || mode === 'backup'
  const canRegister = registrationAvailable(site, status)
  const source = accountSources[site]
  const requiresBrowser = status?.turnstileCheckEnabled === true

  React.useEffect(() => {
    let current = true
    setStatus(null)
    setStatusFailed(false)
    async function refresh() {
      try {
        const value = await api.getAccountStatus(site)
        if (current) setStatus(value)
      } catch {
        if (current) setStatusFailed(true)
      }
    }
    void refresh()
    return () => { current = false }
  }, [site, api, retry])

  function clearMessages() {
    setError('')
    setNotice('')
    setErrors({})
  }

  function changeMode(next: Mode) {
    if (locked.current) return
    latest.invalidate()
    clearMessages()
    setMode(next)
    usernameEdited.current = false
    setCodeSent(false)
    setDraft(challenge ? { ...emptyDraft, username: draft.username, agreed: draft.agreed } : emptyDraft)
  }

  function update(name: FieldName, value: string) {
    setNotice('')
    setError('')
    setErrors((prev) => ({ ...prev, [name]: undefined }))
    if (name === 'username') usernameEdited.current = true
    if (name === 'email') {
      setCodeSent(false)
      setDraft((prev) => ({
        ...prev, email: value, code: '',
        username: usernameEdited.current ? prev.username : usernameFromEmail(normalizeEmail(value)),
      }))
    } else {
      setDraft((prev) => ({ ...prev, [name]: value }))
    }
  }

  async function finish(result: AccountLoginResult, current: () => boolean) {
    setDraft((prev) => ({ ...emptyDraft, username: prev.username, agreed: prev.agreed }))
    const session = await checkedSession(api, result, site)
    if (!current()) return
    if (!session) {
      setMode('login')
      setError('无法确认当前登录状态，请重新登录。')
      return
    }
    setDraft(emptyDraft)
    onAuthenticated(session)
  }

  async function run(action: Operation, work: (current: () => boolean) => Promise<void>) {
    if (locked.current) return
    locked.current = true
    const current = latest.begin()
    clearMessages()
    setBusy(action)
    try {
      await work(current)
    } catch (reason) {
      if (current()) setError(failureMessage(reason, action, site))
    } finally {
      if (current()) {
        locked.current = false
        setBusy(null)
      }
    }
  }

  function sendCode() {
    if (locked.current || !registering || !canRegister || !status?.emailVerificationEnabled || cooldown.seconds) return
    const email = normalizeEmail(draft.email)
    if (!isEmail(email)) {
      setErrors({ email: '请输入有效的邮箱地址。' })
      return
    }
    void run('发送验证码', async (current) => {
      await api.sendVerificationCode(email)
      if (!current()) return
      setDraft((prev) => ({ ...prev, email, code: '' }))
      cooldown.start()
      setCodeSent(true)
      setNotice('验证码已发送，请查收邮件。')
    })
  }

  async function login(current: () => boolean) {
    const username = registering ? draft.username.trim() : normalizeLoginAccount(draft.username)
    let result: AccountLoginResult
    try {
      result = await api.loginAccount({ siteId: site, username, password: draft.password })
    } catch (reason) {
      if (!current()) return
      if (!historical && isTwoFactorChallenge(reason)) {
        setDraft({ ...emptyDraft, username, agreed: draft.agreed })
        setMode('totp')
        return
      }
      if (registering) setNotice('账号已创建，请重新输入密码登录。')
      setError(failureMessage(reason, '登录', site))
      return
    }
    if (current()) await finish(result, current)
  }

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (locked.current || legal) return
    clearMessages()
    if (challenge) {
      const parsed = parseTwoFactorCode(draft.code, mode === 'backup')
      if (!parsed.ok) {
        setErrors({ code: parsed.error })
        return
      }
      void run('两步验证', async (current) => {
        let result: AccountLoginResult
        try {
          result = await api.submitTwoFactorCode(parsed.code)
        } catch (reason) {
          if (!current()) return
          setDraft((prev) => ({ ...prev, code: '' }))
          if (isTwoFactorExpired(reason)) {
            setMode('login')
            setError('验证已超时，请重新输入密码登录。')
            return
          }
          throw reason
        }
        if (current()) await finish(result, current)
      })
      return
    }

    if (requiresBrowser) return
    if (registering) {
      if (!canRegister || !status) return
      const email = normalizeEmail(draft.email)
      const code = status.emailVerificationEnabled ? normalizeEmailVerificationCode(draft.code) : ''
      const validation = registrationErrors({ ...draft, email, code }, status.emailVerificationEnabled, codeSent)
      if (Object.keys(validation).length) {
        setErrors(validation)
        return
      }
      void run('注册', async (current) => {
        const username = draft.username.trim()
        await api.registerAccount({
          username, email, password: draft.password,
          verificationCode: code,
          affCode: parseInviteCode(draft.invite) || undefined,
        })
        if (!current()) return
        // The account already exists, so any retry must now be a login.
        setMode('login')
        setDraft({ ...emptyDraft, username, agreed: draft.agreed })
        setBusy('登录')
        await login(current)
      })
      return
    }

    const validation: FormErrors = {}
    if (!draft.username.trim()) validation.username = historical ? '请输入注册邮箱。' : '请输入用户名或邮箱。'
    else if (historical && !isEmail(normalizeLoginAccount(draft.username))) validation.username = '历史账号请使用注册邮箱登录。'
    if (!draft.password) validation.password = '请输入密码。'
    if (!draft.agreed) validation.agreed = '请先同意用户协议和隐私政策。'
    if (Object.keys(validation).length) {
      setErrors(validation)
      return
    }
    void run('登录', login)
  }

  function field(name: FieldName, label: string, testId: string, placeholder: string, options: {
    maxLength?: number
    type?: 'email' | 'password' | 'text'
    inputMode?: 'numeric' | 'email'
    autoFocus?: boolean
    addon?: React.ReactNode
  } = {}) {
    const fieldId = id + name
    return <div className="xm-login-field">
      <label htmlFor={fieldId}>{label}</label>
      <div className="xm-login-input-row">
        <input id={fieldId} data-testid={testId} type={options.type ?? 'text'} placeholder={placeholder}
          key={testId} autoFocus={options.autoFocus} maxLength={options.maxLength} inputMode={options.inputMode}
          autoComplete={name === 'code' && mode !== 'backup' ? 'one-time-code' : 'off'}
          autoCapitalize="none" spellCheck={false} aria-invalid={Boolean(errors[name])}
          aria-describedby={errors[name] ? fieldId + '-error' : undefined}
          value={draft[name]} onChange={(e) => update(name, e.target.value)} />
        {options.addon}
      </div>
      {errors[name] && <p className="xm-login-error" role="alert" id={fieldId + '-error'}>{errors[name]}</p>}
    </div>
  }

  function back() {
    if (locked.current) return
    if (legal) setLegal(null)
    else if (mode !== 'login') changeMode('login')
    else onDismiss?.()
  }

  const backup = mode === 'backup'
  const title = challenge ? '两步验证' : registering ? '注册星芒账号' : `登录${source.label}`
  return <div className="xm-login-body" onKeyDown={(event) => {
    if (event.key === 'Escape' && !event.nativeEvent.isComposing && (legal || mode !== 'login' || onDismiss)) {
      event.preventDefault()
      event.stopPropagation()
      back()
    }
  }}>
    {legal ? <Legal api={api} kind={legal} onBack={back} /> :
      <form aria-label={title} autoComplete="off" noValidate onSubmit={submit} aria-busy={Boolean(busy)}
        data-testid={registering ? 'register-dialog' : 'login-dialog'}>
        <fieldset disabled={Boolean(busy)}>
          <div className="xm-login-heading">
            <h2>{title}</h2>
            {mode === 'login' && onDismiss && <button className="xm-login-link" type="button"
              data-testid="login-welcome" onClick={back}>返回首页</button>}
            {(challenge || registering) && <button className="xm-login-link" type="button" onClick={back}
              data-testid={challenge ? 'login-2fa-back' : 'register-login'}>返回登录</button>}
          </div>
          {mode === 'login' && <>
            {field('username', historical ? '注册邮箱' : '用户名或邮箱', 'login-account',
              historical ? '输入历史账号的注册邮箱' : '输入用户名或邮箱',
              { autoFocus: true, maxLength: 128, inputMode: historical ? 'email' : undefined })}
            {field('password', '密码', 'login-password', '输入登录密码', { type: 'password', maxLength: 256 })}
          </>}
          {challenge && <>
            <p className="xm-login-note">{backup ? '输入一个尚未使用的备用码。' : '输入验证器中星芒账号对应的 6 位数字。'}</p>
            {field('code', backup ? '备用码' : '动态验证码', 'login-2fa-code', backup ? '输入备用码' : '6 位数字',
              { autoFocus: true, inputMode: backup ? undefined : 'numeric', maxLength: 64 })}
          </>}
          {registering && <>
            {field('email', '邮箱', 'register-email', '输入常用邮箱', {
              type: 'email', maxLength: 254, autoFocus: true,
              addon: status?.emailVerificationEnabled && <button type="button" className="xm-login-send"
                disabled={!canRegister || Boolean(cooldown.seconds)} onClick={sendCode} data-testid="register-send-code">
                {cooldown.seconds ? `${cooldown.seconds} 秒后重发` : busy === '发送验证码' ? '发送中…' : '获取验证码'}
              </button>,
            })}
            <div className="xm-login-pair">
              {status?.emailVerificationEnabled && field('code', '邮箱验证码', 'register-code', '输入邮件中的验证码', { maxLength: 32 })}
              {field('username', '用户名', 'register-user', '最多 20 位', { maxLength: 40 })}
            </div>
            {field('password', '密码', 'register-password', '8 至 20 位', { type: 'password', maxLength: 20 })}
            {field('invite', '邀请码（选填）', 'register-invite', '邀请码或邀请链接', { maxLength: 2048 })}
          </>}
          {!challenge && <div>
            <div className="xm-login-agreement">
              <label>
                <input type="checkbox" data-testid="auth-agree" checked={draft.agreed} aria-invalid={Boolean(errors.agreed)}
                  onChange={(event) => {
                    setDraft({ ...draft, agreed: event.target.checked })
                    setErrors({ ...errors, agreed: undefined })
                  }} />
                我已阅读并同意
              </label>
              <button type="button" className="xm-login-link" data-testid="auth-terms"
                onClick={() => setLegal('user-agreement')}>《用户协议》</button>和
              <button type="button" className="xm-login-link" data-testid="auth-privacy"
                onClick={() => setLegal('privacy-policy')}>《隐私政策》</button>
            </div>
            {errors.agreed && <p role="alert" className="xm-login-error">{errors.agreed}</p>}
          </div>}
          {!challenge && requiresBrowser && <p role="status" className="xm-login-notice">
            该站点要求人机验证，客户端暂不支持。请在浏览器访问 {source.website}。
          </p>}
          {error && <p className="xm-login-error" role="alert">{error}</p>}
          {notice && <p className="xm-login-notice" role="status">{notice}</p>}
          <button className="xm-login-primary" type="submit"
            data-testid={challenge ? 'login-2fa-submit' : registering ? 'register-submit' : 'login-submit'}
            disabled={Boolean(!challenge && (requiresBrowser || (registering && !canRegister)))}>
            {busy && busy !== '发送验证码' ? busy === '注册' ? '正在注册…' : '正在登录…' : registering ? '注册并登录' : '登录'}
          </button>
          {challenge && <button type="button" className="xm-login-link" onClick={() => changeMode(backup ? 'totp' : 'backup')}
            data-testid="login-2fa-switch">{backup ? '使用验证器登录' : '使用备用码登录'}</button>}
          {!challenge && !historical && !requiresBrowser && <div className="xm-login-footer">
            {statusFailed ? <span role="status">无法读取注册设置。
              <button type="button" className="xm-login-link" onClick={() => setRetry((n) => n + 1)}>重新读取</button>
            </span> : !status ? <span role="status">正在读取注册设置…</span>
              : !canRegister ? <span>暂未开放账号注册</span>
                : !registering && <span>还没有账号？
                  <button type="button" className="xm-login-link" data-testid="login-register" onClick={() => changeMode('register')}>注册新账号</button>
                </span>}
          </div>}
        </fieldset>
      </form>}
  </div>
}
