import { mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  type NewApiSessionState,
} from '../new-api-client'
import { accountRealms, parseRealmSavedAccount, RealmAccountError, type AccountRealmId, type RealmAccountOwner, type RealmSavedAccount } from '../realm-account'
import { createRealmAccountService, type RealmAccountService, type RealmAccountServiceOptions, type RealmAccountSiteId } from '../realm-account-service'
import { createRealmAccountVault, RealmVaultStorageError, type RealmLoginHintSummary, type RealmVaultStorage } from '../realm-account-vault'
import { networkFailureMessages, proxyAuthRequiredMessage, type NetworkFailureReason } from '../network-failure'
import type { RelayBackendCapabilities, RelayBackendClient } from '../relay-backend'
import type { SavedAccountSummary } from '../saved-accounts'
import { AccountCredentialStore } from '../account-credential-store'
import { createAccountAdapter, type AccountAdapterOptions, type AccountRealmPort } from './account'
import { accountDiskFullMessage, accountStorageUnreadableMessage, macKeychainRefusedMessage, toAccountFailure } from './account-scope'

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
  remembered: Record<RealmAccountSiteId, { identifier: string; password: string; owner?: RealmAccountOwner } | null>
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
    cancelTwoFactorLogin: vi.fn(),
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
    clear: async (assertCurrent?: (identifier: string | null, owner?: RealmAccountOwner) => void | Promise<void>) => {
      await assertCurrent?.(state.remembered[siteId]?.identifier ?? null, state.remembered[siteId]?.owner)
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

  it('reports site-specific capabilities dynamically for xm and legacy accounts without ever leaking domains', async () => {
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
    expect(f.getStatus).toHaveBeenCalledTimes(1)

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
          supportsSavedAccountSwitch: true,
          supportsDisplayNameUpdate: true,
          supportsChangePassword: true,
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
    // 真实登录会把邮箱与账号的对应关系交给账号库，夹具里的用户名与邮箱不同。
    f.state.hints.set('user@example.test', { realmId: 'xm-account', userId: '101' })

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

  it('keeps signed-out autofill but never lets a signed-out profile clear a remembered login', async () => {
    const f = createAccountFixture()
    adaptersToDispose.push(() => f.adapter.dispose())
    f.state.remembered.solov = { identifier: 'alice', password: 'local-only' }
    await expect(f.service.getRememberedLogin()).resolves.toEqual({ ok: true, data: { identifier: 'alice', hasStoredCredential: true } })
    await expect(f.service.clearRememberedLogin()).resolves.toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    expect(f.storeCalls.clear).not.toHaveBeenCalled()
  })

  it('requires the right realm and owner for an email alias and keeps unknown credentials intact', async () => {
    const f = createAccountFixture('solov-api')
    adaptersToDispose.push(() => f.adapter.dispose())
    f.state.authenticated = true
    f.state.account = { userId: 7, username: 'alice', group: null, role: 1, quota: 10, usedQuota: 0 }
    const identifier = 'Alice@example.test'
    f.state.remembered['solov-api'] = { identifier, password: 'local-only' }
    f.state.hints.set(identifier.toLowerCase(), { realmId: 'xm-account', userId: '7' })
    const hidden = { ok: true, data: { identifier: null, hasStoredCredential: false } }
    await expect(f.service.getRememberedLogin()).resolves.toEqual(hidden)
    f.state.hints.clear()
    await expect(f.service.getRememberedLogin()).resolves.toMatchObject({ ok: false, error: { customerMessage: expect.stringContaining('暂时无法确认') } })
    await expect(f.service.clearRememberedLogin()).resolves.toMatchObject({ ok: false })
    expect(f.storeCalls.clear).not.toHaveBeenCalled()
    expect(f.state.remembered['solov-api']?.identifier).toBe(identifier)
    f.state.hints.set(identifier.toLowerCase(), { realmId: 'api-account', userId: '7' })
    await expect(f.service.getRememberedLogin()).resolves.toEqual({ ok: true, data: { identifier, hasStoredCredential: true } })
    await expect(f.service.clearRememberedLogin()).resolves.toEqual({ ok: true, data: { cleared: true } })
    expect(f.storeCalls.clear).toHaveBeenCalledExactlyOnceWith('solov-api')
  })

  it.each(['solov', 'solov-api'] as const)('requires a matching owner even for the current profile name on %s', async siteId => {
    const f = createAccountFixture(siteId)
    adaptersToDispose.push(() => f.adapter.dispose())
    const identifier = 'alias@example.test'
    f.state.authenticated = true
    f.state.account = { userId: 7, username: identifier, group: null, role: 1, quota: 10, usedQuota: 0 }
    f.state.remembered[siteId] = { identifier, password: 'local-only' }
    f.state.hints.set(identifier, { realmId: siteId === 'solov' ? 'xm-account' : 'api-account', userId: '8' })
    await expect(f.service.getRememberedLogin()).resolves.toEqual({ ok: true, data: { identifier: null, hasStoredCredential: false } })
    await expect(f.service.clearRememberedLogin()).resolves.toMatchObject({ ok: false })
    expect(f.storeCalls.clear).not.toHaveBeenCalled()
    expect(f.state.remembered[siteId]?.identifier).toBe(identifier)
  })

  it('distinguishes a failed owner lookup or credential read from an empty store without disclosing the record', async () => {
    const f = createAccountFixture()
    adaptersToDispose.push(() => f.adapter.dispose())
    f.state.authenticated = true
    f.state.account = { userId: 7, username: 'alice', group: null, role: 1, quota: 10, usedQuota: 0 }
    f.state.remembered.solov = { identifier: 'alice', password: 'local-only' }
    const failure = new Error('alice local-only')
    f.realmAccounts.loginHintOwner.mockRejectedValue(failure)
    const unknown = { ok: false, error: { customerMessage: expect.stringContaining('暂时无法确认') } }
    const result = await f.service.getRememberedLogin()
    expect(result).toMatchObject(unknown)
    expect(JSON.stringify(result)).not.toMatch(/alice|local-only/)
    await expect(f.service.clearRememberedLogin()).resolves.toMatchObject({ ok: false })
    f.storeCalls.read.mockImplementation(() => { throw failure })
    await expect(f.service.getRememberedLogin()).resolves.toMatchObject(unknown)
    await expect(f.service.clearRememberedLogin()).resolves.toMatchObject({ ok: false })
    expect(f.storeCalls.clear).not.toHaveBeenCalled()
  })

  it('checks the owner again inside the removal queue even if the identifier stays the same', async () => {
    const f = createAccountFixture()
    adaptersToDispose.push(() => f.adapter.dispose())
    f.state.authenticated = true
    f.state.account = { userId: 7, username: 'alice', group: null, role: 1, quota: 10, usedQuota: 0 }
    f.state.remembered.solov = { identifier: 'alice@example.test', password: 'local-only' }
    f.realmAccounts.loginHintOwner.mockResolvedValueOnce({ realmId: 'xm-account', userId: '7' })
      .mockResolvedValue({ realmId: 'xm-account', userId: '8' })
    await expect(f.service.clearRememberedLogin()).resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(f.storeCalls.clear).not.toHaveBeenCalled()
  })

  it('preserves remembered logins if the saved owner disagrees with the site or a newer login', async () => {
    const f = createAccountFixture()
    adaptersToDispose.push(() => f.adapter.dispose())
    f.state.authenticated = true
    f.state.account = { userId: 7, username: 'alice', group: null, role: 1, quota: 10, usedQuota: 0 }
    f.state.hints.set('alice', { realmId: 'xm-account', userId: '7' })
    for (const owner of [{ realmId: 'api-account', userId: '7' }, { realmId: 'xm-account', userId: '8' }] as const) {
      f.state.remembered.solov = { identifier: 'alice', password: 'local-only', owner }
      await expect(f.service.getRememberedLogin()).resolves.toMatchObject({ ok: false, error: { customerMessage: expect.stringContaining('暂时无法确认') } })
      await expect(f.service.clearRememberedLogin()).resolves.toMatchObject({ ok: false })
      expect(f.storeCalls.clear).not.toHaveBeenCalled()
    }
  })

  it.each([
    ['solov', 'Alice', 'Alice'],
    ['solov-api', 'alice@example.test', 'Alice@example.test'],
  ] as const)('recognizes and clears a legacy login by username on %s when no hint exists', async (siteId, username, identifier) => {
    const f = createAccountFixture(siteId)
    adaptersToDispose.push(() => f.adapter.dispose())
    f.state.authenticated = true
    f.state.account = { userId: 7, username, group: null, role: 1, quota: 10, usedQuota: 0 }
    f.state.remembered[siteId] = { identifier, password: 'local-only' }
    await expect(f.service.getRememberedLogin()).resolves.toEqual({ ok: true, data: { identifier, hasStoredCredential: true } })
    await expect(f.service.clearRememberedLogin()).resolves.toEqual({ ok: true, data: { cleared: true } })
    expect(f.storeCalls.clear).toHaveBeenCalledExactlyOnceWith(siteId)
    await expect(f.service.getRememberedLogin()).resolves.toEqual({ ok: true, data: { identifier: null, hasStoredCredential: false } })
  })

  it('keeps a differently cased legacy username private and rechecks ownership before clearing a match', async () => {
    const f = createAccountFixture()
    adaptersToDispose.push(() => f.adapter.dispose())
    f.state.authenticated = true
    f.state.account = { userId: 7, username: 'alice', group: null, role: 1, quota: 10, usedQuota: 0 }
    f.state.remembered.solov = { identifier: 'Alice', password: 'local-only' }
    await expect(f.service.getRememberedLogin()).resolves.toEqual({ ok: true, data: { identifier: null, hasStoredCredential: false } })
    await expect(f.service.clearRememberedLogin()).resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(f.storeCalls.clear).not.toHaveBeenCalled()
    f.state.remembered.solov = { identifier: 'alice', password: 'local-only' }
    f.realmAccounts.loginHintOwner.mockResolvedValueOnce(null).mockResolvedValueOnce({ realmId: 'xm-account', userId: '8' })
    await expect(f.service.clearRememberedLogin()).resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(f.storeCalls.clear).not.toHaveBeenCalled()
    expect(f.state.remembered.solov?.identifier).toBe('alice')
  })

  it('does not clear a different credential saved during the owner check', async () => {
    const f = createAccountFixture()
    adaptersToDispose.push(() => f.adapter.dispose())
    f.state.authenticated = true
    f.state.account = { userId: 7, username: 'alice', group: null, role: 1, quota: 10, usedQuota: 0 }
    f.state.remembered.solov = { identifier: 'alice@example.test', password: 'local-only' }
    f.realmAccounts.loginHintOwner.mockImplementationOnce(async () => {
      f.state.remembered.solov = { identifier: 'bob', password: 'new-login' }
      return { realmId: 'xm-account', userId: '7' }
    })
    await expect(f.service.clearRememberedLogin()).resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(f.storeCalls.clear).not.toHaveBeenCalled()
    expect(f.state.remembered.solov?.identifier).toBe('bob')
  })

  it('checks the session again before clearing when the owner changes during lookup', async () => {
    const f = createAccountFixture()
    adaptersToDispose.push(() => f.adapter.dispose())
    f.state.authenticated = true
    f.state.account = { userId: 7, username: 'alice', group: null, role: 1, quota: 10, usedQuota: 0 }
    f.state.remembered.solov = { identifier: 'alice@example.test', password: 'local-only' }
    f.realmAccounts.loginHintOwner.mockImplementationOnce(async () => {
      f.state.revision += 1
      f.state.account = { userId: 8, username: 'bob', group: null, role: 1, quota: 10, usedQuota: 0 }
      f.state.remembered.solov = { identifier: 'bob', password: 'new-login' }
      f.state.hints.set('bob', { realmId: 'xm-account', userId: '8' })
      return { realmId: 'xm-account', userId: '7' }
    })
    await expect(f.service.clearRememberedLogin()).resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(f.storeCalls.clear).not.toHaveBeenCalled()
    await expect(f.service.getRememberedLogin()).resolves.toEqual({ ok: true, data: { identifier: 'bob', hasStoredCredential: true } })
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

    // 要登回哪个账号交给账号服务，由它在采用之前核对（真的服务怎么拒绝，见 account-flows.test.ts）。
    f.realmAccounts.login.mockRejectedValueOnce(new RealmAccountError('OTHER_ACCOUNT'))
    await expect(f.service.reauthenticate({ savedAccountId: 'saved-101', loginPassword: 'pw' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })
    expect(f.realmAccounts.login).toHaveBeenLastCalledWith(expect.objectContaining({ expectedUserId: 101 }))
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

    // 传入未入本地 hints 的他号邮箱走 reauthenticate 并触发 2FA 时，若验证后发现是他号，账号服务不采用它：原来的登录留着，待验的这一次作废。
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

    f.realmAccounts.completeTwoFactorLogin.mockRejectedValueOnce(new RealmAccountError('OTHER_ACCOUNT'))
    f.events.length = 0
    await expect(f.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    })
    expect(f.realmAccounts.logout).not.toHaveBeenCalled()
    expect(f.events.some(event => event.type === 'session-expired')).toBe(false)
    await expect(f.service.getSession()).resolves.toMatchObject({
      ok: true,
      data: { authenticated: true, lease: { userId: 101 }, pendingTwoFactor: null },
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

  it('validates hostile inputs, maps upstream errors accurately without leaking raw text, and answers part-2/3 calls in structured form when the host lacks the method', async () => {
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

    // 宿主没接这些方法时也按规范回失败，不抛异常，不带出入参。各方法的真实行为在 account-flows.test.ts。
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
    for (const [index, item] of results.entries()) {
      // 夹具里只有读列表这一项接了，其余都该是规范的失败。
      expect(item.ok, String(index)).toBe(index === 4)
      expect(JSON.stringify(item)).not.toContain('sensitive')
    }
  })
})

function deferredHandle<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function makeSavedAccount(siteId: RealmAccountSiteId, userId: string, token = 'test-token'): RealmSavedAccount {
  return parseRealmSavedAccount({
    version: 2,
    realmId: siteId === 'solov' ? 'xm-account' : 'api-account',
    userId,
    username: userId === '8' ? 'bob' : 'alice',
    origin: siteId === 'solov' ? 'https://xm.solov.cc' : 'https://api.solov.cc',
    credential:
      siteId === 'solov'
        ? { kind: 'new-api', cookies: [`session=${token}`] }
        : { kind: 'sub2api', accessToken: token, refreshToken: 'test-refresh', expiresAt: null },
  })
}

function createInMemoryVaultFixture() {
  let content: string | null = null
  let failWrites = false
  const storage: RealmVaultStorage = {
    isEncryptionAvailable: () => true,
    encryptString: text => Buffer.from(text),
    decryptString: value => Buffer.from(value).toString('utf8'),
    read: async () => content,
    writeAtomic: async value => {
      if (failWrites) throw new Error('disk failure')
      content = value
    },
    recoverAtomic: async (expected, replacement) => {
      if (failWrites || content !== expected) throw new Error('recovery failed')
      content = replacement
    },
  }
  return {
    vault: createRealmAccountVault(storage),
    rewriteWithPreviousVersion() {
      // The previous reader reconstructs only these fields on any session refresh.
      if (!content) throw new Error('Expected a saved vault')
      const { version, activeId, accounts, legacyMigrated, loginHints } = JSON.parse(Buffer.from(content, 'base64').toString('utf8'))
      content = Buffer.from(JSON.stringify({ version, activeId, accounts, legacyMigrated, loginHints })).toString('base64')
    },
    setFailWrites: (value: boolean) => {
      failWrites = value
    },
  }
}

function createRealServiceAdapterFixture(credentialsStore?: AccountAdapterOptions['credentialsStore']) {
  const vaultDisk = createInMemoryVaultFixture()
  let nowMs = Date.now()
  let quiesceImpl: () => Promise<void> = async () => undefined
  let saveHandler: ((siteId: RealmAccountSiteId, identifier: string, password: string) => Promise<void>) | null = null
  let pendingTwoFactorUserId = '7'
  let changedCount = 0
  let settledCount = 0
  const remembered: Record<RealmAccountSiteId, { identifier: string; password: string } | null> = {
    solov: null,
    'solov-api': null,
  }
  const backendCapabilities: RelayBackendCapabilities = {
    supportsRegistration: true,
    supportsPasswordReset: true,
    supportsKeyManagement: true,
    supportsUsage: true,
    supportsBilling: true,
    supportsSubscriptions: true,
    supportsProfileUpdate: true,
    supportsSessionManagement: true,
    supportsAutoKeyProvision: true,
    supportsAccountSession: true,
  }
  const clients: Array<{
    siteId: RealmAccountSiteId
    current: () => RealmSavedAccount | null
    emit: (value: RealmSavedAccount | null) => void
  }> = []

  const createClient: RealmAccountServiceOptions['createClient'] = (siteId, onClientSessionChange) => {
    let current: RealmSavedAccount | null = null
    const getSessionState = (): NewApiSessionState => ({
      authenticated: current !== null,
      account: current
        ? { userId: Number(current.userId), username: current.username, group: null, role: 10, quota: 100, usedQuota: 0 }
        : null,
    })
    const emit = (value: RealmSavedAccount | null) => {
      current = value
      onClientSessionChange(value)
    }
    const client = {
      capabilities: backendCapabilities,
      getSessionState,
      getStatus: vi.fn(async () => createStatus()),
      login: vi.fn(async (input: NewApiLoginInput) => {
        if (input.password === 'wrong') throw new NewApiLoginRejectedError()
        const targetUserId = input.username.startsWith('b@') ? '8' : '7'
        if (input.password === 'needs-2fa') {
          pendingTwoFactorUserId = targetUserId
          throw new NewApiTwoFactorRequiredError(`flow-${siteId}-${targetUserId}`, nowMs + 120_000)
        }
        emit(makeSavedAccount(siteId, targetUserId, `tok-${targetUserId}`))
        return { account: getSessionState().account!, accessExpiresAt: null }
      }),
      completeTwoFactorLogin: vi.fn(async ({ code }: { flowToken: string; code: string }) => {
        if (code === '000000') throw new Error(twoFactorInvalidCodeMessage)
        if (code === 'expired') throw new NewApiTwoFactorExpiredError()
        emit(makeSavedAccount(siteId, pendingTwoFactorUserId, `tok-2fa-${pendingTwoFactorUserId}`))
        return { account: getSessionState().account!, accessExpiresAt: null }
      }),
      logout: vi.fn(() => emit(null)),
      endServerSession: vi.fn(async () => undefined),
      getPersistableSession: () =>
        current?.credential.kind === 'new-api' ? { userId: Number(current.userId), cookies: [...current.credential.cookies] } : null,
    } as unknown as RelayBackendClient
    clients.push({ siteId, current: () => current, emit })
    return {
      client,
      restore: vi.fn(async (saved: RealmSavedAccount) => {
        emit(saved)
        return true
      }),
      getSavedAccount: () => current,
      endSavedSession: vi.fn(async () => undefined),
    }
  }

  let adapter!: ReturnType<typeof createAccountAdapter>
  const realmService = createRealmAccountService({
    vault: vaultDisk.vault,
    createClient,
    quiesce: () => quiesceImpl(),
    onChanged: () => {
      changedCount += 1
      adapter.onSessionChanged()
    },
    onTransitionSettled: () => {
      settledCount += 1
      adapter.onSessionChanged()
    },
  })

  const onCredentialCommitted = vi.fn()
  adapter = createAccountAdapter({
    realmAccounts: realmService,
    credentialsStore: credentialsStore ?? (siteId => ({
      read: async () => (remembered[siteId] ? { version: 1 as const, ...remembered[siteId]! } : null),
      save: async (identifier, password) => {
        if (saveHandler) {
          await saveHandler(siteId, identifier, password)
        }
        remembered[siteId] = { identifier, password }
      },
      clear: async assertCurrent => {
        await assertCurrent?.(remembered[siteId]?.identifier ?? null)
        remembered[siteId] = null
      },
    })),
    supportsRememberLogin: () => true,
    now: () => nowMs,
    onCredentialCommitted,
  })

  const events: AccountDomainEvent[] = []
  const unsubscribe = adapter.service.subscribe(event => events.push(event))

  return {
    vaultDisk,
    realmService,
    adapter,
    service: adapter.service,
    events,
    unsubscribe,
    clients,
    onCredentialCommitted,
    getChangedCount: () => changedCount,
    getSettledCount: () => settledCount,
    activeHandle: () => clients.find(entry => entry.current() !== null),
    setQuiesce: (fn: () => Promise<void>) => {
      quiesceImpl = fn
    },
    setSaveHandler: (fn: typeof saveHandler) => {
      saveHandler = fn
    },
    advanceNow: (deltaMs: number) => {
      nowMs += deltaMs
    },
  }
}

describe('M1-03b part1 real RealmAccountService regressions (2692-1..2692-3)', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.()
  })

  it('keeps a remembered login private and intact across saved-account switches', async () => {
    const f = createRealServiceAdapterFixture()
    cleanups.push(() => { f.unsubscribe(); f.adapter.dispose() })
    await expect(f.service.login({ identifier: 'b@example.test', loginPassword: 'pw' })).resolves.toMatchObject({ ok: true })
    await expect(f.service.login({ identifier: 'a@example.test', loginPassword: 'pw', rememberLogin: true })).resolves.toMatchObject({ ok: true })
    const saved = await f.service.listSavedAccounts()
    if (!saved.ok) throw new Error('Expected saved accounts')
    const alice = saved.data.find(entry => entry.username === 'alice')!
    const bob = saved.data.find(entry => entry.username === 'bob')!
    const own = { ok: true, data: { identifier: 'a@example.test', hasStoredCredential: true } }
    await expect(f.service.getRememberedLogin()).resolves.toEqual(own)
    await expect(f.service.switchSavedAccount({ savedAccountId: bob.savedAccountId })).resolves.toMatchObject({ ok: true, data: { account: { userId: 8 } } })
    await expect(f.service.getRememberedLogin()).resolves.toEqual({ ok: true, data: { identifier: null, hasStoredCredential: false } })
    await expect(f.service.clearRememberedLogin()).resolves.toMatchObject({ ok: false })
    await expect(f.service.switchSavedAccount({ savedAccountId: alice.savedAccountId })).resolves.toMatchObject({ ok: true, data: { account: { userId: 7 } } })
    await expect(f.service.getRememberedLogin()).resolves.toEqual(own)
    await expect(f.service.clearRememberedLogin()).resolves.toEqual({ ok: true, data: { cleared: true } })
    await expect(f.service.getRememberedLogin()).resolves.toEqual({ ok: true, data: { identifier: null, hasStoredCredential: false } })
  })

  it.each(['existing', 'new'])('keeps both sites manageable after a downgrade (first credential: %s)', async (kind) => {
    const directory = mkdtempSync(join(tmpdir(), 'xingmang-remembered-'))
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
    const storage = {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(value),
      decryptString: (value: Buffer) => value.toString('utf8'),
    }
    const stores = {
      solov: new AccountCredentialStore(join(directory, 'xm.dat'), storage),
      'solov-api': new AccountCredentialStore(join(directory, 'api.dat'), storage),
    }
    const f = createRealServiceAdapterFixture(site => stores[site])
    cleanups.push(() => { f.unsubscribe(); f.adapter.dispose() })
    const identifier = 'shared@example.test'
    const input = { identifier, loginPassword: 'pw', rememberLogin: true }
    if (kind === 'existing') {
      await stores.solov.save(identifier, 'pw')
      await f.realmService.login({ siteId: 'solov', username: identifier, password: 'pw' })
      await expect(f.service.getRememberedLogin()).resolves.toMatchObject({ ok: true, data: { hasStoredCredential: true } })
    } else {
      await expect(f.service.login(input)).resolves.toMatchObject({ ok: true })
    }
    const [xm] = await f.realmService.listSavedAccounts()
    await f.realmService.login({ siteId: 'solov-api', username: identifier, password: 'pw' })
    await expect(f.service.login(input)).resolves.toMatchObject({ ok: true })
    const api = (await f.realmService.listSavedAccounts()).find(entry => entry.id !== xm.id)!
    f.vaultDisk.rewriteWithPreviousVersion()
    await expect(f.vaultDisk.vault.loginHintOwner(identifier, 'xm-account')).resolves.toBeNull()
    for (const site of [xm, api]) {
      await f.realmService.switchSavedAccount(site.id)
      await expect(f.service.getRememberedLogin()).resolves.toEqual({ ok: true, data: { identifier, hasStoredCredential: true } })
      await expect(f.service.clearRememberedLogin()).resolves.toEqual({ ok: true, data: { cleared: true } })
      await expect(f.service.getRememberedLogin()).resolves.toEqual({ ok: true, data: { identifier: null, hasStoredCredential: false } })
    }
  })

  it('can return to either site and clear its own remembered login independently', async () => {
    const f = createRealServiceAdapterFixture()
    cleanups.push(() => { f.unsubscribe(); f.adapter.dispose() })
    const identifier = 'a@example.test'
    const input = { identifier, loginPassword: 'pw', rememberLogin: true }
    const own = { ok: true, data: { identifier, hasStoredCredential: true } }
    const empty = { ok: true, data: { identifier: null, hasStoredCredential: false } }
    await expect(f.service.login(input)).resolves.toMatchObject({ ok: true })
    const [xm] = await f.realmService.listSavedAccounts()
    await f.realmService.login({ siteId: 'solov-api', username: identifier, password: 'pw' })
    await expect(f.service.login(input)).resolves.toMatchObject({ ok: true })
    const api = (await f.realmService.listSavedAccounts()).find(entry => entry.id !== xm.id)!
    await expect(f.service.getRememberedLogin()).resolves.toEqual(own)
    await f.realmService.switchSavedAccount(xm.id)
    await expect(f.service.getRememberedLogin()).resolves.toEqual(own)
    await expect(f.service.clearRememberedLogin()).resolves.toEqual({ ok: true, data: { cleared: true } })
    await expect(f.service.getRememberedLogin()).resolves.toEqual(empty)
    await f.realmService.switchSavedAccount(api.id)
    await expect(f.service.getRememberedLogin()).resolves.toEqual(own)
    await expect(f.service.clearRememberedLogin()).resolves.toEqual({ ok: true, data: { cleared: true } })
    await expect(f.service.getRememberedLogin()).resolves.toEqual(empty)
  })

  it('2692-1: publishes new sessionRevision after failed auth transitions, detects mid-transition expiry, and emits account-scope-reset on online 2FA', async () => {
    const f = createRealServiceAdapterFixture()
    cleanups.push(() => {
      f.unsubscribe()
      f.adapter.dispose()
    })

    // 先登录账号 A（userId 7）。
    await expect(f.service.login({ identifier: 'a@example.test', loginPassword: 'pw' })).resolves.toMatchObject({
      ok: true,
      data: { status: 'authenticated', session: { lease: { siteId: 'xm', userId: 7 } } },
    })
    const sessionA = await f.service.getSession()
    expect(sessionA.ok).toBe(true)
    const revA = sessionA.ok ? sessionA.data.sessionRevision : -1

    // 1a. A 在线时尝试登 B 密码错误：真实 RealmAccountService 已把 revision + 1，失败也必须广播新代次。
    f.events.length = 0
    await expect(f.service.login({ identifier: 'b@example.test', loginPassword: 'wrong' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_CREDENTIALS' },
    })
    const expectedRev1a = f.realmService.client.getSessionRevision?.()
    expect(expectedRev1a).toBeGreaterThan(revA)
    expect(f.events.map(event => event.type)).toEqual(['account-scope-reset', 'session-changed'])
    expect(f.events[0]).toMatchObject({ type: 'account-scope-reset', sessionRevision: expectedRev1a, lease: { userId: 7, sessionRevision: expectedRev1a } })

    // 1c. A 在线时调用 login 登 B 触发 2FA：必须先发 account-scope-reset，再发 two-factor-required 和 session-changed。
    f.events.length = 0
    await expect(f.service.login({ identifier: 'b@example.test', loginPassword: 'needs-2fa' })).resolves.toMatchObject({
      ok: true,
      data: { status: 'two-factor-required' },
    })
    const rev1c = f.realmService.client.getSessionRevision?.()
    expect(f.events.map(event => event.type)).toEqual(['account-scope-reset', 'two-factor-required', 'session-changed'])
    expect(f.events[0]).toMatchObject({ type: 'account-scope-reset', sessionRevision: rev1c, lease: { userId: 7, sessionRevision: rev1c } })

    // 1d. B 等待 2FA 期间输错验证码（真实 completeTwoFactorLogin 推高 revision 后拒绝）：同步新代次并保留待验挑战。
    f.events.length = 0
    await expect(f.service.submitTwoFactorCode({ twoFactorCode: '000000' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'TWO_FACTOR_INVALID_CODE', retryable: true },
    })
    const rev1d = f.realmService.client.getSessionRevision?.()
    expect(rev1d).toBeGreaterThan(rev1c!)
    expect(f.events.map(event => event.type)).toEqual(['account-scope-reset', 'session-changed'])
    await expect(f.service.getSession()).resolves.toMatchObject({
      ok: true,
      data: { sessionRevision: rev1d, pendingTwoFactor: { required: true, identifierHint: 'b@example.test' } },
    })

    // 1e. logout 因存储失败（STORAGE）拒绝时，真实 transition 也已推进 revision，必须发出新代次通知。
    f.vaultDisk.setFailWrites(true)
    f.events.length = 0
    await expect(f.service.logout()).resolves.toMatchObject({ ok: false, error: { code: 'SERVER_ERROR' } })
    const rev1e = f.realmService.client.getSessionRevision?.()
    expect(rev1e).toBeGreaterThan(rev1d!)
    expect(f.events.map(event => event.type)).toEqual(['account-scope-reset', 'session-changed'])
    f.vaultDisk.setFailWrites(false)

    // 1b. quiesce 期间在线账号 A 意外掉线且后续 login 失败：不得吞掉掉线事件。
    const handleA = f.activeHandle()
    expect(handleA).toBeDefined()
    f.events.length = 0
    f.setQuiesce(async () => {
      handleA!.emit(null)
    })
    await expect(f.service.login({ identifier: 'b@example.test', loginPassword: 'wrong' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_CREDENTIALS' },
    })
    f.setQuiesce(async () => undefined)
    expect(f.events.map(event => event.type)).toEqual(['session-expired', 'account-scope-reset', 'session-changed'])
    expect(f.events[2]).toMatchObject({
      type: 'session-changed',
      session: { authenticated: false, expiredNotice: { expiredUserId: 7, identifierHint: 'a@example.test' } },
    })
  })

  it('2692-2: finalizes real login before deferred rememberLogin save and prevents concurrent logout from corrupting return or callbacks', async () => {
    const f = createRealServiceAdapterFixture()
    cleanups.push(() => {
      f.unsubscribe()
      f.adapter.dispose()
    })

    const saveEntered = deferredHandle<void>()
    const saveRelease = deferredHandle<void>()
    f.setSaveHandler(async () => {
      saveEntered.resolve(undefined)
      await saveRelease.promise
    })

    const loginPromise = f.service.login({
      identifier: 'a@example.test',
      loginPassword: 'sensitive-password',
      rememberLogin: true,
    })

    await saveEntered.promise

    // 在 credentialsStore.save 挂起时，登录必须已经完成收尾（广播在线事件 + 触发 onCredentialCommitted）。
    expect(f.onCredentialCommitted).toHaveBeenCalledTimes(1)
    expect(f.onCredentialCommitted).toHaveBeenCalledWith({ siteId: 'solov', userId: 7 })
    expect(f.events.map(event => event.type)).toEqual(['account-scope-reset', 'session-changed'])
    expect(f.events[1]).toMatchObject({
      type: 'session-changed',
      session: { authenticated: true, lease: { siteId: 'xm', userId: 7 } },
    })

    // 真实 RealmAccountService 此时已退出 busy，挂起期间发生并发退出。
    await expect(f.service.logout()).resolves.toMatchObject({ ok: true, data: { loggedOut: true } })
    expect(f.onCredentialCommitted).toHaveBeenCalledTimes(1)

    saveRelease.resolve(undefined)
    const loginResult = await loginPromise
    expect(loginResult).toMatchObject({
      ok: true,
      data: {
        status: 'authenticated',
        session: { authenticated: true, lease: { siteId: 'xm', userId: 7 } },
      },
    })
    expect(f.onCredentialCommitted).toHaveBeenCalledTimes(1)
    await expect(f.service.getSession()).resolves.toMatchObject({
      ok: true,
      data: { authenticated: false, lease: null },
    })
  })

  it('2692-3: preserves pending two-factor challenge for account B when online owner A performs an ordinary token refresh', async () => {
    const f = createRealServiceAdapterFixture()
    cleanups.push(() => {
      f.unsubscribe()
      f.adapter.dispose()
    })

    await expect(f.service.login({ identifier: 'a@example.test', loginPassword: 'pw' })).resolves.toMatchObject({
      ok: true,
      data: { status: 'authenticated', session: { lease: { userId: 7 } } },
    })
    const handleA = f.activeHandle()
    expect(handleA).toBeDefined()

    // B 发起普通登录并触发两步验证（expectedUserId 为 null，此时线上仍保持 A）。
    await expect(f.service.login({ identifier: 'b@example.test', loginPassword: 'needs-2fa' })).resolves.toMatchObject({
      ok: true,
      data: { status: 'two-factor-required' },
    })

    // A 发生普通续期并写入本机库，触发真实服务的 onChanged -> adapter.onSessionChanged()。
    const changedBefore = f.getChangedCount()
    handleA!.emit(makeSavedAccount('solov', '7', 'test-rotated-cookie'))
    await vi.waitFor(() => {
      expect(f.getChangedCount()).toBeGreaterThan(changedBefore)
    })

    await expect(f.service.getSession()).resolves.toMatchObject({
      ok: true,
      data: {
        authenticated: true,
        lease: { userId: 7 },
        pendingTwoFactor: { required: true, identifierHint: 'b@example.test' },
      },
    })

    // 提交 B 的正确验证码，顺畅切换为 B（userId 8）。
    await expect(f.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({
      ok: true,
      data: {
        authenticated: true,
        lease: { siteId: 'xm', userId: 8 },
        pendingTwoFactor: null,
      },
    })
  })
})

describe('M1-03b part1 review fixes (2692-4..2692-7 + guard edges)', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.()
    vi.useRealTimers()
  })

  it('2692-2 edge: returns ACCOUNT_SWITCHED without invoking onCredentialCommitted or store when active owner changes before finalization', async () => {
    const f = createAccountFixture('solov')
    cleanups.push(() => f.adapter.dispose())

    f.realmAccounts.login.mockImplementationOnce(async () => {
      // 模拟并发切换/退登：login() 返回了一个旧会话，但此时客户端活动账号已变为空。
      f.state.authenticated = false
      f.state.account = null
      f.state.revision += 1
      return {
        account: { userId: 101, username: 'alice', group: null, role: 10, quota: 1, usedQuota: 0 },
        accessExpiresAt: null,
      }
    })

    const res = await f.service.login({ identifier: 'a@example.test', loginPassword: 'pw', rememberLogin: true })
    expect(res).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(f.onCredentialCommitted).not.toHaveBeenCalled()
    expect(f.storeCalls.save).not.toHaveBeenCalled()
  })

  it('2692-4: legacy restart expiry ignores nickname username, falls back to verified latestLoginHint email, or rejects without calling login', async () => {
    const fWithHint = createAccountFixture('solov-api')
    cleanups.push(() => fWithHint.adapter.dispose())

    // 模拟软件重启后从安全库恢复了一个历史账号（内存 lastIdentifierByOwner 为空，username 是不带 @ 的昵称）。
    fWithHint.state.authenticated = true
    fWithHint.state.account = { userId: 303, username: 'legacy-nickname', group: null, role: 1, quota: 10, usedQuota: 0 }
    fWithHint.adapter.onSessionChanged()

    // 会话过期后，expiredNotice.identifierHint 必须为 null（不得把昵称当作提示）。
    fWithHint.state.authenticated = false
    fWithHint.state.account = null
    fWithHint.state.revision += 1
    fWithHint.events.length = 0
    fWithHint.adapter.onSessionChanged()
    expect(fWithHint.events[0]).toMatchObject({
      type: 'session-expired',
      notice: { expiredUserId: 303, identifierHint: null },
    })

    // 若本机 latestLoginHint 有属于该 userId 的登录邮箱，重登必须取到该邮箱而非昵称。
    fWithHint.state.latestHint = { realmId: 'api-account', identifier: 'legacy.owner@example.test' }
    fWithHint.state.hints.set('legacy.owner@example.test', { realmId: 'api-account', userId: '303' })
    fWithHint.realmAccounts.login.mockImplementationOnce(async () => {
      fWithHint.state.authenticated = true
      fWithHint.state.account = { userId: 303, username: 'legacy-nickname', group: null, role: 1, quota: 10, usedQuota: 0 }
      fWithHint.state.revision += 1
      return { account: fWithHint.state.account, accessExpiresAt: null }
    })
    await expect(fWithHint.service.reauthenticate({ loginPassword: 'pw' })).resolves.toMatchObject({
      ok: true,
      data: { status: 'authenticated' },
    })
    expect(fWithHint.realmAccounts.login).toHaveBeenLastCalledWith(
      expect.objectContaining({ username: 'legacy.owner@example.test', password: 'pw', siteId: 'solov-api' }),
    )

    // 若无属于该账号的邮箱提示（即使传不带 @ 的昵称或留空），直接拒绝 INVALID_INPUT 且不调 realmAccounts.login。
    const fNoEmail = createAccountFixture('solov-api')
    cleanups.push(() => fNoEmail.adapter.dispose())
    fNoEmail.state.authenticated = true
    fNoEmail.state.account = { userId: 404, username: 'nickname-only', group: null, role: 1, quota: 10, usedQuota: 0 }
    fNoEmail.adapter.onSessionChanged()
    fNoEmail.state.authenticated = false
    fNoEmail.state.account = null
    fNoEmail.state.revision += 1
    fNoEmail.adapter.onSessionChanged()

    fNoEmail.realmAccounts.login.mockClear()
    await expect(fNoEmail.service.reauthenticate({ loginPassword: 'pw' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', customerMessage: '请输入当前账号对应的登录邮箱。' },
    })
    await expect(fNoEmail.service.reauthenticate({ identifier: 'nickname-only', loginPassword: 'pw' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', customerMessage: '请输入当前账号对应的登录邮箱。' },
    })
    expect(fNoEmail.realmAccounts.login).not.toHaveBeenCalled()
  })

  it('2692-5: opens the part-2/3 capabilities the backend reports, and keeps code login and human-check registration closed', async () => {
    const f = createAccountFixture('solov')
    cleanups.push(() => f.adapter.dispose())

    f.state.xmStatus = createStatus({
      registerEnabled: true,
      passwordRegisterEnabled: true,
      emailVerificationEnabled: true,
    })

    const caps = await f.service.getCapabilities()
    expect(caps).toMatchObject({
      ok: true,
      data: {
        capabilities: {
          supportsPasswordLogin: true,
          supportsTwoFactorLogin: true,
          supportsPersistentSession: true,
          supportsRememberLogin: true,
          supportsVerificationCodeLogin: false,
          supportsRegistration: true,
          requiresRegistrationEmailCode: true,
          supportsPasswordReset: true,
          supportsSavedAccountSwitch: true,
          supportsDisplayNameUpdate: true,
          supportsChangePassword: true,
          supportsLoginDevices: true,
        },
      },
    })
    await expect(f.service.getSession()).resolves.toMatchObject({
      ok: true,
      data: {
        capabilities: {
          supportsRegistration: true,
          requiresRegistrationEmailCode: true,
          supportsPasswordReset: true,
          supportsSavedAccountSwitch: true,
          supportsDisplayNameUpdate: true,
          supportsChangePassword: true,
          supportsLoginDevices: true,
        },
      },
    })
    expect(f.getStatus).toHaveBeenCalledTimes(1)

    f.state.xmStatus = createStatus({ turnstileCheckEnabled: true })
    await expect(f.service.getCapabilities()).resolves.toMatchObject({
      ok: true,
      data: { capabilities: { supportsRegistration: false, requiresRegistrationEmailCode: false, supportsVerificationCodeLogin: false } },
    })
  })

  it('2692-6: preserves exact networkFailureMessages per reason without detail parentheses and maps serviceUnavailable/UNAVAILABLE to retryable SERVER_ERROR', async () => {
    const f = createAccountFixture('solov')
    cleanups.push(() => f.adapter.dispose())

    const allReasons: NetworkFailureReason[] = [
      'offline',
      'dns',
      'tls',
      'certDate',
      'proxy',
      'refused',
      'timeout',
      'intercepted',
      'serviceUnavailable',
    ]

    for (const reason of allReasons) {
      f.realmAccounts.login.mockRejectedValueOnce(new NewApiNetworkError(reason, 'sensitive-internal-detail'))
      const res = await f.service.login({ identifier: 'a@example.test', loginPassword: 'pw' })
      const expectedCode = reason === 'serviceUnavailable' ? 'SERVER_ERROR' : 'NETWORK_ERROR'
      expect(res).toEqual({
        ok: false,
        error: {
          code: expectedCode,
          customerMessage: networkFailureMessages[reason],
          retryable: true,
          actionHint: 'retry',
        },
      })
      expect(JSON.stringify(res)).not.toContain('sensitive-internal-detail')
    }

    // 代理需要账密认证时保留专属文案且同样剥离括号细节。
    f.realmAccounts.login.mockRejectedValueOnce(new NewApiNetworkError('proxy', 'sensitive-proxy-host', proxyAuthRequiredMessage))
    const proxyAuthRes = await f.service.login({ identifier: 'a@example.test', loginPassword: 'pw' })
    expect(proxyAuthRes).toEqual({
      ok: false,
      error: {
        code: 'NETWORK_ERROR',
        customerMessage: proxyAuthRequiredMessage,
        retryable: true,
        actionHint: 'retry',
      },
    })
    expect(JSON.stringify(proxyAuthRes)).not.toContain('sensitive-proxy-host')

    // RealmAccountError('UNAVAILABLE') 归类为可重试 SERVER_ERROR。
    f.realmAccounts.login.mockRejectedValueOnce(new RealmAccountError('UNAVAILABLE'))
    await expect(f.service.login({ identifier: 'a@example.test', loginPassword: 'pw' })).resolves.toEqual({
      ok: false,
      error: {
        code: 'SERVER_ERROR',
        customerMessage: networkFailureMessages.serviceUnavailable,
        retryable: true,
        actionHint: 'retry',
      },
    })
  })

  it('says apart a refused keychain, a full disk and any other unreadable account store', () => {
    const refused = new RealmVaultStorageError('availability')
    expect(toAccountFailure(refused, { platform: 'darwin' })).toEqual({
      ok: false,
      error: { code: 'SERVER_ERROR', customerMessage: macKeychainRefusedMessage, retryable: false, actionHint: 'restart-app' },
    })
    const full = toAccountFailure(new RealmVaultStorageError('write', true), { platform: 'darwin' })
    expect(full).toMatchObject({ ok: false, error: { customerMessage: accountDiskFullMessage } })
    const unreadable = toAccountFailure(new RealmVaultStorageError('read'), { platform: 'darwin' })
    expect(unreadable).toMatchObject({ ok: false, error: { customerMessage: accountStorageUnreadableMessage } })
    // 钥匙串只有 Mac 有，Windows 上不能叫客户去点「始终允许」。
    expect(toAccountFailure(refused, { platform: 'win32' })).toEqual(unreadable)
    for (const result of [full, unreadable]) expect(result).not.toHaveProperty('error.actionHint')
  })

  it('uses the same words as the classic login box', async () => {
    const classic = await readFile(join(__dirname, '../../src/renderer-v2/features/auth/state.ts'), 'utf8')
    expect(classic).toContain(`'${macKeychainRefusedMessage}'`)
    expect(classic).toContain(`'${accountDiskFullMessage}'`)
  })

  it('2692-7: auto-expires pending two-factor challenge on timer without getSession read, cancels timer on dispose, and clears pendingTwoFactor on STORAGE/PROTOCOL failure', async () => {
    // Part A: 假时钟验证不经 getSession() 读盘也能到点自动清零并推 session-changed。
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-12-26T09:00:00.000Z'))

    let timerRevision = 1
    const timerAdapter = createAccountAdapter({
      realmAccounts: {
        getSiteId: () => 'solov',
        assertReady: () => undefined,
        login: async () => {
          throw new NewApiTwoFactorRequiredError('flow-timer', Date.now() + 30_000)
        },
        cancelTwoFactorLogin: () => undefined,
        completeTwoFactorLogin: async () => {
          throw new NewApiTwoFactorExpiredError()
        },
        logout: async () => undefined,
        client: {
          getActiveSiteId: () => 'solov',
          getSessionRevision: () => timerRevision,
          getStatus: async () => createStatus(),
          capabilities: {
            supportsRegistration: true,
            supportsPasswordReset: true,
            supportsProfileUpdate: true,
            supportsSessionManagement: true,
            supportsAccountSession: true,
          },
          getSessionState: () => ({ authenticated: false, account: null }),
        },
      },
      credentialsStore: () => undefined,
      supportsRememberLogin: () => false,
    })
    cleanups.push(() => timerAdapter.dispose())

    const timerEvents: AccountDomainEvent[] = []
    timerAdapter.service.subscribe(event => timerEvents.push(event))

    await expect(
      timerAdapter.service.login({ identifier: 'timer@example.test', loginPassword: 'pw', rememberLogin: false }),
    ).resolves.toMatchObject({ ok: true, data: { status: 'two-factor-required' } })
    timerEvents.length = 0

    // 不调用 getSession()，仅推进时钟跨过 30s 有效期。
    await vi.advanceTimersByTimeAsync(30_001)
    expect(timerEvents.map(event => event.type)).toEqual(['session-changed'])
    expect(timerEvents[0]).toMatchObject({
      type: 'session-changed',
      session: { pendingTwoFactor: null },
    })

    // 再次发起 2FA 后在到期前调用 dispose()，到点不应再发事件或抛异常。
    timerRevision += 1
    await timerAdapter.service.login({ identifier: 'timer@example.test', loginPassword: 'pw', rememberLogin: false })
    timerEvents.length = 0
    timerAdapter.dispose()
    await vi.advanceTimersByTimeAsync(35_000)
    expect(timerEvents).toHaveLength(0)

    vi.useRealTimers()

    // Part B: completeTwoFactorLogin 因 PROTOCOL / 真实 STORAGE 失败时，必须立即清除待验挑战并推送新代次与 null。
    const mockFixture = createAccountFixture('solov')
    cleanups.push(() => mockFixture.adapter.dispose())
    mockFixture.realmAccounts.login.mockRejectedValueOnce(new NewApiTwoFactorRequiredError('flow-proto', mockFixture.state.nowMs + 60_000))
    await mockFixture.service.login({ identifier: 'proto@example.test', loginPassword: 'pw' })
    mockFixture.events.length = 0
    mockFixture.realmAccounts.completeTwoFactorLogin.mockRejectedValueOnce(new RealmAccountError('PROTOCOL'))
    await expect(mockFixture.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'SERVER_ERROR' },
    })
    expect(mockFixture.events[0]).toMatchObject({ type: 'session-changed', session: { pendingTwoFactor: null } })
    await expect(mockFixture.service.getSession()).resolves.toMatchObject({ ok: true, data: { pendingTwoFactor: null } })

    // 真实 createRealmAccountService 在 promote 阶段写入 vault 失败抛出 STORAGE 时同样清零 pendingTwoFactor。
    const realFixture = createRealServiceAdapterFixture()
    cleanups.push(() => {
      realFixture.unsubscribe()
      realFixture.adapter.dispose()
    })
    await expect(realFixture.service.login({ identifier: 'a@example.test', loginPassword: 'needs-2fa' })).resolves.toMatchObject({
      ok: true,
      data: { status: 'two-factor-required' },
    })
    realFixture.vaultDisk.setFailWrites(true)
    realFixture.events.length = 0
    await expect(realFixture.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'SERVER_ERROR' },
    })
    expect(realFixture.events.map(event => event.type)).toEqual(['account-scope-reset', 'session-changed'])
    expect(realFixture.events[1]).toMatchObject({ type: 'session-changed', session: { pendingTwoFactor: null } })
    await expect(realFixture.service.getSession()).resolves.toMatchObject({ ok: true, data: { pendingTwoFactor: null } })
  })
})
