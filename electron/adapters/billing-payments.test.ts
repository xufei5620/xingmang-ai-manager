import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PaymentDomainEvent, PaymentDomainService } from '../../xingmang/core/payment-contract'
import { createPaymentController } from '../../xingmang/panels/host/settings/billing/payment-controller'
import { createAccountWorkGate } from '../account-work-gate'
import { BillingRejection } from '../billing-rejection'
import { noteRequestDiagnostics } from '../request-diagnostics'
import { NewApiNetworkError, type NewApiSubscriptionSelf, type NewApiTopupInfo, type PaymentOrderProgress } from '../new-api-client'
import { checkoutPayable, createBillingAdapter } from './billing'
import { createBillingPaymentStore, parseStoredPayment, storedPaymentLifetimeMs, type BillingPaymentStore, type StoredPayment } from './billing-payment-store'

const startedAt = Date.parse('2026-12-26T10:00:00.000Z')

function memoryStore(): BillingPaymentStore & { files: Map<string, StoredPayment[]> } {
  const files = new Map<string, StoredPayment[]>()
  return {
    files,
    read: async ({ siteId, userId }) => structuredClone(files.get(`${siteId}-${userId}`) ?? []),
    write: async ({ siteId, userId }, payments) => { files.set(`${siteId}-${userId}`, structuredClone([...payments])) },
  }
}

function fixture(store: BillingPaymentStore = memoryStore(), siteId: 'solov' | 'solov-api' = 'solov', onStoreError?: (error: unknown) => void) {
  const state = { userId: 3, revision: 8, windowOpen: false, orders: 0, checkingQr: false }
  const info: NewApiTopupInfo = {
    onlineTopupEnabled: true, stripeTopupEnabled: false, creemTopupEnabled: false, waffoPancakeTopupEnabled: false,
    redemptionEnabled: true, paymentComplianceConfirmed: true, paymentComplianceTermsVersion: null,
    minTopup: 1, amountOptions: [10], discounts: {}, topupLink: '',
    paymentMethods: [{ name: '支付宝', type: 'alipay', provider: 'epay', color: null, icon: '', minTopup: 1 }],
  } as unknown as NewApiTopupInfo
  const client = {
    capabilities: { supportsBilling: true, supportsSubscriptions: true, supportsSubscriptionPayment: true },
    getActiveSiteId: () => siteId,
    getSessionState: () => ({ authenticated: true, account: { userId: state.userId } }),
    getSessionRevision: () => state.revision,
    getBalance: vi.fn(async () => ({ quota: 1, usedQuota: 0, quotaPerUnit: 1, quotaDisplayType: 'USD', usdExchangeRate: 7, displayAmount: 1 })),
    getTopupInfo: vi.fn(async () => info),
    quoteTopupAmount: vi.fn(async ({ amount }: { amount: number }) => ({ amount, payableAmount: amount * 7 })),
    createTopupPayment: vi.fn(async () => ({ kind: 'url' as const, url: 'https://pay.example.test/?secret-token', tradeNo: `order-${state.orders += 1}`, expiresAt: null, payable: { amount: 71.5, currency: 'CNY' } })),
    listTopupOrders: vi.fn(), redeemTopupCode: vi.fn(), transferAffiliateQuota: vi.fn(),
    listSubscriptionPlans: vi.fn(async () => []),
    getSubscriptionSelf: vi.fn(async (): Promise<NewApiSubscriptionSelf> => ({ billingPreference: null, activeSubscriptions: [], allSubscriptions: [] })),
    updateSubscriptionPreference: vi.fn(), createSubscriptionPayment: vi.fn(), purchaseSubscriptionWithBalance: vi.fn(),
  }
  const window = {
    open: vi.fn(async () => undefined),
    openUrl: vi.fn(async () => { state.windowOpen = true }),
    close: vi.fn(() => { state.windowOpen = false }),
    isOpen: () => state.windowOpen,
    hasPendingQrCheck: () => state.checkingQr,
  }
  const readStatus = vi.fn(async (_tradeNo: string): Promise<PaymentOrderProgress> => 'pending')
  const assertReady = () => undefined
  const adapter = createBillingAdapter({
    client: client as unknown as Parameters<typeof createBillingAdapter>[0]['client'],
    assertReady, accountWork: createAccountWorkGate({ assertReady, revision: client.getSessionRevision }),
    paymentWindow: window, payments: { store, readStatus, onStoreError },
  })
  if (!adapter.paymentService) throw new Error('payments are off')
  const payments: PaymentDomainService = adapter.paymentService
  const events: PaymentDomainEvent[] = []
  payments.subscribe(event => events.push(event))
  function closeWindow(tradeNo: string, confirming = true) {
    state.windowOpen = false
    adapter.onPaymentTerminal({ status: 'closed', tradeNo, confirming })
  }
  const pay = () => adapter.service.topup.createTopupPayment({ amount: 10, paymentMethod: 'alipay' })
  return { state, info, client, window, readStatus, adapter, payments, events, closeWindow, pay, store }
}

async function balanceFixture(store: BillingPaymentStore = memoryStore()) {
  const f = fixture(store)
  f.client.capabilities = { ...f.client.capabilities, supportsSubscriptionBalancePurchase: true } as typeof f.client.capabilities
  f.client.listSubscriptionPlans.mockResolvedValue([{
    id: 5, title: '套餐一', subtitle: '', priceAmount: 1, currency: 'USD', durationUnit: 'month', durationValue: 1, customSeconds: 0,
    enabled: true, totalAmount: 1, quotaResetPeriod: 'monthly', quotaResetCustomSeconds: 0, allowBalancePay: true, maxPurchasePerUser: 0, upgradeGroup: null,
  }] as never)
  await f.adapter.service.subscription.listPlans()
  f.client.purchaseSubscriptionWithBalance.mockResolvedValue({ purchased: true })
  return { ...f, buy: () => f.adapter.service.subscription.purchaseWithBalance({ planId: 5 }) }
}

async function currentStage(payments: PaymentDomainService) {
  const result = await payments.getCurrent()
  return result.ok ? result.data?.stage ?? null : result.error.code
}

async function receipt(payments: PaymentDomainService) {
  const current = await payments.getCurrent()
  if (!current.ok || !current.data) throw new Error('missing order')
  const { tradeNo, stage, statusRevision } = current.data
  return { tradeNo, stage, statusRevision }
}

const online = { planId: 5, provider: 'epay', paymentMethod: 'alipay' }
const blocked = { ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } }
const firstOrder = { tradeNo: 'order-1' }

async function repeatFixture() {
  const store = memoryStore()
  const f = await balanceFixture(store)
  await f.pay()
  f.closeWindow(firstOrder.tradeNo)
  await f.payments.acknowledge(await receipt(f.payments))
  await vi.advanceTimersByTimeAsync(0)
  f.client.createSubscriptionPayment.mockResolvedValue({
    kind: 'url', url: 'https://pay.example.test/second', tradeNo: 'order-2', expiresAt: null, payable: { currency: 'USD', amount: 1 },
  })
  function paid() {
    f.adapter.onPaymentTerminal({ ...firstOrder, status: 'success' })
  }
  return { ...f, store, paid, subscribe: () => f.adapter.service.subscription.createSubscriptionPayment(online) }
}

async function epayFixture() {
  const f = await balanceFixture()
  const tradeNo = 'SUBUSR-plan'
  f.client.createSubscriptionPayment.mockResolvedValue({
    kind: 'form', tradeNo, expiresAt: null,
    form: {
      action: 'https://pay.example.test/submit', allowedOrigin: 'https://pay.example.test', method: 'POST', tradeNo,
      fields: [{ name: 'out_trade_no', value: tradeNo }, { name: 'money', value: '1.00' }],
    },
  })
  expect(await f.adapter.service.subscription.createSubscriptionPayment(online)).toMatchObject(blocked)
  expect(await f.payments.getCurrent()).toMatchObject({ data: {
    tradeNo, stage: 'unconfirmed', acknowledged: false, canReopen: true, expiresAt: null,
    confirmation: { quoted: { amount: 1, currency: 'USD' } }, payable: { amount: 1, currency: 'CNY' },
  } })
  return { ...f, tradeNo }
}

describe('payment confirmation across the final order boundary', () => {
  beforeEach(() => { vi.useFakeTimers({ now: startedAt }) })
  afterEach(() => { vi.useRealTimers() })

  it('keeps the balance untouched while a checkout is still open even if the notice was dismissed', async () => {
    const f = await balanceFixture()
    await f.pay()
    await f.payments.acknowledge(await receipt(f.payments))
    expect(await f.buy()).toMatchObject(blocked)
    expect(f.client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
    expect(await currentStage(f.payments)).toBe('waiting')
    f.closeWindow(firstOrder.tradeNo)
    expect(await f.buy()).toMatchObject({ ok: true })
    f.adapter.dispose()
  })

  it.each([['alipay', 'stripe'], ['stripe', 'alipay']])('checks an unfinished %s order before a %s top-up', async (first, second) => {
    const f = fixture()
    f.info.stripeTopupEnabled = true
    f.info.paymentMethods.push({ name: 'Stripe', type: 'stripe', provider: 'stripe', color: null, icon: '', minTopup: 1 })
    const pay = (paymentMethod: string) => f.adapter.service.topup.createTopupPayment({ amount: 10, paymentMethod })
    expect(await pay(first)).toMatchObject({ ok: true })
    f.closeWindow(firstOrder.tradeNo)
    expect(await pay(second)).toMatchObject(blocked)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    f.adapter.dispose()
  })

  it.each([false, true])('leaves the paid and credited amounts of a Stripe top-up to its own page (discounted: %s)', async discounted => {
    const store = memoryStore()
    const f = fixture(store)
    f.info.stripeTopupEnabled = true
    if (discounted) f.info.discounts['10'] = 0.8
    f.info.paymentMethods.push({ name: 'Stripe', type: 'stripe', provider: 'stripe', color: null, icon: '', minTopup: 1 })
    f.client.createTopupPayment.mockResolvedValueOnce({ kind: 'url', url: 'https://checkout.stripe.com/c/pay/cs', tradeNo: 'order-1', expiresAt: null } as never)
    await f.adapter.service.topup.quoteTopupAmount({ amount: 10 })
    expect(await f.adapter.service.topup.createTopupPayment({ amount: 10, paymentMethod: 'stripe' })).toMatchObject({ ok: true })
    const order = { tradeNo: 'order-1', methodType: 'stripe', payable: null, creditedUsd: null }
    const current = await f.payments.getCurrent()
    expect(current).toMatchObject({ ok: true, data: { ...order, stage: 'waiting' } })
    expect(current.ok && current.data).not.toHaveProperty('bonusUsd')
    const [saved] = await store.read({ siteId: 'xm', userId: 3 })
    expect(saved).toMatchObject(order)
    expect(saved).not.toHaveProperty('bonusUsd')
    f.adapter.dispose()

    const after = fixture(store)
    const restored = await after.payments.getCurrent()
    expect(restored).toMatchObject({ ok: true, data: order })
    expect(restored.ok && restored.data).not.toHaveProperty('bonusUsd')
    after.adapter.dispose()
  })

  it('requires the customer to see a completed order before starting any more price or plan reads', async () => {
    const f = await repeatFixture()
    f.paid()
    await vi.advanceTimersByTimeAsync(0)
    f.client.listSubscriptionPlans.mockClear()
    f.client.getTopupInfo.mockClear()
    for (const start of [f.buy, f.subscribe, f.pay]) expect(await start()).toMatchObject(blocked)
    expect(f.client.listSubscriptionPlans).not.toHaveBeenCalled()
    expect(f.client.getTopupInfo).not.toHaveBeenCalled()
    expect(f.client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
    expect(f.client.createSubscriptionPayment).not.toHaveBeenCalled()
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    expect(await currentStage(f.payments)).toBe('success')
    f.adapter.dispose()
  })

  it.each(['processing', 'review'] as const)('stops either plan purchase when the earlier order changes to %s while checking the plan', async status => {
    for (const type of ['balance', 'online'] as const) {
      const f = await repeatFixture()
      const plans = await f.client.listSubscriptionPlans()
      f.client.listSubscriptionPlans.mockImplementationOnce(async () => {
        f.readStatus.mockResolvedValueOnce(status)
        await f.payments.check(firstOrder)
        return plans
      })
      expect(await (type === 'balance' ? f.buy() : f.subscribe())).toMatchObject(blocked)
      expect(f.client.createSubscriptionPayment).not.toHaveBeenCalled()
      expect(f.client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
      expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: status === 'processing' ? 'crediting' : 'review', acknowledged: false } })
      f.adapter.dispose()
    }
  })

  it.each(['balance', 'memberships', 'storage', 'session'] as const)('does not charge the balance after a receipt during %s', async (point) => {
    const f = await repeatFixture()
    const sent = vi.fn()
    if (point === 'balance') {
      const balance = await f.client.getBalance()
      f.client.getBalance.mockImplementationOnce(async () => { f.paid(); return balance })
    } else if (point === 'memberships') {
      const subscriptions = await f.client.getSubscriptionSelf()
      f.client.getSubscriptionSelf.mockImplementationOnce(async () => { f.paid(); return subscriptions })
    } else if (point === 'storage') {
      const write = f.store.write
      f.store.write = async (owner, orders) => {
        if (orders.some(order => order.methodType === 'balance')) f.paid()
        await write(owner, orders)
      }
    }
    f.client.purchaseSubscriptionWithBalance.mockImplementation(async (_id, beforeWrite) => {
      if (point === 'session') f.paid()
      beforeWrite?.()
      sent()
      return { purchased: true }
    })
    expect(await f.buy()).toMatchObject(blocked)
    expect(sent).not.toHaveBeenCalled()
    if (point !== 'session') expect(f.client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
    expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: 'success', acknowledged: false } })
    await vi.advanceTimersByTimeAsync(0)
    expect(f.store.files.get('xm-3')).toMatchObject([{ ...firstOrder, receipt: 'success', acknowledged: false }])
    await f.payments.acknowledge(await receipt(f.payments))
    expect(f.store.files.get('xm-3')).toEqual([])
    f.adapter.dispose()
  })

  it.each(['plans', 'methods', 'session'] as const)('does not create a subscription order after a receipt during %s', async (point) => {
    const f = await repeatFixture()
    const sent = vi.fn()
    if (point === 'plans') {
      const plans = await f.client.listSubscriptionPlans()
      f.client.listSubscriptionPlans.mockImplementationOnce(async () => { f.paid(); return plans })
    }
    if (point === 'methods') f.client.getTopupInfo.mockImplementationOnce(async () => { f.paid(); return f.info })
    f.client.createSubscriptionPayment.mockImplementation(async (_input, beforeWrite) => {
      if (point === 'session') f.paid()
      beforeWrite?.()
      sent()
      throw new Error('unexpected order')
    })
    expect(await f.subscribe()).toMatchObject(blocked)
    expect(sent).not.toHaveBeenCalled()
    if (point !== 'session') expect(f.client.createSubscriptionPayment).not.toHaveBeenCalled()
    expect(await currentStage(f.payments)).toBe('success')
    f.adapter.dispose()
  })

  it.each(['processing', 'review', 'success'] as const)('rejects a stale acknowledgement after %s', async (status) => {
    const f = await repeatFixture()
    const seen = await receipt(f.payments)
    f.readStatus.mockResolvedValueOnce(status)
    await f.payments.check(firstOrder)
    expect(await f.payments.acknowledge(seen)).toMatchObject(blocked)
    expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: status === 'processing' ? 'crediting' : status, acknowledged: false } })
    expect(await f.buy()).toMatchObject(blocked)
    expect(f.client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
    f.adapter.dispose()
  })

  it('rejects an earlier acknowledgement even if the same stage returns', async () => {
    const f = await repeatFixture()
    f.readStatus.mockResolvedValueOnce('review').mockResolvedValueOnce('processing').mockResolvedValueOnce('review')
    await f.payments.check(firstOrder)
    const seen = await receipt(f.payments)
    await f.payments.check(firstOrder)
    await f.payments.check(firstOrder)
    expect(await f.payments.acknowledge(seen)).toMatchObject(blocked)
    expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: 'review', acknowledged: false } })
    f.adapter.dispose()
  })

  it('removes only the unsent balance attempt when the login changes during connection setup', async () => {
    const store = memoryStore()
    const f = await balanceFixture(store)
    const sent = vi.fn()
    f.client.purchaseSubscriptionWithBalance.mockImplementationOnce(async (_id, beforeWrite) => {
      f.state.userId += 1
      f.state.revision += 1
      f.adapter.onSessionChanged()
      beforeWrite()
      sent()
    })
    expect(await f.buy()).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(sent).not.toHaveBeenCalled()
    expect(await store.read({ siteId: 'xm', userId: 3 })).toEqual([])
    expect(await currentStage(f.payments)).toBeNull()
    f.adapter.dispose()
  })

  it.each(['before', 'during'] as const)('keeps an earlier receipt arriving %s confirmation of a changed price', async (point) => {
    const f = await repeatFixture()
    await f.adapter.service.topup.quoteTopupAmount({ amount: 10 })
    expect(await f.pay()).toMatchObject(blocked)
    const second = { tradeNo: 'order-2', confirm: true as const }
    if (point === 'before') f.paid()
    else f.readStatus.mockImplementationOnce(async () => { f.paid(); return 'pending' })
    expect((await f.payments.reopen(second)).ok).toBe(false)
    expect(f.window.openUrl).toHaveBeenCalledTimes(1)
    expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: 'success', acknowledged: false } })
    await f.payments.acknowledge(await receipt(f.payments))
    expect(await f.payments.getCurrent()).toMatchObject({ data: { tradeNo: second.tradeNo, confirmation: { quoted: { amount: 70, currency: 'CNY' } } } })
    await f.payments.reopen(second)
    expect(f.window.openUrl).toHaveBeenCalledTimes(2)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(2)
    f.adapter.dispose()
  })

  it('does not promise that a checkout without an order number has been saved', async () => {
    const f = fixture()
    await f.adapter.service.topup.quoteTopupAmount({ amount: 10 })
    f.client.createTopupPayment.mockResolvedValueOnce({ kind: 'url', url: 'https://pay.example.test/', tradeNo: null, expiresAt: null } as never)
    expect(await f.pay()).toMatchObject({ ...blocked, error: { ...blocked.error, customerMessage: expect.stringContaining('订单号') } })
    expect(f.window.openUrl).not.toHaveBeenCalled()
    expect(await currentStage(f.payments)).toBeNull()
    f.adapter.dispose()
  })

  it('does not reuse the original approval if the earlier receipt was seen while verifying the new order', async () => {
    const f = await repeatFixture()
    await f.adapter.service.topup.quoteTopupAmount({ amount: 10 })
    expect(await f.pay()).toMatchObject(blocked)
    const second = { tradeNo: 'order-2', confirm: true as const }
    const old = await receipt(f.payments)
    f.readStatus.mockImplementationOnce(async () => {
      f.paid()
      await f.payments.acknowledge(await receipt(f.payments))
      return 'pending'
    })
    expect(await f.payments.reopen(second)).toMatchObject(blocked)
    expect(f.window.openUrl).toHaveBeenCalledTimes(1)
    expect(await f.payments.acknowledge(old)).toMatchObject(blocked)
    expect(await f.payments.getCurrent()).toMatchObject({ data: { tradeNo: second.tradeNo, stage: 'unconfirmed', acknowledged: false } })
    await f.payments.reopen(second)
    expect(f.window.openUrl).toHaveBeenCalledTimes(2)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(2)
    f.adapter.dispose()
  })

  it.each(['processing', 'review', 'success'] as const)('keeps the first %s result through storage and restores the second checkout only on request', async (status) => {
    const f = await repeatFixture()
    const write = f.store.write
    let delivered = false
    f.store.write = async (owner, orders) => {
      if (!delivered && orders.at(-1)?.tradeNo === 'order-2') {
        delivered = true
        f.readStatus.mockResolvedValueOnce(status)
        await f.payments.check(firstOrder)
      }
      await write(owner, orders)
    }
    expect(await f.pay()).toMatchObject(blocked)
    const second = { tradeNo: 'order-2' }
    expect(f.window.openUrl).toHaveBeenCalledTimes(1)
    expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: status === 'processing' ? 'crediting' : status, acknowledged: false } })
    expect(f.store.files.get('xm-3')).toContainEqual(expect.objectContaining(second))
    expect(await f.pay()).toMatchObject(blocked)
    await f.payments.acknowledge(await receipt(f.payments))
    expect(await f.payments.getCurrent()).toMatchObject({ data: { ...second, stage: 'unconfirmed', confirmation: { quoted: null } } })
    expect(await f.payments.reopen(second)).toMatchObject({ data: { ...second, confirmation: { quoted: null } } })
    expect(f.window.openUrl).toHaveBeenCalledTimes(1)
    expect(await f.payments.reopen({ ...second, confirm: true })).toMatchObject({ data: { ...second, stage: 'waiting' } })
    expect(f.window.openUrl).toHaveBeenCalledTimes(2)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(2)
    f.adapter.dispose()
  })

  it('holds a subscription order created while the previous order succeeds', async () => {
    const f = await repeatFixture()
    f.client.createSubscriptionPayment.mockImplementationOnce(async () => {
      f.paid()
      return { kind: 'url', url: 'https://pay.example.test/second', tradeNo: 'order-2', expiresAt: null, payable: { amount: 2, currency: 'USD' } }
    })
    expect(await f.subscribe()).toMatchObject(blocked)
    expect(await currentStage(f.payments)).toBe('success')
    await f.payments.acknowledge(await receipt(f.payments))
    expect(await f.payments.getCurrent()).toMatchObject({ data: {
      tradeNo: 'order-2', confirmation: { quoted: { amount: 1, currency: 'USD' } }, payable: { amount: 2, currency: 'USD' },
    } })
    expect(f.window.openUrl).toHaveBeenCalledTimes(1)
    await f.payments.reopen({ tradeNo: 'order-2', confirm: true })
    expect(f.window.openUrl).toHaveBeenCalledTimes(2)
    expect(f.client.createSubscriptionPayment).toHaveBeenCalledTimes(1)
    f.adapter.dispose()
  })

  it.each(['topup', 'balance'] as const)('allows one %s after dismissing an unexpired epay quote and keeps tracking the original', async mode => {
    const f = await epayFixture()
    const start = mode === 'topup' ? f.pay : f.buy
    expect(await start()).toMatchObject(blocked)
    expect(f.client.createTopupPayment).not.toHaveBeenCalled()
    expect(f.client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
    expect(await f.payments.acknowledge(await receipt(f.payments))).toMatchObject({ ok: true })
    expect(await start()).toMatchObject({ ok: true })
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(mode === 'topup' ? 1 : 0)
    expect(f.client.purchaseSubscriptionWithBalance).toHaveBeenCalledTimes(mode === 'balance' ? 1 : 0)
    expect(f.window.open).not.toHaveBeenCalled()
    expect(f.client.createSubscriptionPayment).toHaveBeenCalledTimes(1)
    const owner = { siteId: 'xm' as const, userId: 3 }
    expect(await f.store.read(owner)).toContainEqual(expect.objectContaining({ tradeNo: f.tradeNo, acknowledged: true }))
    f.readStatus.mockImplementation(async tradeNo => tradeNo === f.tradeNo ? 'success' : 'pending')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.readStatus).toHaveBeenCalledWith(f.tradeNo)
    expect(await f.store.read(owner)).toContainEqual(expect.objectContaining({ tradeNo: f.tradeNo, receipt: 'success', acknowledged: false }))
    expect(await f.payments.getCurrent()).toMatchObject({ data: { tradeNo: f.tradeNo, stage: 'success' } })
    await f.payments.acknowledge(await receipt(f.payments))
    expect(await f.store.read(owner)).not.toContainEqual(expect.objectContaining({ tradeNo: f.tradeNo }))
    if (mode === 'topup') expect(await currentStage(f.payments)).toBe('confirming')
    f.adapter.dispose()
  })

  async function twoDeclinedQuotes(site: 'solov' | 'solov-api' = 'solov') {
    const f = fixture(memoryStore(), site)
    if (site === 'solov-api') {
      Object.assign(f.info, { rechargeFeeRate: 0, creditMultiplier: 1 })
      Object.assign(f.info.paymentMethods[0], { currency: 'CNY' })
      f.client.quoteTopupAmount.mockImplementation(async ({ amount }) => ({ amount, payableAmount: amount }))
    }
    await f.adapter.service.topup.getTopupInfo()
    for (const amount of [10, 20]) {
      await f.adapter.service.topup.quoteTopupAmount({ amount })
      expect(await f.adapter.service.topup.createTopupPayment({ amount, paymentMethod: 'alipay' })).toMatchObject(blocked)
      expect(await f.payments.getCurrent()).toMatchObject({ data: { topupAmount: amount, stage: 'unconfirmed', canReopen: true } })
      await f.payments.acknowledge(await receipt(f.payments))
    }
    return f
  }

  it.each(['solov', 'solov-api'] as const)('checks either unopened %s order by number before a separate confirmation', async site => {
    const f = await twoDeclinedQuotes(site)
    expect(await f.payments.getCurrent()).toMatchObject({ data: { tradeNo: 'order-2', otherConfirmableTradeNos: ['order-1'] } })
    expect(JSON.stringify(f.events)).not.toContain('secret-token')
    expect((await f.payments.reopen({ ...firstOrder, confirm: true })).ok).toBe(false)
    for (const [index, tradeNo] of ['order-1', 'order-2', 'order-1'].entries()) {
      const selected = await f.payments.reopen({ tradeNo })
      expect(f.readStatus).toHaveBeenLastCalledWith(tradeNo)
      expect(selected).toMatchObject({ ok: true, data: {
        tradeNo, topupAmount: tradeNo === 'order-1' ? 10 : 20, stage: 'unconfirmed',
        confirmation: { quoted: { currency: 'CNY' } }, otherConfirmableTradeNos: [tradeNo === 'order-1' ? 'order-2' : 'order-1'],
      } })
      expect(await receipt(f.payments)).toMatchObject({ tradeNo })
      if (index < 2) await f.payments.acknowledge(await receipt(f.payments))
    }
    expect(f.window.openUrl).not.toHaveBeenCalled()
    const results = await Promise.all(Array.from({ length: 12 }, () => f.payments.reopen({ ...firstOrder, confirm: true })))
    expect(results.every(result => result.ok && result.data.tradeNo === firstOrder.tradeNo && result.data.stage === 'waiting')).toBe(true)
    expect(f.readStatus).toHaveBeenCalledTimes(4)
    expect(f.window.openUrl).toHaveBeenCalledTimes(1)
    expect(f.window.openUrl).toHaveBeenCalledWith(expect.any(String), undefined, firstOrder.tradeNo)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(2)
    f.adapter.dispose()
  })

  it.each(['solov', 'solov-api'] as const)('requires a definite pending result at the final %s check and keeps the original quote for retry', async site => {
    const f = await twoDeclinedQuotes(site)
    expect(await f.payments.reopen(firstOrder)).toMatchObject({ data: { ...firstOrder, stage: 'unconfirmed' } })
    const confirm = { ...firstOrder, confirm: true as const }
    f.readStatus.mockResolvedValueOnce('unknown')
    expect(await f.payments.reopen(confirm)).toMatchObject({
      ok: false, error: { code: 'PAYMENT_WINDOW_REJECTED', customerMessage: expect.stringContaining('稍后') },
    })
    expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, confirmation: { quoted: { currency: 'CNY' } }, canReopen: true } })
    expect(f.window.openUrl).not.toHaveBeenCalled()
    expect(await f.payments.reopen(confirm)).toMatchObject({ data: { ...firstOrder, stage: 'waiting' } })
    expect(f.window.openUrl).toHaveBeenCalledExactlyOnceWith(expect.any(String), undefined, firstOrder.tradeNo)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(2)
    f.adapter.dispose()
  })

  it.each(['solov', 'solov-api'] as const)('keeps an opened %s order resumable after inspecting and dismissing an older quote', async site => {
    const f = await twoDeclinedQuotes(site)
    const second = { tradeNo: 'order-2' }
    await f.payments.reopen({ ...second, confirm: true })
    f.closeWindow(second.tradeNo)
    await f.payments.acknowledge(await receipt(f.payments))
    expect(await f.payments.reopen(firstOrder)).toMatchObject({ data: { ...firstOrder, stage: 'unconfirmed' } })
    await f.payments.acknowledge(await receipt(f.payments))
    expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, otherConfirmableTradeNos: [second.tradeNo] } })
    expect((await f.payments.reopen({ ...second, confirm: true })).ok).toBe(false)
    f.readStatus.mockClear()
    expect(await f.payments.reopen(second)).toMatchObject({ data: { ...second, canReopen: true } })
    expect(f.readStatus).toHaveBeenCalledExactlyOnceWith(second.tradeNo)
    expect(f.window.openUrl).toHaveBeenCalledTimes(1)
    expect(await f.payments.reopen({ ...second, confirm: true })).toMatchObject({ data: { ...second, stage: 'waiting' } })
    expect(f.window.openUrl).toHaveBeenCalledTimes(2)
    expect(f.window.openUrl).toHaveBeenLastCalledWith(expect.any(String), undefined, second.tradeNo)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(2)
    f.adapter.dispose()
  })

  it.each(['solov', 'solov-api'] as const)('connects the %s order actions to the real service across two resumptions and an inconclusive check', async site => {
    const f = await twoDeclinedQuotes(site)
    const notify = vi.fn()
    const controller = createPaymentController({
      payments: f.payments, dismissed: new Map(), readBalance: async () => null, notify,
      closePaymentWindow: f.adapter.service.topup.closePaymentWindow, onKept: vi.fn(), onSettled: vi.fn(),
    })
    const disconnect = controller.connect()
    const visible = () => {
      const state = controller.getState()
      if (!state.payment || !state.open) throw new Error('missing payment dialog')
      return state.payment
    }
    try {
      await vi.advanceTimersByTimeAsync(0)
      controller.resume('order-2')
      await vi.advanceTimersByTimeAsync(0)
      await controller.confirm(visible())
      expect(visible().stage).toBe('waiting')
      controller.close(visible())
      await vi.advanceTimersByTimeAsync(0)
      controller.resume('order-1')
      await vi.advanceTimersByTimeAsync(0)
      expect(visible().tradeNo).toBe('order-1')
      f.readStatus.mockResolvedValueOnce('unknown')
      await controller.confirm(visible())
      expect(notify).toHaveBeenCalledWith(expect.stringContaining('稍后'))
      expect(visible().confirmation).toBeDefined()
      controller.close(visible())
      await vi.advanceTimersByTimeAsync(0)
      expect(controller.getState().payment?.otherConfirmableTradeNos).toEqual(['order-2'])
      controller.resume('order-2')
      await vi.advanceTimersByTimeAsync(0)
      expect(visible()).toMatchObject({ tradeNo: 'order-2', stage: 'confirming', canReopen: true })
      expect(f.window.openUrl).toHaveBeenCalledTimes(1)
      await controller.reopen()
      expect(visible()).toMatchObject({ tradeNo: 'order-2', stage: 'waiting' })
      expect(f.window.openUrl).toHaveBeenCalledTimes(2)
      expect(f.client.createTopupPayment).toHaveBeenCalledTimes(2)
    } finally {
      disconnect()
      f.adapter.dispose()
    }
  })

  it('withdraws a quote after checkout has started without losing the quote or opening twice', async () => {
    const f = await twoDeclinedQuotes()
    await f.payments.reopen(firstOrder)
    let finish!: () => void
    f.window.openUrl.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const opening = f.payments.reopen({ ...firstOrder, confirm: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(f.window.openUrl).toHaveBeenCalledTimes(1)
    await f.payments.acknowledge(await receipt(f.payments))
    finish()
    await opening
    expect(f.window.close).toHaveBeenCalledTimes(1)
    expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: 'unconfirmed', acknowledged: true, confirmation: { quoted: { currency: 'CNY' } } } })
    await f.payments.reopen({ ...firstOrder, confirm: true })
    expect(f.window.openUrl).toHaveBeenCalledTimes(2)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(2)
    f.adapter.dispose()
  })

  it.each(['solov', 'solov-api'] as const)('ignores a late window return after closing a %s checkout', async site => {
    const f = await twoDeclinedQuotes(site)
    await f.payments.reopen(firstOrder)
    let finish!: () => void
    f.window.openUrl.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const opening = f.payments.reopen({ ...firstOrder, confirm: true })
    await vi.advanceTimersByTimeAsync(0)
    f.closeWindow(firstOrder.tradeNo)
    finish()
    expect(await opening).toMatchObject({ data: { ...firstOrder, stage: 'confirming' } })
    expect(await currentStage(f.payments)).toBe('confirming')
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(2)
    f.adapter.dispose()
  })

  it.each([['processing', 'review', 'review'], ['review', 'processing', 'crediting']] as const)(
    'replaces the stored %s receipt with %s before an offline restart', async (first, second, stage) => {
      const f = await twoDeclinedQuotes()
      const input = { tradeNo: 'order-2' }
      f.readStatus.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
      await f.payments.check(input)
      await f.payments.check(input)
      await vi.advanceTimersByTimeAsync(0)
      f.adapter.dispose()
      const after = fixture(f.store)
      after.readStatus.mockRejectedValue(new Error('offline'))
      expect(await after.payments.getCurrent()).toMatchObject({ data: { ...input, stage, acknowledged: false } })
      expect(await after.pay()).toMatchObject(blocked)
      after.adapter.dispose()
    },
  )

  it('shows the earlier receipt instead of opening it and leaves the other quote available', async () => {
    const f = await twoDeclinedQuotes()
    f.readStatus.mockResolvedValueOnce('success')
    f.events.length = 0
    expect(await f.payments.reopen(firstOrder)).toMatchObject({ data: { ...firstOrder, stage: 'success', canReopen: false } })
    expect(f.events.map(event => event.payment?.stage)).toEqual(['success'])
    expect(f.window.openUrl).not.toHaveBeenCalled()
    expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: 'success' } })
    await f.payments.acknowledge(await receipt(f.payments))
    expect(await f.payments.getCurrent()).toMatchObject({ data: { tradeNo: 'order-2', acknowledged: true, canReopen: true } })
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(2)
    f.adapter.dispose()
  })

  it.each(['session', 'receipt', 'offline', 'unknown'] as const)('does not switch to a deferred quote after %s during selection', async reason => {
    const f = await twoDeclinedQuotes()
    let finish!: (status: PaymentOrderProgress) => void
    let fail!: (error: Error) => void
    f.readStatus.mockReturnValueOnce(new Promise((resolve, reject) => { finish = resolve; fail = reject }))
    const selecting = f.payments.reopen(firstOrder)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.readStatus).toHaveBeenCalledExactlyOnceWith(firstOrder.tradeNo)
    if (reason === 'session') {
      f.state.userId += 1
      f.state.revision += 1
      f.adapter.onSessionChanged()
    } else if (reason === 'receipt') {
      f.readStatus.mockResolvedValueOnce('success')
      await f.payments.check({ tradeNo: 'order-2' })
    }
    if (reason === 'offline') fail(new Error('offline'))
    else finish(reason === 'unknown' ? 'unknown' : 'pending')
    expect((await selecting).ok).toBe(false)
    expect(await f.payments.getCurrent()).toMatchObject({ data: reason === 'session' ? null : {
      tradeNo: 'order-2', stage: reason === 'receipt' ? 'success' : 'unconfirmed',
    } })
    expect(f.window.openUrl).not.toHaveBeenCalled()
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(2)
    f.adapter.dispose()
  })

  it('restores the quote actually confirmed last without reviving any checkout material', async () => {
    const f = await twoDeclinedQuotes()
    await f.payments.reopen(firstOrder)
    await f.payments.reopen({ ...firstOrder, confirm: true })
    f.adapter.dispose()
    const restarted = fixture(f.store)
    const current = await restarted.payments.getCurrent()
    expect(current).toMatchObject({ data: { ...firstOrder, stage: 'confirming', acknowledged: false, canReopen: false } })
    expect(current.ok && current.data).not.toHaveProperty('otherConfirmableTradeNos')
    expect((await restarted.payments.reopen({ tradeNo: 'order-2' })).ok).toBe(false)
    expect(restarted.window.openUrl).not.toHaveBeenCalled()
    restarted.adapter.dispose()
  })

  it('reserves an explicitly resumed epay order while checking its status', async () => {
    const f = await epayFixture()
    await f.payments.acknowledge(await receipt(f.payments))
    let finish!: (status: PaymentOrderProgress) => void
    f.readStatus.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const opening = f.payments.reopen({ tradeNo: f.tradeNo, confirm: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(await f.buy()).toMatchObject(blocked)
    expect(f.client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
    finish('pending')
    expect(await opening).toMatchObject({ data: { stage: 'waiting', acknowledged: false } })
    expect(f.window.open).toHaveBeenCalledTimes(1)
    expect(await f.buy()).toMatchObject(blocked)
    f.adapter.dispose()
  })

  it('cancels a pending epay confirmation when the customer declines before the lookup returns', async () => {
    const f = await epayFixture()
    const confirm = { tradeNo: f.tradeNo, confirm: true as const }
    let finish!: (status: PaymentOrderProgress) => void
    f.readStatus.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const opening = Array.from({ length: 12 }, () => f.payments.reopen(confirm))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.readStatus).toHaveBeenCalledTimes(1)
    expect(await f.payments.acknowledge(await receipt(f.payments))).toMatchObject({ ok: true })
    finish('pending')
    await Promise.all(opening)
    expect(f.window.open).not.toHaveBeenCalled()
    expect(await f.payments.reopen({ tradeNo: f.tradeNo })).toMatchObject({ data: { stage: 'unconfirmed', acknowledged: true } })
    expect(f.window.open).not.toHaveBeenCalled()
    expect(await f.payments.reopen(confirm)).toMatchObject({ data: { stage: 'waiting' } })
    expect(f.window.open).toHaveBeenCalledTimes(1)
    expect(f.client.createSubscriptionPayment).toHaveBeenCalledTimes(1)
    f.adapter.dispose()
    const restarted = fixture(f.store)
    const current = await restarted.payments.getCurrent()
    expect(current).toMatchObject({ data: { tradeNo: f.tradeNo, stage: 'confirming', acknowledged: false } })
    expect(current.ok && current.data).not.toHaveProperty('confirmation')
    restarted.adapter.dispose()
  })

  it('does not let an older cancelled lookup open a second window after a fresh approval', async () => {
    const f = await epayFixture()
    const confirm = { tradeNo: f.tradeNo, confirm: true as const }
    let finish!: (status: PaymentOrderProgress) => void
    f.readStatus.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const cancelled = f.payments.reopen(confirm)
    await vi.advanceTimersByTimeAsync(0)
    await f.payments.acknowledge(await receipt(f.payments))
    const approved = f.payments.reopen(confirm)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.window.open).toHaveBeenCalledTimes(1)
    finish('pending')
    expect(await approved).toMatchObject({ data: { stage: 'waiting' } })
    await cancelled
    expect(f.window.open).toHaveBeenCalledTimes(1)
    f.adapter.dispose()
  })

  it.each(['solov', 'solov-api'] as const)('restores a never-opened %s order with its quote but no checkout material', async site => {
    const store = memoryStore()
    const before = fixture(store, site)
    if (site === 'solov-api') {
      Object.assign(before.info, { rechargeFeeRate: 0, creditMultiplier: 1 })
      Object.assign(before.info.paymentMethods[0], { currency: 'CNY' })
      before.client.quoteTopupAmount.mockResolvedValue({ amount: 10, payableAmount: 10 })
    }
    await before.adapter.service.topup.getTopupInfo()
    await before.adapter.service.topup.quoteTopupAmount({ amount: 10 })
    expect(await before.pay()).toMatchObject(blocked)
    const confirmation = { quoted: { amount: site === 'solov' ? 70 : 10, currency: 'CNY' } }
    expect(await before.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, confirmation, canReopen: true } })
    expect(before.window.openUrl).not.toHaveBeenCalled()
    before.adapter.dispose()
    expect(JSON.stringify([...store.files])).not.toMatch(/example\.test|secret-token|fields|action/)
    const after = fixture(store, site)
    expect(await after.payments.getCurrent()).toMatchObject({ data: {
      ...firstOrder, stage: 'unconfirmed', confirmation, canReopen: false, acknowledged: false,
    } })
    expect(await after.pay()).toMatchObject(blocked)
    expect(after.client.createTopupPayment).not.toHaveBeenCalled()
    expect((await after.payments.reopen({ ...firstOrder, confirm: true })).ok).toBe(false)
    expect(after.window.openUrl).not.toHaveBeenCalled()
    after.adapter.dispose()
  })

  it.each(['success', 'processing', 'review'] as const)('restores the previous %s notice ahead of the held checkout, even offline', async status => {
    const before = await repeatFixture()
    before.client.createSubscriptionPayment.mockImplementationOnce(async () => {
      before.readStatus.mockResolvedValueOnce(status)
      await before.payments.check(firstOrder)
      return { kind: 'url', url: 'https://pay.example.test/second', tradeNo: 'order-2', expiresAt: null, payable: { amount: 2, currency: 'USD' } }
    })
    expect(await before.subscribe()).toMatchObject(blocked)
    before.adapter.dispose()
    const after = fixture(before.store)
    after.readStatus.mockRejectedValue(new Error('offline'))
    const stage = status === 'processing' ? 'crediting' : status
    expect(await after.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage, acknowledged: false, canReopen: false } })
    expect(await after.pay()).toMatchObject(blocked)
    await after.payments.acknowledge(await receipt(after.payments))
    expect(await after.payments.getCurrent()).toMatchObject({ data: {
      tradeNo: 'order-2', stage: 'unconfirmed', confirmation: { quoted: { amount: 1, currency: 'USD' } }, acknowledged: false, canReopen: false,
    } })
    expect(await after.pay()).toMatchObject(blocked)
    expect(after.client.createTopupPayment).not.toHaveBeenCalled()
    expect(after.window.openUrl).not.toHaveBeenCalled()
    after.adapter.dispose()
    const again = fixture(before.store)
    expect(await again.payments.getCurrent()).toMatchObject({ data: { tradeNo: 'order-2', acknowledged: false } })
    again.adapter.dispose()
  })

  it('blocks a new balance charge when a dismissed epay order settles before submission', async () => {
    const f = await epayFixture()
    const seen = await receipt(f.payments)
    await f.payments.acknowledge(seen)
    const balance = await f.client.getBalance()
    f.client.getBalance.mockImplementationOnce(async () => {
      f.readStatus.mockResolvedValueOnce('success')
      await f.payments.check({ tradeNo: f.tradeNo })
      return balance
    })
    expect(await f.buy()).toMatchObject(blocked)
    expect(await f.payments.getCurrent()).toMatchObject({ data: { tradeNo: f.tradeNo, stage: 'success', acknowledged: false } })
    expect(await f.payments.acknowledge(seen)).toMatchObject(blocked)
    expect(f.client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
    expect(f.window.open).not.toHaveBeenCalled()
    f.adapter.dispose()
  })

  it.each([[71, 'CNY'], [69, 'CNY'], [70, 'USD']] as const)('holds a changed checkout of %s %s without losing or recreating it', async (amount, currency) => {
    const f = fixture()
    await f.adapter.service.topup.getTopupInfo()
    await f.adapter.service.topup.quoteTopupAmount({ amount: 10 })
    f.client.createTopupPayment.mockResolvedValueOnce({ kind: 'url', url: 'https://pay.example.test/?private', ...firstOrder, expiresAt: null, payable: { amount, currency } })
    expect(await f.pay()).toMatchObject(blocked)
    const current = await f.payments.getCurrent()
    expect(current).toMatchObject({ data: {
      ...firstOrder, canReopen: true, confirmation: { quoted: { amount: 70, currency: 'CNY' } }, payable: { amount, currency },
    } })
    expect(JSON.stringify([current, f.events, await f.store.read({ siteId: 'xm', userId: 3 })])).not.toContain('private')
    expect(await f.pay()).toMatchObject(blocked)
    await f.payments.acknowledge(await receipt(f.payments))
    await f.payments.reopen(firstOrder)
    expect(f.window.openUrl).not.toHaveBeenCalled()
    await f.payments.reopen({ ...firstOrder, confirm: true })
    expect(f.window.openUrl).toHaveBeenCalledTimes(1)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    expect(await currentStage(f.payments)).toBe('waiting')
    f.adapter.dispose()
  })
})

describe('billing payments', () => {
  beforeEach(() => { vi.useFakeTimers({ now: startedAt }) })
  afterEach(() => { vi.useRealTimers() })

  it('writes the order down before the payment window opens and never exposes the checkout', async () => {
    const f = fixture()
    f.window.openUrl.mockImplementationOnce(async () => {
      expect(await f.store.read({ siteId: 'xm', userId: 3 })).toMatchObject([{ tradeNo: 'order-1' }])
    })
    expect(await f.pay()).toEqual({ ok: true, data: { opened: true, tradeNo: 'order-1' } })
    const current = await f.payments.getCurrent()
    expect(current).toMatchObject({ ok: true, data: {
      tradeNo: 'order-1', stage: 'waiting', methodName: '支付宝', canReopen: true,
      payable: { amount: 71.5, currency: 'CNY' }, topupAmount: 10, creditedUsd: 10,
    } })
    expect(JSON.stringify([current, f.events, await f.store.read({ siteId: 'xm', userId: 3 })])).not.toContain('secret-token')
    f.adapter.dispose()
  })

  it.each([[11, 20], [10, null]])('promises an arrived amount only when it can be worked out (unknown from %d)', async (creditUnknownFrom, creditedUsd) => {
    const f = fixture()
    Object.assign(f.info, { creditMultiplier: 2, creditUnknownFrom })
    expect(await f.adapter.service.topup.getTopupInfo()).toMatchObject({ ok: true, data: { creditUnknownFrom } })
    await f.pay()
    expect(await f.payments.getCurrent()).toMatchObject({ ok: true, data: { creditedUsd } })
    f.adapter.dispose()
  })

  it('says how much of the arrived amount is a gift, also after a restart', async () => {
    const store = memoryStore()
    const f = fixture(store)
    Object.assign(f.info, { discounts: { 10: 0.8 } })
    await f.pay()
    expect(await f.payments.getCurrent()).toMatchObject({ ok: true, data: { creditedUsd: 10, bonusUsd: 2 } })
    f.adapter.dispose()
    const after = fixture(store)
    expect(await after.payments.getCurrent()).toMatchObject({ ok: true, data: { tradeNo: 'order-1', creditedUsd: 10, bonusUsd: 2 } })
    after.adapter.dispose()
  })

  it('leaves the gift out when there is none or the arrived amount is not known', async () => {
    for (const change of [{}, { creditMultiplier: 2, creditUnknownFrom: 10 }]) {
      const f = fixture()
      Object.assign(f.info, change)
      await f.pay()
      const current = await f.payments.getCurrent()
      expect(current.ok && current.data).not.toHaveProperty('bonusUsd')
      f.adapter.dispose()
    }
  })

  it('refuses a second order while the first has no result, until the customer has seen it', async () => {
    const f = fixture()
    await f.pay()
    f.closeWindow('order-1')
    expect(await currentStage(f.payments)).toBe('confirming')
    expect(await f.pay()).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    await f.payments.acknowledge(await receipt(f.payments))
    expect(await currentStage(f.payments)).toBe('confirming')
    expect(await f.pay()).toMatchObject({ ok: true, data: { tradeNo: 'order-2' } })
    f.adapter.dispose()
  })

  it('places one order for a double click', async () => {
    const f = fixture()
    const results = await Promise.all([f.pay(), f.pay()])
    expect(results.filter(({ ok }) => ok)).toHaveLength(1)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    f.adapter.dispose()
  })

  it('reopens the same order without placing another, and only if it is still unpaid', async () => {
    const f = fixture()
    await f.pay()
    f.closeWindow('order-1')
    expect(await f.payments.reopen({ tradeNo: 'order-1' })).toMatchObject({ ok: true, data: { stage: 'waiting', tradeNo: 'order-1' } })
    expect(f.window.openUrl).toHaveBeenCalledTimes(2)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    f.closeWindow('order-1')
    f.readStatus.mockResolvedValue('success')
    expect(await f.payments.reopen({ tradeNo: 'order-1' })).toMatchObject({ ok: true, data: { stage: 'success', canReopen: false } })
    expect(f.window.openUrl).toHaveBeenCalledTimes(2)
    expect(await f.store.read({ siteId: 'xm', userId: 3 })).toMatchObject([{ ...firstOrder, receipt: 'success', acknowledged: false }])
    await f.payments.acknowledge(await receipt(f.payments))
    expect(await f.store.read({ siteId: 'xm', userId: 3 })).toEqual([])
    f.adapter.dispose()
  })

  it('shares the status check and window open for concurrent reopens without reporting an unconfirmed payment', async () => {
    const f = fixture()
    await f.pay()
    f.closeWindow('order-1')
    const input = { tradeNo: 'order-1' }
    let opened: () => void = () => undefined
    f.window.openUrl.mockReturnValueOnce(new Promise<void>(resolve => { opened = resolve }))
    const requests = [f.payments.reopen(input), f.payments.reopen(input)]
    await vi.advanceTimersByTimeAsync(0)
    expect(f.window.openUrl).toHaveBeenCalledTimes(2)
    requests.push(f.payments.reopen(input))
    opened()
    const results = await Promise.all(requests)
    expect(f.events.map(event => event.payment?.stage)).toEqual(['waiting', 'confirming', 'waiting'])
    for (const result of results) expect(result).toMatchObject({ ok: true, data: { stage: 'waiting', tradeNo: input.tradeNo } })
    expect(f.readStatus).toHaveBeenCalledTimes(1)
    expect(f.window.openUrl).toHaveBeenCalledTimes(2)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    f.adapter.dispose()
  })

  it('preserves the order when another write blocks reopening and lets the customer retry', async () => {
    const f = fixture()
    await f.pay()
    f.closeWindow('order-1')
    const input = { tradeNo: 'order-1' }
    let finish: () => void = () => undefined
    f.client.redeemTopupCode.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ quotaAdded: 1 }) }))
    const redeeming = f.adapter.service.topup.redeemTopupCode({ code: 'example' })
    await vi.advanceTimersByTimeAsync(0)
    expect(await f.payments.reopen(input)).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(await currentStage(f.payments)).toBe('confirming')
    expect(f.window.openUrl).toHaveBeenCalledTimes(1)
    finish()
    expect(await redeeming).toMatchObject({ ok: true })
    expect(await f.payments.reopen(input)).toMatchObject({ ok: true, data: { stage: 'waiting' } })
    f.adapter.dispose()
  })

  it('marks a real reopening failure as unconfirmed and allows another attempt', async () => {
    const f = fixture()
    await f.pay()
    f.closeWindow('order-1')
    const input = { tradeNo: 'order-1' }
    f.window.openUrl.mockRejectedValueOnce(new Error('load failed'))
    expect(await f.payments.reopen(input)).toMatchObject({ ok: false, error: { code: 'PAYMENT_WINDOW_REJECTED' } })
    expect(await currentStage(f.payments)).toBe('unconfirmed')
    expect(await f.payments.reopen(input)).toMatchObject({ ok: true, data: { stage: 'waiting' } })
    f.adapter.dispose()
  })

  it('does not share an in-flight reopen with a new login by the same customer', async () => {
    const f = fixture()
    await f.pay()
    f.closeWindow('order-1')
    const input = { tradeNo: 'order-1' }
    let answer: (status: PaymentOrderProgress) => void = () => undefined
    f.readStatus.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    const first = f.payments.reopen(input)
    await vi.advanceTimersByTimeAsync(0)
    f.state.revision += 1
    f.adapter.onSessionChanged()
    const second = f.payments.reopen(input)
    answer('success')
    expect(await first).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(await second).toMatchObject({ ok: true, data: { stage: 'waiting' } })
    expect(f.window.openUrl).toHaveBeenCalledTimes(2)
    f.adapter.dispose()
  })

  it('does not reopen a superseded order after a late status check', async () => {
    const f = fixture()
    await f.pay()
    f.closeWindow('order-1')
    const input = { tradeNo: 'order-1' }
    await f.payments.acknowledge(await receipt(f.payments))
    let answer: (status: PaymentOrderProgress) => void = () => undefined
    f.readStatus.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    const first = f.payments.reopen(input)
    await vi.advanceTimersByTimeAsync(0)
    expect(await f.pay()).toMatchObject({ ok: true, data: { tradeNo: 'order-2' } })
    answer('pending')
    expect(await first).toMatchObject({ ok: false, error: { code: 'PAYMENT_WINDOW_REJECTED' } })
    expect(await f.payments.getCurrent()).toMatchObject({ ok: true, data: { tradeNo: 'order-2', stage: 'waiting' } })
    expect(f.window.openUrl).toHaveBeenCalledTimes(2)
    f.adapter.dispose()
  })

  it('does not reopen or report failure when the result cannot be read', async () => {
    const f = fixture()
    await f.pay()
    f.closeWindow('order-1', false)
    f.readStatus.mockRejectedValue(new NewApiNetworkError('offline' as never))
    expect(await f.payments.reopen({ tradeNo: 'order-1' })).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } })
    expect(await f.payments.check({ tradeNo: 'order-1' })).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } })
    expect(f.window.openUrl).toHaveBeenCalledTimes(1)
    expect(await currentStage(f.payments)).toBe('unconfirmed')
    f.adapter.dispose()
  })

  it('keeps the order as unconfirmed when the payment page does not open', async () => {
    const f = fixture()
    f.window.openUrl.mockRejectedValueOnce(new Error('load failed'))
    expect(await f.pay()).toMatchObject({ ok: false, error: { code: 'PAYMENT_WINDOW_REJECTED' } })
    expect(await currentStage(f.payments)).toBe('unconfirmed')
    expect(await f.pay()).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    f.adapter.dispose()
  })

  it('asks about the last order after a restart and keeps asking without placing a new one', async () => {
    const store = memoryStore()
    const before = fixture(store)
    await before.pay()
    before.adapter.dispose()

    const after = fixture(store)
    expect(await after.payments.getCurrent()).toMatchObject({ ok: true, data: { tradeNo: 'order-1', stage: 'confirming', canReopen: false } })
    after.readStatus.mockRejectedValueOnce(new Error('offline'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await currentStage(after.payments)).toBe('confirming')
    after.readStatus.mockResolvedValue('success')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await currentStage(after.payments)).toBe('success')
    expect(after.events.at(-1)).toMatchObject({ payment: { stage: 'success' } })
    expect(after.client.createTopupPayment).not.toHaveBeenCalled()
    expect(store.files.get('xm-3')).toMatchObject([{ ...firstOrder, receipt: 'success', acknowledged: false }])
    await after.payments.acknowledge(await receipt(after.payments))
    expect(store.files.get('xm-3')).toEqual([])
    expect(await currentStage(after.payments)).toBeNull()
    after.adapter.dispose()
  })

  it.each(['solov', 'solov-api'] as const)('keeps an unresolved %s checkout through a clock jump, offline restart and late receipt', async site => {
    const store = memoryStore()
    const before = fixture(store, site)
    expect(await before.pay()).toMatchObject({ ok: true })
    before.closeWindow(firstOrder.tradeNo, false)
    before.adapter.dispose()

    vi.setSystemTime(startedAt + 365 * 24 * 60 * 60 * 1_000)
    const after = fixture(store, site)
    try {
      after.readStatus.mockRejectedValue(new Error('offline'))
      expect(await after.pay()).toMatchObject(blocked)
      await vi.advanceTimersByTimeAsync(0)
      expect(after.readStatus).toHaveBeenCalledWith(firstOrder.tradeNo)
      expect(await after.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: 'unconfirmed', acknowledged: false, canReopen: false } })
      expect(after.window.openUrl).not.toHaveBeenCalled()
      vi.setSystemTime(startedAt + 60_000)
      after.readStatus.mockResolvedValue('success')
      after.adapter.onOnline()
      await vi.advanceTimersByTimeAsync(0)
      expect(await after.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: 'success', acknowledged: false } })
      expect(await after.pay()).toMatchObject(blocked)
      expect(after.client.createTopupPayment).not.toHaveBeenCalled()
    } finally {
      after.adapter.dispose()
    }
  })

  it('restores an unread top-up only to its owner and rejects the old dismissal after switching back', async () => {
    const f = fixture(memoryStore(), 'solov-api')
    const signIn = (userId: number) => { f.state.userId = userId; f.state.revision += 1; f.adapter.onSessionChanged() }
    try {
      await f.pay()
      f.closeWindow(firstOrder.tradeNo)
      const confirming = await receipt(f.payments)
      await f.payments.acknowledge(confirming)
      f.adapter.onPaymentTerminal({ ...firstOrder, status: 'success' })
      f.readStatus.mockRejectedValue(new Error('offline'))
      signIn(4)
      expect(await currentStage(f.payments)).toBeNull()
      signIn(3)
      expect(await f.pay()).toMatchObject(blocked)
      expect(f.client.createTopupPayment).toHaveBeenCalledOnce()
      expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: 'success', acknowledged: false } })
      expect(await f.payments.acknowledge(confirming)).toMatchObject(blocked)
      await f.payments.acknowledge(await receipt(f.payments))
      signIn(4)
      signIn(3)
      expect(await currentStage(f.payments)).toBeNull()
      expect(await f.pay()).toMatchObject({ ok: true, data: { tradeNo: 'order-2' } })
    } finally {
      f.adapter.dispose()
    }
  })

  it('waits for an unread top-up being saved when switching straight back to its owner', async () => {
    const store = memoryStore()
    const f = fixture(store)
    try {
      await f.pay()
      f.closeWindow(firstOrder.tradeNo)
      await f.payments.acknowledge(await receipt(f.payments))
      let finish!: () => void
      const saving = new Promise<void>(resolve => { finish = resolve })
      const write = store.write
      store.write = async (owner, orders) => { await saving; await write(owner, orders) }
      f.adapter.onPaymentTerminal({ ...firstOrder, status: 'success' })
      f.state.userId = 4
      f.state.revision += 1
      f.adapter.onSessionChanged()
      f.state.userId = 3
      f.state.revision += 1
      f.adapter.onSessionChanged()
      const retry = f.pay()
      await vi.advanceTimersByTimeAsync(0)
      finish()
      expect(await retry).toMatchObject(blocked)
      expect(f.client.createTopupPayment).toHaveBeenCalledOnce()
      expect(await currentStage(f.payments)).toBe('success')
    } finally {
      f.adapter.dispose()
    }
  })

  it('stops asking after the usual time and says unconfirmed, never failed', async () => {
    const store = memoryStore()
    const before = fixture(store)
    await before.pay()
    before.adapter.dispose()
    const after = fixture(store)
    await after.payments.getCurrent()
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1_000)
    expect(await currentStage(after.payments)).toBe('unconfirmed')
    expect(vi.getTimerCount()).toBe(0)
    after.adapter.dispose()
  })

  it('hides the payment from the next account and drops stale answers', async () => {
    const f = fixture()
    await f.pay()
    f.closeWindow('order-1')
    let answer: (status: PaymentOrderProgress) => void = () => undefined
    f.readStatus.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    const checking = f.payments.check({ tradeNo: 'order-1' })
    await vi.advanceTimersByTimeAsync(0)
    f.state.userId = 4
    f.state.revision += 1
    f.adapter.onSessionChanged()
    answer('success')
    expect(await checking).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(f.events.at(-1)?.payment).toBeNull()
    expect(await currentStage(f.payments)).toBeNull()
    expect(await f.payments.check({ tradeNo: 'order-1' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(await f.store.read({ siteId: 'xm', userId: 3 })).toHaveLength(1)
    f.adapter.dispose()
  })

  it('still lets the customer pay when the record cannot be saved', async () => {
    // 先确认没有旧单，建单后保存才失败。
    const write = vi.fn(async () => { throw new Error('locked') })
    const f = fixture({ read: async () => [], write })
    expect(await f.pay()).toMatchObject({ ok: true })
    expect(write).toHaveBeenCalledOnce()
    f.adapter.onPaymentTerminal({ status: 'success', tradeNo: 'order-1' })
    expect(await currentStage(f.payments)).toBe('success')
    f.adapter.dispose()
  })

  it('blocks a direct checkout when the payment file is locked even before the first read', async () => {
    const f = fixture({ read: async () => { throw new Error('locked') }, write: async () => { throw new Error('locked') } })
    expect(await f.pay()).toMatchObject(blocked)
    expect(f.client.createTopupPayment).not.toHaveBeenCalled()
    expect(f.window.openUrl).not.toHaveBeenCalled()
    f.adapter.dispose()
  })

  it('rejects anything but the current order number', async () => {
    const f = fixture()
    await f.pay()
    for (const input of [null, {}, { tradeNo: 1 }, { tradeNo: 'order-9' }, { tradeNo: 'order-1', extra: true }]) {
      expect(await f.payments.check(input as { tradeNo: string })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
    f.adapter.dispose()
  })
})

describe('billing payments that are not simply unpaid', () => {
  beforeEach(() => { vi.useFakeTimers({ now: startedAt }) })
  afterEach(() => { vi.useRealTimers() })

  it('keeps a historical order whose credit step failed instead of calling it unpaid', async () => {
    const f = fixture(memoryStore(), 'solov-api')
    await f.pay()
    f.readStatus.mockResolvedValue('review')
    // The payment window only knows "failed" here.
    f.state.windowOpen = false
    f.adapter.onPaymentTerminal({ status: 'failed', tradeNo: 'order-1' })
    await vi.advanceTimersByTimeAsync(0)
    expect(await f.payments.getCurrent()).toMatchObject({ ok: true, data: { stage: 'review', canReopen: false } })
    expect(await f.store.read({ siteId: 'api', userId: 3 })).toHaveLength(1)
    expect(await f.pay()).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(vi.getTimerCount()).toBe(0)
    // Support fixes the order: asking again shows it.
    f.readStatus.mockResolvedValue('success')
    expect(await f.payments.check({ tradeNo: 'order-1' })).toMatchObject({ ok: true, data: { stage: 'success' } })
    f.adapter.dispose()
  })

  it('never reopens the payment page for an order the site has already been paid for', async () => {
    const f = fixture(memoryStore(), 'solov-api')
    await f.pay()
    f.closeWindow('order-1')
    for (const [status, stage] of [['processing', 'crediting'], ['review', 'review']] as const) {
      f.readStatus.mockResolvedValue(status)
      expect(await f.payments.reopen({ tradeNo: 'order-1' })).toMatchObject({ ok: true, data: { stage, canReopen: false } })
    }
    expect(f.window.openUrl).toHaveBeenCalledTimes(1)
    f.adapter.dispose()
  })

  it('keeps asking while the site is crediting and never falls back to unconfirmed', async () => {
    const f = fixture(memoryStore(), 'solov-api')
    await f.pay()
    f.closeWindow('order-1')
    f.readStatus.mockResolvedValue('processing')
    await f.payments.check({ tradeNo: 'order-1' })
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1_000)
    expect(await currentStage(f.payments)).toBe('crediting')
    f.readStatus.mockResolvedValue('success')
    await vi.advanceTimersByTimeAsync(5 * 60 * 1_000)
    expect(await currentStage(f.payments)).toBe('success')
    expect(vi.getTimerCount()).toBe(0)
    f.adapter.dispose()
  })

  it.each([['processing', 'crediting'], ['review', 'review']] as const)('does not take a closed dialog as consent once the site says %s', async (status, stage) => {
    const f = fixture(memoryStore(), 'solov-api')
    await f.pay()
    f.closeWindow('order-1')
    await f.payments.acknowledge(await receipt(f.payments))
    f.readStatus.mockResolvedValue(status)
    expect(await f.payments.check({ tradeNo: 'order-1' })).toMatchObject({ ok: true, data: { stage, acknowledged: false } })
    expect((await f.pay()).ok).toBe(false)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    // Only an explicit "pay anyway" gets here.
    await f.payments.acknowledge(await receipt(f.payments))
    expect((await f.pay()).ok).toBe(true)
    f.adapter.dispose()
  })

  it('keeps a credited order visible until the customer acknowledges its result', async () => {
    const f = fixture()
    const first = { tradeNo: 'order-1' }
    await f.pay()
    f.closeWindow(first.tradeNo)
    await f.payments.acknowledge(await receipt(f.payments))
    f.adapter.onPaymentTerminal({ status: 'success', ...first })
    expect(await f.pay()).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(await f.payments.getCurrent()).toMatchObject({ ok: true, data: { ...first, stage: 'success', acknowledged: false } })
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    expect(f.window.openUrl).toHaveBeenCalledTimes(1)
    await f.payments.acknowledge(await receipt(f.payments))
    expect(await f.pay()).toMatchObject({ ok: true, data: { tradeNo: 'order-2' } })
    f.adapter.dispose()
  })

  it.each([['processing', 'review', 'review'], ['review', 'processing', 'crediting']] as const)(
    'asks for fresh consent when %s changes to %s during a top-up',
    async (before, after, stage) => {
      const f = fixture(memoryStore(), 'solov-api')
      const first = { tradeNo: 'order-1' }
      await f.pay()
      f.closeWindow(first.tradeNo)
      f.readStatus.mockResolvedValue(before)
      await f.payments.check(first)
      await f.payments.acknowledge(await receipt(f.payments))
      f.client.getTopupInfo.mockImplementationOnce(async () => {
        f.readStatus.mockResolvedValue(after)
        await f.payments.check(first)
        return f.info
      })
      expect(await f.pay()).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
      expect(await f.payments.getCurrent()).toMatchObject({ ok: true, data: { ...first, stage, acknowledged: false } })
      expect((await f.pay()).ok).toBe(false)
      expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
      await f.payments.acknowledge(await receipt(f.payments))
      expect(await f.pay()).toMatchObject({ ok: true, data: { tradeNo: 'order-2' } })
      f.adapter.dispose()
    },
  )

  it('does not block a new account on an unseen payment result from the previous account', async () => {
    const f = fixture()
    await f.pay()
    f.closeWindow('order-1')
    f.adapter.onPaymentTerminal({ status: 'success', tradeNo: 'order-1' })
    f.state.userId += 1
    f.state.revision += 1
    f.adapter.onSessionChanged()
    expect(await f.pay()).toMatchObject({ ok: true, data: { tradeNo: 'order-2' } })
    expect(await f.payments.getCurrent()).toMatchObject({ ok: true, data: { tradeNo: 'order-2', stage: 'waiting' } })
    f.adapter.dispose()
  })

  it('never resumes the old attempt after the customer dismisses a new success before the final check', async () => {
    const f = fixture()
    const first = { tradeNo: 'order-1' }
    await f.pay()
    f.closeWindow(first.tradeNo)
    await f.payments.acknowledge(await receipt(f.payments))
    f.client.getTopupInfo.mockImplementationOnce(async () => {
      f.adapter.onPaymentTerminal({ status: 'success', ...first })
      await f.payments.acknowledge(await receipt(f.payments))
      return f.info
    })
    expect(await f.pay()).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    expect(await currentStage(f.payments)).toBeNull()
    expect(await f.pay()).toMatchObject({ ok: true, data: { tradeNo: 'order-2' } })
    f.adapter.dispose()
  })

  it('asks a historical site as soon as the window closes and never takes back that the money arrived', async () => {
    const f = fixture(memoryStore(), 'solov-api')
    await f.pay()
    f.readStatus.mockResolvedValue('processing')
    f.closeWindow('order-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(await currentStage(f.payments)).toBe('crediting')
    f.readStatus.mockResolvedValue('pending')
    f.adapter.onPaymentTerminal({ status: 'unconfirmed', tradeNo: 'order-1' })
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1_000)
    expect(await currentStage(f.payments)).toBe('crediting')
    f.adapter.dispose()
  })

  it('keeps following money that was first noticed when the customer went back to the order', async () => {
    const f = fixture(memoryStore(), 'solov-api')
    await f.pay()
    f.closeWindow('order-1')
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1_000)
    expect(await currentStage(f.payments)).toBe('unconfirmed')
    f.readStatus.mockResolvedValue('processing')
    expect(await f.payments.reopen({ tradeNo: 'order-1' })).toMatchObject({ ok: true, data: { stage: 'crediting' } })
    f.readStatus.mockResolvedValue('success')
    await vi.advanceTimersByTimeAsync(5 * 60 * 1_000)
    expect(await currentStage(f.payments)).toBe('success')
    f.adapter.dispose()
  })

  it('asks the site itself when the payment window gives up waiting', async () => {
    const f = fixture(memoryStore(), 'solov-api')
    await f.pay()
    f.closeWindow('order-1')
    f.readStatus.mockResolvedValue('processing')
    f.adapter.onPaymentTerminal({ status: 'unconfirmed', tradeNo: 'order-1' })
    await vi.advanceTimersByTimeAsync(0)
    expect(await currentStage(f.payments)).toBe('crediting')
    f.readStatus.mockResolvedValue('success')
    await vi.advanceTimersByTimeAsync(5 * 60 * 1_000)
    expect(await currentStage(f.payments)).toBe('success')
    f.adapter.dispose()
  })

  it('blocks a second order again after the customer goes back to the first payment page', async () => {
    const f = fixture()
    await f.pay()
    f.closeWindow('order-1')
    await f.payments.acknowledge(await receipt(f.payments))
    expect(await f.payments.reopen({ tradeNo: 'order-1' })).toMatchObject({ ok: true, data: { acknowledged: false } })
    f.closeWindow('order-1')
    expect(await f.pay()).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    f.adapter.dispose()
  })

  it('does not spend the balance on a plan while an online payment has no result', async () => {
    const f = fixture()
    f.client.capabilities = { ...f.client.capabilities, supportsSubscriptionBalancePurchase: true } as typeof f.client.capabilities
    f.client.listSubscriptionPlans.mockResolvedValue([{
      id: 5, title: '套餐一', subtitle: '', priceAmount: 1, currency: 'USD', durationUnit: 'month', durationValue: 1, customSeconds: 0,
      enabled: true, totalAmount: 1, quotaResetPeriod: 'monthly', quotaResetCustomSeconds: 0, allowBalancePay: true, maxPurchasePerUser: 0, upgradeGroup: null,
    }] as never)
    await f.pay()
    f.closeWindow('order-1')
    await f.adapter.service.subscription.listPlans()
    expect(await f.adapter.service.subscription.purchaseWithBalance({ planId: 5 })).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(f.client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
    f.adapter.dispose()
  })

  it('sends a balance purchase once when its answer is lost, until the customer agrees to pay again', async () => {
    const f = await balanceFixture()
    f.client.purchaseSubscriptionWithBalance.mockRejectedValueOnce(new NewApiNetworkError('timeout'))
    expect(await f.buy()).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } })
    const current = await f.payments.getCurrent()
    expect(current).toMatchObject({ ok: true, data: { stage: 'review', methodType: 'balance', planId: 5, canReopen: false, acknowledged: false } })
    expect(await f.buy()).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(await f.pay()).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(f.client.purchaseSubscriptionWithBalance).toHaveBeenCalledTimes(1)
    if (!current.ok || !current.data) throw new Error('missing purchase')
    // 查过、没看到开通，也不能说没扣钱。
    expect(await f.payments.check({ tradeNo: current.data.tradeNo })).toMatchObject({ ok: true, data: { stage: 'review' } })
    await f.payments.acknowledge(await receipt(f.payments))
    expect((await f.buy()).ok).toBe(true)
    expect(f.client.purchaseSubscriptionWithBalance).toHaveBeenCalledTimes(2)
    expect(await currentStage(f.payments)).toBeNull()
    expect(await f.store.read({ siteId: 'xm', userId: 3 })).toEqual([])
    f.adapter.dispose()
  })

  it('still asks first when the same person signed in again before the purchase went unanswered', async () => {
    const f = await balanceFixture()
    let fail: (error: unknown) => void = () => undefined
    f.client.purchaseSubscriptionWithBalance.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    const first = f.buy()
    await vi.advanceTimersByTimeAsync(0)
    f.state.revision += 1
    f.adapter.onSessionChanged()
    await f.adapter.service.subscription.listPlans()
    // 还没回话时也不能再买一次。
    expect((await f.buy()).ok).toBe(false)
    fail(new NewApiNetworkError('timeout'))
    expect((await first).ok).toBe(false)
    expect(await currentStage(f.payments)).toBe('review')
    expect(await f.buy()).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(f.client.purchaseSubscriptionWithBalance).toHaveBeenCalledTimes(1)
    f.adapter.dispose()
  })

  it('never shows an unanswered purchase to whoever signed in meanwhile, and shows it once to its owner', async () => {
    const f = await balanceFixture()
    let fail: (error: unknown) => void = () => undefined
    f.client.purchaseSubscriptionWithBalance.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    const first = f.buy()
    await vi.advanceTimersByTimeAsync(0)
    const signIn = (userId: number) => { f.state.userId = userId; f.state.revision += 1; f.adapter.onSessionChanged() }
    signIn(4)
    fail(new NewApiNetworkError('timeout'))
    await first
    expect(await currentStage(f.payments)).toBeNull()
    signIn(3)
    expect(await currentStage(f.payments)).toBe('review')
    expect(await f.store.read({ siteId: 'xm', userId: 3 })).toHaveLength(1)
    f.adapter.dispose()
  })

  it('finds out that the plan was opened after all', async () => {
    const f = await balanceFixture()
    const row = (id: number, planId: number) => ({ id, planId, status: 'active', source: 'balance', amountTotal: 1, amountUsed: 0, startedAt: '2026-12-26T09:59:00.000Z', endsAt: '2027-01-26T10:00:00.000Z', nextResetAt: null })
    // 一分钟前刚买过同一个套餐，那一条不能当成这次买成了。
    f.client.getSubscriptionSelf.mockResolvedValue({ billingPreference: null, activeSubscriptions: [], allSubscriptions: [row(7, 5)] })
    f.client.purchaseSubscriptionWithBalance.mockRejectedValueOnce(new NewApiNetworkError('timeout'))
    await f.buy()
    const current = await f.payments.getCurrent()
    if (!current.ok || !current.data) throw new Error('missing purchase')
    expect(current.data).not.toHaveProperty('latestSubscriptionId')
    f.client.getSubscriptionSelf.mockResolvedValue({ billingPreference: null, activeSubscriptions: [], allSubscriptions: [row(7, 5), row(8, 6)] })
    expect(await f.payments.check({ tradeNo: current.data.tradeNo })).toMatchObject({ ok: true, data: { stage: 'review' } })
    f.client.getSubscriptionSelf.mockResolvedValue({ billingPreference: null, activeSubscriptions: [], allSubscriptions: [row(7, 5), row(9, 5)] })
    expect(await f.payments.check({ tradeNo: current.data.tradeNo })).toMatchObject({ ok: true, data: { stage: 'success' } })
    expect(await f.store.read({ siteId: 'xm', userId: 3 })).toEqual([])
    f.adapter.dispose()
  })

  it('asks nothing extra after the site clearly refused a balance purchase', async () => {
    const f = await balanceFixture()
    const limit = new Error('已达购买上限')
    noteRequestDiagnostics(limit, { status: 200 })
    for (const refusal of [new BillingRejection('INSUFFICIENT_BALANCE', '余额不足'), limit]) {
      f.client.purchaseSubscriptionWithBalance.mockRejectedValueOnce(refusal)
      expect((await f.buy()).ok).toBe(false)
      expect(await currentStage(f.payments)).toBeNull()
      expect(await f.store.read({ siteId: 'xm', userId: 3 })).toEqual([])
    }
    const broken = new Error('服务出错')
    noteRequestDiagnostics(broken, { status: 502 })
    f.client.purchaseSubscriptionWithBalance.mockRejectedValueOnce(broken)
    await f.buy()
    expect(await currentStage(f.payments)).toBe('review')
    f.adapter.dispose()
  })

  it.each([0, 4])('remembers an unanswered balance purchase across a restart after %i days and never for another account', async days => {
    const store = memoryStore()
    const before = await balanceFixture(store)
    before.client.purchaseSubscriptionWithBalance.mockImplementationOnce(async () => {
      expect(await store.read({ siteId: 'xm', userId: 3 })).toMatchObject([{ methodType: 'balance' }])
      return new Promise(() => undefined)
    })
    void before.buy()
    await vi.advanceTimersByTimeAsync(0)
    before.adapter.dispose()
    vi.setSystemTime(startedAt + days * 24 * 60 * 60 * 1_000)
    const after = await balanceFixture(store)
    expect(await currentStage(after.payments)).toBe('review')
    expect((await after.buy()).ok).toBe(false)
    expect(after.client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
    after.state.userId = 4
    after.state.revision += 1
    after.adapter.onSessionChanged()
    expect(await currentStage(after.payments)).toBeNull()
    await after.adapter.service.subscription.listPlans()
    expect((await after.buy()).ok).toBe(true)
    expect(await store.read({ siteId: 'xm', userId: 3 })).toHaveLength(1)
    after.adapter.dispose()
  })

  it('remembers across a restart that the customer has already seen the order', async () => {
    const store = memoryStore()
    const before = fixture(store)
    await before.pay()
    before.closeWindow('order-1')
    await before.payments.acknowledge(await receipt(before.payments))
    before.adapter.dispose()
    const after = fixture(store)
    after.state.orders = 1
    expect(await after.payments.getCurrent()).toMatchObject({ ok: true, data: { acknowledged: true } })
    expect(await after.pay()).toMatchObject({ ok: true, data: { tradeNo: 'order-2' } })
    after.adapter.dispose()
  })

  it.each(['processing', 'review', 'success'] as const)('shows the oldest unread %s receipt before a later order, even offline', async status => {
    const store = memoryStore()
    const f = fixture(store)
    for (const tradeNo of ['order-1', 'order-2', 'order-3']) {
      await f.pay()
      f.closeWindow(tradeNo)
      await f.payments.acknowledge(await receipt(f.payments))
    }
    f.readStatus.mockImplementation(async tradeNo => tradeNo === 'order-1' ? status : 'pending')
    f.adapter.onOnline()
    await vi.advanceTimersByTimeAsync(0)
    const stage = status === 'processing' ? 'crediting' : status
    expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage, acknowledged: false } })
    expect(await f.pay()).toMatchObject(blocked)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(3)
    f.adapter.dispose()
    const after = fixture(store)
    after.readStatus.mockRejectedValue(new Error('offline'))
    expect(await after.pay()).toMatchObject(blocked)
    expect(await after.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage, acknowledged: false } })
    expect(after.client.createTopupPayment).not.toHaveBeenCalled()
    after.adapter.dispose()
  })

  it('keeps both receipts when two orders settle together, even across a restart', async () => {
    const store = memoryStore()
    const f = fixture(store)
    for (const tradeNo of ['order-1', 'order-2']) {
      await f.pay()
      f.closeWindow(tradeNo)
      await f.payments.acknowledge(await receipt(f.payments))
    }
    f.readStatus.mockResolvedValue('success')
    f.adapter.onOnline()
    await vi.advanceTimersByTimeAsync(0)
    expect(await f.pay()).toMatchObject(blocked)
    f.adapter.dispose()
    const after = fixture(store)
    const seen = new Set<string>()
    for (let i = 0; i < 2; i += 1) {
      const current = await receipt(after.payments)
      expect(current.stage).toBe('success')
      expect(await after.pay()).toMatchObject(blocked)
      seen.add(current.tradeNo)
      await after.payments.acknowledge(current)
    }
    expect(seen).toEqual(new Set(['order-1', 'order-2']))
    expect(await currentStage(after.payments)).toBeNull()
    expect(after.client.createTopupPayment).not.toHaveBeenCalled()
    after.adapter.dispose()
  })

  it('shows a background success after the customer cleared its last failed successor', async () => {
    const f = await repeatFixture()
    await f.pay()
    f.state.windowOpen = false
    f.adapter.onPaymentTerminal({ tradeNo: 'order-2', status: 'failed' })
    await f.payments.acknowledge(await receipt(f.payments))
    f.readStatus.mockResolvedValue('success')
    f.adapter.onOnline()
    await vi.advanceTimersByTimeAsync(0)
    expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: 'success', acknowledged: false } })
    expect(await f.buy()).toMatchObject(blocked)
    expect(f.client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
    f.adapter.dispose()
  })

  it.each(['window', 'service'] as const)('waits for overlapping checks when the %s reports expiry before success', async source => {
    const f = fixture()
    await f.pay()
    f.closeWindow(firstOrder.tradeNo)
    let finish!: (status: PaymentOrderProgress) => void
    f.readStatus.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const checking = f.payments.check(firstOrder)
    await vi.advanceTimersByTimeAsync(0)
    if (source === 'window') f.adapter.onPaymentTerminal({ ...firstOrder, status: 'expired' })
    else {
      f.readStatus.mockResolvedValueOnce('expired')
      await f.payments.check(firstOrder)
    }
    expect(await currentStage(f.payments)).toBe('confirming')
    expect(await f.pay()).toMatchObject(blocked)
    await f.payments.acknowledge(await receipt(f.payments))
    expect(await f.pay()).toMatchObject(blocked)
    finish('success')
    await checking
    expect(await currentStage(f.payments)).toBe('success')
    expect(await f.pay()).toMatchObject(blocked)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    expect(f.events.filter(event => event.payment?.stage === 'success')).toHaveLength(1)
    f.adapter.dispose()
  })

  it.each(['expired', 'success'] as const)('keeps the successful receipt when a closed QR check outlasts an %s reply', async first => {
    const f = fixture()
    await f.pay()
    f.state.checkingQr = true
    f.closeWindow(firstOrder.tradeNo)
    f.readStatus.mockResolvedValueOnce(first)
    await f.payments.check(firstOrder)
    expect(await currentStage(f.payments)).toBe(first === 'success' ? 'success' : 'confirming')
    f.state.checkingQr = false
    f.adapter.onPaymentTerminal({ ...firstOrder, status: first === 'success' ? 'expired' : 'success' })
    expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: 'success', canReopen: false } })
    expect(f.events.filter(event => event.payment?.stage === 'success')).toHaveLength(1)
    expect(f.events.some(event => event.payment?.stage === 'expired')).toBe(false)
    expect(await f.pay()).toMatchObject(blocked)
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    f.adapter.dispose()
  })

  it('keeps asking about an earlier order after a new one is placed', async () => {
    const f = fixture()
    await f.pay()
    f.closeWindow('order-1')
    await f.payments.acknowledge(await receipt(f.payments))
    await f.pay()
    f.readStatus.mockImplementation(async tradeNo => tradeNo === 'order-1' ? 'success' : 'pending')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await f.payments.getCurrent()).toMatchObject({ ok: true, data: { ...firstOrder, stage: 'success' } })
    expect(f.window.close).toHaveBeenCalledTimes(1)
    expect(f.state.windowOpen).toBe(false)
    expect(await f.pay()).toMatchObject(blocked)
    await f.payments.acknowledge(await receipt(f.payments))
    expect(await f.store.read({ siteId: 'xm', userId: 3 })).toMatchObject([{ tradeNo: 'order-2' }])
    expect(await f.payments.getCurrent()).toMatchObject({ ok: true, data: { tradeNo: 'order-2', stage: 'confirming', canReopen: true } })
    expect(f.window.openUrl).toHaveBeenCalledTimes(2)
    expect(f.client.getBalance).toHaveBeenCalled()
    f.adapter.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('asks again when the network returns even after it stopped asking on its own', async () => {
    const store = memoryStore()
    const before = fixture(store)
    await before.pay()
    before.adapter.dispose()
    vi.setSystemTime(startedAt + 60 * 60 * 1_000)
    const after = fixture(store)
    after.readStatus.mockRejectedValue(new Error('offline'))
    await after.payments.getCurrent()
    await vi.advanceTimersByTimeAsync(0)
    expect(await currentStage(after.payments)).toBe('unconfirmed')
    after.readStatus.mockResolvedValue('success')
    after.adapter.onOnline()
    await vi.advanceTimersByTimeAsync(0)
    expect(await currentStage(after.payments)).toBe('success')
    after.adapter.dispose()
  })

  it('takes the amount from the order itself or leaves it blank', () => {
    const form = { action: 'https://pay.example.test/', allowedOrigin: 'https://pay.example.test', method: 'POST' as const, tradeNo: 'a', fields: [{ name: 'money', value: '71.50' }] }
    expect(checkoutPayable(form)).toEqual({ amount: 71.5, currency: 'CNY' })
    expect(checkoutPayable({ kind: 'form', form, tradeNo: 'a', expiresAt: null })).toEqual({ amount: 71.5, currency: 'CNY' })
    expect(checkoutPayable({ ...form, fields: [{ name: 'money', value: '1e9' }] })).toBeNull()
    expect(checkoutPayable({ kind: 'url', url: 'https://pay.example.test/', tradeNo: 'a', expiresAt: null })).toBeNull()
  })

  it('shows a paid but uncredited order as unknown, not as waiting or failed', async () => {
    const f = fixture(memoryStore(), 'solov-api')
    const order = { id: 1, amount: 10, money: 10, tradeNo: 'a', paymentMethod: 'alipay', paymentProvider: 'alipay', createdAt: '2026-12-26T10:00:00.000Z', completedAt: null }
    f.client.listTopupOrders.mockResolvedValue({ page: 1, pageSize: 10, total: 3, orders: [
      { ...order, status: 'pending', settlement: 'processing' }, { ...order, id: 2, status: 'failed', settlement: 'review' }, { ...order, id: 3, status: 'pending' },
    ] })
    const listed = await f.adapter.service.topup.listTopupOrders()
    expect(listed.ok && listed.data.orders.map(({ status }) => status)).toEqual(['unknown', 'unknown', 'pending'])
    f.adapter.dispose()
  })
})

describe('billing payment store', () => {
  const payment: StoredPayment = {
    tradeNo: 'order-1', kind: 'topup', methodType: 'alipay', methodName: '支付宝', payable: null, topupAmount: 10,
    creditedUsd: 10, planId: null, planTitle: null, createdAt: '2026-12-26T10:00:00.000Z', expiresAt: null, acknowledged: false,
  }
  let root = ''
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-payments-')) })
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

  it('keeps accounts apart, removes empty files, and reports damaged ones', async () => {
    const store = createBillingPaymentStore(path.join(root, 'payments'))
    const mine = { siteId: 'xm', userId: 3 } as const
    await store.write(mine, [payment])
    expect(await store.read(mine)).toEqual([payment])
    expect(await store.read({ siteId: 'xm', userId: 4 })).toEqual([])
    expect(await store.read({ siteId: 'api', userId: 3 })).toEqual([])
    await store.write(mine, [])
    expect(fs.readdirSync(path.join(root, 'payments'))).toEqual([])
    const file = path.join(root, 'payments', 'xm-3.json')
    fs.writeFileSync(file, '{')
    await expect(store.read(mine)).rejects.toThrow()
    await expect(store.write(mine, [])).rejects.toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe('{')
    await expect(store.read({ siteId: 'xm', userId: 0 })).rejects.toThrow()
  })

  it.each(['solov', 'solov-api'] as const)('keeps a damaged %s history until the customer reviews orders, even across a restart', async site => {
    const name = site === 'solov' ? 'xm-3.json' : 'api-3.json'
    const original = '{"version":1,"payments":[{"tradeNo":"private-order'
    fs.writeFileSync(path.join(root, name), original)
    const before = fixture(createBillingPaymentStore(root), site)
    try {
      const first = await before.payments.getCurrent()
      expect(first).toMatchObject({ ...blocked, error: { historyReview: expect.any(String), customerMessage: expect.stringContaining('我的订单') } })
      expect(JSON.stringify(first)).not.toContain('private-order')
      expect(await before.pay()).toMatchObject(blocked)
      expect(before.client.createTopupPayment).not.toHaveBeenCalled()
    } finally {
      before.adapter.dispose()
    }
    const f = fixture(createBillingPaymentStore(root), site)
    try {
      expect(await f.pay()).toMatchObject(blocked)
      const current = await f.payments.getCurrent()
      if (current.ok || !('historyReview' in current.error) || typeof current.error.historyReview !== 'string') throw new Error('missing history review')
      const confirmation = { historyReview: current.error.historyReview }
      expect(await f.payments.acknowledge({ historyReview: 'stale' })).toMatchObject({ ok: false })
      expect(await f.pay()).toMatchObject(blocked)
      expect(await f.payments.acknowledge(confirmation)).toEqual({ ok: true, data: { acknowledged: true } })
      expect(await f.payments.acknowledge(confirmation)).toMatchObject({ ok: false })
      expect(f.client.createTopupPayment).not.toHaveBeenCalled()
      expect(await f.pay()).toMatchObject({ ok: true })
      expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
      const backups = fs.readdirSync(root).filter(item => item !== name)
      expect(backups).toHaveLength(1)
      expect(fs.readFileSync(path.join(root, backups[0]), 'utf8')).toBe(original)
    } finally {
      f.adapter.dispose()
    }
  })

  it('keeps following valid orders and reports only the damage category when an entry is unreadable', async () => {
    const logged = vi.fn()
    const file = path.join(root, 'xm-3.json')
    const mine = { siteId: 'xm', userId: 3 } as const
    const store = createBillingPaymentStore(root)
    const f = fixture(store, 'solov', logged)
    const prior = { ...payment, acknowledged: true, createdAt: new Date().toISOString() }
    try {
      await store.write(mine, [prior])
      expect(await f.payments.getCurrent()).toMatchObject({ data: firstOrder })
      const found = { ...prior, tradeNo: 'recoverable' }
      fs.writeFileSync(file, JSON.stringify({ version: 1, payments: [prior, { tradeNo: 'private-order' }, found] }))
      expect(await f.pay()).toMatchObject(blocked)
      expect(f.readStatus.mock.calls).toEqual([['order-1'], ['recoverable']])
      expect(logged.mock.calls.map(([error]) => String(error))).toEqual(['Error: 付款确认记录损坏（entry）'])
      const review = await f.payments.getCurrent()
      if (review.ok || !review.error.historyReview) throw new Error('missing history review')
      f.state.userId = 4
      f.state.revision += 1
      f.adapter.onSessionChanged()
      expect(await f.payments.acknowledge({ historyReview: review.error.historyReview })).toMatchObject({ ok: false })
      expect(await f.payments.getCurrent()).toEqual({ ok: true, data: null })
      f.state.userId = 3
      f.state.revision += 1
      f.adapter.onSessionChanged()
      expect(await f.pay()).toMatchObject(blocked)
      expect(f.client.createTopupPayment).not.toHaveBeenCalled()
      expect(await store.read(mine)).toEqual([prior, found])
    } finally {
      f.adapter.dispose()
    }
  })

  it('offers review on the first visit even when a surviving order was already dismissed', async () => {
    const previous = { ...payment, acknowledged: true, createdAt: new Date().toISOString() }
    fs.writeFileSync(path.join(root, 'xm-3.json'), JSON.stringify({ version: 1, payments: [previous, null] }))
    const f = fixture(createBillingPaymentStore(root))
    const notify = vi.fn()
    const controller = createPaymentController({
      payments: f.payments, dismissed: new Map(), notify, onKept: vi.fn(), onSettled: vi.fn(),
      readBalance: async () => null, closePaymentWindow: async () => undefined,
    })
    const stop = controller.connect()
    try {
      await f.payments.getCurrent()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(f.readStatus).toHaveBeenCalledExactlyOnceWith(payment.tradeNo)
      expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('我的订单'), 'orders')
      expect(f.client.createTopupPayment).not.toHaveBeenCalled()
    } finally {
      stop()
      f.adapter.dispose()
    }
  })

  it('never releases a charge while a review is pending or an archive move is failing', async () => {
    const file = path.join(root, 'xm-3.json')
    fs.writeFileSync(file, '{')
    const f = await balanceFixture(createBillingPaymentStore(root))
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValue(new Error('occupied'))
    try {
      expect(await f.payments.getCurrent()).toMatchObject({ ok: false, error: { retryable: true, customerMessage: expect.stringContaining('重试') } })
      expect(await f.buy()).toMatchObject(blocked)
      expect(fs.readFileSync(file, 'utf8')).toBe('{')
      rename.mockRestore()
      const result = await f.payments.getCurrent()
      if (result.ok || !result.error.historyReview) throw new Error('missing history review')
      const confirmation = { historyReview: result.error.historyReview }
      expect(await f.buy()).toMatchObject(blocked)
      expect(await f.adapter.service.subscription.createSubscriptionPayment(online)).toMatchObject(blocked)
      expect(await f.pay()).toMatchObject(blocked)
      fs.writeFileSync(file, '{"version":2}')
      expect(await f.payments.acknowledge(confirmation)).toMatchObject({ ok: false })
      expect(await f.buy()).toMatchObject(blocked)
      expect(f.client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
      expect(f.client.createSubscriptionPayment).not.toHaveBeenCalled()
      expect(f.client.createTopupPayment).not.toHaveBeenCalled()
    } finally {
      rename.mockRestore()
      f.adapter.dispose()
    }
  })

  it.each(['truncated', 'newer', 'missing method'])('preserves a %s record and still blocks checkout when a receipt is restored', async damage => {
    const file = path.join(root, 'xm-3.json')
    const store = createBillingPaymentStore(root)
    const paid = { ...payment, receipt: 'success' as const }
    const broken = damage === 'truncated' ? '{"version":' : JSON.stringify({
      version: damage === 'newer' ? 2 : 1, payments: [damage === 'newer' ? paid : { ...paid, methodName: undefined }],
    })
    fs.writeFileSync(file, broken)
    const f = fixture(store)
    try {
      const current = await f.payments.getCurrent()
      if (damage === 'newer') {
        expect(current).toMatchObject({ ok: true, data: { ...firstOrder, stage: 'success' } })
      } else {
        expect(current).toMatchObject({ ok: false, error: { retryable: false, historyReview: expect.any(String), customerMessage: expect.stringContaining('我的订单') } })
      }
      expect(await f.pay()).toMatchObject(blocked)
      const archived = fs.readdirSync(root).find(name => name.startsWith('xm-3.json.damaged-'))
      expect(fs.readFileSync(path.join(root, archived!), 'utf8')).toBe(broken)
      fs.writeFileSync(file, JSON.stringify({ version: 1, payments: [paid] }))
      expect(await f.pay()).toMatchObject(blocked)
      expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: 'success' } })
      expect(f.client.createTopupPayment).not.toHaveBeenCalled()
      expect(f.window.openUrl).not.toHaveBeenCalled()
    } finally {
      f.adapter.dispose()
    }
  })

  it('checks the file again if it became unreadable while the recharge page was open', async () => {
    const file = path.join(root, 'xm-3.json')
    const f = fixture(createBillingPaymentStore(root))
    try {
      expect(await f.payments.getCurrent()).toEqual({ ok: true, data: null })
      fs.writeFileSync(file, '{')
      expect(await f.pay()).toMatchObject({ ...blocked, error: { historyReview: expect.any(String), customerMessage: expect.stringContaining('我的订单') } })
      const archived = fs.readdirSync(root).find(name => name.startsWith('xm-3.json.damaged-'))
      expect(fs.readFileSync(path.join(root, archived!), 'utf8')).toBe('{')
      fs.writeFileSync(file, JSON.stringify({ version: 1, payments: [{ ...payment, receipt: 'success' }] }))
      expect(await f.pay()).toMatchObject(blocked)
      expect(await f.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: 'success' } })
      expect(f.client.createTopupPayment).not.toHaveBeenCalled()
    } finally {
      f.adapter.dispose()
    }
  })

  it('reads records written before gifts were kept, and drops a gift that cannot be true instead of the order', async () => {
    const store = createBillingPaymentStore(path.join(root, 'payments'))
    const mine = { siteId: 'xm', userId: 3 } as const
    await store.write(mine, [payment, { ...payment, tradeNo: 'order-2', bonusUsd: 2 }])
    expect(await store.read(mine)).toEqual([payment, { ...payment, tradeNo: 'order-2', bonusUsd: 2 }])
    for (const bonusUsd of [10, 11, 0, -1, '2', null]) {
      await store.write(mine, [{ ...payment, bonusUsd } as StoredPayment])
      expect(await store.read(mine)).toEqual([payment])
    }
    await store.write(mine, [{ ...payment, creditedUsd: null, bonusUsd: 2 }])
    expect(await store.read(mine)).toEqual([{ ...payment, creditedUsd: null }])
  })

  it.each(['restart', 'switch back'])('retries a busy receipt file after %s before allowing another payment', async scenario => {
    const store = createBillingPaymentStore(path.join(root, 'payments'))
    const mine = { siteId: 'xm', userId: 3 } as const
    await store.write(mine, [{ ...payment, receipt: 'success' }])
    const f = fixture(store)
    try {
      if (scenario === 'switch back') {
        f.state.userId = 4
        f.state.revision += 1
        f.adapter.onSessionChanged()
        expect(await f.payments.getCurrent()).toEqual({ ok: true, data: null })
        f.state.userId = 3
        f.state.revision += 1
        f.adapter.onSessionChanged()
      }
      const read = vi.spyOn(store, 'read').mockRejectedValueOnce(new Error('EBUSY: private path'))
      const first = await f.payments.getCurrent()
      const retry = await f.pay()
      expect(f.client.createTopupPayment).not.toHaveBeenCalled()
      expect(first).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED', retryable: true, customerMessage: expect.stringContaining('重试') } })
      expect(JSON.stringify(first)).not.toContain('private path')
      expect(retry).toMatchObject(blocked)
      expect(read).toHaveBeenCalledTimes(2)
      expect(f.events.at(-1)?.payment).toMatchObject({ ...firstOrder, stage: 'success', acknowledged: false })
      expect(await f.pay()).toMatchObject(blocked)
      expect(f.readStatus).not.toHaveBeenCalled()
      expect(f.window.openUrl).not.toHaveBeenCalled()
      expect(await store.read(mine)).toEqual([{ ...payment, receipt: 'success' }])
      expect(await f.payments.acknowledge(await receipt(f.payments))).toMatchObject({ ok: true })
      expect(await store.read(mine)).toEqual([])
      expect(await f.pay()).toMatchObject({ ok: true })
      expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    } finally {
      f.adapter.dispose()
    }
  })

  it('shares a failed read without treating it as an empty payment history or retrying a purchase', async () => {
    const store = memoryStore()
    const read = vi.spyOn(store, 'read').mockRejectedValue(new Error('busy'))
    const f = await balanceFixture(store)
    try {
      const [first, second, order] = await Promise.all([f.payments.getCurrent(), f.payments.getCurrent(), f.pay()])
      expect(first).toMatchObject(blocked)
      expect(second).toEqual(first)
      expect(order).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED', retryable: false } })
      expect(read).toHaveBeenCalledTimes(1)
      expect(await f.adapter.service.subscription.createSubscriptionPayment(online)).toMatchObject(blocked)
      expect(await f.buy()).toMatchObject(blocked)
      expect(f.client.createSubscriptionPayment).not.toHaveBeenCalled()
      expect(f.client.purchaseSubscriptionWithBalance).not.toHaveBeenCalled()
      read.mockRestore()
      expect(await f.payments.getCurrent()).toEqual({ ok: true, data: null })
      expect(f.client.createTopupPayment).not.toHaveBeenCalled()
      expect(await f.pay()).toMatchObject({ ok: true })
      expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    } finally {
      f.adapter.dispose()
    }
  })

  it('does not share an unfinished receipt load with a later login of the same owner', async () => {
    const store = memoryStore()
    store.files.set('xm-3', [{ ...payment, createdAt: new Date().toISOString(), receipt: 'success' }])
    const f = fixture(store)
    try {
      const stale = f.payments.getCurrent()
      f.state.revision += 1
      f.adapter.onSessionChanged()
      const retry = f.pay()
      expect(await stale).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
      expect(await retry).toMatchObject(blocked)
      expect(f.client.createTopupPayment).not.toHaveBeenCalled()
      expect(await currentStage(f.payments)).toBe('success')
    } finally {
      f.adapter.dispose()
    }
  })

  it('keeps an old pending order behind an unread top-up until the server confirms expiry', async () => {
    const directory = path.join(root, 'payments')
    const store = createBillingPaymentStore(directory)
    const mine = { siteId: 'xm', userId: 3 } as const
    const createdAt = new Date(Date.now() - storedPaymentLifetimeMs - 1).toISOString()
    await store.write(mine, [
      { ...payment, createdAt, tradeNo: 'unpaid' },
      { ...payment, createdAt, receipt: 'success' },
    ])
    const after = fixture(createBillingPaymentStore(directory))
    try {
      expect(await after.pay()).toMatchObject(blocked)
      expect(after.client.createTopupPayment).not.toHaveBeenCalled()
      expect(await after.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: 'success', canReopen: false } })
      expect(after.readStatus).not.toHaveBeenCalled()
      await after.payments.acknowledge(await receipt(after.payments))
      expect(await after.pay()).toMatchObject(blocked)
      expect(after.client.createTopupPayment).not.toHaveBeenCalled()
      expect(await after.payments.getCurrent()).toMatchObject({ data: { tradeNo: 'unpaid', stage: 'unconfirmed', canReopen: false } })
      expect(await store.read(mine)).toEqual([{ ...payment, createdAt, tradeNo: 'unpaid' }])
      after.readStatus.mockResolvedValue('expired')
      expect(await after.payments.check({ tradeNo: 'unpaid' })).toMatchObject({ data: { stage: 'expired' } })
      after.state.userId = 4
      after.state.revision += 1
      after.adapter.onSessionChanged()
      expect(await currentStage(after.payments)).toBeNull()
      expect(await store.read(mine)).toEqual([])
    } finally {
      after.adapter.dispose()
    }
  })

  it.each(['solov', 'solov-api'] as const)('still checks dismissed unresolved %s orders after three days and clears only seen successes', async site => {
    const owner = { siteId: site === 'solov' ? 'xm' : 'api', userId: 3 } as const
    const store = createBillingPaymentStore(root)
    const seen = { ...payment, createdAt: new Date(Date.now() - storedPaymentLifetimeMs - 1).toISOString(), acknowledged: true }
    const unresolved: StoredPayment[] = [
      seen,
      { ...seen, tradeNo: 'quote', confirmation: { quoted: null } },
      { ...seen, tradeNo: 'processing', receipt: 'crediting' },
      { ...seen, tradeNo: 'uncertain', receipt: 'review' },
    ]
    await store.write(owner, [{ ...seen, tradeNo: 'settled', receipt: 'success' }, ...unresolved])
    const after = fixture(createBillingPaymentStore(root), site)
    try {
      after.readStatus.mockResolvedValue('unknown')
      expect(await after.payments.getCurrent()).toMatchObject({ data: { tradeNo: 'uncertain', stage: 'review', acknowledged: true, canReopen: false } })
      expect(after.readStatus.mock.calls).toEqual(unresolved.map(order => [order.tradeNo]))
      after.readStatus.mockResolvedValue('success')
      expect(await after.payments.check({ tradeNo: 'uncertain' })).toMatchObject({ data: { stage: 'success', acknowledged: false } })
      expect(await after.pay()).toMatchObject(blocked)
      expect(after.client.createTopupPayment).not.toHaveBeenCalled()
      expect(await store.read(owner)).toEqual([...unresolved.slice(0, -1), { ...seen, tradeNo: 'uncertain', receipt: 'success', acknowledged: false }])
    } finally {
      after.adapter.dispose()
    }
  })

  it('retains the unopened checkout and the earlier receipt in the account file without saving the form', async () => {
    const store = createBillingPaymentStore(path.join(root, 'payments'))
    const mine = { siteId: 'xm', userId: 3 } as const
    const before = await balanceFixture(store)
    await before.pay()
    before.closeWindow(firstOrder.tradeNo)
    await before.payments.acknowledge(await receipt(before.payments))
    const tradeNo = 'SUBUSR-held'
    before.client.createSubscriptionPayment.mockImplementationOnce(async () => {
      before.adapter.onPaymentTerminal({ ...firstOrder, status: 'success' })
      return {
        kind: 'form', tradeNo, expiresAt: null,
        form: {
          action: 'https://pay.example.test/submit', allowedOrigin: 'https://pay.example.test', method: 'POST', tradeNo,
          fields: [{ name: 'out_trade_no', value: tradeNo }, { name: 'money', value: '1.00' }],
        },
      }
    })
    expect(await before.adapter.service.subscription.createSubscriptionPayment(online)).toMatchObject(blocked)
    before.adapter.dispose()
    expect(await store.read(mine)).toMatchObject([
      { ...firstOrder, receipt: 'success' }, { tradeNo, confirmation: { quoted: { amount: 1, currency: 'USD' } } },
    ])
    expect(fs.readFileSync(path.join(root, 'payments', 'xm-3.json'), 'utf8')).not.toMatch(/example\.test|fields|action|out_trade_no/)
    const after = fixture(store)
    expect(await after.payments.getCurrent()).toMatchObject({ data: { ...firstOrder, stage: 'success' } })
    await after.payments.acknowledge(await receipt(after.payments))
    expect(await store.read(mine)).toMatchObject([{ tradeNo, acknowledged: false }])
    expect(await after.payments.getCurrent()).toMatchObject({ data: { tradeNo, stage: 'unconfirmed', canReopen: false } })
    after.adapter.dispose()
  })

  it('reads back only known fields', () => {
    const quoted = { amount: 9, currency: 'CNY' }
    expect(parseStoredPayment({ ...payment, confirmation: { quoted: { ...quoted, url: 'ignored' }, form: 'ignored' } }))
      .toEqual({ ...payment, confirmation: { quoted } })
    expect(parseStoredPayment({ ...payment, receipt: 'review' })).toEqual({ ...payment, receipt: 'review' })
    expect(parseStoredPayment({ ...payment, receipt: 'other' })).toEqual(payment)
    expect(parseStoredPayment({ ...payment, url: 'https://pay.example.test' })).toEqual(payment)
    const { acknowledged: _acknowledged, ...earlier } = payment
    expect(parseStoredPayment(earlier)).toEqual(payment)
    expect(parseStoredPayment({ ...payment, kind: 'other' })).toBeNull()
    expect(parseStoredPayment({ ...payment, createdAt: 'yesterday' })).toBeNull()
    expect(parseStoredPayment({ ...payment, payable: { amount: -1, currency: 'CNY' } })).toBeNull()
  })
})
