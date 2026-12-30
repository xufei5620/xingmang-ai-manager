import { describe, expect, it, vi } from 'vitest'
import { createFakeConversations } from './automations/fake-conversations.test-support'
import { createAutomationService } from './automations/service'
import type { AutomationState } from './automations/store'
import { createMailBench, mailFrom } from './mail/mail-service.test-support'
import { createRealmAccountService, type RealmAccountServiceOptions, type RealmAccountSiteId } from './realm-account-service'
import { createRealmAccountVault, createSessionRealmAccountVault, realmVaultKeyStoreRefusedMessage, RealmVaultStorageError, type RealmVaultStorage } from './realm-account-vault'
import { parseRealmSavedAccount, RealmAccountError, type RealmSavedAccount } from './realm-account'
import type { RelayBackendCapabilities, RelayBackendClient } from './relay-backend'
import type { NewApiLoginInput, NewApiSessionState } from './new-api-client'
import { NewApiLoginRejectedError, NewApiNetworkError, NewApiTwoFactorExpiredError, NewApiTwoFactorRequiredError } from './new-api-client'
import { savedAccountId } from './saved-accounts'
import { noteRequestDiagnostics, requestDiagnosticsOf } from './request-diagnostics'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
function saved(siteId: RealmAccountSiteId = 'solov', userId = '7', token = 'test-original'): RealmSavedAccount {
  return parseRealmSavedAccount({ version: 2, realmId: siteId === 'solov' ? 'xm-account' : 'api-account',
    userId, username: 'same@example.test', origin: siteId === 'solov' ? 'https://xm.solov.cc' : 'https://api.solov.cc',
    credential: siteId === 'solov' ? { kind: 'new-api', cookies: [`session=${token}`] }
      : { kind: 'sub2api', accessToken: token, refreshToken: 'test-refresh', expiresAt: null } })
}
function vaultFixture() {
  let content: string | null = null
  let backup: string | null = null
  let fail = false
  let available = true
  // Crypto correctness is covered by realm-account-vault.test.ts; this
  // fixture exposes the durable document so failure atomicity is observable.
  const storage: RealmVaultStorage = {
    isEncryptionAvailable: () => available, encryptString: (text) => Buffer.from(text),
    decryptString: (value) => {
      const plaintext = Buffer.from(value).toString('utf8')
      if (plaintext === 'test-unreadable-ciphertext') throw new Error('authentication tag mismatch')
      return plaintext
    }, read: async () => content,
    writeAtomic: async (value) => { if (fail) throw new Error('disk failure'); content = value },
    recoverAtomic: async (expected, replacement) => {
      if (fail || content !== expected) throw new Error('recovery failed')
      backup = content
      content = replacement
    },
  }
  return { vault: createRealmAccountVault(storage), reopen: () => createRealmAccountVault(storage), content: () => content, backup: () => backup,
    corrupt: (value = Buffer.from('test-unreadable-ciphertext').toString('base64')) => { content = value },
    fail: (value: boolean) => { fail = value }, available: (value: boolean) => { available = value } }
}
const capabilities: RelayBackendCapabilities = {
  supportsRegistration: true, supportsPasswordReset: true, supportsKeyManagement: true, supportsUsage: true,
  supportsBilling: true, supportsSubscriptions: true, supportsProfileUpdate: true, supportsSessionManagement: true,
  supportsAutoKeyProvision: true, supportsAccountSession: true,
}
function fixture(overrides: Partial<RealmAccountServiceOptions> = {}) {
  const disk = vaultFixture()
  let authenticationPolicy: (siteId: RealmAccountSiteId, input: NewApiLoginInput) => void = () => undefined
  let restoredIdentity: (siteId: RealmAccountSiteId, value: RealmSavedAccount) => RealmSavedAccount
    = (siteId, value) => saved(siteId, value.userId, 'test-rotated-once')
  let loginToken = 'test-original'
  const clients: Array<{
    siteId: RealmAccountSiteId
    client: RelayBackendClient
    restore: ReturnType<typeof vi.fn>
    emit(value: RealmSavedAccount | null): void
    failLogin: boolean
    restoreError: Error | null
    restoreValid: boolean
    balance: () => Promise<unknown>
    serverSessionsEnded: Array<string | null>
    savedSessionsEnded: RealmSavedAccount[]
  }> = []
  const createClient: RealmAccountServiceOptions['createClient'] = (siteId, callback) => {
    let current: RealmSavedAccount | null = null
    const state = (): NewApiSessionState => ({ authenticated: current !== null,
      account: current ? { userId: Number(current.userId), username: current.username, group: null, role: null, quota: 100, usedQuota: 0 } : null })
    const emit = (value: RealmSavedAccount | null) => { current = value; callback(value) }
    const client = {
      capabilities, getSessionState: state, getBalance: () => item.balance(),
      getStatus: vi.fn(async () => ({ siteId })), register: vi.fn(async () => undefined),
      sendPasswordResetEmail: vi.fn(async () => { if (siteId === 'solov-api') throw new RealmAccountError('UNSUPPORTED') }),
      resetPassword: vi.fn(async () => { if (siteId === 'solov-api') throw new RealmAccountError('UNSUPPORTED'); return { newPassword: 'test-new-password' } }),
      getLegalDocument: vi.fn(async () => ({ siteId })),
      changePassword: vi.fn(async () => { emit(null); return { changed: true } }),
      revokeLoginSession: vi.fn(async () => { emit(null); return { revoked: true, current: true } }),
      login: vi.fn(async (input: NewApiLoginInput) => {
        authenticationPolicy(siteId, input)
        if (item.failLogin || input.password === 'bad') throw new RealmAccountError('UNAUTHORIZED')
        if (input.password === 'needs-2fa') throw new NewApiTwoFactorRequiredError(`flow-${siteId}`, Date.now() + 300_000)
        emit(saved(siteId, input.username === '8' ? '8' : '7', loginToken))
        return { account: state().account!, accessExpiresAt: null }
      }),
      completeTwoFactorLogin: vi.fn(async ({ code }: { flowToken: string; code: string }) => {
        if (code === 'wrong') throw new Error('验证码错误或已过期，请输入验证器中的最新验证码后重试')
        if (code === 'expired') throw new NewApiTwoFactorExpiredError()
        emit(saved(siteId, '7', loginToken))
        return { account: state().account!, accessExpiresAt: null }
      }),
      logout: vi.fn(() => emit(null)),
      // Records the identity it would revoke at call time, like the real client
      // capturing its credentials synchronously before any await.
      endServerSession: vi.fn(async () => { item.serverSessionsEnded.push(current ? current.userId : null) }),
      getPersistableSession: () => current?.credential.kind === 'new-api'
        ? { userId: Number(current.userId), cookies: [...current.credential.cookies] } : null,
    } as unknown as RelayBackendClient
    const restore = vi.fn(async (value: RealmSavedAccount) => {
      if (item.restoreError) throw item.restoreError
      if (!item.restoreValid) return false
      emit(restoredIdentity(siteId, value))
      return true
    })
    const item = { siteId, client, restore, emit, failLogin: false, restoreError: null as Error | null,
      restoreValid: true, balance: async (): Promise<unknown> => ({ quota: 100 }), serverSessionsEnded: [] as Array<string | null>,
      savedSessionsEnded: [] as RealmSavedAccount[] }
    clients.push(item)
    const endSavedSession = vi.fn(async (value: RealmSavedAccount) => { item.savedSessionsEnded.push(value) })
    // Lends a header derived from the credential this handle holds right now, like the real handles.
    async function withServiceAuthorization<T>(call: (headers: Readonly<Record<string, string>>) => Promise<T>): Promise<T> {
      const credential = current?.credential
      if (!credential) throw new Error('not signed in')
      return call({ Authorization: credential.kind === 'sub2api' ? `Bearer ${credential.accessToken}` : credential.cookies.join('; ') })
    }
    return { client, restore, getSavedAccount: () => current, endSavedSession, withServiceAuthorization }
  }
  const quiesce = vi.fn(async (): Promise<void> => undefined)
  const options = { ...disk, createClient, quiesce, ...overrides }
  const service = createRealmAccountService(options)
  return { ...disk, options, clients, service, quiesce,
    authenticationPolicy: (policy: typeof authenticationPolicy) => { authenticationPolicy = policy },
    restoredIdentity: (policy: typeof restoredIdentity) => { restoredIdentity = policy },
    loginToken: (token: string) => { loginToken = token } }
}
const login = { username: 'same@example.test', password: 'test-password', siteId: 'solov' as const }

function rejectRestore(f: ReturnType<typeof fixture>, failure: 'invalid' | 'unauthorized' | 'offline') {
  const create = f.options.createClient
  f.options.createClient = (site, callback) => {
    const handle = create(site, callback)
    const client = f.clients.at(-1)!
    if (failure === 'invalid') client.restoreValid = false
    else client.restoreError = new RealmAccountError(failure === 'offline' ? 'NETWORK' : 'UNAUTHORIZED')
    return handle
  }
}

describe('realm account service', () => {
  it('promotes the real login client without a second refresh or restore', async () => {
    const f = fixture()
    const proxy = f.service.client
    const result = await f.service.login(login)
    expect(result.siteId).toBe('solov')
    expect(result.realmId).toBe('xm-account')
    expect(proxy).toBe(f.service.client)
    expect(f.clients[1].restore).not.toHaveBeenCalled()
    expect(f.clients[1].client.logout).not.toHaveBeenCalled()
    expect((await f.vault.active())?.credential).toEqual(saved().credential)
    expect(proxy.getSessionState().account?.userId).toBe(7)
  })
  it('keeps equal emails and user ids separate across the two backends', async () => {
    const f = fixture()
    await f.service.login(login)
    await f.service.login({ ...login, siteId: 'solov-api' })
    const summaries = await f.service.listSavedAccounts()
    expect(summaries.map((entry) => entry.id)).toEqual([
      savedAccountId('https://xm.solov.cc', 7), savedAccountId('https://api.solov.cc', 7),
    ])
    expect(JSON.stringify(summaries)).not.toMatch(/credential|cookie|accessToken|test-original/)
    expect(f.service.client.getActiveSiteId?.()).toBe('solov-api')
    const restored = await f.service.switchSavedAccount(summaries[0].id)
    expect(restored.siteId).toBe('solov')
    expect(f.clients[3].restore).toHaveBeenCalledTimes(1)
    expect((await f.vault.active())?.credential).toEqual(saved('solov', '7', 'test-rotated-once').credential)
  })
  it('leaves the active client and bytes unchanged after a failed commit', async () => {
    const f = fixture()
    await f.service.login(login)
    const original = f.content()
    const client = f.clients[1].client
    f.fail(true)
    await expect(f.service.login({ ...login, siteId: 'solov-api' })).rejects.toMatchObject({ code: 'STORAGE' })
    expect(f.content()).toBe(original)
    expect(f.service.getSiteId()).toBe('solov')
    expect(client.logout).not.toHaveBeenCalled()
    expect(f.clients[2].client.logout).toHaveBeenCalledTimes(1)
    f.fail(false)
    await expect(f.service.client.getBalance()).resolves.toEqual({ quota: 100 })
  })
  it('never sends credentials to a fallback backend after a login failure', async () => {
    const f = fixture()
    await f.service.login(login)
    await expect(f.service.login({ ...login, siteId: 'solov-api', password: 'bad' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(f.clients.map((entry) => entry.siteId)).toEqual(['solov', 'solov', 'solov-api'])
    expect(f.service.getSiteId()).toBe('solov')
  })
  for (const siteId of ['solov', 'solov-api'] as const) it(`never falls back after explicit ${siteId} password rejection`, async () => {
    const f = fixture()
    await f.service.login({ ...login, siteId: siteId === 'solov' ? 'solov-api' : 'solov' })
    const original = f.content()
    const before = f.clients.length
    f.authenticationPolicy(() => { throw new NewApiLoginRejectedError() })
    await expect(f.service.login({ ...login, siteId })).rejects.toBeInstanceOf(NewApiLoginRejectedError)
    expect(f.clients.slice(before).map((entry) => entry.siteId)).toEqual([siteId])
    expect(f.content()).toBe(original)
  })
  it('keeps an existing login during an explicitly selected account 2FA challenge', async () => {
    const f = fixture()
    await f.service.login(login)
    const original = f.content()
    f.authenticationPolicy(() => { throw new RealmAccountError('TWO_FACTOR_REQUIRED') })
    await expect(f.service.login({ ...login, siteId: 'solov-api' })).rejects.toMatchObject({ code: 'TWO_FACTOR_REQUIRED' })
    expect(f.content()).toBe(original)
    expect(f.service.getSiteId()).toBe('solov')
    expect(f.clients[1].client.logout).not.toHaveBeenCalled()
    expect(f.clients[2].client.logout).toHaveBeenCalledOnce()
  })
  it('finishes a two-factor login with the flow token it kept in memory', async () => {
    const f = fixture()
    await expect(f.service.login({ ...login, password: 'needs-2fa' })).rejects.toBeInstanceOf(NewApiTwoFactorRequiredError)
    expect(await f.vault.active()).toBeNull()
    await expect(f.service.completeTwoFactorLogin('wrong')).rejects.toThrow('验证码错误')
    const result = await f.service.completeTwoFactorLogin('123456')
    expect(result).toMatchObject({ siteId: 'solov', realmId: 'xm-account', account: { userId: 7 } })
    const second = f.clients[f.clients.length - 1]
    expect(second.client.completeTwoFactorLogin).toHaveBeenLastCalledWith({ flowToken: 'flow-solov', code: '123456' })
    expect(f.service.client.getSessionState().account?.userId).toBe(7)
    expect((await f.vault.active())?.credential).toEqual(saved().credential)
    expect(await f.service.latestLoginHint()).toMatchObject({ identifier: login.username })
    // One challenge, one login: the flow is gone once it has been used.
    await expect(f.service.completeTwoFactorLogin('123456')).rejects.toBeInstanceOf(NewApiTwoFactorExpiredError)
  })
  // 登录日志要记这一次走的哪条线路（三线路 7b）：账号客户端挂在结果上的诊断，换成带站点的新对象时跟着带过去。
  it('passes the line a login and its second step went through on to the result it hands back', async () => {
    const f = fixture()
    const service = createRealmAccountService({ ...f.options, createClient: (siteId, callback) => {
      const created = f.options.createClient(siteId, callback)
      const login = created.client.login.bind(created.client)
      const complete = created.client.completeTwoFactorLogin!.bind(created.client)
      created.client.login = async (input) => {
        const result = await login(input)
        noteRequestDiagnostics(result, { line: 'direct', status: 200, requestId: 'req-realm-1' })
        return result
      }
      created.client.completeTwoFactorLogin = async (input) => {
        const result = await complete(input)
        noteRequestDiagnostics(result, { line: 'primary', status: 200 })
        return result
      }
      return created
    } })
    const signedIn = await service.login(login)
    expect(signedIn.siteId).toBe('solov')
    expect(requestDiagnosticsOf(signedIn)).toEqual({ line: 'direct', status: 200, requestId: 'req-realm-1' })
    await expect(service.login({ ...login, password: 'needs-2fa' })).rejects.toBeInstanceOf(NewApiTwoFactorRequiredError)
    expect(requestDiagnosticsOf(await service.completeTwoFactorLogin('123456'))).toEqual({ line: 'primary', status: 200 })
  })
  it('asks for the password again when no challenge is waiting or the server expired it', async () => {
    const f = fixture()
    await expect(f.service.completeTwoFactorLogin('123456')).rejects.toBeInstanceOf(NewApiTwoFactorExpiredError)
    await expect(f.service.login({ ...login, password: 'needs-2fa' })).rejects.toBeInstanceOf(NewApiTwoFactorRequiredError)
    await expect(f.service.completeTwoFactorLogin('expired')).rejects.toBeInstanceOf(NewApiTwoFactorExpiredError)
    await expect(f.service.completeTwoFactorLogin('123456')).rejects.toBeInstanceOf(NewApiTwoFactorExpiredError)
    expect(await f.vault.active()).toBeNull()
  })
  it('drops a waiting challenge when a later password login fails', async () => {
    const f = fixture()
    await expect(f.service.login({ ...login, password: 'needs-2fa' })).rejects.toBeInstanceOf(NewApiTwoFactorRequiredError)
    await expect(f.service.login({ ...login, password: 'bad' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(f.service.completeTwoFactorLogin('123456')).rejects.toBeInstanceOf(NewApiTwoFactorExpiredError)
  })
  it('drops a challenge after its five minutes even without asking the server', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      const f = fixture()
      await expect(f.service.login({ ...login, password: 'needs-2fa' })).rejects.toBeInstanceOf(NewApiTwoFactorRequiredError)
      vi.setSystemTime(1_000_000 + 300_001)
      const calls = f.clients.length
      await expect(f.service.completeTwoFactorLogin('123456')).rejects.toBeInstanceOf(NewApiTwoFactorExpiredError)
      expect(f.clients.length).toBe(calls)
    } finally { vi.useRealTimers() }
  })
  it('does not silently route historical account recovery to the primary account', async () => {
    const f = fixture()
    await f.service.login({ ...login, siteId: 'solov-api' })
    const original = f.content()
    const before = f.clients.length
    await expect(f.service.client.sendPasswordResetEmail(login.username)).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    await expect(f.service.client.resetPassword({ email: login.username, token: 'test-reset' })).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    expect(f.clients).toHaveLength(before)
    expect(f.content()).toBe(original)
    await expect(f.service.getPublicClient('solov').sendPasswordResetEmail(login.username)).resolves.toBeUndefined()
    expect(f.clients.at(-1)!.siteId).toBe('solov')
    expect(f.service.getSiteId()).toBe('solov-api')
    expect(f.content()).toBe(original)
  })
  it('waits for real quiescence and rejects new business or concurrent transitions', async () => {
    const gate = deferred<void>()
    const f = fixture({ quiesce: () => gate.promise })
    const pending = f.service.login(login)
    expect(() => f.service.assertReady()).toThrow(RealmAccountError)
    await expect(f.service.client.getBalance()).rejects.toMatchObject({ code: 'BUSY' })
    await expect(f.service.logout()).rejects.toMatchObject({ code: 'BUSY' })
    await expect(f.service.login({ ...login, siteId: 'solov-api' })).rejects.toMatchObject({ code: 'BUSY' })
    expect(f.clients).toHaveLength(1)
    expect(f.service.client.getSessionState().authenticated).toBe(false)
    gate.resolve()
    await pending
    expect(f.clients).toHaveLength(2)
    expect(() => f.service.assertReady()).not.toThrow()
  })
  it('does not prepare a candidate after quiescence has timed out', async () => {
    const gate = deferred<void>()
    const f = fixture({ quiesce: () => gate.promise, prepareTimeoutMs: 10 })
    await expect(f.service.login(login)).rejects.toMatchObject({ code: 'TIMEOUT' })
    gate.resolve()
    await Promise.resolve()
    expect(f.clients).toHaveLength(1)
    expect(f.service.client.getSessionState().authenticated).toBe(false)
    expect(await f.vault.active()).toBeNull()
  })
  // 0.2.25 总单第 72 项（11-18 复核 D25）：收尾等了 27 秒，登录 5 秒回话。
  function withSlowLogin(f: ReturnType<typeof fixture>, answered: Promise<void>, overrides: Partial<RealmAccountServiceOptions>) {
    return createRealmAccountService({ ...f.options, ...overrides, createClient: (siteId, callback) => {
      const result = f.options.createClient(siteId, callback)
      const original = vi.mocked(result.client.login).getMockImplementation()!
      vi.mocked(result.client.login).mockImplementation(async (input) => { await answered; return original(input) })
      return result
    } })
  }
  it('gives the login request a budget of its own after a slow quiesce', async () => {
    vi.useFakeTimers()
    try {
      const drained = deferred<void>()
      const answered = deferred<void>()
      const f = fixture()
      const service = withSlowLogin(f, answered.promise, { quiesce: () => drained.promise, prepareTimeoutMs: 30000 })
      const outcome = service.login(login).then((result) => result, (error: unknown) => error)
      await vi.advanceTimersByTimeAsync(27000)
      drained.resolve()
      await vi.advanceTimersByTimeAsync(5000)
      answered.resolve()
      expect(await outcome).toMatchObject({ siteId: 'solov', account: { userId: 7 } })
      expect(service.client.getSessionState().account?.userId).toBe(7)
      expect((await f.vault.active())?.userId).toBe('7')
    } finally { vi.useRealTimers() }
  })
  it('still times out a login request that outlives its own budget and keeps nothing it answers late', async () => {
    vi.useFakeTimers()
    try {
      const answered = deferred<void>()
      const f = fixture()
      const service = withSlowLogin(f, answered.promise, { prepareTimeoutMs: 30000 })
      const outcome = service.login(login).then((result) => result, (error: unknown) => error)
      await vi.advanceTimersByTimeAsync(30000)
      expect(await outcome).toMatchObject({ code: 'TIMEOUT' })
      const candidate = f.clients[f.clients.length - 1]
      expect(candidate.client.logout).toHaveBeenCalledOnce()
      answered.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(service.client.getSessionState().authenticated).toBe(false)
      expect(await f.vault.active()).toBeNull()
      expect(() => service.assertReady()).not.toThrow()
    } finally { vi.useRealTimers() }
  })
  for (const reject of [false, true]) it(`rejects stale ${reject ? 'errors' : 'values'} after a backend switch`, async () => {
    const f = fixture()
    await f.service.login(login)
    const gate = deferred<unknown>()
    f.clients[1].balance = () => gate.promise
    const pending = f.service.client.getBalance()
    await f.service.login({ ...login, siteId: 'solov-api' })
    if (reject) gate.reject(new Error('old private account error'))
    else gate.resolve({ quota: 1 })
    await expect(pending).rejects.toMatchObject({ code: 'STALE' })
  })
  it('increments the global revision for the same account login and failed attempts', async () => {
    const f = fixture()
    await f.service.login(login)
    const before = f.service.client.getSessionRevision!()
    const gate = deferred<unknown>()
    f.clients[1].balance = () => gate.promise
    const pending = f.service.client.getBalance()
    await f.service.login(login)
    expect(f.service.client.getSessionRevision!()).toBeGreaterThan(before)
    gate.resolve({ quota: 1 })
    await expect(pending).rejects.toMatchObject({ code: 'STALE' })
    const next = f.service.client.getSessionRevision!()
    await expect(f.service.login({ ...login, password: 'bad' })).rejects.toThrow()
    expect(f.service.client.getSessionRevision!()).toBeGreaterThan(next)
  })
  it('binds retained proxy functions to the client active when invoked', async () => {
    const f = fixture()
    const balance = f.service.client.getBalance
    await f.service.login({ ...login, siteId: 'solov-api' })
    f.clients[1].balance = async () => ({ quota: 8 })
    await expect(balance()).resolves.toEqual({ quota: 8 })
  })
  it('updates refresh credentials without activating a detached account', async () => {
    const f = fixture()
    await f.service.login(login)
    const originalRevision = f.service.client.getSessionRevision!()
    f.clients[1].emit(saved('solov', '7', 'test-new-cookie'))
    await f.service.client.getBalance()
    expect(f.service.client.getSessionRevision!()).toBe(originalRevision)
    expect((await f.vault.active())?.credential).toEqual(saved('solov', '7', 'test-new-cookie').credential)
    await f.service.login({ ...login, siteId: 'solov-api' })
    f.clients[1].emit(saved('solov', '7', 'test-late-cookie'))
    await f.service.client.getBalance()
    expect((await f.vault.active())?.realmId).toBe('api-account')
    expect((await f.vault.get(saved()))?.credential).toEqual(saved('solov', '7', 'test-new-cookie').credential)
  })
  it('surfaces refresh persistence failures and allows a later recovery login', async () => {
    const f = fixture()
    await f.service.login(login)
    f.fail(true)
    f.clients[1].balance = async () => { f.clients[1].emit(saved('solov', '7', 'test-new-cookie')); return { quota: 10 } }
    await expect(f.service.client.getBalance()).rejects.toMatchObject({ code: 'STORAGE' })
    f.fail(false)
    await expect(f.service.login(login)).resolves.toMatchObject({ siteId: 'solov' })
  })
  it('retains a cookie rotated while quiescing even when the candidate login fails', async () => {
    const f = fixture()
    await f.service.login(login)
    const gate = deferred<void>()
    f.quiesce.mockImplementationOnce(() => gate.promise)
    const pending = f.service.login({ ...login, siteId: 'solov-api', password: 'bad' })
    f.clients[1].emit(saved('solov', '7', 'test-during-quiescence'))
    gate.resolve()
    await expect(pending).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect((await f.vault.active())?.credential).toEqual(saved('solov', '7', 'test-during-quiescence').credential)
  })
  it('does not overwrite a same-owner candidate with a late refresh during its commit', async () => {
    const f = fixture()
    await f.service.login(login)
    f.options.vault = { ...f.vault, activate: async (candidate) => {
      const pending = f.vault.activate(candidate)
      f.clients[1].emit(saved('solov', '7', 'test-late-old-cookie'))
      await pending
    } }
    await f.service.login(login)
    expect((await f.vault.active())?.credential).toEqual(saved().credential)
    expect(f.service.client.getSessionState().authenticated).toBe(true)
  })
  it('does not let change-listener errors turn a committed login into failure', async () => {
    const f = fixture({ onChanged: () => { throw new Error('window already destroyed') } })
    await expect(f.service.login(login)).resolves.toMatchObject({ siteId: 'solov' })
    expect((await f.vault.active())?.userId).toBe('7')
    expect(f.service.client.getSessionState().authenticated).toBe(true)
  })
  it('tells the host when every transition has ended, after the change notice and once ready, but not for a busy rejection', async () => {
    const events: string[] = []
    let assertReady = () => undefined as void
    const gate = deferred<void>()
    let held = false
    const f = fixture({
      quiesce: () => held ? gate.promise : Promise.resolve(),
      onChanged: () => { events.push('changed') },
      onTransitionSettled: () => {
        try { assertReady(); events.push('settled') } catch { events.push('settled-busy') }
      },
    })
    assertReady = f.service.assertReady
    await f.service.login(login)
    expect(events).toEqual(['changed', 'settled'])
    events.length = 0
    await expect(f.service.login({ ...login, password: 'bad' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(events).toEqual(['settled'])
    events.length = 0
    held = true
    const pending = f.service.logout()
    await expect(f.service.login(login)).rejects.toMatchObject({ code: 'BUSY' })
    expect(events).toEqual([])
    gate.resolve()
    await pending
    expect(events).toEqual(['changed', 'settled'])
  })
  it('does not let a settle-listener error turn a finished transition into failure', async () => {
    const f = fixture({ onTransitionSettled: () => { throw new Error('window already destroyed') } })
    await expect(f.service.login(login)).resolves.toMatchObject({ siteId: 'solov' })
    await expect(f.service.login({ ...login, password: 'bad' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(f.service.client.getSessionState().authenticated).toBe(true)
  })
  it('notifies committed identity changes only after business operations are ready', async () => {
    const observed: boolean[] = []
    let assertReady = () => undefined as void
    const f = fixture({ onChanged: () => {
      try { assertReady(); observed.push(true) } catch { observed.push(false) }
    } })
    assertReady = f.service.assertReady
    await f.service.login(login)
    await f.service.login({ ...login, siteId: 'solov-api' })
    await f.service.logout()
    expect(observed).toEqual([true, true, true])
  })
  it.each(['solov', 'solov-api'] as const)('notifies expiry before a failed sign-out write on %s', async (siteId) => {
    const onChanged = vi.fn()
    const f = fixture({ onChanged })
    await f.service.login({ ...login, siteId })
    onChanged.mockClear()
    f.fail(true)
    const active = f.clients.at(-1)!
    active.emit(null)
    expect(onChanged).toHaveBeenCalledWith(siteId, expect.objectContaining({ authenticated: false }))
    await expect(f.service.client.getBalance()).rejects.toMatchObject({ code: 'STORAGE' })
    expect(onChanged).toHaveBeenCalledOnce()
    expect(await f.vault.active()).not.toBeNull()
  })

  it.each(['solov', 'solov-api'] as const)('reports only the rejected restore owner to early and late schedules on %s', async (siteId) => {
    const f = fixture()
    const record = saved(siteId)
    await f.vault.activate(record)
    const restarted = createRealmAccountService({ ...f.options, createClient: (site, callback) => {
      const handle = f.options.createClient(site, callback)
      f.clients.at(-1)!.restoreValid = false
      return handle
    } })
    const early = vi.fn()
    const late = vi.fn()
    const unsubscribe = restarted.onSessionExpired?.(early)
    await expect(restarted.restoreActive()).resolves.toBe(false)
    expect(restarted.hasExpiredRestore()).toBe(true)
    restarted.onSessionExpired?.(late)
    const owner = { realmId: record.realmId, userId: record.userId }
    expect(early.mock.calls).toEqual([[owner]])
    expect(late.mock.calls).toEqual([[owner]])
    unsubscribe?.()
    await restarted.login({ ...login, siteId })
    expect(restarted.hasExpiredRestore()).toBe(false)
    const afterLogin = vi.fn()
    restarted.onSessionExpired?.(afterLogin)
    expect(afterLogin).not.toHaveBeenCalled()
    f.clients.at(-1)!.emit(null)
    expect(early).toHaveBeenCalledOnce()
    expect(afterLogin.mock.calls).toEqual([[owner]])
  })

  it.each(['solov', 'solov-api'] as const)('skips missed schedules after a rejected %s startup and a second restart', async (siteId) => {
    const first = fixture()
    const record = saved(siteId)
    await first.vault.activate(record)
    rejectRestore(first, 'invalid')
    expect(await first.service.restoreActive()).toBe(false)
    expect(await first.vault.active()).toBeNull()

    // 没开过任务和邮箱就退出。新进程只收到上一份存档，没有上次的监听器和账号对象。
    const events: string[] = []
    const next = fixture({ vault: first.reopen(), onTransitionSettled: () => { events.push('settled') } })
    expect(await next.service.restoreActive()).toBe(false)
    next.service.onSessionExpired?.(owner => events.push(`${owner.realmId}/${owner.userId}`))
    await next.service.login({ ...login, siteId: siteId === 'solov' ? 'solov-api' : 'solov' })
    await expect(next.service.login({ ...login, siteId, password: 'bad' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(events).toEqual(['settled', 'settled', 'settled'])
    events.length = 0
    await next.service.login({ ...login, siteId })
    expect(events).toEqual([`${record.realmId}/7`, 'settled'])
    const normal = fixture({ vault: first.reopen() })
    const expired = vi.fn()
    normal.service.onSessionExpired?.(expired)
    expect(await normal.service.restoreActive()).toBe(true)
    expect(expired).not.toHaveBeenCalled()
  })

  it.each(['invalid', 'unauthorized'] as const)('remembers only the rejected saved login across restarts (%s)', async (failure) => {
    const first = fixture()
    await first.service.login(login)
    await first.service.login({ ...login, siteId: 'solov-api' })
    const [target] = await first.service.listSavedAccounts()
    rejectRestore(first, failure)
    const expired = vi.fn()
    first.service.onSessionExpired?.(expired)
    await expect(first.service.switchSavedAccount(target.id)).rejects.toMatchObject({ code: 'SAVED_EXPIRED' })
    const owner = { realmId: 'xm-account', userId: '7' }
    expect(expired.mock.calls).toEqual([[owner]])
    expect(first.service.hasExpiredRestore()).toBe(false)
    expect(await first.service.listSavedAccounts()).toHaveLength(2)

    const next = fixture({ vault: first.reopen() })
    const replay = vi.fn()
    next.service.onSessionExpired?.(replay)
    expect(await next.service.restoreActive()).toBe(true)
    expect(next.service.getSiteId()).toBe('solov-api')
    expect(replay).not.toHaveBeenCalled()
    await next.service.login(login)
    expect(replay.mock.calls).toEqual([[owner]])
  })

  it('persists logout before clearing the active client and never restores it again', async () => {
    const f = fixture()
    await f.service.login(login)
    f.fail(true)
    await expect(f.service.logout()).rejects.toMatchObject({ code: 'STORAGE' })
    expect(f.service.client.getSessionState().authenticated).toBe(true)
    f.fail(false)
    await f.service.logout()
    expect(f.service.client.getSessionState().authenticated).toBe(false)
    expect(await f.vault.active()).toBeNull()
    const restarted = createRealmAccountService(f.options)
    expect(await restarted.restoreActive()).toBe(false)
    expect(await restarted.listSavedAccounts()).toEqual([])
  })
  it('does not fall back to plaintext or temporary logged-in state without encryption', async () => {
    const f = fixture()
    f.available(false)
    // 登录框认这句换成 Mac 上「重新打开星芒、点始终允许」那段话。
    await expect(f.service.login(login)).rejects.toMatchObject({ code: 'STORAGE', message: realmVaultKeyStoreRefusedMessage })
    expect(f.service.client.getSessionState().authenticated).toBe(false)
    expect(f.content()).toBeNull()
    expect(f.clients).toHaveLength(1)
  })
  it('keeps public registration on new-api while a sub2api account is active', async () => {
    const f = fixture()
    await f.service.login({ ...login, siteId: 'solov-api' })
    await f.service.client.register({ username: 'new', email: 'new@example.test', password: 'test-password' })
    expect(f.clients[2].siteId).toBe('solov')
    expect(f.clients[2].client.register).toHaveBeenCalledOnce()
    expect(f.clients[1].client.register).not.toHaveBeenCalled()
    expect(f.service.getSiteId()).toBe('solov-api')
  })
  it('names the account being restored only while the startup restore is in flight', async () => {
    const f = fixture()
    await f.vault.activate(saved('solov-api', '42'))
    const gate = deferred<void>()
    const restarted = createRealmAccountService({ ...f.options, createClient: (siteId, callback) => {
      const result = f.options.createClient(siteId, callback)
      return { ...result, restore: async (value) => { await gate.promise; return result.restore(value) } }
    } })
    expect(restarted.restoringAccount()).toBeNull()
    const restoring = restarted.restoreActive()
    await vi.waitFor(() => expect(restarted.restoringAccount()).toEqual({ siteId: 'solov-api', userId: 42 }))
    expect(restarted.client.getSessionState().authenticated).toBe(false)
    gate.resolve()
    await expect(restoring).resolves.toBe(true)
    expect(restarted.restoringAccount()).toBeNull()
  })
  it('preserves saved sessions on network restore errors and removes explicit invalid sessions', async () => {
    for (const invalid of [false, true]) {
      const f = fixture()
      await f.vault.activate(saved('solov-api'))
      const restarted = createRealmAccountService({ ...f.options, createClient: (siteId, callback) => {
        const result = f.options.createClient(siteId, callback)
        const item = f.clients[f.clients.length - 1]
        item.restoreValid = !invalid
        item.restoreError = invalid ? null : new RealmAccountError('NETWORK')
        return result
      } })
      if (invalid) {
        await expect(restarted.restoreActive()).resolves.toBe(false)
        expect(await f.vault.active()).toBeNull()
      } else {
        await expect(restarted.restoreActive()).rejects.toMatchObject({ code: 'NETWORK' })
        expect((await f.vault.active())?.realmId).toBe('api-account')
      }
      expect(restarted.client.getSessionState().authenticated).toBe(false)
    }
  })
  describe('stalled startup during a two-factor login', () => {
    async function stalledLogin() {
      const f = fixture()
      await f.vault.activate(saved('solov', '42'))
      const active = vi.fn(f.vault.active)
      const service = createRealmAccountService({ ...f.options, vault: { ...f.vault, active } })
      f.restoredIdentity(() => { throw new RealmAccountError('UNAVAILABLE') })
      await expect(service.restoreActive()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      f.restoredIdentity((siteId, value) => saved(siteId, value.userId, 'test-rotated-once'))
      return { ...f, active, service }
    }

    it('does not reconnect the previous account while entering or correcting the code', async () => {
      const { service, active, vault, quiesce } = await stalledLogin()
      await expect(service.login({ ...login, password: 'needs-2fa' })).rejects.toBeInstanceOf(NewApiTwoFactorRequiredError)
      active.mockClear()
      quiesce.mockClear()
      await expect(service.restoreActive()).resolves.toBe(false)
      expect(service.client.getSessionState().authenticated).toBe(false)
      expect(quiesce).not.toHaveBeenCalled()
      await expect(service.completeTwoFactorLogin('wrong')).rejects.toThrow('验证码错误')
      await expect(service.restoreActive()).resolves.toBe(false)
      expect(active).not.toHaveBeenCalled()
      expect((await vault.active())?.userId).toBe('42')
      await expect(service.completeTwoFactorLogin('123456')).resolves.toMatchObject({ account: { userId: 7 } })
      expect(service.stalledAccount()).toBeNull()
      expect((await vault.active())?.userId).toBe('7')
    })

    it('discards a retry still reading the previous account when verification begins', async () => {
      const { service, active, vault, quiesce } = await stalledLogin()
      const reading = deferred<void>()
      const release = deferred<void>()
      active.mockImplementationOnce(async () => {
        reading.resolve()
        await release.promise
        return vault.active()
      })
      const retry = service.restoreActive()
      await reading.promise
      await expect(service.login({ ...login, password: 'needs-2fa' })).rejects.toBeInstanceOf(NewApiTwoFactorRequiredError)
      quiesce.mockClear()
      release.resolve()
      await expect(retry).resolves.toBe(false)
      expect(quiesce).not.toHaveBeenCalled()
      expect(await vault.active()).toEqual(saved('solov', '42'))
      await expect(service.completeTwoFactorLogin('123456')).resolves.toMatchObject({ account: { userId: 7 } })
    })

    for (const exit of ['cancel', 'expire'] as const) it(`resumes the saved login after the challenge ends (${exit})`, async () => {
      vi.useFakeTimers()
      try {
        const { service } = await stalledLogin()
        await expect(service.login({ ...login, password: 'needs-2fa' })).rejects.toBeInstanceOf(NewApiTwoFactorRequiredError)
        await expect(service.restoreActive()).resolves.toBe(false)
        expect(service.stalledAccount()).toEqual({ siteId: 'solov', userId: 42 })
        if (exit === 'cancel') service.cancelTwoFactorLogin()
        else vi.advanceTimersByTime(300_001)
        await expect(service.restoreActive()).resolves.toBe(true)
        expect(service.client.getSessionState().account?.userId).toBe(42)
        await expect(service.completeTwoFactorLogin('123456')).rejects.toBeInstanceOf(NewApiTwoFactorExpiredError)
      } finally { vi.useRealTimers() }
    })
  })

  it('keeps an unreachable login as retrying and settles it on the next restore', async () => {
    for (const outcome of ['restored', 'expired'] as const) {
      const f = fixture()
      await f.vault.activate(saved('solov-api', '42'))
      const onChanged = vi.fn()
      let restoreError: Error | null = new RealmAccountError('UNAVAILABLE')
      let restoreValid = true
      const restarted = createRealmAccountService({ ...f.options, onChanged, createClient: (siteId, callback) => {
        const result = f.options.createClient(siteId, callback)
        Object.assign(f.clients[f.clients.length - 1], { restoreError, restoreValid })
        return result
      } })
      const expired = vi.fn()
      restarted.onSessionExpired?.(expired)
      await expect(restarted.restoreActive()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      expect(restarted.hasExpiredRestore()).toBe(false)
      expect(expired).not.toHaveBeenCalled()
      expect(restarted.stalledAccount()).toEqual({ siteId: 'solov-api', userId: 42 })
      expect(restarted.client.getSessionState()).toMatchObject({
        authenticated: false, restoring: { account: { siteId: 'solov-api', userId: 42 }, retrying: true },
      })
      expect(onChanged).toHaveBeenCalledTimes(1)
      expect((await f.vault.active())?.realmId).toBe('api-account')
      // A second unreachable attempt changes nothing the interface shows.
      await expect(restarted.restoreActive()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      expect(onChanged).toHaveBeenCalledTimes(1)
      restoreError = null
      restoreValid = outcome === 'restored'
      await expect(restarted.restoreActive()).resolves.toBe(outcome === 'restored')
      expect(restarted.stalledAccount()).toBeNull()
      expect(restarted.client.getSessionState()).not.toHaveProperty('restoring')
      expect(onChanged).toHaveBeenCalledTimes(2)
      expect(onChanged.mock.lastCall?.[1]).toMatchObject({ authenticated: outcome === 'restored' })
      expect(restarted.hasExpiredRestore()).toBe(outcome === 'expired')
      expect(onChanged.mock.lastCall?.[1]).not.toHaveProperty('restoring')
      if (outcome === 'expired') expect(await f.vault.active()).toBeNull()
      expect(expired.mock.calls).toEqual(outcome === 'expired' ? [[{ realmId: 'api-account', userId: '42' }]] : [])
    }
  })
  // A014：线路差时偶尔一次请求十秒没回，下一次又好了。开机先悄悄再试一次，不挂「暂时连不上」。
  for (const timeout of [new RealmAccountError('TIMEOUT'), new NewApiNetworkError('timeout')]) {
    it(`retries a startup restore once after ${timeout.name} before marking it as retrying`, async () => {
      const f = fixture()
      await f.vault.activate(saved('solov-api', '42'))
      const onChanged = vi.fn()
      const failures: Error[] = [timeout]
      const restarted = createRealmAccountService({ ...f.options, onChanged, startupRetryDelayMs: 0, createClient: (siteId, callback) => {
        const result = f.options.createClient(siteId, callback)
        // 账号服务一建好就先给「solov」建一个空句柄，只有恢复用的候选句柄才吃掉这次失败。
        if (siteId === 'solov-api') f.clients[f.clients.length - 1].restoreError = failures.shift() ?? null
        return result
      } })
      const before = f.clients.length
      await expect(restarted.restoreActive()).resolves.toBe(true)
      expect(f.clients.slice(before).filter((entry) => entry.restore.mock.calls.length > 0)).toHaveLength(2)
      expect(restarted.stalledAccount()).toBeNull()
      expect(restarted.client.getSessionState()).toMatchObject({ authenticated: true })
      expect(onChanged.mock.calls.every(([, state]) => !state.restoring)).toBe(true)
    })
  }
  it('marks the startup restore as retrying when the quick retry also times out', async () => {
    const f = fixture()
    await f.vault.activate(saved('solov-api', '42'))
    const restarted = createRealmAccountService({ ...f.options, startupRetryDelayMs: 0, createClient: (siteId, callback) => {
      const result = f.options.createClient(siteId, callback)
      f.clients[f.clients.length - 1].restoreError = new RealmAccountError('TIMEOUT')
      return result
    } })
    const before = f.clients.length
    await expect(restarted.restoreActive()).rejects.toMatchObject({ code: 'TIMEOUT' })
    expect(f.clients.slice(before).filter((entry) => entry.restore.mock.calls.length > 0)).toHaveLength(2)
    expect(restarted.stalledAccount()).toEqual({ siteId: 'solov-api', userId: 42 })
    expect((await f.vault.active())?.realmId).toBe('api-account')
  })
  // 0.2.14 发版前检查：开机时令牌已过期，第一次恢复先续了期（服务端换了令牌、旧续期令牌
  // 当场作废，新的已存进本机账号库），紧接着的请求才超时。拿旧的重试会被当成失效、账号被删。
  for (const siteId of ['solov-api', 'solov'] as const) {
    it(`quick-retries a startup restore with the credential rotated before the timeout (${siteId})`, async () => {
      const f = fixture()
      const original = saved(siteId, '42')
      await f.vault.activate(original)
      const rotated = parseRealmSavedAccount({ ...original, credential: siteId === 'solov'
        ? { kind: 'new-api', cookies: ['session=test-rotated'] }
        : { kind: 'sub2api', accessToken: 'test-rotated-access', refreshToken: 'test-rotated-refresh', expiresAt: null } })
      const presented: unknown[] = []
      const restarted = createRealmAccountService({ ...f.options, startupRetryDelayMs: 0, createClient: (id, callback) => {
        const result = f.options.createClient(id, callback)
        return { ...result, restore: async (value) => {
          presented.push(value.credential)
          if (presented.length === 1) {
            // 同 main.ts 的 onCredentialRotation：换来的令牌先落库，再查账号资料时超时。
            await f.vault.updateSession(rotated)
            throw new RealmAccountError('TIMEOUT')
          }
          // 服务端只认换来的那一份。
          if (JSON.stringify(value.credential) !== JSON.stringify(rotated.credential)) return false
          return result.restore(value)
        } }
      } })
      await expect(restarted.restoreActive()).resolves.toBe(true)
      expect(presented).toEqual([original.credential, rotated.credential])
      expect(restarted.stalledAccount()).toBeNull()
      expect(restarted.client.getSessionState()).toMatchObject({ authenticated: true })
      expect((await f.vault.active())?.userId).toBe('42')
      expect(await f.vault.list()).toHaveLength(1)
    })
  }
  for (const reread of ['missing', 'unreadable'] as const) {
    it(`leaves a timed-out startup restore retrying when the saved login cannot be re-read (${reread})`, async () => {
      const f = fixture()
      await f.vault.activate(saved('solov-api', '42'))
      const vault = { ...f.vault, get: async () => {
        if (reread === 'missing') return null
        throw new Error('disk failure')
      } }
      const restarted = createRealmAccountService({ ...f.options, vault, startupRetryDelayMs: 0, createClient: (siteId, callback) => {
        const result = f.options.createClient(siteId, callback)
        f.clients[f.clients.length - 1].restoreError = new RealmAccountError('TIMEOUT')
        return result
      } })
      const before = f.clients.length
      await expect(restarted.restoreActive()).rejects.toMatchObject({ code: 'TIMEOUT' })
      expect(f.clients.slice(before).filter((entry) => entry.restore.mock.calls.length > 0)).toHaveLength(1)
      expect(restarted.stalledAccount()).toEqual({ siteId: 'solov-api', userId: 42 })
      expect((await f.vault.active())?.realmId).toBe('api-account')
    })
  }
  it('signs out a startup restore whose re-read credential is rejected as well', async () => {
    const f = fixture()
    const original = saved('solov-api', '42')
    await f.vault.activate(original)
    const rotated = parseRealmSavedAccount({ ...original, credential: { kind: 'sub2api',
      accessToken: 'test-rotated-access', refreshToken: 'test-rotated-refresh', expiresAt: null } })
    const presented: unknown[] = []
    const restarted = createRealmAccountService({ ...f.options, startupRetryDelayMs: 0, createClient: (id, callback) => {
      const result = f.options.createClient(id, callback)
      return { ...result, restore: async (value) => {
        presented.push(value.credential)
        if (presented.length > 1) return false
        await f.vault.updateSession(rotated)
        throw new RealmAccountError('TIMEOUT')
      } }
    } })
    // 换来的那份也被拒（比如这期间在别处改了密码），才是真失效，照旧清掉。
    await expect(restarted.restoreActive()).resolves.toBe(false)
    expect(presented).toEqual([original.credential, rotated.credential])
    expect(restarted.stalledAccount()).toBeNull()
    expect(await f.vault.active()).toBeNull()
  })
  // 星芒账号每次恢复都先续期：剩下的期限掐断重试里的续期，换来的令牌就没落库。
  it('leaves a timed-out startup restore retrying when too little of the restore budget is left', async () => {
    const f = fixture()
    await f.vault.activate(saved('solov', '42'))
    const restarted = createRealmAccountService({ ...f.options, prepareTimeoutMs: 5000, startupRetryDelayMs: 0, createClient: (siteId, callback) => {
      const result = f.options.createClient(siteId, callback)
      f.clients[f.clients.length - 1].restoreError = new NewApiNetworkError('timeout')
      return result
    } })
    const before = f.clients.length
    await expect(restarted.restoreActive()).rejects.toBeInstanceOf(NewApiNetworkError)
    expect(f.clients.slice(before).filter((entry) => entry.restore.mock.calls.length > 0)).toHaveLength(1)
    expect(restarted.stalledAccount()).toEqual({ siteId: 'solov', userId: 42 })
    expect((await f.vault.active())?.realmId).toBe('xm-account')
  })
  it('does not quick-retry a startup restore that failed for a reason other than a timeout', async () => {
    const f = fixture()
    await f.vault.activate(saved('solov-api', '42'))
    const restarted = createRealmAccountService({ ...f.options, startupRetryDelayMs: 0, createClient: (siteId, callback) => {
      const result = f.options.createClient(siteId, callback)
      f.clients[f.clients.length - 1].restoreError = new RealmAccountError('UNAVAILABLE')
      return result
    } })
    const before = f.clients.length
    await expect(restarted.restoreActive()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    expect(f.clients.slice(before).filter((entry) => entry.restore.mock.calls.length > 0)).toHaveLength(1)
    expect(restarted.stalledAccount()).toEqual({ siteId: 'solov-api', userId: 42 })
  })
  it('rejects an out-of-range startup retry delay', () => {
    const f = fixture()
    expect(() => createRealmAccountService({ ...f.options, startupRetryDelayMs: -1 })).toThrow(RealmAccountError)
    expect(() => createRealmAccountService({ ...f.options, startupRetryDelayMs: 10001 })).toThrow(RealmAccountError)
  })
  // 全面检测 Q9：等重试的那段网络请求不占账号锁，工具页的读取、打开、保存照常。
  for (const interrupt of ['none', 'login', 'two-factor'] as const) {
    it(`keeps tool work running while a stalled login retries (${interrupt})`, async () => {
      const f = fixture()
      await f.vault.activate(saved('solov-api', '42'))
      let fail = true
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const restarted = createRealmAccountService({ ...f.options, createClient: (siteId, callback) => {
        const result = f.options.createClient(siteId, callback)
        const item = f.clients[f.clients.length - 1]
        if (fail) item.restoreError = new RealmAccountError('UNAVAILABLE')
        else {
          const original = item.restore.getMockImplementation() as (value: RealmSavedAccount) => Promise<boolean>
          item.restore.mockImplementationOnce(async (value: RealmSavedAccount) => { await gate; return original(value) })
        }
        return result
      } })
      await expect(restarted.restoreActive()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      fail = false
      const revision = restarted.client.getSessionRevision!()
      const before = f.clients.length
      const retry = restarted.restoreActive()
      await vi.waitFor(() => expect(f.clients.length).toBeGreaterThan(before))
      await vi.waitFor(() => expect(f.clients.at(-1)!.restore).toHaveBeenCalled())
      expect(() => restarted.assertReady()).not.toThrow()
      expect(restarted.client.getSessionRevision!()).toBe(revision)
      if (interrupt === 'two-factor') {
        await expect(restarted.login({ ...login, password: 'needs-2fa' })).rejects.toBeInstanceOf(NewApiTwoFactorRequiredError)
        f.quiesce.mockClear()
        release()
        await expect(retry).resolves.toBe(false)
        expect(f.quiesce).not.toHaveBeenCalled()
        expect(await f.vault.active()).toEqual(saved('solov-api', '42', 'test-rotated-once'))
        await expect(restarted.completeTwoFactorLogin('123456')).resolves.toMatchObject({ account: { userId: 7 } })
        return
      }
      if (interrupt === 'login') {
        // 用户在等的时候自己登录了：那一次说了算，重试不再改动当前身份。
        await restarted.login(login)
        release()
        await expect(retry).resolves.toBe(false)
        expect(restarted.getSiteId()).toBe('solov')
        expect(restarted.client.getSessionState().account?.userId).toBe(7)
        return
      }
      release()
      await expect(retry).resolves.toBe(true)
      expect(restarted.stalledAccount()).toBeNull()
      expect(restarted.client.getSessionState()).toMatchObject({ authenticated: true })
      expect(restarted.getSiteId()).toBe('solov-api')
    })
  }
  it('does not put the retrying mark back when the user signed in or out while a retry was failing', async () => {
    for (const action of ['login', 'logout'] as const) {
      const f = fixture()
      await f.vault.activate(saved('solov-api', '42'))
      let hold = false
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const restarted = createRealmAccountService({ ...f.options, createClient: (siteId, callback) => {
        const result = f.options.createClient(siteId, callback)
        const item = f.clients[f.clients.length - 1]
        item.restoreError = new RealmAccountError('UNAVAILABLE')
        if (hold) {
          const original = item.restore.getMockImplementation() as (value: RealmSavedAccount) => Promise<boolean>
          item.restore.mockImplementationOnce(async (value: RealmSavedAccount) => { await gate; return original(value) })
        }
        return result
      } })
      await expect(restarted.restoreActive()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      hold = true
      const before = f.clients.length
      const retry = restarted.restoreActive()
      await vi.waitFor(() => expect(f.clients.length).toBeGreaterThan(before))
      await vi.waitFor(() => expect(f.clients.at(-1)!.restore).toHaveBeenCalled())
      hold = false
      if (action === 'login') await restarted.login(login)
      else await restarted.logout()
      release()
      await expect(retry).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      expect(restarted.stalledAccount()).toBeNull()
      expect(restarted.client.getSessionState()).not.toHaveProperty('restoring')
    }
  })
  it('writes a rotated credential back when a background retry cannot take over', async () => {
    const f = fixture()
    await f.vault.activate(saved('solov-api', '42'))
    let fail = true
    let quiesceFails = false
    const restarted = createRealmAccountService({ ...f.options,
      quiesce: async () => { if (quiesceFails) throw new RealmAccountError('BUSY') },
      createClient: (siteId, callback) => {
        const result = f.options.createClient(siteId, callback)
        if (fail) f.clients[f.clients.length - 1].restoreError = new RealmAccountError('UNAVAILABLE')
        return result
      } })
    await expect(restarted.restoreActive()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    fail = false
    quiesceFails = true
    await expect(restarted.restoreActive()).rejects.toMatchObject({ code: 'BUSY' })
    // 服务端已经换过一次凭据；不写回的话，下一次重试拿的是已经作废的那份。
    expect(await f.vault.get({ realmId: 'api-account', userId: '42' })).toEqual(saved('solov-api', '42', 'test-rotated-once'))
    expect(restarted.stalledAccount()).not.toBeNull()
    quiesceFails = false
    await expect(restarted.restoreActive()).resolves.toBe(true)
  })
  it('does not promise a retry when the saved record itself cannot be used', async () => {
    const f = fixture()
    await f.vault.activate(saved('solov-api', '42'))
    const restarted = createRealmAccountService({ ...f.options, createClient: (siteId, callback) => {
      const result = f.options.createClient(siteId, callback)
      f.clients[f.clients.length - 1].restoreError = new RealmAccountError('PROTOCOL')
      return result
    } })
    await expect(restarted.restoreActive()).rejects.toMatchObject({ code: 'PROTOCOL' })
    expect(restarted.stalledAccount()).toBeNull()
    expect((await f.vault.active())?.realmId).toBe('api-account')
  })
  it('drops the retrying mark when the user signs in or out on their own', async () => {
    for (const action of ['login', 'logout'] as const) {
      const f = fixture()
      await f.vault.activate(saved('solov-api', '42'))
      const restarted = createRealmAccountService({ ...f.options, createClient: (siteId, callback) => {
        const result = f.options.createClient(siteId, callback)
        f.clients[f.clients.length - 1].restoreError = new RealmAccountError('NETWORK')
        return result
      } })
      await expect(restarted.restoreActive()).rejects.toMatchObject({ code: 'NETWORK' })
      expect(restarted.stalledAccount()).not.toBeNull()
      if (action === 'login') await restarted.login(login)
      else await restarted.logout()
      expect(restarted.stalledAccount()).toBeNull()
      expect(restarted.client.getSessionState()).not.toHaveProperty('restoring')
    }
  })
  it('returns success for a password change that intentionally expires its own session', async () => {
    const f = fixture()
    await f.service.login({ ...login, siteId: 'solov-api' })
    await expect(f.service.client.changePassword({ originalPassword: 'test-old', newPassword: 'test-new' })).resolves.toEqual({ changed: true })
    expect(f.service.client.getSessionState().authenticated).toBe(false)
    expect(await f.vault.active()).toBeNull()
  })
  it('still rejects a password-change result after an external switch', async () => {
    const f = fixture()
    await f.service.login({ ...login, siteId: 'solov-api' })
    const gate = deferred<{ changed: true }>()
    f.clients[1].client.changePassword = async () => gate.promise
    const pending = f.service.client.changePassword({ originalPassword: 'test-old', newPassword: 'test-new' })
    await f.service.login(login)
    gate.resolve({ changed: true })
    await expect(pending).rejects.toMatchObject({ code: 'STALE' })
  })
  it('still lets the caller hear that the password changed when the result is rejected after a switch (N6)', async () => {
    const f = fixture()
    await f.service.login(login)
    const gate = deferred<{ changed: true }>()
    f.clients[1].client.changePassword = async (_input, onOutcome) => {
      onOutcome?.('unconfirmed')
      onOutcome?.('changed')
      return gate.promise
    }
    const outcomes: string[] = []
    const pending = f.service.client.changePassword({ originalPassword: 'test-old', newPassword: 'test-new' }, (outcome) => outcomes.push(outcome))
    await f.service.login({ ...login, siteId: 'solov-api' })
    gate.resolve({ changed: true })
    await expect(pending).rejects.toMatchObject({ code: 'STALE' })
    expect(outcomes).toEqual(['unconfirmed', 'changed'])
  })
  it('returns success when new-api revokes the current device session', async () => {
    const f = fixture()
    await f.service.login(login)
    await expect(f.service.client.revokeLoginSession('test-current-session')).resolves.toEqual({ revoked: true, current: true })
    expect(f.service.client.getSessionState().authenticated).toBe(false)
    expect(await f.vault.active()).toBeNull()
  })
})

describe.each(['solov', 'solov-api'] as const)('scheduled work after signing back in on %s', (siteId) => {
  it.each([
    ['startup', 'invalid'], ['switch', 'invalid'], ['startup', 'offline'], ['switch', 'offline'],
  ] as const)('resumes both schedules once at the right slot after %s (%s)', async (path, failure) => {
    const lease = { siteId: siteId === 'solov' ? 'xm' : 'api', userId: 7, sessionRevision: 1 } as const
    const signIn = { ...login, siteId }
    const first = fixture()
    await first.service.login(signIn)
    const morning = await createMailBench({ now: new Date(2026, 11, 26, 7) })
    await morning.service.switchAccount(lease)
    await morning.settle()
    morning.servers.qq.options.mails.push(mailFrom(1, morning.clock))
    await morning.connect()
    await morning.accept()
    await morning.service.dispose()

    const chats = createFakeConversations()
    let state: AutomationState = { tasks: [], runs: [] }
    function tasksAt(bench: typeof morning) {
      return createAutomationService({
        store: { read: async () => state, write: async (_owner, next) => { state = next }, refreshPrevious: async () => {} },
        conversations: chats.port, now: () => bench.clock, startDelay: () => 0,
        setTimer(callback, delay) {
          const timer = { callback, at: bench.clock.getTime() + delay }
          bench.timers.add(timer)
          return () => { bench.timers.delete(timer) }
        },
        host: { chooseFolder: async () => null, resolveFolder: async () => null, notify: () => {},
          readLaunchAtLogin: async () => false, writeLaunchAtLogin: async () => {} },
        limiter: { acquire: async () => {} }, onError: error => { bench.errors.push(error) },
      })
    }
    const original = tasksAt(morning)
    await original.switchAccount(lease)
    expect(await original.createTask({ draft: {
      templateId: null, title: '日报', content: '汇总', schedule: { frequency: 'daily', time: '09:00' },
      providerId: 'codex', folderId: null, notifyOnCompletion: false,
    } })).toMatchObject({ ok: true })
    await original.dispose()

    // 两个计划还没打开就退出。三个阶段只共用账号库、任务和邮件存档。
    const failed = fixture({ vault: first.reopen() })
    if (path === 'switch') await failed.service.login({ ...login, siteId: siteId === 'solov' ? 'solov-api' : 'solov' })
    rejectRestore(failed, failure)
    if (path === 'switch') {
      const [target] = await failed.service.listSavedAccounts()
      await expect(failed.service.switchSavedAccount(target.id)).rejects.toMatchObject({
        code: failure === 'offline' ? 'NETWORK' : 'SAVED_EXPIRED',
      })
    } else if (failure === 'offline') await expect(failed.service.restoreActive()).rejects.toMatchObject({ code: 'NETWORK' })
    else expect(await failed.service.restoreActive()).toBe(false)

    const mail = await createMailBench({ now: new Date(2026, 11, 27, 10), disk: morning.disk })
    const tasks = tasksAt(mail)
    const next = fixture({ vault: first.reopen() })
    next.service.onSessionExpired?.(owner => { void tasks.expireAccount(owner) })
    next.service.onSessionExpired?.(owner => { void mail.service.pause('expired', owner) })
    try {
      mail.servers.qq.options.mails.push(mailFrom(2, new Date(2026, 11, 27, 7)))
      await next.service.login(signIn)
      await tasks.switchAccount(lease)
      await mail.service.switchAccount(lease)
      await mail.settle()
      for (let i = 0; i < 12; i++) { tasks.wake(); mail.service.wake() }
      await mail.advance(60_000)
      const counts = () => [chats.sent.length, mail.servers.qq.hosts.length, mail.model.calls.length]
      expect(counts()).toEqual(failure === 'offline' ? [1, 1, 1] : [0, 0, 0])
      if (failure === 'offline') {
        expect(state.runs[0].trigger).toBe('catch-up')
      } else {
        mail.servers.qq.options.mails.push(mailFrom(3, mail.clock))
        await mail.advance(23 * 3_600_000)
        expect(counts()).toEqual([1, 1, 1])
        expect(state.runs[0].trigger).toBe('schedule')
      }
      expect(mail.errors).toEqual([])
    } finally {
      await tasks.dispose()
      await mail.service.dispose()
    }
  })
})

describe('realm account loans to other Xingmang services', () => {
  it('lends the active account\'s credential and nothing when signed out', async () => {
    const f = fixture()
    const call = vi.fn(async (headers: Readonly<Record<string, string>>) => headers.Authorization)
    await expect(f.service.withServiceAuthorization(call, () => false)).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    expect(call).not.toHaveBeenCalled()

    await f.service.login({ ...login, siteId: 'solov-api' })
    await expect(f.service.withServiceAuthorization(call, () => false)).resolves.toBe('Bearer test-original')
  })

  it('throws away an answer that arrived after the account signed out', async () => {
    const f = fixture()
    await f.service.login(login)
    const active = f.clients.at(-1)
    const answer = deferred<string>()
    const loan = f.service.withServiceAuthorization(async () => answer.promise, () => false)
    active?.emit(null)
    answer.resolve('issued')
    await expect(loan).rejects.toMatchObject({ code: 'STALE' })
  })

  it('refuses to lend while an account switch is under way', async () => {
    const f = fixture()
    await f.service.login(login)
    const second = f.service.login({ ...login, siteId: 'solov-api' })
    const call = vi.fn(async () => 'issued')
    await expect(f.service.withServiceAuthorization(call, () => false)).rejects.toMatchObject({ code: 'BUSY' })
    expect(call).not.toHaveBeenCalled()
    await second
  })
})

describe('explicit login vault recovery', () => {
  it('preserves an unreadable vault on startup and recovers before migration on explicit login', async () => {
    const legacy = { list: vi.fn(async () => []), getSession: vi.fn(async () => null), readActive: vi.fn(async () => null) }
    const f = fixture({ legacy })
    f.corrupt()
    const unreadable = f.content()
    await expect(f.service.restoreActive()).rejects.toMatchObject({ code: 'STORAGE' })
    expect(f.content()).toBe(unreadable)
    expect(f.backup()).toBeNull()
    expect(f.service.client.getSessionState().authenticated).toBe(false)

    await expect(f.service.login(login)).resolves.toMatchObject({ siteId: 'solov' })
    expect(f.backup()).toBe(unreadable)
    expect(f.content()).not.toBe(unreadable)
    expect((await f.vault.active())?.userId).toBe('7')
    expect(await f.vault.hasMigratedLegacy()).toBe(true)
    expect(legacy.list).not.toHaveBeenCalled()
    expect(legacy.readActive).not.toHaveBeenCalled()
    expect(f.service.client.getSessionState().authenticated).toBe(true)
  })
  // DM-2：文件本身坏了（空的、截断、被别的程序改过），以前点登录也只报存储不可用，客户自己永远进不去。
  for (const [label, damaged] of [
    ['an empty file', ''],
    ['a cut-off file', Buffer.from(JSON.stringify({ version: 2, activeId: null, accounts: [] })).toString('base64').slice(0, -3)],
    ['text that is not ciphertext', 'not-base64!'],
    ['a document cut off after decryption', Buffer.from('{"version":2,"activeId":null,"acc').toString('base64')],
  ] as const) {
    it(`keeps ${label} on startup and recovers it on explicit login`, async () => {
      const f = fixture()
      f.corrupt(damaged)
      await expect(f.service.restoreActive()).rejects.toMatchObject({ code: 'STORAGE' })
      await expect(f.service.listSavedAccounts()).rejects.toMatchObject({ code: 'STORAGE' })
      expect(f.content()).toBe(damaged)
      expect(f.backup()).toBeNull()

      await expect(f.service.login(login)).resolves.toMatchObject({ siteId: 'solov' })
      expect(f.backup()).toBe(damaged)
      expect((await f.vault.active())?.userId).toBe('7')
      expect(await f.vault.hasMigratedLegacy()).toBe(true)
    })
  }
  // 解得开、是 JSON，只是认不出：多半是退回旧版读到了新版写的库，点登录也不清它。
  it('does not reset a document from a newer version on explicit login', async () => {
    const f = fixture()
    const newer = Buffer.from(JSON.stringify({ version: 3, activeId: null, accounts: [] })).toString('base64')
    f.corrupt(newer)
    await expect(f.service.login(login)).rejects.toMatchObject({ code: 'STORAGE' })
    expect(f.content()).toBe(newer)
    expect(f.backup()).toBeNull()
    expect(f.service.client.getSessionState().authenticated).toBe(false)
  })
  it('rechecks the persisted migration marker after recovery and never imports old sessions again', async () => {
    const origin = 'https://xm.solov.cc'
    const legacy = { list: vi.fn(async () => [{ id: savedAccountId(origin, 8), origin, userId: 8,
      username: 'legacy-8', updatedAt: '' }]), getSession: vi.fn(async () => ({ userId: 8, cookies: ['old-cookie'] })),
      readActive: vi.fn(async () => null) }
    const f = fixture({ legacy })
    await f.service.migrateLegacy()
    expect(legacy.list).toHaveBeenCalledOnce()
    f.corrupt()
    const hasMigratedLegacy = vi.fn(() => f.vault.hasMigratedLegacy())
    f.options.vault = { ...f.vault, hasMigratedLegacy }

    await f.service.login(login)
    expect(hasMigratedLegacy).toHaveBeenCalledOnce()
    expect(legacy.list).toHaveBeenCalledOnce()
    expect(await f.vault.get(saved('solov', '8'))).toBeNull()
    const restarted = createRealmAccountService(f.options)
    expect(await restarted.restoreActive()).toBe(true)
    expect(legacy.list).toHaveBeenCalledOnce()
  })
  it('does not reset unreadable storage during reads, logout or saved-account switching', async () => {
    const f = fixture()
    f.corrupt()
    const unreadable = f.content()
    const recoverUnreadable = vi.fn(() => f.vault.recoverUnreadable())
    f.options.vault = { ...f.vault, recoverUnreadable }
    await expect(f.service.listSavedAccounts()).rejects.toMatchObject({ code: 'STORAGE' })
    await expect(f.service.latestLoginHint()).rejects.toMatchObject({ code: 'STORAGE' })
    await expect(f.service.logout()).rejects.toMatchObject({ code: 'STORAGE' })
    await expect(f.service.switchSavedAccount(savedAccountId('https://xm.solov.cc', 7))).rejects.toMatchObject({ code: 'STORAGE' })
    expect(recoverUnreadable).not.toHaveBeenCalled()
    expect(f.content()).toBe(unreadable)
    expect(f.backup()).toBeNull()
  })
  it('keeps an authenticated identity and unreadable bytes intact when another login is attempted', async () => {
    const f = fixture()
    await f.service.login(login)
    f.corrupt()
    const unreadable = f.content()
    const recoverUnreadable = vi.fn(() => f.vault.recoverUnreadable())
    f.options.vault = { ...f.vault, recoverUnreadable }
    await expect(f.service.login({ ...login, siteId: 'solov-api' })).rejects.toMatchObject({ code: 'STORAGE' })
    expect(recoverUnreadable).not.toHaveBeenCalled()
    expect(f.content()).toBe(unreadable)
    expect(f.backup()).toBeNull()
    expect(f.service.getSiteId()).toBe('solov')
    expect(f.service.client.getSessionState().authenticated).toBe(true)
    expect(f.clients[1].client.logout).not.toHaveBeenCalled()
  })
  it('refuses recovery while the active handle still owns saved credentials', async () => {
    const f = fixture()
    await f.service.login(login)
    f.clients[1].client.getSessionState = () => ({ authenticated: false, account: null })
    f.corrupt()
    const recoverUnreadable = vi.fn(() => f.vault.recoverUnreadable())
    f.options.vault = { ...f.vault, recoverUnreadable }
    await expect(f.service.login(login)).rejects.toMatchObject({ code: 'STORAGE' })
    expect(recoverUnreadable).not.toHaveBeenCalled()
    expect(f.backup()).toBeNull()
  })
  it('does not authenticate or replace the original when the backup and replacement fail', async () => {
    const f = fixture()
    f.corrupt()
    const unreadable = f.content()
    f.fail(true)
    // 钥匙串好好的、是文件写不进去：不能叫客户去点「始终允许」。
    const failed = await f.service.login(login).then(() => null, (error: unknown) => error)
    expect(failed).toMatchObject({ code: 'STORAGE' })
    expect(failed).not.toMatchObject({ message: realmVaultKeyStoreRefusedMessage })
    expect(f.content()).toBe(unreadable)
    expect(f.backup()).toBeNull()
    expect(f.clients).toHaveLength(1)
    expect(f.service.client.getSessionState().authenticated).toBe(false)
    f.fail(false)
    await expect(f.service.login(login)).resolves.toMatchObject({ siteId: 'solov' })
  })
  it('holds the transition lock while recovery is pending', async () => {
    const f = fixture()
    f.corrupt()
    const gate = deferred<void>()
    const recoverUnreadable = vi.fn(async () => { await gate.promise; return f.vault.recoverUnreadable() })
    f.options.vault = { ...f.vault, recoverUnreadable }
    const pending = f.service.login(login)
    await expect(f.service.login(login)).rejects.toMatchObject({ code: 'BUSY' })
    await expect(f.service.logout()).rejects.toMatchObject({ code: 'BUSY' })
    expect(f.clients).toHaveLength(1)
    expect(recoverUnreadable).toHaveBeenCalledOnce()
    gate.resolve()
    await expect(pending).resolves.toMatchObject({ siteId: 'solov' })
    expect(recoverUnreadable).toHaveBeenCalledOnce()
  })
})

describe('realm vault migration and refresh', () => {
  it('atomically migrates legacy accounts and the freshest active cookie only once', async () => {
    const origin = 'https://xm.solov.cc'
    const summaries = [7, 8].map((userId) => ({ id: savedAccountId(origin, userId), origin, userId,
      username: `legacy-${userId}`, updatedAt: '2026-09-01T00:00:00.000Z' }))
    const legacy = { list: vi.fn(async () => summaries),
      getSession: async (id: string) => ({ userId: id === summaries[0].id ? 7 : 8, cookies: ['old-cookie'] }),
      readActive: async () => ({ userId: 7, cookies: ['new-cookie'] }) }
    const f = fixture({ legacy })
    await f.service.migrateLegacy()
    expect((await f.vault.active())?.credential).toEqual({ kind: 'new-api', cookies: ['new-cookie'] })
    await f.service.removeSavedAccount(summaries[1].id)
    expect(await f.service.restoreActive()).toBe(true)
    await f.service.logout()
    const restarted = createRealmAccountService(f.options)
    expect(await restarted.restoreActive()).toBe(false)
    expect(await restarted.listSavedAccounts()).toEqual([])
    expect(legacy.list).toHaveBeenCalledTimes(1)
  })
  it('retries a failed migration without writing a success marker or losing legacy data', async () => {
    const f = fixture()
    f.fail(true)
    await expect(f.service.migrateLegacy()).rejects.toMatchObject({ code: 'STORAGE' })
    expect(f.content()).toBeNull()
    f.fail(false)
    await f.service.migrateLegacy()
    expect(await f.vault.hasMigratedLegacy()).toBe(true)
  })
  it('updates an inactive record in place and does not resurrect forgotten sessions', async () => {
    const f = vaultFixture()
    await f.vault.activate(saved())
    await f.vault.activate(saved('solov-api'))
    await f.vault.updateSession(saved('solov', '7', 'test-rotated'))
    expect((await f.vault.active())?.realmId).toBe('api-account')
    await f.vault.forget(saved())
    await f.vault.updateSession(saved('solov', '7', 'test-late'))
    expect(await f.vault.get(saved())).toBeNull()
    await f.vault.importLegacy([{ origin: 'https://xm.solov.cc', userId: 7, username: 'legacy', cookies: ['old'] }])
    expect(await f.vault.get(saved())).toBeNull()
  })
  it('does not let a queued expiration for the old owner sign out the newly committed owner', async () => {
    const f = vaultFixture()
    await f.vault.activate(saved())
    await Promise.all([f.vault.activate(saved('solov-api')), f.vault.signOut(saved())])
    expect((await f.vault.active())?.realmId).toBe('api-account')
    expect(await f.vault.get(saved())).toBeNull()
  })
})


describe('automatic account discovery', () => {
  const automatic = { username: login.username, password: login.password }
  it('uses the primary account on first login without probing or provisioning the other account', async () => {
    const f = fixture()
    const result = await f.service.login(automatic)
    expect(result.siteId).toBe('solov')
    expect(f.clients.map((entry) => entry.siteId)).toEqual(['solov', 'solov'])
    expect(await f.vault.preferredLoginSite(automatic.username)).toBe('solov')
  })
  it('never offers the password to the other account system after a definitive rejection', async () => {
    const f = fixture()
    f.authenticationPolicy((siteId) => { if (siteId === 'solov') throw new NewApiLoginRejectedError() })
    await expect(f.service.login(automatic)).rejects.toBeInstanceOf(NewApiLoginRejectedError)
    expect(f.clients.map((entry) => entry.siteId)).toEqual(['solov', 'solov'])
    expect(f.clients[1].client.logout).toHaveBeenCalled()
    expect(await f.vault.preferredLoginSite(automatic.username)).toBeNull()
  })
  it('never offers the password to the other account system after a RealmAccountError rejection', async () => {
    const f = fixture()
    const attempted: RealmAccountSiteId[] = []
    f.authenticationPolicy((siteId) => { attempted.push(siteId); throw new RealmAccountError('LOGIN_REJECTED') })
    await expect(f.service.login(automatic)).rejects.toMatchObject({ code: 'LOGIN_REJECTED' })
    expect(attempted).toEqual(['solov'])
  })
  it('sends an email identifier only to the site this machine already recorded for it', async () => {
    const f = fixture()
    await f.service.login({ ...login, siteId: 'solov-api' })
    await f.service.logout()
    const attempted: RealmAccountSiteId[] = []
    f.authenticationPolicy((siteId) => { attempted.push(siteId); throw new NewApiLoginRejectedError() })
    await expect(f.service.login(automatic)).rejects.toBeInstanceOf(NewApiLoginRejectedError)
    expect(attempted).toEqual(['solov-api'])
  })
  it('keeps the remembered account preferred even when the same email and password work on both', async () => {
    const f = fixture()
    await f.service.login({ ...login, siteId: 'solov-api' })
    await f.service.logout()
    const restarted = createRealmAccountService(f.options)
    const before = f.clients.length
    expect((await restarted.login(automatic)).siteId).toBe('solov-api')
    expect(f.clients.slice(before).map((entry) => entry.siteId)).toEqual(['solov-api'])
  })
  for (const code of ['NETWORK', 'TIMEOUT', 'TWO_FACTOR_REQUIRED', 'PROTOCOL', 'UNAUTHORIZED'] as const) {
    it(`does not interpret ${code} as a password rejection or replace the current account`, async () => {
      const f = fixture()
      await f.service.login(login)
      const original = f.content()
      f.authenticationPolicy(() => { throw new RealmAccountError(code) })
      const before = f.clients.length
      await expect(f.service.login(automatic)).rejects.toMatchObject({ code })
      expect(f.clients.length - before).toBe(1)
      expect(f.content()).toBe(original)
      expect(f.service.client.getSessionState().authenticated).toBe(true)
    })
  }
  it('does not fall back after a successful login whose vault commit failed', async () => {
    const f = fixture()
    f.fail(true)
    await expect(f.service.login(automatic)).rejects.toMatchObject({ code: 'STORAGE' })
    expect(f.clients.every((entry) => entry.siteId === 'solov')).toBe(true)
    expect(f.service.client.getSessionState().authenticated).toBe(false)
    expect(f.content()).toBeNull()
  })
  it('does not send a non-email username to the email-only backend', async () => {
    const f = fixture()
    f.authenticationPolicy(() => { throw new NewApiLoginRejectedError() })
    await expect(f.service.login({ ...automatic, username: 'short-user' })).rejects.toBeInstanceOf(NewApiLoginRejectedError)
    expect(f.clients.map((entry) => entry.siteId)).toEqual(['solov', 'solov'])
  })
  it('leaves the active account and its last successful binding unchanged when the credentials are rejected', async () => {
    const f = fixture()
    await f.service.login({ ...login, siteId: 'solov-api' })
    const original = f.content()
    f.authenticationPolicy((siteId) => { throw siteId === 'solov' ? new NewApiLoginRejectedError() : new RealmAccountError('LOGIN_REJECTED') })
    await expect(f.service.login(automatic)).rejects.toMatchObject({ code: 'LOGIN_REJECTED' })
    expect(f.content()).toBe(original)
    expect(f.service.getSiteId()).toBe('solov-api')
  })
})

describe('verified switches with an active account', () => {
  it.each(['password', 'saved'] as const)('authenticates once before draining, then commits the same candidate (%s)', async mode => {
    const settled = vi.fn()
    const f = fixture({ verifyBeforeSwitch: true, onTransitionSettled: settled })
    const target = saved('solov', '8')
    if (mode === 'saved') await f.vault.activate(target)
    await f.service.login(login)
    const revision = f.service.client.getSessionRevision!()
    settled.mockClear()
    f.quiesce.mockClear().mockImplementationOnce(async () => {
      expect(f.clients.at(-1)!.client.getSessionState().account?.userId).toBe(8)
      expect(f.service.client.getSessionState().account?.userId).toBe(7)
      expect((await f.vault.active())?.userId).toBe('7')
      expect(f.service.isTransitioning?.()).toBe(true)
      expect(() => f.service.assertReady()).toThrow(RealmAccountError)
    })
    const result = mode === 'saved'
      ? await f.service.switchSavedAccount(savedAccountId(target.origin, 8))
      : await f.service.login({ ...login, username: '8' })
    expect(result.account?.userId).toBe(8)
    expect(f.clients).toHaveLength(3)
    expect(f.clients[2].client.login).toHaveBeenCalledTimes(mode === 'saved' ? 0 : 1)
    expect(f.clients[2].restore).toHaveBeenCalledTimes(mode === 'saved' ? 1 : 0)
    expect(f.clients[2].client.logout).not.toHaveBeenCalled()
    expect(f.quiesce).toHaveBeenCalledOnce()
    expect(settled).toHaveBeenCalledOnce()
    expect(f.service.isTransitioning?.()).toBe(false)
    expect(f.service.client.getSessionRevision!()).toBe(revision + 1)
  })

  it('rejects a late candidate when the original session expires while verifying', async () => {
    const settled = vi.fn()
    const f = fixture({ verifyBeforeSwitch: true, onTransitionSettled: settled })
    await f.service.login(login)
    f.quiesce.mockClear()
    settled.mockClear()
    f.authenticationPolicy(() => f.clients[1].emit(null))
    await expect(f.service.login({ ...login, username: '8' })).rejects.toMatchObject({ code: 'STALE' })
    expect(f.quiesce).not.toHaveBeenCalled()
    expect(settled).not.toHaveBeenCalled()
    expect(f.service.client.getSessionState().authenticated).toBe(false)
    expect(await f.vault.active()).toBeNull()
    expect(f.clients[2].serverSessionsEnded).toEqual(['8'])
  })

  it('does not stop work on a wrong identity, unreadable prior record, or redundant selection', async () => {
    const settled = vi.fn()
    const f = fixture({ verifyBeforeSwitch: true, onTransitionSettled: settled })
    await f.service.login(login)
    const revision = f.service.client.getSessionRevision!()
    f.quiesce.mockClear()
    settled.mockClear()
    await f.service.switchSavedAccount(savedAccountId(saved().origin, 7))
    await expect(f.service.login({ ...login, username: '8', expectedUserId: 7 })).rejects.toMatchObject({ code: 'OTHER_ACCOUNT' })
    f.options.vault = { ...f.vault, get: async () => { throw new RealmVaultStorageError('read') } }
    await expect(f.service.login({ ...login, username: '8' })).rejects.toMatchObject({ code: 'STORAGE' })
    expect(f.quiesce).not.toHaveBeenCalled()
    expect(settled).not.toHaveBeenCalled()
    expect(f.service.client.getSessionRevision!()).toBe(revision)
    expect(f.clients[1].client.logout).not.toHaveBeenCalled()
    expect(f.clients.slice(2).map(item => item.serverSessionsEnded)).toEqual([['8'], ['8']])
  })

  it('retains a rotated saved credential if the verified switch cannot drain old work', async () => {
    const f = fixture({ verifyBeforeSwitch: true })
    const target = saved('solov-api', '8')
    await f.vault.activate(target)
    await f.service.login(login)
    f.quiesce.mockRejectedValueOnce(new RealmAccountError('BUSY'))
    await expect(f.service.switchSavedAccount(savedAccountId(target.origin, 8))).rejects.toMatchObject({ code: 'BUSY' })
    expect(await f.vault.get(target)).toEqual(saved('solov-api', '8', 'test-rotated-once'))
    expect((await f.vault.active())?.userId).toBe('7')
    expect(f.clients[2].client.logout).toHaveBeenCalledOnce()
    expect(f.clients[2].serverSessionsEnded).toEqual([])
    expect(f.service.isTransitioning?.()).toBe(false)
  })

  it('rejects a new account before draining a full vault but can still sign back into a saved one', async () => {
    const f = fixture({ verifyBeforeSwitch: true })
    for (let id = 10; id < 25; id += 1) await f.vault.activate(saved('solov', String(id)))
    await f.service.login(login)
    const before = f.content()
    const revision = f.service.client.getSessionRevision!()
    f.quiesce.mockClear()
    await expect(f.service.login({ ...login, username: '8' })).rejects.toMatchObject({ code: 'ACCOUNT_LIMIT' })
    expect(f.quiesce).not.toHaveBeenCalled()
    expect(f.service.client.getSessionRevision!()).toBe(revision)
    expect(f.content()).toBe(before)
    expect(f.clients[2].serverSessionsEnded).toEqual(['8'])
    await expect(f.service.login(login)).resolves.toMatchObject({ account: { userId: 7 } })
    expect(f.quiesce).toHaveBeenCalledOnce()
    expect(await f.vault.list()).toHaveLength(16)
  })
})

describe('realm switch guards on the shipped path', () => {
  it('keeps both accounts and restores the selected one after a restart', async () => {
    const f = fixture()
    await f.service.login(login)
    await f.service.login({ ...login, siteId: 'solov-api' })
    const summaries = await f.service.listSavedAccounts()
    await f.service.switchSavedAccount(summaries[0].id)
    expect(f.service.getSiteId()).toBe('solov')
    const restarted = createRealmAccountService(f.options)
    expect(await restarted.restoreActive()).toBe(true)
    expect(restarted.getSiteId()).toBe('solov')
    expect(restarted.client.getSessionState().account?.userId).toBe(7)
    expect(await restarted.listSavedAccounts()).toHaveLength(2)
  })
  it('does not start authentication when quiescence rejects a running CLI', async () => {
    const f = fixture({ quiesce: async () => { throw new RealmAccountError('BUSY') } })
    await expect(f.service.login(login)).rejects.toMatchObject({ code: 'BUSY' })
    expect(f.clients).toHaveLength(1)
    expect(f.clients[0].client.login).not.toHaveBeenCalled()
    expect(await f.vault.list()).toEqual([])
    expect(f.service.client.getSessionState().authenticated).toBe(false)
  })
  it('rejects a restored identity that does not match the requested account before persisting it', async () => {
    const f = fixture()
    await f.service.login(login)
    await f.service.login({ ...login, siteId: 'solov-api' })
    const summaries = await f.service.listSavedAccounts()
    const original = f.content()
    f.restoredIdentity((siteId) => saved(siteId, '8', 'test-rotated-once'))
    await expect(f.service.switchSavedAccount(summaries[0].id)).rejects.toMatchObject({ code: 'PROTOCOL' })
    expect(f.content()).toBe(original)
    expect(f.service.getSiteId()).toBe('solov-api')
    expect(f.clients.at(-1)!.client.logout).toHaveBeenCalledTimes(1)
  })
  it('says the saved account expired, not the current one, when switching to a dead saved login', async () => {
    for (const failure of ['invalid', 'unauthorized'] as const) {
      const f = fixture()
      await f.service.login(login)
      await f.service.login({ ...login, siteId: 'solov-api' })
      const summaries = await f.service.listSavedAccounts()
      const createClient = f.options.createClient
      f.options.createClient = (siteId, callback) => {
        const created = createClient(siteId, callback)
        if (failure === 'invalid') f.clients.at(-1)!.restoreValid = false
        else f.clients.at(-1)!.restoreError = new RealmAccountError('UNAUTHORIZED')
        return created
      }
      await expect(f.service.switchSavedAccount(summaries[0].id)).rejects.toMatchObject({ code: 'SAVED_EXPIRED' })
      // 当前账号原样留着，过期的那条也还在列表里，等用户重新登录它。
      expect(f.service.getSiteId()).toBe('solov-api')
      expect(f.service.client.getSessionState().authenticated).toBe(true)
      expect(await f.service.listSavedAccounts()).toHaveLength(2)
    }
  })
  it('rejects forgetting the current account through the inactive-account action', async () => {
    const f = fixture()
    await f.service.login(login)
    await f.service.login({ ...login, siteId: 'solov-api' })
    const summaries = await f.service.listSavedAccounts()
    await expect(f.service.removeSavedAccount(summaries[1].id)).rejects.toMatchObject({ code: 'BUSY' })
    expect((await f.service.listSavedAccounts()).map((entry) => entry.id)).toEqual(summaries.map((entry) => entry.id))
    expect(f.service.getSiteId()).toBe('solov-api')
    await f.service.removeSavedAccount(summaries[0].id)
    expect((await f.service.listSavedAccounts()).map((entry) => entry.id)).toEqual([summaries[1].id])
    await f.service.logout()
    expect(await f.service.listSavedAccounts()).toEqual([])
  })
})

describe('realm account server-side sign-out', () => {
  function endServerSessionMock(client: RelayBackendClient) {
    return vi.mocked(client.endServerSession!)
  }
  function totalServerSignOuts(f: ReturnType<typeof fixture>): number {
    return f.clients.reduce((sum, entry) => sum + endServerSessionMock(entry.client).mock.calls.length, 0)
  }

  it('revokes the server session exactly once on an explicit logout, before local credentials are dropped', async () => {
    const f = fixture()
    await f.service.login(login)
    const active = f.clients[1]
    await f.service.logout()
    expect(endServerSessionMock(active.client)).toHaveBeenCalledOnce()
    expect(active.serverSessionsEnded).toEqual(['7'])
    expect(endServerSessionMock(active.client).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(active.client.logout).mock.invocationCallOrder[0])
    expect(totalServerSignOuts(f)).toBe(1)
    expect(f.service.client.getSessionState().authenticated).toBe(false)
    expect(await f.vault.active()).toBeNull()
  })

  it('signs out locally even when the server call fails or never answers', async () => {
    for (const outcome of ['reject', 'hang'] as const) {
      const f = fixture()
      await f.service.login(login)
      endServerSessionMock(f.clients[1].client).mockImplementation(() => (
        outcome === 'reject' ? Promise.reject(new Error('network down')) : new Promise<void>(() => undefined)
      ))
      await expect(f.service.logout()).resolves.toBeUndefined()
      expect(f.service.client.getSessionState().authenticated).toBe(false)
      expect(await f.vault.active()).toBeNull()
      expect(await f.service.listSavedAccounts()).toEqual([])
      await expect(f.service.login(login)).resolves.toMatchObject({ siteId: 'solov' })
    }
  })

  it('does not revoke anything when the local sign-out cannot be persisted', async () => {
    const f = fixture()
    await f.service.login(login)
    f.fail(true)
    await expect(f.service.logout()).rejects.toMatchObject({ code: 'STORAGE' })
    expect(totalServerSignOuts(f)).toBe(0)
    expect(f.service.client.getSessionState().authenticated).toBe(true)
  })

  it('keeps saved accounts alive on the server across switching, re-login and removal', async () => {
    const f = fixture()
    await f.service.login(login)
    await f.service.login({ ...login, siteId: 'solov-api' })
    const summaries = await f.service.listSavedAccounts()
    await f.service.switchSavedAccount(summaries[0].id)
    await f.service.switchSavedAccount(summaries[1].id)
    await f.service.login({ ...login, username: '8' })
    await f.service.removeSavedAccount(summaries[1].id)
    await expect(f.service.login({ ...login, password: 'bad' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(totalServerSignOuts(f)).toBe(0)
    // Every switched-away client was still discarded locally.
    expect(f.clients.filter((entry) => vi.mocked(entry.client.logout).mock.calls.length > 0).length).toBeGreaterThan(0)
  })

  it('still signs out locally with nothing signed in, leaving the no-request decision to the client', async () => {
    const f = fixture()
    await f.service.logout()
    expect(f.clients[0].serverSessionsEnded).toEqual([null])
    expect(f.service.client.getSessionState().authenticated).toBe(false)
  })

  it('never exposes server-side revocation through the business client proxy', async () => {
    const f = fixture()
    await f.service.login(login)
    expect(f.service.client.endServerSession).toBeUndefined()
    expect(Reflect.get(f.service.client, 'endPersistedServerSession')).toBeUndefined()
    expect(totalServerSignOuts(f)).toBe(0)
  })
})

describe('realm account re-login of the same account (#476)', () => {
  function savedSignOuts(f: ReturnType<typeof fixture>): RealmSavedAccount[] {
    return f.clients.flatMap((entry) => entry.savedSessionsEnded)
  }
  function liveSignOuts(f: ReturnType<typeof fixture>): Array<string | null> {
    return f.clients.flatMap((entry) => entry.serverSessionsEnded)
  }

  it('revokes the replaced session of the signed-in client when the same account logs in again', async () => {
    const f = fixture()
    await f.service.login(login)
    f.loginToken('test-second-login')
    await f.service.login(login)
    expect(f.clients[1].serverSessionsEnded).toEqual(['7'])
    expect(f.clients[2].serverSessionsEnded).toEqual([])
    expect(savedSignOuts(f)).toEqual([])
    expect((await f.vault.active())?.credential).toEqual(saved('solov', '7', 'test-second-login').credential)
    expect(f.service.client.getSessionState().account?.userId).toBe(7)
  })

  it('revokes the stored session a re-login overwrites while another account is active', async () => {
    const f = fixture()
    await f.service.login(login)
    await f.service.login({ ...login, siteId: 'solov-api' })
    f.loginToken('test-second-login')
    await f.service.login(login)
    expect(savedSignOuts(f).map((entry) => entry.credential)).toEqual([saved('solov', '7', 'test-original').credential])
    // The api-account session is still saved on this machine and stays valid.
    expect(liveSignOuts(f)).toEqual([])
    expect(await f.service.listSavedAccounts()).toHaveLength(2)
  })

  it('revokes the stored session of a stalled restore that the user replaced by logging in', async () => {
    const f = fixture()
    await f.vault.activate(saved())
    let fail = true
    const restarted = createRealmAccountService({ ...f.options, createClient: (siteId, callback) => {
      const result = f.options.createClient(siteId, callback)
      if (fail) f.clients[f.clients.length - 1].restoreError = new RealmAccountError('UNAVAILABLE')
      return result
    } })
    await expect(restarted.restoreActive()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    expect(restarted.stalledAccount()).not.toBeNull()
    fail = false
    f.loginToken('test-second-login')
    await restarted.login(login)
    expect(savedSignOuts(f).map((entry) => entry.credential)).toEqual([saved('solov', '7', 'test-original').credential])
    expect(liveSignOuts(f)).toEqual([])
    expect(restarted.stalledAccount()).toBeNull()
  })

  it('refuses a re-login it cannot check against the stored session and ends the new one instead', async () => {
    const f = fixture()
    await f.service.login(login)
    await f.service.login({ ...login, siteId: 'solov-api' })
    const get = vi.fn(async () => { throw new Error('disk hiccup') })
    const failing = createRealmAccountService({ ...f.options, vault: { ...f.vault, get } })
    await failing.restoreActive()
    const before = f.content()
    f.loginToken('test-second-login')
    await expect(failing.login(login)).rejects.toMatchObject({ code: 'STORAGE' })
    expect(get).toHaveBeenCalledOnce()
    // The stored solov cookie is still there to sign out later, and the fresh
    // session this machine could not keep has already been ended.
    expect(f.content()).toBe(before)
    expect((await f.vault.get(saved()))?.credential).toEqual(saved('solov', '7', 'test-original').credential)
    expect(f.clients[f.clients.length - 1].serverSessionsEnded).toEqual(['7'])
    expect(savedSignOuts(f)).toEqual([])
    expect(failing.client.getSessionState().authenticated).toBe(true)
    expect((await f.vault.active())?.realmId).toBe('api-account')
  })

  it('keeps why the saved accounts could not be read: a refused keychain needs its own advice', async () => {
    const f = fixture()
    await f.service.login(login)
    const refused = new RealmVaultStorageError('availability')
    const failing = createRealmAccountService({ ...f.options, vault: { ...f.vault, get: async () => { throw refused } } })
    await expect(failing.login(login)).rejects.toBe(refused)
  })

  it('keeps sessions alive when nothing was replaced: other accounts, first logins, switching', async () => {
    const f = fixture()
    await f.service.login(login)
    await f.service.login({ ...login, username: '8' })
    const summaries = await f.service.listSavedAccounts()
    await f.service.switchSavedAccount(summaries[0].id)
    expect(liveSignOuts(f)).toEqual([])
    expect(savedSignOuts(f)).toEqual([])
  })

  it('revokes a new server session that could not be saved and keeps the previous account', async () => {
    const f = fixture()
    await f.service.login({ ...login, username: '8' })
    f.fail(true)
    f.loginToken('test-unsaved')
    await expect(f.service.login(login)).rejects.toMatchObject({ code: 'STORAGE' })
    const candidate = f.clients[f.clients.length - 1]
    expect(candidate.serverSessionsEnded).toEqual(['7'])
    expect(f.clients[1].serverSessionsEnded).toEqual([])
    expect(f.service.client.getSessionState().account?.userId).toBe(8)
    expect(savedSignOuts(f)).toEqual([])
  })

  it('sends nothing for a rejected password', async () => {
    const f = fixture()
    await f.service.login(login)
    await expect(f.service.login({ ...login, password: 'bad' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(liveSignOuts(f)).toEqual([])
    expect(savedSignOuts(f)).toEqual([])
  })
})

describe('realm account removal of a saved account', () => {
  function savedSignOuts(f: ReturnType<typeof fixture>): RealmSavedAccount[] {
    return f.clients.flatMap((entry) => entry.savedSessionsEnded)
  }
  function liveSignOuts(f: ReturnType<typeof fixture>): Array<string | null> {
    return f.clients.flatMap((entry) => entry.serverSessionsEnded)
  }

  it('revokes the removed account\'s stored session on the server and leaves the signed-in one alone', async () => {
    const f = fixture()
    await f.service.login(login)
    await f.service.login({ ...login, siteId: 'solov-api' })
    const summaries = await f.service.listSavedAccounts()
    const signedIn = f.clients.length
    await f.service.removeSavedAccount(summaries[0].id)
    expect(savedSignOuts(f)).toEqual([saved('solov', '7', 'test-original')])
    // A detached client of the removed account's own site sends it; nothing
    // is restored into it and no live session is touched.
    const sender = f.clients[f.clients.length - 1]
    expect(f.clients).toHaveLength(signedIn + 1)
    expect(sender.siteId).toBe('solov')
    expect(sender.savedSessionsEnded).toHaveLength(1)
    expect(sender.restore).not.toHaveBeenCalled()
    expect(sender.client.getSessionState().authenticated).toBe(false)
    expect(liveSignOuts(f)).toEqual([])
    expect(f.service.getSiteId()).toBe('solov-api')
    expect(f.service.client.getSessionState().authenticated).toBe(true)
    expect((await f.service.listSavedAccounts()).map((entry) => entry.id)).toEqual([summaries[1].id])
  })

  it('removes the account even when the server sign-out fails or never answers', async () => {
    for (const outcome of ['reject', 'hang', 'throw'] as const) {
      const f = fixture()
      await f.service.login(login)
      await f.service.login({ ...login, username: '8' })
      const summaries = await f.service.listSavedAccounts()
      const createClient = f.options.createClient
      f.options.createClient = (siteId, callback) => {
        const created = createClient(siteId, callback)
        return { ...created, endSavedSession: () => {
          if (outcome === 'throw') throw new Error('network down')
          return outcome === 'reject' ? Promise.reject(new Error('network down')) : new Promise<void>(() => undefined)
        } }
      }
      await expect(f.service.removeSavedAccount(summaries[0].id)).resolves.toBeUndefined()
      expect((await f.service.listSavedAccounts()).map((entry) => entry.id)).toEqual([summaries[1].id])
      expect(f.service.client.getSessionState().account?.userId).toBe(8)
    }
  })

  it('revokes nothing when the account is not actually removed', async () => {
    const f = fixture()
    await f.service.login(login)
    await f.service.login({ ...login, username: '8' })
    const summaries = await f.service.listSavedAccounts()
    // The signed-in account is refused outright.
    await expect(f.service.removeSavedAccount(summaries[1].id)).rejects.toMatchObject({ code: 'BUSY' })
    // A removal that cannot be written keeps the account usable, so its
    // server session must stay valid too.
    f.fail(true)
    await expect(f.service.removeSavedAccount(summaries[0].id)).rejects.toMatchObject({ code: 'STORAGE' })
    f.fail(false)
    expect(savedSignOuts(f)).toEqual([])
    expect(liveSignOuts(f)).toEqual([])
    expect(await f.service.listSavedAccounts()).toHaveLength(2)
    await expect(f.service.switchSavedAccount(summaries[0].id)).resolves.toMatchObject({ authenticated: true })
  })

  it('sends nothing for a backend that has no way to end a stored session', async () => {
    const f = fixture()
    await f.service.login({ ...login, siteId: 'solov-api' })
    await f.service.login(login)
    const summaries = await f.service.listSavedAccounts()
    const createClient = f.options.createClient
    f.options.createClient = (siteId, callback) => {
      const { endSavedSession: _omitted, ...created } = createClient(siteId, callback)
      return created
    }
    await expect(f.service.removeSavedAccount(summaries[0].id)).resolves.toBeUndefined()
    expect(savedSignOuts(f)).toEqual([])
    expect(liveSignOuts(f)).toEqual([])
    expect((await f.service.listSavedAccounts()).map((entry) => entry.id)).toEqual([summaries[1].id])
  })
})

describe('realm account session-only login (Linux without a keyring)', () => {
  it('signs in and tells the renderer the login will not be remembered', async () => {
    const f = fixture({ vault: createSessionRealmAccountVault() })
    expect(f.service.client.getSessionState()).toMatchObject({ authenticated: false, sessionOnly: true })
    const result = await f.service.login(login)
    expect(result).toMatchObject({ siteId: 'solov', sessionOnly: true })
    expect(f.service.client.getSessionState()).toMatchObject({ authenticated: true, sessionOnly: true })
    await expect(f.service.client.getBalance()).resolves.toEqual({ quota: 100 })
    // The durable fixture is never written; the session vault has no file at all.
    expect(f.content()).toBeNull()
  })
  it('switches between this run\'s accounts and signs out without a keyring', async () => {
    const f = fixture({ vault: createSessionRealmAccountVault() })
    await f.service.login(login)
    await f.service.login({ ...login, siteId: 'solov-api' })
    const summaries = await f.service.listSavedAccounts()
    expect(summaries).toHaveLength(2)
    expect((await f.service.switchSavedAccount(summaries[0].id)).siteId).toBe('solov')
    await f.service.logout()
    expect(f.service.client.getSessionState().authenticated).toBe(false)
  })
  it('starts the next launch signed out', async () => {
    const f = fixture({ vault: createSessionRealmAccountVault() })
    await f.service.login(login)
    const restarted = createRealmAccountService({ ...f.options, vault: createSessionRealmAccountVault() })
    expect(await restarted.restoreActive()).toBe(false)
    expect(await restarted.listSavedAccounts()).toEqual([])
  })
  it('never marks a durable login as session-only', async () => {
    const f = fixture()
    expect(f.service.client.getSessionState()).not.toHaveProperty('sessionOnly')
    expect(await f.service.login(login)).not.toHaveProperty('sessionOnly')
    expect(f.service.client.getSessionState()).not.toHaveProperty('sessionOnly')
  })
})

// yoyo 2026-12-04：星芒站那套只认星芒账号，历史站那套只认历史账号（package-site.ts）。
describe('realm account service in a package that takes one account kind', () => {
  for (const [accountSite, otherSite] of [['solov', 'solov-api'], ['solov-api', 'solov']] as const) {
    it(`refuses a ${otherSite} login before any backend sees the password in the ${accountSite} package`, async () => {
      const f = fixture({ accountSite })
      expect(f.service.getSiteId()).toBe(accountSite)
      await expect(f.service.login({ ...login, siteId: otherSite })).rejects.toMatchObject({ code: 'OTHER_PACKAGE' })
      expect(f.clients.some((item) => vi.mocked(item.client.login).mock.calls.length > 0)).toBe(false)
      expect(f.service.client.getSessionState().authenticated).toBe(false)
      expect(f.content()).toBeNull()
      const result = await f.service.login({ ...login, siteId: accountSite })
      expect(result.siteId).toBe(accountSite)
    })

    it(`keeps a stored ${otherSite} account untouched and stays signed out instead of restoring it in the ${accountSite} package`, async () => {
      const f = fixture()
      await f.vault.activate(saved(otherSite, '42'))
      const before = f.content()
      const restarted = createRealmAccountService({ ...f.options, accountSite })
      expect(await restarted.restoreActive()).toBe(false)
      // No request at all: a refresh would rotate the stored credential, and the record must stay
      // exactly as it was for the other package to pick it up.
      expect(f.clients.filter((item) => item.restore.mock.calls.length > 0)).toEqual([])
      expect(f.content()).toBe(before)
      expect((await f.vault.active())?.userId).toBe('42')
      expect(restarted.stalledAccount()).toBeNull()
      // Nothing in the session names the stored account or its kind: the screen is the ordinary welcome page.
      const state = restarted.client.getSessionState()
      expect(state).toMatchObject({ authenticated: false, account: null, siteId: accountSite })
      expect(state).not.toHaveProperty('restoring')
      expect(await restarted.listSavedAccounts()).toEqual([])
    })

    it(`signs in an account the ${accountSite} package takes next to a stored ${otherSite} one, and keeps the other record`, async () => {
      const f = fixture()
      await f.vault.activate(saved(otherSite, '42'))
      const restarted = createRealmAccountService({ ...f.options, accountSite })
      await restarted.restoreActive()
      await restarted.login({ ...login, siteId: accountSite })
      const state = restarted.client.getSessionState()
      expect(state.authenticated).toBe(true)
      expect((await f.vault.list()).map((entry) => entry.realmId).sort()).toEqual(['api-account', 'xm-account'])
      expect((await restarted.listSavedAccounts()).map((entry) => entry.origin)).toEqual([accountSite === 'solov' ? 'https://xm.solov.cc' : 'https://api.solov.cc'])
    })

    it(`refuses to switch to a saved ${otherSite} account in the ${accountSite} package`, async () => {
      const f = fixture()
      await f.service.login({ ...login, siteId: otherSite })
      const id = savedAccountId(otherSite === 'solov' ? 'https://xm.solov.cc' : 'https://api.solov.cc', 7)
      const restarted = createRealmAccountService({ ...f.options, accountSite })
      await expect(restarted.switchSavedAccount(id)).rejects.toMatchObject({ code: 'OTHER_PACKAGE' })
      expect(restarted.client.getSessionState().authenticated).toBe(false)
    })
  }

  it('never sends a password to the site this machine remembers for it when the package does not take that site', async () => {
    const f = fixture()
    await f.service.login({ ...login, siteId: 'solov-api' })
    await f.service.logout()
    const restarted = createRealmAccountService({ ...f.options, accountSite: 'solov' })
    const { siteId: _siteId, ...withoutSite } = login
    await expect(restarted.login(withoutSite)).rejects.toMatchObject({ code: 'OTHER_PACKAGE' })
    expect(f.clients.slice(2).some((item) => vi.mocked(item.client.login).mock.calls.length > 0)).toBe(false)
  })

  it('takes both account kinds when no package kind is given, as before', async () => {
    const f = fixture()
    await f.vault.activate(saved('solov-api', '42'))
    const restarted = createRealmAccountService(f.options)
    expect(await restarted.restoreActive()).toBe(true)
    expect(restarted.client.getSessionState()).toMatchObject({ authenticated: true, siteId: 'solov-api' })
  })
})
