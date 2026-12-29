import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BillingDomainEvent, BillingDomainService } from '../../xingmang/core/billing-contract'
import { parseSubscriptionSelf, type NewApiSubscriptionPlan, type NewApiSubscriptionSelf, type NewApiTopupInfo, type NewApiTopupPaymentInput } from '../new-api-client'
import { RealmAccountError } from '../realm-account'
import { createAccountWorkGate } from '../account-work-gate'
import { BillingRejection } from '../billing-rejection'
import { createBillingAdapter } from './billing'
import type { BillingReadObservers } from './billing-balance'

const plan: NewApiSubscriptionPlan = {
  id: 9, title: '月卡', subtitle: '', priceAmount: 3, currency: 'USD',
  durationUnit: 'month', durationValue: 1, customSeconds: 0,
  allowBalancePay: true, allowWalletOverflow: false, maxPurchasePerUser: 1,
  totalAmount: 500_000, upgradeGroup: '', downgradeGroup: '',
  quotaResetPeriod: 'never', quotaResetCustomSeconds: 0,
  stripePriceId: 'sensitive', creemProductId: null, waffoPancakeProductId: null,
}
const checkout = {
  kind: 'url' as const, tradeNo: 'order-1', expiresAt: null,
  url: 'https://checkout.example.test/pay?sensitive',
}
const topup = { amount: 10, paymentMethod: 'alipay' }
const sub = { planId: 9, provider: 'epay' as const, paymentMethod: 'alipay' }
function fixture(site: 'solov' | 'solov-api' = 'solov', observers: BillingReadObservers = {}) {
  const state = { site, userId: 3, revision: 8, authenticated: true, hidden: ['disabled'], busy: false }
  const balance = { quota: 5_000_000, usedQuota: 2, quotaPerUnit: 500_000,
    quotaDisplayType: 'USD', usdExchangeRate: 7, displayAmount: 10, extra: 'sensitive' }
  const info: NewApiTopupInfo = {
    onlineTopupEnabled: true, stripeTopupEnabled: true, creemTopupEnabled: false,
    waffoPancakeTopupEnabled: false, redemptionEnabled: true, paymentComplianceConfirmed: true,
    paymentComplianceTermsVersion: null, minTopup: 2, amountOptions: [5, 10], discounts: {},
    paymentMethods: ['alipay', 'disabled', 'stripe'].map((type) => ({
      name: type, type, provider: type === 'stripe' ? 'stripe' : 'epay',
      color: null, icon: 'sensitive', minTopup: 5,
    })), topupLink: 'sensitive',
  }
  const client = {
    getSessionRevision: () => state.revision,
    getActiveSiteId: () => state.site,
    getSessionState: () => ({
      authenticated: state.authenticated,
      account: state.authenticated ? { userId: state.userId, username: 'sensitive', role: null,
        group: null, quota: null, usedQuota: null } : null,
    }),
    capabilities: {
      supportsBilling: true, supportsSubscriptions: true, supportsSubscriptionPreference: true,
      supportsSubscriptionBalancePurchase: true, supportsSubscriptionPayment: true,
    },
    getBalance: vi.fn(async () => balance),
    getTopupInfo: vi.fn(async () => info),
    quoteTopupAmount: vi.fn(async ({ amount }: { amount: number }) => ({ amount, payableAmount: 6.97, extra: 'sensitive' })),
    createTopupPayment: vi.fn(async (_input: NewApiTopupPaymentInput) => ({ ...checkout, tradeNo: checkout.tradeNo as string | null })),
    listTopupOrders: vi.fn(async () => ({ page: 1, pageSize: 10, total: 1, orders: [
      { id: 7, amount: 2, money: 7.83, paymentProvider: 'epay', tradeNo: 'order-1', paymentMethod: 'alipay',
        completedAt: null, createdAt: '2026-11-21', status: 'pending' as const, raw: 'sensitive' },
    ] })),
    redeemTopupCode: vi.fn(async () => ({ quotaAdded: 20, type: 'balance' as const, extra: 'sensitive' })),
    transferAffiliateQuota: vi.fn(async () => undefined),
    listSubscriptionPlans: vi.fn(async () => [plan]),
    getSubscriptionSelf: vi.fn(async (): Promise<NewApiSubscriptionSelf> => ({ billingPreference: null, activeSubscriptions: [], allSubscriptions: [] })),
    updateSubscriptionPreference: vi.fn(async () => 'wallet_first' as const),
    createSubscriptionPayment: vi.fn(async () => checkout),
    purchaseSubscriptionWithBalance: vi.fn(async () => ({ purchased: true as const, raw: 'sensitive' })),
  }
  const invoice = { open: vi.fn(async () => undefined) }
  const window = { open: vi.fn(async () => undefined), openUrl: vi.fn(async () => undefined),
    close: vi.fn(), isOpen: vi.fn(() => false) }
  const hidden = vi.fn(async () => state.hidden)
  const assertReady = () => { if (state.busy) throw new RealmAccountError('BUSY') }
  const accountWork = createAccountWorkGate({ assertReady, revision: client.getSessionRevision })
  const adapter = createBillingAdapter({
    client, assertReady, accountWork, ...observers,
    paymentWindow: window, invoicePortalWindow: invoice, hiddenPaymentMethods: hidden,
  })
  const service: BillingDomainService = adapter.service
  const events: BillingDomainEvent[] = []
  const unsubscribe = service.subscribe(event => events.push(event))
  return { state, client, window, invoice, hidden, balance, info, service, adapter, events, unsubscribe, accountWork }
}

function observedFixture() {
  const onBalanceRead = vi.fn<NonNullable<BillingReadObservers['onBalanceRead']>>()
  const onBalanceError = vi.fn<NonNullable<BillingReadObservers['onBalanceError']>>()
  return { ...fixture('solov', { onBalanceRead, onBalanceError }), onBalanceRead, onBalanceError }
}

function holdNextBalance(client: ReturnType<typeof fixture>['client']) {
  type Balance = Awaited<ReturnType<typeof client.getBalance>>
  let resolve!: (value: Balance) => void
  let reject!: (cause: Error) => void
  client.getBalance.mockReturnValueOnce(new Promise<Balance>((yes, no) => { resolve = yes; reject = no }))
  return { resolve, reject }
}

describe('billing adapter balance refresh', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('shares concurrent manual reads before startup and observes every landed read but only emits changes', async () => {
    const { service, client, events, onBalanceRead } = observedFixture()
    const [first, second] = await Promise.all([service.getBalance(), service.getBalance()])
    expect(first).toMatchObject({ ok: true, data: { siteId: 'xm', displayAmount: 10 } })
    expect(second).toEqual(first)
    expect(client.getBalance).toHaveBeenCalledTimes(1)
    expect(onBalanceRead).toHaveBeenCalledExactlyOnceWith(
      { siteId: 'xm', userId: 3, sessionRevision: 8 }, expect.objectContaining({ siteId: 'xm', displayAmount: 10 }),
    )
    expect(await service.getBalance()).toEqual(first)
    expect(onBalanceRead).toHaveBeenCalledTimes(2)
    expect(events.map(event => event.type)).toEqual(['balance-changed'])
    expect(JSON.stringify([first, second, events, onBalanceRead.mock.calls])).not.toContain('sensitive')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps a single host clock in the tray without subscribers or on repeated startup and credential refresh', async () => {
    const { service, adapter, client, unsubscribe, onBalanceRead } = observedFixture()
    unsubscribe()
    adapter.startBalanceRefresh()
    await vi.advanceTimersByTimeAsync(300_000)
    adapter.startBalanceRefresh()
    adapter.onSessionChanged()
    const off = service.subscribe(vi.fn())
    const another = service.subscribe(vi.fn())
    expect(vi.getTimerCount()).toBe(1)
    off()
    another()
    await vi.advanceTimersByTimeAsync(299_999)
    expect(client.getBalance).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(onBalanceRead).toHaveBeenCalledTimes(2)
    adapter.setForeground(true)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(client.getBalance).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(onBalanceRead).toHaveBeenCalledTimes(3)
    adapter.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('coalesces only the current site and user usage notifications while in the tray', async () => {
    const { adapter, client, events, balance } = fixture()
    adapter.startBalanceRefresh()
    adapter.onAccountUsageChanged({ scope: 'api-account:3' })
    adapter.onAccountUsageChanged({ scope: 'xm-account:4' })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(client.getBalance).toHaveBeenCalledTimes(1)
    balance.displayAmount = 9
    adapter.onAccountUsageChanged({ scope: 'xm-account:3' })
    await vi.advanceTimersByTimeAsync(1_000)
    adapter.onAccountUsageChanged({ scope: 'xm-account:3' })
    await vi.advanceTimersByTimeAsync(1_999)
    expect(client.getBalance).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(client.getBalance).toHaveBeenCalledTimes(2)
    expect(events.filter(e => e.type === 'balance-changed').map(e => e.balance.displayAmount)).toEqual([10, 9])
    adapter.dispose()
  })

  it('isolates observer failures and reports only the network classification before an online recovery', async () => {
    const { service, adapter, client, events, onBalanceRead, onBalanceError } = observedFixture()
    onBalanceError.mockImplementation(() => { throw new Error('sensitive') })
    onBalanceRead.mockImplementation(() => { throw new Error('sensitive') })
    client.getBalance.mockRejectedValueOnce(new RealmAccountError('NETWORK'))
    adapter.startBalanceRefresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(onBalanceError).toHaveBeenCalledExactlyOnceWith({ siteId: 'xm', userId: 3, sessionRevision: 8 }, true)
    expect(onBalanceRead).not.toHaveBeenCalled()
    expect(events).toEqual([])
    adapter.onOnline()
    await vi.advanceTimersByTimeAsync(0)
    expect(onBalanceRead).toHaveBeenCalledTimes(1)
    expect(events.map(e => e.type)).toEqual(['balance-changed'])
    expect(await service.getBalance()).toMatchObject({ ok: true, data: { displayAmount: 10 } })
    expect(onBalanceRead).toHaveBeenCalledTimes(2)
    expect(onBalanceError).toHaveBeenCalledTimes(1)
    adapter.dispose()
  })

  it('retries once automatically when onOnline hits an in-flight read that fails', async () => {
    const { adapter, client, events, onBalanceRead, onBalanceError } = observedFixture()
    const old = holdNextBalance(client)
    adapter.startBalanceRefresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getBalance).toHaveBeenCalledTimes(1)
    adapter.onOnline()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getBalance).toHaveBeenCalledTimes(1)
    old.reject(new RealmAccountError('NETWORK'))
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getBalance).toHaveBeenCalledTimes(2)
    expect(onBalanceRead).toHaveBeenCalledTimes(1)
    expect(onBalanceError).not.toHaveBeenCalled()
    expect(events.map(e => e.type)).toEqual(['balance-changed'])
    adapter.dispose()
  })

  it('reuses a succeeding in-flight read without sending a second request when onOnline fires', async () => {
    const { adapter, client, events, balance, onBalanceRead, onBalanceError } = observedFixture()
    const old = holdNextBalance(client)
    adapter.startBalanceRefresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getBalance).toHaveBeenCalledTimes(1)
    adapter.onOnline()
    await vi.advanceTimersByTimeAsync(0)
    old.resolve(balance)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getBalance).toHaveBeenCalledTimes(1)
    expect(onBalanceRead).toHaveBeenCalledTimes(1)
    expect(onBalanceError).not.toHaveBeenCalled()
    expect(events.map(e => e.type)).toEqual(['balance-changed'])
    adapter.dispose()
  })

  it('reads back a committed redemption once even when the older shared read fails', async () => {
    const { service, adapter, client, events, balance, onBalanceRead, onBalanceError } = observedFixture()
    const old = holdNextBalance(client)
    adapter.startBalanceRefresh()
    const manual = service.getBalance()
    const redemption = service.topup.redeemTopupCode({ code: 'card' })
    await vi.advanceTimersByTimeAsync(0)
    expect(client.redeemTopupCode).toHaveBeenCalledExactlyOnceWith('card')
    expect(client.getBalance).toHaveBeenCalledTimes(1)
    balance.quota += 20
    old.reject(new Error('sensitive'))
    expect(await redemption).toEqual({ ok: true, data: { quotaAdded: 20, type: 'balance' } })
    expect(await manual).toMatchObject({ ok: true, data: { quota: 5_000_020 } })
    expect(client.getBalance).toHaveBeenCalledTimes(2)
    expect(client.redeemTopupCode).toHaveBeenCalledTimes(1)
    expect(onBalanceError).not.toHaveBeenCalled()
    expect(onBalanceRead).toHaveBeenCalledTimes(1)
    expect(events.map(e => e.type)).toEqual(['balance-changed', 'usage-changed'])
    expect(JSON.stringify(events)).not.toContain('sensitive')
    adapter.dispose()
  })

  it('discards the previous site read and queued usage when the same numeric user changes sites', async () => {
    const { adapter, state, client, balance, events, onBalanceRead } = observedFixture()
    const old = holdNextBalance(client)
    adapter.startBalanceRefresh()
    adapter.onAccountUsageChanged({ scope: 'xm-account:3' })
    adapter.suspendPayment()
    state.busy = true
    state.site = 'solov-api'
    state.revision++
    adapter.onSessionChanged()
    state.busy = false
    adapter.resumePayment()
    await vi.advanceTimersByTimeAsync(0)
    old.resolve({ ...balance, displayAmount: 99 })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(client.getBalance).toHaveBeenCalledTimes(2)
    expect(onBalanceRead).toHaveBeenCalledExactlyOnceWith(
      { siteId: 'api', userId: 3, sessionRevision: 9 }, expect.objectContaining({ siteId: 'api', displayAmount: 10 }),
    )
    expect(events.map(e => e.type)).toEqual(['account-scope-reset', 'balance-changed'])
    adapter.onAccountUsageChanged({ scope: 'api-account:3' })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(client.getBalance).toHaveBeenCalledTimes(3)
    adapter.dispose()
  })

  it('resumes the original owner after a failed switch without reviving the suspended read', async () => {
    const { adapter, client, events, onBalanceRead, onBalanceError } = observedFixture()
    const old = holdNextBalance(client)
    adapter.startBalanceRefresh()
    adapter.suspendPayment()
    adapter.onOnline()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(client.getBalance).toHaveBeenCalledTimes(1)
    adapter.resumePayment()
    old.reject(new RealmAccountError('NETWORK'))
    await vi.advanceTimersByTimeAsync(0)
    expect(onBalanceError).not.toHaveBeenCalled()
    expect(onBalanceRead).toHaveBeenCalledTimes(1)
    expect(events.map(e => e.type)).toEqual(['balance-changed'])
    await vi.advanceTimersByTimeAsync(600_000)
    expect(onBalanceRead).toHaveBeenCalledTimes(2)
    adapter.dispose()
  })

  it('stops on logout and ignores a successful read invalidated from inside the host callback', async () => {
    const { adapter, state, client, events, onBalanceRead } = observedFixture()
    onBalanceRead.mockImplementationOnce(() => {
      state.authenticated = false
      state.revision++
      adapter.onSessionChanged()
    })
    adapter.startBalanceRefresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(events).toEqual([{ type: 'account-scope-reset', sessionRevision: 9, lease: null }])
    adapter.onOnline()
    adapter.setForeground(true)
    adapter.onAccountUsageChanged({ scope: 'xm-account:3' })
    await vi.advanceTimersByTimeAsync(600_000)
    expect(client.getBalance).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    adapter.dispose()
  })

  it('never delivers a late background read or restarts the clock after disposal', async () => {
    const { adapter, client, events, balance, onBalanceRead, onBalanceError } = observedFixture()
    const old = holdNextBalance(client)
    adapter.startBalanceRefresh()
    adapter.onAccountUsageChanged({ scope: 'xm-account:3' })
    adapter.dispose()
    old.resolve(balance)
    adapter.startBalanceRefresh()
    adapter.resumePayment()
    adapter.onOnline()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(client.getBalance).toHaveBeenCalledTimes(1)
    expect(onBalanceRead).not.toHaveBeenCalled()
    expect(onBalanceError).not.toHaveBeenCalled()
    expect(events).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('billing adapter in an account-scoped host', () => {
  it.each(['solov', 'solov-api'] as const)('reports %s capabilities before login and denies operations without a session', async (site) => {
    const { state, service, client, window, invoice } = fixture(site)
    state.authenticated = false
    const modern = site === 'solov'
    expect(await service.getCapabilities()).toMatchObject({ ok: true, data: {
      siteId: modern ? 'xm' : 'api', supportsSubscriptionBalancePurchase: modern,
      supportsSubscriptionPreference: modern, affiliateTransferFullBalanceOnly: !modern,
      supportedSubscriptionProviders: modern ? ['epay', 'stripe', 'creem', 'waffo-pancake'] : ['epay'],
    } })
    for (const read of [service.getBalance, service.topup.getTopupInfo, service.topup.openInvoicePortal,
      service.subscription.listPlans, service.subscription.getSelf, service.topup.closePaymentWindow]) {
      expect(await read()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED', customerMessage: '请先登录。' } })
    }
    expect(client.getBalance).not.toHaveBeenCalled()
    expect(invoice.open).not.toHaveBeenCalled()
    expect(window.close).not.toHaveBeenCalled()
  })

  it('projects only the contract fields, including the amount returned by the selected site', async () => {
    const { service, client, invoice, events } = fixture()
    const results = await Promise.all([
      service.topup.getTopupInfo(), service.topup.quoteTopupAmount({ amount: 10 }),
      service.topup.listTopupOrders({ page: 1, pageSize: 10 }), service.getBalance(), service.subscription.listPlans(),
      service.subscription.getSelf(), service.topup.openInvoicePortal(),
    ])
    expect(results[0]).toMatchObject({ ok: true, data: { paymentMethods: [
      { type: 'alipay', displayName: 'alipay' }, { type: 'stripe', displayName: 'stripe' },
    ] } })
    expect(results[1]).toEqual({ ok: true, data: { amount: 10, payableAmount: 6.97 } })
    expect(results[2]).toMatchObject({ ok: true, data: { orders: [{ paidAmount: 7.83 }] } })
    expect(results[3]).toMatchObject({ ok: true, data: { siteId: 'xm', displayAmount: 10 } })
    expect(results[4]).toMatchObject({ ok: true, data: [{ title: '月卡', supportedProviders: ['epay', 'stripe'] }] })
    expect(results[5]).toMatchObject({ ok: true, data: { state: 'unsubscribed' } })
    expect(results[6]).toEqual({ ok: true, data: { opened: true } })
    expect(invoice.open).toHaveBeenCalledWith({ siteId: 'solov', userId: 3 })
    expect(client.quoteTopupAmount).toHaveBeenCalledWith({ amount: 10 })
    expect(JSON.stringify([results, events])).not.toContain('sensitive')
  })

  it('rejects malformed controls before any irreversible action', async () => {
    const { service, client } = fixture()
    const bad = [
      await service.topup.quoteTopupAmount({ amount: 1.5 }),
      await service.topup.listTopupOrders({ pageSize: 101 }),
      await service.topup.createTopupPayment({ ...topup, url: 'untrusted' } as typeof topup),
      await service.topup.redeemTopupCode({ code: '    ' }),
      await service.topup.transferAffiliateQuota({ quota: 0.5 }),
      await service.subscription.updateBillingPreference({ preference: 'wallet' as 'wallet_only' }),
      await service.subscription.createSubscriptionPayment({ ...sub, paymentMethod: '' }),
      await service.subscription.purchaseWithBalance({ planId: Number.MAX_SAFE_INTEGER + 1 }),
    ]
    for (const result of bad) expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    for (const action of [client.createTopupPayment, client.redeemTopupCode, client.transferAffiliateQuota,
      client.updateSubscriptionPreference, client.createSubscriptionPayment, client.purchaseSubscriptionWithBalance]) {
      expect(action).not.toHaveBeenCalled()
    }
  })

  it('keeps account-specific transfer units and subscription features separate', async () => {
    const { service, client, events } = fixture('solov-api')
    await service.subscription.listPlans()
    expect(await service.topup.transferAffiliateQuota({ quota: 1.25 })).toEqual({ ok: true, data: { transferred: true } })
    expect(client.transferAffiliateQuota).toHaveBeenCalledWith({ quota: 1.25 })
    expect(events).toContainEqual(expect.objectContaining({ type: 'balance-changed', sessionRevision: 8 }))
    expect(await service.subscription.updateBillingPreference({ preference: 'wallet_first' }))
      .toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } })
    expect(await service.subscription.purchaseWithBalance({ planId: 9 }))
      .toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } })
    expect(await service.subscription.createSubscriptionPayment({ planId: 9, provider: 'stripe' }))
      .toMatchObject({ ok: false, error: { code: 'PAYMENT_METHOD_UNAVAILABLE' } })
    expect(client.updateSubscriptionPreference).not.toHaveBeenCalled()
    expect(client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
    expect(client.createSubscriptionPayment).not.toHaveBeenCalled()
  })

  it('honors hidden methods, disabled methods, the stricter minimum and plan existence before ordering', async () => {
    const { service, info, client } = fixture()
    await service.subscription.listPlans()
    for (const paymentMethod of ['disabled', 'unknown']) {
      expect(await service.topup.createTopupPayment({ ...topup, paymentMethod }))
        .toMatchObject({ error: { code: 'PAYMENT_METHOD_UNAVAILABLE' } })
    }
    for (const amount of [1, 4]) {
      expect(await service.topup.createTopupPayment({ ...topup, amount })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
    info.minTopup = 20
    expect(await service.topup.createTopupPayment(topup)).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    info.onlineTopupEnabled = false
    expect(await service.subscription.createSubscriptionPayment(sub)).toMatchObject({ error: { code: 'PAYMENT_METHOD_UNAVAILABLE' } })
    expect(await service.subscription.createSubscriptionPayment({ ...sub, planId: 11 }))
      .toMatchObject({ error: { code: 'PLAN_NOT_FOUND' } })
    expect(await service.subscription.createSubscriptionPayment({ planId: 9, provider: 'creem' }))
      .toMatchObject({ error: { code: 'PAYMENT_METHOD_UNAVAILABLE' } })
    expect(client.createTopupPayment).not.toHaveBeenCalled()
    expect(client.createSubscriptionPayment).not.toHaveBeenCalled()
  })

  it('opens a Stripe top-up without comparing it to the price quoted for the other channels', async () => {
    const { service, client, window } = fixture()
    await service.topup.getTopupInfo()
    await service.topup.quoteTopupAmount({ amount: topup.amount })
    // 最后问过的是别的档位，也不能拿来说这一单的价变了。
    await service.topup.quoteTopupAmount({ amount: topup.amount + 10 })
    client.quoteTopupAmount.mockClear()
    expect(await service.topup.createTopupPayment({ ...topup, paymentMethod: 'stripe' })).toMatchObject({ ok: true, data: { tradeNo: 'order-1' } })
    expect(client.quoteTopupAmount).not.toHaveBeenCalled()
    expect(window.openUrl).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['Stripe', 6.97, 10],
    ['stripe', null, null],
  ])('follows the code %s and not its name when it orders', async (type, quoted, credited) => {
    const { service, client, info } = fixture()
    info.paymentMethods.push({ ...info.paymentMethods[0], name: 'Stripe', type: 'Stripe' })
    info.paymentMethods.find((method) => method.type === 'stripe')!.name = '支付宝'
    await service.topup.getTopupInfo()
    await service.topup.quoteTopupAmount({ amount: topup.amount })
    client.quoteTopupAmount.mockClear()
    expect(await service.topup.createTopupPayment({ ...topup, paymentMethod: type })).toMatchObject({ ok: true })
    expect(client.createTopupPayment).toHaveBeenCalledWith({ ...topup, paymentMethod: type })
    expect(client.quoteTopupAmount).toHaveBeenCalledTimes(quoted === null ? 0 : 1)
  })

  it('keeps the Stripe page closed when its order could not be identified', async () => {
    const { service, client, window } = fixture()
    client.createTopupPayment.mockResolvedValueOnce({ ...checkout, tradeNo: null })
    expect(await service.topup.createTopupPayment({ ...topup, paymentMethod: 'stripe' })).toMatchObject({
      ok: false, error: { code: 'PAYMENT_WINDOW_REJECTED', customerMessage: '付款页没有打开，请先到「订单发票」核对这笔充值。没核对就换别的方式再付，可能会重复付款。' },
    })
    expect(client.createTopupPayment).toHaveBeenCalledTimes(1)
    expect(window.openUrl).not.toHaveBeenCalled()
  })

  it('refuses Stripe top-ups for a hidden method and for the other account service', async () => {
    const hidden = fixture()
    hidden.state.hidden = ['stripe']
    const other = fixture('solov-api')
    for (const { service, client } of [hidden, other]) {
      expect(await service.topup.createTopupPayment({ ...topup, paymentMethod: 'stripe' }))
        .toMatchObject({ error: { code: 'PAYMENT_METHOD_UNAVAILABLE' } })
      expect(client.createTopupPayment).not.toHaveBeenCalled()
    }
  })

  it.each([
    ['alipay', '支付宝 2', '支付宝'],
    ['alipay', '支付宝', '支付宝 2'],
    ['stripe', 'Stripe', '外卡'],
  ])('checks the original %s name even if the button can still look the same (%s to %s)', async (type, before, after) => {
    const { service, client, info, window } = fixture()
    const method = info.paymentMethods.find(item => item.type === type)!
    method.name = before
    info.paymentMethods.unshift({ ...info.paymentMethods[0], type: 'alipay_direct', name: '支付宝' })
    await service.topup.getTopupInfo()
    method.name = after
    const input = { ...topup, paymentMethod: type }
    expect(await service.topup.createTopupPayment(input)).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(client.createTopupPayment).not.toHaveBeenCalled()
    expect(window.openUrl).not.toHaveBeenCalled()
    await service.topup.getTopupInfo()
    info.paymentMethods.reverse()
    expect(await service.topup.createTopupPayment(input)).toMatchObject({ ok: true })
    expect(client.createTopupPayment).toHaveBeenCalledExactlyOnceWith(input)
  })

  it.each(['discount', 'multiplier', 'threshold', 'price', 'name'] as const)('requires a new confirmation if the final top-up check changes the %s', async (change) => {
    const { service, client, info, window } = fixture()
    if (change !== 'discount') info.creditMultiplier = 1.2
    await service.topup.getTopupInfo()
    await service.topup.quoteTopupAmount({ amount: topup.amount })
    if (change === 'discount') info.discounts['10'] = 0.8
    if (change === 'multiplier') info.creditMultiplier = 1.5
    if (change === 'threshold') info.creditUnknownFrom = 10
    if (change === 'name') info.paymentMethods[0].name = '微信支付'
    if (change === 'price') client.quoteTopupAmount.mockImplementation(async ({ amount }) => ({ amount, payableAmount: 8, extra: 'sensitive' }))
    expect(await service.topup.createTopupPayment(topup)).toMatchObject({
      ok: false, error: { code: 'BACKEND_GUARD_BLOCKED', customerMessage: expect.stringContaining('核对') },
    })
    expect(client.createTopupPayment).not.toHaveBeenCalled()
    expect(window.openUrl).not.toHaveBeenCalled()
    await service.topup.getTopupInfo()
    await service.topup.quoteTopupAmount({ amount: topup.amount })
    expect(await service.topup.createTopupPayment(topup)).toMatchObject({ ok: true })
    expect(client.createTopupPayment).toHaveBeenCalledExactlyOnceWith(topup)
  })

  it.each(['processing', 'review', 'success'] as const)('keeps the previous %s result when it arrives on the last top-up read', async (status) => {
    const { client, window, accountWork, info } = fixture()
    const readStatus = vi.fn(async () => status)
    const adapter = createBillingAdapter({
      client, assertReady: () => {}, accountWork, paymentWindow: window,
      payments: { store: { read: async () => [], write: vi.fn() }, readStatus },
    })
    const { service, paymentService } = adapter
    const previous = { tradeNo: checkout.tradeNo }
    try {
      expect(await service.topup.createTopupPayment(topup)).toMatchObject({ ok: true })
      adapter.onPaymentTerminal({ ...previous, status: 'closed' })
      const observed = await paymentService?.getCurrent()
      if (!observed?.ok || !observed.data) throw new Error('missing previous payment')
      const { stage, statusRevision } = observed.data
      expect(await paymentService?.acknowledge({ ...previous, stage, statusRevision })).toMatchObject({ ok: true })
      await service.topup.getTopupInfo()
      await service.topup.quoteTopupAmount({ amount: topup.amount })
      client.getTopupInfo.mockImplementationOnce(async () => {
        await paymentService?.check(previous)
        return info
      })
      client.createTopupPayment.mockResolvedValueOnce({ ...checkout, tradeNo: 'other-order' })
      expect(await service.topup.createTopupPayment(topup)).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
      expect(client.createTopupPayment).toHaveBeenCalledTimes(1)
      expect(window.openUrl).toHaveBeenCalledTimes(1)
      expect(await paymentService?.getCurrent()).toMatchObject({ data: { ...previous, stage: status === 'processing' ? 'crediting' : status } })
    } finally { adapter.dispose() }
  })

  it('never uses another display read or an earlier account to confirm the current charge', async () => {
    const { service, client, state, adapter } = fixture()
    await service.topup.getTopupInfo()
    await service.topup.quoteTopupAmount({ amount: topup.amount })
    client.quoteTopupAmount.mockImplementationOnce(async ({ amount }) => {
      await service.topup.quoteTopupAmount({ amount: amount + 1 })
      return { amount, payableAmount: 6.97, extra: 'sensitive' }
    })
    expect(await service.topup.createTopupPayment(topup)).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(client.createTopupPayment).not.toHaveBeenCalled()
    state.userId += 1
    state.revision += 1
    adapter.onSessionChanged()
    await service.topup.getTopupInfo()
    await service.topup.quoteTopupAmount({ amount: topup.amount })
    client.quoteTopupAmount.mockImplementationOnce(async ({ amount }) => {
      state.revision += 1
      adapter.onSessionChanged()
      return { amount, payableAmount: 6.97, extra: 'sensitive' }
    })
    expect(await service.topup.createTopupPayment(topup)).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(client.createTopupPayment).not.toHaveBeenCalled()
  })

  it('keeps both payment modes in the same isolated window and only sends verified matching events', async () => {
    const { service, window, client, adapter, events, unsubscribe } = fixture()
    await service.subscription.listPlans()
    expect(await service.topup.createTopupPayment(topup))
      .toEqual({ ok: true, data: { opened: true, tradeNo: 'order-1' } })
    expect(window.openUrl).toHaveBeenCalledWith(checkout.url, undefined, 'order-1')
    expect(client.createTopupPayment).toHaveBeenCalledWith(topup)
    adapter.onPaymentTerminal({ tradeNo: 'other', status: 'success' })
    expect(events).toHaveLength(0)
    window.close.mockImplementation(() => {
      adapter.onPaymentTerminal({ tradeNo: 'order-1', status: 'closed', confirming: true })
    })
    expect(await service.subscription.closePaymentWindow()).toEqual({ ok: true, data: { closed: true } })
    expect(await service.topup.closePaymentWindow()).toEqual({ ok: true, data: { closed: true } })
    expect(window.close).toHaveBeenCalledTimes(1)
    adapter.onPaymentTerminal({ tradeNo: 'order-1', status: 'success' })
    adapter.onPaymentTerminal({ tradeNo: 'order-1', status: 'success' })
    expect(events.filter(e => e.type === 'payment-window-terminal')).toEqual([
      { type: 'payment-window-terminal', sessionRevision: 8,
        event: { tradeNo: 'order-1', status: 'closed', confirming: true } },
      { type: 'payment-window-terminal', sessionRevision: 8, event: { tradeNo: 'order-1', status: 'success' } },
    ])
    unsubscribe()
    const count = events.length
    expect(await service.subscription.createSubscriptionPayment({ planId: 9, provider: 'stripe' }))
      .toEqual({ ok: true, data: { opened: true, tradeNo: 'order-1', expiresAt: null } })
    expect(client.createSubscriptionPayment).toHaveBeenCalledWith({ planId: 9, provider: 'stripe' })
    adapter.onPaymentTerminal({ tradeNo: 'order-1', status: 'expired' })
    expect(events).toHaveLength(count)
  })

  it('refreshes changed data after successful writes, never replays a committed code if reading back fails', async () => {
    const { service, client, events, balance } = fixture()
    await service.subscription.listPlans()
    expect(await service.subscription.updateBillingPreference({ preference: 'wallet_first' }))
      .toEqual({ ok: true, data: { billingPreference: 'wallet_first' } })
    expect(client.updateSubscriptionPreference).toHaveBeenCalledWith('wallet_first')
    expect(events.map(event => event.type)).toContain('subscription-changed')
    balance.quota = 1
    expect(await service.subscription.purchaseWithBalance({ planId: 9 }))
      .toMatchObject({ ok: false, error: { code: 'INSUFFICIENT_BALANCE' } })
    expect(client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
    balance.quota = 5_000_000
    expect(await service.subscription.purchaseWithBalance({ planId: 9 })).toEqual({ ok: true, data: { purchased: true } })
    expect(client.purchaseSubscriptionWithBalance).toHaveBeenCalledExactlyOnceWith(9)
    client.getBalance.mockRejectedValueOnce(new Error('sensitive'))
    expect(await service.topup.redeemTopupCode({ code: 'card' }))
      .toEqual({ ok: true, data: { quotaAdded: 20, type: 'balance' } })
    expect(client.redeemTopupCode).toHaveBeenCalledExactlyOnceWith('card')
    expect(events.map(event => event.type)).toContain('usage-changed')
    expect(JSON.stringify(events)).not.toContain('sensitive')
  })

  it.each(['site', 'id', 'revision', 'logout', 'busy'])('stops before ordering after %s changes during preflight', async (value) => {
    const { service, hidden, state, client, window } = fixture()
    hidden.mockImplementation(async () => {
      if (value === 'site') state.site = 'solov-api'
      if (value === 'id') state.userId += 1
      if (value === 'revision') state.revision += 1
      if (value === 'logout') state.authenticated = false
      if (value === 'busy') state.busy = true
      return []
    })
    expect(await service.topup.createTopupPayment(topup)).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(client.createTopupPayment).not.toHaveBeenCalled()
    expect(window.openUrl).not.toHaveBeenCalled()
  })

  it('closes an untracked checkout once even if the controller has no status reader', async () => {
    const { service, client, window, events } = fixture()
    await service.subscription.listPlans()
    client.createTopupPayment.mockResolvedValueOnce({ ...checkout, tradeNo: null })
    expect((await service.topup.createTopupPayment(topup)).ok).toBe(true)
    await service.topup.closePaymentWindow()
    await service.topup.closePaymentWindow()
    expect(events).toEqual([{ type: 'payment-window-terminal', sessionRevision: 8,
      event: { status: 'closed', tradeNo: null } }])
    expect(window.close).toHaveBeenCalledTimes(1)
    expect((await service.subscription.createSubscriptionPayment(sub)).ok).toBe(true)
  })

  it('lets a new checkout supersede background confirmation without misrouting a late order', async () => {
    const { service, client, adapter, events } = fixture()
    await service.subscription.listPlans()
    expect((await service.subscription.createSubscriptionPayment(sub)).ok).toBe(true)
    adapter.onPaymentTerminal({ tradeNo: checkout.tradeNo, status: 'closed', confirming: true })
    client.createTopupPayment.mockResolvedValueOnce({ ...checkout, tradeNo: 'order-2' })
    expect((await service.topup.createTopupPayment(topup)).ok).toBe(true)
    adapter.onPaymentTerminal({ tradeNo: checkout.tradeNo, status: 'success' })
    adapter.onPaymentTerminal({ tradeNo: 'order-2', status: 'expired' })
    expect(events.filter(e => e.type === 'payment-window-terminal').map(e => e.event.status))
      .toEqual(['closed', 'expired'])
  })

  it('preserves the in-flight lock and payment ticket on a credential refresh for the same account', async () => {
    const { service, client, adapter, events } = fixture()
    client.createTopupPayment.mockImplementationOnce(async () => {
      adapter.onSessionChanged()
      expect(await service.topup.redeemTopupCode({ code: 'a' })).toMatchObject({ error: { code: 'BACKEND_GUARD_BLOCKED' } })
      return checkout
    })
    expect((await service.topup.createTopupPayment(topup)).ok).toBe(true)
    adapter.onSessionChanged()
    adapter.onPaymentTerminal({ status: 'expired', tradeNo: checkout.tradeNo })
    expect(events.map(e => e.type)).toEqual(['payment-window-terminal'])
  })

  it.each([true, false])('only rebinds a suspended checkout to the same owner when the host resumes it (%s)', async same => {
    const { service, window, adapter, events, state } = fixture()
    expect((await service.topup.createTopupPayment(topup)).ok).toBe(true)
    window.isOpen.mockReturnValue(true)
    state.revision++
    adapter.suspendPayment()
    if (!same) state.site = 'solov-api'
    adapter.onSessionChanged()
    adapter.resumePayment()
    adapter.onPaymentTerminal({ status: 'closed', tradeNo: checkout.tradeNo })
    expect(events.map(e => e.type)).toEqual(same
      ? ['account-scope-reset', 'payment-window-terminal']
      : ['account-scope-reset'])
    expect(events.every(event => event.sessionRevision === 9)).toBe(true)
  })

  it.each([
    { site: 'solov', siteId: 'xm', userId: 4 },
    { site: 'solov-api', siteId: 'api', userId: 3 },
  ] as const)('lets the new owner on $site order and receive only their own payment confirmation', async ({ site, siteId, userId }) => {
    const { service, client, window, adapter, state, events, accountWork } = fixture()
    expect((await service.topup.createTopupPayment(topup)).ok).toBe(true)
    window.isOpen.mockReturnValue(true)
    adapter.suspendPayment()
    window.isOpen.mockReturnValue(false)
    state.site = site
    state.userId = userId
    state.revision++
    adapter.onSessionChanged()
    adapter.resumePayment()

    client.createSubscriptionPayment.mockResolvedValueOnce({ ...checkout, tradeNo: 'order-2' })
    await service.subscription.listPlans()
    expect(await service.subscription.createSubscriptionPayment(sub))
      .toEqual({ ok: true, data: { opened: true, tradeNo: 'order-2', expiresAt: null } })
    expect(window.openUrl).toHaveBeenLastCalledWith(checkout.url, undefined, 'order-2')
    adapter.onPaymentTerminal({ status: 'success', tradeNo: checkout.tradeNo })
    expect(events).toEqual([{ type: 'account-scope-reset', sessionRevision: 9,
      lease: { siteId, userId, sessionRevision: 9 } }])
    expect(client.getBalance).not.toHaveBeenCalled()
    expect(client.getSubscriptionSelf).not.toHaveBeenCalled()

    adapter.onPaymentTerminal({ status: 'success', tradeNo: 'order-2' })
    await accountWork.whenIdle()
    expect(events[1]).toEqual({ type: 'payment-window-terminal', sessionRevision: 9,
      event: { status: 'success', tradeNo: 'order-2' } })
    expect(events.slice(2).map(event => event.type).sort()).toEqual(['balance-changed', 'subscription-changed'])
    expect(events.every(event => event.sessionRevision === 9)).toBe(true)
  })

  it.each([false, true])('discards pending reads and late payment callbacks after disposal (suspended: %s)', async suspended => {
    const { service, client, window, adapter, state, events, accountWork } = fixture()
    expect((await service.topup.createTopupPayment(topup)).ok).toBe(true)
    if (suspended) {
      window.isOpen.mockReturnValue(true)
      adapter.suspendPayment()
      window.isOpen.mockReturnValue(false)
    }
    const reading = service.getBalance()
    adapter.dispose()
    const later = vi.fn()
    service.subscribe(later)
    adapter.resumePayment()
    adapter.onPaymentTerminal({ status: 'success', tradeNo: checkout.tradeNo })
    expect(await reading).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    await accountWork.whenIdle()
    expect(client.getBalance).toHaveBeenCalledTimes(1)
    expect(client.getSubscriptionSelf).not.toHaveBeenCalled()

    state.userId++
    state.revision++
    adapter.onSessionChanged()
    expect(await service.topup.createTopupPayment(topup))
      .toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED', retryable: false } })
    expect(client.getTopupInfo).toHaveBeenCalledTimes(1)
    expect(client.createTopupPayment).toHaveBeenCalledTimes(1)
    expect(events).toEqual([])
    expect(later).not.toHaveBeenCalled()
  })

  it('blocks an overlapping checkout while preflight or the window is active', async () => {
    const { service, client } = fixture()
    await service.subscription.listPlans()
    const [first, second] = await Promise.all([
      service.subscription.createSubscriptionPayment(sub), service.topup.createTopupPayment(topup),
    ])
    expect(first.ok).toBe(true)
    expect(second).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(await service.topup.createTopupPayment(topup)).toMatchObject({ error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(client.createSubscriptionPayment).toHaveBeenCalledTimes(1)
    expect(client.createTopupPayment).not.toHaveBeenCalled()
  })

  it('keeps unsettled purchases in the existing account transition gate and discards stale results', async () => {
    const { state, client, service, accountWork } = fixture()
    let release!: (checkout: Awaited<ReturnType<typeof client.createTopupPayment>>) => void
    let entered!: () => void
    const ready = new Promise<void>(resolve => { entered = resolve })
    client.createTopupPayment.mockImplementationOnce(() => new Promise(resolve => {
      release = resolve
      entered()
    }))
    const result = service.topup.createTopupPayment(topup)
    await ready
    let finished = false
    const idle = accountWork.whenIdle().then(() => { finished = true })
    await Promise.resolve()
    const beforeReply = finished
    state.revision++
    release(checkout)
    expect(await result).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    await idle
    expect(beforeReply).toBe(false)
    expect(finished).toBe(true)
  })

  it('never opens an old order or adopts another session while handling its result', async () => {
    const { service, client, state, window, events, adapter } = fixture()
    await service.subscription.listPlans()
    client.createSubscriptionPayment.mockImplementationOnce(async () => {
      state.revision++
      adapter.onSessionChanged()
      return checkout
    })
    expect(await service.subscription.createSubscriptionPayment(sub)).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(window.openUrl).not.toHaveBeenCalled()
    adapter.onPaymentTerminal({ status: 'success', tradeNo: checkout.tradeNo })
    expect(events).toEqual([{ type: 'account-scope-reset', sessionRevision: 9,
      lease: { siteId: 'xm', userId: 3, sessionRevision: 9 } }])
    state.authenticated = false
    state.revision++
    adapter.onSessionChanged()
    expect(events.at(-1)).toEqual({ type: 'account-scope-reset', sessionRevision: 10, lease: null })
  })

  it('drops stale failures and events even when the first observer switches accounts', async () => {
    const { service, client, state, adapter, events } = fixture()
    const later = vi.fn()
    service.subscribe(() => { throw new Error('sensitive') })
    service.subscribe(e => {
      if (e.type !== 'balance-changed') return
      state.revision++
      adapter.onSessionChanged()
    })
    service.subscribe(later)
    expect(await service.getBalance()).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(later).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'account-scope-reset' }))
    client.getBalance.mockImplementationOnce(async () => { state.revision++; throw new Error('sensitive') })
    expect(await service.getBalance()).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(JSON.stringify(events)).not.toContain('sensitive')
  })

  it.each(['balance', 'online'])('does not accept changed prices or terms for %s by id alone', async mode => {
    for (const changed of [{ priceAmount: 8 }, { currency: 'CNY' }, { totalAmount: 1 },
      { durationValue: 3 }, { quotaResetPeriod: 'weekly' as const }, { upgradeGroup: 'new' }]) {
      const { client, service } = fixture()
      await service.subscription.listPlans()
      client.listSubscriptionPlans.mockResolvedValue([{ ...plan, ...changed }])
      const purchase = () => mode === 'balance' ? service.subscription.purchaseWithBalance({ planId: 9 })
        : service.subscription.createSubscriptionPayment(sub)
      expect(await purchase()).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
      expect(client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
      expect(client.createSubscriptionPayment).not.toHaveBeenCalled()
      await service.subscription.listPlans()
      expect((await purchase()).ok).toBe(true)
    }
  })

  it('requires the current account to have seen the plan and ignores mutations to the returned list', async () => {
    const { client, service, state, adapter } = fixture()
    expect(await service.subscription.purchaseWithBalance({ planId: 9 })).toMatchObject({ ok: false })
    const result = await service.subscription.listPlans()
    if (result.ok) Object.assign(result.data[0], { priceAmount: 8 })
    client.listSubscriptionPlans.mockResolvedValue([{ ...plan, priceAmount: 8 }])
    expect(await service.subscription.purchaseWithBalance({ planId: 9 })).toMatchObject({ ok: false })
    await service.subscription.listPlans()
    state.revision++
    adapter.onSessionChanged()
    expect(await service.subscription.purchaseWithBalance({ planId: 9 })).toMatchObject({ ok: false })
    expect(client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
  })

  it('projects confirmed rejections and never infers a declined write from an ambiguous response', async () => {
    const { service, client } = fixture()
    await service.subscription.listPlans()
    client.transferAffiliateQuota.mockRejectedValueOnce(new BillingRejection('AFFILIATE_TRANSFER_REJECTED', 'sensitive'))
    client.redeemTopupCode.mockRejectedValueOnce(new BillingRejection('REDEMPTION_INVALID', 'sensitive'))
      .mockRejectedValueOnce(new Error('sensitive'))
    client.purchaseSubscriptionWithBalance.mockRejectedValueOnce(new BillingRejection('INSUFFICIENT_BALANCE', 'sensitive'))
    const results = [
      await service.topup.transferAffiliateQuota({ quota: 1 }),
      await service.topup.redeemTopupCode({ code: 'sensitive' }),
      await service.subscription.purchaseWithBalance({ planId: 9 }),
      await service.topup.redeemTopupCode({ code: 'sensitive' }),
    ]
    expect(results.map(item => !item.ok && !item.error.retryable && item.error.code))
      .toEqual(['AFFILIATE_TRANSFER_REJECTED', 'REDEMPTION_INVALID', 'INSUFFICIENT_BALANCE', 'SERVER_ERROR'])
    expect(JSON.stringify(results)).not.toContain('sensitive')
    expect(client.redeemTopupCode).toHaveBeenCalledTimes(2)
  })

  it('never leaks errors or hands an invalid checkout to the window', async () => {
    const { service, client, window, invoice } = fixture()
    client.createTopupPayment.mockResolvedValueOnce({ ...checkout, url: 'file:///sensitive' })
    expect(await service.topup.createTopupPayment(topup)).toMatchObject({ error: { code: 'PAYMENT_WINDOW_REJECTED' } })
    expect(window.openUrl).not.toHaveBeenCalled()
    invoice.open.mockRejectedValueOnce(new Error('sensitive'))
    client.getBalance.mockRejectedValueOnce(new RealmAccountError('NETWORK'))
    client.listTopupOrders.mockRejectedValueOnce(new Error('sensitive'))
    const errors = await Promise.all([service.topup.openInvoicePortal(), service.getBalance(), service.topup.listTopupOrders()])
    expect(errors.map(item => !item.ok && item.error.code))
      .toEqual(['INVOICE_PORTAL_UNAVAILABLE', 'NETWORK_ERROR', 'SERVER_ERROR'])
    expect(JSON.stringify(errors)).not.toContain('sensitive')
  })

  it('preserves a confirming ticket when closed while the payment page is still loading and refreshes on late settlement', async () => {
    const { service, client, window, adapter, events, accountWork } = fixture()
    let rejectOpen!: (cause: Error) => void
    window.openUrl.mockImplementationOnce(() => new Promise<undefined>((_resolve, reject) => { rejectOpen = reject }))
    const opening = service.topup.createTopupPayment(topup)
    await vi.waitFor(() => expect(window.openUrl).toHaveBeenCalledOnce())
    adapter.onPaymentTerminal({ status: 'closed', tradeNo: 'order-1', confirming: true })
    rejectOpen(new Error('window destroyed while loading'))
    expect(await opening).toMatchObject({ ok: false, error: { code: 'PAYMENT_WINDOW_REJECTED' } })
    adapter.onPaymentTerminal({ status: 'success', tradeNo: 'order-1' })
    await accountWork.whenIdle()
    expect(events.filter(e => e.type === 'payment-window-terminal')).toEqual([
      { type: 'payment-window-terminal', sessionRevision: 8, event: { status: 'closed', tradeNo: 'order-1', confirming: true } },
      { type: 'payment-window-terminal', sessionRevision: 8, event: { status: 'success', tradeNo: 'order-1' } },
    ])
    expect(client.getBalance).toHaveBeenCalledTimes(1)
    expect(client.getSubscriptionSelf).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('closes an orphaned untracked window when the session invalidates during loading (onSessionChanged: %s)', async (notify) => {
    const { service, client, window, state, adapter } = fixture()
    client.createTopupPayment.mockResolvedValueOnce({ ...checkout, tradeNo: null })
    let resolveOpen!: () => void
    window.openUrl.mockImplementationOnce(() => new Promise<undefined>((resolve) => { resolveOpen = () => resolve(undefined) }))
    const opening = service.topup.createTopupPayment(topup)
    await vi.waitFor(() => expect(window.openUrl).toHaveBeenCalledOnce())
    state.authenticated = false
    state.revision++
    if (notify) adapter.onSessionChanged()
    resolveOpen()
    expect(await opening).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(window.close).toHaveBeenCalledTimes(1)
  })

  it('passes the refund state and kind of an order on, and leaves other orders as they were', async () => {
    const { service, client } = fixture()
    const order = { id: 1, amount: 1, money: 1, tradeNo: 'order-r', paymentMethod: 'alipay', paymentProvider: 'alipay', createdAt: '', completedAt: null, status: 'unknown' as const }
    client.listTopupOrders.mockResolvedValueOnce({ page: 1, pageSize: 10, total: 2, orders: [{ ...order, refund: 'refunded', kind: 'subscription' }, order] } as never)
    const result = await service.topup.listTopupOrders()
    expect(result.ok && result.data.orders.map(({ status, kind }) => [status, kind])).toEqual([['refunded', 'subscription'], ['unknown', undefined]])
  })

  it('never closes another account window opened after switching while an untracked checkout was loading', async () => {
    const { service, client, window, state, adapter, events } = fixture()
    client.createTopupPayment
      .mockResolvedValueOnce({ ...checkout, tradeNo: null })
      .mockResolvedValueOnce({ ...checkout, tradeNo: 'order-b' })
    let resolveFirst!: () => void
    window.openUrl
      .mockImplementationOnce(() => new Promise<undefined>((resolve) => { resolveFirst = () => resolve(undefined) }))
      .mockResolvedValueOnce(undefined)
    const first = service.topup.createTopupPayment(topup)
    await vi.waitFor(() => expect(window.openUrl).toHaveBeenCalledTimes(1))

    state.userId = 4
    state.revision++
    adapter.onSessionChanged()
    expect(await service.topup.createTopupPayment(topup))
      .toEqual({ ok: true, data: { opened: true, tradeNo: 'order-b' } })

    resolveFirst()
    expect(await first).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(window.close).not.toHaveBeenCalled()

    adapter.onPaymentTerminal({ status: 'success', tradeNo: 'order-b' })
    expect(events.filter(e => e.type === 'payment-window-terminal')).toEqual([
      { type: 'payment-window-terminal', sessionRevision: 9, event: { status: 'success', tradeNo: 'order-b' } },
    ])
  })

  it('rejects non-object checkout payloads with PAYMENT_WINDOW_REJECTED instead of crashing with SERVER_ERROR', async () => {
    const { service, client, window } = fixture()
    await service.subscription.listPlans()
    for (const invalid of [null, 'bad']) {
      client.createTopupPayment.mockResolvedValueOnce(invalid as never)
      expect(await service.topup.createTopupPayment(topup)).toMatchObject({ ok: false, error: { code: 'PAYMENT_WINDOW_REJECTED' } })
      client.createSubscriptionPayment.mockResolvedValueOnce(invalid as never)
      expect(await service.subscription.createSubscriptionPayment(sub)).toMatchObject({ ok: false, error: { code: 'PAYMENT_WINDOW_REJECTED' } })
    }
    expect(window.openUrl).not.toHaveBeenCalled()
    expect(window.open).not.toHaveBeenCalled()
  })

  it('returns structured failure from getCapabilities instead of rejecting when site lookup throws', async () => {
    const { service, client } = fixture()
    client.getActiveSiteId = () => 'unknown' as never
    await expect(service.getCapabilities()).resolves.toMatchObject({ ok: false, error: { code: 'UNSUPPORTED', retryable: false } })
    client.getActiveSiteId = () => { throw new Error('sensitive') }
    const serverError = await service.getCapabilities()
    expect(serverError).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: false } })
    expect(JSON.stringify(serverError)).not.toContain('sensitive')
    client.getActiveSiteId = () => { throw new RealmAccountError('NETWORK') }
    await expect(service.getCapabilities()).resolves.toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR', retryable: true } })
  })

  it.each(['first-first', 'second-first'] as const)('returns the latest concurrent listPlans snapshot to both callers and validates purchase against it (%s)', async (order) => {
    const { service, client } = fixture()
    const v1 = { ...plan, priceAmount: 3 }
    const v2 = { ...plan, priceAmount: 5 }
    let r1!: (plans: NewApiSubscriptionPlan[]) => void
    let r2!: (plans: NewApiSubscriptionPlan[]) => void
    client.listSubscriptionPlans
      .mockImplementationOnce(() => new Promise((resolve) => { r1 = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { r2 = resolve }))
    let p1Settled = false
    const p1 = service.subscription.listPlans().finally(() => { p1Settled = true })
    const p2 = service.subscription.listPlans()
    if (order === 'first-first') {
      r1([v1])
      for (let i = 0; i < 4; i += 1) await Promise.resolve()
      expect(p1Settled).toBe(false)
      r2([v2])
    } else {
      r2([v2])
      expect(await p2).toMatchObject({ ok: true, data: [{ id: 9, priceAmount: 5 }] })
      r1([v1])
    }
    const [res1, res2] = await Promise.all([p1, p2])
    expect(res1).toMatchObject({ ok: true, data: [{ id: 9, priceAmount: 5 }] })
    expect(res2).toMatchObject({ ok: true, data: [{ id: 9, priceAmount: 5 }] })
    client.listSubscriptionPlans.mockResolvedValue([v1])
    expect(await service.subscription.purchaseWithBalance({ planId: 9 }))
      .toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    client.listSubscriptionPlans.mockResolvedValue([v2])
    expect(await service.subscription.purchaseWithBalance({ planId: 9 })).toEqual({ ok: true, data: { purchased: true } })
  })

  it('fails the earlier listPlans caller too when the later concurrent read fails', async () => {
    const { service, client } = fixture()
    let r1!: (plans: NewApiSubscriptionPlan[]) => void
    let reject2!: (reason: unknown) => void
    client.listSubscriptionPlans
      .mockImplementationOnce(() => new Promise((resolve) => { r1 = resolve }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { reject2 = reject }))
    const p1 = service.subscription.listPlans()
    const p2 = service.subscription.listPlans()
    r1([plan])
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
    reject2(new RealmAccountError('NETWORK'))
    const [res1, res2] = await Promise.all([p1, p2])
    expect(res1).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR', retryable: true } })
    expect(res2).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR', retryable: true } })
  })

  it('returns ACCOUNT_SWITCHED to all concurrent listPlans callers if account switches mid-flight', async () => {
    const { adapter, service, client, state } = fixture()
    let r1!: (plans: NewApiSubscriptionPlan[]) => void
    let r2!: (plans: NewApiSubscriptionPlan[]) => void
    client.listSubscriptionPlans
      .mockImplementationOnce(() => new Promise((resolve) => { r1 = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { r2 = resolve }))
    const p1 = service.subscription.listPlans()
    const p2 = service.subscription.listPlans()
    state.revision += 1
    state.userId = 2
    adapter.onSessionChanged()
    r1([plan])
    r2([{ ...plan, priceAmount: 5 }])
    const [res1, res2] = await Promise.all([p1, p2])
    expect(res1).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED', retryable: false } })
    expect(res2).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED', retryable: false } })
  })

  it('rejects all concurrent listPlans callers consistently when the latest catalog contains duplicate plan ids', async () => {
    const { service, client } = fixture()
    let r1!: (plans: NewApiSubscriptionPlan[]) => void
    let r2!: (plans: NewApiSubscriptionPlan[]) => void
    client.listSubscriptionPlans
      .mockImplementationOnce(() => new Promise((resolve) => { r1 = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { r2 = resolve }))
    const p1 = service.subscription.listPlans()
    const p2 = service.subscription.listPlans()
    r1([plan])
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
    r2([plan, { ...plan, title: '重复编号' }])
    const [res1, res2] = await Promise.all([p1, p2])
    expect(res1).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(res2).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
  })

  it.each(['solov', 'solov-api'] as const)('skips invalid subscription plans at the %s adapter boundary while keeping explicit zero-price plans purchasable', async (site) => {
    const { service, client } = fixture(site)
    const zeroPlan = { ...plan, id: 10, title: '零元方案', priceAmount: 0 }
    client.listSubscriptionPlans.mockResolvedValue([
      { ...plan, id: 1, priceAmount: -1 },
      { ...plan, id: 2, priceAmount: Number.NaN },
      { ...plan, id: 3, priceAmount: '10' as never },
      ...(site === 'solov-api' ? [{ ...plan, id: 4, durationValue: 0 }] : []),
      zeroPlan,
    ])
    const listed = await service.subscription.listPlans()
    expect(listed).toMatchObject({ ok: true, data: [{ id: 10, title: '零元方案', priceAmount: 0 }] })
    expect(await service.subscription.createSubscriptionPayment({ planId: 1, provider: 'epay', paymentMethod: 'alipay' }))
      .toMatchObject({ ok: false, error: { code: 'PLAN_NOT_FOUND' } })
    expect(await service.subscription.createSubscriptionPayment({ planId: 10, provider: 'epay', paymentMethod: 'alipay' }))
      .toMatchObject({ ok: true, data: { opened: true } })
  })

  it('reads raw xm subscription quotas inside getSelf so missing quotas stay unknown instead of unlimited', async () => {
    const { service, client } = fixture('solov')
    client.getSubscriptionSelf.mockImplementationOnce(async () => parseSubscriptionSelf({
      billing_preference: 'subscription_first',
      subscriptions: [
        { subscription: { id: 1, plan_id: 9, status: 'active', start_time: 1_700_000_000, end_time: 1_900_000_000 } },
        { subscription: { id: 2, plan_id: 9, status: 'active', amount_total: 0, amount_used: 0, start_time: 1_700_000_000, end_time: 1_900_000_000 } },
      ],
    }))
    expect(await service.subscription.getSelf()).toMatchObject({
      ok: true,
      data: {
        activeSubscriptions: [
          { id: 1, remainingQuotaStatus: 'unknown', remainingAmount: null },
          { id: 2, remainingQuotaStatus: 'unlimited', remainingAmount: null },
        ],
      },
    })
  })
})
