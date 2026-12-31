import type { AccountCredentialStore } from '../account-credential-store'
import { NewApiLoginAuthResponseError, NewApiLoginRejectedError, NewApiTwoFactorExpiredError, NewApiTwoFactorRequiredError, validateLoginSessionId, type NewApiLoginInput, type NewApiPasswordChangeOutcome } from '../new-api-client'
import { accountRealms, RealmAccountError, realmForExplicitSite, type RealmAccountOwner } from '../realm-account'
import type { RealmAccountLoginResult, RealmAccountService, RealmAccountSiteId } from '../realm-account-service'
import { normalizeRealmLoginIdentifier, type RealmLoginHintSummary } from '../realm-account-vault'
import type { RelayBackendCapabilities, RelayBackendClient } from '../relay-backend'
import { savedAccountId, type SavedAccountSummary } from '../saved-accounts'
import {
  assertPasswordLength,
  buildUsernameCandidates,
  parseAccountChangePasswordInput,
  parseAccountDisplayNameInput,
  parseAccountEmailCodeInput,
  parseAccountRegisterInput,
  parseAccountResetPasswordInput,
  parseLoginDeviceIdInput,
  parseSavedAccountIdInput,
  requestMayHaveLanded,
  resolveAccountRefusal,
  resolveResetToken,
} from './account-credentials'
import {
  accountErr,
  accountOk,
  createAccountScope,
  otherAccountMessage,
  parseAccountLoginInput,
  parseAccountReauthenticateInput,
  parseAccountTwoFactorInput,
  rejectAccount,
  toAccountFailure,
  toUiSiteId,
  type AccountBasicProfile,
  type AccountCapabilities,
  type AccountCapabilitiesSnapshot,
  type AccountChangePasswordResult,
  type AccountCodeSentResult,
  type AccountDomainEvent,
  type AccountErrorCode,
  type AccountLease,
  type AccountLoginDevice,
  type AccountLoginOutcome,
  type AccountLogoutResult,
  type AccountPendingTwoFactorState,
  type AccountProfileSnapshot,
  type AccountRegisterResult,
  type AccountRememberedLoginSnapshot,
  type AccountResetPasswordResult,
  type AccountRestoringSnapshot,
  type AccountResult,
  type AccountRevokeLoginDeviceResult,
  type AccountRevokeOtherLoginDevicesResult,
  type AccountSavedEntry,
  type AccountSessionExpiredNotice,
  type AccountSessionExpiredReason,
  type AccountSessionSnapshot,
  type AccountSiteId,
} from './account-scope'

type AccountOwnedMethods = Pick<
  RelayBackendClient,
  'getProfile' | 'updateDisplayName' | 'changePassword' | 'listLoginSessions' | 'revokeLoginSession' | 'revokeOtherLoginSessions'
>
type AccountPublicMethods = Pick<RelayBackendClient, 'sendEmailVerification' | 'register' | 'sendPasswordResetEmail' | 'resetPassword'>

type AccountBackendClient = Pick<RelayBackendClient, 'getActiveSiteId' | 'getSessionState' | 'getSessionRevision' | 'getStatus'> & Partial<AccountOwnedMethods> & {
  readonly capabilities: Pick<
    RelayBackendCapabilities,
    'supportsRegistration' | 'supportsPasswordReset' | 'supportsProfileUpdate' | 'supportsSessionManagement' | 'supportsAccountSession'
  >
}

export type AccountRealmPort = Pick<RealmAccountService, 'getSiteId' | 'assertReady' | 'isTransitioning' | 'logout'> & {
  readonly client: AccountBackendClient
  login(input: NewApiLoginInput & { siteId?: RealmAccountSiteId; expectedUserId?: number }): Promise<Pick<RealmAccountLoginResult, 'account'>>
  completeTwoFactorLogin(code: string): Promise<Pick<RealmAccountLoginResult, 'account'>>
  cancelTwoFactorLogin(): void
  getPublicClient?(siteId: RealmAccountSiteId): Pick<RelayBackendClient, 'getStatus'> & Partial<AccountPublicMethods> & {
    readonly capabilities: AccountBackendClient['capabilities']
  }
  listSavedAccounts?(): Promise<readonly SavedAccountSummary[]>
  switchSavedAccount?(id: string): Promise<unknown>
  removeSavedAccount?(id: string): Promise<void>
  restoringAccount?(): { siteId: RealmAccountSiteId; userId: number } | null
  hasExpiredRestore?(): boolean
  stalledAccount?(): { siteId: RealmAccountSiteId; userId: number } | null
  latestLoginHint?(): Promise<RealmLoginHintSummary | null>
  loginHintOwner?: RealmAccountService['loginHintOwner']
}

type RememberedCredentialStore = Pick<AccountCredentialStore, 'read' | 'save' | 'clear'>
  & Partial<Pick<AccountCredentialStore, 'bindOwner'>>

export interface AccountAdapterOptions {
  readonly realmAccounts: AccountRealmPort
  credentialsStore?(siteId: RealmAccountSiteId): RememberedCredentialStore | undefined
  supportsRememberLogin?(): boolean
  startupRestoring?(): { siteId: RealmAccountSiteId; userId: number } | null
  startupPending?(): boolean
  now?(): number
  onCredentialCommitted?(owner: { siteId: RealmAccountSiteId; userId: number }): void
  /** 主进程的敏感剪贴板（到时自动清掉），只给「复制临时密码」用；密码不经过界面。 */
  writeSensitiveClipboard?(text: string): Promise<void>
}

/**
 * 找回密码那一步服务端已经把原密码换成一串临时密码、客户自己的新密码还没设上时，那串临时密码只在这里
 * 放着：丢了客户就只能再收一封邮件。不进事件和返回值；设好新密码、换账号、退出时清掉。只有客户勾了
 * 记住密码时，才跟平常一样进系统加密的那一份：账号眼下只认它，不记下来，下次打开就登不上。
 */
interface HeldResetCredential {
  readonly siteId: RealmAccountSiteId
  readonly email: string
  readonly token: string
  readonly password: string
  // 用它登上以后才知道是哪个账号。
  userId: number | null
}

interface PendingResetPassword {
  readonly held: HeldResetCredential
  readonly newPassword: string
}

type PasswordLoginAttempt =
  | { readonly kind: 'signed-in'; readonly userId: number }
  | { readonly kind: 'two-factor'; readonly cause: NewApiTwoFactorRequiredError }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'failed'; readonly cause: unknown }

type AppliedResetPassword =
  | { readonly kind: 'applied'; readonly snapshot: AccountSessionSnapshot }
  | { readonly kind: 'temporary' | 'unknown'; readonly snapshot: AccountSessionSnapshot; readonly authenticated: boolean }
  | { readonly kind: 'two-factor'; readonly expiresAt: string; readonly customerMessage: string }

interface CachedProfile {
  readonly displayName: string | null
  readonly email: string | null
}

const codeCooldownSeconds = 60
const usernameAttempts = 4
const temporaryPasswordSignedInMessage = '已登录，但新密码没有设置成功。请先复制临时密码，再到账号设置中重新设置密码。'
const temporaryPasswordSignedOutMessage = '原密码已失效，新密码还没有设置成功。请再次提交，或重新获取重置邮件。'
const newPasswordUnknownSignedInMessage = '已登录，但未能确认新密码是否生效。请在账号设置中重新设置密码。'
const newPasswordUnknownMessage = '未能确认新密码是否生效。请先用新密码登录，登录不上再重新获取重置邮件。'
const temporaryPasswordChangeUnknownMessage = '未收到账号服务的答复，新密码可能已生效。请先用新密码登录，登录不上再重新获取重置邮件。'
const passwordChangeUnknownMessage = '未收到账号服务的答复，新密码可能已生效。请勿重复修改：下次登录先用新密码，登录不上再用原密码。'

interface PendingTwoFactorChallenge {
  readonly siteId: RealmAccountSiteId
  readonly uiSiteId: AccountSiteId
  // 找回密码途中原来的登录会失效，那时改成 null，待验证的这次照旧留着。
  baselineOwner: { readonly siteId: RealmAccountSiteId; readonly userId: number } | null
  readonly identifier: string
  readonly expiresAtMs: number
  readonly expiresAt: string
  readonly customerMessage: string
  readonly pendingRememberLogin: boolean | undefined
  // 仅在「勾选记住登录且本机支持记住登录并触发两步验证」时暂存本机校验通过的密码；
  // 严禁进日志、事件或返回，并于完成/超时/取消/切号/销毁时立即置空。
  pendingCredential: string | null
  // 找回密码途中遇到两步验证：验证通过后接着把临时密码换成客户自己的新密码。清除时机同上。
  pendingReset: PendingResetPassword | null
  // 客户自己拿那串临时密码来登录的：登上以后仍然算没设过新密码。
  readonly usesHeldReset: boolean
}

interface ClientSessionRestoring {
  readonly account?: { readonly siteId?: RealmAccountSiteId; readonly userId?: number } | null
  readonly retrying?: boolean
}

function readOptionalRestoring(value: unknown): ClientSessionRestoring | null {
  if (typeof value !== 'object' || value === null) return null
  const rawAccount = Reflect.get(value, 'account')
  const rawRetrying = Reflect.get(value, 'retrying')
  const siteIdValue = typeof rawAccount === 'object' && rawAccount !== null ? Reflect.get(rawAccount, 'siteId') : undefined
  const userIdValue = typeof rawAccount === 'object' && rawAccount !== null ? Reflect.get(rawAccount, 'userId') : undefined
  return {
    account:
      typeof rawAccount === 'object' && rawAccount !== null
        ? {
            ...(siteIdValue === 'solov' || siteIdValue === 'solov-api' ? { siteId: siteIdValue } : {}),
            ...(typeof userIdValue === 'number' ? { userId: userIdValue } : {}),
          }
        : null,
    retrying: rawRetrying === true,
  }
}

function readSessionFlags(state: ReturnType<AccountBackendClient['getSessionState']>) {
  return {
    authenticated: state.authenticated,
    account: state.account,
    sessionOnly: Reflect.get(state, 'sessionOnly') === true,
    restoring: readOptionalRestoring(Reflect.get(state, 'restoring')),
  }
}

function ownerHintKey(siteId: RealmAccountSiteId, userId: number): string {
  return `${siteId}:${userId}`
}

interface TrackedOwner {
  readonly siteId: RealmAccountSiteId
  readonly uiSiteId: AccountSiteId
  readonly userId: number
  readonly username: string
  readonly identifierHint: string | null
  readonly sessionRevision: number
}

function isValidIdentifierForSite(siteId: RealmAccountSiteId, candidate: string): boolean {
  return toUiSiteId(siteId) === 'xm' || candidate.includes('@')
}

interface RegistrationStatusCache {
  readonly supportsRegistration: boolean
  readonly requiresRegistrationEmailCode: boolean
}

function defaultExpiredMessage(reason: AccountSessionExpiredReason): string {
  switch (reason) {
    case 'passwordChanged':
      return '密码已修改，请重新输入新密码登录。'
    case 'sessionRevoked':
      return '登录会话已失效，请重新登录。'
    case 'sessionExpired':
      return '登录已过期，请重新输入密码登录。'
  }
}

function toBasicProfile(
  account: { readonly userId: number; readonly username: string; readonly group: string | null },
  displayName: string | null,
): AccountBasicProfile {
  return {
    userId: account.userId,
    username: account.username,
    displayName,
    group: account.group && account.group.trim() ? account.group : null,
  }
}

function toPendingView(pending: PendingTwoFactorChallenge | null, nowMs: number): AccountPendingTwoFactorState | null {
  if (!pending || pending.expiresAtMs <= nowMs) return null
  return {
    required: true,
    identifierHint: pending.identifier,
    expiresAt: pending.expiresAt,
    customerMessage: pending.customerMessage,
  }
}

function sameNotice(left: AccountSessionExpiredNotice | null, right: AccountSessionExpiredNotice | null): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.expiredUserId === right.expiredUserId &&
    left.identifierHint === right.identifierHint &&
    left.reason === right.reason &&
    left.customerMessage === right.customerMessage
  )
}

// 仅在主进程实例运行。
export function createAccountAdapter(options: AccountAdapterOptions) {
  const { realmAccounts } = options
  const now = options.now ?? (() => Date.now())
  const scope = createAccountScope(() => realmAccounts.client.getSessionRevision?.())

  let pendingTwoFactor: PendingTwoFactorChallenge | null = null
  let twoFactorSubmitting = false
  let pendingTwoFactorTimer: ReturnType<typeof setTimeout> | null = null
  let expiredNotice: AccountSessionExpiredNotice | null = null
  let lastAuthenticatedOwner: TrackedOwner | null = null
  const lastIdentifierByOwner = new Map<string, string>()
  const registrationCache = new Map<RealmAccountSiteId, RegistrationStatusCache>()
  let explicitLogoutDepth = 0
  let authOperationDepth = 0
  let customerAuthActions = 0
  /** 最近一次要验证码的登录，是不是用找回密码换出来的那串临时密码。验证码过期清掉以后还要用它说明情况。 */
  let lastChallengeIsReset = false
  let heldReset: HeldResetCredential | null = null
  let credentialOperationRunning = false
  const profileByOwner = new Map<string, CachedProfile>()
  const expiredSavedIds = new Set<string>()

  function activeSiteId(): RealmAccountSiteId {
    return realmAccounts.client.getActiveSiteId?.() ?? realmAccounts.getSiteId()
  }

  function resolveTrackedIdentifierHint(siteId: RealmAccountSiteId, userId: number, username: string): string | null {
    const remembered = lastIdentifierByOwner.get(ownerHintKey(siteId, userId))
    if (remembered && isValidIdentifierForSite(siteId, remembered)) return remembered
    return isValidIdentifierForSite(siteId, username) ? username : null
  }

  function rememberLoginSupported(sessionOnly: boolean): boolean {
    if (sessionOnly) return false
    if (options.supportsRememberLogin) return Boolean(options.supportsRememberLogin())
    return Boolean(options.credentialsStore?.(activeSiteId()))
  }

  function buildCapabilitiesFor(siteId: RealmAccountSiteId, sessionOnly: boolean): AccountCapabilities {
    const uiSite = toUiSiteId(siteId)
    const xm = uiSite === 'xm'
    const publicClient = realmAccounts.getPublicClient?.(siteId) ?? realmAccounts.client
    const flags = publicClient.capabilities
    const cachedStatus = registrationCache.get(siteId)
    const baseSupportsRegistration = xm && flags.supportsRegistration
    const supportsRegistration = xm ? (cachedStatus ? cachedStatus.supportsRegistration : baseSupportsRegistration) : false
    return {
      accountKind: xm ? 'xingmang' : 'legacy',
      supportsPasswordLogin: true,
      // 验证码登录默认关闭；由外部控制何时接通，客户端不擅自打开。
      supportsVerificationCodeLogin: false,
      supportsRegistration,
      requiresRegistrationEmailCode: supportsRegistration ? (cachedStatus?.requiresRegistrationEmailCode ?? false) : false,
      supportsPasswordReset: xm && flags.supportsPasswordReset,
      supportsTwoFactorLogin: xm,
      supportsSavedAccountSwitch: flags.supportsAccountSession,
      supportsDisplayNameUpdate: flags.supportsProfileUpdate,
      supportsChangePassword: flags.supportsProfileUpdate,
      supportsPersistentSession: !sessionOnly,
      supportsRememberLogin: rememberLoginSupported(sessionOnly),
      supportsLoginDevices: xm && flags.supportsSessionManagement,
      passwordMinLength: xm ? 8 : 6,
      passwordMaxLength: xm ? 20 : 256,
    }
  }

  function clearPendingTwoFactorTimer(): void {
    if (!pendingTwoFactorTimer) return
    clearTimeout(pendingTwoFactorTimer)
    pendingTwoFactorTimer = null
  }

  function clearPendingTwoFactor(): void {
    clearPendingTwoFactorTimer()
    if (!pendingTwoFactor) return
    pendingTwoFactor.pendingCredential = null
    pendingTwoFactor.pendingReset = null
    pendingTwoFactor = null
  }

  function schedulePendingTwoFactorExpiry(challenge: PendingTwoFactorChallenge): void {
    clearPendingTwoFactorTimer()
    const delayMs = Math.max(0, challenge.expiresAtMs - now())
    const boundedDelayMs = Math.min(delayMs, 2_147_483_647)
    const timer = setTimeout(() => {
      if (pendingTwoFactorTimer === timer) {
        pendingTwoFactorTimer = null
      }
      if (scope.isDisposed() || pendingTwoFactor !== challenge || authOperationDepth > 0) {
        return
      }
      if (challenge.expiresAtMs > now()) {
        schedulePendingTwoFactorExpiry(challenge)
        return
      }
      clearPendingTwoFactor()
      syncAndEmit({ detectExpiry: true })
    }, boundedDelayMs)
    timer.unref?.()
    pendingTwoFactorTimer = timer
  }

  function buildRestoringSnapshot(
    siteId: RealmAccountSiteId,
    state: ReturnType<typeof readSessionFlags>,
  ): AccountRestoringSnapshot | null {
    if (state.authenticated) return null
    if (state.restoring) {
      const userId = state.restoring.account?.userId
      const retrying = Boolean(state.restoring.retrying)
      return {
        userId: typeof userId === 'number' && Number.isSafeInteger(userId) && userId > 0 ? userId : null,
        retrying,
        customerMessage: retrying ? '暂时连不上账号服务，登录仍保留，正在重试恢复。' : '正在恢复上次登录，请稍候。',
      }
    }
    const activeRestore = realmAccounts.restoringAccount?.() ?? options.startupRestoring?.() ?? null
    if (activeRestore && activeRestore.siteId === siteId) {
      return {
        userId: activeRestore.userId,
        retrying: false,
        customerMessage: '正在恢复上次登录，请稍候。',
      }
    }
    // 本机账号库还没读完，不能把未知当成已退出，也不猜测身份或授权。
    if (options.startupPending?.()) return { userId: null, retrying: false, customerMessage: '正在恢复上次登录，请稍候。' }
    return null
  }

  /**
   * 重置以后旧登录本来就会失效。这时正等着输的若是找回密码的验证码，就让客户接着输完：清掉它，
   * 原密码、新密码就都登不上了。换成别的账号登录、客户自己退出时照旧清。
   */
  function keepResetChallenge(uiSite: AccountSiteId): boolean {
    if (!pendingTwoFactor?.pendingReset || pendingTwoFactor.uiSiteId !== uiSite) return false
    pendingTwoFactor.baselineOwner = null
    return true
  }

  function expireTwoFactorIfStale(): boolean {
    if (!pendingTwoFactor || pendingTwoFactor.expiresAtMs > now()) return false
    clearPendingTwoFactor()
    return true
  }

  function readSessionSnapshot(): AccountSessionSnapshot {
    expireTwoFactorIfStale()
    const siteId = activeSiteId()
    const uiSite = toUiSiteId(siteId)
    const rev = scope.revision()
    const state = readSessionFlags(realmAccounts.client.getSessionState())
    const sessionOnly = state.sessionOnly
    const capabilities = buildCapabilitiesFor(siteId, sessionOnly)
    const authenticated = Boolean(state.authenticated && state.account)
    const lease: AccountLease | null =
      authenticated && state.account && Number.isSafeInteger(state.account.userId) && state.account.userId > 0
        ? { siteId: uiSite, userId: state.account.userId, sessionRevision: rev }
        : null
    const restoring = buildRestoringSnapshot(siteId, state)
    const pendingView = pendingTwoFactor?.uiSiteId === uiSite
      ? toPendingView(pendingTwoFactor, now())
      : null
    // 恢复失败时这里可能还没建起来，没有 lastAuthenticatedOwner 可供推断。
    let notice = !authenticated && !restoring ? expiredNotice : null
    if (!authenticated && !restoring && !notice && !pendingView && realmAccounts.hasExpiredRestore?.()) {
      notice = { expiredUserId: null, identifierHint: null, reason: 'sessionExpired', customerMessage: defaultExpiredMessage('sessionExpired') }
    }
    return {
      authenticated: Boolean(lease),
      sessionRevision: rev,
      lease,
      account: lease && state.account ? toBasicProfile(state.account, profileByOwner.get(ownerHintKey(siteId, state.account.userId))?.displayName ?? null) : null,
      restoring,
      expiredNotice: notice ? { ...notice } : null,
      pendingTwoFactor: pendingView,
      sessionOnly,
      pendingNewPasswordSetup: Boolean(lease && heldReset && heldReset.siteId === siteId && heldReset.userId === lease.userId),
      capabilities,
    }
  }

  function leaseKeyOf(snapshot: AccountSessionSnapshot): string {
    return JSON.stringify([snapshot.lease?.siteId ?? toUiSiteId(activeSiteId()), snapshot.lease?.userId ?? null, snapshot.sessionRevision])
  }

  function snapshotKeyOf(snapshot: AccountSessionSnapshot): string {
    return JSON.stringify([
      snapshot.authenticated,
      snapshot.sessionRevision,
      snapshot.lease,
      snapshot.account,
      snapshot.restoring,
      snapshot.expiredNotice,
      snapshot.pendingTwoFactor,
      snapshot.sessionOnly,
      snapshot.pendingNewPasswordSetup,
    ])
  }

  const initialSnapshot = readSessionSnapshot()
  if (initialSnapshot.authenticated && initialSnapshot.account && initialSnapshot.lease) {
    const siteId = activeSiteId()
    lastAuthenticatedOwner = {
      siteId,
      uiSiteId: initialSnapshot.lease.siteId,
      userId: initialSnapshot.account.userId,
      username: initialSnapshot.account.username,
      identifierHint: resolveTrackedIdentifierHint(siteId, initialSnapshot.account.userId, initialSnapshot.account.username),
      sessionRevision: initialSnapshot.sessionRevision,
    }
  }
  let publishedLeaseKey = leaseKeyOf(initialSnapshot)
  let publishedSnapshotKey = snapshotKeyOf(initialSnapshot)

  function syncAndEmit(
    emitOptions: {
      readonly detectExpiry?: boolean
      readonly reason?: AccountSessionExpiredReason
      readonly twoFactorPending?: AccountPendingTwoFactorState
    } = {},
  ): AccountSessionSnapshot {
    const siteId = activeSiteId()
    const uiSite = toUiSiteId(siteId)
    const state = readSessionFlags(realmAccounts.client.getSessionState())
    const authenticated = Boolean(state.authenticated && state.account)
    const rev = scope.revision()
    const preservingNewChallenge = emitOptions.twoFactorPending !== undefined

    if (authenticated && state.account) {
      expiredNotice = null
      if (heldReset && heldReset.userId !== null && (heldReset.siteId !== siteId || heldReset.userId !== state.account.userId)) {
        heldReset = null
      }
      if (!preservingNewChallenge && pendingTwoFactor) {
        const ownerUnchanged =
          pendingTwoFactor.baselineOwner !== null &&
          pendingTwoFactor.baselineOwner.siteId === siteId &&
          pendingTwoFactor.baselineOwner.userId === state.account.userId &&
          pendingTwoFactor.uiSiteId === uiSite
        if (!ownerUnchanged) {
          clearPendingTwoFactor()
        }
      }
      lastAuthenticatedOwner = {
        siteId,
        uiSiteId: uiSite,
        userId: state.account.userId,
        username: state.account.username,
        identifierHint: resolveTrackedIdentifierHint(siteId, state.account.userId, state.account.username),
        sessionRevision: rev,
      }
    } else if (
      emitOptions.detectExpiry &&
      explicitLogoutDepth === 0 &&
      lastAuthenticatedOwner &&
      !state.restoring &&
      !(realmAccounts.restoringAccount?.() ?? options.startupRestoring?.())
    ) {
      const lostOwner = lastAuthenticatedOwner
      lastAuthenticatedOwner = null
      // 正等着输验证码的若是这次找回，不提“登录已过期”：验证完就是新的登录。
      const finishingReset = keepResetChallenge(uiSite)
      if (!finishingReset && !preservingNewChallenge) clearPendingTwoFactor()
      if (!finishingReset && lostOwner.uiSiteId === uiSite && rev !== lostOwner.sessionRevision) {
        const reason = emitOptions.reason ?? 'sessionExpired'
        expiredNotice = {
          expiredUserId: lostOwner.userId,
          identifierHint: lostOwner.identifierHint,
          reason,
          customerMessage: defaultExpiredMessage(reason),
        }
      }
    } else if (!preservingNewChallenge && pendingTwoFactor && !keepResetChallenge(uiSite) && (pendingTwoFactor.uiSiteId !== uiSite || pendingTwoFactor.baselineOwner !== null)) {
      clearPendingTwoFactor()
    }

    const nextSnapshot = readSessionSnapshot()
    const nextLeaseKey = leaseKeyOf(nextSnapshot)
    const nextSnapshotKey = snapshotKeyOf(nextSnapshot)
    let emittedExpiredNotice: AccountSessionExpiredNotice | null = null

    if (
      emitOptions.detectExpiry &&
      expiredNotice &&
      !nextSnapshot.authenticated &&
      !nextSnapshot.restoring &&
      !sameNotice(expiredNotice, null) &&
      nextSnapshotKey !== publishedSnapshotKey &&
      nextSnapshot.expiredNotice
    ) {
      emittedExpiredNotice = nextSnapshot.expiredNotice
    }

    if (emittedExpiredNotice) {
      scope.emit({ type: 'session-expired', sessionRevision: nextSnapshot.sessionRevision, notice: emittedExpiredNotice })
    }
    if (nextLeaseKey !== publishedLeaseKey) {
      publishedLeaseKey = nextLeaseKey
      scope.emit({ type: 'account-scope-reset', sessionRevision: nextSnapshot.sessionRevision, lease: nextSnapshot.lease })
    }
    if (emitOptions.twoFactorPending && nextSnapshot.pendingTwoFactor) {
      scope.emit({ type: 'two-factor-required', sessionRevision: nextSnapshot.sessionRevision, pending: nextSnapshot.pendingTwoFactor })
    }
    if (nextSnapshotKey !== publishedSnapshotKey) {
      publishedSnapshotKey = nextSnapshotKey
      scope.emit({ type: 'session-changed', sessionRevision: nextSnapshot.sessionRevision, session: nextSnapshot })
    }

    return nextSnapshot
  }

  async function persistRememberedLogin(
    siteId: RealmAccountSiteId,
    identifier: string,
    password: string,
    rememberLogin: boolean | undefined,
    session: AccountSessionSnapshot,
  ): Promise<void> {
    if (rememberLogin === undefined) return
    if (!rememberLoginSupported(session.sessionOnly)) return
    const store = options.credentialsStore?.(siteId)
    if (!store) return
    if (rememberLogin) {
      if (!session.lease || session.lease.siteId !== toUiSiteId(siteId)) return
      await store.save(identifier, password, { realmId: realmForExplicitSite(siteId), userId: String(session.lease.userId) }).catch(() => undefined)
      return
    }
    await store.clear().catch(() => undefined)
  }

  /** 客户自己动手登录、换账号或退出了。正在收尾的找回密码看到它变了，就不再替客户登录。 */
  function noteCustomerAuthAction(): void {
    customerAuthActions += 1
  }

  async function withAuthTransitionGuard<T>(work: () => Promise<T>): Promise<T> {
    authOperationDepth += 1
    try {
      return await work()
    } finally {
      authOperationDepth -= 1
    }
  }

  function assertNotDisposed(): void {
    if (scope.isDisposed()) rejectAccount('ACCOUNT_SWITCHED')
  }

  // 预先验证允许原账号继续查资料、跑任务。第二次登录却不能清掉还在验证的那次验证码。
  function assertAuthReady(): void {
    if (realmAccounts.isTransitioning?.()) throw new RealmAccountError('BUSY')
    realmAccounts.assertReady()
  }

  function isActiveOwner(siteId: RealmAccountSiteId, userId: number): boolean {
    const state = readSessionFlags(realmAccounts.client.getSessionState())
    return Boolean(state.authenticated && state.account && activeSiteId() === siteId && state.account.userId === userId)
  }

  async function resolveReauthenticateTarget(parsed: ReturnType<typeof parseAccountReauthenticateInput>, siteId: RealmAccountSiteId) {
    const state = realmAccounts.client.getSessionState()
    const stalled = realmAccounts.stalledAccount?.()
    const expectedUserId =
      expiredNotice?.expiredUserId ??
      (state.authenticated ? state.account?.userId ?? null : null) ??
      (stalled && stalled.siteId === siteId ? stalled.userId : null)

    const targetRealm = realmForExplicitSite(siteId)
    const targetOrigin = accountRealms[targetRealm].origin
    let resolvedUserId = expectedUserId
    let resolvedUsername: string | null =
      state.authenticated && state.account
        ? state.account.username
        : lastAuthenticatedOwner && lastAuthenticatedOwner.siteId === siteId && lastAuthenticatedOwner.userId === resolvedUserId
          ? lastAuthenticatedOwner.username
          : null

    let cachedSavedAccounts: readonly SavedAccountSummary[] | undefined
    const getSavedAccounts = async (): Promise<readonly SavedAccountSummary[]> => {
      cachedSavedAccounts ??= await realmAccounts.listSavedAccounts?.() ?? []
      return cachedSavedAccounts
    }

    if (parsed.savedAccountId !== undefined) {
      const saved = (await getSavedAccounts()).find(
        entry => entry.id === parsed.savedAccountId && entry.origin === targetOrigin,
      )
      if (!saved) {
        return rejectAccount('SAVED_ACCOUNT_NOT_FOUND')
      }
      if (resolvedUserId !== null && saved.userId !== resolvedUserId) {
        return rejectAccount('INVALID_INPUT', otherAccountMessage)
      }
      resolvedUserId = saved.userId
      resolvedUsername = saved.username
    }

    if (parsed.identifier !== undefined) {
      if (!isValidIdentifierForSite(siteId, parsed.identifier)) {
        return rejectAccount('INVALID_INPUT', '请输入当前账号对应的登录邮箱。')
      }
      if (resolvedUserId !== null) {
        const normalized = normalizeRealmLoginIdentifier(parsed.identifier)
        const owner = await realmAccounts.loginHintOwner?.(normalized)
        if (owner && (owner.realmId !== targetRealm || Number(owner.userId) !== resolvedUserId)) {
          return rejectAccount('INVALID_INPUT', otherAccountMessage)
        }
        const savedList = await getSavedAccounts()
        if (resolvedUsername === null) {
          resolvedUsername = savedList.find(entry => entry.origin === targetOrigin && entry.userId === resolvedUserId)?.username ?? null
        }
        const normalizedLower = normalized.toLowerCase()
        const savedConflict = savedList.some(
          entry => entry.origin === targetOrigin && entry.username.trim().toLowerCase() === normalizedLower && entry.userId !== resolvedUserId,
        )
        if (savedConflict) {
          return rejectAccount('INVALID_INPUT', otherAccountMessage)
        }
        if (resolvedUsername !== null && !parsed.identifier.includes('@') && normalizedLower !== resolvedUsername.trim().toLowerCase()) {
          return rejectAccount('INVALID_INPUT', otherAccountMessage)
        }
      }
      return { expectedUserId: resolvedUserId, identifier: parsed.identifier }
    }

    if (
      expiredNotice &&
      (resolvedUserId === null || expiredNotice.expiredUserId === resolvedUserId) &&
      expiredNotice.identifierHint &&
      isValidIdentifierForSite(siteId, expiredNotice.identifierHint)
    ) {
      return { expectedUserId: resolvedUserId, identifier: expiredNotice.identifierHint }
    }
    if (resolvedUserId !== null) {
      const rememberedHint = lastIdentifierByOwner.get(ownerHintKey(siteId, resolvedUserId))
      if (rememberedHint && isValidIdentifierForSite(siteId, rememberedHint)) {
        return { expectedUserId: resolvedUserId, identifier: rememberedHint }
      }
      const latestHint = await realmAccounts.latestLoginHint?.()
      if (latestHint && latestHint.realmId === targetRealm && isValidIdentifierForSite(siteId, latestHint.identifier)) {
        const owner = await realmAccounts.loginHintOwner?.(normalizeRealmLoginIdentifier(latestHint.identifier))
        if (owner && owner.realmId === targetRealm && Number(owner.userId) === resolvedUserId) {
          return { expectedUserId: resolvedUserId, identifier: latestHint.identifier }
        }
      }
      if (resolvedUsername && isValidIdentifierForSite(siteId, resolvedUsername)) {
        return { expectedUserId: resolvedUserId, identifier: resolvedUsername }
      }
    }
    return rejectAccount('INVALID_INPUT', toUiSiteId(siteId) === 'api' ? '请输入当前账号对应的登录邮箱。' : '请输入需要重新登录的账号或邮箱。')
  }

  function handleTwoFactorChallengeError(
    siteId: RealmAccountSiteId,
    identifier: string,
    rememberLogin: boolean | undefined,
    credential: string,
    cause: NewApiTwoFactorRequiredError,
    pendingReset: PendingResetPassword | null = null,
  ): AccountResult<Extract<AccountLoginOutcome, { status: 'two-factor-required' }>> {
    const uiSite = toUiSiteId(siteId)
    const expiresAt = new Date(cause.expiresAt).toISOString()
    const currentState = readSessionFlags(realmAccounts.client.getSessionState())
    const baselineOwner = currentState.authenticated && currentState.account ? { siteId: activeSiteId(), userId: currentState.account.userId } : null
    const canStageCredential = rememberLogin === true && rememberLoginSupported(currentState.sessionOnly)
    lastChallengeIsReset = pendingReset !== null || isHeldResetPassword(siteId, credential)
    pendingTwoFactor = {
      siteId,
      uiSiteId: uiSite,
      baselineOwner,
      identifier,
      expiresAtMs: cause.expiresAt,
      expiresAt,
      customerMessage: '此账号已开启双重验证，请输入验证器中的最新验证码。',
      pendingRememberLogin: rememberLogin,
      pendingCredential: canStageCredential ? credential : null,
      pendingReset,
      usesHeldReset: pendingReset === null && lastChallengeIsReset,
    }
    const pendingView = toPendingView(pendingTwoFactor, now())
    if (!pendingView) {
      clearPendingTwoFactor()
      syncAndEmit({ detectExpiry: true })
      return accountErr('TWO_FACTOR_EXPIRED', '两步验证已超时，请重新输入密码登录。', { actionHint: 'sign-in' })
    }
    schedulePendingTwoFactorExpiry(pendingTwoFactor)
    syncAndEmit({ detectExpiry: true, twoFactorPending: pendingView })
    return accountOk({
      status: 'two-factor-required',
      expiresAt: pendingView.expiresAt,
      customerMessage: pendingView.customerMessage,
    })
  }

  // keepHeldReset：这次登录用的就是那串临时密码，还要留着它补设新密码。别的登录成功都说明客户手上有能用的密码。
  function finalizeLoginSuccess(siteId: RealmAccountSiteId, userId: number, identifier: string, keepHeldReset = false): AccountSessionSnapshot {
    lastIdentifierByOwner.set(ownerHintKey(siteId, userId), identifier)
    expiredSavedIds.delete(savedAccountId(accountRealms[realmForExplicitSite(siteId)].origin, userId))
    if (!keepHeldReset) heldReset = null
    expiredNotice = null
    clearPendingTwoFactor()
    const snapshot = syncAndEmit()
    try {
      options.onCredentialCommitted?.({ siteId, userId })
    } catch {
      // 通知回调异常不应否决已提交的登录。
    }
    return snapshot
  }

  function isHeldResetPassword(siteId: RealmAccountSiteId, password: string): boolean {
    return heldReset !== null && heldReset.siteId === siteId && heldReset.password === password
  }

  /** 客户找回到一半去登录别的账号，那个账号的原密码没动过，不能说它失效了。 */
  function mustExplainHeldReset(): boolean {
    return heldReset !== null && heldReset.siteId === activeSiteId() && lastChallengeIsReset
  }

  /**
   * 重置链接已经用掉、新密码还没设上：原密码肯定不能用了，光说“请重新输入密码登录”会让客户拿着哪个都登不上。
   * 手里还有那串临时密码时，不管这一步因为什么停下，都说清楚现在是什么情况、接下来怎么办。
   */
  function explainHeldReset<T>(result: AccountResult<T>): AccountResult<T> {
    if (result.ok || !mustExplainHeldReset()) return result
    return { ok: false, error: { ...result.error, customerMessage: temporaryPasswordSignedOutMessage } }
  }

  /** 改密码、注册、找回这几步一次只做一件：连点两下会把同一个请求发两遍。 */
  async function runCredentialOperation<T>(work: () => Promise<AccountResult<T>>): Promise<AccountResult<T>> {
    try {
      assertNotDisposed()
      assertAuthReady()
      if (credentialOperationRunning) return accountErr('BUSY')
      credentialOperationRunning = true
      try {
        return await work()
      } finally {
        credentialOperationRunning = false
      }
    } catch (cause) {
      return toAccountFailure(cause)
    }
  }

  interface ActiveOwner {
    readonly siteId: RealmAccountSiteId
    readonly userId: number
    readonly username: string
    readonly group: string | null
    readonly revision: number
  }

  function requireActiveOwner(): ActiveOwner {
    const state = readSessionFlags(realmAccounts.client.getSessionState())
    if (!state.authenticated || !state.account) return rejectAccount('UNAUTHENTICATED', undefined, { actionHint: 'sign-in' })
    const { userId, username, group } = state.account
    return { siteId: activeSiteId(), userId, username, group, revision: scope.revision() }
  }

  function assertCurrentOwner(owner: ActiveOwner): void {
    assertNotDisposed()
    if (scope.revision() !== owner.revision || !isActiveOwner(owner.siteId, owner.userId)) rejectAccount('ACCOUNT_SWITCHED')
  }

  /** 只对当前账号做的事：等回来时已经换了人、重新登录过，结果就不能算到现在这个账号头上。 */
  async function runForActiveOwner<T>(work: (owner: ActiveOwner) => Promise<T>): Promise<T> {
    assertNotDisposed()
    const owner = requireActiveOwner()
    const value = await work(owner)
    assertCurrentOwner(owner)
    return value
  }

  function capabilitiesNow(siteId: RealmAccountSiteId): AccountCapabilities {
    return buildCapabilitiesFor(siteId, readSessionFlags(realmAccounts.client.getSessionState()).sessionOnly)
  }

  // 旧版本没记登录名归属，才按本站用户名兼容。查到的归属优先，即使另一个账号跟它同名。
  async function rememberedLoginMatches(siteId: RealmAccountSiteId, identifier: string, userId: number, legacyUsername: string | null, saved?: RealmAccountOwner): Promise<boolean | null> {
    const normalized = normalizeRealmLoginIdentifier(identifier)
    const realmId = realmForExplicitSite(siteId)
    const owner = await realmAccounts.loginHintOwner?.(normalized, realmId)
    // A downgrade can lose the secondary site's hint. Only use the proof
    // saved with this credential if it agrees with all available evidence.
    if (saved) {
      if (saved.realmId !== realmId || (owner && (owner.realmId !== realmId || owner.userId !== saved.userId))) return null
      return saved.userId === String(userId)
    }
    if (owner) return owner.realmId === realmId && owner.userId === String(userId)
    if (legacyUsername === null) return null
    if (normalizeRealmLoginIdentifier(legacyUsername) === normalized) return true
    // 记住的是邮箱、本机又没留下归属时，光凭用户名对不上分不出是别人的，还是这位客户用邮箱登录的。
    return normalized.includes('@') ? null : false
  }

  function unknownRememberedLogin(): never {
    return rejectAccount('SERVER_ERROR', '暂时无法确认是否已记住密码，请重新打开账号资料。')
  }

  async function matchesProfile(owner: ActiveOwner, identifier: string, saved?: RealmAccountOwner): Promise<boolean> {
    if (!realmAccounts.loginHintOwner) return unknownRememberedLogin()
    const matches = await rememberedLoginMatches(owner.siteId, identifier, owner.userId, owner.username, saved).catch(() => null)
    assertCurrentOwner(owner)
    return matches ?? unknownRememberedLogin()
  }

  async function readRememberedIdentifier(store: RememberedCredentialStore | undefined, owner: ActiveOwner | null, purpose: 'display' | 'clear'): Promise<string | null> {
    if (!owner) return (await store?.read().catch(() => null))?.identifier ?? null
    if (!store) return unknownRememberedLogin()
    const remembered = await store.read('profile').catch(unknownRememberedLogin)
    if (!remembered) return null
    if (!await matchesProfile(owner, remembered.identifier, remembered.owner)) return null
    // 旧版留下的记录只有在本站确认归属后才能补记。退回旧版再升级时，账号库可能只剩另一站的记录。
    if (purpose === 'display' && !remembered.owner && store.bindOwner) {
      const confirmed = await store.bindOwner(remembered, async () => {
        if (!await matchesProfile(owner, remembered.identifier)) return null
        return { realmId: realmForExplicitSite(owner.siteId), userId: String(owner.userId) }
      }).catch(unknownRememberedLogin)
      if (!confirmed) return unknownRememberedLogin()
    }
    return remembered.identifier
  }

  // 密码已经改了（或可能改了）才走到这里，所以不抛错：记住密码没跟上，不能把改成了说成没改成。
  async function replaceRememberedPassword(owner: Pick<ActiveOwner, 'siteId' | 'userId' | 'username'>, password: string | null): Promise<void> {
    const store = options.credentialsStore?.(owner.siteId)
    const remembered = await store?.read('profile').catch(() => null)
    if (!store || !remembered) return
    if (!await rememberedLoginMatches(owner.siteId, remembered.identifier, owner.userId, owner.username, remembered.owner).catch(() => false)) return
    if (password === null) await store.clear().catch(() => undefined)
    else await store.save(remembered.identifier, password, remembered.owner).catch(() => store.clear().catch(() => undefined))
  }

  // 重置以后原密码肯定不能用了：本机记着的若是这个邮箱的那份，就清掉。
  async function forgetRememberedForEmail(siteId: RealmAccountSiteId, email: string): Promise<void> {
    const store = options.credentialsStore?.(siteId)
    const remembered = await store?.read().catch(() => null)
    if (!store || !remembered) return
    const matches = await (async () => {
      if (normalizeRealmLoginIdentifier(remembered.identifier) === normalizeRealmLoginIdentifier(email)) return true
      const owner = await realmAccounts.loginHintOwner?.(normalizeRealmLoginIdentifier(email))
      return Boolean(owner && owner.realmId === realmForExplicitSite(siteId)
        && await rememberedLoginMatches(siteId, remembered.identifier, Number(owner.userId), null))
    })().catch(() => false)
    if (matches) await store.clear().catch(() => undefined)
  }

  /** 只试着登录，不发事件、不收尾：注册和找回要等后面的步骤也做完，界面才该看见登录变化。 */
  async function attemptPasswordLogin(siteId: RealmAccountSiteId, identifier: string, password: string): Promise<PasswordLoginAttempt> {
    try {
      const result = await realmAccounts.login({ username: identifier, password, siteId })
      assertNotDisposed()
      if (!isActiveOwner(siteId, result.account.userId)) return { kind: 'failed', cause: new RealmAccountError('STALE') }
      return { kind: 'signed-in', userId: result.account.userId }
    } catch (cause) {
      assertNotDisposed()
      if (cause instanceof NewApiTwoFactorRequiredError) return { kind: 'two-factor', cause }
      if (cause instanceof NewApiLoginRejectedError || (cause instanceof RealmAccountError && cause.code === 'LOGIN_REJECTED')) {
        return { kind: 'rejected' }
      }
      return { kind: 'failed', cause }
    }
  }

  function failureCodeOf(cause: unknown): AccountErrorCode {
    const failure = toAccountFailure(cause)
    return failure.ok ? 'SERVER_ERROR' : failure.error.code
  }

  function settleReset(kind: 'temporary' | 'unknown', held: HeldResetCredential): AppliedResetPassword {
    const authenticated = held.userId !== null && isActiveOwner(held.siteId, held.userId)
    if (authenticated && held.userId !== null) {
      heldReset = held
      return { kind, authenticated, snapshot: finalizeLoginSuccess(held.siteId, held.userId, held.email, true) }
    }
    return { kind, authenticated, snapshot: syncAndEmit({ detectExpiry: true, reason: 'passwordChanged' }) }
  }

  /**
   * 已经用临时密码登上，把它换成客户自己的新密码。改密码报了失败不等于没改成：服务端可能已经存好了，
   * 只是回话没到。先弄清楚账号现在认哪个密码再下结论，拿不准就说拿不准。
   */
  async function applyResetPassword(
    held: HeldResetCredential,
    newPassword: string,
    userId: number,
    rememberLogin: boolean | undefined,
  ): Promise<AppliedResetPassword> {
    held.userId = userId
    const startedAt = customerAuthActions
    let outcome: NewApiPasswordChangeOutcome | undefined
    try {
      if (!realmAccounts.client.changePassword) rejectAccount('UNSUPPORTED')
      await realmAccounts.client.changePassword({ originalPassword: held.password, newPassword }, next => { outcome = next })
      outcome = 'changed'
    } catch {
      // 原话不留：里面可能带着账号服务的原文。下面只看改没改成。
    }
    assertNotDisposed()
    const signedIn = isActiveOwner(held.siteId, userId)
    if (outcome === 'changed' && signedIn) {
      return { kind: 'applied', snapshot: finalizeLoginSuccess(held.siteId, userId, held.email) }
    }
    // 等回话时客户已经退出，或者登上了别的账号：下面的试登会把客户刚做的事改回去，只说没能确认。
    if (customerAuthActions !== startedAt) return settleReset('unknown', held)
    if (outcome !== 'changed' && outcome !== 'unconfirmed') {
      if (!signedIn) await attemptPasswordLogin(held.siteId, held.email, held.password)
      return settleReset('temporary', held)
    }
    const probe = await attemptPasswordLogin(held.siteId, held.email, newPassword)
    if (probe.kind === 'signed-in') {
      return { kind: 'applied', snapshot: finalizeLoginSuccess(held.siteId, probe.userId, held.email) }
    }
    if (probe.kind === 'two-factor') {
      // 走到要验证码这一步，说明新密码已经对上了：接下来就是一次普通的两步验证登录。
      const challenge = handleTwoFactorChallengeError(held.siteId, held.email, rememberLogin, newPassword, probe.cause)
      if (challenge.ok) {
        heldReset = null
        return { kind: 'two-factor', expiresAt: challenge.data.expiresAt, customerMessage: challenge.data.customerMessage }
      }
    }
    return settleReset(probe.kind === 'rejected' && outcome !== 'changed' ? 'temporary' : 'unknown', held)
  }

  async function persistResetPassword(
    applied: AppliedResetPassword,
    held: HeldResetCredential,
    newPassword: string,
    rememberLogin: boolean | undefined,
  ): Promise<void> {
    // 换临时密码时只认得出按邮箱记的那份；登上以后知道了用户名，按用户名记着的旧密码也要清掉。
    if (applied.kind !== 'two-factor' && applied.snapshot.account && applied.snapshot.account.userId === held.userId) {
      const { userId, username } = applied.snapshot.account
      await replaceRememberedPassword({ siteId: held.siteId, userId, username }, null)
    }
    if (applied.kind === 'applied') {
      await persistRememberedLogin(held.siteId, held.email, newPassword, rememberLogin, applied.snapshot)
    } else if (applied.kind === 'temporary' && rememberLogin === true) {
      // 勾了记住密码：账号眼下认的是这串临时密码，记下它，下次打开还登得上。
      await persistRememberedLogin(held.siteId, held.email, held.password, true, applied.snapshot)
    }
  }

  function toResetResult(applied: AppliedResetPassword): AccountResult<AccountResetPasswordResult> {
    if (applied.kind === 'applied') {
      return accountOk({ status: 'signed-in', session: applied.snapshot, customerMessage: '密码已重置，并已登录。' })
    }
    if (applied.kind === 'two-factor') {
      return accountOk({ status: 'needs-two-factor', expiresAt: applied.expiresAt, customerMessage: applied.customerMessage })
    }
    const { snapshot, authenticated } = applied
    const customerMessage = applied.kind === 'unknown'
      ? authenticated ? newPasswordUnknownSignedInMessage : newPasswordUnknownMessage
      : authenticated ? temporaryPasswordSignedInMessage : temporaryPasswordSignedOutMessage
    return accountOk({
      status: 'newPasswordApplyFailed',
      activeCredentialKind: applied.kind,
      authenticated,
      // 没登上时，如果还登着的是另一个账号，那份会话跟这次找回无关，不能交出去当作结果。
      session: authenticated || !snapshot.authenticated ? snapshot : null,
      canRetryApplyNewPassword: authenticated,
      customerMessage,
    })
  }

  function toProfileSnapshot(owner: ActiveOwner, username: string, group: string | null, profile: CachedProfile): AccountProfileSnapshot {
    return {
      userId: owner.userId,
      username,
      displayName: profile.displayName,
      email: profile.email,
      group: group && group.trim() ? group : null,
      updatedAt: new Date(now()).toISOString(),
    }
  }

  async function readProfile(owner: ActiveOwner): Promise<AccountProfileSnapshot> {
    if (!realmAccounts.client.getProfile) return rejectAccount('UNSUPPORTED')
    const detail = await realmAccounts.client.getProfile()
    if (detail.userId !== owner.userId) return rejectAccount('ACCOUNT_SWITCHED')
    const profile: CachedProfile = {
      displayName: detail.displayName?.trim() || null,
      email: detail.email?.trim() || null,
    }
    profileByOwner.set(ownerHintKey(owner.siteId, owner.userId), profile)
    return toProfileSnapshot(owner, detail.username, detail.group, profile)
  }

  async function readSavedEntries(): Promise<readonly AccountSavedEntry[]> {
    if (!realmAccounts.listSavedAccounts) return rejectAccount('UNSUPPORTED')
    const accounts = await realmAccounts.listSavedAccounts()
    const siteId = activeSiteId()
    const origin = accountRealms[realmForExplicitSite(siteId)].origin
    return accounts.filter(entry => entry.origin === origin).map(entry => {
      const isCurrent = isActiveOwner(siteId, entry.userId)
      return {
        savedAccountId: entry.id,
        userId: entry.userId,
        username: entry.username,
        displayName: profileByOwner.get(ownerHintKey(siteId, entry.userId))?.displayName ?? null,
        isCurrent,
        sessionExpired: !isCurrent && expiredSavedIds.has(entry.id),
        updatedAt: entry.updatedAt,
      }
    })
  }

  // 列表变了只是顺带告诉界面一声：读不出来时，已经做成的事照样算做成。
  async function emitSavedAccounts(): Promise<void> {
    const sessionRevision = scope.revision()
    const items = await readSavedEntries().catch(() => null)
    if (items && !scope.isDisposed()) scope.emit({ type: 'saved-accounts-changed', sessionRevision, items })
  }

  /**
   * 客户在输验证码那一页点了返回。登录着别的账号时那个账号照旧在线。找回密码途中的临时密码留着：
   * 原密码已经作废，它是客户这时唯一能用的密码。
   */
  async function cancelTwoFactorLogin(): Promise<AccountResult<{ readonly cancelled: true; readonly customerMessage?: string }>> {
    try {
      assertNotDisposed()
      if (authOperationDepth > 0) return accountErr('BUSY')
      realmAccounts.cancelTwoFactorLogin()
      if (pendingTwoFactor) {
        clearPendingTwoFactor()
        syncAndEmit()
      }
      return accountOk({
        cancelled: true,
        ...(mustExplainHeldReset() ? { customerMessage: temporaryPasswordSignedOutMessage } : {}),
      })
    } catch (cause) {
      return toAccountFailure(cause)
    }
  }

  /**
   * 找回密码后新密码没设上、账号眼下只认那串临时密码时，让客户能把它拿走。由主进程直接写进剪贴板，
   * 界面自始至终拿不到它。
   */
  async function copyResetTemporaryPassword(): Promise<AccountResult<{ readonly copied: true }>> {
    try {
      assertNotDisposed()
      if (!options.writeSensitiveClipboard) return accountErr('UNSUPPORTED')
      if (!heldReset || heldReset.siteId !== activeSiteId()) {
        return accountErr('INVALID_INPUT', '当前没有可复制的临时密码，请重新获取重置邮件。')
      }
      await options.writeSensitiveClipboard(heldReset.password)
      return accountOk({ copied: true })
    } catch (cause) {
      return toAccountFailure(cause)
    }
  }

  const service = {
    cancelTwoFactorLogin,
    copyResetTemporaryPassword,

    async getCapabilities(): Promise<AccountResult<AccountCapabilitiesSnapshot>> {
      try {
        assertNotDisposed()
        const startRevision = scope.revision()
        const siteId = activeSiteId()
        const uiSite = toUiSiteId(siteId)
        if (uiSite === 'xm') {
          const publicClient = realmAccounts.getPublicClient?.(siteId) ?? realmAccounts.client
          const status = await publicClient.getStatus()
          assertNotDisposed()
          if (scope.revision() !== startRevision || activeSiteId() !== siteId) {
            return accountErr('ACCOUNT_SWITCHED')
          }
          registrationCache.set(siteId, {
            supportsRegistration: Boolean(
              publicClient.capabilities.supportsRegistration
              && status.registerEnabled
              && status.passwordRegisterEnabled
              && !status.turnstileCheckEnabled,
            ),
            requiresRegistrationEmailCode: Boolean(status.emailVerificationEnabled),
          })
        } else {
          if (scope.revision() !== startRevision || activeSiteId() !== siteId) {
            return accountErr('ACCOUNT_SWITCHED')
          }
        }
        const latestState = readSessionFlags(realmAccounts.client.getSessionState())
        return accountOk({
          capabilities: buildCapabilitiesFor(siteId, latestState.sessionOnly),
          refreshedAt: new Date(now()).toISOString(),
        })
      } catch (cause) {
        return toAccountFailure(cause, { readOnly: true })
      }
    },

    async getSession(): Promise<AccountResult<AccountSessionSnapshot>> {
      try {
        assertNotDisposed()
        const expired = expireTwoFactorIfStale()
        const snapshot = expired ? syncAndEmit({ detectExpiry: true }) : readSessionSnapshot()
        return accountOk(snapshot)
      } catch (cause) {
        return toAccountFailure(cause, { readOnly: true })
      }
    },

    async login(input: unknown): Promise<AccountResult<AccountLoginOutcome>> {
      try {
        assertNotDisposed()
        assertAuthReady()
        const parsed = parseAccountLoginInput(input)
        const startRevision = scope.revision()
        const siteId = activeSiteId()
        const sessionOnly = readSessionFlags(realmAccounts.client.getSessionState()).sessionOnly

        let identifier = parsed.identifier ?? ''
        let password = parsed.loginPassword ?? ''
        if (parsed.useStoredCredential) {
          if (!rememberLoginSupported(sessionOnly)) {
            return accountErr('UNSUPPORTED', '当前环境不支持使用已保存的登录凭据。')
          }
          const store = options.credentialsStore?.(siteId)
          const stored = await store?.read().catch(() => null)
          assertNotDisposed()
          if (scope.revision() !== startRevision || activeSiteId() !== siteId) {
            return accountErr('ACCOUNT_SWITCHED')
          }
          if (!stored || (parsed.identifier !== undefined && normalizeRealmLoginIdentifier(parsed.identifier) !== normalizeRealmLoginIdentifier(stored.identifier))) {
            // 还没向账号服务发请求，不能把本机没有匹配的记录说成密码不对。
            return {
              ok: false,
              error: {
                code: 'INVALID_CREDENTIALS', storedCredentialUnavailable: true, retryable: false, actionHint: 'sign-in',
                customerMessage: '未能读取本机为此账号保存的登录信息，请重新输入密码。',
              },
            }
          }
          identifier = stored.identifier
          password = stored.password
          assertAuthReady()
        }

        clearPendingTwoFactor()
        noteCustomerAuthAction()
        const committed = await withAuthTransitionGuard(
          async (): Promise<
            | { readonly kind: 'done'; readonly result: AccountResult<AccountLoginOutcome> }
            | { readonly kind: 'authenticated'; readonly snapshot: AccountSessionSnapshot }
          > => {
            let result
            try {
              result = await realmAccounts.login({
                username: identifier,
                password,
                ...(parsed.turnstileToken !== undefined ? { turnstileToken: parsed.turnstileToken } : {}),
                siteId,
              })
              assertNotDisposed()
            } catch (cause) {
              assertNotDisposed()
              if (cause instanceof NewApiTwoFactorRequiredError) {
                return { kind: 'done', result: handleTwoFactorChallengeError(siteId, identifier, parsed.rememberLogin, password, cause) }
              }
              syncAndEmit({ detectExpiry: true })
              return { kind: 'done', result: toAccountFailure(cause) }
            }

            if (!isActiveOwner(siteId, result.account.userId)) {
              syncAndEmit({ detectExpiry: true })
              return { kind: 'done', result: accountErr('ACCOUNT_SWITCHED') }
            }

            const usesHeldReset = isHeldResetPassword(siteId, password)
            if (usesHeldReset && heldReset) heldReset.userId = result.account.userId
            const snapshot = finalizeLoginSuccess(siteId, result.account.userId, identifier, usesHeldReset)
            return { kind: 'authenticated', snapshot }
          },
        )
        if (committed.kind === 'done') {
          return committed.result
        }
        await persistRememberedLogin(siteId, identifier, password, parsed.rememberLogin, committed.snapshot)
        return accountOk<AccountLoginOutcome>({ status: 'authenticated', session: committed.snapshot })
      } catch (cause) {
        return toAccountFailure(cause)
      }
    },

    async submitTwoFactorCode(input: unknown): Promise<AccountResult<AccountSessionSnapshot>> {
      try {
        assertNotDisposed()
        assertAuthReady()
        const parsed = parseAccountTwoFactorInput(input)
        const siteId = activeSiteId()
        const uiSite = toUiSiteId(siteId)
        if (uiSite !== 'xm') {
          return accountErr('UNSUPPORTED', '当前账号暂不支持在客户端内完成两步验证。')
        }
        // 连点两下时第二下不去碰待验证的那次，不然会把正在成功的说成超时。
        if (twoFactorSubmitting) return accountErr('BUSY')
        if (expireTwoFactorIfStale()) {
          syncAndEmit({ detectExpiry: true })
          return explainHeldReset(accountErr('TWO_FACTOR_EXPIRED', '两步验证已超时，请重新输入密码登录。', { actionHint: 'sign-in' }))
        }
        const challenge = pendingTwoFactor
        if (!challenge || challenge.siteId !== siteId) {
          return explainHeldReset(accountErr('TWO_FACTOR_EXPIRED', '当前没有待验证的登录请求，请重新输入密码登录。', { actionHint: 'sign-in' }))
        }

        twoFactorSubmitting = true
        noteCustomerAuthAction()
        const committed = await withAuthTransitionGuard(
          async (): Promise<
            | { readonly kind: 'done'; readonly result: AccountResult<AccountSessionSnapshot> }
            | {
                readonly kind: 'authenticated'
                readonly snapshot: AccountSessionSnapshot
                readonly rememberChoice: boolean | undefined
                readonly rememberPassword: string | null
                readonly identifier: string
              }
            | {
                readonly kind: 'reset'
                readonly applied: AppliedResetPassword
                readonly held: HeldResetCredential
                readonly newPassword: string
                readonly remember: boolean | undefined
              }
          > => {
            let result
            try {
              result = await realmAccounts.completeTwoFactorLogin(parsed.twoFactorCode)
              assertNotDisposed()
            } catch (cause) {
              assertNotDisposed()
              if (cause instanceof NewApiTwoFactorExpiredError) {
                clearPendingTwoFactor()
                syncAndEmit({ detectExpiry: true })
                return { kind: 'done', result: explainHeldReset(accountErr('TWO_FACTOR_EXPIRED', '两步验证已超时，请重新输入密码登录。', { actionHint: 'sign-in' })) }
              }
              if (
                cause instanceof RealmAccountError &&
                ['STORAGE', 'PROTOCOL', 'ACCOUNT_LIMIT', 'OTHER_ACCOUNT'].includes(cause.code)
              ) {
                clearPendingTwoFactor()
              }
              syncAndEmit({ detectExpiry: true })
              const failure: AccountResult<AccountSessionSnapshot> = toAccountFailure(cause)
              // 待验证的这次还在，就是验证码输错或网络断了一下，接着输就行。
              return { kind: 'done', result: pendingTwoFactor === challenge ? failure : explainHeldReset(failure) }
            }

            if (!isActiveOwner(siteId, result.account.userId)) {
              syncAndEmit({ detectExpiry: true })
              return { kind: 'done', result: accountErr('ACCOUNT_SWITCHED') }
            }

            // 验证码只能用一次。马上清掉待验证的这次，后面哪一步没成都不会再要一遍验证码，里面的密码也不多留。
            const { pendingReset, pendingCredential: rememberPassword, pendingRememberLogin: rememberChoice, identifier, usesHeldReset } = challenge
            clearPendingTwoFactor()
            if (pendingReset) {
              const { held, newPassword } = pendingReset
              const applied = await applyResetPassword(held, newPassword, result.account.userId, rememberChoice)
              return { kind: 'reset', applied, held, newPassword, remember: rememberChoice }
            }

            if (usesHeldReset && heldReset) heldReset.userId = result.account.userId
            const snapshot = finalizeLoginSuccess(siteId, result.account.userId, identifier, usesHeldReset)
            return {
              kind: 'authenticated',
              snapshot,
              rememberChoice,
              rememberPassword,
              identifier,
            }
          },
        ).finally(() => { twoFactorSubmitting = false })
        if (committed.kind === 'done') {
          return committed.result
        }
        if (committed.kind === 'reset') {
          const { applied, held, newPassword, remember } = committed
          await persistResetPassword(applied, held, newPassword, remember)
          if (applied.kind === 'applied') return accountOk(applied.snapshot)
          if (applied.kind === 'two-factor') return accountErr('TWO_FACTOR_REQUIRED', applied.customerMessage)
          if (applied.kind === 'unknown') return accountErr('PASSWORD_CHANGE_UNCONFIRMED', applied.authenticated ? newPasswordUnknownSignedInMessage : newPasswordUnknownMessage)
          return accountErr('SERVER_ERROR', applied.authenticated ? temporaryPasswordSignedInMessage : temporaryPasswordSignedOutMessage)
        }
        if (committed.rememberChoice === true && committed.rememberPassword !== null) {
          await persistRememberedLogin(siteId, committed.identifier, committed.rememberPassword, true, committed.snapshot)
        } else if (committed.rememberChoice === false) {
          await persistRememberedLogin(siteId, committed.identifier, '', false, committed.snapshot)
        }
        return accountOk(committed.snapshot)
      } catch (cause) {
        return toAccountFailure(cause)
      }
    },

    async reauthenticate(input: unknown): Promise<AccountResult<AccountLoginOutcome>> {
      try {
        assertNotDisposed()
        assertAuthReady()
        const parsed = parseAccountReauthenticateInput(input)
        const startRevision = scope.revision()
        const siteId = activeSiteId()
        const resolved = await resolveReauthenticateTarget(parsed, siteId)
        assertNotDisposed()
        if (scope.revision() !== startRevision || activeSiteId() !== siteId) {
          return accountErr('ACCOUNT_SWITCHED')
        }

        assertAuthReady()
        clearPendingTwoFactor()
        noteCustomerAuthAction()
        return await withAuthTransitionGuard(async () => {
          let result
          try {
            result = await realmAccounts.login({
              username: resolved.identifier,
              password: parsed.loginPassword,
              ...(parsed.turnstileToken !== undefined ? { turnstileToken: parsed.turnstileToken } : {}),
              siteId,
              ...(resolved.expectedUserId !== null ? { expectedUserId: resolved.expectedUserId } : {}),
            })
            assertNotDisposed()
          } catch (cause) {
            assertNotDisposed()
            if (cause instanceof NewApiTwoFactorRequiredError) {
              return handleTwoFactorChallengeError(siteId, resolved.identifier, undefined, parsed.loginPassword, cause)
            }
            syncAndEmit({ detectExpiry: true })
            return toAccountFailure(cause)
          }

          if (!isActiveOwner(siteId, result.account.userId)) {
            syncAndEmit({ detectExpiry: true })
            return accountErr('ACCOUNT_SWITCHED')
          }

          const usesHeldReset = isHeldResetPassword(siteId, parsed.loginPassword)
          if (usesHeldReset && heldReset) heldReset.userId = result.account.userId
          const snapshot = finalizeLoginSuccess(siteId, result.account.userId, resolved.identifier, usesHeldReset)
          return accountOk<AccountLoginOutcome>({ status: 'authenticated', session: snapshot })
        })
      } catch (cause) {
        return toAccountFailure(cause)
      }
    },

    async getRememberedLogin(): Promise<AccountResult<AccountRememberedLoginSnapshot>> {
      try {
        assertNotDisposed()
        const startRevision = scope.revision()
        const siteId = activeSiteId()
        const { authenticated, sessionOnly } = readSessionFlags(realmAccounts.client.getSessionState())
        if (!rememberLoginSupported(sessionOnly)) {
          return accountErr('UNSUPPORTED', '当前环境不支持安全记住登录凭据。')
        }
        const owner = authenticated ? requireActiveOwner() : null
        const identifier = await readRememberedIdentifier(options.credentialsStore?.(siteId), owner, 'display')
        assertNotDisposed()
        if (scope.revision() !== startRevision || activeSiteId() !== siteId || (owner && !isActiveOwner(siteId, owner.userId))) {
          return accountErr('ACCOUNT_SWITCHED')
        }
        return accountOk({ identifier, hasStoredCredential: identifier !== null })
      } catch (cause) {
        return toAccountFailure(cause, { readOnly: true })
      }
    },

    async clearRememberedLogin(): Promise<AccountResult<{ readonly cleared: true }>> {
      try {
        assertNotDisposed()
        const sessionOnly = readSessionFlags(realmAccounts.client.getSessionState()).sessionOnly
        if (!rememberLoginSupported(sessionOnly)) {
          return accountErr('UNSUPPORTED', '当前环境不支持安全记住登录凭据。')
        }
        const owner = requireActiveOwner()
        const store = options.credentialsStore?.(owner.siteId)
        if (!store) {
          return accountErr('UNSUPPORTED', '当前环境不支持安全记住登录凭据。')
        }
        const identifier = await readRememberedIdentifier(store, owner, 'clear')
        assertCurrentOwner(owner)
        if (!identifier) {
          return accountErr('ACCOUNT_SWITCHED', '无法确认当前账号记住的密码，请重新打开账号资料。')
        }
        await store.clear(async (current, saved) => {
          assertCurrentOwner(owner)
          // 排到这次清除时，同一个登录名对应的账号也可能已经变了。
          if (current !== identifier || !await matchesProfile(owner, current, saved)) rejectAccount('ACCOUNT_SWITCHED')
        })
        assertCurrentOwner(owner)
        return accountOk({ cleared: true })
      } catch (cause) {
        return toAccountFailure(cause)
      }
    },

    async logout(): Promise<AccountResult<AccountLogoutResult>> {
      try {
        assertNotDisposed()
        const state = realmAccounts.client.getSessionState()
        const stalled = realmAccounts.stalledAccount?.()
        if (!state.authenticated && !stalled) {
          if (!pendingTwoFactor) return accountErr('UNAUTHENTICATED', '当前未登录任何账号。')
          const cancelled = await cancelTwoFactorLogin()
          return cancelled.ok ? accountOk({ loggedOut: true, sessionRevision: scope.revision() }) : cancelled
        }
        assertAuthReady()
        noteCustomerAuthAction()
        return await withAuthTransitionGuard(async () => {
          let hasError = false
          let logoutError: unknown = null
          explicitLogoutDepth += 1
          try {
            await realmAccounts.logout()
            clearPendingTwoFactor()
            heldReset = null
            expiredNotice = null
            lastAuthenticatedOwner = null
          } catch (cause) {
            hasError = true
            logoutError = cause
          } finally {
            explicitLogoutDepth -= 1
          }
          assertNotDisposed()
          if (hasError) {
            syncAndEmit({ detectExpiry: true })
            return toAccountFailure(logoutError)
          }
          const snapshot = syncAndEmit()
          return accountOk({
            loggedOut: true,
            sessionRevision: snapshot.sessionRevision,
          })
        })
      } catch (cause) {
        return toAccountFailure(cause)
      }
    },

    subscribe(listener: (event: AccountDomainEvent) => void): () => void {
      return scope.subscribe(listener)
    },

    sendRegistrationCode(input: unknown): Promise<AccountResult<AccountCodeSentResult>> {
      return runCredentialOperation(async () => {
        const email = parseAccountEmailCodeInput(input)
        const siteId = activeSiteId()
        const publicClient = realmAccounts.getPublicClient?.(siteId)
        if (!capabilitiesNow(siteId).supportsRegistration || !publicClient?.sendEmailVerification) {
          return accountErr('REGISTRATION_DISABLED')
        }
        try {
          await publicClient.sendEmailVerification(email)
        } catch (cause) {
          assertNotDisposed()
          switch (resolveAccountRefusal(cause)) {
            case 'email-taken': return accountErr('ACCOUNT_ALREADY_EXISTS')
            case 'email-rule': return accountErr('INVALID_INPUT', '该邮箱暂不支持注册，请更换常用邮箱后重试。')
            case 'too-frequent': return accountErr('BUSY', '获取验证码过于频繁，请稍后重试。', { retryable: true, actionHint: 'retry' })
            case 'registration-closed': return accountErr('REGISTRATION_DISABLED')
            default: return toAccountFailure(cause)
          }
        }
        assertNotDisposed()
        // 新版账号服务对注册过的邮箱也回「受理」却不发信，所以这里只说请求已受理，不替它断言信已经发出。
        return accountOk({
          sent: true,
          cooldownSeconds: codeCooldownSeconds,
          customerMessage: '验证码请求已受理。如未收到邮件，该邮箱可能已注册过账号，请直接用密码登录。',
        })
      })
    },

    register(input: unknown): Promise<AccountResult<AccountRegisterResult>> {
      return runCredentialOperation(async () => {
        const parsed = parseAccountRegisterInput(input)
        const siteId = activeSiteId()
        const startRevision = scope.revision()
        const publicClient = realmAccounts.getPublicClient?.(siteId)
        const capabilities = capabilitiesNow(siteId)
        if (toUiSiteId(siteId) !== 'xm' || !publicClient?.capabilities.supportsRegistration || !publicClient.register) {
          return accountErr('REGISTRATION_DISABLED')
        }
        assertPasswordLength(parsed.password, capabilities)
        // 开没开放注册、要不要验证码以账号服务此刻说的为准，不用界面打开时读到的那份。
        const status = await publicClient.getStatus()
        assertNotDisposed()
        if (!status.registerEnabled || !status.passwordRegisterEnabled) return accountErr('REGISTRATION_DISABLED')
        if (status.turnstileCheckEnabled) return accountErr('REGISTRATION_DISABLED', '当前需要完成安全验证，请前往官网注册。')
        if (status.emailVerificationEnabled && !parsed.verificationCode) return accountErr('EMAIL_CODE_REQUIRED')

        let created = false
        let unanswered: unknown = null
        for (const username of buildUsernameCandidates(parsed.username, parsed.email, usernameAttempts)) {
          try {
            await publicClient.register({
              username,
              email: parsed.email,
              password: parsed.password,
              verificationCode: parsed.verificationCode,
              ...(parsed.inviteCode !== undefined ? { affCode: parsed.inviteCode } : {}),
            })
            created = true
            break
          } catch (cause) {
            assertNotDisposed()
            const refusal = resolveAccountRefusal(cause)
            if (refusal === 'username-taken') continue
            if (refusal === 'email-taken') return accountErr('ACCOUNT_ALREADY_EXISTS')
            if (refusal === 'email-rule') return accountErr('INVALID_INPUT', '该邮箱暂不支持注册，请更换常用邮箱后重试。')
            if (refusal === 'code') return accountErr('EMAIL_CODE_INVALID')
            if (refusal === 'registration-closed') return accountErr('REGISTRATION_DISABLED')
            if (refusal === 'too-frequent') return accountErr('BUSY', '注册过于频繁，请稍后重试。', { retryable: true, actionHint: 'retry' })
            if (!requestMayHaveLanded(cause)) return toAccountFailure(cause)
            unanswered = cause
            break
          }
        }
        assertNotDisposed()
        // 账号服务不区分是用户名还是邮箱撞了：换了几个随机用户名还说有，那就是这个邮箱已经有账号。
        if (!created && unanswered === null) return accountErr('ACCOUNT_ALREADY_EXISTS')
        const loginFailed = (failureCode: AccountErrorCode): AccountResult<AccountRegisterResult> => accountOk({
          status: 'registered-login-failed',
          identifier: parsed.email,
          failureCode,
          customerMessage: '账号已创建，请输入密码登录。',
        })
        if (scope.revision() !== startRevision || activeSiteId() !== siteId) {
          return created ? loginFailed('ACCOUNT_SWITCHED') : accountErr('ACCOUNT_SWITCHED')
        }

        clearPendingTwoFactor()
        const result = await withAuthTransitionGuard(async (): Promise<AccountResult<AccountRegisterResult>> => {
          const attempt = await attemptPasswordLogin(siteId, parsed.email, parsed.password)
          if (attempt.kind === 'signed-in') {
            return accountOk({
              status: 'signed-in',
              session: finalizeLoginSuccess(siteId, attempt.userId, parsed.email),
              customerMessage: '注册成功，已登录。',
            })
          }
          syncAndEmit({ detectExpiry: true })
          // 注册那一下没等到回话：登不上就不能说账号已经建好，照原来的失败说。
          if (!created) return toAccountFailure(unanswered)
          if (attempt.kind === 'rejected') return loginFailed('INVALID_CREDENTIALS')
          return loginFailed(attempt.kind === 'two-factor' ? 'TWO_FACTOR_REQUIRED' : failureCodeOf(attempt.cause))
        })
        await emitSavedAccounts()
        return result
      })
    },

    sendPasswordResetCode(input: unknown): Promise<AccountResult<AccountCodeSentResult>> {
      return runCredentialOperation(async () => {
        const email = parseAccountEmailCodeInput(input)
        const siteId = activeSiteId()
        const publicClient = realmAccounts.getPublicClient?.(siteId)
        if (!capabilitiesNow(siteId).supportsPasswordReset || !publicClient?.sendPasswordResetEmail) {
          return accountErr('PASSWORD_RESET_UNSUPPORTED')
        }
        try {
          await publicClient.sendPasswordResetEmail(email)
        } catch (cause) {
          if (resolveAccountRefusal(cause) === 'too-frequent') {
            return accountErr('BUSY', '发送过于频繁，请稍后重试。', { retryable: true, actionHint: 'retry' })
          }
          return toAccountFailure(cause)
        }
        assertNotDisposed()
        return accountOk({
          sent: true,
          cooldownSeconds: codeCooldownSeconds,
          customerMessage: '如果该邮箱已注册，将收到一封重置邮件。请复制邮件中的链接。',
        })
      })
    },

    resetPassword(input: unknown): Promise<AccountResult<AccountResetPasswordResult>> {
      return runCredentialOperation(async () => {
        const parsed = parseAccountResetPasswordInput(input)
        const siteId = activeSiteId()
        const publicClient = realmAccounts.getPublicClient?.(siteId)
        const capabilities = capabilitiesNow(siteId)
        if (!capabilities.supportsPasswordReset || !publicClient?.resetPassword) return accountErr('PASSWORD_RESET_UNSUPPORTED')
        assertPasswordLength(parsed.newPassword, capabilities)
        const token = resolveResetToken(parsed.resetInput, accountRealms[realmForExplicitSite(siteId)].origin, parsed.email)
        const current = readSessionFlags(realmAccounts.client.getSessionState())
        let knownEmail: string | undefined
        if (current.authenticated && current.account) {
          const ownerKey = ownerHintKey(siteId, current.account.userId)
          if (!profileByOwner.has(ownerKey)) {
            try {
              await runForActiveOwner(readProfile)
            } catch (cause) {
              assertNotDisposed()
              // 读不到资料就核对不了邮箱。链接只能用一次，先停下；读的途中发现登录已经失效，就跟没登录一样往下走。
              if (readSessionFlags(realmAccounts.client.getSessionState()).authenticated) return toAccountFailure(cause)
            }
          }
          knownEmail = profileByOwner.get(ownerKey)?.email?.toLowerCase()
        }
        const startRevision = scope.revision()
        if (activeSiteId() !== siteId) return accountErr('ACCOUNT_SWITCHED')
        // 登录以后忘了原密码走的也是这里：填了别人的邮箱会把当前账号换掉，先拦下来。
        if (knownEmail?.includes('@') && !knownEmail.includes('*') && knownEmail !== parsed.email) {
          return accountErr('INVALID_INPUT', '请使用当前账号的邮箱找回密码。')
        }

        // 重置链接只能用一次。上一回已经换出临时密码、后面几步没走完的，再次提交时接着用那一串，不再去换。
        let held = heldReset && heldReset.siteId === siteId && heldReset.email === parsed.email && heldReset.token === token
          ? heldReset
          : null
        if (!held) {
          try {
            const { newPassword } = await publicClient.resetPassword({ email: parsed.email, token })
            assertNotDisposed()
            held = { siteId, email: parsed.email, token, password: newPassword, userId: null }
            heldReset = held
          } catch (cause) {
            assertNotDisposed()
            if (resolveAccountRefusal(cause) === 'reset-link') {
              return accountErr('EMAIL_CODE_INVALID', '重置链接无效或已过期，请重新获取重置邮件。')
            }
            if (!requestMayHaveLanded(cause)) return toAccountFailure(cause)
            // 没等到回话：原密码可能已经被换掉，那串临时密码也没拿到，再点一次这个链接没有用。
            // 手里若还有上一回换出的那串，这时也说不准能不能用了，不留给客户去复制。
            if (heldReset?.siteId === siteId && heldReset.email === parsed.email) heldReset = null
            await forgetRememberedForEmail(siteId, parsed.email)
            return accountErr('NETWORK_ERROR', '未收到账号服务的答复，原密码可能已失效。请重新获取重置邮件。')
          }
          await forgetRememberedForEmail(siteId, parsed.email)
          assertNotDisposed()
        }
        const credential = held
        if (scope.revision() !== startRevision || activeSiteId() !== siteId) return accountErr('ACCOUNT_SWITCHED', temporaryPasswordSignedOutMessage)

        clearPendingTwoFactor()
        const startedAt = customerAuthActions
        const applied = await withAuthTransitionGuard(async (): Promise<AppliedResetPassword> => {
          let attempt = await attemptPasswordLogin(siteId, parsed.email, credential.password)
          // 断了一下就再登一次：临时密码只有这一份，别因为一次网络抖动就叫客户重新收邮件。
          if (attempt.kind === 'failed' && customerAuthActions === startedAt
            && !(attempt.cause instanceof NewApiLoginAuthResponseError) && failureCodeOf(attempt.cause) === 'NETWORK_ERROR') {
            attempt = await attemptPasswordLogin(siteId, parsed.email, credential.password)
          }
          if (attempt.kind === 'signed-in') return applyResetPassword(credential, parsed.newPassword, attempt.userId, parsed.rememberLogin)
          if (attempt.kind === 'two-factor') {
            const challenge = handleTwoFactorChallengeError(siteId, parsed.email, parsed.rememberLogin, credential.password, attempt.cause, {
              held: credential,
              newPassword: parsed.newPassword,
            })
            if (challenge.ok) return { kind: 'two-factor', expiresAt: challenge.data.expiresAt, customerMessage: challenge.data.customerMessage }
          }
          return settleReset('temporary', credential)
        })
        await persistResetPassword(applied, credential, parsed.newPassword, parsed.rememberLogin)
        if (applied.kind !== 'two-factor') await emitSavedAccounts()
        return toResetResult(applied)
      })
    },

    async listSavedAccounts(): Promise<AccountResult<readonly AccountSavedEntry[]>> {
      try {
        assertNotDisposed()
        const startRevision = scope.revision()
        const entries = await readSavedEntries()
        assertNotDisposed()
        return scope.revision() === startRevision ? accountOk(entries) : accountErr('ACCOUNT_SWITCHED')
      } catch (cause) {
        return toAccountFailure(cause, { readOnly: true })
      }
    },

    async switchSavedAccount(input: unknown): Promise<AccountResult<AccountSessionSnapshot>> {
      try {
        assertNotDisposed()
        const id = parseSavedAccountIdInput(input)
        assertAuthReady()
        if (!realmAccounts.switchSavedAccount) return accountErr('UNSUPPORTED')
        const startRevision = scope.revision()
        const target = (await readSavedEntries()).find(entry => entry.savedAccountId === id)
        assertNotDisposed()
        if (scope.revision() !== startRevision) return accountErr('ACCOUNT_SWITCHED')
        if (!target) return accountErr('SAVED_ACCOUNT_NOT_FOUND')
        if (target.isCurrent) return accountOk(readSessionSnapshot())
        assertAuthReady()
        const switchAccount = realmAccounts.switchSavedAccount.bind(realmAccounts)
        const siteId = activeSiteId()

        noteCustomerAuthAction()
        const result = await withAuthTransitionGuard(async (): Promise<AccountResult<AccountSessionSnapshot>> => {
          try {
            await switchAccount(id)
            assertNotDisposed()
          } catch (cause) {
            assertNotDisposed()
            const expired = cause instanceof RealmAccountError && cause.code === 'SAVED_EXPIRED'
            if (expired) expiredSavedIds.add(id)
            syncAndEmit({ detectExpiry: true })
            if (cause instanceof RealmAccountError && cause.code === 'SIGNED_OUT') return accountErr('SAVED_ACCOUNT_NOT_FOUND')
            return toAccountFailure(cause)
          }
          if (!isActiveOwner(siteId, target.userId)) {
            syncAndEmit({ detectExpiry: true })
            return accountErr('ACCOUNT_SWITCHED')
          }
          clearPendingTwoFactor()
          heldReset = null
          expiredNotice = null
          expiredSavedIds.delete(id)
          return accountOk(syncAndEmit())
        })
        await emitSavedAccounts()
        return result
      } catch (cause) {
        return toAccountFailure(cause)
      }
    },

    async removeSavedAccount(input: unknown): Promise<AccountResult<{ readonly removed: true }>> {
      try {
        assertNotDisposed()
        const id = parseSavedAccountIdInput(input)
        assertAuthReady()
        if (!realmAccounts.removeSavedAccount) return accountErr('UNSUPPORTED')
        const target = (await readSavedEntries()).find(entry => entry.savedAccountId === id)
        assertNotDisposed()
        if (!target) return accountErr('SAVED_ACCOUNT_NOT_FOUND')
        if (target.isCurrent) return accountErr('ACTIVE_ACCOUNT_CANNOT_REMOVE')
        try {
          await realmAccounts.removeSavedAccount(id)
        } catch (cause) {
          if (cause instanceof RealmAccountError && cause.code === 'SIGNED_OUT') return accountErr('SAVED_ACCOUNT_NOT_FOUND')
          throw cause
        }
        assertNotDisposed()
        expiredSavedIds.delete(id)
        await emitSavedAccounts()
        return accountOk({ removed: true })
      } catch (cause) {
        return toAccountFailure(cause)
      }
    },

    async getProfile(): Promise<AccountResult<AccountProfileSnapshot>> {
      try {
        const profile = await runForActiveOwner(readProfile)
        if (authOperationDepth === 0) syncAndEmit()
        return accountOk(profile)
      } catch (cause) {
        return toAccountFailure(cause, { readOnly: true })
      }
    },

    async updateDisplayName(input: unknown): Promise<AccountResult<AccountProfileSnapshot>> {
      try {
        assertNotDisposed()
        const displayName = parseAccountDisplayNameInput(input)
        const profile = await runForActiveOwner(async owner => {
          if (!capabilitiesNow(owner.siteId).supportsDisplayNameUpdate || !realmAccounts.client.updateDisplayName) {
            return rejectAccount('UNSUPPORTED')
          }
          await realmAccounts.client.updateDisplayName({ displayName })
          const ownerKey = ownerHintKey(owner.siteId, owner.userId)
          const known: CachedProfile = { displayName, email: profileByOwner.get(ownerKey)?.email ?? null }
          profileByOwner.set(ownerKey, known)
          // 改成了才走到这里：重读一遍资料读不到，也照改好的名字交回去，不说成没改成。
          return readProfile(owner).catch(() => toProfileSnapshot(owner, owner.username, owner.group, known))
        })
        if (authOperationDepth === 0) syncAndEmit()
        scope.emit({ type: 'profile-changed', sessionRevision: scope.revision(), profile })
        await emitSavedAccounts()
        return accountOk(profile)
      } catch (cause) {
        return toAccountFailure(cause)
      }
    },

    changePassword(input: unknown): Promise<AccountResult<AccountChangePasswordResult>> {
      return runCredentialOperation(async () => {
        const parsed = parseAccountChangePasswordInput(input)
        const owner = requireActiveOwner()
        const capabilities = capabilitiesNow(owner.siteId)
        const change = realmAccounts.client.changePassword
        if (!capabilities.supportsChangePassword || !change) return accountErr('UNSUPPORTED')
        const held = heldReset && heldReset.siteId === owner.siteId && heldReset.userId === owner.userId ? heldReset : null
        const originalPassword = parsed.useResetTemporaryCredential ? held?.password : parsed.currentPassword
        if (originalPassword === undefined) return accountErr('INVALID_INPUT', '请输入当前密码，或重新获取重置邮件。')
        assertPasswordLength(parsed.newPassword, capabilities)
        if (originalPassword === parsed.newPassword) return accountErr('INVALID_INPUT', '新密码不能与当前密码相同。')

        return withAuthTransitionGuard(async (): Promise<AccountResult<AccountChangePasswordResult>> => {
          let outcome: NewApiPasswordChangeOutcome | undefined
          let failure: unknown = null
          try {
            await change.call(realmAccounts.client, { originalPassword, newPassword: parsed.newPassword }, next => { outcome = next })
            outcome = 'changed'
          } catch (cause) {
            failure = cause
          }
          // 只有星芒账号那边会报改到了哪一步；历史账号没报时，按请求可能送到了没有来判断。
          const unconfirmed = outcome === 'unconfirmed'
            || (outcome === undefined && toUiSiteId(owner.siteId) === 'api' && requestMayHaveLanded(failure))
          if (outcome === 'changed') {
            if (heldReset === held) heldReset = null
            await replaceRememberedPassword(owner, parsed.newPassword)
          } else if (unconfirmed) {
            await replaceRememberedPassword(owner, null)
          }
          assertNotDisposed()
          if (outcome === 'changed') {
            const snapshot = syncAndEmit({ detectExpiry: true, reason: 'passwordChanged' })
            const requiresRelogin = !snapshot.authenticated
            return accountOk({
              changed: true,
              requiresRelogin,
              sessionRevision: snapshot.sessionRevision,
              customerMessage: requiresRelogin ? '密码已修改，请使用新密码重新登录。' : '密码已修改。',
            })
          }
          const refusal = resolveAccountRefusal(failure)
          if (!unconfirmed && refusal === 'original-password' && parsed.useResetTemporaryCredential) heldReset = null
          syncAndEmit({ detectExpiry: true })
          if (unconfirmed) return accountErr('PASSWORD_CHANGE_UNCONFIRMED', parsed.useResetTemporaryCredential ? temporaryPasswordChangeUnknownMessage : passwordChangeUnknownMessage)
          switch (refusal) {
            case 'original-password':
              return accountErr('INVALID_CREDENTIALS', parsed.useResetTemporaryCredential
                ? '临时密码已不能使用，新密码可能已经生效。请用新密码重新登录，或重新获取重置邮件。'
                : '当前密码不正确。')
            case 'no-password': return accountErr('INVALID_INPUT', '该账号尚未设置密码，请通过「忘记密码？」设置。')
            case 'needs-other-proof': return accountErr('UNSUPPORTED', parsed.useResetTemporaryCredential
              ? '该账号需要完成安全验证，请先复制临时密码，再前往官网用它作为原密码修改。'
              : '该账号需要完成安全验证，请前往官网修改密码。')
            case 'too-frequent': return accountErr('BUSY', '操作过于频繁，请稍后重试。', { retryable: true, actionHint: 'retry' })
          }
          // 历史账号的服务端明确拒绝时只给一个状态码，分不出是哪一项；最常见的是当前密码填错。
          if (failure instanceof RealmAccountError && failure.code === 'NETWORK' && failure.cause === undefined) {
            return accountErr('SERVER_ERROR', '未能修改密码，请核对当前密码后重试。')
          }
          return toAccountFailure(failure)
        })
      })
    },

    async listLoginDevices(): Promise<AccountResult<readonly AccountLoginDevice[]>> {
      try {
        const devices = await runForActiveOwner(async owner => {
          if (!capabilitiesNow(owner.siteId).supportsLoginDevices || !realmAccounts.client.listLoginSessions) return rejectAccount('UNSUPPORTED')
          return realmAccounts.client.listLoginSessions()
        })
        return accountOk(devices.map(device => ({
          deviceSessionId: device.sid,
          current: device.current,
          loginMethod: device.loginMethod,
          ip: device.ip,
          userAgent: device.userAgent,
          createdAt: device.createdAt,
          lastActiveAt: device.lastActiveAt,
          expiresAt: device.expiresAt,
        })))
      } catch (cause) {
        return toAccountFailure(cause, { readOnly: true })
      }
    },

    async revokeLoginDevice(input: unknown): Promise<AccountResult<AccountRevokeLoginDeviceResult>> {
      try {
        assertNotDisposed()
        const requested = parseLoginDeviceIdInput(input)
        const owner = requireActiveOwner()
        const revoke = realmAccounts.client.revokeLoginSession
        if (!capabilitiesNow(owner.siteId).supportsLoginDevices || !revoke) return accountErr('UNSUPPORTED')
        let sid: string
        try {
          sid = validateLoginSessionId(requested)
        } catch {
          return accountErr('LOGIN_DEVICE_NOT_FOUND')
        }
        return await withAuthTransitionGuard(async () => {
          let result
          try {
            result = await revoke.call(realmAccounts.client, sid)
          } catch (cause) {
            assertNotDisposed()
            syncAndEmit({ detectExpiry: true })
            if (cause instanceof Error && /not found|不存在/i.test(cause.message)) return accountErr('LOGIN_DEVICE_NOT_FOUND')
            return toAccountFailure(cause)
          }
          assertNotDisposed()
          if (result.current && !isActiveOwner(owner.siteId, owner.userId)) {
            // 退出的就是本机，等于客户自己点了退出登录，不该再弹一句「登录已失效」。
            clearPendingTwoFactor()
            heldReset = null
            expiredNotice = null
            lastAuthenticatedOwner = null
          }
          const snapshot = syncAndEmit({ detectExpiry: true })
          return accountOk({ revokedDeviceSessionId: result.revokedSid, current: result.current, sessionRevision: snapshot.sessionRevision })
        })
      } catch (cause) {
        return toAccountFailure(cause)
      }
    },

    async revokeOtherLoginDevices(): Promise<AccountResult<AccountRevokeOtherLoginDevicesResult>> {
      try {
        const { revokedCount } = await runForActiveOwner(async owner => {
          if (!capabilitiesNow(owner.siteId).supportsLoginDevices || !realmAccounts.client.revokeOtherLoginSessions) return rejectAccount('UNSUPPORTED')
          return realmAccounts.client.revokeOtherLoginSessions()
        })
        return accountOk({ revokedCount })
      } catch (cause) {
        return toAccountFailure(cause)
      }
    },
  }

  function onSessionChanged(reason?: AccountSessionExpiredReason): void {
    if (scope.isDisposed() || authOperationDepth > 0) return
    syncAndEmit({ detectExpiry: true, reason })
  }

  function dispose(): void {
    clearPendingTwoFactor()
    heldReset = null
    profileByOwner.clear()
    expiredNotice = null
    lastAuthenticatedOwner = null
    scope.dispose()
  }

  return {
    service,
    onSessionChanged,
    dispose,
  }
}
