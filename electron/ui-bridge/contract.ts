// 1.0 隔离 IPC 桥接契约（M1-26a）：本目录归 electron/ tsconfig 编译（rootDir: electron），
// 不直接跨根引用 xingmang/core，由 electron/ui-bridge/ui-bridge.test.ts 做双向同构类型断言。

export type UiSiteId = 'xm' | 'api'
export type UiPlatformId = 'windows' | 'macos' | 'linux'
export type UiSupportLevel = 'supported' | 'unsupported' | 'unverified' | 'partial'

export type UiActionHint =
  | 'sign-in'
  | 'topup'
  | 'install-tool'
  | 'configure-tool'
  | 'choose-other-payment'
  | 'retry'
  | 'none'

export interface UiAccountLease {
  readonly siteId: UiSiteId
  readonly userId: number
  readonly sessionRevision: number
}

export interface UiDomainError<TCode extends string = string> {
  readonly code: TCode
  readonly customerMessage: string
  readonly retryable: boolean
  readonly actionHint?: UiActionHint
}

export type UiResult<TData, TCode extends string = string> =
  | { readonly ok: true; readonly data: TData }
  | { readonly ok: false; readonly error: UiDomainError<TCode> }

export type UiUnsubscribe = () => void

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

export type AccountKind = 'xingmang' | 'legacy'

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

export interface AccountLoginInput {
  readonly identifier?: string
  readonly loginPassword?: string
  readonly rememberLogin?: boolean
  readonly useStoredCredential?: true
  readonly turnstileToken?: string
}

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
  readonly resetInput: string
  readonly newLoginPassword: string
  readonly rememberLogin?: boolean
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

export interface AccountUpdateDisplayNameInput {
  readonly displayName: string
}

export interface AccountChangePasswordInput {
  readonly currentPassword?: string
  readonly newPassword: string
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

export interface AccountDomainService {
  getCapabilities(): Promise<UiResult<AccountCapabilitiesSnapshot, AccountErrorCode>>
  getSession(): Promise<UiResult<AccountSessionSnapshot, AccountErrorCode>>
  login(input: AccountLoginInput): Promise<UiResult<AccountLoginOutcome, AccountErrorCode>>
  submitTwoFactorCode(input: AccountTwoFactorInput): Promise<UiResult<AccountSessionSnapshot, AccountErrorCode>>
  reauthenticate(input: AccountReauthenticateInput): Promise<UiResult<AccountLoginOutcome, AccountErrorCode>>
  getRememberedLogin(): Promise<UiResult<AccountRememberedLoginSnapshot, AccountErrorCode>>
  clearRememberedLogin(): Promise<UiResult<{ readonly cleared: true }, AccountErrorCode>>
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
  changePassword(input: AccountChangePasswordInput): Promise<UiResult<AccountChangePasswordResult, AccountErrorCode>>
  listLoginDevices(): Promise<UiResult<readonly AccountLoginDevice[], AccountErrorCode>>
  revokeLoginDevice(input: AccountRevokeLoginDeviceInput): Promise<UiResult<AccountRevokeLoginDeviceResult, AccountErrorCode>>
  revokeOtherLoginDevices(): Promise<UiResult<AccountRevokeOtherLoginDevicesResult, AccountErrorCode>>
  subscribe(listener: (event: AccountDomainEvent) => void): UiUnsubscribe
}

export type BillingErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  | 'UNSUPPORTED'
  | 'PAYMENT_METHOD_UNAVAILABLE'
  | 'PAYMENT_WINDOW_REJECTED'
  | 'INVOICE_PORTAL_UNAVAILABLE'
  | 'INSUFFICIENT_BALANCE'
  | 'PLAN_NOT_FOUND'
  | 'REDEMPTION_INVALID'
  | 'AFFILIATE_TRANSFER_REJECTED'
  | 'BACKEND_GUARD_BLOCKED'
  | 'NETWORK_ERROR'
  | 'SERVER_ERROR'

export type SubscriptionBillingPreference =
  | 'subscription_first'
  | 'wallet_first'
  | 'subscription_only'
  | 'wallet_only'

export type SubscriptionPaymentProvider = 'epay' | 'stripe' | 'creem' | 'waffo-pancake'

export type TopupPaymentProvider = 'epay' | 'stripe' | 'creem' | 'waffo' | 'waffo-pancake'

export interface BillingCapabilities {
  readonly siteId: UiSiteId
  readonly supportsTopup: boolean
  readonly supportsRedemption: boolean
  readonly supportsAffiliateTransfer: boolean
  readonly affiliateTransferFullBalanceOnly: boolean
  readonly supportsInvoicePortal: boolean
  readonly supportsSubscriptions: boolean
  readonly supportsSubscriptionPreference: boolean
  readonly supportsSubscriptionOnlinePayment: boolean
  readonly supportsSubscriptionBalancePurchase: boolean
  readonly supportedSubscriptionProviders: readonly SubscriptionPaymentProvider[]
}

export interface BillingBalanceSnapshot {
  readonly siteId: UiSiteId
  readonly quota: number
  readonly usedQuota: number
  readonly quotaPerUnit: number
  readonly quotaDisplayType: string
  readonly usdExchangeRate: number
  readonly displayAmount: number
}

export interface TopupPaymentMethod {
  readonly type: string
  readonly displayName: string
  readonly provider: TopupPaymentProvider
  readonly minTopup: number
}

export interface TopupInfo {
  readonly onlineTopupEnabled: boolean
  readonly stripeTopupEnabled: boolean
  readonly creemTopupEnabled: boolean
  readonly waffoPancakeTopupEnabled: boolean
  readonly redemptionEnabled: boolean
  readonly paymentComplianceConfirmed: boolean
  readonly paymentComplianceTermsVersion: string | null
  readonly paymentMethods: readonly TopupPaymentMethod[]
  readonly minTopup: number
  readonly amountOptions: readonly number[]
  readonly discounts: Readonly<Record<string, number>>
  readonly creditMultiplier?: number
}

export interface TopupQuoteInput {
  readonly amount: number
}

export interface TopupQuoteResult {
  readonly amount: number
  readonly payableAmount: number
}

export interface TopupPaymentInput {
  readonly amount: number
  readonly paymentMethod: string
}

export interface TopupCheckoutOpenedResult {
  readonly opened: true
  readonly tradeNo: string | null
}

export type TopupOrderStatus = 'pending' | 'success' | 'failed' | 'expired' | 'unknown'

export interface TopupOrder {
  readonly id: number
  readonly amount: number
  readonly paidAmount: number
  readonly tradeNo: string
  readonly paymentMethod: string
  readonly paymentProvider: string
  readonly createdAt: string
  readonly completedAt: string | null
  readonly status: TopupOrderStatus
}

export interface TopupOrdersQuery {
  readonly page?: number
  readonly pageSize?: number
  readonly keyword?: string
}

export interface TopupOrdersPage {
  readonly page: number
  readonly pageSize: number
  readonly total: number
  readonly orders: readonly TopupOrder[]
}

export interface TopupRedemptionResult {
  readonly quotaAdded: number
  readonly type?: 'balance' | 'subscription' | 'concurrency'
}

export interface TopupAffiliateTransferInput {
  readonly quota: number
}

export interface TopupDomainService {
  getTopupInfo(): Promise<UiResult<TopupInfo, BillingErrorCode>>
  quoteTopupAmount(input: TopupQuoteInput): Promise<UiResult<TopupQuoteResult, BillingErrorCode>>
  createTopupPayment(input: TopupPaymentInput): Promise<UiResult<TopupCheckoutOpenedResult, BillingErrorCode>>
  closePaymentWindow(): Promise<UiResult<{ readonly closed: true }, BillingErrorCode>>
  listTopupOrders(query?: TopupOrdersQuery): Promise<UiResult<TopupOrdersPage, BillingErrorCode>>
  redeemTopupCode(input: { readonly code: string }): Promise<UiResult<TopupRedemptionResult, BillingErrorCode>>
  transferAffiliateQuota(
    input: TopupAffiliateTransferInput,
  ): Promise<UiResult<{ readonly transferred: true }, BillingErrorCode>>
  openInvoicePortal(): Promise<UiResult<{ readonly opened: true }, BillingErrorCode>>
}

export type SubscriptionStateKind = 'no-subscription' | 'unsubscribed' | 'subscribed'

export interface SubscriptionPlan {
  readonly id: number
  readonly title: string
  readonly subtitle: string
  readonly priceAmount: number
  readonly currency: string
  readonly durationUnit: 'year' | 'month' | 'day' | 'hour' | 'custom'
  readonly durationValue: number
  readonly customSeconds: number
  readonly allowBalancePay: boolean
  readonly allowWalletOverflow: boolean
  readonly maxPurchasePerUser: number
  readonly totalAmount: number | null
  readonly upgradeGroup: string
  readonly downgradeGroup: string
  readonly quotaResetPeriod: 'never' | 'daily' | 'weekly' | 'monthly' | 'custom'
  readonly quotaResetCustomSeconds: number
  readonly supportedProviders: readonly SubscriptionPaymentProvider[]
}

export interface SubscriptionQuotaPeriod {
  readonly period: 'daily' | 'weekly' | 'monthly'
  readonly limit: number | null
  readonly limitState: 'limited' | 'unlimited' | 'unknown'
  readonly used: number | null
  readonly windowStartedAt: string | null
}

export interface SubscriptionRecord {
  readonly id: number
  readonly planId: number
  readonly planTitle: string
  readonly status: string
  readonly source: string
  readonly remainingQuotaStatus: 'known' | 'unlimited' | 'unknown'
  readonly remainingAmount: number | null
  readonly amountTotal: number | null
  readonly amountUsed: number | null
  readonly quotaPeriods?: readonly SubscriptionQuotaPeriod[]
  readonly groupName?: string
  readonly startedAt: string
  readonly endsAt: string
  readonly nextResetAt: string | null
}

export interface SubscriptionSelfSnapshot {
  readonly state: SubscriptionStateKind
  readonly billingPreference: SubscriptionBillingPreference | null
  readonly activeSubscriptions: readonly SubscriptionRecord[]
  readonly allSubscriptions: readonly SubscriptionRecord[]
}

export type SubscriptionPaymentInput =
  | {
      readonly planId: number
      readonly provider: 'epay'
      readonly paymentMethod: string
    }
  | {
      readonly planId: number
      readonly provider: Exclude<SubscriptionPaymentProvider, 'epay'>
      readonly paymentMethod?: undefined
    }

export interface SubscriptionCheckoutOpenedResult {
  readonly opened: true
  readonly tradeNo: string | null
  readonly expiresAt: string | null
}

export interface SubscriptionBalancePurchaseResult {
  readonly purchased: true
}

export interface SubscriptionDomainService {
  listPlans(): Promise<UiResult<readonly SubscriptionPlan[], BillingErrorCode>>
  getSelf(): Promise<UiResult<SubscriptionSelfSnapshot, BillingErrorCode>>
  updateBillingPreference(input: {
    readonly preference: SubscriptionBillingPreference
  }): Promise<UiResult<{ readonly billingPreference: SubscriptionBillingPreference }, BillingErrorCode>>
  createSubscriptionPayment(
    input: SubscriptionPaymentInput,
  ): Promise<UiResult<SubscriptionCheckoutOpenedResult, BillingErrorCode>>
  purchaseWithBalance(input: { readonly planId: number }): Promise<UiResult<SubscriptionBalancePurchaseResult, BillingErrorCode>>
  closePaymentWindow(): Promise<UiResult<{ readonly closed: true }, BillingErrorCode>>
}

export interface PaymentWindowTerminalEvent {
  readonly status: 'success' | 'expired' | 'failed' | 'closed' | 'unconfirmed'
  readonly tradeNo: string | null
  readonly confirming?: boolean
}

export type BillingDomainEvent =
  | { readonly type: 'payment-window-terminal'; readonly sessionRevision: number; readonly event: PaymentWindowTerminalEvent }
  | { readonly type: 'balance-changed'; readonly sessionRevision: number; readonly balance: BillingBalanceSnapshot }
  | { readonly type: 'subscription-changed'; readonly sessionRevision: number; readonly subscription: SubscriptionSelfSnapshot }
  | { readonly type: 'usage-changed'; readonly sessionRevision: number; readonly scope: string }
  | { readonly type: 'account-scope-reset'; readonly sessionRevision: number; readonly lease: UiAccountLease | null }

export interface BillingDomainService {
  getCapabilities(): Promise<UiResult<BillingCapabilities, BillingErrorCode>>
  getBalance(): Promise<UiResult<BillingBalanceSnapshot, BillingErrorCode>>
  readonly topup: TopupDomainService
  readonly subscription: SubscriptionDomainService
  subscribe(listener: (event: BillingDomainEvent) => void): UiUnsubscribe
}

export type ChatPermissionMode = 'ask' | 'accept-edits' | 'auto' | 'full-access'

export type ChatPermissionSupport =
  | {
      readonly supported: true
      readonly modes: readonly ChatPermissionMode[]
      readonly defaultMode: ChatPermissionMode
    }
  | { readonly supported: false }

export type ChatInteractionMode = 'default' | 'plan'

export type ChatInteractionModeSupport =
  | {
      readonly supported: true
      readonly modes: readonly ChatInteractionMode[]
      readonly defaultMode: ChatInteractionMode
    }
  | { readonly supported: false }

export type ChatFastModeState = 'off' | 'cooldown' | 'on'

export type ChatFastModeSupport =
  | {
      readonly supported: true
      readonly defaultEnabled: boolean
      readonly perModel: true
    }
  | { readonly supported: false }

export type ChatCompactionSupport =
  | {
      readonly supported: true
      readonly supportsCustomInstructions: boolean
    }
  | { readonly supported: false }

export type ChatVoiceInputState =
  | 'not-downloaded'
  | 'downloading'
  | 'no-microphone-permission'
  | 'ready'
  | 'listening'

export interface ChatReasoningEffortOption {
  readonly id: string
  readonly displayName: string
  readonly isDefault?: boolean
}

export interface ChatModelOption {
  readonly id: string
  readonly displayName: string
  readonly isDefault: boolean
  readonly supportsImages: boolean
  readonly contextWindowTokens?: number
  readonly supportsReasoningEffort: boolean
  readonly reasoningEfforts?: readonly ChatReasoningEffortOption[]
  readonly defaultReasoningEffort?: string
  readonly supportsFastMode?: boolean
}

export type ChatProviderAvailability =
  | 'ready'
  | 'not-installed'
  | 'not-configured'
  | 'unsupported-on-platform'
  | 'unavailable'

export type ChatNativeAppVisibilityStatus = 'visible' | 'resume-by-id-only' | 'not-visible' | 'unverified'

export interface ChatNativeAppAccessInfo {
  readonly storageDirectoryKind: 'tool-native-home' | 'source-isolated' | 'unverified'
  readonly nativeDesktopVisibility: ChatNativeAppVisibilityStatus
  readonly nativeCliResumeVisibility: ChatNativeAppVisibilityStatus
  readonly canForkToCli: boolean
  readonly canOpenNativeDesktopApp: boolean
  readonly nativeDesktopUnavailableReason?: string
  readonly forkToCliUnavailableReason?: string
  readonly crossAccountNote?: string
}

export type ChatBillingSourceKind = 'xingmang-account' | 'customer-own-credential'

export interface ChatProviderBillingSourceOption {
  readonly kind: ChatBillingSourceKind
  readonly displayName: string
  readonly configured: boolean
  readonly available: boolean
  readonly supportStatus: UiSupportLevel
}

export interface ChatProviderBillingSourceInfo {
  readonly activeSource: ChatBillingSourceKind | null
  readonly ownCredentialConfigured: boolean
  readonly availableSources: readonly ChatProviderBillingSourceOption[]
}

export type ChatSkillInvocationSupport =
  | {
      readonly supported: true
      readonly invocationPrefix: '/' | '$'
      readonly maxSkillsPerMessage: number
    }
  | {
      readonly supported: false
      readonly unsupportedReason: string
    }

export interface ChatProviderOption {
  readonly id: string
  readonly displayName: string
  readonly homepageFeatured: boolean
  readonly availability: ChatProviderAvailability
  readonly unavailableReason?: string
  readonly models: readonly ChatModelOption[]
  readonly permissionSupport: ChatPermissionSupport
  readonly interactionModeSupport: ChatInteractionModeSupport
  readonly fastModeSupport: ChatFastModeSupport
  readonly compactionSupport: ChatCompactionSupport
  readonly skillSupport: ChatSkillInvocationSupport
  readonly billingSource: ChatProviderBillingSourceInfo
  readonly nativeAppAccess: ChatNativeAppAccessInfo
}

export type ChatAttachmentKind = 'image' | 'text' | 'file'
export type ChatAttachmentSource = 'dialog' | 'paste' | 'drop'

export interface ChatAttachmentLimits {
  readonly maxCount: number
  readonly maxSingleFileBytes: number
  readonly maxTotalBytes: number
  readonly allowedKinds: readonly ChatAttachmentKind[]
}

export interface ChatStagedAttachmentDraft {
  readonly name: string
  readonly kind: ChatAttachmentKind
  readonly mimeType?: string
  readonly sizeBytes: number
}

export interface ChatSelectAttachmentsInput {
  readonly source?: ChatAttachmentSource
  readonly conversationId?: string
  readonly providerId?: string
  readonly modelId?: string
  readonly existingAttachmentIds?: readonly string[]
  readonly allowedKinds?: readonly ChatAttachmentKind[]
  readonly items?: readonly ChatStagedAttachmentDraft[]
  readonly simulateCancel?: boolean
}

export interface ChatSelectAttachmentsResult {
  readonly canceled: boolean
  readonly added: readonly ChatMessageAttachmentInput[]
  readonly limits: ChatAttachmentLimits
}

export interface ChatRemoveAttachmentInput {
  readonly attachmentId: string
  readonly conversationId?: string
}

export interface ChatRemoveAttachmentResult {
  readonly attachmentId: string
  readonly removed: true
}

export interface ChatAttachmentCompatibilityWarning {
  readonly code: 'IMAGES_UNSUPPORTED_BY_MODEL'
  readonly modelId: string
  readonly incompatibleAttachmentIds: readonly string[]
  readonly customerMessage: string
}

export interface ChatProjectFolderRef {
  readonly folderId: string
  readonly displayName: string
  readonly isDefaultWorkspace: boolean
}

export interface ChatSelectProjectFolderInput {
  readonly conversationId?: string
  readonly simulatedDisplayName?: string
  readonly simulateCancel?: boolean
}

export interface ChatSelectProjectFolderResult {
  readonly canceled: boolean
  readonly folder: ChatProjectFolderRef | null
}

export interface ChatProviderCatalogSnapshot {
  readonly lease: UiAccountLease | null
  readonly providers: readonly ChatProviderOption[]
  readonly defaultProviderId: string | null
  readonly missingDefaultProviderNotice: ChatMissingDefaultNotice | null
  readonly attachmentLimits: ChatAttachmentLimits
  readonly defaultProjectFolder: ChatProjectFolderRef
  readonly refreshedAt: string
}

export interface ChatDefaultProviderSnapshot {
  readonly defaultProviderId: string | null
  readonly missingNotice: ChatMissingDefaultNotice | null
  readonly updatedAt: string
}

export interface ChatProviderOptionsSnapshot {
  readonly providerId: string
  readonly availability: ChatProviderAvailability
  readonly models: readonly ChatModelOption[]
  readonly selectedModelId: string | null
  readonly selectedReasoningEffort: string | null
  readonly permissionSupport: ChatPermissionSupport
  readonly selectedPermissionMode: ChatPermissionMode | null
  readonly interactionModeSupport: ChatInteractionModeSupport
  readonly selectedInteractionMode: ChatInteractionMode | null
  readonly fastModeSupport: ChatFastModeSupport
  readonly selectedFastMode: boolean | null
  readonly fastModeState?: ChatFastModeState
  readonly compactionSupport: ChatCompactionSupport
  readonly skillSupport: ChatSkillInvocationSupport
  readonly attachmentLimits: ChatAttachmentLimits
  readonly attachmentWarnings: readonly ChatAttachmentCompatibilityWarning[]
  readonly nativeAppAccess: ChatNativeAppAccessInfo
}

export type ChatMissingDefaultField =
  | 'provider'
  | 'model'
  | 'reasoningEffort'
  | 'permissionMode'
  | 'interactionMode'
  | 'fastMode'

export interface ChatMissingDefaultNotice {
  readonly field: ChatMissingDefaultField
  readonly previousValue: string
  readonly fallbackValue: string | null
  readonly customerMessage: string
}

export interface ChatConversationDefaultsSnapshot {
  readonly providerId: string
  readonly modelId: string | null
  readonly reasoningEffort: string | null
  readonly permissionMode: ChatPermissionMode | null
  readonly interactionMode: ChatInteractionMode | null
  readonly fastMode: boolean | null
  readonly missingNotices: readonly ChatMissingDefaultNotice[]
  readonly attachmentWarnings: readonly ChatAttachmentCompatibilityWarning[]
  readonly updatedAt: string
}

export interface ChatUpdateDefaultsInput {
  readonly providerId: string
  readonly modelId?: string | null
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode | null
  readonly interactionMode?: ChatInteractionMode | null
  readonly fastMode?: boolean | null
  readonly pendingAttachmentIds?: readonly string[]
}

export interface ChatContextUsageBreakdownRow {
  readonly name: string
  readonly tokens: number
  readonly percentage: number
  readonly deferred?: true
}

export type ChatContextUsage =
  | {
      readonly status: 'unknown'
      readonly reason: 'before-first-reply' | 'provider-unreported'
    }
  | {
      readonly status: 'window-only'
      readonly windowTokens: number
      readonly reason: 'before-first-reply' | 'usage-unreported'
    }
  | {
      readonly status: 'known'
      readonly usedTokens: number
      readonly windowTokens: number
      readonly percentage: number
      readonly estimated: boolean
      readonly critical: boolean
      readonly breakdown: readonly ChatContextUsageBreakdownRow[]
    }

export interface ChatPermissionPromptRequest {
  readonly kind: 'permission'
  readonly requestId: string
  readonly conversationId: string
  readonly turnId: string
  readonly sessionRevision: number
  readonly toolName: string
  readonly summary?: string
  readonly allowAlwaysSupported: boolean
  readonly createdAt: string
}

export interface ChatQuestionOption {
  readonly label: string
  readonly description?: string
  readonly recommended?: true
}

export interface ChatQuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly multiSelect: boolean
  readonly required?: true
  readonly options: readonly ChatQuestionOption[]
  readonly allowFreeText?: boolean
  readonly secretInput?: boolean
}

export interface ChatQuestionPromptRequest {
  readonly kind: 'question'
  readonly requestId: string
  readonly conversationId: string
  readonly turnId: string
  readonly sessionRevision: number
  readonly questions: readonly ChatQuestionItem[]
  readonly replyAsMessage?: true
  readonly createdAt: string
}

export type ChatInteractiveRequest = ChatPermissionPromptRequest | ChatQuestionPromptRequest

export type ChatInteractiveResponseInput =
  | {
      readonly kind: 'permission'
      readonly conversationId: string
      readonly requestId: string
      readonly decision: 'allow-once' | 'allow-always' | 'deny'
      readonly sessionRevision?: number
    }
  | {
      readonly kind: 'question'
      readonly conversationId: string
      readonly requestId: string
      readonly answers: Readonly<Record<string, readonly string[]>>
      readonly freeTextNote?: string
      readonly unanswered?: boolean
      readonly freeTextAnswers?: Readonly<Record<string, string>>
      readonly sessionRevision?: number
    }

export type ChatConversationRunState = 'idle' | 'running' | 'awaiting-answer' | 'stopping' | 'failed'

export interface ChatInteractiveResponseResult {
  readonly conversationId: string
  readonly requestId: string
  readonly accepted: true
  readonly runState: ChatConversationRunState
}

export type ChatMessageRole = 'user' | 'assistant' | 'tool' | 'reasoning' | 'system'

export interface ChatMessageAttachmentInput {
  readonly attachmentId: string
  readonly name: string
  readonly kind: ChatAttachmentKind
  readonly mimeType?: string
  readonly sizeBytes: number
}

export type ChatErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  | 'INSUFFICIENT_BALANCE'
  | 'BACKEND_GUARD_BLOCKED'
  | 'TOOL_NOT_INSTALLED'
  | 'TOOL_NOT_CONFIGURED'
  | 'PROVIDER_UNAVAILABLE'
  | 'MODEL_UNAVAILABLE'
  | 'EFFORT_UNSUPPORTED'
  | 'PERMISSION_MODE_UNSUPPORTED'
  | 'PERMISSION_MODE_REQUIRED'
  | 'INTERACTION_MODE_UNSUPPORTED'
  | 'FAST_MODE_UNSUPPORTED'
  | 'COMPACTION_UNSUPPORTED'
  | 'COMPACTION_INSTRUCTIONS_UNSUPPORTED'
  | 'COMPACTION_FAILED'
  | 'VOICE_MODEL_NOT_DOWNLOADED'
  | 'VOICE_MODEL_DOWNLOADING'
  | 'MICROPHONE_PERMISSION_DENIED'
  | 'VOICE_INPUT_UNAVAILABLE'
  | 'VOICE_ALREADY_LISTENING'
  | 'VOICE_NOT_LISTENING'
  | 'ATTACHMENT_IMAGES_UNSUPPORTED'
  | 'ATTACHMENT_LIMIT_EXCEEDED'
  | 'ATTACHMENT_NOT_FOUND'
  | 'SKILL_UNSUPPORTED'
  | 'CONVERSATION_NOT_FOUND'
  | 'TURN_ALREADY_RUNNING'
  | 'TURN_NOT_RUNNING'
  | 'TURN_MISMATCH'
  | 'INTERACTIVE_REQUEST_EXPIRED'
  | 'CONTEXT_FULL'
  | 'NETWORK_ERROR'
  | 'PROVIDER_RESPONSE_FAILED'
  | 'NATIVE_OPEN_UNSUPPORTED'
  | 'UNSUPPORTED'

export interface ChatMessageRecord {
  readonly messageId: string
  readonly turnId: string
  readonly role: ChatMessageRole
  readonly content: string
  readonly skillIds?: readonly string[]
  readonly attachments?: readonly ChatMessageAttachmentInput[]
  readonly createdAt: string
  readonly status: 'streaming' | 'completed' | 'stopped' | 'failed'
  readonly toolName?: string
  readonly failure?: UiDomainError<ChatErrorCode>
}

export interface ChatConversationSummary {
  readonly conversationId: string
  readonly owner: Readonly<{ siteId: UiSiteId; userId: number }>
  readonly providerId: string
  readonly billingSourceKind: ChatBillingSourceKind
  readonly title: string
  readonly projectLabel: string | null
  readonly projectFolder: ChatProjectFolderRef
  readonly runState: ChatConversationRunState
  readonly activeTurnId: string | null
  readonly modelId: string | null
  readonly reasoningEffort: string | null
  readonly permissionMode: ChatPermissionMode | null
  readonly interactionMode: ChatInteractionMode | null
  readonly fastMode: boolean | null
  readonly contextUsage: ChatContextUsage
  readonly hasPendingRequest: boolean
  readonly nativeAppAccess: ChatNativeAppAccessInfo
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ChatConversationDetail extends ChatConversationSummary {
  readonly messages: readonly ChatMessageRecord[]
  readonly pendingRequest: ChatInteractiveRequest | null
}

export interface ChatConversationListPage {
  readonly items: readonly ChatConversationSummary[]
  readonly nextCursor: string | null
  readonly hasMore: boolean
}

export interface ChatCreateConversationInput {
  readonly providerId: string
  readonly billingSourceKind?: ChatBillingSourceKind
  readonly title?: string
  readonly modelId?: string
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode
  readonly interactionMode?: ChatInteractionMode
  readonly fastMode?: boolean
  readonly projectLabel?: string | null
  readonly projectFolderId?: string | null
}

export interface ChatUpdateConversationOptionsInput {
  readonly conversationId: string
  readonly modelId?: string
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode
  readonly interactionMode?: ChatInteractionMode
  readonly fastMode?: boolean
  readonly pendingAttachmentIds?: readonly string[]
}

export interface ChatSendMessageInput {
  readonly conversationId: string
  readonly text: string
  readonly skillIds?: readonly string[]
  readonly attachments?: readonly ChatMessageAttachmentInput[]
  readonly modelId?: string
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode
  readonly interactionMode?: ChatInteractionMode
  readonly fastMode?: boolean
}

export interface ChatCompactContextInput {
  readonly conversationId: string
  readonly instructions?: string
}

export interface ChatCompactContextResult {
  readonly conversationId: string
  readonly compacted: true
  readonly tokensBefore: number | null
  readonly tokensAfter: number | null
  readonly contextUsage: ChatContextUsage
  readonly summaryMessageId: string
  readonly customerMessage: string
}

export interface ChatVoiceInputSnapshot {
  readonly state: ChatVoiceInputState
  readonly modelSizeBytes: number
  readonly modelSizeLabel: string
  readonly downloadProgressPercent?: number
  readonly partialTranscript?: string
  readonly customerMessage: string
}

export interface ChatDownloadVoiceModelResult {
  readonly snapshot: ChatVoiceInputSnapshot
}

export interface ChatCancelVoiceModelDownloadResult {
  readonly cancelled: boolean
  readonly snapshot: ChatVoiceInputSnapshot
}

export interface ChatOpenSystemMicrophoneSettingsResult {
  readonly opened: boolean
  readonly platform: UiPlatformId
  readonly customerMessage: string
}

export interface ChatStartVoiceInputInput {
  readonly conversationId?: string
}

export interface ChatStartVoiceInputResult {
  readonly snapshot: ChatVoiceInputSnapshot
}

export interface ChatStopVoiceInputInput {
  readonly cancel?: boolean
}

export interface ChatStopVoiceInputResult {
  readonly snapshot: ChatVoiceInputSnapshot
  readonly transcript: string
  readonly cancelled: boolean
}

export interface ChatBlockedDecision {
  readonly code:
    | 'UNAUTHENTICATED'
    | 'INSUFFICIENT_BALANCE'
    | 'BACKEND_GUARD_BLOCKED'
    | 'TOOL_NOT_INSTALLED'
    | 'TOOL_NOT_CONFIGURED'
  readonly customerMessage: string
  readonly actionHint: NonNullable<UiDomainError['actionHint']>
}

export type ChatSendMessageResult =
  | {
      readonly accepted: true
      readonly conversationId: string
      readonly turnId: string
      readonly userMessageId: string
    }
  | {
      readonly accepted: false
      readonly blocked: ChatBlockedDecision
    }

export interface ChatStopTurnResult {
  readonly conversationId: string
  readonly stoppedTurnId: string | null
  readonly runState: ChatConversationRunState
}

export type ChatOpenInNativeAppResult =
  | {
      readonly opened: true
      readonly target: 'native-desktop-app'
      readonly nativeSessionRef: string
      readonly note?: string
    }
  | {
      readonly opened: false
      readonly reasonCode: 'NOT_INSTALLED' | 'UNSUPPORTED' | 'UNVERIFIED' | 'SESSION_NOT_READY'
      readonly customerMessage: string
    }

export type ChatForkToCliResult =
  | {
      readonly forked: true
      readonly forkedSessionRef: string
      readonly originalConversationId: string
      readonly originalUnchanged: true
      readonly note?: string
    }
  | {
      readonly forked: false
      readonly reasonCode: 'NOT_INSTALLED' | 'UNSUPPORTED' | 'UNVERIFIED' | 'SESSION_NOT_READY'
      readonly customerMessage: string
    }

export type ChatDomainEvent =
  | { readonly type: 'providers-changed'; readonly sessionRevision: number; readonly snapshot: ChatProviderCatalogSnapshot }
  | { readonly type: 'default-provider-changed'; readonly sessionRevision: number; readonly snapshot: ChatDefaultProviderSnapshot }
  | { readonly type: 'defaults-changed'; readonly sessionRevision: number; readonly defaults: ChatConversationDefaultsSnapshot }
  | { readonly type: 'conversation-created'; readonly sessionRevision: number; readonly conversation: ChatConversationSummary }
  | { readonly type: 'conversation-updated'; readonly sessionRevision: number; readonly conversation: ChatConversationSummary }
  | {
      readonly type: 'turn-started'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly message: ChatMessageRecord
    }
  | {
      readonly type: 'message-delta'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly messageId: string
      readonly delta: string
    }
  | {
      readonly type: 'reasoning-delta'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly messageId: string
      readonly delta: string
    }
  | {
      readonly type: 'tool-activity'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly message: ChatMessageRecord
    }
  | {
      readonly type: 'context-usage-updated'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly contextUsage: ChatContextUsage
    }
  | {
      readonly type: 'interactive-request-opened'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly request: ChatInteractiveRequest
    }
  | {
      readonly type: 'interactive-request-resolved'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly requestId: string
    }
  | {
      readonly type: 'turn-completed'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly message: ChatMessageRecord
      readonly contextUsage: ChatContextUsage
    }
  | {
      readonly type: 'turn-stopped'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly partialMessageId?: string
    }
  | {
      readonly type: 'turn-failed'
      readonly sessionRevision: number
      readonly conversationId: string
      readonly turnId: string
      readonly error: UiDomainError<ChatErrorCode>
    }
  | {
      readonly type: 'voice-input-state-changed'
      readonly sessionRevision: number
      readonly snapshot: ChatVoiceInputSnapshot
    }
  | {
      readonly type: 'voice-input-transcript'
      readonly sessionRevision: number
      readonly text: string
      readonly final: boolean
    }
  | { readonly type: 'account-scope-reset'; readonly sessionRevision: number; readonly lease: UiAccountLease | null }

export interface ChatDomainService {
  listProviders(input?: { readonly includeUnverified?: boolean }): Promise<UiResult<ChatProviderCatalogSnapshot, ChatErrorCode>>
  getDefaultProvider(input?: {
    readonly includeUnverified?: boolean
  }): Promise<UiResult<ChatDefaultProviderSnapshot, ChatErrorCode>>
  setDefaultProvider(input: { readonly providerId: string }): Promise<UiResult<ChatDefaultProviderSnapshot, ChatErrorCode>>
  getProviderOptions(input: {
    readonly providerId: string
    readonly conversationId?: string
    readonly pendingAttachmentIds?: readonly string[]
  }): Promise<UiResult<ChatProviderOptionsSnapshot, ChatErrorCode>>
  getDefaults(input: { readonly providerId: string }): Promise<UiResult<ChatConversationDefaultsSnapshot, ChatErrorCode>>
  updateDefaults(input: ChatUpdateDefaultsInput): Promise<UiResult<ChatConversationDefaultsSnapshot, ChatErrorCode>>
  selectAttachments(input?: ChatSelectAttachmentsInput): Promise<UiResult<ChatSelectAttachmentsResult, ChatErrorCode>>
  removeAttachment(input: ChatRemoveAttachmentInput): Promise<UiResult<ChatRemoveAttachmentResult, ChatErrorCode>>
  selectProjectFolder(
    input?: ChatSelectProjectFolderInput,
  ): Promise<UiResult<ChatSelectProjectFolderResult, ChatErrorCode>>
  listConversations(input?: {
    readonly providerId?: string
    readonly cursor?: string
    readonly limit?: number
  }): Promise<UiResult<ChatConversationListPage, ChatErrorCode>>
  getConversation(input: { readonly conversationId: string }): Promise<UiResult<ChatConversationDetail, ChatErrorCode>>
  createConversation(input: ChatCreateConversationInput): Promise<UiResult<ChatConversationDetail, ChatErrorCode>>
  updateConversationOptions(
    input: ChatUpdateConversationOptionsInput,
  ): Promise<UiResult<ChatProviderOptionsSnapshot, ChatErrorCode>>
  sendMessage(input: ChatSendMessageInput): Promise<UiResult<ChatSendMessageResult, ChatErrorCode>>
  stopTurn(input: { readonly conversationId: string; readonly turnId?: string }): Promise<UiResult<ChatStopTurnResult, ChatErrorCode>>
  respondInteractiveRequest(
    input: ChatInteractiveResponseInput,
  ): Promise<UiResult<ChatInteractiveResponseResult, ChatErrorCode>>
  openInNativeApp(input: {
    readonly conversationId: string
  }): Promise<UiResult<ChatOpenInNativeAppResult, ChatErrorCode>>
  forkConversationToCli(input: {
    readonly conversationId: string
  }): Promise<UiResult<ChatForkToCliResult, ChatErrorCode>>
  compactContext(input: ChatCompactContextInput): Promise<UiResult<ChatCompactContextResult, ChatErrorCode>>
  getVoiceInputState(): Promise<UiResult<ChatVoiceInputSnapshot, ChatErrorCode>>
  downloadVoiceModel(): Promise<UiResult<ChatDownloadVoiceModelResult, ChatErrorCode>>
  cancelVoiceModelDownload(): Promise<UiResult<ChatCancelVoiceModelDownloadResult, ChatErrorCode>>
  openSystemMicrophoneSettings(): Promise<UiResult<ChatOpenSystemMicrophoneSettingsResult, ChatErrorCode>>
  startVoiceInput(input?: ChatStartVoiceInputInput): Promise<UiResult<ChatStartVoiceInputResult, ChatErrorCode>>
  stopVoiceInput(input?: ChatStopVoiceInputInput): Promise<UiResult<ChatStopVoiceInputResult, ChatErrorCode>>
  subscribe(listener: (event: ChatDomainEvent) => void): UiUnsubscribe
}

export interface UiWindowState {
  readonly platform: UiPlatformId
  readonly maximized: boolean
  readonly theme: 'light' | 'dark'
}

export type UiWindowEvent =
  | {
      readonly type: 'state-changed'
      readonly state: UiWindowState
    }

export interface UiWindowActivity {
  readonly busy: boolean
  readonly work: readonly string[]
}

export interface UiWindowService {
  getState(): Promise<UiResult<UiWindowState, 'UNAVAILABLE'>>
  minimize(): Promise<UiResult<{ readonly minimized: true }, 'UNAVAILABLE'>>
  toggleMaximize(): Promise<UiResult<{ readonly maximized: boolean }, 'UNAVAILABLE'>>
  close(): Promise<UiResult<{ readonly closed: true }, 'UNAVAILABLE'>>
  reportReady(activity: UiWindowActivity): Promise<UiResult<{ readonly recorded: true }, 'UNAVAILABLE' | 'INVALID_INPUT'>>
  subscribe(listener: (event: UiWindowEvent) => void): UiUnsubscribe
}

export interface XingmangUiApi {
  readonly account: AccountDomainService
  readonly billing: BillingDomainService
  readonly chat: ChatDomainService
  readonly window: UiWindowService
}

export const uiBridgeInvokeChannels = {
  accountGetCapabilities: 'xingmang-ui:account.getCapabilities',
  accountGetSession: 'xingmang-ui:account.getSession',
  accountLogin: 'xingmang-ui:account.login',
  accountSubmitTwoFactorCode: 'xingmang-ui:account.submitTwoFactorCode',
  accountReauthenticate: 'xingmang-ui:account.reauthenticate',
  accountGetRememberedLogin: 'xingmang-ui:account.getRememberedLogin',
  accountClearRememberedLogin: 'xingmang-ui:account.clearRememberedLogin',
  accountSendRegistrationCode: 'xingmang-ui:account.sendRegistrationCode',
  accountRegister: 'xingmang-ui:account.register',
  accountSendPasswordResetCode: 'xingmang-ui:account.sendPasswordResetCode',
  accountResetPassword: 'xingmang-ui:account.resetPassword',
  accountListSavedAccounts: 'xingmang-ui:account.listSavedAccounts',
  accountSwitchSavedAccount: 'xingmang-ui:account.switchSavedAccount',
  accountRemoveSavedAccount: 'xingmang-ui:account.removeSavedAccount',
  accountLogout: 'xingmang-ui:account.logout',
  accountGetProfile: 'xingmang-ui:account.getProfile',
  accountUpdateDisplayName: 'xingmang-ui:account.updateDisplayName',
  accountChangePassword: 'xingmang-ui:account.changePassword',
  accountListLoginDevices: 'xingmang-ui:account.listLoginDevices',
  accountRevokeLoginDevice: 'xingmang-ui:account.revokeLoginDevice',
  accountRevokeOtherLoginDevices: 'xingmang-ui:account.revokeOtherLoginDevices',
  billingGetCapabilities: 'xingmang-ui:billing.getCapabilities',
  billingGetBalance: 'xingmang-ui:billing.getBalance',
  billingTopupGetTopupInfo: 'xingmang-ui:billing.topup.getTopupInfo',
  billingTopupQuoteTopupAmount: 'xingmang-ui:billing.topup.quoteTopupAmount',
  billingTopupCreateTopupPayment: 'xingmang-ui:billing.topup.createTopupPayment',
  billingTopupClosePaymentWindow: 'xingmang-ui:billing.topup.closePaymentWindow',
  billingTopupListTopupOrders: 'xingmang-ui:billing.topup.listTopupOrders',
  billingTopupRedeemTopupCode: 'xingmang-ui:billing.topup.redeemTopupCode',
  billingTopupTransferAffiliateQuota: 'xingmang-ui:billing.topup.transferAffiliateQuota',
  billingTopupOpenInvoicePortal: 'xingmang-ui:billing.topup.openInvoicePortal',
  billingSubscriptionListPlans: 'xingmang-ui:billing.subscription.listPlans',
  billingSubscriptionGetSelf: 'xingmang-ui:billing.subscription.getSelf',
  billingSubscriptionUpdateBillingPreference: 'xingmang-ui:billing.subscription.updateBillingPreference',
  billingSubscriptionCreateSubscriptionPayment: 'xingmang-ui:billing.subscription.createSubscriptionPayment',
  billingSubscriptionPurchaseWithBalance: 'xingmang-ui:billing.subscription.purchaseWithBalance',
  billingSubscriptionClosePaymentWindow: 'xingmang-ui:billing.subscription.closePaymentWindow',
  chatListProviders: 'xingmang-ui:chat.listProviders',
  chatGetDefaultProvider: 'xingmang-ui:chat.getDefaultProvider',
  chatSetDefaultProvider: 'xingmang-ui:chat.setDefaultProvider',
  chatGetProviderOptions: 'xingmang-ui:chat.getProviderOptions',
  chatGetDefaults: 'xingmang-ui:chat.getDefaults',
  chatUpdateDefaults: 'xingmang-ui:chat.updateDefaults',
  chatSelectAttachments: 'xingmang-ui:chat.selectAttachments',
  chatRemoveAttachment: 'xingmang-ui:chat.removeAttachment',
  chatSelectProjectFolder: 'xingmang-ui:chat.selectProjectFolder',
  chatListConversations: 'xingmang-ui:chat.listConversations',
  chatGetConversation: 'xingmang-ui:chat.getConversation',
  chatCreateConversation: 'xingmang-ui:chat.createConversation',
  chatUpdateConversationOptions: 'xingmang-ui:chat.updateConversationOptions',
  chatSendMessage: 'xingmang-ui:chat.sendMessage',
  chatStopTurn: 'xingmang-ui:chat.stopTurn',
  chatRespondInteractiveRequest: 'xingmang-ui:chat.respondInteractiveRequest',
  chatOpenInNativeApp: 'xingmang-ui:chat.openInNativeApp',
  chatForkConversationToCli: 'xingmang-ui:chat.forkConversationToCli',
  chatCompactContext: 'xingmang-ui:chat.compactContext',
  chatGetVoiceInputState: 'xingmang-ui:chat.getVoiceInputState',
  chatDownloadVoiceModel: 'xingmang-ui:chat.downloadVoiceModel',
  chatCancelVoiceModelDownload: 'xingmang-ui:chat.cancelVoiceModelDownload',
  chatOpenSystemMicrophoneSettings: 'xingmang-ui:chat.openSystemMicrophoneSettings',
  chatStartVoiceInput: 'xingmang-ui:chat.startVoiceInput',
  chatStopVoiceInput: 'xingmang-ui:chat.stopVoiceInput',
  windowGetState: 'xingmang-ui:window.getState',
  windowMinimize: 'xingmang-ui:window.minimize',
  windowToggleMaximize: 'xingmang-ui:window.toggleMaximize',
  windowClose: 'xingmang-ui:window.close',
  windowReportReady: 'xingmang-ui:window.reportReady',
} as const

export const uiBridgeEventChannels = {
  accountEvent: 'xingmang-ui:account.event',
  billingEvent: 'xingmang-ui:billing.event',
  chatEvent: 'xingmang-ui:chat.event',
  windowEvent: 'xingmang-ui:window.event',
} as const

export type UiBridgeInvokeChannel = (typeof uiBridgeInvokeChannels)[keyof typeof uiBridgeInvokeChannels]
export type UiBridgeEventChannel = (typeof uiBridgeEventChannels)[keyof typeof uiBridgeEventChannels]
