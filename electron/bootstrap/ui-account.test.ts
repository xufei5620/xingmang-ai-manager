import { describe, expect, it, vi } from 'vitest'
import { createAccountStartupGate } from '../account-startup-gate'
import { NewApiLoginRejectedError, NewApiNetworkError, NewApiTwoFactorRequiredError, twoFactorInvalidCodeMessage } from '../new-api-client'
import { networkFailureMessages, proxyAuthRequiredMessage } from '../network-failure'
import { accountRealms, RealmAccountError } from '../realm-account'
import { unsavedWorks } from '../quit-blocking-tasks'
import { createUiAccountHost, type UiAccountHostOptions } from './ui-account'

const savedId = '8'.repeat(64)

function createFixture(startup?: UiAccountHostOptions['startup'], supportsRememberLogin = false, realmId: keyof typeof accountRealms = 'xm-account', activeWork?: UiAccountHostOptions['activeWork']) {
  const { origin, siteId } = accountRealms[realmId]
  const read = vi.fn<() => Promise<{ version: 1; identifier: string; password: string } | null>>().mockResolvedValue(null)
  let userId: number | null = startup ? null : 7
  let revision = 1
  let nextUserId: number | Error = 7
  const order: string[] = []

  async function signIn() {
    if (nextUserId instanceof Error) throw nextUserId
    userId = nextUserId
    revision += 1
    return { account: { userId, username: `user-${userId}`, group: null, role: 1, quota: 0, usedQuota: 0 } }
  }

  const switchSavedAccount = vi.fn(async (_id: string) => signIn())
  const realmAccounts = {
    isTransitioning: vi.fn(() => false),
    switchSavedAccount,
    listSavedAccounts: async () => [{ id: savedId, username: 'user-8', origin, userId: 8, updatedAt: '2026-12-26T00:00:00.000Z' }],
    getSiteId: () => siteId,
    assertReady: () => undefined,
    client: {
      capabilities: {},
      getActiveSiteId: () => siteId,
      getSessionRevision: () => revision,
      getSessionState: () => ({
        authenticated: userId !== null,
        account: userId === null ? null : { userId, username: `user-${userId}@example.test`, group: null },
      }),
      getStatus: vi.fn(),
    },
    login: vi.fn(signIn),
    completeTwoFactorLogin: vi.fn(signIn),
    logout: vi.fn(async () => {
      order.push('logout')
      userId = null
      revision += 1
    }),
  } as unknown as UiAccountHostOptions['realmAccounts']

  const clearSkillSecrets = vi.fn(async () => { order.push('clear') })
  const host = createUiAccountHost({
    realmAccounts, startup, activeWork,
    supportsRememberLogin: () => supportsRememberLogin,
    credentialsStore: () => ({ read, save: vi.fn(), clear: vi.fn() }),
    stopAccountWork: () => { order.push('stop') },
    clearSkillSecrets,
  })
  return { host, read, realmAccounts, login: realmAccounts.login, signIn, switchSavedAccount, clearSkillSecrets, order, setNext(next: number | Error) { nextUserId = next } }
}

describe('1.0 account host', () => {
  it('counts possibly sent messages separately without revealing drafts or telling the next account', async () => {
    const work = [
      { label: 'private label', count: 1, mayCost: false, message: 'maybe-sent' as const, text: 'private text' },
      { label: '草稿', count: 2, mayCost: false, message: 'unsent' as const },
    ]
    const { host } = createFixture(undefined, false, 'xm-account', () => work)
    const first = await host.service.getSession()
    expect(first).toMatchObject({ ok: true, data: { runningWork: [], unconfirmedMessageCount: 1 } })
    expect(JSON.stringify(first)).not.toMatch(/private|maybe-sent|unsent|草稿/)
    const message = work.shift()!
    expect(await host.service.getSession()).not.toHaveProperty('data.unconfirmedMessageCount')
    work.push(message)
    await host.service.logout()
    expect(await host.service.getSession()).not.toHaveProperty('data.unconfirmedMessageCount')
    host.dispose()
  })

  it('reads current running work for account changes without returning drafts, task details or stopped work', async () => {
    const work = [
      { label: '多 AI 分工', count: 2, mayCost: true, title: 'private task' },
      { label: '邮件汇报', count: 1, mayCost: false },
      { label: '安装', count: 2, mayCost: false, keepsRunning: 2 },
      { label: '首页工具安装', count: 1, mayCost: false, mayStop: true as const },
      { label: '画布', count: 1, mayCost: false, unsaved: true as const },
      unsavedWorks(3, 1),
      { label: '消息', count: 1, mayCost: true, message: 'maybe-sent' as const },
      { label: 'Bot', count: 0, mayCost: true },
    ]
    const { host, order } = createFixture(undefined, false, 'xm-account', () => work)
    const first = await host.service.getSession()
    expect(first.ok && first.data.runningWork).toEqual([
      { label: '多 AI 分工', count: 2, mayCost: true },
      { label: '邮件汇报', count: 1, mayCost: false },
      { label: '安装', count: 2, mayCost: false, keepsRunning: 2 },
      { label: '首页工具安装', count: 1, mayCost: false, mayStop: true },
      { label: '生成好的作品', count: 3, mayCost: false, unsaved: true, keepsRunning: 1 },
    ])
    work.length = 0
    expect(await host.service.getSession()).toMatchObject({ ok: true, data: { runningWork: [] } })
    expect(order).toEqual([])
    host.dispose()
  })

  it('includes live Bot work but never unsent messages or work from a signed-out session', async () => {
    const bot = { label: 'Bot', count: 1, mayCost: true }
    const moving = { label: '文件整理', count: 2, mayCost: false }
    const activeWork = vi.fn(() => [bot, moving, { label: '消息', count: 1, mayCost: false, message: 'unsent' as const }])
    const { host } = createFixture(undefined, false, 'api-account', activeWork)
    try {
      const result = await host.service.getSession()
      expect(result.ok && result.data.runningWork).toEqual([bot, moving])
      expect(await host.service.logout()).toMatchObject({ ok: true })
      const signedOut = await host.service.getSession()
      expect(signedOut).toMatchObject({ ok: true, data: { authenticated: false } })
      expect(signedOut).not.toHaveProperty('data.runningWork')
      expect(activeWork).toHaveBeenCalledOnce()
    } finally { host.dispose() }
  })

  describe.each(['xm-account', 'api-account'] as const)('%s login failures', (realmId) => {
    const identifier = 'user-7@example.test'
    const stored = { version: 1 as const, identifier, password: 'fixture-saved-password' }

    it('asks for fresh input without reporting missing, unreadable or mismatched local credentials as rejected', async () => {
      const { host, read, login } = createFixture(undefined, true, realmId)
      read.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('private-store')).mockResolvedValueOnce({ ...stored, identifier: 'other@example.test' })
      for (let i = 0; i < 3; i++) {
        const result = await host.service.login({ identifier, useStoredCredential: true })
        expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_CREDENTIALS', storedCredentialUnavailable: true, customerMessage: expect.stringContaining('重新输入') } })
        expect(result).not.toHaveProperty('error.problemCode')
        expect(JSON.stringify(result)).not.toMatch(/密码不正确|密码错误|private-store|example\.test|fixture-saved-password/)
      }
      expect(login).not.toHaveBeenCalled()
      host.dispose()
    })

    it('numbers a definite service rejection for both typed and remembered passwords', async () => {
      const { host, read, login, setNext } = createFixture(undefined, true, realmId)
      read.mockResolvedValue(stored)
      setNext(realmId === 'xm-account' ? new NewApiLoginRejectedError() : new RealmAccountError('LOGIN_REJECTED'))
      for (const input of [{ identifier, loginPassword: 'fixture-typed-password' }, { identifier, useStoredCredential: true as const }]) {
        const result = await host.service.login(input)
        expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_CREDENTIALS', problemCode: 'P05-app-auth' } })
        expect(result).not.toHaveProperty('error.storedCredentialUnavailable')
        expect(JSON.stringify(result)).not.toMatch(/example\.test|fixture-(typed|saved)-password/)
      }
      expect(login).toHaveBeenCalledTimes(2)
      host.dispose()
    })

    it.each([
      ['timeout', 'ERR_TIMED_OUT', 'P05-app-time'],
      ['proxy', 'ERR_PROXY_CONNECTION_FAILED', 'P05-app-proxy'],
      ['offline', 'ERR_INTERNET_DISCONNECTED', 'P05-app-net'],
      ['tls', 'ERR_CERT_AUTHORITY_INVALID', 'P05-app-cert'],
      ['certDate', 'ERR_CERT_DATE_INVALID', 'P05-app-cert'],
      ['proxy', 'ERR_PROXY_AUTH_REQUESTED', 'P05-app-proxy'],
    ] as const)('keeps the safe message and code for %s (%s) through every sign-in path', async (reason, errorCode, problemCode) => {
      const { host, read, setNext } = createFixture(undefined, true, realmId)
      const customerMessage = errorCode === 'ERR_PROXY_AUTH_REQUESTED' ? proxyAuthRequiredMessage : networkFailureMessages[reason]
      read.mockResolvedValue(stored)
      setNext(realmId === 'xm-account' ? new NewApiNetworkError(reason, 'private-details', customerMessage)
        : reason === 'timeout' ? new RealmAccountError('TIMEOUT') : new RealmAccountError('NETWORK', new Error(`net::${errorCode} private-details`)))
      const results = [
        await host.service.login({ identifier, loginPassword: 'fixture-typed-password' }),
        await host.service.login({ identifier, useStoredCredential: true }),
        await host.service.reauthenticate({ loginPassword: 'fixture-typed-password' }),
        await host.service.switchSavedAccount({ savedAccountId: savedId }),
      ]
      for (const result of results) {
        expect(result).toEqual({ ok: false, error: { code: 'NETWORK_ERROR', retryable: true, actionHint: 'retry', customerMessage, problemCode } })
      }
      host.dispose()
    })
  })

  it('adds a short authentication code without replacing the sign-in error or clearing secrets', async () => {
    const fixture = createFixture()
    fixture.setNext(new NewApiLoginRejectedError())
    expect(await fixture.host.service.login({ identifier: 'b', loginPassword: 'wrong' })).toEqual({
      ok: false,
      error: {
        code: 'INVALID_CREDENTIALS',
        customerMessage: '账号或密码不正确，请核对后重试。',
        retryable: false,
        actionHint: 'sign-in',
        problemCode: 'P05-app-auth',
      },
    })
    expect(fixture.clearSkillSecrets).not.toHaveBeenCalled()
  })

  it('identifies network and authentication failures during reauthentication and saved-account switches', async () => {
    const { host, setNext, clearSkillSecrets } = createFixture()
    setNext(new RealmAccountError('NETWORK'))
    expect(await host.service.reauthenticate({ loginPassword: 'wrong' })).toMatchObject({
      ok: false, error: { code: 'NETWORK_ERROR', problemCode: 'P05-app-net', retryable: true },
    })
    expect(await host.service.switchSavedAccount({ savedAccountId: savedId })).toMatchObject({
      ok: false, error: { code: 'NETWORK_ERROR', problemCode: 'P05-app-net' },
    })
    setNext(new RealmAccountError('SAVED_EXPIRED'))
    expect(await host.service.switchSavedAccount({ savedAccountId: savedId })).toMatchObject({
      ok: false, error: { code: 'SAVED_ACCOUNT_EXPIRED', problemCode: 'P05-app-auth', actionHint: 'sign-in' },
    })
    expect(clearSkillSecrets).not.toHaveBeenCalled()
  })

  it('numbers only a rejected second factor, not the challenge, malformed input or a stale submission', async () => {
    const { host, setNext } = createFixture()
    expect(await host.service.submitTwoFactorCode({ twoFactorCode: '123456' })).not.toHaveProperty('error.problemCode')
    setNext(new NewApiTwoFactorRequiredError('flow-token', Date.now() + 60_000))
    const challenge = await host.service.login({ identifier: 'b', loginPassword: 'password-b' })
    expect(challenge).toMatchObject({ ok: true, data: { status: 'two-factor-required' } })
    expect(await host.service.submitTwoFactorCode({ twoFactorCode: '' })).not.toHaveProperty('error.problemCode')
    setNext(new Error(twoFactorInvalidCodeMessage))
    expect(await host.service.submitTwoFactorCode({ twoFactorCode: '123456' })).toMatchObject({
      ok: false, error: { code: 'TWO_FACTOR_INVALID_CODE', problemCode: 'P05-app-auth' },
    })
    host.dispose()
  })

  it('does not infer a code from message text, missing local credentials, cancellation or validation errors', async () => {
    const { host, setNext } = createFixture(undefined, true)
    const input = { identifier: 'b', loginPassword: 'password-b' }
    setNext(new Error('账号或密码错误，请检查后重试'))
    expect(await host.service.login(input)).not.toHaveProperty('error.problemCode')
    setNext(new RealmAccountError('ABORTED'))
    expect(await host.service.login(input)).not.toHaveProperty('error.problemCode')
    const missing = await host.service.login({ useStoredCredential: true })
    expect(missing).toMatchObject({ ok: false, error: { code: 'INVALID_CREDENTIALS' } })
    expect(missing).not.toHaveProperty('error.problemCode')
    expect(await host.service.login({ identifier: '', loginPassword: '' })).not.toHaveProperty('error.problemCode')
    expect(await host.service.switchSavedAccount({ savedAccountId: 'bad' })).not.toHaveProperty('error.problemCode')
  })

  it('keeps the first session read behind the startup budget while the saved account is still unknown', async () => {
    let finish!: () => void
    const settled = new Promise<void>((resolve) => { finish = resolve })
    const gate = createAccountStartupGate({ settled, budgetMs: 3000, offline: false, restoringAccount: () => null })
    const { host, signIn } = createFixture({ gate, settled })
    const first = host.service.getSession()
    await Promise.resolve()
    await signIn()
    host.onSessionChanged()
    finish()
    expect(await first).toMatchObject({ ok: true, data: { authenticated: true, restoring: null } })
    host.dispose()
  })

  it.each([true, false])('keeps a delayed startup neutral until the saved account check settles (saved %s)', async (saved) => {
    let finish!: () => void
    const settled = new Promise<void>((resolve) => { finish = resolve })
    const gate = createAccountStartupGate({ settled, budgetMs: 3000, offline: true, restoringAccount: () => null })
    const { host, signIn } = createFixture({ gate, settled })
    const events: unknown[] = []
    host.service.subscribe((event) => { if (event.type === 'session-changed') events.push(event.session) })
    expect(await host.service.getSession()).toMatchObject({
      ok: true, data: { authenticated: false, lease: null, account: null, restoring: { userId: null, retrying: false } },
    })
    if (saved) await signIn()
    host.onSessionChanged()
    finish()
    await settled
    await Promise.resolve()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ authenticated: saved, restoring: null })
    expect(await host.service.getSession()).toMatchObject({ ok: true, data: { authenticated: saved, restoring: null } })
    host.dispose()
  })

  it('drops the previous owner\'s skill secrets when another person signs in on the same site (2692-9)', async () => {
    const fixture = createFixture()
    fixture.setNext(8)
    expect(await fixture.host.service.login({ identifier: 'b', loginPassword: 'password-b' })).toMatchObject({ ok: true })
    expect(fixture.clearSkillSecrets).toHaveBeenCalledOnce()
  })

  it('keeps them when the same person signs in again or the attempt fails', async () => {
    const fixture = createFixture()
    await fixture.host.service.login({ identifier: 'a', loginPassword: 'password-a' })
    fixture.setNext(new Error('账号或密码错误'))
    expect(await fixture.host.service.login({ identifier: 'b', loginPassword: 'wrong' })).toMatchObject({ ok: false })
    expect(fixture.clearSkillSecrets).not.toHaveBeenCalled()
  })

  it('drops them after the second step finishes the switch, not when the code is requested', async () => {
    const fixture = createFixture()
    fixture.setNext(new NewApiTwoFactorRequiredError('flow-token', Date.now() + 60_000))
    await fixture.host.service.login({ identifier: 'b', loginPassword: 'password-b' })
    expect(fixture.clearSkillSecrets).not.toHaveBeenCalled()
    fixture.setNext(8)
    expect(await fixture.host.service.submitTwoFactorCode({ twoFactorCode: '123456' })).toMatchObject({ ok: true })
    expect(fixture.clearSkillSecrets).toHaveBeenCalledOnce()
  })

  it('hands the input on, so the account that was picked is the one switched to', async () => {
    const { host, switchSavedAccount, setNext, clearSkillSecrets } = createFixture()
    setNext(8)
    expect(await host.service.switchSavedAccount({ savedAccountId: savedId })).toMatchObject({ ok: true })
    expect(switchSavedAccount).toHaveBeenCalledExactlyOnceWith(savedId)
    expect(clearSkillSecrets).toHaveBeenCalledOnce()
  })

  it('does not stop the current work for a concurrent sign-out during account verification', async () => {
    const fixture = createFixture()
    vi.mocked(fixture.realmAccounts.isTransitioning!).mockReturnValue(true)
    expect(await fixture.host.service.logout()).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    expect(fixture.order).toEqual([])
    fixture.host.dispose()
  })

  it('stops the running work before signing out and clears afterwards', async () => {
    const fixture = createFixture()
    expect(await fixture.host.service.logout()).toMatchObject({ ok: true })
    expect(fixture.order).toEqual(['stop', 'logout', 'clear'])
  })
})
