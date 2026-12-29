import type { AccountDomainService, AccountLoginError, AccountLoginOutcome, AccountSessionSnapshot } from '../../../core/account-contract'
import { buildLoginNetworkError, buildPasswordMismatchError, deriveUsernameFromEmail } from '../../pages/login/login-state'
import type { LoginActionResult, LoginErrorState, LoginPageProps, LoginSite } from '../../pages/login/types'

export interface LoginActionsOptions {
  readonly account: AccountDomainService
  readonly site: LoginSite
  readonly codeLoginEnabled: boolean
  /** 登录成了。返回的结果里已经带着登录状态，不等事件就能进去。 */
  onSignedIn(session: AccountSessionSnapshot): void
}

/** 跟主进程那句话里写的按钮名一样。 */
export const restartAppLabel = '重新打开星芒'

export function describeFailure({ code, customerMessage, actionHint, problemCode }: AccountLoginError, field: LoginErrorState['field']): LoginActionResult {
  const error = { message: customerMessage, field, problemCode }
  if (actionHint === 'restart-app') return { error: { ...error, highlightBox: false, action: { label: restartAppLabel, kind: 'restart-app' } } }
  switch (code) {
    // 连不上不是客户填错了，不标红，填好的和存好的密码都留着。
    case 'NETWORK_ERROR':
      return { error: buildLoginNetworkError(customerMessage, field, problemCode) }
    case 'UNSUPPORTED':
      return { error: { ...error, highlightBox: false, action: { label: '去官网', kind: 'open-website', external: true } } }
    case 'INVALID_INPUT':
    case 'INVALID_CREDENTIALS':
    case 'EMAIL_CODE_REQUIRED':
    case 'EMAIL_CODE_INVALID':
    case 'TWO_FACTOR_INVALID_CODE':
    case 'ACCOUNT_ALREADY_EXISTS':
      return { error, focusField: field }
    default:
      return { error: { ...error, highlightBox: false } }
  }
}

/** 登录页点了什么，换成对账号服务的一次调用，再把结果换成登录页认得的样子。界面这边不留密码。 */
export function createLoginActions({ account, site, codeLoginEnabled, onSignedIn }: LoginActionsOptions): Required<Pick<LoginPageProps, 'onSubmit' | 'onVerifyCode' | 'onSendCode' | 'onSelectSavedAccount'>> {
  let rememberPassword = true

  /** 平常登录不用再说一句“欢迎回来”，进到首页就知道成了；密码重置、注册成功这些才说。 */
  function finish(session: AccountSessionSnapshot, toast?: string): LoginActionResult {
    onSignedIn(session)
    return toast === undefined ? { ok: true } : { ok: true, toast }
  }

  function settleLogin(outcome: AccountLoginOutcome): LoginActionResult {
    if (outcome.status === 'authenticated') return finish(outcome.session)
    return { nextStep: 'code', codePurpose: '2fa', error: null, focusField: 'c6' }
  }

  async function submitTwoFactor(twoFactorCode: string, field: 'c6' | 'bk'): Promise<LoginActionResult> {
    const result = await account.submitTwoFactorCode({ twoFactorCode })
    if (result.ok) return finish(result.data)
    // 等太久了，验证码再对也没用，得从密码重新来。
    if (result.error.code === 'TWO_FACTOR_EXPIRED') return {
      nextStep: 'in', nextMode: 'pwd', codePurpose: '', focusField: 'pwd',
      error: { message: result.error.customerMessage, field: 'pwd', highlightBox: false, problemCode: result.error.problemCode },
    }
    const failure = describeFailure(result.error, field)
    // 登录或账号不匹配也可能在最后一步才被拒绝，不能当成这六位数填错。
    if (field === 'c6' && result.error.code !== 'TWO_FACTOR_INVALID_CODE' && failure.error) {
      return { error: { ...failure.error, highlightBox: false } }
    }
    return failure
  }

  async function sendCode(email: string, purpose: 'register' | 'reset') {
    return purpose === 'register' ? account.sendRegistrationCode({ email }) : account.sendPasswordResetCode({ email })
  }

  return {
    async onSubmit(payload) {
      const { step, mode, identifier, password } = payload
      if (step === 'in') rememberPassword = payload.rememberPassword
      if (step === 'in' && mode === 'pwd') {
        const result = await account.login({
          identifier,
          rememberLogin: rememberPassword,
          ...(payload.useSavedPassword ? { useStoredCredential: true as const } : { loginPassword: password }),
        })
        if (result.ok) return settleLogin(result.data)
        if (result.error.code !== 'INVALID_CREDENTIALS') return describeFailure(result.error, 'pwd')
        if (result.error.storedCredentialUnavailable) {
          return { error: { message: result.error.customerMessage, field: 'pwd', highlightBox: false }, clearSavedPassword: true, focusField: 'pwd' }
        }
        const { problemCode } = result.error
        return payload.useSavedPassword
          ? { error: { message: '已保存的密码不正确，请重新输入', field: 'pwd', problemCode }, clearSavedPassword: true, focusField: 'pwd' }
          : { error: { ...buildPasswordMismatchError(site, codeLoginEnabled), problemCode }, focusField: 'pwd' }
      }
      if (step === 'bak') return submitTwoFactor(payload.backupCode.trim(), 'bk')
      if (step === 'in') {
        const result = await sendCode(identifier, 'register')
        if (result.ok) return { nextStep: 'new', prefillUsername: deriveUsernameFromEmail(identifier), error: null, startResendCooldown: true, focusField: 'c6' }
        if (result.error.code === 'ACCOUNT_ALREADY_EXISTS') return { nextMode: 'pwd', hint: { kind: 'registered', message: '该邮箱已注册，请输入密码登录' }, error: null, focusField: 'pwd' }
        return describeFailure(result.error, 'u')
      }
      if (step === 'fp') {
        const result = await sendCode(identifier, 'reset')
        return result.ok ? { nextStep: 'lnk', error: null, startResendCooldown: true, focusField: 'lnk' } : describeFailure(result.error, 'u')
      }
      if (step === 'new') {
        const result = await account.register({
          username: payload.username.trim(),
          email: identifier,
          registerPassword: password,
          verificationCode: payload.code,
          ...(payload.inviteCode.trim() === '' ? {} : { inviteCode: payload.inviteCode.trim() }),
        })
        if (!result.ok) return describeFailure(result.error, result.error.code === 'EMAIL_CODE_INVALID' || result.error.code === 'EMAIL_CODE_REQUIRED' ? 'c6' : 'nm')
        if (result.data.status === 'signed-in') return finish(result.data.session, '注册成功')
        return { nextStep: 'in', nextMode: 'pwd', hint: { kind: 'registered-unlogged', message: '注册成功，登录未完成，请重试' }, error: null, focusField: 'pwd' }
      }
      if (step === 'lnk' || step === 'npw') {
        const result = await account.resetPassword({ email: identifier, resetInput: payload.resetToken, newLoginPassword: password, rememberLogin: rememberPassword })
        // 链接被识别后，两个入口都只显示新密码框。
        if (!result.ok) {
          if (result.error.code === 'EMAIL_CODE_INVALID') {
            return { error: { message: result.error.customerMessage, field: 'npw', highlightBox: false, action: { kind: 'forgot-password', label: '重新获取' } } }
          }
          return describeFailure(result.error, 'npw')
        }
        const { data } = result
        if (data.status === 'signed-in') return finish(data.session, '密码已重置')
        if (data.status === 'needs-two-factor') return { nextStep: 'code', codePurpose: '2fa', error: null, toast: '请完成两步验证，新密码才会生效', focusField: 'c6' }
        if (data.session?.authenticated) return finish(data.session, data.customerMessage)
        return { nextStep: 'in', nextMode: 'pwd', error: { message: data.customerMessage, field: 'pwd', highlightBox: false }, focusField: 'pwd' }
      }
      return {}
    },

    onVerifyCode: (code) => submitTwoFactor(code, 'c6'),

    async onSendCode(email, purpose) {
      if (purpose === 'login') return {}
      const field = purpose === 'reset' ? 'lnk' as const : 'c6' as const
      const result = await sendCode(email, purpose)
      return result.ok ? { error: null, startResendCooldown: true, focusField: field, toast: '已重新发送，请使用最新邮件' } : describeFailure(result.error, field)
    },

    async onSelectSavedAccount(savedAccountId) {
      const result = await account.switchSavedAccount({ savedAccountId })
      return result.ok ? finish(result.data) : describeFailure(result.error, 'pwd')
    },
  }
}
