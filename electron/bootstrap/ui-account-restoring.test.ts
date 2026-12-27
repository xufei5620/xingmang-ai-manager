import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAccountRestoreRetry } from '../account-restore-retry'
import { createAccountStartupGate } from '../account-startup-gate'
import type { NewApiLoginInput, NewApiSessionState } from '../new-api-client'
import { parseRealmSavedAccount, RealmAccountError, type RealmSavedAccount } from '../realm-account'
import { createRealmAccountService, type RealmAccountServiceOptions, type RealmAccountSiteId } from '../realm-account-service'
import { createSessionRealmAccountVault } from '../realm-account-vault'
import type { RelayBackendClient } from '../relay-backend'
import type { AccountDomainEvent, AccountSessionSnapshot } from '../ui-bridge/contract'
import { createUiAccountHost } from './ui-account'

function savedAccount(siteId: RealmAccountSiteId, userId: number): RealmSavedAccount {
  const xingmang = siteId === 'solov'
  return parseRealmSavedAccount({
    version: 2,
    realmId: xingmang ? 'xm-account' : 'api-account',
    userId: String(userId),
    username: `user-${userId}@example.test`,
    origin: xingmang ? 'https://xm.solov.cc' : 'https://api.solov.cc',
    credential: xingmang ? { kind: 'new-api', cookies: ['session=test'] } : { kind: 'sub2api', accessToken: 'test-access', refreshToken: 'test-refresh', expiresAt: null },
  })
}

interface StartOptions {
  readonly siteId: RealmAccountSiteId
  /** 账号服务多久才回话。 */
  readonly answerAfterMs: number
  /** 从开机起，过多久才有网。 */
  readonly onlineAfterMs: number
}

/** 开机恢复登录那一段照主程序那样接起来（main.ts），只有账号服务是假的。界面 0.5 秒后来问登没登录。 */
async function start({ siteId, answerAfterMs, onlineAfterMs }: StartOptions) {
  const startedAt = Date.now()
  const vault = createSessionRealmAccountVault()
  await vault.activate(savedAccount(siteId, 7))
  const createClient: RealmAccountServiceOptions['createClient'] = (site, onSessionChange) => {
    let current: RealmSavedAccount | null = null
    async function restore(account: RealmSavedAccount) {
      await new Promise((resolve) => { setTimeout(resolve, answerAfterMs) })
      if (Date.now() - startedAt < onlineAfterMs) throw new RealmAccountError('NETWORK')
      current = account
      onSessionChange(current)
      return true
    }
    const getSessionState = (): NewApiSessionState => ({
      authenticated: current !== null,
      account: current && { userId: Number(current.userId), username: current.username, group: null, role: null, quota: 0, usedQuota: 0 },
    })
    const client = {
      capabilities: {},
      getSessionState,
      logout() { current = null },
      async login({ username, password }: NewApiLoginInput) {
        if (password === 'wrong-password') throw new RealmAccountError('UNAUTHORIZED')
        await restore(savedAccount(site, Number(username)))
        return { account: getSessionState().account, accessExpiresAt: null }
      },
    } as unknown as RelayBackendClient
    return { client, restore, getSavedAccount: () => current }
  }
  const accounts = createRealmAccountService({ vault, createClient, accountSite: siteId, quiesce: async () => undefined, onChanged: () => host.onSessionChanged() })
  const restored = accounts.restoreActive().catch(() => false)
  const settled = restored.then(() => undefined)
  const gate = createAccountStartupGate({ settled, budgetMs: 3000, offline: onlineAfterMs > 0, restoringAccount: () => accounts.restoringAccount() })
  const retry = createAccountRestoreRetry({ restore: () => accounts.restoreActive(), stalled: () => accounts.stalledAccount() !== null })
  void restored.then(() => retry.schedule())
  const host = createUiAccountHost({ realmAccounts: accounts, startup: { gate, settled }, stopAccountWork: () => undefined, clearSkillSecrets: async () => undefined })
  /** 界面先后看到的每一份登录状态。 */
  const seen: AccountSessionSnapshot[] = []
  const events: AccountDomainEvent[] = []
  host.service.subscribe((event) => {
    events.push(event)
    if (event.type === 'session-changed') seen.push(event.session)
  })
  await vi.advanceTimersByTimeAsync(500)
  void host.service.getSession().then((result) => { if (result.ok) seen.push(result.data) })
  return { host, retry, seen, events }
}

describe('restoring the last sign-in at start', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  for (const [siteId, accountKind] of [['solov', 'xingmang'], ['solov-api', 'legacy']] as const) {
    // 首页先给用的那几秒里写的字记在谁名下，界面全看这一份说的站和编号。
    it(`names who is coming back, at the right site, before the sign-in is there (${siteId})`, async () => {
      for (const { answerAfterMs, onlineAfterMs, retrying } of [
        { answerAfterMs: 3_200, onlineAfterMs: 0, retrying: false },
        { answerAfterMs: 6_000, onlineAfterMs: 0, retrying: false },
        { answerAfterMs: 20, onlineAfterMs: 10_000, retrying: true },
      ]) {
        const { retry, seen } = await start({ siteId, answerAfterMs, onlineAfterMs })
        await vi.advanceTimersByTimeAsync(2_600)
        const waiting = seen.at(-1)
        expect(waiting).toMatchObject({ authenticated: false, restoring: { userId: 7, retrying }, capabilities: { accountKind } })
        await vi.advanceTimersByTimeAsync(9_000)
        if (retrying) void retry.retryNow()
        await vi.advanceTimersByTimeAsync(100)
        expect(seen.at(-1)).toMatchObject({ authenticated: true, account: { userId: 7 }, capabilities: { accountKind } })
        expect(seen.at(-2)).toBe(waiting)
      }
    })
  }

  it('refuses to sign in or switch to anyone else until the first try to restore is over', async () => {
    const { host, seen } = await start({ siteId: 'solov', answerAfterMs: 6_000, onlineAfterMs: 0 })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await host.service.login({ identifier: '8', loginPassword: 'test-password' })).toMatchObject({ ok: false })
    await vi.advanceTimersByTimeAsync(4_000)
    expect(seen.filter(({ authenticated }) => authenticated).map(({ account }) => account?.userId)).toEqual([7])
  })

  // 去登录页输错一次密码，恢复还在接着做：界面先听到“换登录了”，紧跟着的这一句说清不是没登录。
  it('says right after a wrong password for another account who is still coming back', async () => {
    const { host, events } = await start({ siteId: 'solov', answerAfterMs: 20, onlineAfterMs: 10_000 })
    await vi.advanceTimersByTimeAsync(1_000)
    events.length = 0
    expect(await host.service.login({ identifier: '8', loginPassword: 'wrong-password' })).toMatchObject({ ok: false })
    expect(events).toMatchObject([
      { type: 'account-scope-reset', lease: null },
      { type: 'session-changed', session: { authenticated: false, restoring: { userId: 7, retrying: true } } },
    ])
  })
})
