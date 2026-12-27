import { describe, expect, it, vi } from 'vitest'
import type { TopupOrder } from '../../../../core/billing-contract'
import { uiErr, uiOk } from '../../../../core/common'
import type { InvoiceOrder } from '../../../../core/invoice-contract'
import type { PaymentDomainEvent, PaymentSnapshot } from '../../../../core/payment-contract'
import { buildInvoiceOverview, sampleProfiles } from '../../../fixtures/billing'
import { createInvoiceDraft } from '../../../pages/settings/invoices/invoice-draft'
import { createProfileDraft } from '../../../pages/settings/invoices/profile-draft'
import { defaultUsageFilter } from '../../../pages/settings/usage/usage-view'
import { defineSettingsPage, findSettingsPage, readySettingsPages } from '../define'
import { buildProfileInput, rebaseInvoiceDraft } from './InvoicesTab'
import { resolveCreditedUsd, resolveMethodLabel, resolvePlanEndDay, toOrderRecord, toPaymentRecord, withholdRefundedOrders } from './mapping'
import { createOperationIds, isOutcomeUnknown } from './operation-ids'
import { findOlderOrders, readAllOrders, toOrderRecords } from './orders-source'
import { createPaymentController } from './payment-controller'
import { buildUsageQuery } from './usage-query'

const order: TopupOrder = { id: 9, amount: 20, paidAmount: 18, tradeNo: 'USR9', paymentMethod: 'alipay', paymentProvider: 'epay', createdAt: '2026-12-20T03:00:00Z', completedAt: null, status: 'pending' }
const payment: PaymentSnapshot = {
  tradeNo: 'USR9', kind: 'topup', stage: 'confirming', methodType: 'alipay', methodName: '支付宝', payable: { amount: 18, currency: 'CNY' }, topupAmount: 20, creditedUsd: 20,
  planId: null, planTitle: null, createdAt: '2026-12-20T03:00:00Z', expiresAt: null, canReopen: true, acknowledged: false,
}

function controllerFixture(first: PaymentSnapshot | null = null) {
  let current = first
  const listeners = new Set<(event: PaymentDomainEvent) => void>()
  function push(next: PaymentSnapshot | null) {
    current = next
    for (const listener of listeners) listener({ type: 'payment-changed', sessionRevision: 1, payment: next })
  }
  const payments = {
    getCurrent: vi.fn(async () => uiOk(current)),
    check: vi.fn(async () => uiOk(current ?? payment)),
    reopen: vi.fn(async () => uiOk(current ?? payment)),
    acknowledge: vi.fn(async () => {
      push(current && !['success', 'failed', 'expired'].includes(current.stage) ? { ...current, acknowledged: true } : null)
      return uiOk({ acknowledged: true as const })
    }),
    subscribe: (listener: (event: PaymentDomainEvent) => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const notify = vi.fn()
  const onSettled = vi.fn()
  const controller = createPaymentController({ payments, readBalance: async () => 32.5, closePaymentWindow: async () => undefined, dismissed: new Set(), notify, onKept: vi.fn(), onSettled })
  const stop = controller.connect()
  const placed = vi.fn(async () => {
    push({ ...payment, tradeNo: 'USR10', stage: 'waiting' })
    return uiOk({ opened: true as const, tradeNo: 'USR10' })
  })
  return { controller, payments, push, placed, notify, onSettled, stop, listeners }
}
const flush = () => new Promise((resolve) => { setTimeout(resolve, 0) })

describe('order mapping', () => {
  it('only lets the tracked order continue', () => {
    expect(toOrderRecord(order, 'xm', [], 'USR9').canContinue).toBe(true)
    expect(toOrderRecord(order, 'xm', [], 'USR8').canContinue).toBe(false)
    expect(toOrderRecord({ ...order, tradeNo: '' }, 'xm', [], null).canContinue).toBe(false)
    expect(toOrderRecord({ ...order, status: 'unknown' }, 'api', [], 'USR9')).toMatchObject({ canContinue: false, status: 'unknown' })
  })

  it('leaves an amount blank when nobody said which currency it is', () => {
    expect(toOrderRecord(order, 'xm', [], null)).toMatchObject({ amount: 18, currency: 'CNY' })
    expect(toOrderRecord({ ...order, paymentMethod: 'stripe', paymentProvider: 'stripe' }, 'xm', [], null).amount).toBeNull()
    expect(toPaymentRecord({ ...payment, payable: { amount: 18, currency: 'EUR' } }, { newBalance: null, plan: null, today: '2026-12-20' }).payable).toBeNull()
    expect(toPaymentRecord({ ...payment, payable: { amount: 10, currency: 'usd' } }, { newBalance: null, plan: null, today: '2026-12-20' })).toMatchObject({ payable: 10, payableCurrency: 'USD' })
  })

  it('matches an invoice by trade number first', () => {
    const invoiceOrder: InvoiceOrder = { orderRef: 'o', kind: 'topup', state: 'available', planTitle: null, amountMinor: 1800, occurredAt: order.createdAt, tradeNo: 'USR9', topupOrderId: null }
    expect(toOrderRecord({ ...order, status: 'success' }, 'xm', [invoiceOrder], null).invoice).toBe('available')
    expect(toOrderRecord({ ...order, tradeNo: 'USR7', status: 'success' }, 'xm', [invoiceOrder], null).invoice).toBe('none')
  })

  it('reads every page, drops repeats, and passes on a failure', async () => {
    const listTopupOrders = vi.fn(async ({ page = 1 }: { page?: number } = {}) => uiOk({ page, pageSize: 100, total: 150, orders: [{ ...order, id: page }, order] }))
    const billing = { topup: { listTopupOrders } } as unknown as Parameters<typeof readAllOrders>[0]
    const result = await readAllOrders(billing)
    expect(listTopupOrders).toHaveBeenCalledTimes(2)
    expect(result.ok && result.data.orders.map(({ id }) => id).sort()).toEqual([1, 2, 9])
    expect(result.ok && result.data.partial).toBe(false)
    const failing = { topup: { listTopupOrders: async () => uiErr('NETWORK_ERROR', '连不上') } } as unknown as typeof billing
    expect((await readAllOrders(failing)).ok).toBe(false)
    expect(toOrderRecords([{ ...order, createdAt: 'later' }], 'xm', null)).toEqual([])
  })

  it.each(['refunding', 'partially-refunded', 'refunded'] as const)('never offers to pay or invoice a %s order', (status) => {
    const invoiceOrder: InvoiceOrder = { orderRef: 'o', kind: 'topup', state: 'available', planTitle: null, amountMinor: 1800, occurredAt: order.createdAt, tradeNo: 'USR9', topupOrderId: null }
    const record = toOrderRecord({ ...order, status }, 'api', [invoiceOrder], 'USR9')
    expect(record).toMatchObject({ status, canContinue: false, invoice: 'none' })
    expect(toOrderRecord({ ...order, status }, 'api', [{ ...invoiceOrder, state: 'issued' }], null).invoice).toBe('issued')
  })

  it('withholds refunded orders on the invoice page even when the invoice service still offers them', () => {
    const invoiceOrder: InvoiceOrder = { orderRef: 'o', kind: 'topup', state: 'available', planTitle: null, amountMinor: 1800, occurredAt: order.createdAt, tradeNo: 'USR9', topupOrderId: null }
    const overview = { orders: [invoiceOrder, { ...invoiceOrder, orderRef: 'p', tradeNo: 'USR1' }] } as unknown as Parameters<typeof withholdRefundedOrders>[0]
    const states = (status: TopupOrder['status']) => withholdRefundedOrders(overview, [{ ...order, status }]).orders.map(({ state }) => state)
    for (const status of ['refunding', 'partially-refunded', 'refunded'] as const) expect(states(status)).toEqual(['unavailable', 'available'])
    expect(states('success')).toEqual(['available', 'available'])
    const issued = { ...overview, orders: [{ ...invoiceOrder, state: 'issued' as const }] }
    expect(withholdRefundedOrders(issued, [{ ...order, status: 'refunded' }])).toBe(issued)
  })

  it('takes the order kind from the account service before guessing from the number', () => {
    expect(toOrderRecord({ ...order, kind: 'subscription' }, 'api', [], null).kind).toBe('subscription')
    expect(toOrderRecord({ ...order, kind: 'balance', tradeNo: 'SUBUSR9' }, 'xm', [], null).kind).toBe('topup')
    expect(toOrderRecord({ ...order, tradeNo: 'SUBUSR9' }, 'api', [], null).kind).toBe('topup')
  })

  it('keeps only the order that was asked for', async () => {
    const listTopupOrders = vi.fn(async () => uiOk({ page: 1, pageSize: 20, total: 2, orders: [order, { ...order, id: 1, tradeNo: 'USR1' }] }))
    const result = await findOlderOrders({ topup: { listTopupOrders } } as unknown as Parameters<typeof findOlderOrders>[0], 'usr1')
    expect(result.ok && result.data.map(({ id }) => id)).toEqual([1])
    expect(listTopupOrders).toHaveBeenCalledWith({ page: 1, pageSize: 20, keyword: 'usr1' })
  })

  it('says so when there are more orders than it reads', async () => {
    const listTopupOrders = async ({ page = 1 }: { page?: number } = {}) => uiOk({ page, pageSize: 100, total: 2001, orders: [{ ...order, id: page }] })
    expect(await readAllOrders({ topup: { listTopupOrders } } as unknown as Parameters<typeof readAllOrders>[0])).toMatchObject({ ok: true, data: { partial: true } })
  })

  it('works out names, credits and end days without guessing', () => {
    expect(resolveMethodLabel('wxpay', 'wxpay')).toBe('微信支付')
    expect(resolveMethodLabel('alipay', '星星支付')).toBe('星星支付')
    expect(resolveCreditedUsd(10, {})).toBe(10)
    expect(resolveCreditedUsd(10, { creditMultiplier: 0.143 })).toBe(1.43)
    expect(resolveCreditedUsd(49, { creditMultiplier: 2, creditUnknownFrom: 50 })).toBe(98)
    expect(resolveCreditedUsd(50, { creditMultiplier: 2, creditUnknownFrom: 50 })).toBeNull()
    expect(resolvePlanEndDay({ durationUnit: 'custom', durationValue: 0, customSeconds: 0 }, new Date())).toBeNull()
  })
})

describe('payment controller', () => {
  it('shows the unfinished order instead of placing another', async () => {
    const f = controllerFixture()
    f.payments.getCurrent.mockResolvedValue(uiOk(payment))
    await f.controller.place(f.placed)
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, placing: false, payment: { tradeNo: 'USR9' } })
    f.stop()
  })

  it('keeps a reported success when an older check answers late', async () => {
    const f = controllerFixture({ ...payment, stage: 'unconfirmed' })
    await flush()
    let answer: (result: ReturnType<typeof uiOk<PaymentSnapshot>>) => void = () => undefined
    f.payments.check.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const checking = f.controller.checkAgain()
    f.push({ ...payment, stage: 'success' })
    answer(uiOk({ ...payment, stage: 'unconfirmed' }))
    await checking
    expect(f.controller.getState()).toMatchObject({ busy: false, open: true, payment: { stage: 'success' } })
    f.stop()
  })

  it('does not place another order when the last one succeeds during the check', async () => {
    const f = controllerFixture({ ...payment, stage: 'unconfirmed' })
    await flush()
    f.controller.close()
    await flush()
    f.payments.check.mockImplementationOnce(async () => {
      f.push({ ...payment, stage: 'success' })
      return uiOk({ ...payment, stage: 'unconfirmed' as const, acknowledged: true })
    })
    await f.controller.place(f.placed)
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: { stage: 'success' } })
    f.stop()
  })

  it('places one order for repeated clicks and one more only after the customer closed the first', async () => {
    const f = controllerFixture()
    await Promise.all([f.controller.place(f.placed), f.controller.place(f.placed)])
    expect(f.placed).toHaveBeenCalledTimes(1)
    f.controller.close()
    await flush()
    expect(f.payments.acknowledge).toHaveBeenCalledWith({ tradeNo: 'USR10' })
    expect(f.controller.getState().open).toBe(false)
    await f.controller.place(f.placed)
    expect(f.placed).toHaveBeenCalledTimes(2)
    f.stop()
  })

  it.each(['crediting', 'review'] as const)('asks before another order when the last one is %s, every time', async (stage) => {
    const f = controllerFixture({ ...payment, stage })
    await flush()
    f.controller.close()
    await flush()
    // Closing the dialog is not consent to pay again.
    expect(f.payments.acknowledge).not.toHaveBeenCalled()
    const refused = f.controller.place(f.placed)
    await flush()
    expect(f.controller.getState().payTwice?.tradeNo).toBe('USR9')
    f.controller.answerPayTwice(false)
    await refused
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ payTwice: null, placing: false })

    const first = f.controller.clearPrevious()
    await flush()
    f.controller.answerPayTwice(true)
    expect(await first).toBe(true)
    expect(f.payments.acknowledge).toHaveBeenCalledTimes(1)
    const second = f.controller.clearPrevious()
    await flush()
    expect(f.controller.getState().payTwice?.tradeNo).toBe('USR9')
    f.stop()
    expect(await second).toBe(false)
  })

  it('asks the site once more before another order, and shows the money that just arrived instead', async () => {
    const f = controllerFixture({ ...payment, acknowledged: true })
    await flush()
    f.payments.check.mockResolvedValue(uiOk({ ...payment, acknowledged: true, stage: 'success' }))
    await f.controller.place(f.placed)
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: { stage: 'success' } })
    f.stop()
  })

  it('stops asking when the last order gets its result meanwhile', async () => {
    const f = controllerFixture({ ...payment, stage: 'crediting' })
    await flush()
    f.controller.close()
    const asked = f.controller.place(f.placed)
    await flush()
    f.push({ ...payment, stage: 'success' })
    await asked
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payTwice: null })
    f.stop()
  })

  it('brings back a closed payment only when the money arrived', async () => {
    const f = controllerFixture({ ...payment, acknowledged: true })
    await flush()
    expect(f.controller.getState().open).toBe(false)
    f.push({ ...payment, acknowledged: true, stage: 'success' })
    await flush()
    expect(f.controller.getState()).toMatchObject({ open: true, newBalance: 32.5 })
    f.stop()

    const quiet = controllerFixture({ ...payment, acknowledged: true })
    await flush()
    quiet.push({ ...payment, acknowledged: true, stage: 'expired' })
    await flush()
    expect(quiet.controller.getState()).toMatchObject({ open: false, payment: null })
    expect(quiet.onSettled).toHaveBeenCalledTimes(1)
    quiet.stop()
  })

  it('drops the payment when the account changes and stops listening when it is closed', async () => {
    const f = controllerFixture(payment)
    await flush()
    expect(f.controller.getState().open).toBe(true)
    f.push(null)
    expect(f.controller.getState()).toMatchObject({ open: false, payment: null })
    f.stop()
    expect(f.listeners.size).toBe(0)
  })
})

describe('invoice details', () => {
  const overview = buildInvoiceOverview()

  it('keeps the same operation id until the server gives a clear answer', () => {
    let next = 0
    const ids = createOperationIds(() => `id-${next += 1}`)
    expect(ids.idFor({ a: 1 })).toBe(ids.idFor({ a: 1 }))
    expect(ids.idFor({ a: 2 })).not.toBe(ids.idFor({ a: 1 }))
    ids.settle({ a: 1 })
    expect(ids.idFor({ a: 1 })).toBe('id-3')
    expect(isOutcomeUnknown('RESULT_UNKNOWN')).toBe(true)
    expect(isOutcomeUnknown('CONFLICT')).toBe(false)
  })

  it('does not store business details in a personal title', () => {
    const draft = { ...createProfileDraft('demo@example.com', sampleProfiles[0]), kind: 'personal' as const }
    const input = buildProfileInput(draft, sampleProfiles[0] ?? null)
    expect(input).toMatchObject({ profileId: sampleProfiles[0]?.id, expectedRevision: sampleProfiles[0]?.revision })
    expect(input).not.toHaveProperty('taxId')
    expect(buildProfileInput(createProfileDraft('demo@example.com'), null)).toMatchObject({ email: 'demo@example.com' })
  })

  it('drops orders that can no longer be invoiced and keeps what was typed', () => {
    const draft = { ...createInvoiceDraft(overview), email: 'typed@example.com' }
    const [gone] = draft.selectedRefs
    const latest = { ...overview, profiles: [], orders: overview.orders.map((item) => item.orderRef === gone ? { ...item, state: 'held' as const } : item) }
    const rebased = rebaseInvoiceDraft(draft, latest)
    expect(rebased.selectedRefs).not.toContain(gone)
    expect(rebased).toMatchObject({ email: 'typed@example.com', profileId: null, type: 'ordinary' })
  })
})

describe('settings pages', () => {
  it('asks only for the usage filters that are set and sends refunds as an outcome', () => {
    const span = { from: '2026-12-01', to: '2026-12-02' }
    expect(buildUsageQuery(defaultUsageFilter, span)).toEqual({ span, page: defaultUsageFilter.page, pageSize: defaultUsageFilter.pageSize })
    const refunded = buildUsageQuery({ ...defaultUsageFilter, billing: 'refunded', search: ' a ' }, span)
    expect(refunded).toMatchObject({ outcome: 'refunded', search: 'a' })
    expect(refunded).not.toHaveProperty('billing')
  })

  it('offers a page only when everything it needs is connected', () => {
    const page = defineSettingsPage({ section: 'usage', requires: ['usage'], Page: () => null })
    expect(readySettingsPages([page], ['payments'])).toEqual([])
    expect(readySettingsPages([page], ['usage'])).toEqual([page])
    expect(findSettingsPage([page], 'usage')).toBe(page)
    expect(findSettingsPage([page], 'orders')).toBeUndefined()
  })
})
