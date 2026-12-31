// 不要改这里。这一份抄自 xingmang/core/account-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiAccountLease, UiDomainError, UiResult, UiUnsubscribe } from './common'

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

/** 安装包认定的账号归属类型（绝不透出域名）。 */
export type AccountKind = 'xingmang' | 'legacy'

/**
 * 当前账号服务支持的能力开关。
 * 界面一律读取此表决定显示或隐藏入口，绝不自行判断账号服务类型。
 */
export interface AccountCapabilities {
  readonly accountKind: AccountKind
  readonly supportsPasswordLogin: boolean
  /** 验证码登录开关：默认 false（当前账号服务尚未接入登录验证码接口）。 */
  readonly supportsVerificationCodeLogin: boolean
  readonly supportsRegistration: boolean
  readonly requiresRegistrationEmailCode: boolean
  readonly supportsPasswordReset: boolean
  readonly supportsTwoFactorLogin: boolean
  readonly supportsSavedAccountSwitch: boolean
  readonly supportsDisplayNameUpdate: boolean
  readonly supportsChangePassword: boolean
  /** Windows / macOS 默认持久保存；Linux 缺系统保管服务时为 false（仅当次会话有效）。 */
  readonly supportsPersistentSession: boolean
  /** Windows / macOS 支持本机安全记住登录凭据；Linux 缺系统保管服务时为 false。 */
  readonly supportsRememberLogin: boolean
  /** 星芒账号支持查看与移除登录设备；历史账号为 false。 */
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

/**
 * 登录态快照：严格只包含展示与能力状态，绝不返回密码、验证码或任何凭证正文。
 */
export interface AccountSessionSnapshot {
  readonly authenticated: boolean
  /** 退出、切换前用 getSession 现查。只含任务类别和数量，不传任务内容。旧宿主无此字段。`keepsRunning` 是其中照样做完的几项。 */
  readonly runningWork?: readonly {
    readonly label: string
    readonly count: number
    readonly mayCost: boolean
    readonly keepsRunning?: number
    /** 已经做好、还没存进素材文件夹的作品，单独提醒。 */
    readonly unsaved?: true
    /** 首页正在装的工具，换账号可能中断安装。 */
    readonly mayStop?: true
  }[]
  /** 换账号前要先看一眼对话的消息条数，可能已经发出。没有时不带。 */
  readonly unconfirmedMessageCount?: number
  readonly sessionRevision: number
  readonly lease: UiAccountLease | null
  readonly account: AccountBasicProfile | null
  readonly restoring: AccountRestoringSnapshot | null
  readonly expiredNotice: AccountSessionExpiredNotice | null
  readonly pendingTwoFactor: AccountPendingTwoFactorState | null
  readonly sessionOnly: boolean
  /**
   * 仅本次运行内存有效，重开软件为 false；为 true 时界面可引导调用
   * `changePassword({ useResetTemporaryCredential: true, newPassword })`；
   * 设好、换账号、退出后清零；重开后由改密码页提供「忘记当前密码」路径。
   */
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

/** 口令字段仅作为入参接收，严禁回显或写入返回体/事件。 */
export interface AccountLoginInput {
  readonly identifier?: string
  readonly loginPassword?: string
  readonly rememberLogin?: boolean
  readonly useStoredCredential?: true
  readonly turnstileToken?: string
}

/** 记住登录状态快照：只返回账号标识与是否已存凭据，绝不透出明文口令。 */
export interface AccountRememberedLoginSnapshot {
  readonly identifier: string | null
  readonly hasStoredCredential: boolean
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

export interface AccountRevokeLoginDeviceInput {
  readonly deviceSessionId: string
}

export interface AccountRevokeLoginDeviceResult {
  readonly revokedDeviceSessionId: string
  readonly current: boolean
  readonly sessionRevision: number
}

export interface AccountRevokeOtherLoginDevicesResult {
  readonly revokedCount: number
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

export interface AccountResetPasswordInput {
  readonly email: string
  /** 客户粘贴的重置链接、完整邮件正文或重置口令文本；由主进程提取并在内存中完成换密。 */
  readonly resetInput: string
  readonly newLoginPassword: string
  readonly rememberLogin?: boolean
}

/** 按 I3 口径，找回口令结果绝不携带任何临时口令或新口令明文。 */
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

export interface AccountUpdateDisplayNameInput {
  readonly displayName: string
}

export interface AccountChangePasswordInput {
  readonly currentPassword?: string
  readonly newPassword: string
  /** 若找回流程临时登录已通过但改设新口令失败，可由主进程用内存暂存的临时凭据补完改密。 */
  readonly useResetTemporaryCredential?: true
}

export interface AccountChangePasswordResult {
  readonly changed: true
  readonly requiresRelogin: boolean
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

export interface AccountLoginError extends UiDomainError<AccountErrorCode> {
  /** 本机没读到当前账号的登录信息，还没有向服务提交密码。 */
  readonly storedCredentialUnavailable?: true
  /** 主进程按固定表生成的可复制短编号，不含原始错误或账号信息。 */
  readonly problemCode?: string
}

export type AccountLoginResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: AccountLoginError }

export interface AccountDomainService {
  getCapabilities(): Promise<UiResult<AccountCapabilitiesSnapshot, AccountErrorCode>>
  getSession(): Promise<UiResult<AccountSessionSnapshot, AccountErrorCode>>
  login(input: AccountLoginInput): Promise<AccountLoginResult<AccountLoginOutcome>>
  submitTwoFactorCode(input: AccountTwoFactorInput): Promise<AccountLoginResult<AccountSessionSnapshot>>
  /** 输验证码那一页点了返回。登录着别的账号时，那个账号照旧在线。有 `customerMessage` 就要显示：找回密码途中，原密码已经作废。 */
  cancelTwoFactorLogin(): Promise<UiResult<{ readonly cancelled: true; readonly customerMessage?: string }, AccountErrorCode>>
  reauthenticate(input: AccountReauthenticateInput): Promise<AccountLoginResult<AccountLoginOutcome>>
  getRememberedLogin(): Promise<UiResult<AccountRememberedLoginSnapshot, AccountErrorCode>>
  clearRememberedLogin(): Promise<UiResult<{ readonly cleared: true }, AccountErrorCode>>
  sendRegistrationCode(input: AccountEmailCodeInput): Promise<UiResult<AccountCodeSentResult, AccountErrorCode>>
  register(input: AccountRegisterInput): Promise<UiResult<AccountRegisterResult, AccountErrorCode>>
  sendPasswordResetCode(input: AccountEmailCodeInput): Promise<UiResult<AccountCodeSentResult, AccountErrorCode>>
  resetPassword(input: AccountResetPasswordInput): Promise<UiResult<AccountResetPasswordResult, AccountErrorCode>>
  /** 新密码没设上、账号眼下只认临时密码时，由主进程写进剪贴板，界面拿不到它。 */
  copyResetTemporaryPassword(): Promise<UiResult<{ readonly copied: true }, AccountErrorCode>>
  listSavedAccounts(): Promise<UiResult<readonly AccountSavedEntry[], AccountErrorCode>>
  switchSavedAccount(input: AccountSwitchSavedInput): Promise<AccountLoginResult<AccountSessionSnapshot>>
  removeSavedAccount(input: AccountRemoveSavedInput): Promise<UiResult<{ readonly removed: true }, AccountErrorCode>>
  logout(): Promise<UiResult<AccountLogoutResult, AccountErrorCode>>
  getProfile(): Promise<UiResult<AccountProfileSnapshot, AccountErrorCode>>
  updateDisplayName(input: AccountUpdateDisplayNameInput): Promise<UiResult<AccountProfileSnapshot, AccountErrorCode>>
  changePassword(input: AccountChangePasswordInput): Promise<UiResult<AccountChangePasswordResult, AccountErrorCode>>
  listLoginDevices(): Promise<UiResult<readonly AccountLoginDevice[], AccountErrorCode>>
  revokeLoginDevice(input: AccountRevokeLoginDeviceInput): Promise<UiResult<AccountRevokeLoginDeviceResult, AccountErrorCode>>
  revokeOtherLoginDevices(): Promise<UiResult<AccountRevokeOtherLoginDevicesResult, AccountErrorCode>>
  subscribe(listener: (event: AccountDomainEvent) => void): UiUnsubscribe
}
