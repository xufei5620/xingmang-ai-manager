import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { InvoiceOrder } from '../../../../core/invoice-contract'
import { buildInvoiceOverview } from '../../../fixtures/billing'
import { InvoicesPage } from './InvoicesPage'

const nothing = () => undefined

function draw(orders: ReadonlyArray<InvoiceOrder>, minimumMinor = 0): string {
  return renderToStaticMarkup(
    <InvoicesPage
      data={{ status: 'ready', overview: { ...buildInvoiceOverview(), orders, minimumMinor }, requests: [], hasMore: false }}
      today="2026-12-27"
      expandedId={null}
      busyRequestId={null}
      loadingMore={false}
      onExpand={nothing}
      onShowOrders={nothing}
      onCreate={nothing}
      onManageProfiles={nothing}
      onChangeType={nothing}
      onChangeEmail={nothing}
      onDownload={nothing}
      onSendToEmail={nothing}
      onWithdraw={nothing}
      onResubmit={nothing}
      onReissue={nothing}
      onRepeat={nothing}
      onCopy={nothing}
      onLoadMore={nothing}
      onRetry={nothing}
    />,
  )
}

describe('invoices page', () => {
  it('says the count is of orders that can be invoiced, not of all orders', () => {
    const [order] = buildInvoiceOverview().orders
    if (!order) throw new Error('missing sample')
    const orders: InvoiceOrder[] = [
      { ...order, orderRef: 'a', state: 'available', amountMinor: 5000 },
      { ...order, orderRef: 'b', state: 'available', amountMinor: 3000 },
      { ...order, orderRef: 'c', state: 'unavailable', amountMinor: 0 },
    ]
    const html = draw(orders)
    expect(html).toContain('2 笔可开票')
    expect(html).not.toContain('笔订单')
    expect(draw(orders, 10000)).toContain('还差 ¥20')
    expect(draw([])).toContain('暂无可开票订单')
  })

  it('says how many were credited by support, which the orders page never lists', () => {
    const [order] = buildInvoiceOverview().orders
    if (!order) throw new Error('missing sample')
    const made = (orderRef: string, kind: InvoiceOrder['kind'], state: InvoiceOrder['state'] = 'available'): InvoiceOrder => ({ ...order, orderRef, kind, state, amountMinor: 5000 })
    expect(draw([made('a', 'adjustment'), made('b', 'adjustment'), made('c', 'adjustment', 'issued')])).toContain('2 笔可开票，含客服入账 2 笔')
    expect(draw([made('a', 'topup'), made('b', 'adjustment')])).toContain('2 笔可开票，含客服入账 1 笔')
    for (const kind of ['topup', 'other'] as const) expect(draw([made('a', kind)])).not.toContain('客服入账')
  })

  it('keeps eligible support credits inspectable below the minimum without counting held or issued ones', () => {
    const [order] = buildInvoiceOverview().orders
    if (!order) throw new Error('missing sample')
    const credit: InvoiceOrder = { ...order, kind: 'adjustment', state: 'available', amountMinor: 525 }
    const excluded = (['held', 'issued', 'unavailable'] as const).map((state) => ({ ...credit, orderRef: state, state }))
    const html = draw([credit, ...excluded], 1000)
    expect(html).toContain('还差 ¥4.75 可开票')
    expect(html).toContain('含客服入账 1 笔')
    expect(html).toContain('查看明细')
    expect(html).not.toContain('1 笔可开票')
    expect(draw(excluded)).not.toContain('客服入账')
  })
})
