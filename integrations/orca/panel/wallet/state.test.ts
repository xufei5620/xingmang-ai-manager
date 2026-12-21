import { describe, expect, it } from 'vitest'
import type { AccountBalance, AccountSessionState, AccountTopupInfo } from '../../../../electron/ipc-contract'
import { buildUsageQuery, buildWalletQuote, orderMoney, orderTitle, quotaCost, topupMethods, topupMinimum,
  topupValue, usageRow, walletDollars, type WalletOrder } from './state'

const session: AccountSessionState = {
  authenticated: true, siteId: 'solov',
  account: { userId: 15, username: 'demo', group: null, quota: null, role: null, usedQuota: null },
}
const balance: AccountBalance = {
  quota: 300, quotaPerUnit: 200, quotaDisplayType: 'USD', usdExchangeRate: 7, displayAmount: 1.5, usedQuota: 10,
}
const info: AccountTopupInfo = {
  onlineTopupEnabled: true, stripeTopupEnabled: true, creemTopupEnabled: false, waffoPancakeTopupEnabled: false,
  redemptionEnabled: false, paymentComplianceConfirmed: true, paymentComplianceTermsVersion: '1',
  paymentMethods: [
    { name: 'alipay', type: 'alipay', provider: 'epay', minTopup: 20, color: null, icon: null },
    { name: 'Stripe', type: 'stripe', provider: 'stripe', minTopup: 1, color: null, icon: null },
  ],
  minTopup: 10, amountOptions: [10, 20], discounts: { '20': 0.8 }, topupLink: null,
}
const order: WalletOrder = {
  id: 5, tradeNo: 'USR_5', amount: 20, money: 15, paymentMethod: 'alipay', paymentProvider: 'epay',
  createdAt: '', completedAt: null, status: 'success',
}

describe('wallet balance and usage', () => {
  it('uses the server quota ratio and preserves tiny charges and negative balances', () => {
    expect(walletDollars(-1250.3)).toBe('-$1,250.30')
    expect(walletDollars(-0.0001)).toBe('$0.00')
    expect(quotaCost(1, balance)).toBe('$0.0050')
    expect(quotaCost(200, balance)).toBe('$1.00')
    expect(quotaCost(200, { ...balance, quotaPerUnit: 0 })).toBe('—')
    expect(quotaCost(0)).toBe('—')
    expect(walletDollars(undefined)).toBe('—')
  })

  it('distinguishes charged errors from free failures, topups and refunds', () => {
    expect(usageRow({ type: 5, quota: 0 }, balance)).toEqual({ status: '失败，未扣费', cost: '—' })
    expect(usageRow({ type: 5, quota: 20 }, balance)).toEqual({ status: '失败', cost: '$0.10' })
    expect(usageRow({ type: 1, quota: 20 }, balance).cost).toBe('—')
    expect(usageRow({ type: 6, quota: 20 }, balance)).toEqual({ status: '退款', cost: '—' })
  })

  it('uses local midnight for timestamps and inclusive calendar dates for historical accounts', () => {
    const now = new Date(2026, 0, 3, 13, 0, 0)
    expect(buildUsageQuery(session, 7, 2, now)).toEqual({
      page: 2, pageSize: 10, startTimestamp: new Date(2025, 11, 28).getTime() / 1000, endTimestamp: now.getTime() / 1000,
    })
    const history = { ...session, realmId: 'api-account' as const }
    expect(buildUsageQuery(history, 7, 1, now)).toEqual({
      page: 1, pageSize: 10, startDate: '2025-12-28', endDate: '2026-01-03', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })
    expect(buildUsageQuery(history, 1, 1, now).startDate).toBe('2026-01-03')
  })
})

describe('wallet pricing and orders', () => {
  it('requires an enabled, compliant topup channel and excludes subscription-only providers', () => {
    expect(topupMethods(info)).toEqual([info.paymentMethods[0]])
    expect(topupMethods({ ...info, onlineTopupEnabled: false })).toEqual([])
    expect(topupMethods({ ...info, paymentComplianceConfirmed: false })).toEqual([])
    expect(topupMinimum(info, info.paymentMethods[0])).toBe(20)
    expect(topupMinimum({ ...info, minTopup: 50 }, info.paymentMethods[0])).toBe(50)
    for (const value of ['-20', '1.0', '1e2', '19', '+21', '9007199254740992', '']) expect(topupValue(value, 20)).toBeNull()
    expect(topupValue('20', 20)).toBe(20)
  })

  it('keeps the quote in yuan and computes credits according to the site contract', () => {
    const quote = { amount: 20, payableAmount: 18.99 }
    expect(buildWalletQuote(info, quote, 20, 'alipay')).toMatchObject({
      amount: 20, credited: '$20', paid: '¥18.99', bonus: '送 25%', methodLabel: '支付宝',
    })
    expect(buildWalletQuote({ ...info, creditMultiplier: 1.5 }, quote, 20, 'alipay')).toMatchObject({
      amount: 20, credited: '$30', paid: '¥18.99', bonus: '送 50%',
    })
    expect(buildWalletQuote(info, quote, 20, 'stripe')).toBeNull()
    expect(buildWalletQuote(info, quote, 30, 'alipay')).toBeNull()
    expect(buildWalletQuote(info, { amount: 19, payableAmount: 12 }, 19, 'alipay')).toBeNull()
    expect(buildWalletQuote(info, { amount: 20, payableAmount: NaN }, 20, 'alipay')).toBeNull()
  })

  it('never multiplies an old order by the current bonus or calls a subscription a zero topup', () => {
    expect(orderTitle(order, false)).toBe('充值 $20')
    expect(orderTitle(order, true)).toBe('充值 ¥20')
    expect(orderTitle({ ...order, tradeNo: 'SUBUSR_1', amount: 0 }, false)).toBe('开通订阅')
    expect(orderMoney(order)).toBe('¥15.00')
    expect(orderMoney({ ...order, paymentProvider: 'stripe' })).toBe('15.00')
    expect(orderMoney({ ...order, money: 0 })).toBe('—')
  })
})
