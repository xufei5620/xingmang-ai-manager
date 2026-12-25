import type { UiAccountLease, UiResult, UiUnsubscribe } from './common'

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
  | 'SESSION_EXPIRED'
  | 'UNSUPPORTED'
  | 'BUSY'
  | 'NETWORK_ERROR'
  | 'SERVER_ERROR'

/**
 * 当前账号服务支持的能力开关。
 * 界面一律读取此表决定显示或隐藏入口，绝不自行判断账号服务类型。
 */
export interface AccountCapabilities {
  readonly supportsPasswordLogin: boolean
  /** 验证码登录开关：默认 false（当前后端尚未接入登录验证码接口）。 */
  readonly supportsVerificationCodeLogin: boolean
  readonly supportsRegistration: boolean
  readonly requiresRegistrationEmailCode: boolean
  readonly supportsPasswordReset: boolean
  readonly supportsTwoFactorLogin: boolean
  readonly supportsSavedAccountSwitch: boolean
  readonly supportsDisplayNameUpdate: boolean
  /** 改头像能力：当前两套账号后端均未提供头像接口，默认 false。 */
  readonly supportsAvatarUpdate: boolean
  readonly supportsChangePassword: boolean
  /** Windows / macOS 默认持久保存；Linux 缺系统保管后端时为 false（仅当次会话有效）。 */
  readonly supportsPersistentSession: boolean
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
  readonly avatarSupported: boolean
  readonly avatarVersion: string | null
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

/**
 * 登录态快照：严格只包含展示与能力状态，绝不返回密码、验证码或任何凭证正文。
 */
export interface AccountSessionSnapshot {
  readonly authenticated: boolean
  readonly sessionRevision: number
  readonly lease: UiAccountLease | null
  readonly account: AccountBasicProfile | null
  readonly restoring: AccountRestoringSnapshot | null
  readonly expiredNotice: AccountSessionExpiredNotice | null
  readonly pendingTwoFactor: AccountPendingTwoFactorState | null
  readonly sessionOnly: boolean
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

/** 口令字段仅作为入参接收，严禁回显或写入返回体/事件。 */
export interface AccountLoginInput {
  readonly identifier: string
  readonly loginPassword: string
  readonly turnstileToken?: string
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

export interface AccountTwoFactorInput {
  readonly twoFactorCode: string
}

export interface AccountReauthenticateInput {
  readonly identifier?: string
  readonly savedAccountId?: string
  readonly loginPassword: string
  readonly turnstileToken?: string
}

export interface AccountEmailCodeInput {
  readonly email: string
}

export interface AccountCodeSentResult {
  readonly sent: true
  readonly cooldownSeconds: number
  readonly customerMessage: string
}

export interface AccountRegisterInput {
  readonly username: string
  readonly email: string
  readonly registerPassword: string
  readonly verificationCode?: string
  readonly inviteCode?: string
}

export interface AccountRegisterResult {
  readonly registered: true
  readonly customerMessage: string
}

export interface AccountResetPasswordInput {
  readonly email: string
  readonly verificationCode: string
}

/** 按 I3 口径，找回密码返回结果绝不携带明文新密码。 */
export interface AccountResetPasswordResult {
  readonly reset: true
  readonly requiresRelogin: true
  readonly customerMessage: string
}

export interface AccountUpdateDisplayNameInput {
  readonly displayName: string
}

/** 改头像只收不透明素材编号或清空标记，绝不从界面传递本机目录。 */
export interface AccountUpdateAvatarInput {
  readonly assetRef?: string
  readonly clear?: boolean
}

export interface AccountUpdateAvatarResult {
  readonly updated: true
  readonly avatarVersion: string | null
  readonly customerMessage: string
}

export interface AccountChangePasswordInput {
  readonly currentPassword: string
  readonly newPassword: string
}

export interface AccountChangePasswordResult {
  readonly changed: true
  readonly requiresRelogin: true
  readonly sessionRevision: number
  readonly customerMessage: string
}

export interface AccountSwitchSavedInput {
  readonly savedAccountId: string
}

export interface AccountRemoveSavedInput {
  readonly savedAccountId: string
}

export interface AccountLogoutResult {
  readonly loggedOut: true
  readonly sessionRevision: number
}

export type AccountDomainEvent =
  | {
      readonly type: 'session-changed'
      readonly sessionRevision: number
      readonly session: AccountSessionSnapshot
    }
  | {
      readonly type: 'profile-changed'
      readonly sessionRevision: number
      readonly profile: AccountProfileSnapshot
    }
  | {
      readonly type: 'saved-accounts-changed'
      readonly sessionRevision: number
      readonly items: readonly AccountSavedEntry[]
    }
  | {
      readonly type: 'session-expired'
      readonly sessionRevision: number
      readonly notice: AccountSessionExpiredNotice
    }
  | {
      readonly type: 'two-factor-required'
      readonly sessionRevision: number
      readonly pending: AccountPendingTwoFactorState
    }
  | {
      readonly type: 'account-scope-reset'
      readonly sessionRevision: number
      readonly lease: UiAccountLease | null
    }

export interface AccountDomainService {
  getCapabilities(): Promise<UiResult<AccountCapabilitiesSnapshot, AccountErrorCode>>
  getSession(): Promise<UiResult<AccountSessionSnapshot, AccountErrorCode>>
  login(input: AccountLoginInput): Promise<UiResult<AccountLoginOutcome, AccountErrorCode>>
  submitTwoFactorCode(input: AccountTwoFactorInput): Promise<UiResult<AccountSessionSnapshot, AccountErrorCode>>
  reauthenticate(input: AccountReauthenticateInput): Promise<UiResult<AccountSessionSnapshot, AccountErrorCode>>
  sendRegistrationCode(input: AccountEmailCodeInput): Promise<UiResult<AccountCodeSentResult, AccountErrorCode>>
  register(input: AccountRegisterInput): Promise<UiResult<AccountRegisterResult, AccountErrorCode>>
  sendPasswordResetCode(input: AccountEmailCodeInput): Promise<UiResult<AccountCodeSentResult, AccountErrorCode>>
  resetPassword(input: AccountResetPasswordInput): Promise<UiResult<AccountResetPasswordResult, AccountErrorCode>>
  listSavedAccounts(): Promise<UiResult<readonly AccountSavedEntry[], AccountErrorCode>>
  switchSavedAccount(input: AccountSwitchSavedInput): Promise<UiResult<AccountSessionSnapshot, AccountErrorCode>>
  removeSavedAccount(input: AccountRemoveSavedInput): Promise<UiResult<{ readonly removed: true }, AccountErrorCode>>
  logout(): Promise<UiResult<AccountLogoutResult, AccountErrorCode>>
  getProfile(): Promise<UiResult<AccountProfileSnapshot, AccountErrorCode>>
  updateDisplayName(input: AccountUpdateDisplayNameInput): Promise<UiResult<AccountProfileSnapshot, AccountErrorCode>>
  updateAvatar(input: AccountUpdateAvatarInput): Promise<UiResult<AccountUpdateAvatarResult, AccountErrorCode>>
  changePassword(input: AccountChangePasswordInput): Promise<UiResult<AccountChangePasswordResult, AccountErrorCode>>
  subscribe(listener: (event: AccountDomainEvent) => void): UiUnsubscribe
}
