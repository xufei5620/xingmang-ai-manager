import {
  NewApiAuthenticationError,
  NewApiLoginRejectedError,
  NewApiNetworkError,
  NewApiSessionChangedError,
  NewApiTwoFactorExpiredError,
  loginIssuanceLimitMessage,
  loginRateLimitedMessage,
  loginSessionLimitMessage,
  twoFactorInvalidCodeMessage,
  twoFactorRateLimitedMessage,
  twoFactorUnsupportedMessage,
} from '../new-api-client'
import { staleAccountMessage } from '../account-work-gate'
import { isRecord } from '../input-guards'
import { parseTwoFactorCode } from '../ipc/parsers/account'
import { classifyNetworkFailure, isProxyAuthFailure, networkAuthenticationMessage, networkFailureMessages, proxyAuthRequiredMessage, type NetworkFailureReason } from '../network-failure'
import { RealmAccountError } from '../realm-account'
import { Sub2ApiLoginNetworkError } from '../sub2api-account-client'
import { realmVaultDiskFullMessage, realmVaultKeyStoreRefusedMessage } from '../realm-account-vault'
import type { RealmAccountSiteId } from '../realm-account-service'

// 主进程构建锁定 rootDir 为 electron，本地保持与 xingmang/core/account-contract.ts
// 同构的类型声明，最终由测试文件跨 rootDir 做编译期全量对齐校验。
export type AccountSiteId = 'xm' | 'api'
export type AccountKind = 'xingmang' | 'legacy'
export type AccountActionHint =
  | 'sign-in'
  | 'topup'
  | 'install-tool'
  | 'configure-tool'
  | 'choose-other-payment'
  | 'retry'
  | 'restart-app'
  | 'none'

export type AccountErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  | 'INVALID_CREDENTIALS'
  | 'TWO_FACTOR_REQUIRED'
  | 'TWO_FACTOR_INVALID_CODE'
  | 'TWO_FACTOR_EXPIRED'
  | 'REGISTRATION_DISABLED'
  | 'EMAIL_CODE_REQUIRED'
  | 'EMAIL_CODE_INVALID'
  | 'ACCOUNT_ALREADY_EXISTS'
  | 'PASSWORD_RESET_UNSUPPORTED'
  | 'SAVED_ACCOUNT_NOT_FOUND'
  | 'SAVED_ACCOUNT_EXPIRED'
  | 'ACTIVE_ACCOUNT_CANNOT_REMOVE'
  | 'PASSWORD_CHANGE_UNCONFIRMED'
  | 'LOGIN_DEVICE_NOT_FOUND'
  | 'SESSION_EXPIRED'
  | 'UNSUPPORTED'
  | 'BUSY'
  | 'NETWORK_ERROR'
  | 'SERVER_ERROR'

export interface AccountLease {
  readonly siteId: AccountSiteId
  readonly userId: number
  readonly sessionRevision: number
}

export interface AccountDomainError {
  readonly code: AccountErrorCode
  readonly customerMessage: string
  readonly retryable: boolean
  readonly actionHint?: AccountActionHint
  readonly storedCredentialUnavailable?: true
}

export type AccountResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: AccountDomainError }

export interface AccountCapabilities {
  readonly accountKind: AccountKind
  readonly supportsPasswordLogin: boolean
  readonly supportsVerificationCodeLogin: boolean
  readonly supportsRegistration: boolean
  readonly requiresRegistrationEmailCode: boolean
  readonly supportsPasswordReset: boolean
  readonly supportsTwoFactorLogin: boolean
  readonly supportsSavedAccountSwitch: boolean
  readonly supportsDisplayNameUpdate: boolean
  readonly supportsChangePassword: boolean
  readonly supportsPersistentSession: boolean
  readonly supportsRememberLogin: boolean
  readonly supportsLoginDevices: boolean
  readonly passwordMinLength: number
  readonly passwordMaxLength: number
}

export interface AccountCapabilitiesSnapshot {
  readonly capabilities: AccountCapabilities
  readonly refreshedAt: string
}

export interface AccountBasicProfile {
  readonly userId: number
  readonly username: string
  readonly displayName: string | null
  readonly group: string | null
}

export interface AccountProfileSnapshot {
  readonly userId: number
  readonly username: string
  readonly displayName: string | null
  readonly email: string | null
  readonly group: string | null
  readonly updatedAt: string
}

export interface AccountRestoringSnapshot {
  readonly userId: number | null
  readonly retrying: boolean
  readonly customerMessage: string
}

export type AccountSessionExpiredReason = 'sessionExpired' | 'passwordChanged' | 'sessionRevoked'

export interface AccountSessionExpiredNotice {
  readonly expiredUserId: number | null
  readonly identifierHint: string | null
  readonly reason: AccountSessionExpiredReason
  readonly customerMessage: string
}

export interface AccountPendingTwoFactorState {
  readonly required: true
  readonly identifierHint: string
  readonly expiresAt: string
  readonly customerMessage: string
}

export interface AccountSessionSnapshot {
  readonly authenticated: boolean
  readonly sessionRevision: number
  readonly lease: AccountLease | null
  readonly account: AccountBasicProfile | null
  readonly restoring: AccountRestoringSnapshot | null
  readonly expiredNotice: AccountSessionExpiredNotice | null
  readonly pendingTwoFactor: AccountPendingTwoFactorState | null
  readonly sessionOnly: boolean
  readonly pendingNewPasswordSetup: boolean
  readonly capabilities: AccountCapabilities
}

export interface AccountSavedEntry {
  readonly savedAccountId: string
  readonly userId: number
  readonly username: string
  readonly displayName: string | null
  readonly isCurrent: boolean
  readonly sessionExpired: boolean
  readonly updatedAt: string
}

export interface AccountRememberedLoginSnapshot {
  readonly identifier: string | null
  readonly hasStoredCredential: boolean
}

export type AccountLoginOutcome =
  | {
      readonly status: 'authenticated'
      readonly session: AccountSessionSnapshot
    }
  | {
      readonly status: 'two-factor-required'
      readonly expiresAt: string
      readonly customerMessage: string
    }

export interface AccountLogoutResult {
  readonly loggedOut: true
  readonly sessionRevision: number
}

export interface AccountCodeSentResult {
  readonly sent: true
  readonly cooldownSeconds: number
  readonly customerMessage: string
}

export type AccountRegisterResult =
  | {
      readonly status: 'signed-in'
      readonly session: AccountSessionSnapshot
      readonly customerMessage: string
    }
  | {
      readonly status: 'registered-login-failed'
      readonly identifier: string
      readonly failureCode: AccountErrorCode
      readonly customerMessage: string
    }

export type AccountResetPasswordResult =
  | {
      readonly status: 'signed-in'
      readonly session: AccountSessionSnapshot
      readonly customerMessage: string
    }
  | {
      readonly status: 'needs-two-factor'
      readonly expiresAt: string
      readonly customerMessage: string
    }
  | {
      readonly status: 'newPasswordApplyFailed'
      readonly activeCredentialKind: 'temporary' | 'new' | 'unknown'
      readonly authenticated: boolean
      readonly session: AccountSessionSnapshot | null
      readonly canRetryApplyNewPassword: boolean
      readonly customerMessage: string
    }

export interface AccountChangePasswordResult {
  readonly changed: true
  readonly requiresRelogin: boolean
  readonly sessionRevision: number
  readonly customerMessage: string
}

export interface AccountLoginDevice {
  readonly deviceSessionId: string
  readonly current: boolean
  readonly loginMethod: string
  readonly ip: string
  readonly userAgent: string
  readonly createdAt: string
  readonly lastActiveAt: string
  readonly expiresAt: string
}

export interface AccountRevokeLoginDeviceResult {
  readonly revokedDeviceSessionId: string
  readonly current: boolean
  readonly sessionRevision: number
}

export interface AccountRevokeOtherLoginDevicesResult {
  readonly revokedCount: number
}

export type AccountDomainEvent =
  | { readonly type: 'session-changed'; readonly sessionRevision: number; readonly session: AccountSessionSnapshot }
  | { readonly type: 'profile-changed'; readonly sessionRevision: number; readonly profile: AccountProfileSnapshot }
  | { readonly type: 'saved-accounts-changed'; readonly sessionRevision: number; readonly items: readonly AccountSavedEntry[] }
  | { readonly type: 'session-expired'; readonly sessionRevision: number; readonly notice: AccountSessionExpiredNotice }
  | { readonly type: 'two-factor-required'; readonly sessionRevision: number; readonly pending: AccountPendingTwoFactorState }
  | { readonly type: 'account-scope-reset'; readonly sessionRevision: number; readonly lease: AccountLease | null }

export interface ParsedAccountLoginInput {
  readonly useStoredCredential: boolean
  readonly identifier?: string
  readonly loginPassword?: string
  readonly rememberLogin?: boolean
  readonly turnstileToken?: string
}

export interface ParsedAccountTwoFactorInput {
  readonly twoFactorCode: string
}

export interface ParsedAccountReauthenticateInput {
  readonly identifier?: string
  readonly savedAccountId?: string
  readonly loginPassword: string
  readonly turnstileToken?: string
}

export const controlCharPattern = /[\u0000-\u001f\u007f]/

const defaultMessages: Record<AccountErrorCode, string> = {
  UNAUTHENTICATED: '当前未登录任何账号，请先登录。',
  ACCOUNT_SWITCHED: '账号已变化，请在原账号中核对操作结果。',
  INVALID_INPUT: '请检查填写的账号信息。',
  INVALID_CREDENTIALS: '账号或密码不正确，请核对后重试。',
  TWO_FACTOR_REQUIRED: '当前账号需要完成两步验证。',
  TWO_FACTOR_INVALID_CODE: '两步验证码错误或已过期，请核对验证器中的最新验证码后重试。',
  TWO_FACTOR_EXPIRED: '两步验证已超时或尚未发起，请重新输入密码登录。',
  REGISTRATION_DISABLED: '当前账号暂未开放自助注册。',
  EMAIL_CODE_REQUIRED: '请先输入邮箱验证码。',
  EMAIL_CODE_INVALID: '邮箱验证码无效或已过期，请核对后重试。',
  ACCOUNT_ALREADY_EXISTS: '该邮箱已注册过账号，请直接用密码登录。',
  PASSWORD_RESET_UNSUPPORTED: '当前账号暂不支持在客户端内重置密码。',
  SAVED_ACCOUNT_NOT_FOUND: '未找到对应的本机已保存账号记录。',
  SAVED_ACCOUNT_EXPIRED: '该已保存账号的登录已失效，请重新输入密码登录。',
  ACTIVE_ACCOUNT_CANNOT_REMOVE: '请先退出当前正在使用的账号，再移除本机记录。',
  PASSWORD_CHANGE_UNCONFIRMED: '修改密码请求已发出，但暂未确认是否生效，请重新登录核对。',
  LOGIN_DEVICE_NOT_FOUND: '未找到对应的登录设备记录。',
  SESSION_EXPIRED: '登录已失效，请重新登录。',
  UNSUPPORTED: '当前账号暂不支持这项操作。',
  BUSY: '账号状态正在处理中，请稍后重试。',
  NETWORK_ERROR: '暂时连不上账号服务，请检查网络后重试。',
  SERVER_ERROR: '账号服务暂时无法响应，请稍后重试。',
}

export const otherAccountMessage = '重新登录仅限当前失效或在线账号，切换其他账号请使用切换账号入口。'

export class AccountAdapterError extends Error {
  constructor(
    readonly code: AccountErrorCode,
    message = defaultMessages[code],
    readonly options: { readonly retryable?: boolean; readonly actionHint?: AccountActionHint } = {},
  ) {
    super(message)
  }
}

export function rejectAccount(
  code: AccountErrorCode,
  message?: string,
  options: { readonly retryable?: boolean; readonly actionHint?: AccountActionHint } = {},
): never {
  throw new AccountAdapterError(code, message, options)
}

export function accountErr(
  code: AccountErrorCode,
  customerMessage = defaultMessages[code],
  options: { readonly retryable?: boolean; readonly actionHint?: AccountActionHint } = {},
): AccountResult<never> {
  return {
    ok: false,
    error: {
      code,
      customerMessage,
      retryable: options.retryable ?? false,
      ...(options.actionHint !== undefined ? { actionHint: options.actionHint } : {}),
    },
  }
}

export function accountOk<T>(data: T): AccountResult<T> {
  return { ok: true, data }
}

export function toUiSiteId(siteId: unknown): AccountSiteId {
  if (siteId === 'solov') return 'xm'
  if (siteId === 'solov-api') return 'api'
  return rejectAccount('UNSUPPORTED')
}

// 三句都跟经典界面 src/renderer-v2/features/auth/state.ts 说的一样；主进程不 import src，有意重复。
export const macKeychainRefusedMessage = 'Mac 钥匙串未授权，星芒无法读取本机登录信息，已保存的账号不受影响。请点击「重新打开星芒」，在钥匙串弹窗中输入本机开机密码并点击「始终允许」。如持续提示密码错误，请尝试以前使用的开机密码。'
export const accountDiskFullMessage = '系统盘空间不足，请清理后再登录。'
export const accountStorageUnreadableMessage = '暂时无法读取本机登录信息，已保存的数据不受影响。请完全退出并重新打开星芒；如仍有问题，请联系客服。'

/** 本机存的账号读写不了：客户要做的事不一样，三种分开说。 */
function toStorageFailure(cause: RealmAccountError, platform: NodeJS.Platform): AccountResult<never> {
  // Mac 上点了「拒绝」，这次运行里系统不会再问，只有重新打开才会再弹一次框。
  if (platform === 'darwin' && cause.message === realmVaultKeyStoreRefusedMessage) {
    return accountErr('SERVER_ERROR', macKeychainRefusedMessage, { actionHint: 'restart-app' })
  }
  if (cause.message === realmVaultDiskFullMessage) return accountErr('SERVER_ERROR', accountDiskFullMessage)
  return accountErr('SERVER_ERROR', accountStorageUnreadableMessage)
}

// 仅主进程在生成登录编号时需要分类。按本次失败关联，不传底层异常，也不用从给客户看的字反推。
const networkReasons = new WeakMap<AccountDomainError, NetworkFailureReason>()

export function accountNetworkReason(error: AccountDomainError): NetworkFailureReason | undefined {
  return networkReasons.get(error)
}

function networkFailure(reason: NetworkFailureReason | null, guidance?: 'proxy-auth' | 'network-auth'): AccountResult<never> {
  if (reason === 'serviceUnavailable') {
    return accountErr('SERVER_ERROR', networkFailureMessages.serviceUnavailable, { retryable: true, actionHint: 'retry' })
  }
  const customerMessage = guidance === 'network-auth' ? networkAuthenticationMessage
    : reason === 'proxy' && guidance === 'proxy-auth' ? proxyAuthRequiredMessage
    : reason ? networkFailureMessages[reason] : defaultMessages.NETWORK_ERROR
  const error: AccountDomainError = { code: 'NETWORK_ERROR', customerMessage, retryable: true, actionHint: 'retry' }
  if (reason) networkReasons.set(error, reason)
  return { ok: false, error }
}

export function toAccountFailure(
  cause: unknown,
  options: { readonly readOnly?: boolean; readonly platform?: NodeJS.Platform } = {},
): AccountResult<never> {
  const readOnly = options.readOnly === true
  if (cause instanceof AccountAdapterError) {
    return accountErr(cause.code, cause.message, cause.options)
  }
  if (cause instanceof NewApiTwoFactorExpiredError) {
    return accountErr('TWO_FACTOR_EXPIRED', defaultMessages.TWO_FACTOR_EXPIRED, { actionHint: 'sign-in' })
  }
  if (cause instanceof NewApiLoginRejectedError) {
    return accountErr('INVALID_CREDENTIALS', defaultMessages.INVALID_CREDENTIALS, { actionHint: 'sign-in' })
  }
  if (cause instanceof NewApiSessionChangedError) {
    return accountErr('ACCOUNT_SWITCHED')
  }
  if (cause instanceof NewApiAuthenticationError) {
    return accountErr('SESSION_EXPIRED', defaultMessages.SESSION_EXPIRED, { actionHint: 'sign-in' })
  }
  if (cause instanceof Sub2ApiLoginNetworkError || (cause instanceof NewApiNetworkError && cause.message === networkAuthenticationMessage)) {
    return networkFailure(cause.reason, 'network-auth')
  }
  if (cause instanceof NewApiNetworkError) {
    return networkFailure(cause.reason, cause.message.startsWith(proxyAuthRequiredMessage) ? 'proxy-auth' : undefined)
  }
  if (cause instanceof RealmAccountError) {
    switch (cause.code) {
      case 'STALE':
      case 'ABORTED':
        return accountErr('ACCOUNT_SWITCHED')
      case 'BUSY':
        return accountErr('BUSY', '账号切换或恢复正在进行，请稍后重试。', { retryable: true, actionHint: 'retry' })
      case 'LOGIN_REJECTED':
        return accountErr('INVALID_CREDENTIALS', defaultMessages.INVALID_CREDENTIALS, { actionHint: 'sign-in' })
      case 'TWO_FACTOR_REQUIRED':
        return accountErr('UNSUPPORTED', '当前账号需要前往官网完成双重验证后再登录。')
      case 'SAVED_EXPIRED':
        return accountErr('SAVED_ACCOUNT_EXPIRED', defaultMessages.SAVED_ACCOUNT_EXPIRED, { actionHint: 'sign-in' })
      case 'UNAUTHORIZED':
        return accountErr('SESSION_EXPIRED', defaultMessages.SESSION_EXPIRED, { actionHint: 'sign-in' })
      case 'SIGNED_OUT':
        return accountErr('UNAUTHENTICATED', defaultMessages.UNAUTHENTICATED, { actionHint: 'sign-in' })
      case 'UNAVAILABLE':
        return accountErr('SERVER_ERROR', networkFailureMessages.serviceUnavailable, { retryable: true, actionHint: 'retry' })
      case 'TIMEOUT':
        return networkFailure('timeout')
      case 'NETWORK':
        return networkFailure(classifyNetworkFailure(cause.cause), isProxyAuthFailure(cause.cause) ? 'proxy-auth' : undefined)
      case 'UNSUPPORTED':
      case 'DISABLED':
      case 'OTHER_PACKAGE':
        return accountErr('UNSUPPORTED')
      case 'INVALID':
        return accountErr('INVALID_INPUT')
      case 'OTHER_ACCOUNT':
        return accountErr('INVALID_INPUT', otherAccountMessage)
      case 'ACCOUNT_LIMIT':
        return accountErr('SERVER_ERROR', '本机保存的账号数量已达上限，请先移除旧记录后再登录。')
      case 'STORAGE':
        return toStorageFailure(cause, options.platform ?? process.platform)
      case 'PROTOCOL':
        return accountErr('SERVER_ERROR')
    }
  }
  if (cause instanceof Error) {
    if (cause.message === twoFactorInvalidCodeMessage) {
      return accountErr('TWO_FACTOR_INVALID_CODE', defaultMessages.TWO_FACTOR_INVALID_CODE, { retryable: true, actionHint: 'retry' })
    }
    if (cause.message === twoFactorUnsupportedMessage) {
      return accountErr('UNSUPPORTED', '当前账号开启的双重验证方式暂不支持在客户端内完成。')
    }
    if (cause.message === twoFactorRateLimitedMessage) {
      return accountErr('BUSY', '两步验证尝试过于频繁，请稍后重试。', { retryable: true, actionHint: 'retry' })
    }
    if (cause.message === loginRateLimitedMessage) {
      return accountErr('BUSY', '登录尝试过于频繁，请稍后重试。', { retryable: true, actionHint: 'retry' })
    }
    if (cause.message === loginIssuanceLimitMessage) {
      return accountErr('BUSY', '该账号近期登录次数过多，请数小时后重试。', { retryable: false })
    }
    if (cause.message === loginSessionLimitMessage) {
      return accountErr('BUSY', '该账号同时登录的设备过多，请先下线部分设备后再登录。', { retryable: false })
    }
    if (cause.message === staleAccountMessage) {
      return accountErr('ACCOUNT_SWITCHED')
    }
  }
  return accountErr('SERVER_ERROR', defaultMessages.SERVER_ERROR, {
    retryable: false,
    ...(readOnly ? { actionHint: 'retry' as const } : {}),
  })
}

export function assertAllowedKeys(raw: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(raw) || Object.keys(raw).some(key => !keys.includes(key))) {
    return rejectAccount('INVALID_INPUT')
  }
  return raw
}

export function parseCleanString(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return rejectAccount('INVALID_INPUT')
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength || controlCharPattern.test(trimmed)) {
    return rejectAccount('INVALID_INPUT')
  }
  return trimmed
}

export function parseRawPassword(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 256 || value.includes('\0')) {
    return rejectAccount('INVALID_INPUT')
  }
  return value
}

export function parseAccountLoginInput(raw: unknown): ParsedAccountLoginInput {
  const fields = assertAllowedKeys(raw, ['identifier', 'loginPassword', 'rememberLogin', 'useStoredCredential', 'turnstileToken'])
  const { identifier, loginPassword, rememberLogin, useStoredCredential, turnstileToken } = fields
  if (rememberLogin !== undefined && typeof rememberLogin !== 'boolean') {
    return rejectAccount('INVALID_INPUT')
  }
  if (useStoredCredential !== undefined && useStoredCredential !== true) {
    return rejectAccount('INVALID_INPUT')
  }
  const parsedTurnstile = turnstileToken === undefined ? undefined : parseCleanString(turnstileToken, 4_096)

  if (useStoredCredential === true) {
    if (loginPassword !== undefined) {
      return rejectAccount('INVALID_INPUT')
    }
    return {
      useStoredCredential: true,
      ...(identifier !== undefined ? { identifier: parseCleanString(identifier, 256) } : {}),
      ...(rememberLogin !== undefined ? { rememberLogin } : {}),
      ...(parsedTurnstile !== undefined ? { turnstileToken: parsedTurnstile } : {}),
    }
  }

  return {
    useStoredCredential: false,
    identifier: parseCleanString(identifier, 256),
    loginPassword: parseRawPassword(loginPassword),
    ...(rememberLogin !== undefined ? { rememberLogin } : {}),
    ...(parsedTurnstile !== undefined ? { turnstileToken: parsedTurnstile } : {}),
  }
}

export function parseAccountTwoFactorInput(raw: unknown): ParsedAccountTwoFactorInput {
  const fields = assertAllowedKeys(raw, ['twoFactorCode'])
  try {
    return { twoFactorCode: parseTwoFactorCode(fields.twoFactorCode) }
  } catch {
    return rejectAccount('INVALID_INPUT', '请输入有效的两步验证码。')
  }
}

export function parseAccountReauthenticateInput(raw: unknown): ParsedAccountReauthenticateInput {
  const fields = assertAllowedKeys(raw, ['identifier', 'savedAccountId', 'loginPassword', 'turnstileToken'])
  const loginPassword = parseRawPassword(fields.loginPassword)
  const identifier = fields.identifier === undefined ? undefined : parseCleanString(fields.identifier, 256)
  const savedAccountId = fields.savedAccountId === undefined ? undefined : parseCleanString(fields.savedAccountId, 128)
  const turnstileToken = fields.turnstileToken === undefined ? undefined : parseCleanString(fields.turnstileToken, 4_096)
  return {
    loginPassword,
    ...(identifier !== undefined ? { identifier } : {}),
    ...(savedAccountId !== undefined ? { savedAccountId } : {}),
    ...(turnstileToken !== undefined ? { turnstileToken } : {}),
  }
}

export function createAccountScope(readRevision: () => number | undefined) {
  const listeners = new Set<(event: AccountDomainEvent) => void>()
  let disposed = false

  function revision(): number {
    const value = readRevision()
    if (value === undefined || !Number.isSafeInteger(value) || value < 0) {
      return rejectAccount('ACCOUNT_SWITCHED')
    }
    return value
  }

  function emit(event: AccountDomainEvent): void {
    for (const listener of [...listeners]) {
      if (disposed) break
      let nowRevision: number
      try {
        nowRevision = revision()
      } catch {
        break
      }
      if (nowRevision !== event.sessionRevision) break
      if (!listeners.has(listener)) continue
      try {
        listener(structuredClone(event))
      } catch {
        // 观察者异常不得影响已提交的状态迁移。
      }
    }
  }

  function subscribe(listener: (event: AccountDomainEvent) => void): () => void {
    if (!disposed) listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function dispose(): void {
    disposed = true
    listeners.clear()
  }

  return {
    revision,
    emit,
    subscribe,
    dispose,
    isDisposed: () => disposed,
  }
}
