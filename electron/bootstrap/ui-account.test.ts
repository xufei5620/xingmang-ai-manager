import { describe, expect, it, vi } from 'vitest'
import { createAccountStartupGate } from '../account-startup-gate'
import { NewApiLoginRejectedError, NewApiTwoFactorRequiredError, twoFactorInvalidCodeMessage } from '../new-api-client'
import { accountRealms, RealmAccountError } from '../realm-account'
import { createUiAccountHost, type UiAccountHostOptions } from './ui-account'

const savedId = '8'.repeat(64)

function createFixture(startup?: UiAccountHostOptions['startup'], supportsRememberLogin = false) {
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
    switchSavedAccount,
    listSavedAccounts: async () => [{ id: savedId, username: 'user-8', origin: accountRealms['xm-account'].origin, userId: 8, updatedAt: '2026-12-26T00:00:00.000Z' }],
    getSiteId: () => 'solov',
    assertReady: () => undefined,
    client: {
      capabilities: {},
      getActiveSiteId: () => 'solov',
      getSessionRevision: () => revision,
      getSessionState: () => ({
        authenticated: userId !== null,
        account: userId === null ? null : { userId, username: `user-${userId}`, group: null },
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
    realmAccounts, startup,
    supportsRememberLogin: () => supportsRememberLogin,
    stopAccountWork: () => { order.push('stop') },
    clearSkillSecrets,
  })
  return { host, signIn, switchSavedAccount, clearSkillSecrets, order, setNext(next: number | Error) { nextUserId = next } }
}

describe('1.0 account host', () => {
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

  it('stops the running work before signing out and clears afterwards', async () => {
    const fixture = createFixture()
    expect(await fixture.host.service.logout()).toMatchObject({ ok: true })
    expect(fixture.order).toEqual(['stop', 'logout', 'clear'])
  })
})
