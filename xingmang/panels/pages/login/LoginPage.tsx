import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import pinkBirdAvatar from '../../assets/bots/yz_pink_rest.webp'
import { Avatar } from '../../ui/Avatar'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Field, type FieldFeedback } from '../../ui/Field'
import { Icon } from '../../ui/Icon'
import { LoginCodeInput } from './LoginCodeInput'
import { LoginLegalDialog } from './LoginLegalDialog'
import { LoginPals } from './LoginPals'
import {
  createDraftDots,
  defaultLegalDocuments,
  deriveUsernameFromEmail,
  evaluateLocalLoginSubmit,
  extractResetToken,
  isImeComposing,
  isPasswordLengthValid,
  measurePasswordLength,
  normalizeEmailInput,
  resolveEffectiveMode,
  resolveEffectiveStep,
  resolveMailboxLabel,
  suggestEmailTypo,
} from './login-state'
import type {
  LoginActionResult,
  LoginAuthMode,
  LoginErrorAction,
  LoginErrorState,
  LoginFieldId,
  LoginInlineHint,
  LoginLegalDocument,
  LoginPageProps,
  LoginPalMood,
  LoginSavedAccount,
  LoginStep,
} from './types'
import './login.css'

const knownSampleEmails = ['alex@example.com', 'shop@example.com']

function SavedAccountAvatar({ account }: { readonly account: LoginSavedAccount }) {
  if (account.presetBird === 'pink') {
    return (
      <span className="login-bird-avatar pink" aria-hidden="true">
        <img src={pinkBirdAvatar} width={23} height={23} alt="" />
      </span>
    )
  }
  return <Avatar name={account.name} imageUrl={account.avatarUrl} size={30} />
}

function PasswordRule({ value, alert = false }: { readonly value: string; readonly alert?: boolean }) {
  const length = measurePasswordLength(value)
  const valid = isPasswordLengthValid(value)
  const tooLong = length > 20
  return (
    <div
      className={classNames('login-password-rule', valid && 'ok', tooLong && 'no')}
      role={alert ? 'alert' : undefined}
    >
      <Icon name={valid ? 'circle-check' : 'circle'} size={16} />
      {tooLong ? '最多 20 个字符' : '8–20 个字符'}
    </div>
  )
}

export function LoginPage(props: LoginPageProps) {
  const site = props.site ?? 'xingmang'
  const codeLoginEnabled = site === 'xingmang' && Boolean(props.codeLoginEnabled)
  const dark = Boolean(props.dark)
  const initial = props.initialState
  const savedAccounts = props.savedAccounts ?? []
  const legalDocuments = props.legalDocuments ?? defaultLegalDocuments

  const [step, setStep] = useState<LoginStep>(() => resolveEffectiveStep(site, initial?.step ?? 'in'))
  const [mode, setMode] = useState<LoginAuthMode>(() => resolveEffectiveMode(site, codeLoginEnabled, initial?.mode ?? (codeLoginEnabled ? 'code' : 'pwd')))
  const [email, setEmail] = useState(initial?.email ?? '')
  const [password, setPassword] = useState(() => createDraftDots(initial?.step === 'in' ? initial?.previewDraftDots ?? 0 : 0))
  const [newPassword, setNewPassword] = useState(() => createDraftDots(initial?.step === 'lnk' || initial?.step === 'npw' || initial?.step === 'new' ? initial?.previewDraftDots ?? 0 : 0))
  const [savedPassword, setSavedPassword] = useState(Boolean(initial?.savedPassword))
  const [rememberPassword, setRememberPassword] = useState(initial?.rememberPassword ?? true)
  const [showSavedAccounts, setShowSavedAccounts] = useState(Boolean(initial?.showSavedAccounts))
  const [hint, setHint] = useState<LoginInlineHint | null>(initial?.hint ?? null)
  const [error, setError] = useState<LoginErrorState | null>(initial?.error ?? null)
  const [code, setCode] = useState(initial?.code ?? '')
  const [codePurpose, setCodePurpose] = useState<'' | 'fp' | '2fa'>(initial?.codePurpose ?? '')
  const [verifyingCode, setVerifyingCode] = useState(Boolean(initial?.verifyingCode))
  const [resendSeconds, setResendSeconds] = useState(initial?.resendCooldownSeconds ?? 0)
  const [resetToken, setResetToken] = useState(initial?.resetToken ?? '')
  const [resetLinkDraft, setResetLinkDraft] = useState('')
  const [username, setUsername] = useState(initial?.username ?? '')
  const [inviteCode, setInviteCode] = useState<string | null>(initial?.inviteCode ?? null)
  const [backupCode, setBackupCode] = useState('')
  const [capsLock, setCapsLock] = useState(false)
  const [activeField, setActiveField] = useState<LoginFieldId | ''>(initial?.initialFocus ?? '')
  const [localSubmitting, setLocalSubmitting] = useState(false)
  const [mood, setMood] = useState<LoginPalMood>('free')
  const [moodTrigger, setMoodTrigger] = useState(0)
  const [legalDialogId, setLegalDialogId] = useState<LoginLegalDocument['id'] | null>(null)

  const formRef = useRef<HTMLFormElement>(null)
  const inFlightRef = useRef(false)
  const requestGenerationRef = useRef(0)
  const savedPasswordClearedRef = useRef(!initial?.savedPassword)
  const busy = Boolean(props.submitting || props.verifyingCode || localSubmitting || verifyingCode)

  useEffect(() => () => {
    requestGenerationRef.current += 1
  }, [])

  function triggerMood(next: LoginPalMood) {
    setMood(next)
    setMoodTrigger((count) => count + 1)
  }

  function focusField(field?: LoginFieldId) {
    if (!field) return
    setActiveField(field)
    if (typeof window === 'undefined') return
    window.requestAnimationFrame(() => {
      const element = formRef.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-login-field="${field}"]`)
      if (!element) return
      element.focus({ preventScroll: true })
      if (element.type !== 'password') {
        try {
          element.setSelectionRange(10000, 10000)
        } catch {
          // Non-text inputs do not support selection range.
        }
      }
    })
  }

  useEffect(() => {
    if (initial?.initialFocus) focusField(initial.initialFocus)
  }, [initial?.initialFocus])

  useEffect(() => {
    if (resendSeconds <= 0) return undefined
    const delay = resendSeconds === initial?.resendCooldownSeconds ? 1800 : 1000
    const timer = window.setTimeout(() => {
      setResendSeconds((seconds) => (seconds > 1 ? seconds - 1 : 0))
    }, delay)
    return () => window.clearTimeout(timer)
  }, [initial?.resendCooldownSeconds, resendSeconds])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    function handleWindowKey(event: globalThis.KeyboardEvent) {
      const nextCaps = event.getModifierState?.('CapsLock') ?? false
      setCapsLock(nextCaps)
    }
    window.addEventListener('keydown', handleWindowKey)
    window.addEventListener('keyup', handleWindowKey)
    return () => {
      window.removeEventListener('keydown', handleWindowKey)
      window.removeEventListener('keyup', handleWindowKey)
    }
  }, [])

  function updateCapsFromEvent(event: KeyboardEvent<HTMLElement>) {
    setCapsLock(Boolean(event.getModifierState?.('CapsLock')))
  }

  function clearResetDraft() {
    setResetToken('')
    setResetLinkDraft('')
  }

  function clearSavedPasswordState(clearPassword = false) {
    savedPasswordClearedRef.current = true
    setSavedPassword(false)
    if (clearPassword) setPassword('')
  }

  function applyResult(result: LoginActionResult | undefined) {
    if (!result) return
    if (result.clearSavedPassword) {
      clearSavedPasswordState(true)
    }
    if (result.nextMode) {
      setMode(resolveEffectiveMode(site, codeLoginEnabled, result.nextMode))
    }
    if (result.nextStep) {
      setStep(resolveEffectiveStep(site, result.nextStep))
      setCode('')
      if (result.nextStep === 'lnk' || result.nextStep === 'fp' || result.nextStep === 'in') {
        clearResetDraft()
      }
    }
    if (result.codePurpose !== undefined) setCodePurpose(result.codePurpose)
    if (result.hint !== undefined) setHint(result.hint)
    if (result.error !== undefined) {
      setError(result.error)
      if (result.error) {
        clearSavedPasswordState(false)
        triggerMood('bad')
      }
    }
    if (result.startResendCooldown) setResendSeconds(60)
    if (result.ok) triggerMood('good')
    if (result.toast) props.onNotify?.(result.toast)
    if (result.focusField) focusField(result.focusField)
  }

  function switchAuthMode(next: LoginAuthMode) {
    if (busy) return
    requestGenerationRef.current += 1
    const resolved = resolveEffectiveMode(site, codeLoginEnabled, next)
    setStep('in')
    setMode(resolved)
    setError(null)
    setCodePurpose('')
    setHint(null)
    if (
      resolved === 'pwd'
      && !savedPasswordClearedRef.current
      && normalizeEmailInput(email) === normalizeEmailInput(initial?.email ?? '')
      && rememberPassword
      && !password
      && savedAccounts.length > 0
      && initial?.savedPassword
    ) {
      setSavedPassword(true)
    }
    focusField(resolved === 'pwd' && email ? 'pwd' : 'u')
  }

  function goToStep(nextStep: LoginStep, focus?: LoginFieldId, options?: { readonly purpose?: '' | 'fp' | '2fa'; readonly mode?: LoginAuthMode }) {
    if (busy) return
    requestGenerationRef.current += 1
    setStep(resolveEffectiveStep(site, nextStep))
    if (options?.mode) setMode(resolveEffectiveMode(site, codeLoginEnabled, options.mode))
    if (options?.purpose !== undefined) setCodePurpose(options.purpose)
    setError(null)
    setHint(null)
    setCode('')
    setVerifyingCode(false)
    if (nextStep === 'fp' || nextStep === 'in') {
      clearResetDraft()
    }
    focusField(focus)
  }

  function openForgotPasswordStep() {
    if (busy) return
    const normalized = normalizeEmailInput(email)
    if (!normalized.includes('@')) {
      clearSavedPasswordState()
      setEmail('')
    }
    goToStep('fp', 'u')
  }

  function handleErrorAction(action: LoginErrorAction) {
    if (busy) return
    if (action.kind === 'forgot-password') {
      openForgotPasswordStep()
      return
    }
    if (action.kind === 'switch-to-code') {
      switchAuthMode('code')
      return
    }
    if (action.kind === 'resend-code') {
      void handleResendCode()
      return
    }
    if (action.kind === 'open-website') {
      props.onOpenWebsite?.('two-factor', normalizeEmailInput(email))
    }
  }

  function renderErrorAction(action?: LoginErrorAction): ReactNode {
    if (!action) return null
    return (
      <button type="button" className="xm-link" onClick={() => handleErrorAction(action)}>
        {action.label}
        {action.external && <Icon name="arrow-up-right" size={15} />}
      </button>
    )
  }

  function buildErrorContent(err: LoginErrorState): ReactNode {
    if (!err.action) return err.message
    return (
      <>
        {err.message}
        {renderErrorAction(err.action)}
      </>
    )
  }

  function resolveFallbackErrorTarget(): LoginFieldId | undefined {
    if (step === 'in') return site === 'xingmang' && mode !== 'pwd' ? 'u' : 'pwd'
    if (step === 'bak') return 'bk'
    if (step === 'fp') return 'u'
    if (step === 'lnk') return resetToken ? 'npw' : 'lnk'
    if (step === 'npw') return 'npw'
    if (step === 'new') return codeLoginEnabled ? 'nm' : 'npw'
    if (step === 'code') return 'c6'
    return undefined
  }

  function errorForTarget(target: LoginFieldId): LoginErrorState | undefined {
    if (!error) return undefined
    if (error.field) return error.field === target ? error : undefined
    return resolveFallbackErrorTarget() === target ? error : undefined
  }

  function isFieldInvalid(target: LoginFieldId): boolean {
    const targeted = errorForTarget(target)
    return Boolean(targeted && targeted.highlightBox !== false)
  }

  function isSilentInvalid(target: LoginFieldId): boolean {
    const targeted = errorForTarget(target)
    return Boolean(targeted && targeted.highlightBox !== false && !targeted.message && !targeted.action)
  }

  function resolveFieldFeedback(target: LoginFieldId): FieldFeedback | undefined {
    const targeted = errorForTarget(target)
    if (targeted) {
      if (!targeted.message && !targeted.action) return undefined
      return {
        kind: 'error',
        highlightBox: targeted.highlightBox,
        content: buildErrorContent(targeted),
      }
    }
    if (!error && target === 'u' && step === 'in' && mode !== 'pwd' && site === 'xingmang') {
      const suggested = suggestEmailTypo(email)
      if (suggested) {
        return {
          kind: 'info',
          content: (
            <>
              是否为
              <button
                type="button"
                className="xm-link"
                onClick={() => {
                  clearSavedPasswordState()
                  setEmail(suggested)
                  setError(null)
                  focusField('u')
                }}
              >
                {suggested}
              </button>
              ？
            </>
          ),
        }
      }
    }
    if (!error && capsLock && (target === 'pwd' || target === 'npw') && activeField === target) {
      return { kind: 'warning', content: '大写锁定已开启' }
    }
    return undefined
  }

  async function handleSubmitAction() {
    if (inFlightRef.current || busy) return
    const currentPassword = step === 'in' ? password : newPassword
    const payload = {
      site,
      step,
      mode,
      identifier: email,
      password: currentPassword,
      code,
      username,
      inviteCode: inviteCode ?? '',
      backupCode,
      resetToken,
      rememberPassword,
    }
    const evaluation = evaluateLocalLoginSubmit(payload, {
      codeLoginEnabled,
      savedPasswordActive: savedPassword,
      resetLinkDraft,
      knownAccountEmails: props.onSubmit ? [] : knownSampleEmails,
    })
    setEmail(evaluation.normalizedIdentifier)

    if (!evaluation.valid) {
      applyResult(evaluation.result)
      return
    }

    const generation = requestGenerationRef.current
    inFlightRef.current = true
    setLocalSubmitting(true)
    try {
      if (props.onSubmit) {
        const hostResult = await props.onSubmit({ ...payload, identifier: evaluation.normalizedIdentifier })
        if (generation !== requestGenerationRef.current) return
        if (hostResult) {
          applyResult(hostResult)
          return
        }
      }
      if (generation !== requestGenerationRef.current) return
      if (step === 'in' && mode === 'reg' && !codeLoginEnabled && evaluation.result?.nextStep === 'new') {
        setUsername(deriveUsernameFromEmail(evaluation.normalizedIdentifier))
        setNewPassword('')
      }
      applyResult(evaluation.result)
    } finally {
      inFlightRef.current = false
      if (generation === requestGenerationRef.current) {
        setLocalSubmitting(false)
      }
    }
  }

  async function handleVerifyOtp(nextCode: string) {
    if (inFlightRef.current || busy) return
    const generation = requestGenerationRef.current
    inFlightRef.current = true
    setVerifyingCode(true)
    setError(null)
    try {
      if (props.onVerifyCode) {
        const purpose = codePurpose === '2fa' ? 'two-factor' : 'login'
        const hostResult = await props.onVerifyCode(nextCode, purpose)
        if (generation !== requestGenerationRef.current) return
        if (hostResult) {
          if (hostResult.error) setCode('')
          applyResult(hostResult)
          return
        }
      }
      if (generation !== requestGenerationRef.current) return
      if (nextCode === '000000') {
        setCode('')
        setError({ message: '验证码错误，请使用最新邮件中的验证码', field: 'c6' })
        triggerMood('bad')
        focusField('c6')
        return
      }
      if (codePurpose === 'fp') {
        setNewPassword('')
        goToStep('npw', 'npw')
        return
      }
      if (codePurpose === '2fa') {
        triggerMood('good')
        props.onNotify?.('欢迎回来')
        return
      }
      setUsername(deriveUsernameFromEmail(normalizeEmailInput(email)))
      setNewPassword('')
      goToStep('new', 'nm')
    } finally {
      inFlightRef.current = false
      if (generation === requestGenerationRef.current) {
        setVerifyingCode(false)
      }
    }
  }

  async function handleResendCode() {
    if (inFlightRef.current || busy) return
    const generation = requestGenerationRef.current
    inFlightRef.current = true
    setLocalSubmitting(true)
    try {
      const purpose = step === 'lnk' || codePurpose === 'fp' ? 'reset' : step === 'new' ? 'register' : 'login'
      if (props.onSendCode) {
        const hostResult = await props.onSendCode(normalizeEmailInput(email), purpose)
        if (generation !== requestGenerationRef.current) return
        if (hostResult) {
          applyResult(hostResult)
          return
        }
      }
      if (generation !== requestGenerationRef.current) return
      setError(null)
      setCode('')
      setResendSeconds(60)
      focusField(step === 'lnk' ? 'lnk' : 'c6')
      props.onNotify?.('已重新发送，请使用最新邮件')
    } finally {
      inFlightRef.current = false
      if (generation === requestGenerationRef.current) {
        setLocalSubmitting(false)
      }
    }
  }

  async function handlePasteResetClick() {
    if (busy) return
    const generation = requestGenerationRef.current
    let text: string | null = null
    if (props.onPasteResetLink) {
      text = await props.onPasteResetLink()
    } else if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
      try {
        text = await navigator.clipboard.readText()
      } catch {
        text = null
      }
    }
    if (generation !== requestGenerationRef.current) return
    if (text && text.trim()) {
      handleResetLinkText(text)
      return
    }
    focusField('lnk')
    props.onNotify?.('请按 Ctrl V 粘贴')
  }

  function handleResetLinkText(raw: string) {
    setResetLinkDraft(raw)
    const token = extractResetToken(raw)
    if (token) {
      setResetToken(token)
      setError(null)
      focusField('npw')
      return
    }
    setResetToken('')
    if (raw.trim().length > 5) {
      setError({ message: '未识别到重置链接，请粘贴邮件全文', field: 'lnk' })
    } else {
      setError(null)
    }
  }

  async function handleSavedAccountSelect(accountId: string) {
    if (inFlightRef.current || busy) return
    const generation = requestGenerationRef.current
    inFlightRef.current = true
    setLocalSubmitting(true)
    try {
      if (props.onSelectSavedAccount) {
        const result = await props.onSelectSavedAccount(accountId)
        if (generation !== requestGenerationRef.current) return
        if (result) {
          applyResult(result)
          return
        }
      }
      if (generation !== requestGenerationRef.current) return
      triggerMood('good')
      props.onNotify?.('欢迎回来')
    } finally {
      inFlightRef.current = false
      if (generation === requestGenerationRef.current) {
        setLocalSubmitting(false)
      }
    }
  }

  async function handleSkip() {
    if (inFlightRef.current || busy) return
    const generation = requestGenerationRef.current
    inFlightRef.current = true
    setLocalSubmitting(true)
    try {
      await props.onSkipSetPassword?.()
      if (generation !== requestGenerationRef.current) return
      triggerMood('good')
      props.onNotify?.('欢迎回来')
    } finally {
      inFlightRef.current = false
      if (generation === requestGenerationRef.current) {
        setLocalSubmitting(false)
      }
    }
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void handleSubmitAction()
  }

  function handleFormKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    updateCapsFromEvent(event)
    if (event.key === 'Enter' && isImeComposing(event)) {
      event.preventDefault()
    }
  }

  function handleCodeChange(nextCode: string) {
    setCode(nextCode)
    if (nextCode) setError(null)
    if (nextCode.length < 6) return
    if (step === 'new') {
      focusField('nm')
      return
    }
    void handleVerifyOtp(nextCode)
  }

  function renderResendRow(targetEmail: string) {
    return (
      <div className="login-code-actions">
        {resendSeconds > 0
          ? <span className="muted">{resendSeconds} 秒后可重新发送</span>
          : <button type="button" className="xm-link" disabled={busy} onClick={() => void handleResendCode()}>重新发送</button>}
        <span className="xm-spacer" />
        <button
          type="button"
          className="xm-link"
          onClick={() => {
            props.onOpenWebsite?.('mailbox', targetEmail)
            props.onNotify?.('已在浏览器中打开邮箱')
          }}
        >
          {resolveMailboxLabel(targetEmail)}
          <Icon name="arrow-up-right" size={15} />
        </button>
      </div>
    )
  }

  function renderDelayedNotice(targetEmail: string, title: string, fallbackAction: ReactNode) {
    if (resendSeconds > 0) return renderResendRow(targetEmail)
    return (
      <div className="login-late-box" role="status">
        <b>{title}</b>
        <div className="login-late-links">
          {fallbackAction}
          <button type="button" className="xm-link" disabled={busy} onClick={() => void handleResendCode()}>重新发送</button>
        </div>
      </div>
    )
  }

  function renderRememberCheckbox() {
    return (
      <button
        type="button"
        className="login-checkbox"
        role="checkbox"
        aria-checked={rememberPassword}
        onClick={() => setRememberPassword((checked) => !checked)}
      >
        <i className={classNames(rememberPassword && 'checked')} aria-hidden="true">
          <Icon name="check" size={13} />
        </i>
        记住密码
      </button>
    )
  }

  function renderAgreement(verb: string) {
    return (
      <p className="login-agreement">
        {verb}即表示同意
        <button type="button" className="xm-link" onClick={() => setLegalDialogId('terms')}>《用户协议》</button>
        和
        <button type="button" className="xm-link" onClick={() => setLegalDialogId('privacy')}>《隐私政策》</button>
      </p>
    )
  }

  function renderSavedAccounts() {
    if (!showSavedAccounts || savedAccounts.length === 0) return null
    return (
      <>
        <div className="login-saved-divider"><span>已保存的账号</span></div>
        <div className="login-saved-list">
          {savedAccounts.slice(0, 4).map((account) => (
            <Button
              key={account.id}
              className="login-saved-account"
              disabled={busy}
              onClick={() => void handleSavedAccountSelect(account.id)}
            >
              <SavedAccountAvatar account={account} />
              <span className="xm-nowrap">{account.name}</span>
            </Button>
          ))}
        </div>
      </>
    )
  }

  function renderSubmitButton(idleLabel: string, busyLabel: string) {
    return (
      <Button variant="primary" type="submit" className="login-submit" disabled={busy} aria-busy={busy || undefined}>
        {busy ? busyLabel : idleLabel}
      </Button>
    )
  }

  function renderSignInBody() {
    if (site === 'legacy') {
      const legacyEmailFeedback = resolveFieldFeedback('u')
      return (
        <>
          <h1>登录历史账号</h1>
          <div className="login-heading-spacer" />
          <Field
            data-login-field="u"
            icon="mail"
            label="注册邮箱"
            autoComplete="email"
            value={email}
            feedback={legacyEmailFeedback}
            invalid={isFieldInvalid('u')}
            reserveFeedbackSpace={false}
            onFocus={() => setActiveField('u')}
            onBlur={() => setActiveField((current) => (current === 'u' ? '' : current))}
            onValueChange={(value) => {
              clearSavedPasswordState()
              setError(null)
              setEmail(value)
            }}
          />
          {!legacyEmailFeedback && <div className="login-field-gap" />}
          <Field
            data-login-field="pwd"
            icon="lock"
            label="密码"
            password
            savedPassword={savedPassword}
            autoComplete="current-password"
            aria-label={savedPassword ? '密码，已保存' : '密码'}
            value={password}
            feedback={resolveFieldFeedback('pwd')}
            invalid={isFieldInvalid('pwd')}
            action={(
              <button type="button" className="xm-link" onClick={() => props.onOpenWebsite?.('reset-password', email)}>
                在官网重置密码
                <Icon name="arrow-up-right" size={15} />
              </button>
            )}
            onClearSavedPassword={() => clearSavedPasswordState(true)}
            onFocus={() => setActiveField('pwd')}
            onBlur={() => setActiveField((current) => (current === 'pwd' ? '' : current))}
            onValueChange={(value) => {
              setError(null)
              setPassword(value)
            }}
          />
          {renderRememberCheckbox()}
          {renderSubmitButton('登录', '正在登录…')}
          {renderSavedAccounts()}
        </>
      )
    }

    const emailOnly = mode !== 'pwd'
    const registering = mode === 'reg'

    return (
      <>
        {codeLoginEnabled ? (
          <>
            <h1>登录星芒 AI</h1>
            <div className="login-heading-spacer" />
            <div className="login-mode-tabs" role="tablist" aria-label="登录方式">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'code'}
                onClick={() => switchAuthMode('code')}
              >
                验证码登录
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'pwd'}
                onClick={() => switchAuthMode('pwd')}
              >
                密码登录
              </button>
            </div>
          </>
        ) : registering ? (
          <>
            <h1>创建账号</h1>
            <p className="login-subtitle">
              已有账号？
              <button type="button" className="xm-link" onClick={() => switchAuthMode('pwd')}>登录</button>
            </p>
          </>
        ) : (
          <>
            <h1>登录星芒 AI</h1>
            <p className="login-subtitle">
              还没有账号？
              <button type="button" className="xm-link" onClick={() => switchAuthMode('reg')}>注册</button>
            </p>
          </>
        )}

        <Field
          data-login-field="u"
          icon={emailOnly ? 'mail' : 'user-round'}
          label={emailOnly ? '邮箱' : '邮箱或用户名'}
          autoComplete={emailOnly ? 'email' : 'username'}
          placeholder={emailOnly ? 'name@example.com' : undefined}
          value={email}
          feedback={resolveFieldFeedback('u')}
          invalid={isFieldInvalid('u')}
          reserveFeedbackSpace={emailOnly}
          onFocus={() => setActiveField('u')}
          onBlur={() => setActiveField((current) => (current === 'u' ? '' : current))}
          onValueChange={(value) => {
            setHint(null)
            clearSavedPasswordState()
            setError(null)
            setEmail(value)
          }}
        />

        {emailOnly ? (
          <>
            {renderSubmitButton('获取验证码', '正在发送…')}
            {codeLoginEnabled && renderAgreement('登录或注册')}
          </>
        ) : (
          <>
            {hint ? (
              <div className="login-inline-success" role="status">
                <Icon name="circle-check" size={16} />
                {hint.message}
              </div>
            ) : (
              <div className="login-field-gap" />
            )}
            <Field
              data-login-field="pwd"
              icon="lock"
              label="密码"
              password
              savedPassword={savedPassword}
              autoComplete="current-password"
              aria-label={savedPassword ? '密码，已保存' : '密码'}
              value={password}
              feedback={resolveFieldFeedback('pwd')}
              invalid={isFieldInvalid('pwd')}
              action={(
                <button
                  type="button"
                  className="xm-link"
                  disabled={busy}
                  onClick={openForgotPasswordStep}
                >
                  忘记密码？
                </button>
              )}
              onClearSavedPassword={() => clearSavedPasswordState(true)}
              onFocus={() => setActiveField('pwd')}
              onBlur={() => setActiveField((current) => (current === 'pwd' ? '' : current))}
              onValueChange={(value) => {
                setError(null)
                setPassword(value)
              }}
            />
            {renderRememberCheckbox()}
            {renderSubmitButton('登录', '正在登录…')}
            {renderSavedAccounts()}
          </>
        )}
      </>
    )
  }

  function renderCodeStep() {
    const twoFactor = codePurpose === '2fa'
    const codeFieldError = errorForTarget('c6')
    return (
      <>
        <Button variant="quiet" className="login-back" disabled={busy} onClick={() => goToStep('in', mode === 'pwd' ? 'pwd' : 'u', { purpose: '' })}>
          <Icon name="chevron-left" size={17} />
          返回
        </Button>
        <h1>{twoFactor ? '两步验证' : '输入验证码'}</h1>
        <p className="login-subtitle">
          {twoFactor ? '请输入验证器应用中的 6 位验证码' : <>验证码已发送至 <b>{email}</b></>}
        </p>
        <LoginCodeInput
          value={code}
          invalid={Boolean(codeFieldError && codeFieldError.highlightBox !== false)}
          busy={busy}
          numericOnly={twoFactor}
          onChange={handleCodeChange}
          onFocus={() => setActiveField('c6')}
          onBlur={() => setActiveField((current) => (current === 'c6' ? '' : current))}
        />
        {busy ? (
          <div className="xm-field-error loading" role="status">正在验证</div>
        ) : (
          <div className="xm-field-error" role="alert">{codeFieldError && (codeFieldError.message || codeFieldError.action) ? buildErrorContent(codeFieldError) : null}</div>
        )}
        {twoFactor ? (
          <div className="login-code-actions">
            <button type="button" className="xm-link" onClick={() => goToStep('bak', 'bk')}>使用备用码</button>
          </div>
        ) : (
          renderResendRow(email)
        )}
      </>
    )
  }

  function renderBackupCodeStep() {
    return (
      <>
        <Button variant="quiet" className="login-back" disabled={busy} onClick={() => goToStep('code', 'c6', { purpose: '2fa' })}>
          <Icon name="chevron-left" size={17} />
          返回
        </Button>
        <h1>使用备用码</h1>
        <div className="login-heading-spacer" />
        <Field
          data-login-field="bk"
          icon="key-round"
          label="备用码"
          value={backupCode}
          feedback={resolveFieldFeedback('bk')}
          invalid={isFieldInvalid('bk')}
          onFocus={() => setActiveField('bk')}
          onBlur={() => setActiveField((current) => (current === 'bk' ? '' : current))}
          onValueChange={(value) => {
            setError(null)
            setBackupCode(value)
          }}
        />
        {renderSubmitButton('登录', '正在登录…')}
      </>
    )
  }

  function renderForgotPasswordStep() {
    return (
      <>
        <Button variant="quiet" className="login-back" disabled={busy} onClick={() => goToStep('in', mode === 'pwd' ? 'pwd' : 'u')}>
          <Icon name="chevron-left" size={17} />
          返回
        </Button>
        <h1>找回密码</h1>
        <p className="login-subtitle">{codeLoginEnabled ? '验证码将发送至注册邮箱' : '重置链接将发送至注册邮箱'}</p>
        <Field
          data-login-field="u"
          icon="mail"
          label="邮箱"
          autoComplete="email"
          value={email}
          feedback={resolveFieldFeedback('u')}
          invalid={isFieldInvalid('u')}
          onFocus={() => setActiveField('u')}
          onBlur={() => setActiveField((current) => (current === 'u' ? '' : current))}
          onValueChange={(value) => {
            clearSavedPasswordState()
            setError(null)
            setEmail(value)
          }}
        />
        {renderSubmitButton(codeLoginEnabled ? '获取验证码' : '发送邮件', '正在发送…')}
      </>
    )
  }

  function renderResetLinkStep() {
    const lnkError = errorForTarget('lnk')
    const lnkInvalid = Boolean(lnkError && lnkError.highlightBox !== false)
    return (
      <>
        <Button variant="quiet" className="login-back" disabled={busy} onClick={() => goToStep('fp', 'u')}>
          <Icon name="chevron-left" size={17} />
          返回
        </Button>
        {resetToken ? (
          <>
            <h1>设置新密码</h1>
            <p className="login-subtitle">重置后，其他设备需要重新登录</p>
            <div className="login-link-ready" role="status">
              <Icon name="circle-check" size={18} />
              <span>已识别重置链接</span>
            </div>
            <div className="login-field-gap" />
            <Field
              data-login-field="npw"
              icon="lock"
              label="新密码"
              password
              autoComplete="new-password"
              maxLength={40}
              value={newPassword}
              feedback={resolveFieldFeedback('npw')}
              invalid={isFieldInvalid('npw')}
              reserveFeedbackSpace={false}
              onFocus={() => setActiveField('npw')}
              onBlur={() => setActiveField((current) => (current === 'npw' ? '' : current))}
              onValueChange={(value) => {
                setError(null)
                setNewPassword(value)
              }}
            />
            <PasswordRule value={newPassword} alert={isSilentInvalid('npw')} />
            <div className="login-submit-gap" />
            {renderSubmitButton('保存并登录', '正在保存…')}
          </>
        ) : (
          <>
            <h1>重置密码</h1>
            <p className="login-subtitle">
              邮件已发送至 <b>{email}</b>
              <br />
              请复制邮件中的重置链接，不要直接打开
            </p>
            <div className={classNames('login-link-box', lnkInvalid && 'invalid')}>
              <textarea
                data-login-field="lnk"
                aria-label="邮件里的链接"
                aria-invalid={lnkInvalid}
                spellCheck={false}
                placeholder="粘贴重置链接或邮件全文"
                value={resetLinkDraft}
                onFocus={() => setActiveField('lnk')}
                onBlur={() => setActiveField((current) => (current === 'lnk' ? '' : current))}
                onChange={(event) => handleResetLinkText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault()
                    if (!isImeComposing(event)) void handleSubmitAction()
                  }
                }}
              />
              <Button onClick={() => void handlePasteResetClick()}>
                <Icon name="clipboard-paste" size={16} />
                粘贴
              </Button>
            </div>
            <div className="xm-field-error" role="alert">{lnkError && (lnkError.message || lnkError.action) ? buildErrorContent(lnkError) : null}</div>
            {renderDelayedNotice(
              email,
              '未收到邮件？请确认是否为注册邮箱',
              <button type="button" className="xm-link" onClick={() => goToStep('fp', 'u')}>更换邮箱</button>,
            )}
          </>
        )}
      </>
    )
  }

  function renderSetNewPasswordStep() {
    return (
      <>
        <h1>设置新密码</h1>
        <p className="login-subtitle">重置后，其他设备需要重新登录</p>
        <Field
          data-login-field="npw"
          icon="lock"
          label="新密码"
          password
          autoComplete="new-password"
          maxLength={40}
          value={newPassword}
          feedback={resolveFieldFeedback('npw')}
          invalid={isFieldInvalid('npw')}
          reserveFeedbackSpace={false}
          onFocus={() => setActiveField('npw')}
          onBlur={() => setActiveField((current) => (current === 'npw' ? '' : current))}
          onValueChange={(value) => {
            setError(null)
            setNewPassword(value)
          }}
        />
        <PasswordRule value={newPassword} alert={isSilentInvalid('npw')} />
        <div className="login-submit-gap" />
        {renderSubmitButton('保存并登录', '正在保存…')}
        <Button variant="quiet" className="login-skip" disabled={busy} onClick={() => void handleSkip()}>跳过</Button>
      </>
    )
  }

  function renderRegisterDetailsStep() {
    const c6Error = errorForTarget('c6')
    const nmFeedback = resolveFieldFeedback('nm')

    return (
      <>
        <Button variant="quiet" className="login-back" disabled={busy} onClick={() => goToStep('in', mode === 'pwd' ? 'pwd' : 'u')}>
          <Icon name="chevron-left" size={17} />
          返回
        </Button>
        <h1>创建账号</h1>
        {codeLoginEnabled ? (
          <div className="login-heading-spacer" />
        ) : (
          <p className="login-subtitle">验证码已发送至 <b>{email}</b></p>
        )}

        {!codeLoginEnabled && (
          <>
            <LoginCodeInput
              value={code}
              invalid={Boolean(c6Error && c6Error.highlightBox !== false)}
              busy={busy}
              onChange={handleCodeChange}
              onFocus={() => setActiveField('c6')}
              onBlur={() => setActiveField((current) => (current === 'c6' ? '' : current))}
            />
            {c6Error && (c6Error.message || c6Error.action) ? (
              <div className="xm-field-error" role="alert">{buildErrorContent(c6Error)}</div>
            ) : (
              <div className="login-code-gap" />
            )}
            {renderDelayedNotice(
              email,
              '未收到验证码？该邮箱可能已注册',
              <button type="button" className="xm-link" onClick={() => goToStep('in', 'pwd', { mode: 'pwd' })}>使用密码登录</button>,
            )}
            <div className="login-section-gap" />
          </>
        )}

        <Field
          data-login-field="nm"
          icon="user-round"
          label="用户名"
          maxLength={20}
          value={username}
          feedback={nmFeedback}
          invalid={isFieldInvalid('nm')}
          reserveFeedbackSpace={false}
          onFocus={() => setActiveField('nm')}
          onBlur={() => setActiveField((current) => (current === 'nm' ? '' : current))}
          onValueChange={(value) => {
            setError(null)
            setUsername(value)
          }}
        />
        {!nmFeedback && <div className="login-field-gap" />}

        {codeLoginEnabled ? (
          inviteCode === null && (
            <div>
              <button
                type="button"
                className="xm-link"
                onClick={() => {
                  setInviteCode('')
                  focusField('iv')
                }}
              >
                填写邀请码
              </button>
            </div>
          )
        ) : (
          <>
            <Field
              data-login-field="npw"
              icon="lock"
              label="密码"
              password
              autoComplete="new-password"
              maxLength={40}
              value={newPassword}
              feedback={resolveFieldFeedback('npw')}
              invalid={isFieldInvalid('npw')}
              reserveFeedbackSpace={false}
              action={inviteCode === null ? (
                <button
                  type="button"
                  className="xm-link"
                  onClick={() => {
                    setInviteCode('')
                    focusField('iv')
                  }}
                >
                  填写邀请码
                </button>
              ) : undefined}
              onFocus={() => setActiveField('npw')}
              onBlur={() => setActiveField((current) => (current === 'npw' ? '' : current))}
              onValueChange={(value) => {
                setError(null)
                setNewPassword(value)
              }}
            />
            <PasswordRule value={newPassword} alert={isSilentInvalid('npw')} />
          </>
        )}

        {inviteCode !== null && (
          <>
            <div className="login-invite-gap" />
            <Field
              data-login-field="iv"
              icon="gift"
              label="邀请码"
              value={inviteCode}
              feedback={resolveFieldFeedback('iv')}
              invalid={isFieldInvalid('iv')}
              reserveFeedbackSpace={false}
              onFocus={() => setActiveField('iv')}
              onBlur={() => setActiveField((current) => (current === 'iv' ? '' : current))}
              onValueChange={setInviteCode}
            />
          </>
        )}

        <div className="login-submit-gap" />
        {renderSubmitButton('注册', '正在注册…')}
        {!codeLoginEnabled && renderAgreement('注册')}
        {!codeLoginEnabled && resendSeconds > 0 && (
          <div className="login-already-have">
            已有账号？
            <button type="button" className="xm-link" onClick={() => goToStep('in', 'pwd', { mode: 'pwd' })}>登录</button>
          </div>
        )}
      </>
    )
  }

  function renderStepBody() {
    if (step === 'code') return renderCodeStep()
    if (step === 'bak') return renderBackupCodeStep()
    if (step === 'fp') return renderForgotPasswordStep()
    if (step === 'lnk') return renderResetLinkStep()
    if (step === 'npw') return renderSetNewPasswordStep()
    if (step === 'new') return renderRegisterDetailsStep()
    return renderSignInBody()
  }

  return (
    <div className="login-root" data-site={site}>
      <LoginPals dark={dark} mood={mood} moodTrigger={moodTrigger} formRef={formRef} activeField={activeField} />
      <section className="login-panel" aria-label="账号登录">
        {props.returningAccountName && (
          <Button variant="quiet" className="login-return" onClick={props.onReturnToAccount}>
            <Icon name="chevron-left" size={17} />
            返回 {props.returningAccountName}
          </Button>
        )}
        <div className="login-panel-body">
          <form ref={formRef} className="login-form" noValidate onSubmit={handleFormSubmit} onKeyDown={handleFormKeyDown}>
            {renderStepBody()}
          </form>
        </div>
        <div className="login-footer">
          <Button variant="quiet" onClick={props.onContactSupport}>联系客服</Button>
        </div>
      </section>
      {legalDialogId && (
        <LoginLegalDialog
          documents={legalDocuments}
          activeId={legalDialogId}
          onSelect={setLegalDialogId}
          onClose={() => setLegalDialogId(null)}
        />
      )}
    </div>
  )
}
