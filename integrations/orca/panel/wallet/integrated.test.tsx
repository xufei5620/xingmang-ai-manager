import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AccountSessionState } from '../../../../electron/ipc-contract'
import { buildBalance, buildOrders, buildTopupInfo } from '../../preview/fixture-wallet'
import { createPreviewApi } from '../../preview/fixtures'
import { AccountStrip, RechargePanel, WalletPanel } from './index'
import * as walletRead from './use-wallet-read'

const account = { userId: 12, username: '李小雨', group: null, quota: 500, usedQuota: null, role: null }
const session: AccountSessionState = { authenticated: true, siteId: 'solov', account }

function strip() {
  return { session, balance: 0, reload: vi.fn(), onRecharge: vi.fn(), onLogout: vi.fn(), exitState: 'ready' as const }
}

describe('integrated account strip', () => {
  it('only shows the current account, balance and two actions, using a local initial for the avatar', () => {
    const props = strip()
    const html = renderToStaticMarkup(<AccountStrip {...props} />)
    expect(html).toContain('>李<')
    expect(html).toContain('李小雨')
    expect(html).toContain('$0.00')
    expect(html).toContain('>充值<')
    expect(html).toContain('>退出登录<')
    expect(html.match(/<button /g)).toHaveLength(2)
    expect(html).not.toMatch(/<img|<form|<input|<a |<h[1-6]|订单|用量|支付|500/)
    expect(props.reload).not.toHaveBeenCalled()
    expect(props.onRecharge).not.toHaveBeenCalled()
    expect(props.onLogout).not.toHaveBeenCalled()
  })

  it('shows a supplied email only once and never interprets the username as markup', () => {
    const profile = { ...account, username: '<name>', email: 'test@example.test' }
    const render = (username: string) => renderToStaticMarkup(
      <AccountStrip {...strip()} session={{ ...session, account: { ...profile, username } }} />,
    )
    const html = render(profile.username)
    expect(html).toContain('&lt;name&gt;')
    expect(html).toContain(profile.email)
    expect(render(profile.email).match(/test@example\.test/g)).toHaveLength(1)
  })

  it('allows a missing balance to be retried and reports logout failures', () => {
    const html = renderToStaticMarkup(<AccountStrip {...strip()} balance={null} exitState="failed" />)
    expect(html).not.toContain('$0.00')
    expect(html).toContain('刷新余额')
    expect(html).toContain('role="alert"')
    const busy = renderToStaticMarkup(<AccountStrip {...strip()} exitState="busy" />)
    expect(busy.match(/disabled=""/g)).toHaveLength(2)
  })
})

describe('integrated recharge page', () => {
  it.each([false, true])('renders payment choices and past orders for historical=%s', (historical) => {
    const state: AccountSessionState = {
      ...session, siteId: historical ? 'solov-api' : 'solov',
      capabilities: {
        supportsRegistration: false, supportsPasswordReset: false, supportsKeyManagement: true,
        supportsUsage: true, supportsBilling: true, supportsSubscriptions: true, supportsProfileUpdate: true,
        supportsSessionManagement: false, supportsAutoKeyProvision: true, supportsAccountSession: true,
      },
    }
    const loaded = { loading: false, failed: false, reload: vi.fn() }
    const info = { ...buildTopupInfo(), creditMultiplier: historical ? 1.2 : undefined }
    const reads = vi.spyOn(walletRead, 'useWalletRead')
      .mockReturnValueOnce({ ...loaded, data: buildBalance() })
      .mockReturnValueOnce({ ...loaded, data: info })
      .mockReturnValueOnce({ ...loaded, data: buildOrders(Date.now(), {}) })
    try {
      const html = renderToStaticMarkup(<RechargePanel session={state} api={createPreviewApi()} onBalanceChanged={vi.fn()} />)
      expect(html).toContain('$85.20')
      expect(html).toContain(historical ? '充值金额（人民币）' : '到账金额（美元）')
      expect(html).toContain('支付宝')
      expect(html).toContain('微信支付')
      expect(html).toContain('核对金额')
      expect(html).toContain('DEMO-0002')
      expect(html).toContain(historical ? '充值 ¥20' : '充值 $20')
      expect(html).not.toMatch(/用量|确认下单|取消|<a /)
    } finally {
      reads.mockRestore()
    }
  })

  it('opens directly on topup and orders without usage, logout or external navigation', () => {
    const api = createPreviewApi()
    const onBalanceChanged = vi.fn()
    const html = renderToStaticMarkup(<RechargePanel session={session} api={api} onBalanceChanged={onBalanceChanged} />)
    expect(html).toContain('可用余额')
    expect(html).toContain('正在读取充值方式')
    expect(html).toContain('我的订单')
    expect(html).not.toMatch(/用量|退出登录|<a |<h1|<h2/)
    expect(onBalanceChanged).not.toHaveBeenCalled()
    const preview = renderToStaticMarkup(<WalletPanel session={session} api={api} />)
    expect(preview).toContain('用量明细')
    expect(preview).toContain('>余额充值')
    expect(preview).not.toContain('正在读取充值方式')
  })

  it('hides stale account details, balance and payment controls while restoring or signed out', () => {
    for (const state of [{ ...session, authenticated: false }, { ...session, restoring: { account: null } }]) {
      const html = renderToStaticMarkup(<>
        <AccountStrip {...strip()} session={state} />
        <RechargePanel session={state} api={createPreviewApi()} onBalanceChanged={vi.fn()} />
      </>)
      expect(html).not.toMatch(/李小雨|<button|<form|\$0\.00|我的订单/)
    }
  })
})
