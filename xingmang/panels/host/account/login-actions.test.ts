import { describe, expect, it, vi } from 'vitest'
import { uiErr, uiOk, type AccountDomainService } from '../../../core/index'
import type { LoginSubmitPayload } from '../../pages/login/types'
import { createFakeBridge, createFakeSession } from '../fake-bridge'
import { createLoginActions } from './login-actions'

const session = createFakeSession()
const typed: LoginSubmitPayload = { site: 'xingmang', step: 'in', mode: 'pwd', identifier: 'member@example.com', username: '', password: 'typed-password', useSavedPassword: false, rememberPassword: true, code: '', backupCode: '', resetToken: '', inviteCode: '' } as LoginSubmitPayload

function open(account: Partial<AccountDomainService>) {
  const onSignedIn = vi.fn()
  return { onSignedIn, actions: createLoginActions({ account: createFakeBridge({ account }).bridge.account, site: 'xingmang', codeLoginEnabled: false, onSignedIn }) }
}

describe('login actions', () => {
  it('signs in with the typed password', async () => {
    const login = vi.fn(async () => uiOk({ status: 'authenticated' as const, session }))
    const { actions, onSignedIn } = open({ login })
    await expect(actions.onSubmit(typed)).resolves.toMatchObject({ ok: true })
    expect(login).toHaveBeenCalledWith({ identifier: 'member@example.com', loginPassword: 'typed-password', rememberLogin: true })
    expect(onSignedIn).toHaveBeenCalledWith(session)
  })

  it('asks the main process to use the saved password and never sends one itself', async () => {
    const login = vi.fn(async (_input: object) => uiErr('INVALID_CREDENTIALS' as const, '账号或密码错误'))
    const { actions } = open({ login })
    const result = await actions.onSubmit({ ...typed, password: '', useSavedPassword: true })
    expect(login.mock.calls[0]?.[0]).toEqual({ identifier: 'member@example.com', useStoredCredential: true, rememberLogin: true })
    expect(result).toMatchObject({ clearSavedPassword: true, error: { message: '已保存的密码不正确，请重新输入' } })
  })

  it('keeps what was typed and the saved password when the network is down', async () => {
    const { actions } = open({ login: async () => uiErr('NETWORK_ERROR', '') })
    const result = await actions.onSubmit({ ...typed, useSavedPassword: true })
    expect(result).toMatchObject({ error: { message: '网络未连接，请检查后重试', highlightBox: false, action: { label: '网络设置' } } })
    expect(result).not.toHaveProperty('clearSavedPassword')
  })

  it('keeps the network diagnosis and offers network settings without blaming the password', async () => {
    const message = '系统中设置的代理无法连接，请检查代理或加速设置后重试。'
    const { actions, onSignedIn } = open({ login: async () => uiErr('NETWORK_ERROR', message) })
    await expect(actions.onSubmit(typed)).resolves.toEqual({
      error: { message, field: 'pwd', highlightBox: false, action: { label: '网络设置', kind: 'network-settings' } },
    })
    expect(onSignedIn).not.toHaveBeenCalled()
  })

  it('offers to reopen the app when only a fresh start can read the saved accounts', async () => {
    const refused = { ok: false as const, error: { code: 'SERVER_ERROR' as const, customerMessage: '钥匙串未授权', retryable: false, actionHint: 'restart-app' as const } }
    const { actions } = open({ login: async () => refused, switchSavedAccount: async () => refused })
    const expected = { error: { message: '钥匙串未授权', highlightBox: false, action: { kind: 'restart-app', label: '重新打开星芒' } } }
    await expect(actions.onSubmit(typed)).resolves.toMatchObject(expected)
    await expect(actions.onSelectSavedAccount('s8')).resolves.toMatchObject(expected)
  })

  it('goes on to the second step and back to the password when it took too long', async () => {
    const submitTwoFactorCode = vi.fn(async () => uiErr('TWO_FACTOR_EXPIRED' as const, '两步验证已超时，请重新输入密码登录。') as never)
    const { actions, onSignedIn } = open({ login: async () => uiOk({ status: 'two-factor-required', expiresAt: '', customerMessage: '' }), submitTwoFactorCode })
    await expect(actions.onSubmit(typed)).resolves.toMatchObject({ nextStep: 'code', codePurpose: '2fa' })
    await expect(actions.onVerifyCode('123456', 'two-factor')).resolves.toMatchObject({ nextStep: 'in', nextMode: 'pwd' })
    submitTwoFactorCode.mockResolvedValue(uiOk(session) as never)
    await actions.onVerifyCode('123456', 'two-factor')
    expect(submitTwoFactorCode).toHaveBeenLastCalledWith({ twoFactorCode: '123456' })
    expect(onSignedIn).toHaveBeenCalledOnce()
  })

  it('sends a customer who already has an account to the password', async () => {
    const { actions } = open({ sendRegistrationCode: async () => uiErr('ACCOUNT_ALREADY_EXISTS', '') })
    await expect(actions.onSubmit({ ...typed, mode: 'reg' })).resolves.toMatchObject({ nextMode: 'pwd', hint: { kind: 'registered' } })
  })

  it('offers the website for what the app cannot do yet', async () => {
    const { actions } = open({})
    await expect(actions.onSubmit({ ...typed, step: 'fp' })).resolves.toMatchObject({ error: { action: { kind: 'open-website' } } })
  })

  it.each(['lnk', 'npw'] as const)('shows reset failures on the visible new password field at %s', async (step) => {
    const payload = { ...typed, step, resetToken: 'example-reset' }
    const { actions, onSignedIn } = open({ resetPassword: async () => uiErr('NETWORK_ERROR', '无法连接账号服务') })
    await expect(actions.onSubmit(payload)).resolves.toMatchObject({
      error: { field: 'npw', message: '无法连接账号服务', highlightBox: false, action: { kind: 'network-settings' } },
    })
    expect(onSignedIn).not.toHaveBeenCalled()
    const rejected = open({ resetPassword: async () => uiErr('INVALID_INPUT', '请重新获取重置链接') })
    await expect(rejected.actions.onSubmit(payload)).resolves.toMatchObject({
      error: { field: 'npw', message: '请重新获取重置链接' }, focusField: 'npw',
    })
    const expired = open({ resetPassword: async () => uiErr('EMAIL_CODE_INVALID', '重置链接已过期') })
    await expect(expired.actions.onSubmit(payload)).resolves.toMatchObject({
      error: { field: 'npw', message: '重置链接已过期', highlightBox: false, action: { kind: 'forgot-password' } },
    })
  })

  it('does not say the registration failed when only the sign-in after it did', async () => {
    const { actions, onSignedIn } = open({ register: async () => uiOk({ status: 'registered-login-failed', identifier: 'member@example.com', failureCode: 'NETWORK_ERROR', customerMessage: '' }) })
    await expect(actions.onSubmit({ ...typed, step: 'new', mode: 'reg' })).resolves.toMatchObject({ nextStep: 'in', hint: { kind: 'registered-unlogged' } })
    expect(onSignedIn).not.toHaveBeenCalled()
  })
})
