import type {
  AccountBasicProfile,
  AccountCapabilities,
  AccountCapabilitiesSnapshot,
  AccountChangePasswordInput,
  AccountChangePasswordResult,
  AccountCodeSentResult,
  AccountDomainEvent,
  AccountDomainService,
  AccountEmailCodeInput,
  AccountErrorCode,
  AccountLoginDevice,
  AccountLoginInput,
  AccountLoginOutcome,
  AccountLogoutResult,
  AccountPendingTwoFactorState,
  AccountProfileSnapshot,
  AccountReauthenticateInput,
  AccountRegisterInput,
  AccountRegisterResult,
  AccountRememberedLoginSnapshot,
  AccountRemoveSavedInput,
  AccountResetPasswordInput,
  AccountResetPasswordResult,
  AccountRevokeLoginDeviceInput,
  AccountRevokeLoginDeviceResult,
  AccountRevokeOtherLoginDevicesResult,
  AccountSavedEntry,
  AccountSessionExpiredNotice,
  AccountSessionExpiredReason,
  AccountSessionSnapshot,
  AccountSwitchSavedInput,
  AccountTwoFactorInput,
  AccountUpdateDisplayNameInput,
} from '../account-contract'
import { uiErr, uiOk, type UiAccountLease, type UiPlatformId, type UiResult, type UiSiteId, type UiUnsubscribe } from '../common'

export type AccountMockGateHook = (methodName: string) => Promise<void> | void

export interface AccountTransitionRequest {
  readonly nextLease: UiAccountLease | null
  readonly forceAuthenticatedScenario?: boolean
  readonly forceUnauthenticatedScenario?: boolean
}

export interface MockAccountStateReader {
  getLease(): UiAccountLease | null
  getSiteId(): UiSiteId
  getPlatform(): UiPlatformId
  getSessionRevision(): number
  now?(): Date
  applyAccountTransition?(input: AccountTransitionRequest): void
}

export interface MockAccountController {
  readonly service: AccountDomainService
  resetStateForAccountSwitch(previousRevision: number): void
  broadcastAccountReset(lease: UiAccountLease | null, targetRevision: number): void
  simulateSessionExpired(reason?: AccountSessionExpiredReason): void
  setSavedAccountExpired(savedAccountId: string, expired: boolean): void
  setTwoFactorRequiredForIdentifier(identifier: string, required: boolean): void
  expirePendingTwoFactor(): void
  setRejectRegisteredEmailCode(reject: boolean): void
  hasIssuedRegistrationCode(email: string): boolean
  setCapabilitiesOverride(patch: Partial<AccountCapabilities> | null): void
  setAsyncGate(gate: AccountMockGateHook | null): void
  setNextFailure(methodName: string | null, errorCode?: AccountErrorCode): void
}

interface StoredMockAccountRecord {
  readonly savedAccountId: string
  readonly siteId: UiSiteId
  readonly userId: number
  readonly username: string
  displayName: string | null
  readonly email: string
  readonly group: string | null
  credentialValue: string
  sessionExpired: boolean
  updatedAt: string
}

interface PendingTwoFactorChallenge {
  readonly savedAccountId: string
  readonly siteId: UiSiteId
  readonly userId: number
  readonly identifierHint: string
  readonly expectedCode: string
  readonly expiresAtMs: number
  readonly expiresAt: string
  readonly pendingRememberLogin?: boolean
  readonly pendingNewLoginPassword?: string
  readonly pendingTempCredential?: string
}

const VALID_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const UNSAFE_TEXT_RE = /[\u0000-\u001f\u007f]/
const SENSITIVE_DISPLAY_PREFIX_RE = /(?:^|\b)(?:sk-|ghp_|gho_|ghu_|ghs_|AKIA|Bearer\s+)/i

function extractResetTokenFromInput(rawInput: string): string | null {
  const text = rawInput.trim()
  if (!text || UNSAFE_TEXT_RE.test(text.replace(/[\r\n\t]/g, ''))) {
    return null
  }
  const urlMatches = text.match(/https?:\/\/[^\s<>"')]+/gi)
  if (urlMatches) {
    for (const rawUrl of urlMatches) {
      let parsed: URL
      try {
        parsed = new URL(rawUrl)
      } catch {
        continue
      }
      const tokens = parsed.searchParams.getAll('token')
      if (tokens.length > 1) return null
      if (tokens.length === 1) {
        const candidate = tokens[0]?.trim()
        if (!candidate || /\s/.test(candidate)) return null
        return candidate
      }
    }
  }
  const queryMatch = text.match(/(?:^|[?&\s])token=([^\s&]+)/i)
  if (queryMatch?.[1]) {
    return queryMatch[1].trim()
  }
  const bodyMatch = text.match(/(?:重置码|重置口令|验证码|reset\s*code|code)\s*[:：]?\s*([A-Za-z0-9_-]{4,128})/i)
  if (bodyMatch?.[1]) {
    return bodyMatch[1].trim()
  }
  if (!/\s/.test(text)) {
    return text
  }
  return null
}

function siteBaseCapabilities(siteId: UiSiteId, platform: UiPlatformId): AccountCapabilities {
  const xm = siteId === 'xm'
  return {
    accountKind: xm ? 'xingmang' : 'legacy',
    supportsPasswordLogin: true,
    supportsVerificationCodeLogin: false,
    supportsRegistration: xm,
    requiresRegistrationEmailCode: xm,
    supportsPasswordReset: xm,
    supportsTwoFactorLogin: xm,
    supportsSavedAccountSwitch: true,
    supportsDisplayNameUpdate: true,
    supportsChangePassword: true,
    supportsPersistentSession: platform !== 'linux',
    supportsRememberLogin: platform !== 'linux',
    supportsLoginDevices: xm,
    passwordMinLength: xm ? 8 : 6,
    passwordMaxLength: xm ? 20 : 256,
  }
}

export function createMockAccountService(reader: MockAccountStateReader): MockAccountController {
  const listeners = new Set<(event: AccountDomainEvent) => void>()
  const recordsBySavedId = new Map<string, StoredMockAccountRecord>()
  const twoFactorIdentifiers = new Set<string>(['2fa@example.com', 'twofactor'])
  const validEmailCodes = new Map<string, string>()
  const consumedResetEmails = new Set<string>()
  const rememberedBySite = new Map<UiSiteId, { readonly identifier: string; readonly credentialValue: string }>()
  const loginDevicesByAccount = new Map<string, AccountLoginDevice[]>()

  let capabilitiesOverride: Partial<AccountCapabilities> | null = null
  let pendingTwoFactor: PendingTwoFactorChallenge | null = null
  let pendingResetTemporaryCredential: {
    readonly siteId: UiSiteId
    readonly userId: number
    readonly credentialValue: string
  } | null = null
  let expiredNotice: AccountSessionExpiredNotice | null = null
  let asyncGate: AccountMockGateHook | null = null
  let nextFailureMethod: string | null = null
  let nextFailureCode: AccountErrorCode = 'NETWORK_ERROR'
  let rejectRegisteredEmailCode = false
  let nextUserSeq = 30001

  function currentTime(): Date {
    return reader.now ? reader.now() : new Date()
  }

  function nowIso(): string {
    return currentTime().toISOString()
  }

  function currentRevision(): number {
    return reader.getSessionRevision()
  }

  function activeCapabilities(siteId = reader.getSiteId(), platform = reader.getPlatform()): AccountCapabilities {
    const base = siteBaseCapabilities(siteId, platform)
    return capabilitiesOverride ? { ...base, ...capabilitiesOverride } : base
  }

  function seedDefaultAccounts(): void {
    if (recordsBySavedId.size > 0) return
    const ts = '2026-12-24T08:00:00.000Z'
    const initial: StoredMockAccountRecord[] = [
      {
        savedAccountId: 'saved-xm-10001',
        siteId: 'xm',
        userId: 10001,
        username: 'demo_xm',
        displayName: '星芒用户',
        email: 'demo@example.com',
        group: 'default',
        credentialValue: 'Pass1234!',
        sessionExpired: false,
        updatedAt: ts,
      },
      {
        savedAccountId: 'saved-xm-10002',
        siteId: 'xm',
        userId: 10002,
        username: 'team_xm',
        displayName: '团队成员',
        email: 'team@example.com',
        group: 'vip',
        credentialValue: 'Pass1234!',
        sessionExpired: false,
        updatedAt: ts,
      },
      {
        savedAccountId: 'saved-xm-twofa',
        siteId: 'xm',
        userId: 10003,
        username: 'twofactor',
        displayName: '双步验证用户',
        email: '2fa@example.com',
        group: 'default',
        credentialValue: 'Pass1234!',
        sessionExpired: false,
        updatedAt: ts,
      },
      {
        savedAccountId: 'saved-api-20001',
        siteId: 'api',
        userId: 20001,
        username: 'demo_api',
        displayName: '老站用户',
        email: 'legacy@example.com',
        group: null,
        credentialValue: 'Pass1234!',
        sessionExpired: false,
        updatedAt: ts,
      },
      {
        savedAccountId: 'saved-api-20002',
        siteId: 'api',
        userId: 20002,
        username: 'backup_api',
        displayName: '备用老站用户',
        email: 'backup@example.com',
        group: null,
        credentialValue: 'Pass1234!',
        sessionExpired: false,
        updatedAt: ts,
      },
    ]
    for (const item of initial) {
      recordsBySavedId.set(item.savedAccountId, item)
    }
  }

  seedDefaultAccounts()

  function ensureRecordForLease(lease: UiAccountLease): StoredMockAccountRecord {
    for (const record of recordsBySavedId.values()) {
      if (record.siteId === lease.siteId && record.userId === lease.userId) {
        return record
      }
    }
    const created: StoredMockAccountRecord = {
      savedAccountId: `saved-${lease.siteId}-${lease.userId}`,
      siteId: lease.siteId,
      userId: lease.userId,
      username: `user_${lease.userId}`,
      displayName: `用户 ${lease.userId}`,
      email: `user${lease.userId}@example.com`,
      group: lease.siteId === 'xm' ? 'default' : null,
      credentialValue: 'Pass1234!',
      sessionExpired: false,
      updatedAt: nowIso(),
    }
    recordsBySavedId.set(created.savedAccountId, created)
    return created
  }

  function requiresTwoFactorForRecord(record: StoredMockAccountRecord): boolean {
    return (
      twoFactorIdentifiers.has(record.email.toLowerCase()) ||
      twoFactorIdentifiers.has(record.username.toLowerCase())
    )
  }

  function ensureDevicesForAccount(record: StoredMockAccountRecord): AccountLoginDevice[] {
    const slot = `${record.siteId}:${record.userId}`
    let list = loginDevicesByAccount.get(slot)
    if (!list) {
      const now = currentTime()
      const createdIso = new Date(now.getTime() - 3_600_000).toISOString()
      const expiresIso = new Date(now.getTime() + 30 * 86_400_000).toISOString()
      list = [
        {
          deviceSessionId: `dev-${record.siteId}-${record.userId}-current`,
          current: true,
          loginMethod: 'account-login',
          ip: '198.51.100.10',
          userAgent: 'Xingmang Desktop',
          createdAt: createdIso,
          lastActiveAt: nowIso(),
          expiresAt: expiresIso,
        },
        {
          deviceSessionId: `dev-${record.siteId}-${record.userId}-other-1`,
          current: false,
          loginMethod: 'account-login',
          ip: '198.51.100.25',
          userAgent: 'Browser Session',
          createdAt: createdIso,
          lastActiveAt: createdIso,
          expiresAt: expiresIso,
        },
      ]
      loginDevicesByAccount.set(slot, list)
    } else if (!list.some((d) => d.current)) {
      const now = currentTime()
      const expiresIso = new Date(now.getTime() + 30 * 86_400_000).toISOString()
      list.unshift({
        deviceSessionId: `dev-${record.siteId}-${record.userId}-current`,
        current: true,
        loginMethod: 'account-login',
        ip: '198.51.100.10',
        userAgent: 'Xingmang Desktop',
        createdAt: nowIso(),
        lastActiveAt: nowIso(),
        expiresAt: expiresIso,
      })
    }
    return list
  }

  function rememberedNamesRecord(siteId: UiSiteId, record: StoredMockAccountRecord): boolean {
    const stored = rememberedBySite.get(siteId)
    if (!stored) return false
    const norm = stored.identifier.trim().toLowerCase()
    return norm === record.username.toLowerCase() || norm === record.email.toLowerCase()
  }

  function updateRememberedForRecord(
    siteId: UiSiteId,
    record: StoredMockAccountRecord,
    nextCredential: string | null,
  ): void {
    if (!activeCapabilities(siteId).supportsRememberLogin) return
    const stored = rememberedBySite.get(siteId)
    if (!stored || !rememberedNamesRecord(siteId, record)) return
    if (nextCredential === null) {
      rememberedBySite.delete(siteId)
    } else {
      rememberedBySite.set(siteId, { identifier: stored.identifier, credentialValue: nextCredential })
    }
  }

  function findRecordByIdentifier(siteId: UiSiteId, identifier: string): StoredMockAccountRecord | null {
    const normalized = identifier.trim().toLowerCase()
    for (const record of recordsBySavedId.values()) {
      if (record.siteId !== siteId) continue
      if (record.username.toLowerCase() === normalized || record.email.toLowerCase() === normalized) {
        return record
      }
    }
    return null
  }

  function findRecordByEmail(siteId: UiSiteId, email: string): StoredMockAccountRecord | null {
    const normalized = email.trim().toLowerCase()
    for (const record of recordsBySavedId.values()) {
      if (record.siteId === siteId && record.email.toLowerCase() === normalized) {
        return record
      }
    }
    return null
  }

  function toBasicProfile(record: StoredMockAccountRecord): AccountBasicProfile {
    return {
      userId: record.userId,
      username: record.username,
      displayName: record.displayName,
      group: record.group,
    }
  }

  function toProfileSnapshot(record: StoredMockAccountRecord): AccountProfileSnapshot {
    return {
      userId: record.userId,
      username: record.username,
      displayName: record.displayName,
      email: record.email,
      group: record.group,
      updatedAt: record.updatedAt,
    }
  }

  function buildPendingTwoFactorView(challenge: PendingTwoFactorChallenge | null): AccountPendingTwoFactorState | null {
    if (!challenge) return null
    return {
      required: true,
      identifierHint: challenge.identifierHint,
      expiresAt: challenge.expiresAt,
      customerMessage: '此账号已开启两步验证，请输入验证器中的 6 位动态验证码完成登录。',
    }
  }

  function buildSessionSnapshot(): AccountSessionSnapshot {
    const lease = reader.getLease()
    const rev = currentRevision()
    const caps = activeCapabilities(lease?.siteId ?? reader.getSiteId())
    const activeRecord = lease ? ensureRecordForLease(lease) : null
    return {
      authenticated: lease !== null,
      sessionRevision: rev,
      lease: lease ? { ...lease } : null,
      account: activeRecord ? toBasicProfile(activeRecord) : null,
      restoring: null,
      expiredNotice: lease === null && expiredNotice ? { ...expiredNotice } : null,
      pendingTwoFactor: buildPendingTwoFactorView(pendingTwoFactor),
      sessionOnly: !caps.supportsPersistentSession,
      pendingNewPasswordSetup: Boolean(
        lease &&
        pendingResetTemporaryCredential &&
        pendingResetTemporaryCredential.siteId === lease.siteId &&
        pendingResetTemporaryCredential.userId === lease.userId,
      ),
      capabilities: caps,
    }
  }

  function buildSavedEntries(): readonly AccountSavedEntry[] {
    const siteId = reader.getSiteId()
    const lease = reader.getLease()
    const out: AccountSavedEntry[] = []
    for (const record of recordsBySavedId.values()) {
      if (record.siteId !== siteId) continue
      out.push({
        savedAccountId: record.savedAccountId,
        userId: record.userId,
        username: record.username,
        displayName: record.displayName,
        isCurrent: Boolean(lease && lease.siteId === record.siteId && lease.userId === record.userId),
        sessionExpired: record.sessionExpired,
        updatedAt: record.updatedAt,
      })
    }
    return out
  }

  function emit(event: AccountDomainEvent): void {
    const targetRev = event.sessionRevision
    for (const listener of [...listeners]) {
      if (currentRevision() !== targetRev) break
      listener(event)
    }
  }

  async function waitGate(methodName: string): Promise<void> {
    if (asyncGate) {
      await asyncGate(methodName)
    }
  }

  function switchedErr(): UiResult<never, AccountErrorCode> {
    return uiErr('ACCOUNT_SWITCHED', '账号状态已切换，旧请求结果已作废。')
  }

  function consumeInjectedFailure(methodName: string): UiResult<never, AccountErrorCode> | null {
    if (nextFailureMethod !== methodName) return null
    const code = nextFailureCode
    nextFailureMethod = null
    if (code === 'PASSWORD_CHANGE_UNCONFIRMED') {
      return uiErr(
        'PASSWORD_CHANGE_UNCONFIRMED',
        '修改密码请求已发出，但没有确认新密码是否生效；如果原密码无法登录，请用新密码重新登录。',
        { retryable: false, actionHint: 'sign-in' },
      )
    }
    if (code === 'SESSION_EXPIRED') {
      return uiErr('SESSION_EXPIRED', '登录会话已失效，请重新登录。', { actionHint: 'sign-in' })
    }
    if (code === 'SERVER_ERROR') {
      return uiErr('SERVER_ERROR', '账号服务暂时忙碌，请稍后再试。', { retryable: true, actionHint: 'retry' })
    }
    return uiErr(code, '连接账号服务失败，请检查网络后重试。', { retryable: true, actionHint: 'retry' })
  }

  function commitTransition(input: AccountTransitionRequest): void {
    if (reader.applyAccountTransition) {
      reader.applyAccountTransition(input)
      return
    }
    emit({
      type: 'account-scope-reset',
      sessionRevision: currentRevision(),
      lease: input.nextLease,
    })
  }

  const service: AccountDomainService = {
    async getCapabilities() {
      const startRev = currentRevision()
      await waitGate('getCapabilities')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('getCapabilities')
      if (injected) return injected
      return uiOk<AccountCapabilitiesSnapshot>({
        capabilities: activeCapabilities(),
        refreshedAt: nowIso(),
      })
    },

    async getSession() {
      const startRev = currentRevision()
      await waitGate('getSession')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('getSession')
      if (injected) return injected
      return uiOk(buildSessionSnapshot())
    },

    async login(input: AccountLoginInput) {
      if (!input || typeof input !== 'object') {
        return uiErr('INVALID_INPUT', '请填写完整的账号与密码。')
      }
      const targetSite = reader.getSiteId()
      const caps = activeCapabilities(targetSite)
      let identifier = ''
      let loginCredential = ''
      if (input.useStoredCredential === true) {
        if (!caps.supportsRememberLogin) {
          return uiErr('UNSUPPORTED', '当前系统不支持使用已保存的登录信息。')
        }
        const stored = rememberedBySite.get(targetSite)
        if (!stored) {
          return uiErr('INVALID_CREDENTIALS', '本机暂无已保存的登录信息，请重新输入密码登录。', { actionHint: 'sign-in' })
        }
        if (input.identifier !== undefined && input.identifier.trim().toLowerCase() !== stored.identifier.toLowerCase()) {
          return uiErr('INVALID_CREDENTIALS', '所填账号与已保存的登录信息不匹配，请重新输入密码登录。', { actionHint: 'sign-in' })
        }
        identifier = stored.identifier
        loginCredential = stored.credentialValue
      } else {
        if (typeof input.identifier !== 'string' || typeof input.loginPassword !== 'string') {
          return uiErr('INVALID_INPUT', '请填写完整的账号与密码。')
        }
        identifier = input.identifier.trim()
        loginCredential = input.loginPassword
        if (!identifier || !loginCredential || loginCredential.length > 256 || UNSAFE_TEXT_RE.test(identifier)) {
          return uiErr('INVALID_INPUT', '请输入有效的账号或邮箱以及密码。')
        }
      }

      const startRev = currentRevision()
      await waitGate('login')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('login')
      if (injected) return injected

      const record = findRecordByIdentifier(targetSite, identifier)
      if (!record || record.credentialValue !== loginCredential) {
        return uiErr('INVALID_CREDENTIALS', '账号或密码不正确，请核对后重试。', { actionHint: 'sign-in' })
      }

      if (caps.supportsTwoFactorLogin && requiresTwoFactorForRecord(record)) {
        const expiresMs = currentTime().getTime() + 5 * 60_000
        pendingTwoFactor = {
          savedAccountId: record.savedAccountId,
          siteId: record.siteId,
          userId: record.userId,
          identifierHint: record.email,
          expectedCode: '123456',
          expiresAtMs: expiresMs,
          expiresAt: new Date(expiresMs).toISOString(),
          pendingRememberLogin: input.rememberLogin,
        }
        const pendingView = buildPendingTwoFactorView(pendingTwoFactor)!
        emit({
          type: 'two-factor-required',
          sessionRevision: currentRevision(),
          pending: pendingView,
        })
        emit({
          type: 'session-changed',
          sessionRevision: currentRevision(),
          session: buildSessionSnapshot(),
        })
        return uiOk<AccountLoginOutcome>({
          status: 'two-factor-required',
          expiresAt: pendingView.expiresAt,
          customerMessage: pendingView.customerMessage,
        })
      }

      pendingTwoFactor = null
      pendingResetTemporaryCredential = null
      expiredNotice = null
      record.sessionExpired = false
      record.updatedAt = nowIso()
      ensureDevicesForAccount(record)

      if (caps.supportsRememberLogin) {
        if (input.rememberLogin === true) {
          rememberedBySite.set(targetSite, { identifier, credentialValue: loginCredential })
        } else if (input.rememberLogin === false) {
          rememberedBySite.delete(targetSite)
        }
      }

      const nextRev = currentRevision() + 1
      const nextLease: UiAccountLease = {
        siteId: record.siteId,
        userId: record.userId,
        sessionRevision: nextRev,
      }
      commitTransition({ nextLease, forceAuthenticatedScenario: true })
      const session = buildSessionSnapshot()
      emit({
        type: 'session-changed',
        sessionRevision: session.sessionRevision,
        session,
      })
      emit({
        type: 'saved-accounts-changed',
        sessionRevision: session.sessionRevision,
        items: buildSavedEntries(),
      })
      return uiOk<AccountLoginOutcome>({
        status: 'authenticated',
        session,
      })
    },

    async submitTwoFactorCode(input: AccountTwoFactorInput) {
      if (!input || typeof input.twoFactorCode !== 'string') {
        return uiErr('INVALID_INPUT', '请输入两步验证码。')
      }
      const code = input.twoFactorCode.trim()
      if (!code || code.length > 16 || UNSAFE_TEXT_RE.test(code)) {
        return uiErr('INVALID_INPUT', '两步验证码格式不正确。')
      }
      const startRev = currentRevision()
      await waitGate('submitTwoFactorCode')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('submitTwoFactorCode')
      if (injected) return injected

      if (!activeCapabilities().supportsTwoFactorLogin) {
        return uiErr('UNSUPPORTED', '当前账号服务不支持在客户端内完成两步验证。')
      }
      if (!pendingTwoFactor) {
        return uiErr('TWO_FACTOR_EXPIRED', '两步验证已超时或尚未发起，请重新输入密码登录。', { actionHint: 'sign-in' })
      }
      if (currentTime().getTime() > pendingTwoFactor.expiresAtMs) {
        pendingTwoFactor = null
        return uiErr('TWO_FACTOR_EXPIRED', '验证已超时，请重新输入密码登录。', { actionHint: 'sign-in' })
      }
      if (code !== pendingTwoFactor.expectedCode) {
        return uiErr('TWO_FACTOR_INVALID_CODE', '两步验证码错误或已过期，请核对验证器中的最新数字后重试。', {
          retryable: true,
        })
      }

      const challenge = pendingTwoFactor
      const target = recordsBySavedId.get(challenge.savedAccountId)
      pendingTwoFactor = null
      if (!target) {
        return uiErr('SERVER_ERROR', '账号状态已变化，请重新登录。')
      }

      if (challenge.pendingNewLoginPassword !== undefined && challenge.pendingTempCredential !== undefined) {
        const applyInjected = consumeInjectedFailure('resetPasswordApplyNewPassword')
        if (applyInjected && !applyInjected.ok) {
          if (applyInjected.error.code === 'PASSWORD_CHANGE_UNCONFIRMED') {
            target.sessionExpired = true
            target.updatedAt = nowIso()
            updateRememberedForRecord(target.siteId, target, null)
            pendingResetTemporaryCredential = null
            expiredNotice = {
              expiredUserId: target.userId,
              identifierHint: target.email,
              reason: 'passwordChanged',
              customerMessage: '两步验证已通过，但没有确认新密码是否生效，请重新登录确认。',
            }
            const nextRev = currentRevision() + 1
            commitTransition({ nextLease: null, forceUnauthenticatedScenario: true })
            const session = buildSessionSnapshot()
            emit({ type: 'session-expired', sessionRevision: session.sessionRevision, notice: expiredNotice })
            emit({ type: 'session-changed', sessionRevision: session.sessionRevision, session })
            emit({ type: 'saved-accounts-changed', sessionRevision: session.sessionRevision, items: buildSavedEntries() })
            return uiErr('PASSWORD_CHANGE_UNCONFIRMED', expiredNotice.customerMessage, { actionHint: 'sign-in' })
          }
          expiredNotice = null
          target.sessionExpired = false
          target.updatedAt = nowIso()
          ensureDevicesForAccount(target)
          const nextRev = currentRevision() + 1
          commitTransition({
            nextLease: { siteId: target.siteId, userId: target.userId, sessionRevision: nextRev },
            forceAuthenticatedScenario: true,
          })
          pendingResetTemporaryCredential = {
            siteId: target.siteId,
            userId: target.userId,
            credentialValue: challenge.pendingTempCredential,
          }
          const session = buildSessionSnapshot()
          emit({ type: 'session-changed', sessionRevision: session.sessionRevision, session })
          emit({ type: 'saved-accounts-changed', sessionRevision: session.sessionRevision, items: buildSavedEntries() })
          return uiErr(
            applyInjected.error.code,
            '两步验证已通过并完成临时登录，但改设新密码未成功；当前仍保持临时登录状态，请在账号安全中完成改密。',
          )
        }
        target.credentialValue = challenge.pendingNewLoginPassword
      }

      expiredNotice = null
      pendingResetTemporaryCredential = null
      target.sessionExpired = false
      target.updatedAt = nowIso()
      ensureDevicesForAccount(target)

      if (activeCapabilities(target.siteId).supportsRememberLogin) {
        if (challenge.pendingRememberLogin === true) {
          rememberedBySite.set(target.siteId, { identifier: target.email, credentialValue: target.credentialValue })
        } else if (challenge.pendingRememberLogin === false) {
          updateRememberedForRecord(target.siteId, target, null)
        }
      }

      const nextRev = currentRevision() + 1
      const nextLease: UiAccountLease = {
        siteId: target.siteId,
        userId: target.userId,
        sessionRevision: nextRev,
      }
      commitTransition({ nextLease, forceAuthenticatedScenario: true })
      const session = buildSessionSnapshot()
      emit({
        type: 'session-changed',
        sessionRevision: session.sessionRevision,
        session,
      })
      emit({
        type: 'saved-accounts-changed',
        sessionRevision: session.sessionRevision,
        items: buildSavedEntries(),
      })
      return uiOk(session)
    },

    async reauthenticate(input: AccountReauthenticateInput) {
      if (!input || typeof input.loginPassword !== 'string' || !input.loginPassword || input.loginPassword.length > 256) {
        return uiErr('INVALID_INPUT', '请填写账号密码后再重新验证登录。')
      }
      const startRev = currentRevision()
      const currentSite = reader.getSiteId()
      await waitGate('reauthenticate')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('reauthenticate')
      if (injected) return injected

      const expectedUserId = expiredNotice?.expiredUserId ?? reader.getLease()?.userId ?? null
      let target: StoredMockAccountRecord | null = null
      if (typeof input.savedAccountId === 'string' && input.savedAccountId.trim()) {
        const candidate = recordsBySavedId.get(input.savedAccountId.trim()) ?? null
        if (!candidate || candidate.siteId !== currentSite) {
          return uiErr('SAVED_ACCOUNT_NOT_FOUND', '未找到需要重新登录的本机账号记录。')
        }
        target = candidate
      } else if (typeof input.identifier === 'string' && input.identifier.trim()) {
        target = findRecordByIdentifier(currentSite, input.identifier.trim())
      } else if (expectedUserId !== null) {
        for (const candidate of recordsBySavedId.values()) {
          if (candidate.siteId === currentSite && candidate.userId === expectedUserId) {
            target = candidate
            break
          }
        }
      }

      if (target && expectedUserId !== null && target.userId !== expectedUserId) {
        return uiErr('INVALID_INPUT', '重新登录验证仅限当前失效或在线账号，切换其他账号请使用切换账号入口。')
      }

      if (!target || target.credentialValue !== input.loginPassword) {
        return uiErr('INVALID_CREDENTIALS', '重新登录验证未通过，请核对密码后重试。', { actionHint: 'sign-in' })
      }

      const caps = activeCapabilities(target.siteId)
      if (caps.supportsTwoFactorLogin && requiresTwoFactorForRecord(target)) {
        const expiresMs = currentTime().getTime() + 5 * 60_000
        pendingTwoFactor = {
          savedAccountId: target.savedAccountId,
          siteId: target.siteId,
          userId: target.userId,
          identifierHint: target.email,
          expectedCode: '123456',
          expiresAtMs: expiresMs,
          expiresAt: new Date(expiresMs).toISOString(),
        }
        const pendingView = buildPendingTwoFactorView(pendingTwoFactor)!
        emit({
          type: 'two-factor-required',
          sessionRevision: currentRevision(),
          pending: pendingView,
        })
        emit({
          type: 'session-changed',
          sessionRevision: currentRevision(),
          session: buildSessionSnapshot(),
        })
        return uiOk<AccountLoginOutcome>({
          status: 'two-factor-required',
          expiresAt: pendingView.expiresAt,
          customerMessage: pendingView.customerMessage,
        })
      }

      target.sessionExpired = false
      target.updatedAt = nowIso()
      ensureDevicesForAccount(target)
      expiredNotice = null
      pendingTwoFactor = null
      pendingResetTemporaryCredential = null

      const nextRev = currentRevision() + 1
      const nextLease: UiAccountLease = {
        siteId: target.siteId,
        userId: target.userId,
        sessionRevision: nextRev,
      }
      commitTransition({ nextLease, forceAuthenticatedScenario: true })
      const session = buildSessionSnapshot()
      emit({
        type: 'session-changed',
        sessionRevision: session.sessionRevision,
        session,
      })
      emit({
        type: 'saved-accounts-changed',
        sessionRevision: session.sessionRevision,
        items: buildSavedEntries(),
      })
      return uiOk<AccountLoginOutcome>({
        status: 'authenticated',
        session,
      })
    },

    async getRememberedLogin() {
      const startRev = currentRevision()
      const targetSite = reader.getSiteId()
      await waitGate('getRememberedLogin')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('getRememberedLogin')
      if (injected) return injected
      if (!activeCapabilities(targetSite).supportsRememberLogin) {
        return uiErr('UNSUPPORTED', '当前系统不支持安全保存登录信息。')
      }
      const stored = rememberedBySite.get(targetSite) ?? null
      return uiOk<AccountRememberedLoginSnapshot>({
        identifier: stored ? stored.identifier : null,
        hasStoredCredential: Boolean(stored),
      })
    },

    async cancelTwoFactorLogin() {
      const startRev = currentRevision()
      await waitGate('cancelTwoFactorLogin')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('cancelTwoFactorLogin')
      if (injected) return injected
      pendingTwoFactor = null
      return uiOk({ cancelled: true as const })
    },

    async copyResetTemporaryPassword() {
      const startRev = currentRevision()
      await waitGate('copyResetTemporaryPassword')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('copyResetTemporaryPassword')
      if (injected) return injected
      if (!pendingResetTemporaryCredential) return uiErr('INVALID_INPUT', '当前没有可复制的临时密码，请重新获取重置邮件。')
      return uiOk({ copied: true as const })
    },

    async clearRememberedLogin() {
      const startRev = currentRevision()
      const targetSite = reader.getSiteId()
      await waitGate('clearRememberedLogin')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('clearRememberedLogin')
      if (injected) return injected
      if (!activeCapabilities(targetSite).supportsRememberLogin) {
        return uiErr('UNSUPPORTED', '当前系统不支持安全保存登录信息。')
      }
      rememberedBySite.delete(targetSite)
      return uiOk({ cleared: true as const })
    },

    async sendRegistrationCode(input: AccountEmailCodeInput) {
      if (!input || typeof input.email !== 'string' || !VALID_EMAIL_RE.test(input.email.trim())) {
        return uiErr('INVALID_INPUT', '请输入格式正确的邮箱地址。')
      }
      const startRev = currentRevision()
      const targetSite = reader.getSiteId()
      await waitGate('sendRegistrationCode')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('sendRegistrationCode')
      if (injected) return injected

      const caps = activeCapabilities(targetSite)
      if (!caps.supportsRegistration) {
        return uiErr('REGISTRATION_DISABLED', '当前账号服务暂不支持客户端内注册。')
      }
      const email = input.email.trim().toLowerCase()
      const codeSlot = `register:${targetSite}:${email}`
      if (findRecordByEmail(targetSite, email)) {
        validEmailCodes.delete(codeSlot)
        if (rejectRegisteredEmailCode) {
          return uiErr('ACCOUNT_ALREADY_EXISTS', '该邮箱已注册账号，请直接登录或找回密码。')
        }
        return uiOk<AccountCodeSentResult>({
          sent: true,
          cooldownSeconds: 60,
          customerMessage: '验证码发送请求已受理，若该邮箱尚未注册，请留意查收邮件。',
        })
      }
      validEmailCodes.set(codeSlot, '654321')
      return uiOk<AccountCodeSentResult>({
        sent: true,
        cooldownSeconds: 60,
        customerMessage: '注册验证码已发送至你的邮箱，请注意查收。',
      })
    },

    async register(input: AccountRegisterInput) {
      if (
        !input ||
        typeof input.username !== 'string' ||
        typeof input.email !== 'string' ||
        typeof input.registerPassword !== 'string'
      ) {
        return uiErr('INVALID_INPUT', '请完整填写用户名、邮箱与密码。')
      }
      const username = input.username.trim()
      const email = input.email.trim().toLowerCase()
      if (!username || username.length > 20 || UNSAFE_TEXT_RE.test(username) || !VALID_EMAIL_RE.test(email)) {
        return uiErr('INVALID_INPUT', '用户名或邮箱格式不正确（用户名不超过 20 个字符）。')
      }

      const startRev = currentRevision()
      const targetSite = reader.getSiteId()
      await waitGate('register')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('register')
      if (injected) return injected

      const caps = activeCapabilities(targetSite)
      if (!caps.supportsRegistration) {
        return uiErr('REGISTRATION_DISABLED', '当前账号服务不支持新用户注册，请使用已有账号登录。')
      }
      if (
        input.registerPassword.length < caps.passwordMinLength ||
        input.registerPassword.length > caps.passwordMaxLength ||
        UNSAFE_TEXT_RE.test(input.registerPassword)
      ) {
        return uiErr('INVALID_INPUT', `密码长度需为 ${caps.passwordMinLength} 到 ${caps.passwordMaxLength} 位。`)
      }
      if (findRecordByIdentifier(targetSite, username) || findRecordByEmail(targetSite, email)) {
        return uiErr('ACCOUNT_ALREADY_EXISTS', '用户名或邮箱已被占用，请更换后再试。')
      }
      if (caps.requiresRegistrationEmailCode) {
        const code = typeof input.verificationCode === 'string' ? input.verificationCode.trim() : ''
        if (!code) {
          return uiErr('EMAIL_CODE_REQUIRED', '请先获取并填写邮箱验证码。')
        }
        const expected = validEmailCodes.get(`register:${targetSite}:${email}`) ?? '654321'
        if (code !== expected) {
          return uiErr('EMAIL_CODE_INVALID', '邮箱验证码不正确或已过期，请核对后重试。')
        }
        validEmailCodes.delete(`register:${targetSite}:${email}`)
      }

      const userId = nextUserSeq++
      const savedId = `saved-${targetSite}-${userId}`
      const createdRecord: StoredMockAccountRecord = {
        savedAccountId: savedId,
        siteId: targetSite,
        userId,
        username,
        displayName: username,
        email,
        group: 'default',
        credentialValue: input.registerPassword,
        sessionExpired: false,
        updatedAt: nowIso(),
      }
      recordsBySavedId.set(savedId, createdRecord)

      const autoLoginFailure = consumeInjectedFailure('registerAutoLogin')
      if (autoLoginFailure && !autoLoginFailure.ok) {
        emit({
          type: 'saved-accounts-changed',
          sessionRevision: currentRevision(),
          items: buildSavedEntries(),
        })
        return uiOk<AccountRegisterResult>({
          status: 'registered-login-failed',
          identifier: username,
          failureCode: autoLoginFailure.error.code,
          customerMessage: '账号已创建，自动登录未能完成，请使用刚注册的账号手动登录。',
        })
      }

      pendingTwoFactor = null
      pendingResetTemporaryCredential = null
      expiredNotice = null
      ensureDevicesForAccount(createdRecord)
      const nextRev = currentRevision() + 1
      const nextLease: UiAccountLease = {
        siteId: createdRecord.siteId,
        userId: createdRecord.userId,
        sessionRevision: nextRev,
      }
      commitTransition({ nextLease, forceAuthenticatedScenario: true })
      const session = buildSessionSnapshot()
      emit({
        type: 'session-changed',
        sessionRevision: session.sessionRevision,
        session,
      })
      emit({
        type: 'saved-accounts-changed',
        sessionRevision: session.sessionRevision,
        items: buildSavedEntries(),
      })

      return uiOk<AccountRegisterResult>({
        status: 'signed-in',
        session,
        customerMessage: '注册成功，已自动登录。',
      })
    },

    async sendPasswordResetCode(input: AccountEmailCodeInput) {
      if (!input || typeof input.email !== 'string' || !VALID_EMAIL_RE.test(input.email.trim())) {
        return uiErr('INVALID_INPUT', '请输入格式正确的绑定邮箱地址。')
      }
      const startRev = currentRevision()
      const targetSite = reader.getSiteId()
      await waitGate('sendPasswordResetCode')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('sendPasswordResetCode')
      if (injected) return injected

      if (!activeCapabilities(targetSite).supportsPasswordReset) {
        return uiErr('PASSWORD_RESET_UNSUPPORTED', '当前账号服务暂不支持在客户端内找回密码。')
      }
      const email = input.email.trim().toLowerCase()
      const matched = findRecordByEmail(targetSite, email)
      if (!matched) {
        return uiErr('INVALID_INPUT', '未找到绑定该邮箱的账号，请核对后重试。')
      }
      consumedResetEmails.delete(`${targetSite}:${email}`)
      validEmailCodes.set(`reset:${targetSite}:${email}`, '888666')
      return uiOk<AccountCodeSentResult>({
        sent: true,
        cooldownSeconds: 60,
        customerMessage: '找回密码验证信息已发送至你的邮箱，请在收到后粘贴重置链接或邮件内容。',
      })
    },

    async resetPassword(input: AccountResetPasswordInput) {
      if (
        !input ||
        typeof input.email !== 'string' ||
        typeof input.resetInput !== 'string' ||
        typeof input.newLoginPassword !== 'string' ||
        !VALID_EMAIL_RE.test(input.email.trim()) ||
        !input.resetInput.trim()
      ) {
        return uiErr('INVALID_INPUT', '请填写绑定邮箱、粘贴的重置链接或邮件内容，以及要设置的新密码。')
      }
      const startRev = currentRevision()
      const targetSite = reader.getSiteId()
      await waitGate('resetPassword')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('resetPassword')
      if (injected) return injected

      const caps = activeCapabilities(targetSite)
      if (!caps.supportsPasswordReset) {
        return uiErr('PASSWORD_RESET_UNSUPPORTED', '当前账号服务暂不支持在客户端内重置密码。')
      }
      if (
        input.newLoginPassword.length < caps.passwordMinLength ||
        input.newLoginPassword.length > caps.passwordMaxLength ||
        UNSAFE_TEXT_RE.test(input.newLoginPassword)
      ) {
        return uiErr('INVALID_INPUT', `新密码长度需为 ${caps.passwordMinLength} 到 ${caps.passwordMaxLength} 位。`)
      }
      const extractedCode = extractResetTokenFromInput(input.resetInput)
      if (!extractedCode) {
        return uiErr('INVALID_INPUT', '未从粘贴内容中识别出有效的重置链接或验证码，请粘贴完整的重置邮件或重置链接。')
      }

      const email = input.email.trim().toLowerCase()
      const matched = findRecordByEmail(targetSite, email)
      const resetSlot = `reset:${targetSite}:${email}`
      const consumedKey = `${targetSite}:${email}`
      const expected = validEmailCodes.get(resetSlot) ?? (consumedResetEmails.has(consumedKey) ? null : '888666')
      if (!matched || !expected || extractedCode !== expected) {
        return uiErr('EMAIL_CODE_INVALID', '重置链接或验证码无效或已过期，请重新发送后再试。')
      }
      validEmailCodes.delete(resetSlot)
      consumedResetEmails.add(consumedKey)

      const tempCredential = `Reset#${currentTime().getTime()}!aA1`
      matched.credentialValue = tempCredential
      matched.sessionExpired = false
      matched.updatedAt = nowIso()
      updateRememberedForRecord(targetSite, matched, null)

      const tempLoginInjected = consumeInjectedFailure('resetPasswordTempLogin')
      if (tempLoginInjected) {
        pendingTwoFactor = null
        pendingResetTemporaryCredential = null
        const currentLease = reader.getLease()
        if (currentLease && currentLease.siteId === matched.siteId && currentLease.userId === matched.userId) {
          matched.sessionExpired = true
          expiredNotice = {
            expiredUserId: matched.userId,
            identifierHint: matched.email,
            reason: 'passwordChanged',
            customerMessage: '原密码已失效，新密码还没有设置成功，请重新获取重置邮件。',
          }
          commitTransition({ nextLease: null, forceUnauthenticatedScenario: true })
          const session = buildSessionSnapshot()
          emit({ type: 'session-expired', sessionRevision: session.sessionRevision, notice: expiredNotice })
          emit({ type: 'session-changed', sessionRevision: session.sessionRevision, session })
          emit({ type: 'saved-accounts-changed', sessionRevision: session.sessionRevision, items: buildSavedEntries() })
        }
        return uiOk<AccountResetPasswordResult>({
          status: 'newPasswordApplyFailed',
          activeCredentialKind: 'temporary',
          authenticated: false,
          session: reader.getLease() ? null : buildSessionSnapshot(),
          canRetryApplyNewPassword: false,
          customerMessage: '原密码已失效，新密码还没有设置成功，请重新获取重置邮件。',
        })
      }

      if (caps.supportsTwoFactorLogin && requiresTwoFactorForRecord(matched)) {
        const expiresMs = currentTime().getTime() + 5 * 60_000
        pendingTwoFactor = {
          savedAccountId: matched.savedAccountId,
          siteId: matched.siteId,
          userId: matched.userId,
          identifierHint: matched.email,
          expectedCode: '123456',
          expiresAtMs: expiresMs,
          expiresAt: new Date(expiresMs).toISOString(),
          pendingNewLoginPassword: input.newLoginPassword,
          pendingTempCredential: tempCredential,
          pendingRememberLogin: input.rememberLogin,
        }
        const pendingView = buildPendingTwoFactorView(pendingTwoFactor)!
        emit({
          type: 'two-factor-required',
          sessionRevision: currentRevision(),
          pending: pendingView,
        })
        emit({
          type: 'session-changed',
          sessionRevision: currentRevision(),
          session: buildSessionSnapshot(),
        })
        return uiOk<AccountResetPasswordResult>({
          status: 'needs-two-factor',
          expiresAt: pendingView.expiresAt,
          customerMessage: pendingView.customerMessage,
        })
      }

      const applyInjected = consumeInjectedFailure('resetPasswordApplyNewPassword')
      if (applyInjected && !applyInjected.ok) {
        if (applyInjected.error.code === 'PASSWORD_CHANGE_UNCONFIRMED') {
          matched.sessionExpired = true
          pendingTwoFactor = null
          pendingResetTemporaryCredential = null
          expiredNotice = {
            expiredUserId: matched.userId,
            identifierHint: matched.email,
            reason: 'passwordChanged',
            customerMessage: '已验证重置并尝试设置新密码，但没有确认新密码是否生效；请尝试使用新密码登录或重新找回。',
          }
          commitTransition({ nextLease: null, forceUnauthenticatedScenario: true })
          const session = buildSessionSnapshot()
          emit({ type: 'session-expired', sessionRevision: session.sessionRevision, notice: expiredNotice })
          emit({ type: 'session-changed', sessionRevision: session.sessionRevision, session })
          emit({ type: 'saved-accounts-changed', sessionRevision: session.sessionRevision, items: buildSavedEntries() })
          return uiOk<AccountResetPasswordResult>({
            status: 'newPasswordApplyFailed',
            activeCredentialKind: 'unknown',
            authenticated: false,
            session,
            canRetryApplyNewPassword: false,
            customerMessage: expiredNotice.customerMessage,
          })
        }
        if (applyInjected.error.code === 'SESSION_EXPIRED') {
          matched.sessionExpired = true
          pendingTwoFactor = null
          pendingResetTemporaryCredential = null
          expiredNotice = {
            expiredUserId: matched.userId,
            identifierHint: matched.email,
            reason: 'sessionExpired',
            customerMessage: '临时登录已结束且新密码未能设上，当前仍以临时密码有效，请重新找回。',
          }
          commitTransition({ nextLease: null, forceUnauthenticatedScenario: true })
          const session = buildSessionSnapshot()
          emit({ type: 'session-expired', sessionRevision: session.sessionRevision, notice: expiredNotice })
          emit({ type: 'session-changed', sessionRevision: session.sessionRevision, session })
          emit({ type: 'saved-accounts-changed', sessionRevision: session.sessionRevision, items: buildSavedEntries() })
          return uiOk<AccountResetPasswordResult>({
            status: 'newPasswordApplyFailed',
            activeCredentialKind: 'temporary',
            authenticated: false,
            session,
            canRetryApplyNewPassword: false,
            customerMessage: expiredNotice.customerMessage,
          })
        }

        // 临时登录仍在线且服务端明确拒绝改密：保持登录，并在内存中保留临时登录密码以供后续补完改密
        expiredNotice = null
        pendingTwoFactor = null
        matched.sessionExpired = false
        ensureDevicesForAccount(matched)
        const nextRev = currentRevision() + 1
        commitTransition({
          nextLease: { siteId: matched.siteId, userId: matched.userId, sessionRevision: nextRev },
          forceAuthenticatedScenario: true,
        })
        pendingResetTemporaryCredential = {
          siteId: matched.siteId,
          userId: matched.userId,
          credentialValue: tempCredential,
        }
        const session = buildSessionSnapshot()
        emit({ type: 'session-changed', sessionRevision: session.sessionRevision, session })
        emit({ type: 'saved-accounts-changed', sessionRevision: session.sessionRevision, items: buildSavedEntries() })
        return uiOk<AccountResetPasswordResult>({
          status: 'newPasswordApplyFailed',
          activeCredentialKind: 'temporary',
          authenticated: true,
          session,
          canRetryApplyNewPassword: true,
          customerMessage: '已通过重置验证并登录，但改设新密码失败；当前仍保持临时登录状态，请直接重新提交新密码。',
        })
      }

      matched.credentialValue = input.newLoginPassword
      matched.sessionExpired = false
      matched.updatedAt = nowIso()
      expiredNotice = null
      pendingTwoFactor = null
      pendingResetTemporaryCredential = null
      ensureDevicesForAccount(matched)

      if (caps.supportsRememberLogin && input.rememberLogin === true) {
        rememberedBySite.set(targetSite, { identifier: matched.email, credentialValue: input.newLoginPassword })
      }

      const nextRev = currentRevision() + 1
      commitTransition({
        nextLease: { siteId: matched.siteId, userId: matched.userId, sessionRevision: nextRev },
        forceAuthenticatedScenario: true,
      })
      const session = buildSessionSnapshot()
      emit({
        type: 'session-changed',
        sessionRevision: session.sessionRevision,
        session,
      })
      emit({
        type: 'saved-accounts-changed',
        sessionRevision: session.sessionRevision,
        items: buildSavedEntries(),
      })

      return uiOk<AccountResetPasswordResult>({
        status: 'signed-in',
        session,
        customerMessage: '密码已重置并自动登录成功。',
      })
    },

    async listSavedAccounts() {
      const startRev = currentRevision()
      await waitGate('listSavedAccounts')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('listSavedAccounts')
      if (injected) return injected
      return uiOk(buildSavedEntries())
    },

    async switchSavedAccount(input: AccountSwitchSavedInput) {
      if (!input || typeof input.savedAccountId !== 'string' || !input.savedAccountId.trim()) {
        return uiErr('INVALID_INPUT', '请选择要切换的已保存账号。')
      }
      const savedId = input.savedAccountId.trim()
      const startRev = currentRevision()
      const targetSite = reader.getSiteId()
      await waitGate('switchSavedAccount')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('switchSavedAccount')
      if (injected) return injected

      const target = recordsBySavedId.get(savedId)
      if (!target || target.siteId !== targetSite) {
        return uiErr('SAVED_ACCOUNT_NOT_FOUND', '该已保存账号记录不存在，请重新登录。')
      }
      if (target.sessionExpired) {
        return uiErr('SAVED_ACCOUNT_EXPIRED', '该已保存账号的登录已失效，当前账号未变化，请重新登录该账号。', {
          actionHint: 'sign-in',
        })
      }

      pendingTwoFactor = null
      pendingResetTemporaryCredential = null
      expiredNotice = null
      target.updatedAt = nowIso()
      const nextRev = currentRevision() + 1
      const nextLease: UiAccountLease = {
        siteId: target.siteId,
        userId: target.userId,
        sessionRevision: nextRev,
      }
      commitTransition({ nextLease, forceAuthenticatedScenario: true })
      const session = buildSessionSnapshot()
      emit({
        type: 'session-changed',
        sessionRevision: session.sessionRevision,
        session,
      })
      emit({
        type: 'saved-accounts-changed',
        sessionRevision: session.sessionRevision,
        items: buildSavedEntries(),
      })
      return uiOk(session)
    },

    async removeSavedAccount(input: AccountRemoveSavedInput) {
      if (!input || typeof input.savedAccountId !== 'string' || !input.savedAccountId.trim()) {
        return uiErr('INVALID_INPUT', '缺少需要移除的账号编号。')
      }
      const savedId = input.savedAccountId.trim()
      const startRev = currentRevision()
      const targetSite = reader.getSiteId()
      await waitGate('removeSavedAccount')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('removeSavedAccount')
      if (injected) return injected

      const target = recordsBySavedId.get(savedId)
      if (!target || target.siteId !== targetSite) {
        return uiErr('SAVED_ACCOUNT_NOT_FOUND', '未找到对应的已保存账号记录。')
      }
      const lease = reader.getLease()
      if (lease && lease.siteId === target.siteId && lease.userId === target.userId) {
        return uiErr('ACTIVE_ACCOUNT_CANNOT_REMOVE', '请先退出当前正在使用的账号，再移除本机记录。')
      }

      recordsBySavedId.delete(savedId)
      emit({
        type: 'saved-accounts-changed',
        sessionRevision: currentRevision(),
        items: buildSavedEntries(),
      })
      return uiOk({ removed: true })
    },

    async logout() {
      const lease = reader.getLease()
      if (!lease) {
        return uiErr('UNAUTHENTICATED', '当前未登录任何账号。')
      }
      const startRev = currentRevision()
      await waitGate('logout')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('logout')
      if (injected) return injected

      pendingTwoFactor = null
      pendingResetTemporaryCredential = null
      expiredNotice = null
      commitTransition({ nextLease: null, forceUnauthenticatedScenario: true })
      const session = buildSessionSnapshot()
      emit({
        type: 'session-changed',
        sessionRevision: session.sessionRevision,
        session,
      })
      return uiOk<AccountLogoutResult>({
        loggedOut: true,
        sessionRevision: session.sessionRevision,
      })
    },

    async getProfile() {
      const startRev = currentRevision()
      await waitGate('getProfile')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('getProfile')
      if (injected) return injected

      const lease = reader.getLease()
      if (!lease) {
        return uiErr('UNAUTHENTICATED', '请先登录后再查看账号资料。', { actionHint: 'sign-in' })
      }
      const record = ensureRecordForLease(lease)
      return uiOk(toProfileSnapshot(record))
    },

    async updateDisplayName(input: AccountUpdateDisplayNameInput) {
      if (!input || typeof input.displayName !== 'string') {
        return uiErr('INVALID_INPUT', '请填写有效的新名称。')
      }
      const nextName = input.displayName.trim()
      if (!nextName || nextName.length > 32 || UNSAFE_TEXT_RE.test(nextName) || SENSITIVE_DISPLAY_PREFIX_RE.test(nextName)) {
        return uiErr('INVALID_INPUT', '名称需为 1 到 32 个正常字符，且不可包含敏感密钥或登录信息片段。')
      }
      const startRev = currentRevision()
      await waitGate('updateDisplayName')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('updateDisplayName')
      if (injected) return injected

      const lease = reader.getLease()
      if (!lease) {
        return uiErr('UNAUTHENTICATED', '请先登录后再修改名称。', { actionHint: 'sign-in' })
      }
      if (!activeCapabilities(lease.siteId).supportsDisplayNameUpdate) {
        return uiErr('UNSUPPORTED', '当前账号服务暂不支持修改显示名称。')
      }

      const record = ensureRecordForLease(lease)
      record.displayName = nextName
      record.updatedAt = nowIso()

      const profile = toProfileSnapshot(record)
      const session = buildSessionSnapshot()
      emit({
        type: 'profile-changed',
        sessionRevision: session.sessionRevision,
        profile,
      })
      emit({
        type: 'session-changed',
        sessionRevision: session.sessionRevision,
        session,
      })
      emit({
        type: 'saved-accounts-changed',
        sessionRevision: session.sessionRevision,
        items: buildSavedEntries(),
      })
      return uiOk(profile)
    },

    async changePassword(input: AccountChangePasswordInput) {
      if (!input || typeof input.newPassword !== 'string') {
        return uiErr('INVALID_INPUT', '请输入当前密码与新密码。')
      }
      if (!input.useResetTemporaryCredential && typeof input.currentPassword !== 'string') {
        return uiErr('INVALID_INPUT', '请输入当前密码与新密码。')
      }

      const startRev = currentRevision()
      await waitGate('changePassword')
      if (currentRevision() !== startRev) return switchedErr()

      const lease = reader.getLease()
      if (!lease) {
        nextFailureMethod = null
        return uiErr('UNAUTHENTICATED', '请先登录后再修改密码。', { actionHint: 'sign-in' })
      }
      const caps = activeCapabilities(lease.siteId)
      if (!caps.supportsChangePassword) {
        nextFailureMethod = null
        return uiErr('UNSUPPORTED', '当前账号服务不支持在客户端内修改密码。')
      }

      let currentToVerify: string | null = null
      if (input.useResetTemporaryCredential) {
        if (
          !pendingResetTemporaryCredential ||
          pendingResetTemporaryCredential.siteId !== lease.siteId ||
          pendingResetTemporaryCredential.userId !== lease.userId
        ) {
          nextFailureMethod = null
          return uiErr('INVALID_INPUT', '当前没有待补完改密的临时重置状态，请填写当前密码或重新找回。')
        }
        currentToVerify = pendingResetTemporaryCredential.credentialValue
      } else {
        currentToVerify = input.currentPassword ?? ''
        if (!currentToVerify || currentToVerify.length > 256) {
          nextFailureMethod = null
          return uiErr('INVALID_INPUT', '当前密码格式不正确。')
        }
      }

      if (
        input.newPassword.length < caps.passwordMinLength ||
        input.newPassword.length > caps.passwordMaxLength ||
        UNSAFE_TEXT_RE.test(input.newPassword) ||
        currentToVerify === input.newPassword
      ) {
        nextFailureMethod = null
        return uiErr(
          'INVALID_INPUT',
          `新密码长度需为 ${caps.passwordMinLength} 到 ${caps.passwordMaxLength} 位且不能与当前密码相同。`,
        )
      }

      const record = ensureRecordForLease(lease)
      if (record.credentialValue !== currentToVerify) {
        nextFailureMethod = null
        return uiErr('INVALID_CREDENTIALS', '当前密码填写有误，请核对后再试。')
      }

      const injected = consumeInjectedFailure('changePassword')
      if (injected) {
        if (!injected.ok && injected.error.code === 'PASSWORD_CHANGE_UNCONFIRMED') {
          record.sessionExpired = true
          record.updatedAt = nowIso()
          updateRememberedForRecord(lease.siteId, record, null)
          pendingResetTemporaryCredential = null
          expiredNotice = {
            expiredUserId: record.userId,
            identifierHint: record.email,
            reason: 'passwordChanged',
            customerMessage: injected.error.customerMessage,
          }
          pendingTwoFactor = null
          commitTransition({ nextLease: null, forceUnauthenticatedScenario: true })
          const session = buildSessionSnapshot()
          emit({
            type: 'session-expired',
            sessionRevision: session.sessionRevision,
            notice: expiredNotice,
          })
          emit({
            type: 'session-changed',
            sessionRevision: session.sessionRevision,
            session,
          })
          emit({
            type: 'saved-accounts-changed',
            sessionRevision: session.sessionRevision,
            items: buildSavedEntries(),
          })
        }
        return injected
      }

      const hadPendingNewPasswordSetup = Boolean(
        pendingResetTemporaryCredential &&
        pendingResetTemporaryCredential.siteId === lease.siteId &&
        pendingResetTemporaryCredential.userId === lease.userId,
      )
      record.credentialValue = input.newPassword
      record.updatedAt = nowIso()
      pendingResetTemporaryCredential = null
      pendingTwoFactor = null
      updateRememberedForRecord(lease.siteId, record, input.newPassword)

      // 星芒账号确认改密成功保持登录且 sessionRevision 不变；历史账号成功则退出登录并递增 sessionRevision
      if (caps.accountKind === 'xingmang') {
        record.sessionExpired = false
        if (hadPendingNewPasswordSetup) {
          const session = buildSessionSnapshot()
          emit({
            type: 'session-changed',
            sessionRevision: session.sessionRevision,
            session,
          })
        }
        emit({
          type: 'saved-accounts-changed',
          sessionRevision: currentRevision(),
          items: buildSavedEntries(),
        })
        return uiOk<AccountChangePasswordResult>({
          changed: true,
          requiresRelogin: false,
          sessionRevision: currentRevision(),
          customerMessage: '密码已更新，当前登录状态保持有效。',
        })
      }

      record.sessionExpired = true
      expiredNotice = {
        expiredUserId: record.userId,
        identifierHint: record.email,
        reason: 'passwordChanged',
        customerMessage: '密码修改成功，当前登录已失效，请使用新密码重新登录。',
      }

      commitTransition({ nextLease: null, forceUnauthenticatedScenario: true })
      const session = buildSessionSnapshot()
      emit({
        type: 'session-expired',
        sessionRevision: session.sessionRevision,
        notice: expiredNotice,
      })
      emit({
        type: 'session-changed',
        sessionRevision: session.sessionRevision,
        session,
      })
      emit({
        type: 'saved-accounts-changed',
        sessionRevision: session.sessionRevision,
        items: buildSavedEntries(),
      })

      return uiOk<AccountChangePasswordResult>({
        changed: true,
        requiresRelogin: true,
        sessionRevision: session.sessionRevision,
        customerMessage: '密码已更新，请使用新密码重新登录。',
      })
    },

    async listLoginDevices() {
      const startRev = currentRevision()
      await waitGate('listLoginDevices')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('listLoginDevices')
      if (injected) return injected

      const lease = reader.getLease()
      if (!lease) {
        return uiErr('UNAUTHENTICATED', '请先登录后再查看登录设备。', { actionHint: 'sign-in' })
      }
      if (!activeCapabilities(lease.siteId).supportsLoginDevices) {
        return uiErr('UNSUPPORTED', '当前账号服务不支持查看登录设备列表。')
      }
      const record = ensureRecordForLease(lease)
      const list = ensureDevicesForAccount(record).map((item) => ({ ...item }))
      return uiOk(list)
    },

    async revokeLoginDevice(input: AccountRevokeLoginDeviceInput) {
      if (!input || typeof input.deviceSessionId !== 'string' || !input.deviceSessionId.trim()) {
        return uiErr('INVALID_INPUT', '请指定要下线的登录设备编号。')
      }
      const targetDeviceId = input.deviceSessionId.trim()
      const startRev = currentRevision()
      await waitGate('revokeLoginDevice')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('revokeLoginDevice')
      if (injected) return injected

      const lease = reader.getLease()
      if (!lease) {
        return uiErr('UNAUTHENTICATED', '请先登录后再管理登录设备。', { actionHint: 'sign-in' })
      }
      if (!activeCapabilities(lease.siteId).supportsLoginDevices) {
        return uiErr('UNSUPPORTED', '当前账号服务不支持下线登录设备。')
      }
      const record = ensureRecordForLease(lease)
      const list = ensureDevicesForAccount(record)
      const idx = list.findIndex((item) => item.deviceSessionId === targetDeviceId)
      if (idx < 0) {
        return uiErr('LOGIN_DEVICE_NOT_FOUND', '未找到对应的登录设备会话或该设备已下线。')
      }
      const removed = list[idx]!
      list.splice(idx, 1)

      if (removed.current) {
        record.sessionExpired = true
        record.updatedAt = nowIso()
        pendingTwoFactor = null
        pendingResetTemporaryCredential = null
        expiredNotice = {
          expiredUserId: record.userId,
          identifierHint: record.email,
          reason: 'sessionRevoked',
          customerMessage: '当前设备登录已被移除，请重新输入密码登录。',
        }
        commitTransition({ nextLease: null, forceUnauthenticatedScenario: true })
        const session = buildSessionSnapshot()
        emit({ type: 'session-expired', sessionRevision: session.sessionRevision, notice: expiredNotice })
        emit({ type: 'session-changed', sessionRevision: session.sessionRevision, session })
        emit({ type: 'saved-accounts-changed', sessionRevision: session.sessionRevision, items: buildSavedEntries() })
        return uiOk<AccountRevokeLoginDeviceResult>({
          revokedDeviceSessionId: removed.deviceSessionId,
          current: true,
          sessionRevision: session.sessionRevision,
        })
      }

      return uiOk<AccountRevokeLoginDeviceResult>({
        revokedDeviceSessionId: removed.deviceSessionId,
        current: false,
        sessionRevision: currentRevision(),
      })
    },

    async revokeOtherLoginDevices() {
      const startRev = currentRevision()
      await waitGate('revokeOtherLoginDevices')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('revokeOtherLoginDevices')
      if (injected) return injected

      const lease = reader.getLease()
      if (!lease) {
        return uiErr('UNAUTHENTICATED', '请先登录后再管理登录设备。', { actionHint: 'sign-in' })
      }
      if (!activeCapabilities(lease.siteId).supportsLoginDevices) {
        return uiErr('UNSUPPORTED', '当前账号服务不支持批量下线其他登录设备。')
      }
      const record = ensureRecordForLease(lease)
      const list = ensureDevicesForAccount(record)
      const kept = list.filter((item) => item.current)
      const revokedCount = list.length - kept.length
      loginDevicesByAccount.set(`${record.siteId}:${record.userId}`, kept)
      return uiOk<AccountRevokeOtherLoginDevicesResult>({ revokedCount })
    },

    subscribe(listener): UiUnsubscribe {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  return {
    service,
    resetStateForAccountSwitch(_previousRevision) {
      pendingTwoFactor = null
      pendingResetTemporaryCredential = null
    },
    broadcastAccountReset(lease, targetRevision) {
      if (currentRevision() !== targetRevision) return
      emit({
        type: 'account-scope-reset',
        sessionRevision: targetRevision,
        lease: lease ? { ...lease } : null,
      })
      emit({
        type: 'session-changed',
        sessionRevision: targetRevision,
        session: buildSessionSnapshot(),
      })
    },
    simulateSessionExpired(reason: AccountSessionExpiredReason = 'sessionExpired') {
      const lease = reader.getLease()
      const record = lease ? ensureRecordForLease(lease) : null
      if (record) {
        record.sessionExpired = true
      }
      expiredNotice = {
        expiredUserId: record?.userId ?? null,
        identifierHint: record?.email ?? null,
        reason,
        customerMessage:
          reason === 'sessionRevoked'
            ? '当前设备登录已被移除，请重新输入密码登录。'
            : '登录已过期，请重新输入密码登录以继续使用。',
      }
      pendingTwoFactor = null
      pendingResetTemporaryCredential = null
      commitTransition({ nextLease: null, forceUnauthenticatedScenario: true })
      const session = buildSessionSnapshot()
      emit({
        type: 'session-expired',
        sessionRevision: session.sessionRevision,
        notice: expiredNotice,
      })
      emit({
        type: 'session-changed',
        sessionRevision: session.sessionRevision,
        session,
      })
      emit({
        type: 'saved-accounts-changed',
        sessionRevision: session.sessionRevision,
        items: buildSavedEntries(),
      })
    },
    setSavedAccountExpired(savedAccountId, expired) {
      const record = recordsBySavedId.get(savedAccountId)
      if (!record) return
      record.sessionExpired = expired
      record.updatedAt = nowIso()
      emit({
        type: 'saved-accounts-changed',
        sessionRevision: currentRevision(),
        items: buildSavedEntries(),
      })
    },
    setTwoFactorRequiredForIdentifier(identifier, required) {
      const normalized = identifier.trim().toLowerCase()
      if (!normalized) return
      if (required) {
        twoFactorIdentifiers.add(normalized)
      } else {
        twoFactorIdentifiers.delete(normalized)
      }
    },
    expirePendingTwoFactor() {
      if (!pendingTwoFactor) return
      pendingTwoFactor = {
        ...pendingTwoFactor,
        expiresAtMs: currentTime().getTime() - 1000,
        expiresAt: new Date(currentTime().getTime() - 1000).toISOString(),
      }
    },
    setRejectRegisteredEmailCode(reject) {
      rejectRegisteredEmailCode = reject
    },
    hasIssuedRegistrationCode(email) {
      const normalized = email.trim().toLowerCase()
      return validEmailCodes.has(`register:${reader.getSiteId()}:${normalized}`)
    },
    setCapabilitiesOverride(patch) {
      capabilitiesOverride = patch ? { ...patch } : null
    },
    setAsyncGate(gate) {
      asyncGate = gate
    },
    setNextFailure(methodName, errorCode = 'NETWORK_ERROR') {
      nextFailureMethod = methodName
      nextFailureCode = errorCode
    },
  }
}
