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
  AccountLoginInput,
  AccountLoginOutcome,
  AccountLogoutResult,
  AccountPendingTwoFactorState,
  AccountProfileSnapshot,
  AccountReauthenticateInput,
  AccountRegisterInput,
  AccountRegisterResult,
  AccountRemoveSavedInput,
  AccountResetPasswordInput,
  AccountResetPasswordResult,
  AccountSavedEntry,
  AccountSessionExpiredNotice,
  AccountSessionExpiredReason,
  AccountSessionSnapshot,
  AccountSwitchSavedInput,
  AccountTwoFactorInput,
  AccountUpdateAvatarInput,
  AccountUpdateAvatarResult,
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
  avatarVersion: string | null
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
}

const VALID_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const UNSAFE_TEXT_RE = /[\u0000-\u001f\u007f]/
const SENSITIVE_DISPLAY_PREFIX_RE = /(?:^|\b)(?:sk-|ghp_|gho_|ghu_|ghs_|AKIA|Bearer\s+)/i
const PATH_LIKE_RE = /(?:[A-Za-z]:[\\/]|[\\/]{1,2}|\.\.)/

function siteBaseCapabilities(siteId: UiSiteId, platform: UiPlatformId): AccountCapabilities {
  const xm = siteId === 'xm'
  return {
    supportsPasswordLogin: true,
    supportsVerificationCodeLogin: false,
    supportsRegistration: xm,
    requiresRegistrationEmailCode: xm,
    supportsPasswordReset: xm,
    supportsTwoFactorLogin: xm,
    supportsSavedAccountSwitch: true,
    supportsDisplayNameUpdate: true,
    supportsAvatarUpdate: false,
    supportsChangePassword: true,
    supportsPersistentSession: platform !== 'linux',
  }
}

export function createMockAccountService(reader: MockAccountStateReader): MockAccountController {
  const listeners = new Set<(event: AccountDomainEvent) => void>()
  const recordsBySavedId = new Map<string, StoredMockAccountRecord>()
  const twoFactorIdentifiers = new Set<string>(['2fa@example.com', 'twofactor'])
  const validEmailCodes = new Map<string, string>()

  let capabilitiesOverride: Partial<AccountCapabilities> | null = null
  let pendingTwoFactor: PendingTwoFactorChallenge | null = null
  let expiredNotice: AccountSessionExpiredNotice | null = null
  let asyncGate: AccountMockGateHook | null = null
  let nextFailureMethod: string | null = null
  let nextFailureCode: AccountErrorCode = 'NETWORK_ERROR'
  let nextUserSeq = 30001
  let avatarSeq = 0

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
        avatarVersion: null,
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
        avatarVersion: null,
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
        avatarVersion: null,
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
        avatarVersion: null,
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
        avatarVersion: null,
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
      avatarVersion: null,
      credentialValue: 'Pass1234!',
      sessionExpired: false,
      updatedAt: nowIso(),
    }
    recordsBySavedId.set(created.savedAccountId, created)
    return created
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
    const caps = activeCapabilities(record.siteId)
    return {
      userId: record.userId,
      username: record.username,
      displayName: record.displayName,
      email: record.email,
      group: record.group,
      avatarSupported: caps.supportsAvatarUpdate,
      avatarVersion: record.avatarVersion,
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
        '修改密码请求已发出，但未收到服务明确回执；如果原密码无法登录，请用新密码重新登录。',
        { retryable: false, actionHint: 'sign-in' },
      )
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
      if (!input || typeof input.identifier !== 'string' || typeof input.loginPassword !== 'string') {
        return uiErr('INVALID_INPUT', '请填写完整的账号与密码。')
      }
      const identifier = input.identifier.trim()
      if (!identifier || !input.loginPassword || UNSAFE_TEXT_RE.test(identifier)) {
        return uiErr('INVALID_INPUT', '请输入有效的账号或邮箱以及密码。')
      }
      const startRev = currentRevision()
      const targetSite = reader.getSiteId()
      await waitGate('login')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('login')
      if (injected) return injected

      const record = findRecordByIdentifier(targetSite, identifier)
      if (!record || record.credentialValue !== input.loginPassword) {
        return uiErr('INVALID_CREDENTIALS', '账号或密码不正确，请核对后重试。', { actionHint: 'sign-in' })
      }

      const caps = activeCapabilities(targetSite)
      if (caps.supportsTwoFactorLogin && twoFactorIdentifiers.has(identifier.toLowerCase())) {
        const expiresMs = currentTime().getTime() + 5 * 60_000
        pendingTwoFactor = {
          savedAccountId: record.savedAccountId,
          siteId: record.siteId,
          userId: record.userId,
          identifierHint: record.email,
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

      pendingTwoFactor = null
      expiredNotice = null
      record.sessionExpired = false
      record.updatedAt = nowIso()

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

      const target = recordsBySavedId.get(pendingTwoFactor.savedAccountId)
      pendingTwoFactor = null
      if (!target) {
        return uiErr('SERVER_ERROR', '账号状态已变化，请重新登录。')
      }

      expiredNotice = null
      target.sessionExpired = false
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

    async reauthenticate(input: AccountReauthenticateInput) {
      if (!input || typeof input.loginPassword !== 'string' || !input.loginPassword) {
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

      target.sessionExpired = false
      target.updatedAt = nowIso()
      expiredNotice = null
      pendingTwoFactor = null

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
      if (findRecordByEmail(targetSite, email)) {
        return uiErr('ACCOUNT_ALREADY_EXISTS', '该邮箱已注册账号，请直接登录或找回密码。')
      }
      validEmailCodes.set(`register:${targetSite}:${email}`, '654321')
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
      if (input.registerPassword.length < 8 || UNSAFE_TEXT_RE.test(input.registerPassword)) {
        return uiErr('INVALID_INPUT', '密码长度至少需要 8 位。')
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
      recordsBySavedId.set(savedId, {
        savedAccountId: savedId,
        siteId: targetSite,
        userId,
        username,
        displayName: username,
        email,
        group: 'default',
        avatarVersion: null,
        credentialValue: input.registerPassword,
        sessionExpired: false,
        updatedAt: nowIso(),
      })

      return uiOk<AccountRegisterResult>({
        registered: true,
        customerMessage: '注册成功，请使用刚创建的账号登录。',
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
      validEmailCodes.set(`reset:${targetSite}:${email}`, '888666')
      return uiOk<AccountCodeSentResult>({
        sent: true,
        cooldownSeconds: 60,
        customerMessage: '找回密码验证信息已发送至你的邮箱，请在收到后完成校验。',
      })
    },

    async resetPassword(input: AccountResetPasswordInput) {
      if (
        !input ||
        typeof input.email !== 'string' ||
        typeof input.verificationCode !== 'string' ||
        !VALID_EMAIL_RE.test(input.email.trim()) ||
        !input.verificationCode.trim()
      ) {
        return uiErr('INVALID_INPUT', '请填写绑定邮箱以及收到的校验码。')
      }
      const startRev = currentRevision()
      const targetSite = reader.getSiteId()
      await waitGate('resetPassword')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('resetPassword')
      if (injected) return injected

      if (!activeCapabilities(targetSite).supportsPasswordReset) {
        return uiErr('PASSWORD_RESET_UNSUPPORTED', '当前账号服务暂不支持在客户端内重置密码。')
      }
      const email = input.email.trim().toLowerCase()
      const code = input.verificationCode.trim()
      const matched = findRecordByEmail(targetSite, email)
      const expected = validEmailCodes.get(`reset:${targetSite}:${email}`) ?? '888666'
      if (!matched || code !== expected) {
        return uiErr('EMAIL_CODE_INVALID', '校验码无效或已过期，请重新发送后再试。')
      }
      validEmailCodes.delete(`reset:${targetSite}:${email}`)
      matched.credentialValue = `Reset#${currentTime().getTime()}!aA1`
      matched.sessionExpired = true
      matched.updatedAt = nowIso()

      const currentLease = reader.getLease()
      if (currentLease && currentLease.siteId === matched.siteId && currentLease.userId === matched.userId) {
        expiredNotice = {
          expiredUserId: matched.userId,
          identifierHint: matched.email,
          reason: 'passwordChanged',
          customerMessage: '当前账号密码已通过邮箱重置，原登录状态已失效，请使用新密码重新登录。',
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
      } else {
        emit({
          type: 'saved-accounts-changed',
          sessionRevision: currentRevision(),
          items: buildSavedEntries(),
        })
      }

      return uiOk<AccountResetPasswordResult>({
        reset: true,
        requiresRelogin: true,
        customerMessage: '密码已按服务端流程完成重置，请通过安全指引获取新凭据并重新登录（客户端不回显明文密码）。',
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
        return uiErr('INVALID_INPUT', '名称需为 1 到 32 个正常字符，且不可包含敏感凭据片段。')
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

    async updateAvatar(input: AccountUpdateAvatarInput) {
      if (!input || typeof input !== 'object') {
        return uiErr('INVALID_INPUT', '头像参数格式不正确。')
      }
      if (input.assetRef !== undefined) {
        if (typeof input.assetRef !== 'string' || !input.assetRef.trim() || PATH_LIKE_RE.test(input.assetRef)) {
          return uiErr('INVALID_INPUT', '头像资源引用格式无效，只允许传入不透明素材编号。')
        }
      }
      const startRev = currentRevision()
      await waitGate('updateAvatar')
      if (currentRevision() !== startRev) return switchedErr()
      const injected = consumeInjectedFailure('updateAvatar')
      if (injected) return injected

      const lease = reader.getLease()
      if (!lease) {
        return uiErr('UNAUTHENTICATED', '请先登录后再修改头像。', { actionHint: 'sign-in' })
      }
      if (!activeCapabilities(lease.siteId).supportsAvatarUpdate) {
        return uiErr('UNSUPPORTED', '当前账号服务暂不支持在客户端修改头像。')
      }

      if (!input.clear && !input.assetRef?.trim()) {
        return uiErr('INVALID_INPUT', '请选择要使用的头像素材或清除现有头像。')
      }

      const record = ensureRecordForLease(lease)
      avatarSeq += 1
      record.avatarVersion = input.clear ? null : `avatar-v${avatarSeq}`
      record.updatedAt = nowIso()

      const profile = toProfileSnapshot(record)
      emit({
        type: 'profile-changed',
        sessionRevision: currentRevision(),
        profile,
      })
      return uiOk<AccountUpdateAvatarResult>({
        updated: true,
        avatarVersion: record.avatarVersion,
        customerMessage: input.clear ? '已恢复默认头像。' : '头像已更新。',
      })
    },

    async changePassword(input: AccountChangePasswordInput) {
      if (!input || typeof input.currentPassword !== 'string' || typeof input.newPassword !== 'string') {
        return uiErr('INVALID_INPUT', '请输入当前密码与新密码。')
      }
      if (
        !input.currentPassword ||
        input.newPassword.length < 8 ||
        UNSAFE_TEXT_RE.test(input.newPassword) ||
        input.currentPassword === input.newPassword
      ) {
        return uiErr('INVALID_INPUT', '新密码长度至少 8 位且不能与当前密码相同。')
      }

      const startRev = currentRevision()
      await waitGate('changePassword')
      if (currentRevision() !== startRev) return switchedErr()

      const lease = reader.getLease()
      if (!lease) {
        nextFailureMethod = null
        return uiErr('UNAUTHENTICATED', '请先登录后再修改密码。', { actionHint: 'sign-in' })
      }
      if (!activeCapabilities(lease.siteId).supportsChangePassword) {
        nextFailureMethod = null
        return uiErr('UNSUPPORTED', '当前账号服务不支持在客户端内修改密码。')
      }

      const record = ensureRecordForLease(lease)
      if (record.credentialValue !== input.currentPassword) {
        nextFailureMethod = null
        return uiErr('INVALID_CREDENTIALS', '当前密码填写有误，请核对后再试。')
      }

      const injected = consumeInjectedFailure('changePassword')
      if (injected) {
        if (!injected.ok && injected.error.code === 'PASSWORD_CHANGE_UNCONFIRMED') {
          record.sessionExpired = true
          record.updatedAt = nowIso()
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

      record.credentialValue = input.newPassword
      record.sessionExpired = true
      record.updatedAt = nowIso()
      expiredNotice = {
        expiredUserId: record.userId,
        identifierHint: record.email,
        reason: 'passwordChanged',
        customerMessage: '密码修改成功，当前登录已失效，请使用新密码重新登录。',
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

      return uiOk<AccountChangePasswordResult>({
        changed: true,
        requiresRelogin: true,
        sessionRevision: session.sessionRevision,
        customerMessage: '密码已更新，请使用新密码重新登录。',
      })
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
