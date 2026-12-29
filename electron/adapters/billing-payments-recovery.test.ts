import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PaymentDomainService, PaymentSnapshot } from '../../xingmang/core/payment-contract'
import { createPaymentController } from '../../xingmang/panels/host/settings/billing/payment-controller'
import { createAccountWorkGate } from '../account-work-gate'
import type { PaymentOrderProgress } from '../new-api-client'
import { createBillingAdapter } from './billing'
import { createBillingPaymentStore, type BillingPaymentStore, type StoredPayment } from './billing-payment-store'

const first = { tradeNo: 'order-1' }
const second = { tradeNo: 'order-2' }
const blocked = { ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } }
const disposers: Array<() => void> = []

function history(): BillingPaymentStore {
  const files = new Map<number, StoredPayment[]>()
  return {
    async read({ userId }) { return structuredClone(files.get(userId) ?? []) },
    async write({ userId }, orders) { files.set(userId, structuredClone([...orders])) },
  }
}

function checkout(site: 'solov' | 'solov-api', store = history()) {
  let number = 0
  let open = false
  const session = { userId: 3, revision: 8 }
  const create = vi.fn(async () => ({
    kind: 'url', url: 'https://pay.example.test/', tradeNo: 'order-' + ++number, expiresAt: null, payable: { amount: 70, currency: 'CNY' },
  }))
  const client = {
    capabilities: { supportsBilling: true },
    getActiveSiteId: () => site,
    getSessionState: () => ({ authenticated: true, account: { userId: session.userId } }),
    getSessionRevision: () => session.revision,
    getTopupInfo: async () => ({
      onlineTopupEnabled: true, minTopup: 1, discounts: {},
      paymentMethods: [{ name: '支付宝', type: 'alipay', provider: 'epay', minTopup: 1 }],
    }),
    getBalance: async () => ({ quota: 1, usedQuota: 0, quotaPerUnit: 1, quotaDisplayType: 'USD', displayAmount: 1 }),
    createTopupPayment: create,
  }
  const assertReady = () => undefined
  const openUrl = vi.fn(async () => { open = true })
  const readStatus = vi.fn(async (_tradeNo: string): Promise<PaymentOrderProgress> => 'pending')
  const adapter = createBillingAdapter({
    client: client as unknown as Parameters<typeof createBillingAdapter>[0]['client'],
    assertReady, accountWork: createAccountWorkGate({ assertReady, revision: client.getSessionRevision }),
    paymentWindow: { open: vi.fn(), openUrl, close: () => { open = false }, isOpen: () => open },
    payments: { store, readStatus },
  })
  disposers.push(adapter.dispose)
  if (!adapter.paymentService) throw new Error('payments unavailable')
  const payments: PaymentDomainService = adapter.paymentService
  const pay = (amount = 10) => adapter.service.topup.createTopupPayment({ amount, paymentMethod: 'alipay' })
  async function current() {
    const reply = await payments.getCurrent()
    if (!reply.ok || !reply.data) throw new Error('missing payment')
    return reply.data
  }
  async function dismiss() {
    const { tradeNo, stage, statusRevision } = await current()
    expect(await payments.acknowledge({ tradeNo, stage, statusRevision })).toMatchObject({ ok: true })
    await vi.advanceTimersByTimeAsync(0)
  }
  async function defer(count: number) {
    for (let i = 1; i <= count; i += 1) {
      expect(await pay(i * 10)).toMatchObject({ ok: true })
      open = false
      adapter.onPaymentTerminal({ status: 'closed', tradeNo: 'order-' + i, confirming: true })
      await dismiss()
    }
  }
  async function connect() {
    const controller = createPaymentController({
      payments, dismissed: new Map(), readBalance: async () => null, notify: vi.fn(), onKept: vi.fn(),
      closePaymentWindow: adapter.service.topup.closePaymentWindow, onSettled: vi.fn(),
    })
    disposers.push(controller.connect())
    await vi.advanceTimersByTimeAsync(0)
    return controller
  }
  function switchTo(userId: number) {
    open = false
    session.userId = userId
    session.revision += 1
    adapter.onSessionChanged()
  }
  return { adapter, payments, store, create, openUrl, readStatus, pay, current, dismiss, defer, connect, switchTo }
}

beforeEach(() => { vi.useFakeTimers({ now: Date.parse('2026-12-26T10:00:00Z') }) })
afterEach(() => {
  for (const stop of disposers.splice(0).reverse()) stop()
  vi.useRealTimers()
})

describe.each(['solov', 'solov-api'] as const)('recovering %s orders', site => {
  const owner = { siteId: site === 'solov' ? 'xm' : 'api', userId: 3 } as const

  it('withdraws the expired button without closing the other order or blaming form input', async () => {
    const f = checkout(site)
    await f.defer(2)
    const controller = await f.connect()
    expect(controller.getState().payment?.otherConfirmableTradeNos).toEqual([first.tradeNo])
    f.readStatus.mockImplementation(async id => id === first.tradeNo ? 'expired' : 'pending')
    f.adapter.onOnline()
    await vi.advanceTimersByTimeAsync(0)
    expect(controller.getState().payment).toMatchObject({ ...second, canReopen: true })
    expect(controller.getState().payment?.otherConfirmableTradeNos).toBeUndefined()
    expect(await f.payments.reopen(first)).toMatchObject({ ...blocked, error: { customerMessage: expect.stringContaining('已变化') } })
    expect(f.openUrl).toHaveBeenCalledTimes(2)
  })

  it('recovers the reopened first order before another checkout on restart', async () => {
    const f = checkout(site)
    await f.defer(2)
    expect(await f.payments.reopen(first)).toMatchObject({ data: { ...first, stage: 'confirming' } })
    expect(await f.payments.reopen(first)).toMatchObject({ data: { ...first, stage: 'waiting' } })
    f.adapter.dispose()
    const after = checkout(site, f.store)
    expect(await after.current()).toMatchObject({ ...first, stage: 'confirming', acknowledged: false, canReopen: false })
    expect(await after.pay()).toMatchObject(blocked)
    expect(after.create).not.toHaveBeenCalled()
    await after.dismiss()
    expect(await after.pay()).toMatchObject({ ok: true })
  })

  it('returns to the unconfirmed third order after both receipts across restart', async () => {
    const f = checkout(site)
    await f.defer(2)
    expect(await f.pay(30)).toMatchObject({ ok: true })
    const notices: string[] = []
    f.payments.subscribe(({ payment }) => { if (payment?.stage === 'success') notices.push(payment.tradeNo) })
    f.readStatus.mockResolvedValue('success')
    f.adapter.onOnline()
    await vi.advanceTimersByTimeAsync(0)
    f.adapter.dispose()
    const after = checkout(site, f.store)
    const receipts = new Set<string>()
    for (let i = 0; i < 2; i += 1) {
      const payment = await after.current()
      expect(payment.stage).toBe('success')
      receipts.add(payment.tradeNo)
      await after.dismiss()
    }
    expect(receipts).toEqual(new Set([first.tradeNo, second.tradeNo]))
    expect(await after.current()).toMatchObject({ tradeNo: 'order-3', stage: 'confirming', acknowledged: false })
    expect(await after.pay(30)).toMatchObject(blocked)
    expect(after.create).not.toHaveBeenCalled()
    expect(notices).toHaveLength(1)
  })

  it('restores the reopened order only for its owner after switching away and back', async () => {
    const f = checkout(site)
    await f.defer(2)
    await f.payments.reopen(first)
    expect(await f.payments.reopen(first)).toMatchObject({ data: { ...first, stage: 'waiting' } })
    f.switchTo(4)
    expect(await f.payments.getCurrent()).toEqual({ ok: true, data: null })
    f.switchTo(3)
    expect(await f.current()).toMatchObject({ ...first, stage: 'confirming', acknowledged: false, canReopen: false })
    expect(await f.pay()).toMatchObject(blocked)
    expect(f.create).toHaveBeenCalledTimes(2)
  })

  it.each(['expired', 'success'] as const)('keeps one receipt when %s returns first during selection', async earlier => {
    const f = checkout(site)
    await f.defer(2)
    const received: PaymentSnapshot[] = []
    f.payments.subscribe(({ payment }) => { if (payment?.stage === 'success') received.push(payment) })
    let select!: (status: PaymentOrderProgress) => void
    f.readStatus.mockReturnValueOnce(new Promise(resolve => { select = resolve }))
    const choosing = f.payments.reopen(first)
    await vi.advanceTimersByTimeAsync(0)
    f.readStatus.mockImplementation(async id => id === first.tradeNo ? earlier : 'pending')
    f.adapter.onOnline()
    await vi.advanceTimersByTimeAsync(0)
    const attempted = await f.pay(30)
    select(earlier === 'expired' ? 'success' : 'expired')
    const result = await choosing
    await vi.advanceTimersByTimeAsync(0)
    expect(attempted).toMatchObject(blocked)
    expect(result).toMatchObject({ ok: true, data: { ...first, stage: 'success' } })
    expect(await f.current()).toMatchObject({ ...first, stage: 'success', acknowledged: false })
    expect(received).toHaveLength(1)
    expect(await f.store.read(owner)).toContainEqual(expect.objectContaining({ ...first, receipt: 'success' }))
    expect(f.create).toHaveBeenCalledTimes(2)
    await f.dismiss()
    expect(await f.current()).toMatchObject(second)
  })

  it('cancels a normal reopen if the customer closes the dialog while checking', async () => {
    const f = checkout(site)
    await f.defer(1)
    const controller = await f.connect()
    let finish!: (status: PaymentOrderProgress) => void
    f.readStatus.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    controller.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(controller.getState()).toMatchObject({ open: true, busy: true })
    controller.close()
    await vi.advanceTimersByTimeAsync(0)
    finish('pending')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.openUrl).toHaveBeenCalledTimes(1)
    expect(controller.getState()).toMatchObject({ open: false, busy: false })
    controller.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.openUrl).toHaveBeenCalledTimes(2)
    expect(f.create).toHaveBeenCalledTimes(1)
  })

  it('merges an unread receipt for an already tracked order without discharging it during history review', async () => {
    const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xm-order-recovery-'))
    disposers.push(() => fs.rmSync(directory, { recursive: true, force: true }))
    const f = checkout(site, createBillingPaymentStore(directory))
    const prior: StoredPayment = {
      ...first, kind: 'topup', methodType: 'alipay', methodName: '支付宝', payable: null, topupAmount: 10,
      creditedUsd: 10, planId: null, planTitle: null, createdAt: new Date().toISOString(), expiresAt: null, acknowledged: true,
    }
    await f.store.write(owner, [prior])
    f.readStatus.mockResolvedValue('unknown')
    expect(await f.current()).toMatchObject({ ...first, acknowledged: true })
    const other = createBillingPaymentStore(directory)
    await other.write(owner, [{ ...prior, acknowledged: false, receipt: 'success' }])
    const file = path.join(directory, owner.siteId + '-3.json')
    fs.truncateSync(file, fs.statSync(file).size - 2)
    expect(await f.pay()).toMatchObject(blocked)
    expect(await f.current()).toMatchObject({ ...first, stage: 'success', acknowledged: false, canReopen: false })
    await f.dismiss()
    const review = await f.payments.getCurrent()
    if (review.ok || !review.error.historyReview) throw new Error('missing history review')
    expect(await f.pay()).toMatchObject(blocked)
    expect(f.create).not.toHaveBeenCalled()
    expect(await f.payments.acknowledge({ historyReview: review.error.historyReview })).toMatchObject({ ok: true })
    expect(await f.payments.getCurrent()).toEqual({ ok: true, data: null })
  })
})
