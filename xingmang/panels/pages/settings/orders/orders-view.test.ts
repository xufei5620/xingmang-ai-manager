import { describe, expect, it } from 'vitest'
import { sampleOrders } from '../../../fixtures/billing'
import { defaultOrdersFilter, filterOrders, isOrdersFiltered, summarizeOrders, type OrderRecord } from './orders-view'

const order: OrderRecord = { id: '1', kind: 'topup', planTitle: null, method: 'alipay', amount: 100, status: 'paid', day: '2026-12-20', time: '14:32', paidTime: '14:34', number: 'XM1', creditedAmount: 100, monthlyQuota: null, invoice: 'available' }

describe('orders', () => {
  it('counts only money that left Alipay or WeChat, so balance purchases are not counted twice', () => {
    expect(summarizeOrders([order, { ...order, method: 'balance' }, { ...order, method: null, kind: 'code' }, { ...order, status: 'pending' }])).toEqual({ paidAmount: 100, paidCount: 3 })
  })

  it('combines every filter and searches the number regardless of case', () => {
    const filter = { ...defaultOrdersFilter, range: { from: '2026-12-20', to: '2026-12-20' }, status: 'paid', kind: 'topup', search: ' xm1 ' } as const
    expect(filterOrders([order, { ...order, day: '2026-12-21' }, { ...order, number: 'XM2' }], filter, '2026-12-23')).toEqual([order])
    expect(isOrdersFiltered(filter)).toBe(true)
    expect(isOrdersFiltered(defaultOrdersFilter)).toBe(false)
    expect(filterOrders(sampleOrders, defaultOrdersFilter, '2026-12-23')).toHaveLength(sampleOrders.length)
  })
})
