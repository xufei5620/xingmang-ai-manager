import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { PaymentDialog } from './PaymentDialog'
import { PayTwiceDialog } from './PayTwiceDialog'
import type { PaymentRecord } from './payment-view'

vi.mock('../../../ui/Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => children }))

const payment: PaymentRecord = {
  stage: 'waiting', method: 'alipay', methodLabel: '支付宝', payable: null, payableCurrency: null, tradeNo: 'ORDER1',
  purpose: { kind: 'topup', credited: 25, currency: 'USD', newBalance: null },
}

function noop() {}

function renderDialogs(record: PaymentRecord) {
  return [
    renderToStaticMarkup(<PaymentDialog payment={record} canReopen busy={false} onClose={noop} onCopy={noop} onReopen={noop} onPayAgain={noop} onCheckAgain={noop} onShowOrders={noop} />),
    renderToStaticMarkup(<PayTwiceDialog payment={record} onCopy={noop} onCancel={noop} onPayAnyway={noop} />),
  ]
}

describe('online payment amounts', () => {
  it('refers to the checkout instead of falling back to the credit or a guessed price', () => {
    for (const html of renderDialogs(payment)) {
      expect(html).toContain('以付款页为准')
      expect(html).not.toMatch(/[¥$]25/)
    }
    for (const html of renderDialogs({ ...payment, method: 'balance' })) expect(html).not.toContain('以付款页为准')
  })

  it.each([['USD', '$3.15'], ['CNY', '¥3.15']] as const)('shows the actual %s price in both dialogs', (payableCurrency, price) => {
    for (const html of renderDialogs({ ...payment, payable: 3.15, payableCurrency })) {
      expect(html).toContain(price)
      expect(html).not.toContain('以付款页为准')
    }
  })
})
