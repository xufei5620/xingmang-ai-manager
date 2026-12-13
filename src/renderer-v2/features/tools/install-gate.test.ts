import { describe, expect, it } from 'vitest'
import { installAccountGateLabel, installAccountGateNotice, installAccountGateOf, resolveInstallAccountGate } from './install-gate'

describe('renderer-v2 install account gate', () => {
  it('asks for a login when nobody is signed in, but not while a saved login is still being restored', () => {
    expect(resolveInstallAccountGate({ authenticated: false, restoring: false, walletEmpty: false })).toBe('login')
    expect(resolveInstallAccountGate({ authenticated: false, restoring: true, walletEmpty: false })).toBeNull()
  })

  it('asks for a top-up only when the signed-in account has nothing to spend', () => {
    expect(resolveInstallAccountGate({ authenticated: true, restoring: false, walletEmpty: true })).toBe('recharge')
    expect(resolveInstallAccountGate({ authenticated: true, restoring: false, walletEmpty: false })).toBeNull()
  })

  it('uses the confirmed wording for the buttons and the notice', () => {
    expect(installAccountGateLabel('login', '安装')).toBe('登录后安装')
    expect(installAccountGateLabel('login', '更新')).toBe('登录后更新')
    expect(installAccountGateLabel('recharge', '安装')).toBe('充值后安装')
    expect(installAccountGateLabel('recharge', '更新')).toBe('充值后更新')
    expect(installAccountGateNotice('login')).toBe('请先登录账号，登录后即可安装。')
    expect(installAccountGateNotice('recharge')).toBe('当前账号余额为 $0，充值后即可安装。')
  })

  it('recognises the refusal the main process sends across IPC and nothing else', () => {
    expect(installAccountGateOf(new Error("Error invoking remote method 'cli:install': InstallAccountGateError: 请先登录账号，登录后即可安装。"))).toBe('login')
    expect(installAccountGateOf(new Error('当前账号余额为 $0，充值后即可安装。'))).toBe('recharge')
    expect(installAccountGateOf('请先登录账号，登录后即可安装。')).toBe('login')
    expect(installAccountGateOf(new Error('下载超时。'))).toBeNull()
    expect(installAccountGateOf(null)).toBeNull()
    expect(installAccountGateOf({ message: '请先登录账号，登录后即可安装。' })).toBeNull()
  })
})
