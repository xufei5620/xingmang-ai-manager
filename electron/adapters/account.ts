import type { AccountCredentialStore } from '../account-credential-store'
import { NewApiTwoFactorExpiredError, NewApiTwoFactorRequiredError, type NewApiLoginInput } from '../new-api-client'
import { accountRealms, RealmAccountError, realmForExplicitSite, type RealmAccountOwner } from '../realm-account'
import type { RealmAccountLoginResult, RealmAccountService, RealmAccountSiteId } from '../realm-account-service'
import { normalizeRealmLoginIdentifier, type RealmLoginHintSummary } from '../realm-account-vault'
import type { RelayBackendCapabilities, RelayBackendClient } from '../relay-backend'
import type { SavedAccountSummary } from '../saved-accounts'
import {
  accountErr,
  accountOk,
  createAccountScope,
  parseAccountLoginInput,
  parseAccountReauthenticateInput,
  parseAccountTwoFactorInput,
  rejectAccount,
  toAccountFailure,
  toUiSiteId,
  type AccountBasicProfile,
  type AccountCapabilities,
  type AccountCapabilitiesSnapshot,
  type AccountDomainEvent,
  type AccountLease,
  type AccountLoginOutcome,
  type AccountLogoutResult,
  type AccountPendingTwoFactorState,
  type AccountRememberedLoginSnapshot,
  type AccountRestoringSnapshot,
  type AccountResult,
  type AccountSessionExpiredNotice,
  type AccountSessionExpiredReason,
  type AccountSessionSnapshot,
  type AccountSiteId,
} from './account-scope'

type AccountBackendClient = Pick<RelayBackendClient, 'getActiveSiteId' | 'getSessionState' | 'getSessionRevision' | 'getStatus'> & {
  readonly capabilities: Pick<
    RelayBackendCapabilities,
    'supportsRegistration' | 'supportsPasswordReset' | 'supportsProfileUpdate' | 'supportsSessionManagement' | 'supportsAccountSession'
  >
}

export type AccountRealmPort = Pick<RealmAccountService, 'getSiteId' | 'assertReady' | 'logout'> & {
  readonly client: AccountBackendClient
  login(input: NewApiLoginInput & { siteId?: RealmAccountSiteId }): Promise<Pick<RealmAccountLoginResult, 'account'>>
  completeTwoFactorLogin(code: string): Promise<Pick<RealmAccountLoginResult, 'account'>>
  getPublicClient?(siteId: RealmAccountSiteId): Pick<RelayBackendClient, 'getStatus'> & {
    readonly capabilities: AccountBackendClient['capabilities']
  }
  listSavedAccounts?(): Promise<readonly SavedAccountSummary[]>
  restoringAccount?(): { siteId: RealmAccountSiteId; userId: number } | null
  stalledAccount?(): { siteId: RealmAccountSiteId; userId: number } | null
  latestLoginHint?(): Promise<RealmLoginHintSummary | null>
  loginHintOwner?(identifier: string): Promise<RealmAccountOwner | null>
}

type RememberedCredentialStore = Pick<AccountCredentialStore, 'read' | 'save' | 'clear'>

export interface AccountAdapterOptions {
  readonly realmAccounts: AccountRealmPort
  credentialsStore?(siteId: RealmAccountSiteId): RememberedCredentialStore | undefined
  supportsRememberLogin?(): boolean
  startupRestoring?(): { siteId: RealmAccountSiteId; userId: number } | null
  now?(): number
  onCredentialCommitted?(owner: { siteId: RealmAccountSiteId; userId: number }): void
}

interface PendingTwoFactorChallenge {
  readonly siteId: RealmAccountSiteId
  readonly uiSiteId: AccountSiteId
  readonly baselineOwner: { readonly siteId: RealmAccountSiteId; readonly userId: number } | null
  readonly expectedUserId: number | null
  readonly identifier: string
  readonly expiresAtMs: number
  readonly expiresAt: string
  readonly customerMessage: string
  readonly pendingRememberLogin: boolean | undefined
  // 仅在「勾选记住登录且本机支持记住登录并触发两步验证」时暂存本机校验通过的密码；
  // 严禁进日志、事件或返回，并于完成/超时/取消/切号/销毁时立即置空。
  pendingCredential: string | null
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

// M1-03b 第一份仅开放登录、两步验证、重登、记住登录与退出；
// 注册、找回密码、切号、改名、改密与登录设备管理待后续份数接入后再逐项打开。
const part1CapabilityGates = {
  registration: false,
  passwordReset: false,
  savedAccountSwitch: false,
  displayNameUpdate: false,
  changePassword: false,
  loginDevices: false,
} as const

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

function toBasicProfile(account: { readonly userId: number; readonly username: string; readonly group: string | null }): AccountBasicProfile {
  return {
    userId: account.userId,
    username: account.username,
    displayName: null,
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

function unsupported(): Promise<AccountResult<never>> {
  return Promise.resolve(accountErr('UNSUPPORTED', '当前版本暂不支持这项账号操作。'))
}

// 仅在主进程实例运行。M1-03b 第一份负责能力、会话、登录、两步验证、重登、记住登录与退出。
export function createAccountAdapter(options: AccountAdapterOptions) {
  const { realmAccounts } = options
  const now = options.now ?? (() => Date.now())
  const scope = createAccountScope(() => realmAccounts.client.getSessionRevision?.())

  let pendingTwoFactor: PendingTwoFactorChallenge | null = null
  let pendingTwoFactorTimer: ReturnType<typeof setTimeout> | null = null
  let expiredNotice: AccountSessionExpiredNotice | null = null
  let lastAuthenticatedOwner: TrackedOwner | null = null
  const lastIdentifierByOwner = new Map<string, string>()
  const registrationCache = new Map<RealmAccountSiteId, RegistrationStatusCache>()
  let explicitLogoutDepth = 0
  let authOperationDepth = 0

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
    const siteSupportsRegistration = xm ? (cachedStatus ? cachedStatus.supportsRegistration : baseSupportsRegistration) : false
    const supportsRegistration = part1CapabilityGates.registration && siteSupportsRegistration
    return {
      accountKind: xm ? 'xingmang' : 'legacy',
      supportsPasswordLogin: true,
      // 验证码登录默认关闭；由外部控制何时接通，客户端不擅自打开。
      supportsVerificationCodeLogin: false,
      supportsRegistration,
      requiresRegistrationEmailCode: supportsRegistration ? (cachedStatus?.requiresRegistrationEmailCode ?? false) : false,
      supportsPasswordReset: part1CapabilityGates.passwordReset && xm && flags.supportsPasswordReset,
      supportsTwoFactorLogin: xm,
      supportsSavedAccountSwitch: part1CapabilityGates.savedAccountSwitch && flags.supportsAccountSession,
      supportsDisplayNameUpdate: part1CapabilityGates.displayNameUpdate && flags.supportsProfileUpdate,
      supportsChangePassword: part1CapabilityGates.changePassword && flags.supportsProfileUpdate,
      supportsPersistentSession: !sessionOnly,
      supportsRememberLogin: rememberLoginSupported(sessionOnly),
      supportsLoginDevices: part1CapabilityGates.loginDevices && xm && flags.supportsSessionManagement,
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
    return null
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
    const notice = !authenticated && !restoring ? expiredNotice : null
    return {
      authenticated: Boolean(lease),
      sessionRevision: rev,
      lease,
      account: lease && state.account ? toBasicProfile(state.account) : null,
      restoring,
      expiredNotice: notice ? { ...notice } : null,
      pendingTwoFactor: pendingView,
      sessionOnly,
      pendingNewPasswordSetup: false,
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
      if (!preservingNewChallenge) {
        clearPendingTwoFactor()
      }
      if (lostOwner.uiSiteId === uiSite && rev !== lostOwner.sessionRevision) {
        const reason = emitOptions.reason ?? 'sessionExpired'
        expiredNotice = {
          expiredUserId: lostOwner.userId,
          identifierHint: lostOwner.identifierHint,
          reason,
          customerMessage: defaultExpiredMessage(reason),
        }
      }
    } else if (!preservingNewChallenge && pendingTwoFactor && (pendingTwoFactor.uiSiteId !== uiSite || pendingTwoFactor.baselineOwner !== null)) {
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
    sessionOnly: boolean,
  ): Promise<void> {
    if (rememberLogin === undefined) return
    if (!rememberLoginSupported(sessionOnly)) return
    const store = options.credentialsStore?.(siteId)
    if (!store) return
    if (rememberLogin) {
      await store.save(identifier, password).catch(() => undefined)
      return
    }
    await store.clear().catch(() => undefined)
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
        return rejectAccount('INVALID_INPUT', '重新登录仅限当前失效或在线账号，切换其他账号请使用切换账号入口。')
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
          return rejectAccount('INVALID_INPUT', '重新登录仅限当前失效或在线账号，切换其他账号请使用切换账号入口。')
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
          return rejectAccount('INVALID_INPUT', '重新登录仅限当前失效或在线账号，切换其他账号请使用切换账号入口。')
        }
        if (resolvedUsername !== null && !parsed.identifier.includes('@') && normalizedLower !== resolvedUsername.trim().toLowerCase()) {
          return rejectAccount('INVALID_INPUT', '重新登录仅限当前失效或在线账号，切换其他账号请使用切换账号入口。')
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
    expectedUserId: number | null,
  ): AccountResult<AccountLoginOutcome> {
    const uiSite = toUiSiteId(siteId)
    const expiresAt = new Date(cause.expiresAt).toISOString()
    const currentState = readSessionFlags(realmAccounts.client.getSessionState())
    const baselineOwner = currentState.authenticated && currentState.account ? { siteId: activeSiteId(), userId: currentState.account.userId } : null
    const canStageCredential = rememberLogin === true && rememberLoginSupported(currentState.sessionOnly)
    pendingTwoFactor = {
      siteId,
      uiSiteId: uiSite,
      baselineOwner,
      expectedUserId,
      identifier,
      expiresAtMs: cause.expiresAt,
      expiresAt,
      customerMessage: '此账号已开启双重验证，请输入验证器中的最新验证码。',
      pendingRememberLogin: rememberLogin,
      pendingCredential: canStageCredential ? credential : null,
    }
    const pendingView = toPendingView(pendingTwoFactor, now())
    if (!pendingView) {
      clearPendingTwoFactor()
      syncAndEmit({ detectExpiry: true })
      return accountErr('TWO_FACTOR_EXPIRED', '两步验证已超时，请重新输入密码登录。', { actionHint: 'sign-in' })
    }
    schedulePendingTwoFactorExpiry(pendingTwoFactor)
    syncAndEmit({ detectExpiry: true, twoFactorPending: pendingView })
    return accountOk<AccountLoginOutcome>({
      status: 'two-factor-required',
      expiresAt: pendingView.expiresAt,
      customerMessage: pendingView.customerMessage,
    })
  }

  async function rollbackMismatchedLogin(): Promise<void> {
    clearPendingTwoFactor()
    lastAuthenticatedOwner = null
    explicitLogoutDepth += 1
    try {
      await realmAccounts.logout().catch(() => undefined)
    } finally {
      explicitLogoutDepth -= 1
    }
    if (!scope.isDisposed()) {
      syncAndEmit()
    }
  }

  function finalizeLoginSuccess(siteId: RealmAccountSiteId, userId: number, identifier: string): AccountSessionSnapshot {
    lastIdentifierByOwner.set(ownerHintKey(siteId, userId), identifier)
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

  const service = {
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
            supportsRegistration: Boolean(publicClient.capabilities.supportsRegistration && status.registerEnabled && status.passwordRegisterEnabled),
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
        realmAccounts.assertReady()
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
          if (!stored) {
            return accountErr('INVALID_CREDENTIALS', '本机暂无已保存的登录凭据，请重新输入密码登录。', { actionHint: 'sign-in' })
          }
          if (parsed.identifier !== undefined && normalizeRealmLoginIdentifier(parsed.identifier) !== normalizeRealmLoginIdentifier(stored.identifier)) {
            return accountErr('INVALID_CREDENTIALS', '所填账号与本机保存的登录凭据不匹配，请重新输入密码登录。', { actionHint: 'sign-in' })
          }
          identifier = stored.identifier
          password = stored.password
        }

        clearPendingTwoFactor()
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
                return { kind: 'done', result: handleTwoFactorChallengeError(siteId, identifier, parsed.rememberLogin, password, cause, null) }
              }
              syncAndEmit({ detectExpiry: true })
              return { kind: 'done', result: toAccountFailure(cause) }
            }

            if (!isActiveOwner(siteId, result.account.userId)) {
              syncAndEmit({ detectExpiry: true })
              return { kind: 'done', result: accountErr('ACCOUNT_SWITCHED') }
            }

            const snapshot = finalizeLoginSuccess(siteId, result.account.userId, identifier)
            return { kind: 'authenticated', snapshot }
          },
        )
        if (committed.kind === 'done') {
          return committed.result
        }
        await persistRememberedLogin(siteId, identifier, password, parsed.rememberLogin, committed.snapshot.sessionOnly)
        return accountOk<AccountLoginOutcome>({ status: 'authenticated', session: committed.snapshot })
      } catch (cause) {
        return toAccountFailure(cause)
      }
    },

    async submitTwoFactorCode(input: unknown): Promise<AccountResult<AccountSessionSnapshot>> {
      try {
        assertNotDisposed()
        realmAccounts.assertReady()
        const parsed = parseAccountTwoFactorInput(input)
        const siteId = activeSiteId()
        const uiSite = toUiSiteId(siteId)
        if (uiSite !== 'xm') {
          return accountErr('UNSUPPORTED', '当前账号暂不支持在客户端内完成两步验证。')
        }
        if (expireTwoFactorIfStale()) {
          syncAndEmit({ detectExpiry: true })
          return accountErr('TWO_FACTOR_EXPIRED', '两步验证已超时，请重新输入密码登录。', { actionHint: 'sign-in' })
        }
        const challenge = pendingTwoFactor
        if (!challenge || challenge.siteId !== siteId) {
          return accountErr('TWO_FACTOR_EXPIRED', '当前没有待验证的登录请求，请重新输入密码登录。', { actionHint: 'sign-in' })
        }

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
                return { kind: 'done', result: accountErr('TWO_FACTOR_EXPIRED', '两步验证已超时，请重新输入密码登录。', { actionHint: 'sign-in' }) }
              }
              if (
                cause instanceof RealmAccountError &&
                (cause.code === 'STORAGE' || cause.code === 'PROTOCOL' || cause.code === 'ACCOUNT_LIMIT')
              ) {
                clearPendingTwoFactor()
              }
              syncAndEmit({ detectExpiry: true })
              return { kind: 'done', result: toAccountFailure(cause) }
            }

            if (challenge.expectedUserId !== null && result.account.userId !== challenge.expectedUserId) {
              await rollbackMismatchedLogin()
              assertNotDisposed()
              return { kind: 'done', result: accountErr('INVALID_INPUT', '重新登录仅限当前失效或在线账号，切换其他账号请使用切换账号入口。') }
            }

            if (!isActiveOwner(siteId, result.account.userId)) {
              syncAndEmit({ detectExpiry: true })
              return { kind: 'done', result: accountErr('ACCOUNT_SWITCHED') }
            }

            const rememberPassword = challenge.pendingCredential
            const rememberChoice = challenge.pendingRememberLogin
            const snapshot = finalizeLoginSuccess(siteId, result.account.userId, challenge.identifier)
            return {
              kind: 'authenticated',
              snapshot,
              rememberChoice,
              rememberPassword,
              identifier: challenge.identifier,
            }
          },
        )
        if (committed.kind === 'done') {
          return committed.result
        }
        if (committed.rememberChoice === true && committed.rememberPassword !== null) {
          await persistRememberedLogin(siteId, committed.identifier, committed.rememberPassword, true, committed.snapshot.sessionOnly)
        } else if (committed.rememberChoice === false) {
          await persistRememberedLogin(siteId, committed.identifier, '', false, committed.snapshot.sessionOnly)
        }
        return accountOk(committed.snapshot)
      } catch (cause) {
        return toAccountFailure(cause)
      }
    },

    async reauthenticate(input: unknown): Promise<AccountResult<AccountLoginOutcome>> {
      try {
        assertNotDisposed()
        realmAccounts.assertReady()
        const parsed = parseAccountReauthenticateInput(input)
        const startRevision = scope.revision()
        const siteId = activeSiteId()
        const resolved = await resolveReauthenticateTarget(parsed, siteId)
        assertNotDisposed()
        if (scope.revision() !== startRevision || activeSiteId() !== siteId) {
          return accountErr('ACCOUNT_SWITCHED')
        }

        clearPendingTwoFactor()
        return await withAuthTransitionGuard(async () => {
          let result
          try {
            result = await realmAccounts.login({
              username: resolved.identifier,
              password: parsed.loginPassword,
              ...(parsed.turnstileToken !== undefined ? { turnstileToken: parsed.turnstileToken } : {}),
              siteId,
            })
            assertNotDisposed()
          } catch (cause) {
            assertNotDisposed()
            if (cause instanceof NewApiTwoFactorRequiredError) {
              return handleTwoFactorChallengeError(siteId, resolved.identifier, undefined, parsed.loginPassword, cause, resolved.expectedUserId)
            }
            syncAndEmit({ detectExpiry: true })
            return toAccountFailure(cause)
          }

          if (resolved.expectedUserId !== null && result.account.userId !== resolved.expectedUserId) {
            await rollbackMismatchedLogin()
            assertNotDisposed()
            return accountErr('INVALID_INPUT', '重新登录仅限当前失效或在线账号，切换其他账号请使用切换账号入口。')
          }

          if (!isActiveOwner(siteId, result.account.userId)) {
            syncAndEmit({ detectExpiry: true })
            return accountErr('ACCOUNT_SWITCHED')
          }

          const snapshot = finalizeLoginSuccess(siteId, result.account.userId, resolved.identifier)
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
        const sessionOnly = readSessionFlags(realmAccounts.client.getSessionState()).sessionOnly
        if (!rememberLoginSupported(sessionOnly)) {
          return accountErr('UNSUPPORTED', '当前环境不支持安全记住登录凭据。')
        }
        const stored = await options.credentialsStore?.(siteId)?.read().catch(() => null)
        assertNotDisposed()
        if (scope.revision() !== startRevision || activeSiteId() !== siteId) {
          return accountErr('ACCOUNT_SWITCHED')
        }
        return accountOk({
          identifier: stored ? stored.identifier : null,
          hasStoredCredential: Boolean(stored),
        })
      } catch (cause) {
        return toAccountFailure(cause, { readOnly: true })
      }
    },

    async clearRememberedLogin(): Promise<AccountResult<{ readonly cleared: true }>> {
      try {
        assertNotDisposed()
        const startRevision = scope.revision()
        const siteId = activeSiteId()
        const sessionOnly = readSessionFlags(realmAccounts.client.getSessionState()).sessionOnly
        if (!rememberLoginSupported(sessionOnly)) {
          return accountErr('UNSUPPORTED', '当前环境不支持安全记住登录凭据。')
        }
        const store = options.credentialsStore?.(siteId)
        if (!store) {
          return accountErr('UNSUPPORTED', '当前环境不支持安全记住登录凭据。')
        }
        await store.clear()
        assertNotDisposed()
        if (scope.revision() !== startRevision || activeSiteId() !== siteId) {
          return accountErr('ACCOUNT_SWITCHED')
        }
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
          return accountErr('UNAUTHENTICATED', '当前未登录任何账号。')
        }
        realmAccounts.assertReady()
        return await withAuthTransitionGuard(async () => {
          let hasError = false
          let logoutError: unknown = null
          explicitLogoutDepth += 1
          try {
            await realmAccounts.logout()
            clearPendingTwoFactor()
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

    sendRegistrationCode: () => unsupported(),
    register: () => unsupported(),
    sendPasswordResetCode: () => unsupported(),
    resetPassword: () => unsupported(),
    listSavedAccounts: () => unsupported(),
    switchSavedAccount: () => unsupported(),
    removeSavedAccount: () => unsupported(),
    getProfile: () => unsupported(),
    updateDisplayName: () => unsupported(),
    changePassword: () => unsupported(),
    listLoginDevices: () => unsupported(),
    revokeLoginDevice: () => unsupported(),
    revokeOtherLoginDevices: () => unsupported(),
  }

  function onSessionChanged(reason?: AccountSessionExpiredReason): void {
    if (scope.isDisposed() || authOperationDepth > 0) return
    syncAndEmit({ detectExpiry: true, reason })
  }

  function dispose(): void {
    clearPendingTwoFactor()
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
