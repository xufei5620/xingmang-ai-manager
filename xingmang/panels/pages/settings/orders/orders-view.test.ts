import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { sampleOrders } from '../../../fixtures/billing'
import { OrderRow } from './OrderRow'
import { defaultOrdersFilter, describeOrderTime, filterOrders, isOrdersFiltered, refundStatuses, summarizeOrders, type OrderRecord } from './orders-view'

const order: OrderRecord = { id: '1', kind: 'topup', planTitle: null, method: 'alipay', amount: 100, status: 'paid', currency: 'CNY', creditCurrency: 'CNY', canContinue: false, day: '2026-12-20', time: '14:32', paidTime: '14:34', number: 'XM1', creditedAmount: 100, monthlyQuota: null, invoice: 'available' }

describe('orders', () => {
  it('counts only money that left Alipay or WeChat, so balance purchases are not counted twice', () => {
    expect(summarizeOrders([order, { ...order, method: 'balance' }, { ...order, method: null, kind: 'code' }, { ...order, status: 'pending' }])).toEqual({ paidAmount: 100, paidCount: 3 })
  })

  it.each(refundStatuses)('neither counts a %s order as paid nor offers to pay it', (status) => {
    const refunded: OrderRecord = { ...order, status }
    expect(summarizeOrders([order, refunded])).toEqual({ paidAmount: 100, paidCount: 1 })
    const noop = () => undefined
    const html = renderToStaticMarkup(createElement(OrderRow, { order: { ...refunded, canContinue: true }, today: '2026-12-23', expanded: false, onToggle: noop, onContinuePayment: noop }))
    expect(html).not.toContain('继续支付')
    expect(html).toContain('退款')
  })

  it('leaves the clock out once the year has to be written', () => {
    expect(describeOrderTime(order, '2026-12-23')).toBe('12 月 20 日 14:32')
    expect(describeOrderTime(order, '2028-01-01')).toBe('2026 年 12 月 20 日')
    expect(describeOrderTime(order, '2026-12-20', true)).toBe('今天')
  })

  it('combines every filter and searches the number regardless of case', () => {
    const filter = { ...defaultOrdersFilter, range: { from: '2026-12-20', to: '2026-12-20' }, status: 'paid', kind: 'topup', search: ' xm1 ' } as const
    expect(filterOrders([order, { ...order, day: '2026-12-21' }, { ...order, number: 'XM2' }], filter, '2026-12-23')).toEqual([order])
    expect(isOrdersFiltered(filter)).toBe(true)
    expect(isOrdersFiltered(defaultOrdersFilter)).toBe(false)
    expect(filterOrders(sampleOrders, defaultOrdersFilter, '2026-12-23')).toHaveLength(sampleOrders.length)
  })

  it('offers to continue only the order whose payment page can still be reached', () => {
    const noop = () => undefined
    const draw = (change: Partial<OrderRecord>) => renderToStaticMarkup(createElement(OrderRow, { order: { ...order, ...change }, today: '2026-12-23', expanded: false, onToggle: noop, onContinuePayment: noop }))
    expect(draw({ status: 'pending', canContinue: true })).toContain('继续支付')
    expect(draw({ status: 'pending', canContinue: false })).not.toContain('继续支付')
    expect(draw({ status: 'unknown', canContinue: false })).toContain('待确认')
    expect(draw({ currency: 'USD' })).toContain('$100.00')
    expect(draw({ amount: null })).not.toContain('¥0.00')
  })
})
