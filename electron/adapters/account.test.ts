import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AccountDomainEvent,
  AccountDomainService,
} from '../../xingmang/core/account-contract'
import {
  NewApiAuthenticationError,
  NewApiLoginRejectedError,
  NewApiNetworkError,
  NewApiSessionChangedError,
  NewApiTwoFactorExpiredError,
  NewApiTwoFactorRequiredError,
  loginIssuanceLimitMessage,
  loginRateLimitedMessage,
  loginSessionLimitMessage,
  twoFactorInvalidCodeMessage,
  twoFactorRateLimitedMessage,
  twoFactorUnsupportedMessage,
  type NewApiAccountProfile,
  type NewApiAccountStatus,
  type NewApiLoginInput,
} from '../new-api-client'
import { accountRealms, RealmAccountError, type AccountRealmId, type RealmAccountOwner } from '../realm-account'
import type { RealmAccountService, RealmAccountSiteId } from '../realm-account-service'
import type { RealmLoginHintSummary } from '../realm-account-vault'
import type { SavedAccountSummary } from '../saved-accounts'
import { createAccountAdapter, type AccountRealmPort } from './account'

interface FixtureState {
  siteId: RealmAccountSiteId
  revision: number
  authenticated: boolean
  busy: boolean
  sessionOnly: boolean
  rememberSupported: boolean
  account: NewApiAccountProfile | null
  restoringAccount: { siteId: RealmAccountSiteId; userId: number } | null
  stalledAccount: { siteId: RealmAccountSiteId; userId: number } | null
  startupRestoring: { siteId: RealmAccountSiteId; userId: number } | null
  stateRestoring: { account: { siteId: RealmAccountSiteId; userId: number }; retrying: boolean } | null
  nowMs: number
  xmStatus: NewApiAccountStatus
  savedAccounts: SavedAccountSummary[]
  hints: Map<string, RealmAccountOwner>
  latestHint: RealmLoginHintSummary | null
  remembered: Record<RealmAccountSiteId, { identifier: string; password: string } | null>
}

function createStatus(overrides: Partial<NewApiAccountStatus> = {}): NewApiAccountStatus {
  return {
    systemName: '星芒AI',
    version: '1.0.0',
    setupComplete: true,
    quotaPerUnit: 500_000,
    quotaDisplayType: 'USD',
    usdExchangeRate: 7,
    registerEnabled: true,
    passwordRegisterEnabled: true,
    emailVerificationEnabled: true,
    turnstileCheckEnabled: false,
    ...overrides,
  }
}

function createAccountFixture(initialSite: RealmAccountSiteId = 'solov') {
  const state: FixtureState = {
    siteId: initialSite,
    revision: 4,
    authenticated: false,
    busy: false,
    sessionOnly: false,
    rememberSupported: true,
    account: null,
    restoringAccount: null,
    stalledAccount: null,
    startupRestoring: null,
    stateRestoring: null,
    nowMs: Date.parse('2026-12-26T09:00:00.000Z'),
    xmStatus: createStatus(),
    savedAccounts: [],
    hints: new Map(),
    latestHint: null,
    remembered: { solov: null, 'solov-api': null },
  }

  let onAdapterChanged: (() => void) | null = null

  const getStatus = vi.fn(async () => state.xmStatus)
  const makeCapabilities = (siteId: RealmAccountSiteId) => ({
    supportsRegistration: siteId === 'solov',
    supportsPasswordReset: siteId === 'solov',
    supportsProfileUpdate: true,
    supportsSessionManagement: siteId === 'solov',
    supportsAccountSession: true,
  })

  const realmAccounts = {
    getSiteId: () => state.siteId,
    assertReady: () => {
      if (state.busy) throw new RealmAccountError('BUSY')
    },
    getPublicClient: vi.fn((siteId: RealmAccountSiteId) => ({
      capabilities: makeCapabilities(siteId),
      getStatus,
    })),
    login: vi.fn(async (input: NewApiLoginInput & { siteId?: RealmAccountSiteId }) => {
      const targetSite = input.siteId ?? state.siteId
      state.siteId = targetSite
      state.authenticated = true
      state.account = {
        userId: 101,
        username: 'sensitive-user',
        group: 'vip',
        role: 100,
        quota: 999_999,
        usedQuota: 12_345,
      }
      state.revision += 1
      onAdapterChanged?.()
      return { account: state.account, accessExpiresAt: null }
    }),
    completeTwoFactorLogin: vi.fn(async (_code: string) => {
      state.authenticated = true
      state.account = {
        userId: 101,
        username: 'two-factor-user',
        group: null,
        role: 10,
        quota: 500_000,
        usedQuota: 0,
      }
      state.revision += 1
      onAdapterChanged?.()
      return { account: state.account, accessExpiresAt: null }
    }),
    logout: vi.fn(async () => {
      state.authenticated = false
      state.account = null
      state.stalledAccount = null
      state.revision += 1
      onAdapterChanged?.()
    }),
    listSavedAccounts: vi.fn(async () => state.savedAccounts),
    restoringAccount: () => state.restoringAccount,
    stalledAccount: () => state.stalledAccount,
    latestLoginHint: vi.fn(async () => state.latestHint),
    loginHintOwner: vi.fn(async (identifier: string) => state.hints.get(identifier.trim().toLowerCase()) ?? null),
    client: {
      getActiveSiteId: () => state.siteId,
      getSessionRevision: () => state.revision,
      getStatus,
      get capabilities() {
        return makeCapabilities(state.siteId)
      },
      getSessionState: () => ({
        authenticated: state.authenticated,
        account: state.account,
        ...(state.sessionOnly ? { sessionOnly: true as const } : {}),
        ...(state.stateRestoring ? { restoring: state.stateRestoring } : {}),
      }),
    },
  }

  const storeCalls = {
    read: vi.fn(),
    save: vi.fn(),
    clear: vi.fn(),
  }

  const credentialsStore = (siteId: RealmAccountSiteId) => ({
    read: async () => {
      storeCalls.read(siteId)
      const entry = state.remembered[siteId]
      return entry ? { version: 1 as const, ...entry } : null
    },
    save: async (identifier: string, password: string) => {
      storeCalls.save(siteId, identifier, password)
      state.remembered[siteId] = { identifier, password }
    },
    clear: async () => {
      storeCalls.clear(siteId)
      state.remembered[siteId] = null
    },
  })

  const onCredentialCommitted = vi.fn()
  const adapter = createAccountAdapter({
    realmAccounts,
    credentialsStore,
    supportsRememberLogin: () => !state.sessionOnly && state.rememberSupported,
    startupRestoring: () => state.startupRestoring,
    now: () => state.nowMs,
    onCredentialCommitted,
  })
  onAdapterChanged = () => adapter.onSessionChanged()

  // 编译器静态钉住：真实 RealmAccountService 兼容窄端口，且适配器输出满足 AccountDomainService 全量契约。
  const _assertRealServiceAssignable: (service: RealmAccountService) => AccountRealmPort = service => service
  void _assertRealServiceAssignable
  const service: AccountDomainService = adapter.service
  const events: AccountDomainEvent[] = []
  const unsubscribe = service.subscribe(event => events.push(event))

  return { state, realmAccounts, storeCalls, onCredentialCommitted, adapter, service, events, unsubscribe, getStatus }
}

function savedForSite(siteId: RealmAccountSiteId, id: string, userId: number, username: string): SavedAccountSummary {
  const realmId: AccountRealmId = siteId === 'solov-api' ? 'api-account' : 'xm-account'
  return { id, origin: accountRealms[realmId].origin, userId, username, updatedAt: '2026-12-26T00:00:00.000Z' }
}

describe('M1-03b part1 main-process account adapter', () => {
  const adaptersToDispose: Array<() => void> = []
  afterEach(() => {
    while (adaptersToDispose.length) adaptersToDispose.pop()?.()
  })

  it('reports site-specific capabilities dynamically for xm and respects sessionOnly degradation without ever leaking domains', async () => {
    const f = createAccountFixture('solov')
    adaptersToDispose.push(() => f.adapter.dispose())

    f.state.xmStatus = createStatus({ passwordRegisterEnabled: false, emailVerificationEnabled: false })
    const xmCaps = await f.service.getCapabilities()
    expect(xmCaps).toEqual({
      ok: true,
      data: {
        capabilities: {
          accountKind: 'xingmang',
          supportsPasswordLogin: true,
          supportsVerificationCodeLogin: false,
          supportsRegistration: false,
          requiresRegistrationEmailCode: false,
          supportsPasswordReset: true,
          supportsTwoFactorLogin: true,
          supportsSavedAccountSwitch: true,
          supportsDisplayNameUpdate: true,
          supportsChangePassword: true,
          supportsPersistentSession: true,
          supportsRememberLogin: true,
          supportsLoginDevices: true,
          passwordMinLength: 8,
          passwordMaxLength: 20,
        },
        refreshedAt: '2026-12-26T09:00:00.000Z',
      },
    })

    f.state.siteId = 'solov-api'
    f.state.sessionOnly = true
    const apiCaps = await f.service.getCapabilities()
    expect(apiCaps).toMatchObject({
      ok: true,
      data: {
        capabilities: {
          accountKind: 'legacy',
          supportsVerificationCodeLogin: false,
          supportsRegistration: false,
          requiresRegistrationEmailCode: false,
          supportsPasswordReset: false,
          supportsTwoFactorLogin: false,
          supportsPersistentSession: false,
          supportsRememberLogin: false,
          supportsLoginDevices: false,
          passwordMinLength: 6,
          passwordMaxLength: 256,
        },
      },
    })
    expect(JSON.stringify([xmCaps, apiCaps])).not.toMatch(/solov|new-api|sub2api/i)
  })

  it('converts capability query errors to structured UiResult instead of rejecting', async () => {
    const f = createAccountFixture('solov')
    adaptersToDispose.push(() => f.adapter.dispose())

    f.getStatus.mockRejectedValueOnce(new NewApiNetworkError('dns', 'sensitive-host'))
    const networkErr = await f.service.getCapabilities()
    expect(networkErr).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR', retryable: true, actionHint: 'retry' } })
    expect(JSON.stringify(networkErr)).not.toContain('sensitive')

    f.state.siteId = 'unknown' as never
    await expect(f.service.getCapabilities()).resolves.toMatchObject({ ok: false, error: { code: 'UNSUPPORTED', retryable: false } })
  })

  it('projects restoring state and strips internal profile fields (role, quota, usedQuota) from getSession', async () => {
    const f = createAccountFixture('solov')
    adaptersToDispose.push(() => f.adapter.dispose())

    f.state.startupRestoring = { siteId: 'solov', userId: 77 }
    await expect(f.service.getSession()).resolves.toMatchObject({
      ok: true,
      data: {
        authenticated: false,
        lease: null,
        account: null,
        pendingNewPasswordSetup: false,
        restoring: { userId: 77, retrying: false },
      },
    })

    f.state.startupRestoring = null
    f.state.stateRestoring = { account: { siteId: 'solov', userId: 88 }, retrying: true }
    await expect(f.service.getSession()).resolves.toMatchObject({
      ok: true,
      data: {
        authenticated: false,
        restoring: { userId: 88, retrying: true },
      },
    })

    f.state.stateRestoring = null
    f.state.authenticated = true
    f.state.account = { userId: 99, username: 'alice', group: '', role: 100, quota: 888, usedQuota: 444 }
    const authed = await f.service.getSession()
    expect(authed).toMatchObject({
      ok: true,
      data: {
        authenticated: true,
        pendingNewPasswordSetup: false,
        lease: { siteId: 'xm', userId: 99, sessionRevision: 4 },
        account: { userId: 99, username: 'alice', displayName: null, group: null },
        restoring: null,
      },
    })
    expect(JSON.stringify(authed)).not.toMatch(/role|quota|usedQuota|solov/i)
  })

  it('supports plaintext login, rememberLogin persistence, useStoredCredential without leaking passwords, and credential-store tolerance', async () => {
    const f = createAccountFixture('solov')
    adaptersToDispose.push(() => f.adapter.dispose())

    const logged = await f.service.login({
      identifier: '  user@example.test  ',
      loginPassword: 'sensitive-password',
      rememberLogin: true,
      turnstileToken: 'sensitive-turnstile',
    })
    expect(logged).toMatchObject({
      ok: true,
      data: {
        status: 'authenticated',
        session: {
          authenticated: true,
          lease: { siteId: 'xm', userId: 101, sessionRevision: 5 },
        },
      },
    })
    expect(f.storeCalls.save).toHaveBeenCalledWith('solov', 'user@example.test', 'sensitive-password')
    expect(f.onCredentialCommitted).toHaveBeenCalledWith({ siteId: 'solov', userId: 101 })
    expect(f.events.map(event => event.type)).toEqual(['account-scope-reset', 'session-changed'])
    expect(JSON.stringify([logged, f.events])).not.toMatch(/sensitive-password|sensitive-turnstile/)

    const remembered = await f.service.getRememberedLogin()
    expect(remembered).toEqual({ ok: true, data: { identifier: 'user@example.test', hasStoredCredential: true } })
    expect(JSON.stringify(remembered)).not.toContain('sensitive-password')

    await f.service.logout()
    f.events.length = 0

    // useStoredCredential 读取本地保管密码但仅向后端转发，且拒收不匹配账号或无记录情况。
    const mismatched = await f.service.login({ useStoredCredential: true, identifier: 'other@example.test' })
    expect(mismatched).toMatchObject({ ok: false, error: { code: 'INVALID_CREDENTIALS', actionHint: 'sign-in' } })

    const storedLogin = await f.service.login({ useStoredCredential: true })
    expect(storedLogin).toMatchObject({ ok: true, data: { status: 'authenticated' } })
    expect(f.realmAccounts.login).toHaveBeenLastCalledWith(
      expect.objectContaining({ username: 'user@example.test', password: 'sensitive-password', siteId: 'solov' }),
    )
    expect(JSON.stringify([storedLogin, f.events])).not.toContain('sensitive-password')

    // 取消记住密码后应清空本地凭据；若安全存储不可用则返 UNSUPPORTED。
    await expect(f.service.clearRememberedLogin()).resolves.toEqual({ ok: true, data: { cleared: true } })
    await expect(f.service.getRememberedLogin()).resolves.toEqual({ ok: true, data: { identifier: null, hasStoredCredential: false } })
    await expect(f.service.login({ useStoredCredential: true })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_CREDENTIALS' } })

    f.state.rememberSupported = false
    await expect(f.service.getRememberedLogin()).resolves.toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } })
    await expect(f.service.clearRememberedLogin()).resolves.toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } })
    await expect(f.service.login({ useStoredCredential: true })).resolves.toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } })
  })

  it('handles two-factor login challenges, retries on invalid codes, expiry cleanup, and commits rememberLogin on completion', async () => {
    const f = createAccountFixture('solov')
    adaptersToDispose.push(() => f.adapter.dispose())

    f.realmAccounts.login.mockRejectedValueOnce(new NewApiTwoFactorRequiredError('sensitive-flow-token', f.state.nowMs + 120_000))
    const challenge = await f.service.login({
      identifier: '2fa@example.test',
      loginPassword: 'sensitive-2fa-password',
      rememberLogin: true,
    })
    expect(challenge).toMatchObject({
      ok: true,
      data: { status: 'two-factor-required', expiresAt: '2026-12-26T09:02:00.000Z' },
    })
    expect(f.events.map(event => event.type)).toEqual(['two-factor-required', 'session-changed'])
    expect(f.events.at(-1)).toMatchObject({
      type: 'session-changed',
      session: {
        authenticated: false,
        pendingTwoFactor: { required: true, identifierHint: '2fa@example.test', expiresAt: '2026-12-26T09:02:00.000Z' },
      },
    })
    expect(f.state.remembered.solov).toBeNull()
    expect(JSON.stringify([challenge, f.events])).not.toMatch(/sensitive-flow-token|sensitive-2fa-password/)

    // 输错验证码应返回可重试错码且保留挑战。
    f.realmAccounts.completeTwoFactorLogin.mockRejectedValueOnce(new Error(twoFactorInvalidCodeMessage))
    const badCode = await f.service.submitTwoFactorCode({ twoFactorCode: '000000' })
    expect(badCode).toMatchObject({ ok: false, error: { code: 'TWO_FACTOR_INVALID_CODE', retryable: true, actionHint: 'retry' } })
    await expect(f.service.getSession()).resolves.toMatchObject({
      ok: true,
      data: { pendingTwoFactor: { required: true } },
    })

    // 输对后完成登录，并提交此前勾选的 rememberLogin。
    f.events.length = 0
    const completed = await f.service.submitTwoFactorCode({ twoFactorCode: ' 654321 ' })
    expect(completed).toMatchObject({
      ok: true,
      data: {
        authenticated: true,
        pendingTwoFactor: null,
      },
    })
    expect(f.state.remembered.solov).toEqual({ identifier: '2fa@example.test', password: 'sensitive-2fa-password' })
    expect(f.events.map(event => event.type)).toEqual(['account-scope-reset', 'session-changed'])
    expect(JSON.stringify([completed, f.events])).not.toMatch(/sensitive-2fa-password|654321/)

    // 本地超过 expiresAt 后自动清零待验态并返回 TWO_FACTOR_EXPIRED。
    await f.service.logout()
    f.realmAccounts.login.mockRejectedValueOnce(new NewApiTwoFactorRequiredError('sensitive-flow-2', f.state.nowMs + 5_000))
    await f.service.login({ identifier: '2fa@example.test', loginPassword: 'sensitive-2fa-password' })
    f.state.nowMs += 6_000
    await expect(f.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'TWO_FACTOR_EXPIRED', actionHint: 'sign-in' },
    })
    await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { pendingTwoFactor: null } })

    // 历史账号不支持客户端内两步验证。
    f.state.siteId = 'solov-api'
    await expect(f.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'UNSUPPORTED' },
    })
  })

  it('clears pending two-factor state on backend expiration, explicit logout, or external session reset', async () => {
    const f = createAccountFixture('solov')
    adaptersToDispose.push(() => f.adapter.dispose())

    f.realmAccounts.login.mockRejectedValueOnce(new NewApiTwoFactorRequiredError('flow-expire', f.state.nowMs + 60_000))
    await f.service.login({ identifier: '2fa@example.test', loginPassword: 'pw' })
    f.realmAccounts.completeTwoFactorLogin.mockRejectedValueOnce(new NewApiTwoFactorExpiredError())
    await expect(f.service.submitTwoFactorCode({ twoFactorCode: '111111' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'TWO_FACTOR_EXPIRED' },
    })
    await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { pendingTwoFactor: null } })

    // 处于 pendingTwoFactor 时再次调 login 并因非 2FA 错误失败，应立即清空挑战并推送 session-changed。
    f.realmAccounts.login.mockRejectedValueOnce(new NewApiTwoFactorRequiredError('flow-replace', f.state.nowMs + 60_000))
    await f.service.login({ identifier: '2fa@example.test', loginPassword: 'pw' })
    f.events.length = 0
    f.realmAccounts.login.mockRejectedValueOnce(new NewApiLoginRejectedError())
    await expect(f.service.login({ identifier: '2fa@example.test', loginPassword: 'wrong' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_CREDENTIALS' },
    })
    expect(f.events.map(event => event.type)).toEqual(['session-changed'])
    expect(f.events[0]).toMatchObject({ type: 'session-changed', session: { pendingTwoFactor: null } })
  })

  it('emits session-expired -> account-scope-reset -> session-changed on unexpected sign-out and ignores token rotation noise', async () => {
    const f = createAccountFixture('solov')
    adaptersToDispose.push(() => f.adapter.dispose())

    await f.service.login({ identifier: 'alice@example.test', loginPassword: 'pw' })
    f.events.length = 0

    // 同站同人同代次通知（纯刷新令牌）不产生多余事件。
    f.adapter.onSessionChanged()
    expect(f.events).toHaveLength(0)

    // 意外掉线：revision 推进且 authenticated -> false。
    f.state.authenticated = false
    f.state.account = null
    f.state.revision += 1
    f.adapter.onSessionChanged('sessionRevoked')
    expect(f.events.map(event => event.type)).toEqual(['session-expired', 'account-scope-reset', 'session-changed'])
    expect(f.events[0]).toMatchObject({
      type: 'session-expired',
      notice: { expiredUserId: 101, identifierHint: 'alice@example.test', reason: 'sessionRevoked' },
    })
    expect(f.events[2]).toMatchObject({
      type: 'session-changed',
      session: {
        authenticated: false,
        expiredNotice: { expiredUserId: 101, identifierHint: 'alice@example.test', reason: 'sessionRevoked' },
      },
    })
  })

  it('reauthenticates expired or active accounts using hints or savedAccountId and blocks cross-account hijacking', async () => {
    const f = createAccountFixture('solov')
    adaptersToDispose.push(() => f.adapter.dispose())

    f.state.savedAccounts = [
      savedForSite('solov', 'saved-101', 101, 'alice'),
      savedForSite('solov', 'saved-202', 202, 'bob'),
    ]
    f.state.hints.set('bob@example.test', { realmId: 'xm-account', userId: '202' })
    f.state.hints.set('alice@example.test', { realmId: 'xm-account', userId: '101' })

    await f.service.login({ identifier: 'alice@example.test', loginPassword: 'pw' })
    f.state.authenticated = false
    f.state.account = null
    f.state.revision += 1
    f.adapter.onSessionChanged()
    f.events.length = 0

    // 不存在的 savedAccountId 或另一个人的 savedAccountId / identifier 一律拒绝。
    await expect(f.service.reauthenticate({ savedAccountId: 'missing-id', loginPassword: 'pw' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'SAVED_ACCOUNT_NOT_FOUND' },
    })
    await expect(f.service.reauthenticate({ savedAccountId: 'saved-202', loginPassword: 'pw' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })
    await expect(f.service.reauthenticate({ identifier: 'bob@example.test', loginPassword: 'pw' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })

    // 若后端异常登录进了错误 userId，应立即安全退登并拒收。
    f.realmAccounts.login.mockImplementationOnce(async () => {
      f.state.authenticated = true
      f.state.account = { userId: 202, username: 'bob', group: null, role: 1, quota: 0, usedQuota: 0 }
      f.state.revision += 1
      return { account: f.state.account, accessExpiresAt: null }
    })
    await expect(f.service.reauthenticate({ savedAccountId: 'saved-101', loginPassword: 'pw' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })
    expect(f.state.authenticated).toBe(false)

    // 无登录、无失效通知、无搁置账号且未传 savedAccountId/identifier 时，即使存在 latestHint 也不应回退登录，并拒绝 INVALID_INPUT。
    const fNoContext = createAccountFixture('solov')
    adaptersToDispose.push(() => fNoContext.adapter.dispose())
    fNoContext.state.latestHint = { realmId: 'xm-account', identifier: 'stale@example.test' }
    await expect(fNoContext.service.reauthenticate({ loginPassword: 'pw' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })
    expect(fNoContext.realmAccounts.login).not.toHaveBeenCalled()

    // 当前或失效账号为 alice 时，传入不带 @ 的不同用户名（bob）应在调 realmAccounts.login 之前直接拒绝 INVALID_INPUT。
    f.realmAccounts.login.mockClear()
    await expect(f.service.reauthenticate({ identifier: 'bob', loginPassword: 'pw' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })
    expect(f.realmAccounts.login).not.toHaveBeenCalled()

    // 正常使用失效提示恢复原号。
    const ok = await f.service.reauthenticate({ savedAccountId: 'saved-101', loginPassword: 'pw2' })
    expect(ok).toMatchObject({
      ok: true,
      data: {
        status: 'authenticated',
        session: { authenticated: true, expiredNotice: null },
      },
    })
    expect(f.realmAccounts.login).toHaveBeenLastCalledWith(
      expect.objectContaining({ username: 'alice@example.test', password: 'pw2', siteId: 'solov' }),
    )

    // 传入未入本地 hints 的他号邮箱走 reauthenticate 并触发 2FA 时，submitTwoFactorCode 完成后若发现误登他号必须回滚登出并拒绝。
    f.realmAccounts.login.mockRejectedValueOnce(new NewApiTwoFactorRequiredError('flow-hijack', f.state.nowMs + 60_000))
    const reauth2fa = await f.service.reauthenticate({ identifier: 'untracked-bob@example.test', loginPassword: 'pw' })
    expect(reauth2fa).toMatchObject({ ok: true, data: { status: 'two-factor-required' } })
    await expect(f.service.getSession()).resolves.toMatchObject({
      ok: true,
      data: { authenticated: true, pendingTwoFactor: { required: true } },
    })

    // 在线重认证等待 2FA 期间同账号续期通知不应销毁待验 2FA 状态；只有真正切换成他人或超时才清除。
    f.events.length = 0
    f.adapter.onSessionChanged()
    await expect(f.service.getSession()).resolves.toMatchObject({
      ok: true,
      data: { pendingTwoFactor: { required: true } },
    })

    f.realmAccounts.completeTwoFactorLogin.mockImplementationOnce(async () => {
      f.state.authenticated = true
      f.state.account = { userId: 202, username: 'bob', group: null, role: 1, quota: 0, usedQuota: 0 }
      f.state.revision += 1
      return { account: f.state.account, accessExpiresAt: null }
    })
    f.events.length = 0
    await expect(f.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })
    expect(f.state.authenticated).toBe(false)
    expect(f.events.some(event => event.type === 'session-expired')).toBe(false)
    await expect(f.service.getSession()).resolves.toMatchObject({
      ok: true,
      data: { authenticated: false, pendingTwoFactor: null },
    })

    // 在线态等待 reauthenticate 2FA 时若外部强行切到了他人账号，应立即清零待验挑战。
    await f.service.login({ identifier: 'alice@example.test', loginPassword: 'pw' })
    f.realmAccounts.login.mockRejectedValueOnce(new NewApiTwoFactorRequiredError('flow-switch', f.state.nowMs + 60_000))
    await expect(f.service.reauthenticate({ loginPassword: 'pw' })).resolves.toMatchObject({
      ok: true,
      data: { status: 'two-factor-required' },
    })
    f.state.account = { userId: 202, username: 'bob', group: null, role: 1, quota: 0, usedQuota: 0 }
    f.state.revision += 1
    f.adapter.onSessionChanged()
    await expect(f.service.getSession()).resolves.toMatchObject({
      ok: true,
      data: { authenticated: true, lease: { userId: 202 }, pendingTwoFactor: null },
    })
  })

  it('handles logout cleanly (including stalled recovery, preventing false expiry notices, BUSY assertion before clearing state, and guarding unauthenticated)', async () => {
    const f = createAccountFixture('solov')
    adaptersToDispose.push(() => f.adapter.dispose())

    await expect(f.service.logout()).resolves.toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })

    await f.service.login({ identifier: 'alice@example.test', loginPassword: 'pw' })
    f.state.busy = true
    await expect(f.service.logout()).resolves.toMatchObject({ ok: false, error: { code: 'BUSY' } })
    await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { authenticated: true } })
    f.state.busy = false

    f.events.length = 0
    const loggedOut = await f.service.logout()
    expect(loggedOut).toEqual({ ok: true, data: { loggedOut: true, sessionRevision: 6 } })
    expect(f.events.map(event => event.type)).toEqual(['account-scope-reset', 'session-changed'])
    expect(f.events[1]).toMatchObject({ type: 'session-changed', session: { authenticated: false, expiredNotice: null } })

    // stalled recovery 状态下也允许退出清理。
    f.state.stalledAccount = { siteId: 'solov', userId: 101 }
    await expect(f.service.logout()).resolves.toMatchObject({ ok: true, data: { loggedOut: true } })
  })

  it('validates hostile inputs, maps upstream errors accurately without leaking raw text, and keeps part-2 methods UNSUPPORTED', async () => {
    const f = createAccountFixture('solov')
    adaptersToDispose.push(() => f.adapter.dispose())

    // 敌意入参（额外字段、控制字符、互斥字段）。
    await expect(f.service.login({ identifier: 'a', loginPassword: 'b', extra: 'x' } as never)).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })
    await expect(f.service.login({ useStoredCredential: true, loginPassword: 'secret' } as never)).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })
    await expect(f.service.login({ identifier: 'bad\u0007name', loginPassword: 'b' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })
    await expect(f.service.submitTwoFactorCode({ twoFactorCode: '\n' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })

    // 精确错误映射与原始报错零泄露。
    const errorMatrix: Array<[unknown, string, boolean]> = [
      [new NewApiLoginRejectedError(), 'INVALID_CREDENTIALS', false],
      [new NewApiAuthenticationError('sensitive-401'), 'SESSION_EXPIRED', false],
      [new NewApiSessionChangedError(), 'ACCOUNT_SWITCHED', false],
      [new NewApiNetworkError('timeout', 'sensitive-net'), 'NETWORK_ERROR', true],
      [new Error(twoFactorUnsupportedMessage), 'UNSUPPORTED', false],
      [new Error(twoFactorRateLimitedMessage), 'BUSY', true],
      [new Error(loginRateLimitedMessage), 'BUSY', true],
      [new Error(loginIssuanceLimitMessage), 'BUSY', false],
      [new Error(loginSessionLimitMessage), 'BUSY', false],
      [new RealmAccountError('BUSY'), 'BUSY', true],
      [new RealmAccountError('STALE'), 'ACCOUNT_SWITCHED', false],
      [new RealmAccountError('LOGIN_REJECTED'), 'INVALID_CREDENTIALS', false],
      [new RealmAccountError('TWO_FACTOR_REQUIRED'), 'UNSUPPORTED', false],
      [new RealmAccountError('TIMEOUT'), 'NETWORK_ERROR', true],
      [new Error('sensitive-raw-stack-message'), 'SERVER_ERROR', false],
    ]
    for (const [cause, expectedCode, expectedRetryable] of errorMatrix) {
      f.realmAccounts.login.mockRejectedValueOnce(cause)
      const res = await f.service.login({ identifier: 'user', loginPassword: 'sensitive-input-pw' })
      expect(res).toMatchObject({ ok: false, error: { code: expectedCode, retryable: expectedRetryable } })
      expect(JSON.stringify(res)).not.toMatch(/sensitive/)
    }

    // 切号与观察者异常隔离。
    const throwingListener = vi.fn(() => { throw new Error('sensitive-listener-boom') })
    const unsub = f.service.subscribe(throwingListener)
    await expect(f.service.login({ identifier: 'user', loginPassword: 'pw' })).resolves.toMatchObject({ ok: true })
    expect(throwingListener).toHaveBeenCalled()
    unsub()

    // M1-03b 第二/三份其余 13 个方法规范返回 UNSUPPORTED。
    const deferredCalls = [
      f.service.sendRegistrationCode({ email: 'a@b.c' }),
      f.service.register({ username: 'u', email: 'a@b.c', registerPassword: 'sensitive' }),
      f.service.sendPasswordResetCode({ email: 'a@b.c' }),
      f.service.resetPassword({ email: 'a@b.c', resetInput: 'sensitive', newLoginPassword: 'sensitive' }),
      f.service.listSavedAccounts(),
      f.service.switchSavedAccount({ savedAccountId: 'id-1' }),
      f.service.removeSavedAccount({ savedAccountId: 'id-1' }),
      f.service.getProfile(),
      f.service.updateDisplayName({ displayName: 'name' }),
      f.service.changePassword({ currentPassword: 'sensitive', newPassword: 'sensitive' }),
      f.service.listLoginDevices(),
      f.service.revokeLoginDevice({ deviceSessionId: 'dev-1' }),
      f.service.revokeOtherLoginDevices(),
    ]
    const results = await Promise.all(deferredCalls)
    for (const item of results) {
      expect(item).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED', retryable: false } })
      expect(JSON.stringify(item)).not.toContain('sensitive')
    }
  })
})
