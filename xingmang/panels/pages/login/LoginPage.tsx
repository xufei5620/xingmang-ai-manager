import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import pinkBirdAvatar from '../../assets/bots/yz_pink_rest.webp'
import { Avatar } from '../../ui/Avatar'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { isRepeatedClick } from '../../ui/deliberate-click'
import { ScrollArea } from '../../ui/ScrollArea'
import { Field, type FieldFeedback } from '../../ui/Field'
import { Icon } from '../../ui/Icon'
import { ProblemCode } from '../../ui/ProblemCode'
import { LoginCodeInput } from './LoginCodeInput'
import { LoginLegalDialog } from './LoginLegalDialog'
import { LoginPals } from './LoginPals'
import {
  buildLoginNetworkError,
  computeRemainingCooldownSeconds,
  createDraftDots,
  deriveUsernameFromEmail,
  evaluateLocalLoginSubmit,
  extractResetToken,
  isEmptyActionResult,
  isImeComposing,
  isPasswordLengthValid,
  measurePasswordLength,
  normalizeEmailInput,
  offlineFailureMessage,
  requestFailureMessage,
  resolveEffectiveMode,
  resolveEffectiveStep,
  resolveMailboxLabel,
  resolvePasswordLengthBounds,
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

function PasswordRule({
  value,
  minLength,
  maxLength,
  alert = false,
}: {
  readonly value: string
  readonly minLength: number
  readonly maxLength: number
  readonly alert?: boolean
}) {
  const length = measurePasswordLength(value)
  const valid = isPasswordLengthValid(value, minLength, maxLength)
  const tooLong = length > maxLength
  return (
    <div
      className={classNames('login-password-rule', valid && 'ok', tooLong && 'no')}
      role={alert ? 'alert' : undefined}
    >
      <Icon name={valid ? 'circle-check' : 'circle'} size={16} />
      {tooLong ? `最多 ${maxLength} 个字符` : `${minLength}–${maxLength} 个字符`}
    </div>
  )
}

type LoginBusyAction = 'submit' | 'verify' | 'resend' | 'skip' | 'saved-account' | 'classic'

export function LoginPage(props: LoginPageProps) {
  const site = props.site ?? 'xingmang'
  const codeLoginEnabled = site === 'xingmang' && Boolean(props.codeLoginEnabled)
  const dark = Boolean(props.dark)
  const initial = props.initialState
  const savedAccounts = props.savedAccounts ?? []
  const legalDocuments = props.legalDocuments
  const { minLength: passwordMinLength, maxLength: passwordMaxLength } = resolvePasswordLengthBounds(
    props.passwordMinLength,
    props.passwordMaxLength,
  )
  const passwordInputMaxLength = Math.max(40, passwordMaxLength + 20)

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
  // 恢复的两步验证没有来源信息，先保护可能未完成的密码重置。普通登录新发起的验证不受影响。
  const [protectReset, setProtectReset] = useState(initial?.codePurpose === '2fa')
  const [busyAction, setBusyAction] = useState<LoginBusyAction | null>(() => (initial?.verifyingCode ? 'verify' : null))
  const [resendDeadlineMs, setResendDeadlineMs] = useState<number | null>(() => {
    const initialSeconds = initial?.resendCooldownSeconds ?? 0
    return initialSeconds > 0 ? Date.now() + initialSeconds * 1000 : null
  })
  const [resendSeconds, setResendSeconds] = useState(initial?.resendCooldownSeconds ?? 0)
  const [resetToken, setResetToken] = useState(initial?.resetToken ?? '')
  const [resetLinkDraft, setResetLinkDraft] = useState('')
  const [username, setUsername] = useState(initial?.username ?? '')
  const [inviteCode, setInviteCode] = useState<string | null>(initial?.inviteCode ?? null)
  const [backupCode, setBackupCode] = useState('')
  const [capsLock, setCapsLock] = useState(false)
  const [activeField, setActiveField] = useState<LoginFieldId | ''>(initial?.initialFocus ?? '')
  const [mood, setMood] = useState<LoginPalMood>('free')
  const [moodTrigger, setMoodTrigger] = useState(0)
  const [legalDialogId, setLegalDialogId] = useState<LoginLegalDocument['id'] | null>(null)

  const formRef = useRef<HTMLFormElement>(null)
  const inFlightGenerationRef = useRef<number | null>(null)
  const requestGenerationRef = useRef(0)
  const savedPasswordClearedRef = useRef(!initial?.savedPassword)
  const focusFrameRef = useRef(0)
  /** 去找回密码之前登录页上填着什么，回来时照原样放回去。 */
  const signInDraftRef = useRef<{ readonly identifier: string; readonly savedPassword: boolean; readonly savedPasswordCleared: boolean } | null>(null)
  const submittingForm = Boolean(props.submitting || busyAction === 'submit')
  const verifyingOtp = step === 'code' && Boolean(props.verifyingCode || busyAction === 'verify')
  const canRetryCode = step === 'code' && code.length === 6 && keepVerificationCode(error)
  const resendingCode = busyAction === 'resend'
  const skippingSetPassword = busyAction === 'skip'
  const busy = Boolean(submittingForm || verifyingOtp || busyAction !== null)
  const verifyingSignIn = (verifyingOtp && codePurpose === '2fa') || (submittingForm && step === 'bak')

  function keepVerificationCode(failure: LoginErrorState | null | undefined) {
    return failure?.action?.kind === 'network-settings' || (codePurpose === '2fa' && failure?.highlightBox === false)
  }

  useEffect(() => () => {
    requestGenerationRef.current += 1
    window.cancelAnimationFrame(focusFrameRef.current)
  }, [])

  function isMacPlatform(): boolean {
    return props.platform === 'macos'
      || (!props.platform && typeof document !== 'undefined' && Boolean(formRef.current?.closest('[data-platform="macos"]')))
  }

  function startResendCooldown(seconds = 60) {
    if (seconds <= 0) {
      setResendDeadlineMs(null)
      setResendSeconds(0)
      return
    }
    setResendDeadlineMs(Date.now() + seconds * 1000)
    setResendSeconds(seconds)
  }

  function triggerMood(next: LoginPalMood) {
    setMood(next)
    setMoodTrigger((count) => count + 1)
  }

  function focusField(field?: LoginFieldId) {
    if (!field) return
    setActiveField(field)
    if (typeof window === 'undefined') return
    // 只认最后一次要去的地方，上一步留下的不能把光标拉回去。
    if (focusFrameRef.current) window.cancelAnimationFrame(focusFrameRef.current)
    focusFrameRef.current = window.requestAnimationFrame(() => {
      focusFrameRef.current = 0
      const element = formRef.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-login-field="${field}"]`)
      // 客户已经点进去了，可能还选中了字：再挪光标会把选中的取消，接着打的字就跟旧的连在一起。
      if (!element || element === document.activeElement) return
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
    if (resendDeadlineMs === null || typeof window === 'undefined') return undefined
    const deadlineMs = resendDeadlineMs
    let timerId: number | undefined

    function syncCooldown() {
      const now = Date.now()
      const remaining = computeRemainingCooldownSeconds(deadlineMs, now)
      setResendSeconds(remaining)
      if (remaining <= 0) {
        setResendDeadlineMs(null)
        return
      }
      const remainingMs = Math.max(0, deadlineMs - now)
      const nextDelay = ((remainingMs - 1) % 1000) + 1
      timerId = window.setTimeout(syncCooldown, nextDelay)
    }

    syncCooldown()

    function handleWakeSync() {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (timerId !== undefined) {
        window.clearTimeout(timerId)
        timerId = undefined
      }
      syncCooldown()
    }

    window.addEventListener('focus', handleWakeSync)
    document.addEventListener('visibilitychange', handleWakeSync)
    return () => {
      if (timerId !== undefined) window.clearTimeout(timerId)
      window.removeEventListener('focus', handleWakeSync)
      document.removeEventListener('visibilitychange', handleWakeSync)
    }
  }, [resendDeadlineMs])

  // 找回密码那两步用键盘也退得回去：Esc，或者跟别处一样的 Alt ←（Mac 上是 ⌘ [）。
  const canGoBackByKey = step === 'fp' || step === 'lnk'
  useEffect(() => {
    if (!canGoBackByKey) return undefined
    function goBackByKey(event: globalThis.KeyboardEvent) {
      // 正在打拼音时 Esc 是取消拼音；上面开着弹窗时先归弹窗。
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || document.querySelector('[role="dialog"]')) return
      const backWithAlt = event.altKey && !event.ctrlKey && !event.metaKey && event.key === 'ArrowLeft'
      const backWithCommand = event.metaKey && !event.altKey && !event.ctrlKey && event.key === '['
      if (event.key !== 'Escape' && !(isMacPlatform() ? backWithCommand : backWithAlt)) return
      event.preventDefault()
      formRef.current?.querySelector<HTMLButtonElement>('.login-back')?.click()
    }
    window.addEventListener('keydown', goBackByKey)
    return () => window.removeEventListener('keydown', goBackByKey)
  }, [canGoBackByKey, props.platform])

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
    if (result.prefillUsername !== undefined) {
      setUsername(result.prefillUsername)
      setNewPassword('')
    }
    if (result.nextMode) {
      setMode(resolveEffectiveMode(site, codeLoginEnabled, result.nextMode))
    }
    if (result.nextStep) {
      const resolvedNextStep = resolveEffectiveStep(site, result.nextStep)
      if (resolvedNextStep === 'code') setProtectReset(step === 'lnk' || step === 'npw')
      setStep(resolvedNextStep)
      setCode('')
      if ((resolvedNextStep === 'npw' || resolvedNextStep === 'new') && resolvedNextStep !== step) {
        setNewPassword('')
      }
      if (result.nextStep === 'lnk' || result.nextStep === 'fp' || result.nextStep === 'in') {
        clearResetDraft()
      }
    }
    if (result.codePurpose !== undefined) setCodePurpose(result.codePurpose)
    if (result.hint !== undefined) setHint(result.hint)
    if (result.error !== undefined) {
      setError(result.error)
      if (result.error) {
        if (result.error.field === 'pwd' && result.error.highlightBox !== false) {
          clearSavedPasswordState(false)
        }
        triggerMood('bad')
      }
    } else if (result.ok) {
      setError(null)
    }
    if (result.startResendCooldown) startResendCooldown(60)
    if (result.ok) triggerMood('good')
    if (result.toast) props.onNotify?.(result.toast)
    if (result.focusField) focusField(result.focusField)
  }

  function switchAuthMode(next: LoginAuthMode) {
    if (busy) return
    requestGenerationRef.current += 1
    inFlightGenerationRef.current = null
    setBusyAction(null)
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

  function goToStep(
    nextStep: LoginStep,
    focus?: LoginFieldId,
    options?: { readonly purpose?: '' | 'fp' | '2fa'; readonly mode?: LoginAuthMode; readonly allowWhileBusy?: boolean },
  ) {
    if (busy && !options?.allowWhileBusy) return
    requestGenerationRef.current += 1
    inFlightGenerationRef.current = null
    setBusyAction(null)
    setStep(resolveEffectiveStep(site, nextStep))
    if (options?.mode) setMode(resolveEffectiveMode(site, codeLoginEnabled, options.mode))
    if (options?.purpose !== undefined) setCodePurpose(options.purpose)
    setError(null)
    setHint(null)
    setCode('')
    if (nextStep === 'fp' || nextStep === 'in') {
      clearResetDraft()
    }
    focusField(focus)
  }

  function openForgotPasswordStep() {
    if (busy) return
    const normalized = normalizeEmailInput(email)
    signInDraftRef.current = { identifier: email, savedPassword, savedPasswordCleared: savedPasswordClearedRef.current }
    if (!normalized.includes('@')) {
      clearSavedPasswordState()
      setEmail('')
    }
    goToStep('fp', 'u')
  }

  function leaveForgotPasswordStep() {
    const draft = signInDraftRef.current
    signInDraftRef.current = null
    const typed = normalizeEmailInput(email)
    // 换填了别的邮箱的，留下新填的；没动过的，连同存着的密码一起放回去。
    if (draft && (typed === '' || typed === normalizeEmailInput(draft.identifier))) {
      setEmail(draft.identifier)
      setSavedPassword(draft.savedPassword)
      savedPasswordClearedRef.current = draft.savedPasswordCleared
    }
    goToStep('in', mode === 'pwd' ? 'pwd' : 'u', { allowWhileBusy: true })
  }

  function handleErrorAction(action: LoginErrorAction) {
    if (busy) return
    if (action.kind === 'forgot-password') {
      // 链接失效后退回发邮件这一步，不覆盖从登录页进来时留的账号。
      if (step === 'lnk' || step === 'npw') goToStep('fp', 'u')
      else openForgotPasswordStep()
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
    if (action.kind === 'restart-app') {
      props.onRestartApp?.()
      return
    }
    if (action.kind === 'network-settings') {
      props.onOpenNetworkSettings?.()
      return
    }
    if (action.kind === 'open-website') {
      props.onOpenWebsite?.('two-factor', normalizeEmailInput(email))
    }
  }

  function renderErrorAction(action?: LoginErrorAction): ReactNode {
    if (!action || (action.kind === 'network-settings' && !props.onOpenNetworkSettings)) return null
    return (
      <button type="button" className="xm-link" disabled={busy} onClick={() => handleErrorAction(action)}>
        {action.label}
        {action.external && <Icon name="arrow-up-right" size={15} />}
      </button>
    )
  }

  function buildErrorContent(err: LoginErrorState): ReactNode {
    if (!err.action && !err.problemCode) return err.message
    return (
      <>
        {err.message}
        {renderErrorAction(err.action)}
        <ProblemCode code={err.problemCode} />
      </>
    )
  }

  function resolveFallbackErrorTarget(): Exclude<LoginFieldId, 'iv'> | undefined {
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

  function resolveCallbackFailureMessage(): string {
    return typeof navigator !== 'undefined' && navigator.onLine === false
      ? offlineFailureMessage
      : requestFailureMessage
  }

  function surfaceCallbackFailure(message = requestFailureMessage, field?: Exclude<LoginFieldId, 'iv'>) {
    const targetField = field ?? resolveFallbackErrorTarget()
    setError(message === offlineFailureMessage
      ? buildLoginNetworkError(message, targetField)
      : { message, field: targetField, highlightBox: false })
    triggerMood('bad')
  }

  async function runHostAction(options: {
    readonly action: LoginBusyAction
    readonly field?: Exclude<LoginFieldId, 'iv'>
    readonly clearErrorBefore?: boolean
    readonly clearCodeWhenNoError?: boolean
    readonly focusOnFailure?: LoginFieldId
    readonly run?: () => LoginActionResult | Promise<LoginActionResult | 'cancelled'>
  }) {
    if (inFlightGenerationRef.current !== null || busy) return
    const clearUnconfirmedCode = options.action === 'verify' && codePurpose !== '2fa'
    if (!options.run) {
      if (clearUnconfirmedCode) setCode('')
      surfaceCallbackFailure(resolveCallbackFailureMessage(), options.field)
      if (options.focusOnFailure) focusField(options.focusOnFailure)
      return
    }
    const generation = requestGenerationRef.current
    inFlightGenerationRef.current = generation
    setBusyAction(options.action)
    if (options.clearErrorBefore) setError(null)
    try {
      const hostResult = await options.run()
      if (generation !== requestGenerationRef.current || hostResult === 'cancelled') return
      if (isEmptyActionResult(hostResult)) {
        if (hostResult?.clearSavedPassword) clearSavedPasswordState(true)
        if (clearUnconfirmedCode) setCode('')
        surfaceCallbackFailure(requestFailureMessage, options.field)
        if (options.focusOnFailure) focusField(options.focusOnFailure)
        return
      }
      if (options.clearCodeWhenNoError && !hostResult.error) setCode('')
      // 只有输入本身有错才清空。服务忙或没收到答复时等客户决定是否重试。
      if (options.action === 'verify' && hostResult.error && !keepVerificationCode(hostResult.error)) setCode('')
      applyResult(hostResult)
    } catch {
      if (generation !== requestGenerationRef.current) return
      const message = resolveCallbackFailureMessage()
      if (clearUnconfirmedCode && message !== offlineFailureMessage) setCode('')
      surfaceCallbackFailure(message, options.field)
      if (options.focusOnFailure) focusField(options.focusOnFailure)
    } finally {
      if (inFlightGenerationRef.current === generation) {
        inFlightGenerationRef.current = null
      }
      if (generation === requestGenerationRef.current) {
        setBusyAction(null)
      }
    }
  }

  async function handleSubmitAction() {
    if (inFlightGenerationRef.current !== null || busy) return
    const currentPassword = step === 'in' ? password : newPassword
    const useSavedPassword = step === 'in' && mode === 'pwd' && savedPassword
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
      useSavedPassword,
    }
    const evaluation = evaluateLocalLoginSubmit(payload, {
      codeLoginEnabled,
      savedPasswordActive: savedPassword,
      resetLinkDraft,
      passwordMinLength,
      passwordMaxLength,
    })
    setEmail(evaluation.normalizedIdentifier)

    if (!evaluation.valid) {
      applyResult(evaluation.result)
      return
    }

    const onSubmit = props.onSubmit
    await runHostAction({
      action: 'submit',
      run: onSubmit ? () => onSubmit({ ...payload, identifier: evaluation.normalizedIdentifier }) : undefined,
    })
  }

  async function handleVerifyOtp(nextCode: string) {
    const purpose = codePurpose === '2fa' ? 'two-factor' : codePurpose === 'fp' ? 'reset' : 'login'
    const onVerifyCode = props.onVerifyCode
    await runHostAction({
      action: 'verify',
      field: 'c6',
      clearErrorBefore: true,
      focusOnFailure: 'c6',
      run: onVerifyCode ? () => onVerifyCode(nextCode, purpose) : undefined,
    })
  }

  async function handleResendCode() {
    const targetField: Exclude<LoginFieldId, 'iv'> = step === 'lnk' ? 'lnk' : 'c6'
    const purpose = step === 'lnk' || codePurpose === 'fp' ? 'reset' : step === 'new' ? 'register' : 'login'
    const onSendCode = props.onSendCode
    await runHostAction({
      action: 'resend',
      field: targetField,
      clearCodeWhenNoError: true,
      run: onSendCode ? () => onSendCode(normalizeEmailInput(email), purpose) : undefined,
    })
  }

  async function handlePasteResetClick() {
    if (busy) return
    const generation = requestGenerationRef.current
    const isMac = isMacPlatform()
    // The window is never allowed to read the clipboard, so without a host
    // callback the button only puts the cursor in the field and says which keys paste.
    let text: string | null = null
    if (props.onPasteResetLink) {
      try {
        text = await props.onPasteResetLink()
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
    props.onNotify?.(isMac ? '请按 ⌘V 粘贴' : '请按 Ctrl V 粘贴')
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
    const onSelectSavedAccount = props.onSelectSavedAccount
    await runHostAction({
      action: 'saved-account',
      field: 'pwd',
      run: onSelectSavedAccount ? () => onSelectSavedAccount(accountId) : undefined,
    })
  }

  async function handleSkip() {
    await runHostAction({
      action: 'skip',
      field: 'npw',
      run: props.onSkipSetPassword,
    })
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (canRetryCode) void handleVerifyOtp(code)
    else void handleSubmitAction()
  }

  function handleFormKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    updateCapsFromEvent(event)
    // 失败可能在松开回车前就返回，不能把长按产生的重复按键当作又一次重试。
    if (event.key === 'Enter' && (isImeComposing(event) || event.repeat)) {
      event.preventDefault()
    }
  }

  function handleCodeChange(nextCode: string) {
    // 满六位后多按的键会被截掉，不能拿同一组验证码自动再试一次。
    if (canRetryCode && nextCode === code) return
    setCode(nextCode)
    if (nextCode || canRetryCode) setError(null)
    if (nextCode.length < 6) return
    if (step === 'new') {
      focusField('nm')
      return
    }
    void handleVerifyOtp(nextCode)
  }

  // 发送的时候只用 aria-disabled：真的 disabled 会让键盘的光标丢掉。连点由 runHostAction 挡住。
  function renderResendButton() {
    return (
      <button
        type="button"
        className="xm-link"
        disabled={(busy && !resendingCode) || undefined}
        aria-disabled={resendingCode || undefined}
        aria-busy={resendingCode || undefined}
        onClick={() => void handleResendCode()}
      >
        {resendingCode ? '正在发送' : '重新发送'}
      </button>
    )
  }

  function renderResendRow(targetEmail: string) {
    return (
      <div className="login-code-actions">
        {resendSeconds > 0
          ? <span className="muted">{resendSeconds} 秒后可重新发送</span>
          : renderResendButton()}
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
          {renderResendButton()}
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
        disabled={busy}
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

  function openLegalDocument(id: LoginLegalDocument['id']) {
    const matched = legalDocuments?.find((doc) => doc.id === id)
    if (matched) {
      setLegalDialogId(matched.id)
      return
    }
    props.onOpenWebsite?.(id, normalizeEmailInput(email))
  }

  function renderAgreement(verb: string) {
    return (
      <p className="login-agreement">
        {verb}即表示同意
        <button type="button" className="xm-link" onClick={() => openLegalDocument('terms')}>《用户协议》</button>
        和
        <button type="button" className="xm-link" onClick={() => openLegalDocument('privacy')}>《隐私政策》</button>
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
    const otherBusy = busy && !submittingForm
    return (
      <Button
        variant="primary"
        type="submit"
        disabled={otherBusy || undefined}
        className={classNames('login-submit', submittingForm && 'busy')}
        aria-disabled={submittingForm || undefined}
        aria-busy={submittingForm || undefined}
        onClick={(event) => {
          if (busy || (canRetryCode && isRepeatedClick(event))) event.preventDefault()
        }}
      >
        {submittingForm ? busyLabel : idleLabel}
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
          {renderSubmitButton('登录', '正在登录')}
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
                disabled={busy}
                aria-selected={mode === 'code'}
                onClick={() => switchAuthMode('code')}
              >
                验证码登录
              </button>
              <button
                type="button"
                role="tab"
                disabled={busy}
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
              <button type="button" className="xm-link" disabled={busy} onClick={() => switchAuthMode('pwd')}>登录</button>
            </p>
          </>
        ) : (
          <>
            <h1>登录星芒 AI</h1>
            <p className="login-subtitle">
              还没有账号？
              <button type="button" className="xm-link" disabled={busy} onClick={() => switchAuthMode('reg')}>注册</button>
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
            {renderSubmitButton('获取验证码', '正在发送')}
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
            {renderSubmitButton('登录', '正在登录')}
            {renderSavedAccounts()}
          </>
        )}
      </>
    )
  }

  function renderReturnButton(onReturn?: () => void, accountName?: string) {
    return (
      <Button variant="quiet" className={accountName ? 'login-return' : 'login-back'} disabled={verifyingSignIn || undefined} onClick={() => {
        // 主程序已在验证时不能取消切号。同一轮提交后，按钮还没重画也要挡住。
        if (verifyingSignIn || (!busy && inFlightGenerationRef.current !== null)) return
        onReturn?.()
      }}>
        <Icon name="chevron-left" size={17} />
        {accountName ? `返回 ${accountName}` : '返回'}
      </Button>
    )
  }

  function renderCodeStep() {
    const twoFactor = codePurpose === '2fa'
    const codeFieldError = errorForTarget('c6')
    return (
      <>
        {renderReturnButton(() => {
          if (twoFactor) props.onLeaveTwoFactor?.()
          goToStep('in', mode === 'pwd' ? 'pwd' : 'u', { purpose: '', allowWhileBusy: true })
        })}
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
        {verifyingOtp ? (
          <div className="xm-field-error loading" role="status">正在验证</div>
        ) : (
          <div className="xm-field-error" role="alert">{codeFieldError && (codeFieldError.message || codeFieldError.action) ? buildErrorContent(codeFieldError) : null}</div>
        )}
        {twoFactor ? (
          <div className="login-code-actions">
            <button type="button" className="xm-link" disabled={busy} onClick={() => goToStep('bak', 'bk')}>使用备用码</button>
          </div>
        ) : (
          renderResendRow(email)
        )}
        {canRetryCode && renderSubmitButton('重试验证', '正在验证')}
      </>
    )
  }

  function renderBackupCodeStep() {
    return (
      <>
        {renderReturnButton(() => goToStep('code', 'c6', { purpose: '2fa' }))}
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
        {renderSubmitButton('登录', '正在登录')}
      </>
    )
  }

  function renderForgotPasswordStep() {
    return (
      <>
        <Button variant="quiet" className="login-back" onClick={leaveForgotPasswordStep}>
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
        {renderSubmitButton(codeLoginEnabled ? '获取验证码' : '发送邮件', '正在发送')}
      </>
    )
  }

  function renderResetLinkStep() {
    const lnkError = errorForTarget('lnk')
    const lnkInvalid = Boolean(lnkError && lnkError.highlightBox !== false)
    return (
      <>
        <Button variant="quiet" className="login-back" onClick={() => goToStep('fp', 'u', { allowWhileBusy: true })}>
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
              maxLength={passwordInputMaxLength}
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
            <PasswordRule value={newPassword} minLength={passwordMinLength} maxLength={passwordMaxLength} alert={isSilentInvalid('npw')} />
            <div className="login-submit-gap" />
            {renderSubmitButton('保存并登录', '正在保存')}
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
              <Button disabled={busy} onClick={() => void handlePasteResetClick()}>
                <Icon name="clipboard-paste" size={16} />
                粘贴
              </Button>
            </div>
            <div className="xm-field-error" role="alert">{lnkError && (lnkError.message || lnkError.action) ? buildErrorContent(lnkError) : null}</div>
            {renderDelayedNotice(
              email,
              '未收到邮件？请确认是否为注册邮箱',
              <button type="button" className="xm-link" disabled={busy} onClick={() => goToStep('fp', 'u')}>更换邮箱</button>,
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
          maxLength={passwordInputMaxLength}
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
        <PasswordRule value={newPassword} minLength={passwordMinLength} maxLength={passwordMaxLength} alert={isSilentInvalid('npw')} />
        <div className="login-submit-gap" />
        {renderSubmitButton('保存并登录', '正在保存')}
        <Button variant="quiet" className="login-skip" disabled={busy} aria-busy={skippingSetPassword || undefined} onClick={() => void handleSkip()}>{skippingSetPassword ? '正在跳过' : '跳过'}</Button>
      </>
    )
  }

  function renderRegisterDetailsStep() {
    const c6Error = errorForTarget('c6')
    const nmFeedback = resolveFieldFeedback('nm')

    return (
      <>
        <Button variant="quiet" className="login-back" onClick={() => goToStep('in', mode === 'pwd' ? 'pwd' : 'u', { allowWhileBusy: true })}>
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
              <button type="button" className="xm-link" disabled={busy} onClick={() => goToStep('in', 'pwd', { mode: 'pwd' })}>使用密码登录</button>,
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
                disabled={busy}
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
              maxLength={passwordInputMaxLength}
              value={newPassword}
              feedback={resolveFieldFeedback('npw')}
              invalid={isFieldInvalid('npw')}
              reserveFeedbackSpace={false}
              action={inviteCode === null ? (
                <button
                  type="button"
                  className="xm-link"
                  disabled={busy}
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
            <PasswordRule value={newPassword} minLength={passwordMinLength} maxLength={passwordMaxLength} alert={isSilentInvalid('npw')} />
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
        {renderSubmitButton('注册', '正在注册')}
        {!codeLoginEnabled && renderAgreement('注册')}
        {!codeLoginEnabled && resendSeconds > 0 && (
          <div className="login-already-have">
            已有账号？
            <button type="button" className="xm-link" disabled={busy} onClick={() => goToStep('in', 'pwd', { mode: 'pwd' })}>登录</button>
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
        {props.returningAccountName && renderReturnButton(props.onReturnToAccount, props.returningAccountName)}
        <div className="login-panel-body">
          <ScrollArea flashOnOverflow flashKey={`${site}:${step}:${mode}:${showSavedAccounts}`}>
            <form ref={formRef} className="login-form" noValidate onSubmit={handleFormSubmit} onKeyDown={handleFormKeyDown}>
              {renderStepBody()}
              {props.networkNotice}
            </form>
          </ScrollArea>
        </div>
        <div className="login-footer">
          <Button variant="quiet" onClick={props.onContactSupport}>联系客服</Button>
          {props.onReturnToClassic && !(protectReset && (step === 'code' || step === 'bak')) && (
            <Button
              variant="quiet"
              title="重新打开星芒，切回经典界面"
              aria-disabled={busy || undefined}
              aria-busy={busyAction === 'classic' || undefined}
              onKeyDown={(event) => {
                // 保留焦点时，长按回车会重复点击，忙时按下的空格还可能在取消后才松开。
                if ((event.key === 'Enter' || event.key === ' ') && (event.repeat || busy || inFlightGenerationRef.current !== null)) {
                  event.preventDefault()
                }
              }}
              onClick={() => void runHostAction({ action: 'classic', run: props.onReturnToClassic })}
            >
              切回经典界面
            </Button>
          )}
        </div>
      </section>
      {legalDialogId && legalDocuments && legalDocuments.some((doc) => doc.id === legalDialogId) && (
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
