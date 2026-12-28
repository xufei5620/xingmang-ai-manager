import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { PaymentDialog } from './PaymentDialog'
import { PayTwiceDialog } from './PayTwiceDialog'
import type { PaymentRecord } from './payment-view'
import { estimateTextWidth } from './PurchaseParts'

vi.mock('../../../ui/Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => children }))

const payment: PaymentRecord = {
  stage: 'waiting', method: 'alipay', methodLabel: '支付宝', payable: null, payableCurrency: null, tradeNo: 'ORDER1',
  purpose: { kind: 'topup', credited: 25, currency: 'USD', newBalance: null },
}

function noop() {}

function renderDialogs(record: PaymentRecord, canReopen = true) {
  return [
    renderToStaticMarkup(<PaymentDialog payment={record} canReopen={canReopen} busy={false} onClose={noop} onCopy={noop} onReopen={noop} onConfirm={noop} onPayAgain={noop} onCheckAgain={noop} onShowOrders={noop} />),
    renderToStaticMarkup(<PayTwiceDialog payment={record} onCopy={noop} onCancel={noop} onPayAnyway={noop} />),
  ]
}

describe('online payment amounts', () => {
  it.each([
    [17.64, 'CNY', '原报价 ¥17.64', '多付 ¥0.36'],
    [18.01, 'CNY', '原报价 ¥18.01', '少付 ¥0.01'],
    [3.15, 'USD', '原报价 $3.15', '币种已变'],
  ] as const)('shows the actual price and compares only like currencies with %s %s', (amount, currency, quote, difference) => {
    const [html] = renderDialogs({ ...payment, stage: 'unconfirmed', payable: 18, payableCurrency: 'CNY', confirmation: { quoted: { amount, currency } } })
    expect(html).toContain('应付金额已变化')
    expect(html).toContain(quote)
    expect(html).toContain('¥18.00')
    expect(html).toContain(difference)
    if (currency === 'USD') expect(html).not.toMatch(/多付|少付/)
    expect(html).toContain('确认并打开支付窗口')
    expect(html).toContain('暂不支付')
    expect(html).not.toMatch(/重新查询|重新支付|暂未确认到账/)
  })

  it('states the yuan charge without claiming a price change for the same numeric plan price', () => {
    const [html] = renderDialogs({
      ...payment, stage: 'unconfirmed', payable: 10, payableCurrency: 'CNY', confirmation: { quoted: { amount: 10, currency: 'USD' } },
      purpose: { kind: 'subscription', planTitle: '套餐一', quotaLabel: '额度', quota: '不限', endsLabel: null },
    })
    expect(html).toContain('本单按人民币收取 ¥10.00')
    expect(html).toContain('原报价 $10.00')
    expect(html).toContain('确认并打开支付窗口')
    expect(html).toContain('暂不支付')
    expect(html).not.toMatch(/变化|已变|多付|少付/)
  })

  it('explains why a new order is on hold and never invents a quote or a currency', () => {
    const [html] = renderDialogs({ ...payment, stage: 'unconfirmed', confirmation: { quoted: null } })
    expect(html).toContain('上一笔付款有了新结果')
    expect(html).toContain('以付款页为准')
    expect(html).toContain('确认并打开支付窗口')
    expect(html).not.toMatch(/原报价|[¥$]|多付|少付/)
  })

  it('distinguishes an unopened order from a closed checkout after restart', () => {
    const record: PaymentRecord = { ...payment, stage: 'unconfirmed', confirmation: { quoted: { amount: 18, currency: 'CNY' } } }
    const [html] = renderDialogs(record, false)
    expect(html).toContain('尚未打开支付窗口')
    expect(html).toContain('原报价 ¥18.00')
    expect(html).toContain('重新查询')
    expect(html).not.toMatch(/支付窗口已关闭|确认并打开支付窗口|重新支付/)
  })

  it('never offers a payment confirmation once the order is settled or cannot reopen', () => {
    const record = { ...payment, stage: 'unconfirmed' as const, confirmation: { quoted: null } }
    const [done] = renderDialogs({ ...record, stage: 'success' })
    const [stale] = renderDialogs(record, false)
    expect(done).toContain('充值成功')
    expect(stale).toContain('重新查询')
    for (const html of [done, stale]) expect(html).not.toContain('确认并打开支付窗口')
  })

  it('refers to the checkout instead of falling back to the credit or a guessed price', () => {
    for (const html of renderDialogs(payment)) {
      expect(html).toContain('以付款页为准')
      expect(html).not.toMatch(/[¥$]25/)
    }
    for (const html of renderDialogs({ ...payment, method: 'balance' })) expect(html).not.toContain('以付款页为准')
  })

  it('says what arrives and how much of it was given, only when both are known', () => {
    const topup = { kind: 'topup', credited: 220, currency: 'USD', newBalance: null } as const
    const paid = { ...payment, payable: 200, payableCurrency: 'CNY' as const }
    expect(renderDialogs({ ...paid, purpose: { ...topup, bonus: 20 } })[0]).toContain('到账 $220.00，含赠送 $20.00')
    expect(renderDialogs({ ...paid, purpose: topup })[0]).toContain('到账 $220.00<')
    expect(renderDialogs({ ...paid, purpose: { ...topup, credited: null } })[0]).not.toContain('到账')
    expect(renderDialogs({ ...paid, stage: 'success', purpose: { ...topup, bonus: 20, newBalance: 230 } })[0]).toContain('已到账 $220.00，含赠送 $20.00')
  })

  it.each([['USD', '$3.15'], ['CNY', '¥3.15']] as const)('shows the actual %s price in both dialogs', (payableCurrency, price) => {
    for (const html of renderDialogs({ ...payment, payable: 3.15, payableCurrency })) {
      expect(html).toContain(price)
      expect(html).not.toContain('以付款页为准')
    }
  })
})

describe('the balance on the payment panel', () => {
  it('leaves room for every digit and counts a Chinese character as a full square', () => {
    expect(estimateTextWidth('$128.50')).toBe(4.29)
    expect(estimateTextWidth('$1,234,567.80')).toBe(7.59)
    expect(estimateTextWidth('暂未读到')).toBe(4)
  })
})
