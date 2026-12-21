import { describe, expect, it, vi } from 'vitest'
import type { AccountSessionState, AccountTopupInfo, AccountTopupOrdersPage } from '../../../../electron/ipc-contract'
import { createLatestRequest } from '../../../../src/renderer-v2/latest-request'
import { createWalletPayments, matchingOrder, orderQuery, reviewWalletQuote } from './checkout'
import { buildWalletQuote, type WalletApi } from './state'

const scope = 'xm-account:15'
const info: AccountTopupInfo = {
  onlineTopupEnabled: true, stripeTopupEnabled: false, creemTopupEnabled: false, waffoPancakeTopupEnabled: false,
  redemptionEnabled: false, paymentComplianceConfirmed: true, paymentComplianceTermsVersion: '1',
  paymentMethods: [{ name: '微信支付', type: 'wxpay', provider: 'epay', minTopup: 5, color: null, icon: null }],
  minTopup: 1, amountOptions: [10, 20], discounts: {}, topupLink: null,
}
const session: AccountSessionState = {
  authenticated: true, siteId: 'solov',
  account: { userId: 15, username: 'demo', group: null, quota: null, role: null, usedQuota: null },
}
const orders: AccountTopupOrdersPage = {
  page: 1, pageSize: 10, total: 1,
  orders: [{ id: 3, amount: 10, money: 12, tradeNo: 'USR_15', paymentMethod: 'wxpay', paymentProvider: 'epay',
    createdAt: '', completedAt: null, status: 'success' }],
}
const price = { amount: 10, payableAmount: 12 }
const quote = buildWalletQuote(info, price, 10, 'wxpay')!

function mockApi() {
  return {
    getAccountBalance: vi.fn<WalletApi['getAccountBalance']>(),
    getAccountUsage: vi.fn<WalletApi['getAccountUsage']>(),
    getAccountSession: vi.fn<WalletApi['getAccountSession']>().mockResolvedValue(session),
    getAccountTopupInfo: vi.fn<WalletApi['getAccountTopupInfo']>().mockResolvedValue(info),
    quoteAccountTopupAmount: vi.fn<WalletApi['quoteAccountTopupAmount']>().mockResolvedValue(price),
    createAccountTopupPayment: vi.fn<WalletApi['createAccountTopupPayment']>().mockResolvedValue({ opened: true, tradeNo: 'USR_15' }),
    getAccountTopupOrders: vi.fn<WalletApi['getAccountTopupOrders']>().mockResolvedValue(orders),
  }
}

describe('wallet checkout confirmation', () => {
  it('requires an explicit review and another matching quote before checkout', async () => {
    const api = mockApi()
    expect((await reviewWalletQuote(api, scope, 10, 'wxpay', null, () => true)).kind).toBe('review')
    expect((await reviewWalletQuote(api, scope, 10, 'wxpay', quote, () => true)).kind).toBe('confirmed')
    expect(api.getAccountSession).toHaveBeenCalledTimes(1)
    expect(api.createAccountTopupPayment).not.toHaveBeenCalled()
  })

  it('reopens review for changed prices, gifts and terms and blocks a removed method or an increased minimum', async () => {
    const api = mockApi()
    api.quoteAccountTopupAmount.mockResolvedValueOnce({ ...price, payableAmount: 13 })
    const check = () => reviewWalletQuote(api, scope, 10, 'wxpay', quote, () => true)
    expect((await check()).kind).toBe('review')
    api.getAccountTopupInfo.mockResolvedValueOnce({ ...info, creditMultiplier: 2 })
    expect((await check()).kind).toBe('review')
    api.getAccountTopupInfo.mockResolvedValueOnce({ ...info, paymentComplianceTermsVersion: '2' })
    expect((await check()).kind).toBe('review')
    api.getAccountTopupInfo.mockResolvedValueOnce({ ...info, paymentMethods: [] })
    expect((await check()).kind).toBe('unavailable')
    api.getAccountTopupInfo.mockResolvedValueOnce({ ...info, minTopup: 25 })
    expect((await check()).kind).toBe('unavailable')
    expect(api.createAccountTopupPayment).not.toHaveBeenCalled()
  })

  it('rejects logout, a different realm with the same user id and stale replies', async () => {
    const api = mockApi()
    api.getAccountSession.mockResolvedValueOnce({ authenticated: false, account: null })
    api.getAccountSession.mockResolvedValueOnce({ ...session, siteId: 'solov-api' })
    const latest = createLatestRequest()
    const check = () => reviewWalletQuote(api, scope, 10, 'wxpay', quote, latest.begin())
    expect((await check()).kind).toBe('accountChanged')
    expect((await check()).kind).toBe('accountChanged')
    const stale = check()
    latest.invalidate()
    expect((await stale).kind).toBe('cancelled')
    api.getAccountSession.mockImplementationOnce(async () => { latest.invalidate(); return session })
    expect((await check()).kind).toBe('cancelled')
    expect(api.createAccountTopupPayment).not.toHaveBeenCalled()
  })
})

describe('wallet payment reconciliation', () => {
  it('blocks double clicks and remounts while submitting and until the result is handled', async () => {
    const api = mockApi()
    const payments = createWalletPayments()
    const pending = payments.submit(api, scope, quote)
    const opening = payments.get(scope)!
    expect(opening.state).toBe('opening')
    payments.dismiss(scope, opening)
    await payments.submit(api, scope, quote)
    await pending
    await payments.submit(api, scope, quote)
    expect(api.createAccountTopupPayment).toHaveBeenCalledTimes(1)
    expect(api.createAccountTopupPayment).toHaveBeenCalledWith({ amount: 10, paymentMethod: 'wxpay' })
    expect(payments.get('api-account:15')).toBeUndefined()
    const opened = payments.get(scope)!
    expect(opened.state).toBe('opened')
    const query = orderQuery(opened, 1, 'other')
    expect(query).toEqual({ page: 1, pageSize: 10, keyword: 'USR_15' })
    expect(matchingOrder(opened, await api.getAccountTopupOrders(query))?.status).toBe('success')
    expect(matchingOrder({ ...opened, tradeNo: 'USR_1' }, orders)).toBeUndefined()
    payments.dismiss(scope, opened)
    expect(payments.get(scope)).toBeUndefined()
  })

  it('never guesses an unknown payment from an unrelated success or retries a failed write', async () => {
    const api = mockApi()
    api.createAccountTopupPayment.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ opened: true, tradeNo: null })
    const payments = createWalletPayments()
    for (let attempt = 1; attempt <= 2; attempt++) {
      await payments.submit(api, scope, quote)
      const unknown = payments.get(scope)!
      expect(unknown.state).toBe('unknown')
      expect(orderQuery(unknown, 1, 'unrelated')).toEqual({ page: 1, pageSize: 10 })
      const list = await api.getAccountTopupOrders(orderQuery(unknown, 1, ''))
      expect(matchingOrder(unknown, list)).toBeUndefined()
      await payments.submit(api, scope, quote)
      expect(api.createAccountTopupPayment).toHaveBeenCalledTimes(attempt)
      payments.dismiss(scope, unknown)
    }
  })

  it('keeps long trade numbers intact without violating the shorter search limit', async () => {
    const api = mockApi()
    const tradeNo = 'x'.repeat(150)
    api.createAccountTopupPayment.mockResolvedValue({ opened: true, tradeNo })
    const payments = createWalletPayments()
    await payments.submit(api, scope, quote)
    const attempt = payments.get(scope)!
    expect(orderQuery(attempt, 1, '').keyword).toBeUndefined()
    expect(matchingOrder(attempt, { ...orders, orders: [{ ...orders.orders[0], tradeNo }] })?.status).toBe('success')
  })

  it('only displays recognized checkout rejections and never passes through arbitrary IPC text', async () => {
    const api = mockApi()
    const message = '该付款方式已暂停使用，请更换其他付款方式。'
    api.createAccountTopupPayment.mockRejectedValueOnce(new Error(`Error invoking remote method 'account:create-topup-payment': Error: ${message}`))
      .mockRejectedValueOnce(new Error('internal provider details'))
    const payments = createWalletPayments()
    await payments.submit(api, scope, quote)
    const rejected = payments.get(scope)!
    expect(rejected).toMatchObject({ state: 'rejected', message })
    payments.dismiss(scope, rejected)
    await payments.submit(api, scope, quote)
    expect(payments.get(scope)?.state).toBe('unknown')
    expect(payments.get(scope)?.message).toBeUndefined()
  })
})
