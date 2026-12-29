import { describe, expect, it, vi } from 'vitest'
import type { NewApiFetch } from '../new-api-client'
import { createRealmAccountService } from '../realm-account-service'
import { createSessionRealmAccountVault } from '../realm-account-vault'
import type { RuntimeLogStore } from '../runtime-log'
import { createAccountClientFactory, type AccountClientFactoryOptions } from './accounts'

vi.mock('electron', () => ({ safeStorage: {} }))

function ok(data: unknown, cookie?: string) {
  return Response.json({ success: true, message: '', data }, { headers: cookie ? { 'set-cookie': cookie } : {} })
}

function refused(code: string) {
  return Response.json({ success: false, message: 'Unauthorized', code }, { status: 401 })
}

// 两台电脑共用一个假站点，各用自己的账号库。是否拒绝另一台由假站点决定，这里只核对客户端发了什么、怎样处理回话。
async function twoDevices(revokeOnPasswordChange = false) {
  const user = { id: 7, username: 'fixture', group: 'default', role: 1, quota: 100, used_quota: 0 }
  const requests: string[] = []
  let revoked: string | undefined

  async function login(device: string) {
    const vault = createSessionRealmAccountVault()
    let access = `access-${device}`
    let cookie = `refresh_token=fixture-${device}`
    const expires = Date.now() + 15 * 60_000
    const fetchImpl: NewApiFetch = async (url, init) => {
      const action = `${init?.method ?? 'GET'} ${new URL(url).pathname}`
      const headers = new Headers(init?.headers)
      requests.push(`${device} ${action}`)
      if (action === 'POST /api/user/login') return ok({ user, access_token: access, access_expires_at: expires / 1000 }, cookie)
      if (action === 'POST /api/user/auth/refresh') {
        if (headers.get('cookie') !== cookie || revoked === device) return refused('AUTH_SESSION_REVOKED')
        access = `renewed-${device}`
        cookie = `refresh_token=renewed-${device}`
        return ok({ access_token: access }, cookie)
      }
      const own = headers.get('authorization') === `Bearer ${access}` && headers.get('new-api-user') === String(user.id)
      if (action === 'POST /api/user/auth/logout') {
        // 退出不等站点回话，不能靠 fetch 里的异常让测试失败。
        if (own && headers.get('cookie') === cookie) revoked = device
        return ok(null)
      }
      if (!own || revoked === device || (Date.now() >= expires && access === `access-${device}`)) return refused('AUTH_TOKEN_EXPIRED')
      if (action === 'GET /api/user/self') return ok(user)
      if (action === 'POST /api/user/sessions/revoke-others') {
        revoked = device === 'A' ? 'B' : 'A'
        return ok({ revoked_count: 1 })
      }
      if (action === 'POST /api/verify' && JSON.parse(String(init?.body)).scope === 'account.password.change') {
        return ok({ proof_token: `proof-${device}` })
      }
      if (action === 'PUT /api/user/self' && headers.get('x-security-proof') === `proof-${device}`) {
        if (revokeOnPasswordChange) revoked = device === 'A' ? 'B' : 'A'
        access = `changed-${device}`
        return ok({ access_token: access })
      }
      throw new Error(`Unexpected fixture request: ${action}`)
    }
    const createClient = createAccountClientFactory({
      vault,
      routes: { routedAccountFetch: fetchImpl, routedAccountRelayFetch: fetchImpl } as unknown as AccountClientFactoryOptions['routes'],
      runtimeLog: { log: vi.fn() } as unknown as RuntimeLogStore,
    })
    const accounts = createRealmAccountService({ vault, createClient, quiesce: async () => undefined })
    await accounts.login({ siteId: 'solov', username: user.username, password: 'fixture-password' })
    return { accounts, client: accounts.client, vault }
  }

  const a = await login('A')
  const b = await login('B')
  expect(requests.splice(0)).toEqual(['A POST /api/user/login', 'B POST /api/user/login'])
  return { a, b, requests, revoked: () => revoked }
}

describe('one new-api account on two computers', () => {
  it('logs out only this device and refreshes the other with its own cookie after sleep', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const { a, b, requests, revoked } = await twoDevices()
      await a.accounts.logout()
      await vi.waitFor(() => expect(revoked()).toBe('A'))
      expect(a.client.getSessionState().authenticated).toBe(false)
      expect(await a.vault.active()).toBeNull()
      vi.setSystemTime(Date.now() + 8 * 60 * 60_000)
      await expect(b.client.getProfile()).resolves.toMatchObject({ userId: 7 })
      expect((await b.vault.active())?.credential).toEqual({ kind: 'new-api', cookies: ['refresh_token=renewed-B'] })
      expect(requests).toEqual(['A POST /api/user/auth/logout', 'B GET /api/user/self', 'B POST /api/user/auth/refresh', 'B GET /api/user/self'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('requests revocation explicitly and signs out the peer only when the site refuses renewal', async () => {
    const { a, b, requests } = await twoDevices()
    await expect(a.client.revokeOtherLoginSessions()).resolves.toEqual({ revokedCount: 1 })
    expect(b.client.getSessionState().authenticated).toBe(true)
    await expect(b.client.getProfile()).rejects.toThrow()
    expect(b.client.getSessionState().authenticated).toBe(false)
    expect(await b.vault.active()).toBeNull()
    await expect(a.client.getProfile()).resolves.toMatchObject({ userId: 7 })
    expect(requests).toEqual(['A POST /api/user/sessions/revoke-others', 'B GET /api/user/self', 'B POST /api/user/auth/refresh', 'A GET /api/user/self'])
  })

  it.each([true, false])('changes the password without a separate revocation request when the site revokes the peer: %s', async (revoke) => {
    const { a, b, requests } = await twoDevices(revoke)
    await expect(a.client.changePassword({ originalPassword: 'fixture-password', newPassword: 'fixture-next' })).resolves.toEqual({ changed: true })
    await expect(a.client.getProfile()).resolves.toMatchObject({ userId: 7 })
    expect(requests).toEqual(['A POST /api/verify', 'A PUT /api/user/self', 'A GET /api/user/self'])
    if (revoke) await expect(b.client.getProfile()).rejects.toThrow()
    else await expect(b.client.getProfile()).resolves.toMatchObject({ userId: 7 })
    expect(b.client.getSessionState().authenticated).toBe(!revoke)
  })
})
