import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PaymentDomainEvent, PaymentDomainService } from '../../xingmang/core/payment-contract'
import { createAccountWorkGate } from '../account-work-gate'
import { NewApiNetworkError, type NewApiSubscriptionSelf, type NewApiTopupInfo, type NewApiTopupOrderStatus } from '../new-api-client'
import { createBillingAdapter } from './billing'
import { createBillingPaymentStore, parseStoredPayment, type BillingPaymentStore, type StoredPayment } from './billing-payment-store'

const startedAt = Date.parse('2026-12-26T10:00:00.000Z')

function memoryStore(): BillingPaymentStore & { files: Map<string, StoredPayment[]> } {
  const files = new Map<string, StoredPayment[]>()
  return {
    files,
    read: async ({ siteId, userId }) => structuredClone(files.get(`${siteId}-${userId}`) ?? []),
    write: async ({ siteId, userId }, payments) => { files.set(`${siteId}-${userId}`, structuredClone([...payments])) },
  }
}

function fixture(store: BillingPaymentStore = memoryStore()) {
  const state = { userId: 3, revision: 8, windowOpen: false, orders: 0 }
  const info: NewApiTopupInfo = {
    onlineTopupEnabled: true, stripeTopupEnabled: false, creemTopupEnabled: false, waffoPancakeTopupEnabled: false,
    redemptionEnabled: true, paymentComplianceConfirmed: true, paymentComplianceTermsVersion: null,
    minTopup: 1, amountOptions: [10], discounts: {}, topupLink: '',
    paymentMethods: [{ name: '支付宝', type: 'alipay', provider: 'epay', color: null, icon: '', minTopup: 1 }],
  } as unknown as NewApiTopupInfo
  const client = {
    capabilities: { supportsBilling: true, supportsSubscriptions: true, supportsSubscriptionPayment: true },
    getActiveSiteId: () => 'solov' as const,
    getSessionState: () => ({ authenticated: true, account: { userId: state.userId } }),
    getSessionRevision: () => state.revision,
    getBalance: vi.fn(async () => ({ quota: 1, usedQuota: 0, quotaPerUnit: 1, quotaDisplayType: 'USD', usdExchangeRate: 7, displayAmount: 1 })),
    getTopupInfo: vi.fn(async () => info),
    quoteTopupAmount: vi.fn(async ({ amount }: { amount: number }) => ({ amount, payableAmount: amount * 7 })),
    createTopupPayment: vi.fn(async () => ({ kind: 'url' as const, url: 'https://pay.example.test/?secret-token', tradeNo: `order-${state.orders += 1}`, expiresAt: null })),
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
  }
  const readStatus = vi.fn(async (_tradeNo: string): Promise<NewApiTopupOrderStatus> => 'pending')
  const assertReady = () => undefined
  const adapter = createBillingAdapter({
    client: client as unknown as Parameters<typeof createBillingAdapter>[0]['client'],
    assertReady, accountWork: createAccountWorkGate({ assertReady, revision: client.getSessionRevision }),
    paymentWindow: window, payments: { store, readStatus },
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
  return { state, client, window, readStatus, adapter, payments, events, closeWindow, pay, store }
}

async function currentStage(payments: PaymentDomainService) {
  const result = await payments.getCurrent()
  return result.ok ? result.data?.stage ?? null : result.error.code
}

describe('billing payments', () => {
  beforeEach(() => { vi.useFakeTimers({ now: startedAt }) })
  afterEach(() => { vi.useRealTimers() })

  it('writes the order down before the payment window opens and never exposes the checkout', async () => {
    const f = fixture()
    await f.adapter.service.topup.quoteTopupAmount({ amount: 10 })
    f.window.openUrl.mockImplementationOnce(async () => {
      expect(await f.store.read({ siteId: 'xm', userId: 3 })).toMatchObject([{ tradeNo: 'order-1' }])
    })
    expect(await f.pay()).toEqual({ ok: true, data: { opened: true, tradeNo: 'order-1' } })
    const current = await f.payments.getCurrent()
    expect(current).toMatchObject({ ok: true, data: {
      tradeNo: 'order-1', stage: 'waiting', methodName: '支付宝', canReopen: true,
      payable: { amount: 70, currency: 'CNY' }, topupAmount: 10, creditedUsd: 10,
    } })
    expect(JSON.stringify([current, f.events, await f.store.read({ siteId: 'xm', userId: 3 })])).not.toContain('secret-token')
    f.adapter.dispose()
  })

  it('refuses a second order while the first has no result, until the customer has seen it', async () => {
    const f = fixture()
    await f.pay()
    f.closeWindow('order-1')
    expect(await currentStage(f.payments)).toBe('confirming')
    expect(await f.pay()).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(f.client.createTopupPayment).toHaveBeenCalledTimes(1)
    await f.payments.acknowledge({ tradeNo: 'order-1' })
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
    expect(await f.store.read({ siteId: 'xm', userId: 3 })).toEqual([])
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
    expect(store.files.get('xm-3')).toEqual([])
    await after.payments.acknowledge({ tradeNo: 'order-1' })
    expect(await currentStage(after.payments)).toBeNull()
    after.adapter.dispose()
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
    let answer: (status: NewApiTopupOrderStatus) => void = () => undefined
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
    const f = fixture({ read: async () => { throw new Error('locked') }, write: async () => { throw new Error('locked') } })
    expect(await f.pay()).toMatchObject({ ok: true })
    f.adapter.onPaymentTerminal({ status: 'success', tradeNo: 'order-1' })
    expect(await currentStage(f.payments)).toBe('success')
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

describe('billing payment store', () => {
  const payment: StoredPayment = {
    tradeNo: 'order-1', kind: 'topup', methodType: 'alipay', methodName: '支付宝', payable: null, topupAmount: 10,
    creditedUsd: 10, planId: null, planTitle: null, createdAt: '2026-12-26T10:00:00.000Z', expiresAt: null,
  }
  let root = ''
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-payments-')) })
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

  it('keeps accounts apart, removes empty files, and ignores damaged ones', async () => {
    const store = createBillingPaymentStore(path.join(root, 'payments'))
    const mine = { siteId: 'xm', userId: 3 } as const
    await store.write(mine, [payment])
    expect(await store.read(mine)).toEqual([payment])
    expect(await store.read({ siteId: 'xm', userId: 4 })).toEqual([])
    expect(await store.read({ siteId: 'api', userId: 3 })).toEqual([])
    fs.writeFileSync(path.join(root, 'payments', 'xm-3.json'), '{')
    expect(await store.read(mine)).toEqual([])
    await store.write(mine, [])
    expect(fs.readdirSync(path.join(root, 'payments'))).toEqual([])
    await expect(store.read({ siteId: 'xm', userId: 0 })).rejects.toThrow()
  })

  it('reads back only known fields', () => {
    expect(parseStoredPayment({ ...payment, url: 'https://pay.example.test' })).toEqual(payment)
    expect(parseStoredPayment({ ...payment, kind: 'other' })).toBeNull()
    expect(parseStoredPayment({ ...payment, createdAt: 'yesterday' })).toBeNull()
    expect(parseStoredPayment({ ...payment, payable: { amount: -1, currency: 'CNY' } })).toBeNull()
  })
})
