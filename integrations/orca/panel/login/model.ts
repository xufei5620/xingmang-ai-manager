import type {
  AccountLoginResult,
  AccountSessionState,
  AccountSiteId,
  AccountStatus,
  XingmangApi,
} from '../../../../electron/ipc-contract'
import { matchAccountError } from '../../../../src/renderer-v2/features/auth/account-errors'
import {
  accountSources,
  authFailure,
  requiresBrowserAuthentication,
  sessionMatchesLogin,
  validateRegistration,
  type RegistrationDraft,
} from '../../../../src/renderer-v2/features/auth/state'

export function registrationAvailable(site: AccountSiteId, status: AccountStatus | null) {
  return site === 'solov' && status?.registerEnabled === true && status.passwordRegisterEnabled === true
    && status.turnstileCheckEnabled === false && typeof status.emailVerificationEnabled === 'boolean'
}

export type FormErrors = Partial<Record<keyof RegistrationDraft, string>>

export function registrationErrors(draft: RegistrationDraft, verification: boolean, sent: boolean): FormErrors {
  // The shared field validator deliberately leaves agreement to the caller.
  const errors: FormErrors = validateRegistration(draft, verification, sent)
  if (!draft.agreed) errors.agreed = '请先同意用户协议和隐私政策。'
  return errors
}

export async function checkedSession(
  api: Pick<XingmangApi, 'getAccountSession'>,
  result: AccountLoginResult,
  site: AccountSiteId,
): Promise<AccountSessionState | null> {
  const realmId = site === 'solov' ? 'xm-account' : 'api-account'
  if (!result.account || (result.siteId && site !== result.siteId) || (result.realmId && realmId !== result.realmId)) return null
  try {
    const live = await api.getAccountSession()
    if (!sessionMatchesLogin(live, result, site) || (live.realmId && live.realmId !== realmId)) return null
    return live
  } catch {
    return null
  }
}

export type Operation = '登录' | '两步验证' | '注册' | '发送验证码'

// Only fixed copy may reach the panel. The generic IPC fallback can contain
// server text, which may echo a submitted field or other private information.
export function failureMessage(error: unknown, action: Operation, site: AccountSiteId) {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (/turnstile|人机验证/i.test(message) || (action === '登录' && requiresBrowserAuthentication(error))) {
    return `客户端暂不支持此验证方式。请在浏览器访问 ${accountSources[site].website} 完成验证。`
  }
  if (action === '两步验证' && message.includes('验证码错误或已过期')) return '验证码无效或已过期，请重新输入。'
  const known = matchAccountError(error)
  if (known && action !== '发送验证码' && action !== '两步验证' && !known.friendly.includes('找回密码')) return known.friendly
  const { kind } = authFailure(error, action)
  switch (kind) {
    case 'wait': return '请求过于频繁，请稍后重试。'
    case 'offline':
    case 'network':
    case 'unreachable': return '无法连接账号服务，请检查网络后重试。'
    case 'credentials': return '账号或密码不正确，请检查后重试。'
    case 'code': return '验证码无效或已过期，请重新输入。'
    case 'taken': return '用户名或邮箱已被占用，请换一个或直接登录。'
    case 'support': return '账号服务暂不可用，请重启应用或联系客服。'
    default: return `${action}未完成，请稍后重试。`
  }
}
