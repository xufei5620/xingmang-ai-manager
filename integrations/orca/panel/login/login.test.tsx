import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AccountLoginResult, AccountSessionState, AccountStatus } from '../../../../electron/ipc-contract'
import { platformCapabilitiesFor } from '../../../../electron/platform-capabilities'
import { LoginPanel, type LoginApi } from './index'
import { checkedSession, failureMessage, registrationAvailable, registrationErrors } from './model'

const policy: AccountStatus = {
  systemName: 'Test', version: '', setupComplete: true, quotaPerUnit: 1, quotaDisplayType: '', usdExchangeRate: 1,
  registerEnabled: true, passwordRegisterEnabled: true, emailVerificationEnabled: true, turnstileCheckEnabled: false,
}
const account = { userId: 1, username: 'test', role: null, group: null, quota: null, usedQuota: null }
const result: AccountLoginResult = { account, siteId: 'solov', accessExpiresAt: null }
const live: AccountSessionState = { authenticated: true, account, siteId: 'solov', realmId: 'xm-account' }

function renderLogin(packageSite?: 'xm' | 'api') {
  const blocked = vi.fn(async (): Promise<never> => { throw new Error('unexpected IPC') })
  const api: LoginApi = {
    getAccountStatus: blocked, getAccountSession: blocked, getLegalDocument: blocked,
    loginAccount: blocked, submitTwoFactorCode: blocked, registerAccount: blocked, sendVerificationCode: blocked,
  }
  const html = renderToStaticMarkup(<LoginPanel api={api} onAuthenticated={vi.fn()}
    capabilities={{ ...platformCapabilitiesFor('win32', 'x64'), packageSite }} />)
  expect(blocked).not.toHaveBeenCalled()
  return html
}

describe('Orca login panel', () => {
  it('keeps package account sources separate and does not pre-check consent', () => {
    const xm = renderLogin()
    const history = renderLogin('api')
    expect(xm).toContain('登录星芒账号')
    expect(xm).not.toContain('历史账号')
    expect(history).toContain('登录历史账号')
    expect(history).not.toContain('星芒账号')
    expect(history).not.toContain('注册新账号')
    for (const html of [xm, history]) {
      expect(html).toContain('type="password"')
      expect(html).toContain('auth-terms')
      expect(html).toContain('auth-privacy')
      expect(html).toContain('auth-agree')
      expect(html).not.toMatch(/ checked=|记住密码|找回密码/)
    }
  })

  it('requires explicit server flags and a supported account source before registering', () => {
    expect(registrationAvailable('solov', null)).toBe(false)
    expect(registrationAvailable('solov-api', policy)).toBe(false)
    expect(registrationAvailable('solov', { ...policy, turnstileCheckEnabled: true })).toBe(false)
    expect(registrationAvailable('solov', { ...policy, registerEnabled: false })).toBe(false)
    expect(registrationAvailable('solov', { ...policy, passwordRegisterEnabled: false })).toBe(false)
    expect(registrationAvailable('solov', policy)).toBe(true)
    expect(registrationAvailable('solov', { ...policy, emailVerificationEnabled: false })).toBe(true)
  })

  it('requires consent independently from the email verification switch', () => {
    const draft = { username: 'test', email: 'test@example.invalid', password: 'x'.repeat(10), code: '', invite: '', agreed: false }
    expect(registrationErrors(draft, false, false)).toHaveProperty('agreed')
    expect(registrationErrors(draft, true, false)).toHaveProperty('code')
    expect(registrationErrors({ ...draft, agreed: true }, false, false)).toEqual({})
    expect(registrationErrors({ ...draft, agreed: true, code: 'abcdef' }, true, true)).toEqual({})
  })

  it('returns only the matching live session and preserves session-only mode', async () => {
    const current = { ...live, sessionOnly: true as const }
    await expect(checkedSession({ getAccountSession: async () => current }, result, 'solov')).resolves.toBe(current)
    const history = { ...live, siteId: 'solov-api' as const, realmId: 'api-account' as const }
    await expect(checkedSession({ getAccountSession: async () => history }, { ...result, siteId: 'solov-api' }, 'solov-api')).resolves.toBe(history)
  })

  it('rejects a stale user, cross-site session, logout, and unavailable session', async () => {
    const stale: AccountSessionState[] = [
      { ...live, siteId: 'solov-api' }, { ...live, realmId: 'api-account' },
      { ...live, account: { ...account, userId: 2 } }, { authenticated: false, account: null },
    ]
    for (const snapshot of stale) {
      await expect(checkedSession({ getAccountSession: async () => snapshot }, result, 'solov')).resolves.toBeNull()
    }
    await expect(checkedSession({ getAccountSession: async () => live }, { ...result, siteId: 'solov-api' }, 'solov')).resolves.toBeNull()
    await expect(checkedSession({ getAccountSession: async () => { throw new Error('offline') } }, result, 'solov')).resolves.toBeNull()
  })

  it('never repeats untrusted error details, including unrecognized Chinese text', () => {
    for (const action of ['登录', '两步验证', '发送验证码', '注册'] as const) {
      expect(failureMessage(new Error('不应展示的私人原文'), action, 'solov')).not.toContain('私人原文')
      expect(failureMessage(new Error('username already exists: example.invalid'), action, 'solov')).not.toContain('example.invalid')
    }
    expect(failureMessage(new Error('此账号需要双重验证，客户端暂不支持这种验证方式'), '登录', 'solov-api')).toContain('api.solov.cc')
  })
})
