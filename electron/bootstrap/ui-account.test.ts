import { describe, expect, it, vi } from 'vitest'
import { NewApiTwoFactorRequiredError } from '../new-api-client'
import { accountRealms } from '../realm-account'
import { createUiAccountHost, type UiAccountHostOptions } from './ui-account'

const savedId = '8'.repeat(64)

function createFixture() {
  let userId: number | null = 7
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
    realmAccounts,
    stopAccountWork: () => { order.push('stop') },
    clearSkillSecrets,
  })
  return { host, switchSavedAccount, clearSkillSecrets, order, setNext(next: number | Error) { nextUserId = next } }
}

describe('1.0 account host', () => {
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
