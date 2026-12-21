import { describe, expect, it, vi } from 'vitest'
import { createPreviewApi } from './fixtures'

describe('Orca offline preview', () => {
  it('isolates sessions, emits logout once and honors unsubscribe', async () => {
    const api = createPreviewApi()
    const session = await api.getAccountSession()
    expect(session).toMatchObject({ authenticated: true, siteId: 'solov', account: { username: '体验账号' } })
    const first = vi.fn()
    const second = vi.fn()
    const unsubscribe = api.onAccountSessionChanged(first)
    api.onAccountSessionChanged(second)
    unsubscribe()
    await api.logoutAccount()
    await api.logoutAccount()
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledWith(await api.getAccountSession())
    expect(await api.getAccountSession()).toMatchObject({ authenticated: false, account: null })
    await expect(api.getAccountBalance()).rejects.toThrow('已退出')
    await expect(api.getAccountUsage({})).rejects.toThrow('已退出')
    await expect(api.getAccountTopupInfo()).rejects.toThrow('已退出')
    await expect(api.getAccountTopupOrders({})).rejects.toThrow('已退出')
    await expect(api.quoteAccountTopupAmount({ amount: 10 })).rejects.toThrow('已退出')
    expect(await createPreviewApi().getAccountSession()).toEqual(session)
  })

  it('rejects authentication without inspecting fields, even after logout', async () => {
    const api = createPreviewApi()
    await api.logoutAccount()
    const blocked = {
      get username(): string { throw new Error('unexpected identifier access') },
      get password(): string { throw new Error('unexpected password access') },
      get email(): string { throw new Error('unexpected email access') },
    }
    await expect(api.loginAccount(blocked)).rejects.toThrow('离线演示')
    await expect(api.registerAccount(blocked)).rejects.toThrow('离线演示')
    await expect(api.sendVerificationCode('')).rejects.toThrow('离线演示')
    await expect(api.submitTwoFactorCode('')).rejects.toThrow('离线演示')
    expect((await api.getAccountSession()).authenticated).toBe(false)
    expect((await api.getAccountStatus()).systemName).toContain('演示')
    expect((await api.getLegalDocument('user-agreement')).markdown).toContain('演示')
    expect((await api.getLegalDocument('privacy-policy')).markdown).toContain('演示')
  })

  it('keeps view edits out of the next snapshot', async () => {
    const api = createPreviewApi()
    const session = await api.getAccountSession()
    if (!session.account) throw new Error('missing preview account')
    session.account.username = 'changed'
    const topup = await api.getAccountTopupInfo()
    topup.amountOptions.length = 0
    topup.discounts['100'] = 0
    const usage = await api.getAccountUsage({})
    usage.records[0].details.cacheTokens = -1
    expect((await api.getAccountSession()).account?.username).toBe('体验账号')
    expect((await api.getAccountTopupInfo()).amountOptions.length).toBeGreaterThan(0)
    expect((await api.getAccountTopupInfo()).discounts['100']).toBeGreaterThan(0)
    expect((await api.getAccountUsage({})).records[0].details.cacheTokens).toBe(0)
  })

  it('returns consistent balance units, disjoint pages and filtered usage totals', async () => {
    const api = createPreviewApi()
    const balance = await api.getAccountBalance()
    expect(balance.displayAmount).toBe(balance.quota / balance.quotaPerUnit)
    expect((await api.getAccountSession()).account?.quota).toBe(balance.quota)
    const all = await api.getAccountUsage({ pageSize: 100 })
    const first = await api.getAccountUsage({ page: 1, pageSize: 10 })
    const second = await api.getAccountUsage({ page: 2, pageSize: 10 })
    expect(second.records.length).toBeGreaterThan(0)
    expect([...first.records, ...second.records]).toEqual(all.records)
    expect(first.stats.quota).toBe(all.records.reduce((sum, row) => sum + row.quota, 0))
    const startTimestamp = Date.parse(first.records[0].createdAt) / 1000
    const recent = await api.getAccountUsage({ startTimestamp })
    expect(recent.records).toEqual([first.records[0]])
    expect((await api.getAccountUsage({ type: 5 })).records[0].quota).toBe(0)
    expect((await api.getAccountUsage({ statsOnly: true })).records).toEqual([])
    expect((await api.getAccountUsage({ recordsOnly: true })).stats.quota).toBe(0)
  })

  it('quotes sample tiers but never opens a payment or creates an order', async () => {
    const api = createPreviewApi()
    const terminal = vi.fn()
    const cleanup = api.onAccountPaymentWindowTerminal(terminal)
    const info = await api.getAccountTopupInfo()
    expect(info.paymentMethods.map((method) => method.type)).toEqual(['alipay', 'wxpay'])
    const orders = await api.getAccountTopupOrders({})
    const { tradeNo } = orders.orders[0]
    expect((await api.getAccountTopupOrders({ keyword: tradeNo })).total).toBe(1)
    expect((await api.getAccountTopupOrders({ keyword: 'no-match' })).total).toBe(0)
    expect(orders.orders.every((order) => order.status === 'expired' || order.status === 'failed')).toBe(true)
    for (const amount of info.amountOptions) {
      expect((await api.quoteAccountTopupAmount({ amount })).payableAmount).toBeGreaterThan(0)
    }
    await expect(api.quoteAccountTopupAmount({ amount: info.minTopup - 1 })).rejects.toThrow()
    await expect(api.createAccountTopupPayment({ amount: 10, paymentMethod: 'alipay' }))
      .rejects.toThrow('离线演示无法下单，也不会扣款。')
    expect(await api.getAccountTopupOrders({})).toEqual(orders)
    expect(terminal).not.toHaveBeenCalled()
    cleanup()
  })

  it('keeps CLI and runtime installation unavailable and emits no fake progress', async () => {
    const api = createPreviewApi()
    const report = vi.fn()
    const offCli = api.onInstallProgress(report)
    const offNode = api.onNodeRuntimeInstallProgress(report)
    const offAntigravity = api.onAntigravityInstallProgress(report)
    await expect(api.installNodeRuntime()).rejects.toThrow('离线演示')
    for (const provider of ['claude', 'codex', 'grok'] as const) {
      await expect(api.installCli(provider)).rejects.toThrow('离线演示')
      await expect(api.cancelCliInstall(provider)).rejects.toThrow('离线演示')
    }
    await expect(api.installAntigravity('cli')).rejects.toThrow('离线演示')
    await expect(api.switchAntigravitySource('account')).rejects.toThrow('离线演示')
    expect(report).not.toHaveBeenCalled()
    offCli()
    offNode()
    offAntigravity()
  })

  it('presents the four Windows desktop states and refuses local actions', async () => {
    const api = createPreviewApi()
    expect(await api.getPlatformCapabilities()).toMatchObject({ platform: 'windows', architecture: 'x64' })
    const codex = await api.getCodexDesktopStatus()
    expect(codex).toMatchObject({ installed: true, mirrorUpdateAvailable: true, updateState: 'available' })
    expect(await api.checkCodexDesktopUpdate()).toEqual(codex)
    expect(await api.inspectAntigravity()).toMatchObject({ supported: true, desktopInstalled: true })
    const clients = await api.scanExternalClients()
    expect(clients.find((item) => item.tool === 'claudeDesktop')).toMatchObject({ installed: false, installSupported: true })
    expect(clients.find((item) => item.tool === 'workbuddy')).toMatchObject({ installed: false, installSupported: false })
    const cleanup = api.onCodexDesktopInstallProgress(vi.fn())
    await expect(api.installCodexDesktop()).rejects.toThrow('离线演示')
    await expect(api.launchCodexDesktop('open')).rejects.toThrow('离线演示')
    await expect(api.installExternalClient('claudeDesktop')).rejects.toThrow('离线演示')
    await expect(api.launchExternalClient('workbuddy')).rejects.toThrow('离线演示')
    await expect(api.openAntigravityDesktop()).rejects.toThrow('离线演示')
    await expect(api.installAntigravity('desktop')).rejects.toThrow('离线演示')
    await expect(api.getConfig()).rejects.toThrow('离线演示')
    await expect(api.syncManagedCliKeys()).rejects.toThrow('离线演示')
    await expect(api.configureExternalTool('claudeDesktop', { model: '', credential: { kind: 'configured', provider: 'claude' } }))
      .rejects.toThrow('离线演示')
    cleanup()
  })
})
