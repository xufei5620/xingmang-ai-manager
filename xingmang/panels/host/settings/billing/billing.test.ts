import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { TopupOrder } from '../../../../core/billing-contract'
import { uiErr, uiOk } from '../../../../core/common'
import { createMockBillingService } from '../../../../core/mocks/billing-mock'
import type { InvoiceOrder } from '../../../../core/invoice-contract'
import type { PaymentDomainEvent, PaymentSnapshot } from '../../../../core/payment-contract'
import type { UsageRecordsQuery, UsageRequest } from '../../../../core/usage-contract'
import { buildInvoiceOverview, listUsageEntries, sampleProfiles } from '../../../fixtures/billing'
import { createInvoiceDraft } from '../../../pages/settings/invoices/invoice-draft'
import { createProfileDraft } from '../../../pages/settings/invoices/profile-draft'
import { OrdersPage, type OrdersData } from '../../../pages/settings/orders/OrdersPage'
import { defaultOrdersFilter, summarizeOrders } from '../../../pages/settings/orders/orders-view'
import { defaultUsageFilter } from '../../../pages/settings/usage/usage-view'
import { createLatestRequest } from '../../latest-request'
import { defineSettingsPage, findSettingsPage, readySettingsPages } from '../define'
import { buildProfileInput, rebaseInvoiceDraft } from './InvoicesTab'
import { resolveCreditedUsd, resolveMethodLabel, resolvePlanEndDay, toOrderRecord, toPaymentRecord, toTopupMethods, toTopupQuote, withholdRefundedOrders } from './mapping'
import { createOperationIds, isOutcomeUnknown } from './operation-ids'
import { findOlderOrders, readAllOrders, toOrderRecords } from './orders-source'
import { balancePurchasesFor, createPaymentController, type PaymentControllerOptions } from './payment-controller'
import { buildUsageQuery, findRecentRequestPage } from './usage-query'

describe('recharge offer', () => {
  // 与经典界面 recharge.test.ts、topup-tier.test.ts 同一组样本，两边都不能从报价反推赠送。
  it.each([
    [20, undefined, 20, null],
    [20, 1.1, 22, 2],
    [15, 1 / 3, 5, null],
    [15, 1.1, 16.5, 1.5],
    [100, 1.2, 120, 20],
    [100, 0.14, 14, null],
    [10, 1, 10, null],
    [0, 1.2, null, null],
  ] as const)('matches the classic credit and gift for %s at multiplier %s', (amount, creditMultiplier, credited, bonus) => {
    expect(toTopupQuote(amount, { discounts: {}, creditMultiplier })).toMatchObject({ credited, bonus })
  })

  it('uses the exact tier discount, never the difference between the price and credit', () => {
    expect(toTopupQuote(110, { discounts: { 110: 100 / 110 } }, 100)).toEqual({ status: 'ready', payable: 100, credited: 110, bonus: 10 })
    expect(toTopupQuote(240, { discounts: { 240: 200 / 240 } }, 'failed')).toEqual({ status: 'failed', credited: 240, bonus: 40 })
    const offer = { discounts: { 20: 0.8, 25: 0.915 } }
    expect(toTopupQuote(20, offer, 13)).toEqual({ status: 'ready', payable: 13, credited: 20, bonus: 4 })
    expect(toTopupQuote(25, offer)).toEqual({ status: 'loading', credited: 25, bonus: 2.12 })
    expect(toTopupQuote(21, offer, 12).bonus).toBeNull()
    for (const ratio of [0, 1, 2, -0.5, NaN, Infinity, 0.9999]) {
      expect(toTopupQuote(100, { discounts: { 100: ratio } }).bonus).toBeNull()
    }
  })

  it('uses the multiplier instead of a discount, including while the quote is pending or failed', () => {
    const offer = { creditMultiplier: 1.15, discounts: { 12: 0.5 } }
    expect(toTopupQuote(12, offer)).toEqual({ status: 'loading', credited: 13.8, bonus: 1.8 })
    expect(toTopupQuote(12, offer, 'failed')).toEqual({ status: 'failed', credited: 13.8, bonus: 1.8 })
    expect(toTopupQuote(10, { ...offer, creditMultiplier: 0.143 }, 12)).toEqual({ status: 'ready', payable: 12, credited: 1.43, bonus: null })
  })

  it('never projects a credit or a gift for an uncertain tier, even with a price', () => {
    const offer = { discounts: {}, creditMultiplier: 1.2, creditUnknownFrom: 20 }
    expect(toTopupQuote(19, offer).credited).toBe(22.8)
    expect(toTopupQuote(20, offer, 20)).toEqual({ status: 'ready', payable: 20, credited: null, bonus: null })
    expect(toTopupQuote(1, { ...offer, creditUnknownFrom: 0 }).credited).toBeNull()
  })
})

const order: TopupOrder = { id: 9, amount: 20, paidAmount: 18, tradeNo: 'USR9', paymentMethod: 'alipay', paymentProvider: 'epay', createdAt: '2026-12-20T03:00:00Z', completedAt: null, status: 'pending' }
const payment: PaymentSnapshot = {
  tradeNo: 'USR9', kind: 'topup', stage: 'confirming', statusRevision: 1, methodType: 'alipay', methodName: '支付宝', payable: { amount: 18, currency: 'CNY' }, topupAmount: 20, creditedUsd: 20,
  planId: null, planTitle: null, createdAt: '2026-12-20T03:00:00Z', expiresAt: null, canReopen: true, acknowledged: false,
}

type PaymentRead = ReturnType<PaymentControllerOptions['payments']['getCurrent']>

function controllerFixture(first: PaymentSnapshot | null = null, initialRead?: PaymentRead, dismissed: PaymentControllerOptions['dismissed'] = new Map()) {
  let current = first
  const listeners = new Set<(event: PaymentDomainEvent) => void>()
  function push(next: PaymentSnapshot | null, sessionRevision = 1) {
    current = next
    for (const listener of listeners) listener({ type: 'payment-changed', sessionRevision, payment: next })
  }
  const payments = {
    getCurrent: vi.fn(async (): PaymentRead => uiOk(current)),
    check: vi.fn(async () => uiOk(current ?? payment)),
    reopen: vi.fn(async (): ReturnType<PaymentControllerOptions['payments']['reopen']> => uiOk(current ?? payment)),
    acknowledge: vi.fn(async (): ReturnType<PaymentControllerOptions['payments']['acknowledge']> => {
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
  const onKept = vi.fn()
  if (initialRead) payments.getCurrent.mockImplementationOnce(() => initialRead)
  const controller = createPaymentController({ payments, readBalance: async () => 32.5, closePaymentWindow: async () => undefined, dismissed, notify, onKept, onSettled })
  const stop = controller.connect()
  const placed = vi.fn(async () => {
    push({ ...payment, tradeNo: 'USR10', stage: 'waiting' })
    return uiOk({ opened: true as const, tradeNo: 'USR10' })
  })
  return { controller, payments, push, placed, notify, onKept, onSettled, stop, listeners }
}
const flush = () => new Promise((resolve) => { setTimeout(resolve, 0) })

describe('recharge methods', () => {
  const method = (type: string, displayName: string, provider: string, minTopup: number) => ({ type, displayName, provider, minTopup })
  const info = {
    paymentMethods: [method('stripe', 'Stripe', 'stripe', 10), method('alipay', '支付宝', 'epay', 1), method('creem', 'Creem', 'creem', 1), method('wxpay', 'wxpay', 'epay', 1)],
  } as unknown as Parameters<typeof toTopupMethods>[0]

  it('lists the method priced on its own page last, under a name customers can read', () => {
    expect(toTopupMethods(info, 'xm').map(({ id, label, pricedOnPage }) => [id, label, pricedOnPage])).toEqual([
      ['alipay', '支付宝', undefined], ['wxpay', '微信支付', undefined], ['stripe', '国际支付', true],
    ])
  })

  it('leaves it out for the other account service and before the service is known', () => {
    for (const siteId of ['api', null] as const) expect(toTopupMethods(info, siteId).map(({ id }) => id)).toEqual(['alipay', 'wxpay'])
  })
})

describe('payment method names', () => {
  const method = (type: string, displayName: string) => ({ type, displayName, provider: type === 'stripe' ? 'stripe' : 'epay', minTopup: 1 })
  const list = (siteId: 'xm' | 'api', ...methods: Array<ReturnType<typeof method>>) =>
    toTopupMethods({ paymentMethods: methods } as unknown as Parameters<typeof toTopupMethods>[0], siteId)
  const names = (...args: Parameters<typeof list>) => list(...args).map(({ id, label }) => [id, label])

  it('keeps the Stripe name for the one code that orders through Stripe', () => {
    expect(list('xm', method('alipay', '支付宝'), method('Stripe', 'Stripe'), method('stripe', 'Stripe')).map(({ id, label, pricedOnPage }) => [id, label, pricedOnPage]))
      .toEqual([['alipay', '支付宝', undefined], ['Stripe', 'Stripe', undefined], ['stripe', '国际支付', true]])
    expect(names('xm', method('Stripe', '国际支付'))).toEqual([['Stripe', '其他付款方式']])
    expect(names('xm', method('alipay', '支付宝'), method('stripe', '支付宝'))).toEqual([['alipay', '支付宝'], ['stripe', '国际支付']])
  })

  it('numbers the methods that read the same in the order they came and hides none', () => {
    const [official, direct] = [method('alipay', 'alipay'), method('alipay_direct', '支付宝')]
    expect(names('xm', official, direct)).toEqual([['alipay', '支付宝 1'], ['alipay_direct', '支付宝 2']])
    expect(names('xm', direct, method('wxpay', '微信支付'), official)).toEqual([['alipay_direct', '支付宝 1'], ['wxpay', '微信支付'], ['alipay', '支付宝 2']])
    // 不可见字符、空格、全角不算差别。
    expect(names('xm', method('one', '快捷支付'), method('two', '快捷\u200b支付'), method('three', '\u3000快捷 支付')).map(([, label]) => label.replace(/\D/g, ''))).toEqual(['1', '2', '3'])
    // 同一个代码下单只会找到前面那个。
    expect(names('xm', method('alipay', '支付宝'), method('alipay', '另一个'))).toEqual([['alipay', '支付宝']])
  })

  it('never numbers a method into a name the site already uses', () => {
    expect(names('xm', method('one', '支付宝'), method('two', '支付宝 1'), method('three', '支付宝'))).toEqual([['one', '支付宝 2'], ['two', '支付宝 1'], ['three', '支付宝 3']])
  })

  it.each(['国际支付', '国际\u200b支付', ' 国际 支付 ', '国际\u2063支付\u2800'])('keeps Stripe and an ordinary method that calls itself %j apart', (name) => {
    const ordinary = method(name, name)
    const stripe = method('stripe', 'Stripe')
    for (const methods of [[ordinary, stripe], [stripe, ordinary]]) expect(names('xm', ...methods)).toEqual([[name, '其他付款方式'], ['stripe', '国际支付']])
  })

  it('says the same name in the payment dialog as on the button', () => {
    const methods = [method('Stripe', 'Stripe'), method('stripe', '支付宝'), method('alipay_direct', '支付宝'), method('alipay', '支付宝'), method('card', '国际支付')]
    const context = { siteId: 'xm', methods, newBalance: null, plan: null, today: '2026-12-20' } as unknown as Parameters<typeof toPaymentRecord>[1]
    const shown = list('xm', ...methods)
    expect(shown).toHaveLength(methods.length)
    expect(new Set(shown.map(({ label }) => label)).size).toBe(methods.length)
    for (const { id, label } of shown) {
      const { displayName } = methods.find(({ type }) => type === id)!
      expect(toPaymentRecord({ ...payment, methodType: id, methodName: displayName }, context).methodLabel).toBe(label)
    }
    // 下单以后那条改了名，仍写客户当时点的。
    expect(toPaymentRecord({ ...payment, methodType: 'alipay', methodName: '微信支付' }, context).methodLabel).toBe('微信支付')
  })

  it('does not infer a number from a different raw name with the same translation', () => {
    const methods = [method('alipay', 'alipay'), method('alipay_direct', '支付宝')]
    const context = { siteId: 'xm', methods, newBalance: null, plan: null, today: '2026-12-20' } as unknown as Parameters<typeof toPaymentRecord>[1]
    expect(toPaymentRecord(payment, context).methodLabel).toBe('支付宝')
    expect(toPaymentRecord({ ...payment, methodName: 'alipay' }, context).methodLabel).toBe('支付宝 1')
    expect(toPaymentRecord(payment, { ...context, methods: [] }).methodLabel).toBe('支付宝')
  })

  it('leaves the names of the other account service alone', () => {
    const stripe = { ...method('stripe', 'stripe'), provider: 'epay' }
    expect(names('api', stripe, method('alipay', '支付宝'), method('alipay_direct', '支付宝'))).toEqual([['stripe', 'stripe'], ['alipay', '支付宝'], ['alipay_direct', '支付宝']])
    expect(toPaymentRecord({ ...payment, methodType: 'stripe', methodName: 'stripe' }, { siteId: 'api', methods: [], newBalance: null, plan: null, today: '2026-12-20' }).methodLabel).toBe('stripe')
  })
})

describe('order mapping', () => {
  it('returns independent order snapshots on consecutive mock reads just like the isolated bridge', async () => {
    const { service } = createMockBillingService({
      getScenario: () => 'ready', getSiteId: () => 'xm', getSessionRevision: () => 1,
      getLease: () => ({ siteId: 'xm', sessionRevision: 1, userId: 7 }),
    })
    const first = await service.topup.listTopupOrders()
    const next = await service.topup.listTopupOrders()
    if (!first.ok || !next.ok || !first.data.orders.length) throw new Error('Expected an order')
    expect(first.data.orders).toEqual(next.data.orders)
    expect(first.data.orders).not.toBe(next.data.orders)
    expect(first.data.orders[0]).not.toBe(next.data.orders[0])
  })

  it('only continues pending orders listed for the signed-in session', () => {
    const orders = [order, { ...order, id: 8, tradeNo: 'USR8' }, { ...order, id: 7, tradeNo: 'USR7' },
      { ...order, id: 6, tradeNo: 'USR6', status: 'success' as const }]
    expect(toOrderRecords(orders, 'xm', new Set(['USR8', 'USR9', 'USR6'])).filter(row => row.canContinue)
      .map(row => row.number)).toEqual(['USR9', 'USR8'])
  })

  it('only lets the tracked order continue', () => {
    expect(toOrderRecord(order, 'xm', [], 'USR9').canContinue).toBe(true)
    expect(toOrderRecord(order, 'xm', [], 'USR8').canContinue).toBe(false)
    expect(toOrderRecord({ ...order, tradeNo: '' }, 'xm', [], null).canContinue).toBe(false)
    expect(toOrderRecord({ ...order, status: 'unknown' }, 'api', [], 'USR9')).toMatchObject({ canContinue: false, status: 'unknown' })
  })

  it('leaves an amount blank when nobody said which currency it is', () => {
    expect(toOrderRecord(order, 'xm', [], null)).toMatchObject({ amount: 18, currency: 'CNY' })
    expect(toOrderRecord({ ...order, paymentMethod: 'stripe', paymentProvider: 'stripe' }, 'xm', [], null).amount).toBeNull()
    const paid = { siteId: 'xm', methods: [], newBalance: null, plan: null, today: '2026-12-20' } as const
    expect(toPaymentRecord({ ...payment, bonusUsd: 2 }, paid).purpose).toMatchObject({ credited: 20, bonus: 2 })
    expect(toPaymentRecord(payment, paid).purpose).not.toHaveProperty('bonus')
    expect(toPaymentRecord({ ...payment, payable: { amount: 18, currency: 'EUR' } }, { siteId: 'xm', methods: [], newBalance: null, plan: null, today: '2026-12-20' }).payable).toBeNull()
    expect(toPaymentRecord({ ...payment, payable: { amount: 10, currency: 'usd' } }, { siteId: 'xm', methods: [], newBalance: null, plan: null, today: '2026-12-20' })).toMatchObject({ payable: 10, payableCurrency: 'USD' })
  })

  it('uses the currency of each historical order even when its channel suggests another one', () => {
    const usd = { ...order, paidCurrency: ' usd ', paidAmount: 3.15, status: 'success' } as const
    const cny = { ...order, paymentMethod: 'stripe', paymentProvider: 'stripe', paidCurrency: 'CNY', paidAmount: 21.5 }
    expect(toOrderRecord(usd, 'api', [], null)).toMatchObject({ amount: 3.15, currency: 'USD', creditedAmount: null })
    expect(toOrderRecord(cny, 'api', [], null)).toMatchObject({ amount: 21.5, currency: 'CNY' })
  })

  it('does not infer an actual price from a tier, provider or method on the historical site', () => {
    for (const paymentMethod of ['alipay', 'wxpay', 'balance', 'stripe']) {
      expect(toOrderRecord({ ...order, paymentMethod }, 'api', [], null).amount).toBeNull()
    }
    for (const paidCurrency of [null, '', 'EUR']) {
      expect(toOrderRecord({ ...order, paidCurrency }, 'api', [], null)).toMatchObject({ amount: null, currency: null })
    }
    for (const paidAmount of [0, -1, NaN, Infinity]) {
      expect(toOrderRecord({ ...order, paidAmount, paidCurrency: 'USD' }, 'api', [], null)).toMatchObject({ amount: null, currency: null })
    }
  })

  it('does not substitute a selected amount or a credited balance for an incomplete payment price', () => {
    const context = { siteId: 'xm', methods: [], newBalance: 32, plan: null, today: '2026-12-20' } as const
    for (const payable of [null, { amount: 18, currency: 'EUR' }, { amount: 0, currency: 'CNY' }, { amount: Infinity, currency: 'USD' }]) {
      expect(toPaymentRecord({ ...payment, payable }, context)).toMatchObject({ payable: null, payableCurrency: null })
    }
  })

  it('maps the original quote independently from the actual checkout and never borrows its currency', () => {
    const context = { siteId: 'xm', methods: [], newBalance: null, plan: null, today: '2026-12-20' } as const
    for (const [code, currency] of [[' usd ', 'USD'], ['CNY', 'CNY'], ['EUR', null], ['', null]] as const) {
      const confirmation = { quoted: { amount: 3.15, currency: code } }
      expect(toPaymentRecord({ ...payment, confirmation }, context)).toMatchObject({
        payable: 18, payableCurrency: 'CNY', confirmation: { quoted: { amount: 3.15, currency } },
      })
    }
    expect(toPaymentRecord({ ...payment, confirmation: { quoted: null } }, context).confirmation).toEqual({ quoted: null })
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
    expect(resolveMethodLabel('wxpay', 'wxpay', 'xm')).toBe('微信支付')
    expect(resolveMethodLabel('alipay', '星星支付', 'xm')).toBe('星星支付')
    expect(resolveCreditedUsd(10, {})).toBe(10)
    expect(resolveCreditedUsd(10, { creditMultiplier: 0.143 })).toBe(1.43)
    expect(resolveCreditedUsd(49, { creditMultiplier: 2, creditUnknownFrom: 50 })).toBe(98)
    expect(resolveCreditedUsd(50, { creditMultiplier: 2, creditUnknownFrom: 50 })).toBeNull()
    expect(resolvePlanEndDay({ durationUnit: 'custom', durationValue: 0, customSeconds: 0 }, new Date())).toBeNull()
  })
})

describe('balance purchases', () => {
  it('shares the reservation across tabs of one session but never across sessions', async () => {
    const first = controllerFixture()
    const other = controllerFixture()
    const purchase = balancePurchasesFor(first.payments)
    const tab = balancePurchasesFor(first.payments)
    const before = purchase.getState().receipts
    let finish: (paid: boolean) => void = () => undefined
    const paid = purchase.run(before, '3', 9, () => new Promise<boolean>((resolve) => { finish = resolve }))
    const submit = vi.fn(async () => true)
    expect(tab.getState().placing).toBe(true)
    expect(balancePurchasesFor(other.payments).getState().placing).toBe(false)
    await tab.run(before, '3', 9, submit)
    finish(true)
    await paid
    await tab.run(before, '3', 9, submit)
    expect(submit).not.toHaveBeenCalled()
    expect(tab.getState().placing).toBe(false)
    expect(tab.getState().receipts.get('3')).toBe(9)
    expect(balancePurchasesFor(other.payments).getState().receipts.size).toBe(0)
    first.stop()
    other.stop()
  })

  it('releases an abandoned check without overwriting earlier successful purchases', async () => {
    const f = controllerFixture()
    const purchase = balancePurchasesFor(f.payments)
    await purchase.run(purchase.getState().receipts, '3', 9, async () => true)
    const receipts = purchase.getState().receipts
    await purchase.run(receipts, '4', 10, async () => false)
    expect(purchase.getState().receipts).toBe(receipts)
    expect(purchase.getState().placing).toBe(false)
    await purchase.run(receipts, '4', 10, async () => true)
    expect([...purchase.getState().receipts]).toEqual([['3', 9], ['4', 10]])
    f.stop()
  })
})

describe('payment history review', () => {
  const blocked = {
    ok: false,
    error: { code: 'BACKEND_GUARD_BLOCKED', customerMessage: '请核对订单。', retryable: false, historyReview: 'first-review' },
  } as const

  it('offers orders on startup and before checkout without acknowledging or paying', async () => {
    const f = controllerFixture(null, Promise.resolve(blocked))
    await flush()
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(blocked.error.customerMessage, 'orders')
    f.payments.getCurrent.mockResolvedValueOnce(blocked)
    await f.controller.place(f.placed)
    expect(f.notify).toHaveBeenCalledTimes(2)
    expect(f.notify).toHaveBeenLastCalledWith(blocked.error.customerMessage, 'orders')
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.payments.acknowledge).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ placing: false, open: false })
    f.stop()
  })

  it('offers orders for damage first reported by checkout and never replays the request', async () => {
    const f = controllerFixture()
    const checkout = vi.fn(async () => blocked)
    const remember = vi.fn()
    await f.controller.place(checkout, remember)
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(blocked.error.customerMessage, 'orders')
    expect(checkout).toHaveBeenCalledTimes(1)
    expect(remember).not.toHaveBeenCalled()
    expect(f.payments.acknowledge).not.toHaveBeenCalled()
    f.stop()
  })

  it('does not offer review for the same words without a valid review or after a newer receipt', async () => {
    const ordinary = uiErr(blocked.error.code, blocked.error.customerMessage)
    const f = controllerFixture(null, Promise.resolve(ordinary))
    await flush()
    expect(f.notify).not.toHaveBeenCalled()
    await f.controller.place(async () => ordinary)
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(blocked.error.customerMessage)
    f.notify.mockClear()
    const remember = vi.fn()
    await f.controller.place(async () => {
      f.push({ ...payment, stage: 'unconfirmed', confirmation: { quoted: null } })
      return blocked
    }, remember)
    expect(f.notify).not.toHaveBeenCalled()
    expect(remember).not.toHaveBeenCalled()
    f.stop()
  })

  it('shows the confirmation only on loaded orders, including an empty list', () => {
    const onConfirm = vi.fn()
    const noop = () => undefined
    const render = (data: OrdersData, enabled = true) => renderToStaticMarkup(createElement(OrdersPage, {
      data, filter: defaultOrdersFilter, today: '2026-12-20', earliest: '2026-12-20', expandedId: null,
      onExpand: noop, onFilterChange: noop, onShowInvoices: noop, onRecharge: noop, onContinuePayment: noop, onOpenInvoice: noop, onCopy: noop, onRetry: noop,
      historyReview: enabled ? { busy: false, onConfirm } : undefined,
    }))
    const label = '我已核对，恢复付款'
    expect(render({ status: 'loading' })).not.toContain(label)
    expect(render({ status: 'failed' })).not.toContain(label)
    for (const orders of [[], toOrderRecords([order], 'xm', null)]) {
      const data: OrdersData = { status: 'ready', orders, total: orders.length, hasAny: orders.length > 0, summary: summarizeOrders(orders) }
      expect(render(data, false)).not.toContain(label)
      expect(render(data)).toContain('已付款但未到账')
      expect(render(data)).toContain('确认后不会自动付款')
      expect(render(data)).toContain(label)
    }
    expect(onConfirm).not.toHaveBeenCalled()
  })
})

describe('payment controller', () => {
  const reported: PaymentSnapshot = { ...payment, stage: 'review', statusRevision: 4, canReopen: false }
  const accepted: PaymentSnapshot = { ...reported, acknowledged: true }
  const arrived: PaymentSnapshot = { ...reported, stage: 'success', statusRevision: 5 }
  const held: PaymentSnapshot = {
    ...payment, tradeNo: 'USR10', stage: 'unconfirmed', statusRevision: 6,
    confirmation: { quoted: { amount: 17.64, currency: 'CNY' } },
  }

  it('associates the chosen menu only with a new order, including one awaiting a price check', async () => {
    const f = controllerFixture()
    const remember = vi.fn()
    const blocked = uiErr('BACKEND_GUARD_BLOCKED', '请先核对。', { retryable: false })
    await f.controller.place(async () => blocked, remember)
    expect(remember).not.toHaveBeenCalled()
    await f.controller.place(async () => {
      f.push(held)
      return blocked
    }, remember)
    expect(remember).toHaveBeenCalledExactlyOnceWith(held.tradeNo)
    const nextMenu = vi.fn()
    await f.controller.place(f.placed, nextMenu)
    expect(nextMenu).not.toHaveBeenCalled()
    expect(f.placed).not.toHaveBeenCalled()
    f.stop()
  })

  it.each(['waiting', 'confirming', 'unconfirmed'] as const)('allows the first click while an unpaid %s dismissal is being echoed', async (stage) => {
    const prior = { ...payment, stage }
    const f = controllerFixture(prior)
    await flush()
    f.payments.acknowledge.mockImplementationOnce(async () => {
      await Promise.resolve()
      f.push({ ...prior, acknowledged: true })
      if (stage === 'waiting') f.push({ ...prior, stage: 'confirming', acknowledged: true, statusRevision: 2 })
      return uiOk({ acknowledged: true as const })
    })
    f.controller.close()
    await Promise.all([f.controller.place(f.placed), f.controller.place(f.placed)])
    expect(f.placed).toHaveBeenCalledTimes(1)
    expect(f.payments.check).toHaveBeenCalledExactlyOnceWith({ tradeNo: 'USR9' })
    expect(f.payments.acknowledge).toHaveBeenCalledExactlyOnceWith({ tradeNo: 'USR9', stage, statusRevision: 1 })
    expect(f.controller.getState()).toMatchObject({ payment: { tradeNo: 'USR10' }, open: true })
    f.stop()
  })

  it.each(['none', 'success', 'crediting', 'review'] as const)('ignores late unpaid echoes during the quote but preserves a real change to %s', async (stage) => {
    const prior: PaymentSnapshot = { ...payment, stage: 'waiting', acknowledged: true }
    const f = controllerFixture(prior)
    await flush()
    const closed = { ...prior, stage: 'confirming' as const, statusRevision: 2 }
    const quote = vi.fn(async () => {
      const before = f.controller.getState().payment
      f.push({ ...prior })
      f.push(closed)
      expect(f.controller.getState().payment).toBe(before)
      if (stage !== 'none') {
        f.push({ ...reported, stage })
        expect(f.controller.getState().open).toBe(true)
        f.controller.close()
        expect(f.controller.getState().payment).not.toBe(before)
      }
    })
    await f.controller.clearPrevious(quote)
    expect(quote).toHaveBeenCalledTimes(1)
    if (stage === 'none') expect(f.controller.getState().payment).toEqual(closed)
    else expect(f.controller.getState().payment).not.toEqual(closed)
    f.stop()
  })

  it('does not treat a different session as the failed order clearing itself', async () => {
    const f = controllerFixture()
    await flush()
    f.push({ ...payment, stage: 'failed' }, 1)
    f.payments.acknowledge.mockImplementationOnce(async () => {
      await Promise.resolve()
      f.push(null, 2)
      return uiOk({ acknowledged: true as const })
    })
    f.controller.close()
    await f.controller.place(f.placed)
    expect(f.placed).not.toHaveBeenCalled()
    f.stop()
  })

  it.each(['failed', 'expired'] as const)('lets retry follow a %s dismissal whose empty event precedes the preflight result', async (stage) => {
    const prior = { ...payment, stage }
    const f = controllerFixture(prior)
    await flush()
    f.payments.acknowledge.mockImplementationOnce(async () => {
      await Promise.resolve()
      f.push(null)
      return uiOk({ acknowledged: true as const })
    })
    f.controller.close()
    await f.controller.place(f.placed)
    expect(f.placed).toHaveBeenCalledTimes(1)
    expect(f.payments.acknowledge).toHaveBeenCalledExactlyOnceWith({ tradeNo: 'USR9', stage, statusRevision: 1 })
    expect(f.controller.getState()).toMatchObject({ payment: { tradeNo: 'USR10' }, open: true })
    f.stop()
  })

  it.each(['failed', 'expired'] as const)('continues once after check pushes %s before replying for a dismissed order', async (stage) => {
    for (const mode of ['balance', 'online']) {
      const f = controllerFixture({ ...payment, acknowledged: true })
      const result = { ...payment, stage, acknowledged: true, statusRevision: 2 }
      await flush()
      f.payments.check.mockImplementationOnce(async () => {
        await Promise.resolve()
        f.push(result)
        await Promise.resolve()
        return uiOk(result)
      })
      f.payments.acknowledge.mockImplementationOnce(async () => {
        await Promise.resolve()
        f.push(null)
        return uiOk({ acknowledged: true as const })
      })
      const spend = vi.fn(async () => undefined)
      if (mode === 'online') await f.controller.place(f.placed)
      else expect(await f.controller.clearPrevious(spend)).toBe(true)
      expect(mode === 'online' ? f.placed : spend).toHaveBeenCalledTimes(1)
      expect(f.payments.acknowledge).toHaveBeenCalledExactlyOnceWith({ tradeNo: 'USR9', stage, statusRevision: 2 })
      expect(f.onSettled).toHaveBeenCalledExactlyOnceWith(result)
      expect(f.controller.getState()).toMatchObject({ placing: false, payTwice: null })
      f.stop()
    }
  })

  it('keeps a synchronous removal echo inside a delayed check from consuming the first click', async () => {
    const f = controllerFixture({ ...payment, acknowledged: true })
    await flush()
    const expired = { ...payment, stage: 'expired' as const, acknowledged: true, statusRevision: 2 }
    f.payments.check.mockImplementationOnce(async () => {
      await Promise.resolve()
      f.push(expired)
      return uiOk(expired)
    })
    await f.controller.place(f.placed)
    expect(f.placed).toHaveBeenCalledTimes(1)
    expect(f.payments.acknowledge).toHaveBeenCalledExactlyOnceWith({ tradeNo: 'USR9', stage: 'expired', statusRevision: 2 })
    f.stop()
  })

  it.each(['retry', 'another tier'] as const)('accepts the first click for %s when clearing an expired quote restores a deferred one', async mode => {
    const earlier = { ...held, tradeNo: 'USR8', statusRevision: 4 }
    const later = { ...held, tradeNo: 'USR9', otherConfirmableTradeNos: [earlier.tradeNo] }
    const expired = { ...later, stage: 'expired' as const, statusRevision: 7, confirmation: undefined, canReopen: false, acknowledged: true }
    const f = controllerFixture(earlier)
    await flush()
    f.controller.close()
    f.push(later)
    f.controller.close()
    f.payments.acknowledge.mockImplementationOnce(async () => {
      await Promise.resolve()
      f.push({ ...earlier, statusRevision: 8, acknowledged: true })
      return uiOk({ acknowledged: true as const })
    })
    if (mode === 'retry') {
      f.controller.resume(later.tradeNo)
      await flush()
      f.push(expired)
      expect(f.controller.getState().open).toBe(true)
      f.controller.close(expired)
    } else {
      f.payments.check.mockImplementationOnce(async () => {
        f.push(expired)
        await Promise.resolve()
        return uiOk(expired)
      })
    }
    await Promise.all([f.controller.place(f.placed), f.controller.place(f.placed)])
    expect(f.placed).toHaveBeenCalledTimes(1)
    expect(f.payments.reopen).toHaveBeenCalledTimes(mode === 'retry' ? 1 : 0)
    expect(f.controller.getState()).toMatchObject({ open: true, payment: { tradeNo: 'USR10' } })
    f.stop()
  })

  it('explains why retry stopped when the previous expiry could not be acknowledged', async () => {
    const expiry = { ...payment, stage: 'expired' as const, canReopen: false }
    const f = controllerFixture(expiry)
    await flush()
    let answer!: () => void
    f.payments.acknowledge.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { answer = resolve })
      return uiErr('BACKEND_GUARD_BLOCKED', '请先核对上一笔付款。')
    })
    f.controller.close()
    const retry = f.controller.place(f.placed)
    await flush()
    answer()
    await retry
    expect(f.notify).toHaveBeenCalledExactlyOnceWith('请先核对上一笔付款。')
    expect(f.placed).not.toHaveBeenCalled()
    f.stop()
  })

  it.each(['success', 'review', 'crediting'] as const)('stops retry for a %s on an earlier order even while clearing the second expiry', async stage => {
    const f = controllerFixture({ ...held, stage: 'expired', canReopen: false, confirmation: undefined })
    await flush()
    f.payments.acknowledge.mockImplementationOnce(async () => {
      await Promise.resolve()
      f.push({ ...reported, stage, statusRevision: 8 })
      return uiOk({ acknowledged: true as const })
    })
    f.controller.close()
    await f.controller.place(f.placed)
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: { tradeNo: reported.tradeNo, stage }, payTwice: null })
    f.stop()
  })

  it.each(['failed', 'expired'] as const)('refreshes a quietly %s old order only after the balance purchase can report success', async (stage) => {
    const f = controllerFixture({ ...payment, acknowledged: true })
    await flush()
    const previous = { ...payment, stage, acknowledged: true, statusRevision: 2 }
    f.payments.check.mockImplementationOnce(async () => {
      await Promise.resolve()
      f.push(previous)
      return uiOk(previous)
    })
    // SubscriptionSettings captures the page request before the purchase. Its refresh starts a new read.
    const latest = createLatestRequest()
    const current = latest.capture()
    f.onSettled.mockImplementation(() => { latest.begin() })
    const notify = vi.fn()
    const spend = vi.fn(async () => {
      await Promise.resolve()
      if (current()) notify('进阶套餐 已开通')
    })
    expect(await f.controller.clearPrevious(spend)).toBe(true)
    expect(spend).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledExactlyOnceWith('进阶套餐 已开通')
    expect(f.onSettled).toHaveBeenCalledExactlyOnceWith(previous)
    expect(current()).toBe(false)
    f.stop()
  })

  it('never refreshes the previous page for a quiet expiry after a tab switch during purchase', async () => {
    const f = controllerFixture({ ...payment, acknowledged: true })
    await flush()
    f.payments.check.mockImplementationOnce(async () => {
      const expired = { ...payment, stage: 'expired' as const, acknowledged: true, statusRevision: 2 }
      f.push(expired)
      return uiOk(expired)
    })
    expect(await f.controller.clearPrevious(async () => { f.stop() })).toBe(true)
    expect(f.onSettled).not.toHaveBeenCalled()
  })

  it.each(['crediting', 'review'] as const)('shows a new %s receipt before asking about repeat payment after switching tabs', async (stage) => {
    const dismissed: PaymentControllerOptions['dismissed'] = new Map()
    const first = controllerFixture(payment, undefined, dismissed)
    await flush()
    first.controller.close()
    first.stop()
    const current = { ...payment, stage, statusRevision: 2, canReopen: false }
    const next = controllerFixture(current, undefined, dismissed)
    await flush()
    expect(next.controller.getState()).toMatchObject({ open: true, payment: current, payTwice: null })
    await next.controller.place(next.placed)
    expect(next.placed).not.toHaveBeenCalled()
    expect(next.payments.acknowledge).not.toHaveBeenCalled()
    expect(next.controller.getState()).toMatchObject({ open: true, payment: current, payTwice: null })
    next.stop()
  })

  it.each(['success', 'crediting', 'review', 'other', 'reset'] as const)('never treats %s as a harmless dismissal while checking an unpaid order', async (change) => {
    const f = controllerFixture({ ...payment, acknowledged: true })
    await flush()
    const next: PaymentSnapshot | null = change === 'reset' ? null : change === 'other'
      ? { ...payment, tradeNo: 'USR-new', acknowledged: true }
      : { ...payment, stage: change, statusRevision: 3 }
    f.payments.check.mockImplementationOnce(async () => {
      f.push(next, change === 'reset' ? 2 : 1)
      return uiOk({ ...payment, stage: 'failed', statusRevision: 2 })
    })
    await f.controller.place(f.placed)
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.payments.acknowledge).not.toHaveBeenCalled()
    expect(f.controller.getState().payment).toEqual(next)
    f.stop()
  })

  it.each(['before', 'after'] as const)('keeps a receipt arriving %s the acknowledgement event while the reply is still pending', async (timing) => {
    const f = controllerFixture(reported)
    await flush()
    f.controller.close()
    let finish: () => void = () => undefined
    f.payments.acknowledge.mockImplementationOnce(async () => {
      if (timing === 'after') f.push(accepted)
      await new Promise<void>((resolve) => { finish = resolve })
      if (timing === 'before') f.push(accepted)
      return uiOk({ acknowledged: true as const })
    })
    const pending = f.controller.place(f.placed)
    await flush()
    f.controller.answerPayTwice(true)
    await flush()
    f.push(arrived)
    finish()
    await pending
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, placing: false, payTwice: null, payment: arrived })
    expect(f.payments.acknowledge).toHaveBeenCalledExactlyOnceWith({ tradeNo: 'USR9', stage: 'review', statusRevision: 4 })
    f.stop()
  })

  it('does not acknowledge a new result between the click and the continuation of the question', async () => {
    const f = controllerFixture(accepted)
    await flush()
    const pending = f.controller.place(f.placed)
    await flush()
    f.controller.answerPayTwice(true)
    f.push(arrived)
    await pending
    expect(f.payments.acknowledge).not.toHaveBeenCalled()
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: arrived })
    f.stop()
  })

  it('stops a purchase if the receipt follows the acknowledgement reply before the next action', async () => {
    const f = controllerFixture(accepted)
    await flush()
    let finish: (result: ReturnType<typeof uiOk<{ acknowledged: true }>>) => void = () => undefined
    f.payments.acknowledge.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const submit = vi.fn(async () => undefined)
    const pending = f.controller.clearPrevious(submit)
    await flush()
    f.controller.answerPayTwice(true)
    await flush()
    finish(uiOk({ acknowledged: true }))
    await Promise.resolve()
    f.push(arrived)
    expect(await pending).toBe(false)
    expect(submit).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: arrived })
    f.stop()
  })

  it('keeps a late matching acknowledgement from invalidating a final price check', async () => {
    const f = controllerFixture(reported)
    await flush()
    f.controller.close()
    f.payments.acknowledge.mockResolvedValueOnce(uiOk({ acknowledged: true as const }))
    const submit = vi.fn(async () => {
      const previous = f.controller.getState().payment
      f.push(accepted)
      expect(f.controller.getState().payment).toBe(previous)
      expect(f.controller.getState().open).toBe(false)
    })
    const pending = f.controller.clearPrevious(submit)
    await flush()
    f.controller.answerPayTwice(true)
    expect(await pending).toBe(true)
    expect(submit).toHaveBeenCalledTimes(1)
    f.stop()
  })

  it('does not let an old close button dismiss or acknowledge a new receipt', async () => {
    const f = controllerFixture(payment)
    await flush()
    f.push(arrived)
    f.controller.close(payment)
    expect(f.controller.getState()).toMatchObject({ open: true, payment: arrived })
    expect(f.payments.acknowledge).not.toHaveBeenCalled()
    f.controller.close(arrived)
    expect(f.payments.acknowledge).toHaveBeenCalledExactlyOnceWith({ tradeNo: 'USR9', stage: 'success', statusRevision: 5 })
    f.stop()
  })

  it('lets an initial read that found a newer receipt interrupt an older acknowledgement', async () => {
    let show: (result: ReturnType<typeof uiOk<PaymentSnapshot | null>>) => void = () => undefined
    const f = controllerFixture(accepted, new Promise((resolve) => { show = resolve }))
    let finish: (result: ReturnType<typeof uiOk<{ acknowledged: true }>>) => void = () => undefined
    f.payments.acknowledge.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const pending = f.controller.place(f.placed)
    await flush()
    f.controller.answerPayTwice(true)
    await flush()
    show(uiOk(arrived))
    await flush()
    finish(uiOk({ acknowledged: true }))
    await pending
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: arrived })
    f.stop()
  })

  it('cancels the question if the same stage belongs to a newer receipt', async () => {
    const f = controllerFixture(reported)
    await flush()
    f.controller.close()
    const pending = f.controller.place(f.placed)
    await flush()
    f.push({ ...reported, statusRevision: 6 })
    const state = f.controller.getState()
    f.controller.answerPayTwice(true)
    await pending
    expect(state).toMatchObject({ open: true, payTwice: null, payment: { stage: 'review', statusRevision: 6 } })
    expect(f.payments.acknowledge).not.toHaveBeenCalled()
    expect(f.placed).not.toHaveBeenCalled()
    f.stop()
  })

  it('reports a failed initial receipt read and checks again before paying', async () => {
    const message = '暂时读不到付款记录，请稍后重试。'
    const failure = uiErr('BACKEND_GUARD_BLOCKED', message, { retryable: true })
    const f = controllerFixture(arrived, Promise.resolve(failure))
    await flush()
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(message)
    f.payments.getCurrent.mockResolvedValueOnce(failure)
    await f.controller.place(f.placed)
    expect(f.notify).toHaveBeenCalledTimes(2)
    expect(f.controller.getState()).toMatchObject({ placing: false, open: false })
    await f.controller.place(f.placed)
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: arrived })
    expect(f.payments.acknowledge).not.toHaveBeenCalled()
    f.stop()
  })

  it.each(['event', 'preflight', 'disconnect'] as const)('ignores a late receipt read error after %s', async reason => {
    let fail!: (result: Awaited<PaymentRead>) => void
    const f = controllerFixture(arrived, new Promise(resolve => { fail = resolve }))
    if (reason === 'event') f.push(arrived)
    if (reason === 'preflight') await f.controller.place(f.placed)
    if (reason === 'disconnect') f.stop()
    fail(uiErr('BACKEND_GUARD_BLOCKED', '请稍后重试。', { retryable: true }))
    await flush()
    expect(f.notify).not.toHaveBeenCalled()
    expect(f.placed).not.toHaveBeenCalled()
    if (reason !== 'disconnect') {
      expect(f.controller.getState()).toMatchObject({ open: true, payment: arrived })
      f.stop()
    }
  })

  it('does not let a slow preflight overwrite a receipt from the initial read', async () => {
    let show: (result: ReturnType<typeof uiOk<PaymentSnapshot | null>>) => void = () => undefined
    const f = controllerFixture(null, new Promise((resolve) => { show = resolve }))
    let reply: (result: ReturnType<typeof uiOk<PaymentSnapshot | null>>) => void = () => undefined
    f.payments.getCurrent.mockImplementationOnce(() => new Promise((resolve) => { reply = resolve }))
    const pending = f.controller.place(f.placed)
    show(uiOk(arrived))
    await flush()
    reply(uiOk(null))
    await pending
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: arrived })
    f.stop()
  })

  it('does not let a late initial read replace a receipt from preflight', async () => {
    let show: (result: ReturnType<typeof uiOk<PaymentSnapshot | null>>) => void = () => undefined
    const f = controllerFixture(arrived, new Promise((resolve) => { show = resolve }))
    await f.controller.place(f.placed)
    show(uiOk(accepted))
    await flush()
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: arrived })
    f.stop()
  })

  it('stops the balance purchase if the latest check itself reveals a new receipt', async () => {
    const f = controllerFixture({ ...payment, acknowledged: true })
    await flush()
    f.payments.check.mockResolvedValueOnce(uiOk(reported))
    const spend = vi.fn(async () => undefined)
    const pending = f.controller.clearPrevious(spend)
    await flush()
    f.controller.answerPayTwice(true)
    expect(await pending).toBe(false)
    expect(spend).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: reported })
    f.stop()
  })

  it('accepts the matching acknowledgement without treating it as a second receipt', async () => {
    const f = controllerFixture(reported)
    await flush()
    f.controller.close()
    const pending = f.controller.place(f.placed)
    await flush()
    f.controller.answerPayTwice(true)
    await pending
    expect(f.payments.acknowledge).toHaveBeenCalledExactlyOnceWith({ tradeNo: 'USR9', stage: 'review', statusRevision: 4 })
    expect(f.placed).toHaveBeenCalledTimes(1)
    f.stop()
  })

  it('does not transfer approval to an order released by acknowledging the previous result', async () => {
    const f = controllerFixture(accepted)
    await flush()
    f.payments.acknowledge.mockImplementationOnce(async () => {
      f.push(held)
      return uiOk({ acknowledged: true as const })
    })
    const pending = f.controller.place(f.placed)
    await flush()
    f.controller.answerPayTwice(true)
    await pending
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.payments.reopen).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: held })
    f.stop()
  })

  it.each(['topup', 'balance'])('rechecks a dismissed quote and allows a single new %s without reopening it', async mode => {
    const previous = { ...held, tradeNo: 'SUBUSR-old' }
    const f = controllerFixture(previous)
    await flush()
    f.controller.close()
    const submit = vi.fn(async () => undefined)
    const start = () => mode === 'topup' ? f.controller.place(f.placed) : f.controller.clearPrevious(submit)
    await Promise.all([start(), start()])
    expect(f.payments.check).toHaveBeenCalledExactlyOnceWith({ tradeNo: previous.tradeNo })
    expect(f.payments.reopen).not.toHaveBeenCalled()
    expect(f.placed).toHaveBeenCalledTimes(mode === 'topup' ? 1 : 0)
    expect(submit).toHaveBeenCalledTimes(mode === 'balance' ? 1 : 0)
    f.stop()
  })

  it('does not lose the first click when the dismissal of the same quote arrives during the order check', async () => {
    const f = controllerFixture(held)
    await flush()
    f.payments.acknowledge.mockImplementationOnce(async () => {
      await Promise.resolve()
      f.push({ ...held, acknowledged: true })
      return uiOk({ acknowledged: true as const })
    })
    f.controller.close()
    expect(await f.controller.clearPrevious()).toBe(true)
    expect(f.payments.acknowledge).toHaveBeenCalledTimes(1)
    expect(f.payments.check).toHaveBeenCalledExactlyOnceWith({ tradeNo: held.tradeNo })
    f.stop()
  })

  it.each(['dismissal', 'expired', 'failed'] as const)('does not lose the first click to a non-resumable quote’s late %s', async stage => {
    const original = { ...held, tradeNo: 'USR-closed', canReopen: false }
    const f = controllerFixture(original)
    await flush()
    f.payments.acknowledge.mockImplementationOnce(async () => {
      await Promise.resolve()
      f.push(stage === 'dismissal' ? { ...original, acknowledged: true }
        : { ...original, stage, statusRevision: 7, acknowledged: true, confirmation: undefined })
      return uiOk({ acknowledged: true as const })
    })
    f.controller.close(original)
    await f.controller.place(f.placed)
    expect(f.placed).toHaveBeenCalledTimes(1)
    expect(f.payments.reopen).not.toHaveBeenCalled()
    expect(f.onKept).not.toHaveBeenCalled()
    expect(f.payments.acknowledge).toHaveBeenCalledTimes(stage === 'dismissal' ? 1 : 2)
    f.stop()
  })

  it('keeps an incoming receipt ahead of a new order after declining a price change', async () => {
    const f = controllerFixture(held)
    await flush()
    f.controller.close()
    const paid = { ...held, stage: 'success' as const, canReopen: false, statusRevision: 7, confirmation: undefined }
    f.payments.check.mockImplementationOnce(async () => {
      f.push(paid)
      return uiOk({ ...held, acknowledged: true })
    })
    await f.controller.place(f.placed)
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: paid })
    f.stop()
  })

  it('requires a new confirmation when the checked order has a different revision', async () => {
    const f = controllerFixture(held)
    await flush()
    f.controller.close()
    const next = { ...held, statusRevision: 7 }
    f.payments.check.mockResolvedValueOnce(uiOk(next))
    await f.controller.place(f.placed)
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: next })
    f.stop()
  })

  it('still allows the other tier after declining during a slow confirmation check', async () => {
    const f = controllerFixture(held)
    await flush()
    let finish!: () => void
    f.payments.reopen.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve })
      return uiOk(held)
    })
    const confirming = f.controller.confirm(held)
    f.controller.close(held)
    const other = vi.fn(async () => uiOk({ opened: true as const, tradeNo: 'USR11' }))
    await f.controller.place(other)
    finish()
    await confirming
    expect(other).toHaveBeenCalledTimes(1)
    expect(f.payments.reopen).toHaveBeenCalledExactlyOnceWith({ tradeNo: held.tradeNo, confirm: true })
    f.stop()
  })

  it.each(['another order', 'another confirmation', 'a receipt', 'disconnect'] as const)('ignores an old confirmation error during %s', async next => {
    const original = { ...held, tradeNo: 'USR-closed' }
    const f = controllerFixture(original)
    await flush()
    let answer!: () => void
    f.payments.reopen.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { answer = resolve })
      return uiErr('BACKEND_GUARD_BLOCKED', '这笔付款已变化。')
    })
    const pending = f.controller.confirm(original)
    if (next === 'disconnect') f.stop()
    else if (next === 'a receipt') f.push(arrived)
    else {
      f.controller.close(original)
      if (next === 'another order') await f.controller.place(f.placed)
    }
    let finish!: () => void
    let confirming: Promise<void> | undefined
    if (next === 'another confirmation') {
      expect(f.controller.getState().busy).toBe(false)
      f.controller.resume(original.tradeNo)
      await flush()
      const current = f.controller.getState().payment
      if (!current || !f.controller.getState().open) throw new Error('Expected a new confirmation')
      f.payments.reopen.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { finish = resolve })
        return uiOk(current)
      })
      confirming = f.controller.confirm(current)
    }
    answer()
    await pending
    expect(f.notify).not.toHaveBeenCalled()
    if (next === 'another confirmation') {
      expect(f.controller.getState().busy).toBe(true)
      finish()
      await confirming
      expect(f.controller.getState().busy).toBe(false)
    }
    if (next === 'a receipt') expect(f.controller.getState()).toMatchObject({ open: true, payment: arrived, busy: false })
    if (next === 'another order') expect(f.controller.getState()).toMatchObject({ open: true, payment: { tradeNo: 'USR10' }, busy: false })
    f.stop()
  })

  it('refreshes the balance and orders when a success replaces a previously displayed expiry', async () => {
    const expired = { ...reported, stage: 'expired' as const }
    const f = controllerFixture(expired)
    await flush()
    f.push(arrived)
    f.push(expired)
    await flush()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: arrived, newBalance: 32.5 })
    expect(f.onSettled).toHaveBeenCalledTimes(2)
    expect(f.onSettled).toHaveBeenLastCalledWith(arrived)
    expect(f.controller.canRetry(expired)).toBe(false)
    f.stop()
  })

  it('allows a newly reported receipt to be checked before the previous confirmation answers', async () => {
    const f = controllerFixture(held)
    await flush()
    let open!: () => void
    f.payments.reopen.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { open = resolve })
      return uiOk({ ...held, stage: 'waiting' as const, confirmation: undefined })
    })
    const confirming = f.controller.confirm(held)
    f.push(reported)
    expect(f.controller.getState()).toMatchObject({ payment: reported, open: true, busy: false })
    let check!: () => void
    f.payments.check.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { check = resolve })
      return uiOk(arrived)
    })
    const checked = f.controller.checkAgain()
    open()
    await confirming
    expect(f.controller.getState()).toMatchObject({ payment: reported, open: true, busy: true })
    check()
    await checked
    expect(f.controller.getState()).toMatchObject({ payment: arrived, open: true, busy: false })
    f.stop()
  })

  it('checks the selected earlier quote before showing it, without automatically confirming either order', async () => {
    const f = controllerFixture({ ...held, acknowledged: true, otherConfirmableTradeNos: ['USR9'] })
    await flush()
    const earlier = { ...held, tradeNo: 'USR9', statusRevision: 7, acknowledged: true }
    f.payments.reopen.mockImplementationOnce(async () => {
      f.push(earlier)
      return uiOk(earlier)
    })
    f.controller.resume('USR9')
    f.controller.resume('USR9')
    await flush()
    expect(f.payments.reopen).toHaveBeenCalledExactlyOnceWith({ tradeNo: 'USR9' })
    expect(f.controller.getState()).toMatchObject({ open: true, payment: earlier })
    expect(f.placed).not.toHaveBeenCalled()
    f.stop()
  })

  it('keeps the selected expiry visible when the status event beats the resume response', async () => {
    const f = controllerFixture({ ...held, acknowledged: true, otherConfirmableTradeNos: ['USR9'] })
    await flush()
    const expired = { ...payment, stage: 'expired' as const, canReopen: false, acknowledged: true, statusRevision: 8 }
    f.payments.reopen.mockImplementationOnce(async () => {
      f.push(expired)
      return uiOk(expired)
    })
    f.controller.resume(expired.tradeNo)
    await flush()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: expired })
    expect(f.controller.canRetry(expired)).toBe(false)
    expect(f.payments.acknowledge).not.toHaveBeenCalled()
    f.stop()
  })

  it('returns to a held order after dismissal and sends consent only from its visible confirmation', async () => {
    const f = controllerFixture(held)
    await flush()
    await f.controller.place(f.placed)
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState().open).toBe(true)
    f.controller.close()
    await flush()
    expect(f.onKept).toHaveBeenCalledExactlyOnceWith(held)
    expect(f.payments.acknowledge).toHaveBeenCalledExactlyOnceWith({ tradeNo: 'USR10', stage: 'unconfirmed', statusRevision: 6 })
    expect(f.payments.reopen).not.toHaveBeenCalled()
    expect(f.controller.getState().open).toBe(false)
    f.controller.resume()
    await flush()
    expect(f.payments.reopen).toHaveBeenCalledExactlyOnceWith({ tradeNo: 'USR10' })
    const visible = f.controller.getState().payment
    if (!visible) throw new Error('Expected the original order')
    f.push({ ...held, statusRevision: 7, confirmation: { quoted: null } })
    await f.controller.confirm(visible)
    expect(f.payments.reopen).toHaveBeenCalledTimes(1)
    const fresh = f.controller.getState().payment
    if (!fresh) throw new Error('Expected the new prompt')
    await Promise.all([f.controller.confirm(fresh), f.controller.confirm(fresh)])
    expect(f.payments.reopen).toHaveBeenCalledTimes(2)
    expect(f.payments.reopen).toHaveBeenLastCalledWith({ tradeNo: 'USR10', confirm: true })
    expect(f.placed).not.toHaveBeenCalled()
    f.stop()
  })

  it('does not leave a continue button bound to the previous page when showing the held order in orders', async () => {
    const f = controllerFixture(held)
    await flush()
    f.controller.close(held, { showReminder: false })
    await flush()
    expect(f.onKept).not.toHaveBeenCalled()
    expect(f.payments.reopen).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: false, payment: { tradeNo: held.tradeNo, confirmation: held.confirmation } })
    f.stop()
  })

  it('lets only the first purchase ask about the previous payment and receive the answer', async () => {
    const f = controllerFixture({ ...payment, stage: 'review', acknowledged: true })
    await flush()
    const first = f.controller.clearPrevious()
    const second = f.controller.clearPrevious()
    const online = f.controller.place(f.placed)
    await flush()
    expect(f.payments.check).toHaveBeenCalledTimes(1)
    expect(f.controller.getState().payTwice?.tradeNo).toBe('USR9')
    f.controller.answerPayTwice(true)
    expect(await Promise.all([first, second])).toEqual([true, false])
    await online
    expect(f.payments.acknowledge).toHaveBeenCalledTimes(1)
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ payTwice: null, placing: false })
    f.stop()
  })

  it('does not approve two concurrent balance payments when there is no previous order', async () => {
    const f = controllerFixture()
    expect(await Promise.all([f.controller.clearPrevious(), f.controller.clearPrevious()])).toEqual([true, false])
    expect(await f.controller.clearPrevious()).toBe(true)
    f.stop()
  })

  it('keeps the purchase reserved after checking until the balance write returns', async () => {
    const f = controllerFixture()
    let finish: () => void = () => undefined
    const write = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    const first = f.controller.clearPrevious(write)
    await flush()
    expect(write).toHaveBeenCalledTimes(1)
    expect(await f.controller.clearPrevious(write)).toBe(false)
    await f.controller.place(f.placed)
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState().placing).toBe(true)
    finish()
    expect(await first).toBe(true)
    expect(f.controller.getState().placing).toBe(false)
    await f.controller.place(f.placed)
    expect(f.placed).toHaveBeenCalledTimes(1)
    f.stop()
  })

  it('shows the unfinished order instead of placing another', async () => {
    const f = controllerFixture()
    f.payments.getCurrent.mockResolvedValue(uiOk(payment))
    await f.controller.place(f.placed)
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, placing: false, payment: { tradeNo: 'USR9' } })
    f.stop()
  })

  it('does not dismiss a success first read at the start of another payment', async () => {
    const f = controllerFixture()
    await flush()
    f.payments.getCurrent.mockResolvedValueOnce(uiOk({ ...payment, stage: 'success' }))
    await f.controller.place(f.placed)
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.payments.acknowledge).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: { stage: 'success' } })
    f.stop()
  })

  it.each(['crediting', 'review'] as const)('keeps a newer %s notice when an earlier check answers unpaid', async (stage) => {
    const f = controllerFixture({ ...payment, acknowledged: true })
    await flush()
    f.payments.check.mockImplementationOnce(async () => {
      f.push({ ...payment, stage })
      return uiOk({ ...payment, acknowledged: true })
    })
    await f.controller.place(f.placed)
    expect(f.placed).not.toHaveBeenCalled()
    expect(f.controller.getState()).toMatchObject({ open: true, payment: { stage } })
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
    expect(f.payments.acknowledge).toHaveBeenCalledWith({ tradeNo: 'USR10', stage: 'waiting', statusRevision: 1 })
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

describe('recent usage', () => {
  const query = buildUsageQuery(defaultUsageFilter, { from: '2026-12-01', to: '2026-12-02' })
  const original = { ...listUsageEntries()[0]!.requests[0]!, requestId: null, occurredAt: '2026-12-02T00:00:00.000Z' }
  function reader(rows: UsageRequest[]) {
    return vi.fn(async ({ page, pageSize }: UsageRecordsQuery) => uiOk({
      page, pageSize, total: rows.length, totalAmount: 0, conversationCount: null, requestCount: rows.length, imageCount: 0,
      dayTotals: [], coveredFrom: null, requests: rows.slice((page - 1) * pageSize, page * pageSize),
    }))
  }

  it.each([[19, 0, 20, 1], [20, 0, 20, 2], [19, 1, 20, 2], [1999, 6, 50, 41]])('locates a request without a number after %i arrivals at index %i with page size %i', async (added, index, pageSize, page) => {
    const rows = Array.from({ length: added + 7 }, (_, i) => ({ ...original, recordId: String(i) }))
    const read = reader(rows)
    const target = { ...rows[added + index]!, index, total: 7 }
    const result = await findRecentRequestPage(read, { ...query, pageSize }, target, () => true)
    expect(result).toMatchObject({ ok: true, data: { page, requests: expect.arrayContaining([rows[added + index]]) } })
    expect(read).toHaveBeenCalledTimes(page === 1 ? 1 : 2)
  })

  it('narrows the search by time when the number of available records stays capped', async () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({ ...original, recordId: String(i), occurredAt: new Date(Date.parse(original.occurredAt) - i * 1000).toISOString() }))
    const read = reader(rows)
    const target = { ...rows[3876]!, index: 0, total: rows.length }
    expect(await findRecentRequestPage(read, query, target, () => true)).toMatchObject({ ok: true, data: { page: 194 } })
    expect(read.mock.calls.length).toBeLessThanOrEqual(10)
  })

  it('stops a superseded lookup and bounds the search for a missing record among same-second requests', async () => {
    const read = reader(Array.from({ length: 5000 }, (_, i) => ({ ...original, recordId: String(i) })))
    const target = { ...original, recordId: 'missing', index: 0, total: 5000 }
    await findRecentRequestPage(read, query, target, () => false)
    expect(read).toHaveBeenCalledTimes(1)
    read.mockClear()
    expect(await findRecentRequestPage(read, query, target, () => true)).toMatchObject({ ok: true, data: { page: 1 } })
    expect(read.mock.calls.length).toBeLessThanOrEqual(13)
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
