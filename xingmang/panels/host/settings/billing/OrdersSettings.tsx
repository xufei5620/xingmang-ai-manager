import { useCallback, useMemo, useRef, useState } from 'react'
import { uiOk } from '../../../../core/common'
import type { InvoiceOverview } from '../../../../core/invoice-contract'
import { OrdersPage, type OrdersData } from '../../../pages/settings/orders/OrdersPage'
import { defaultOrdersFilter, filterOrders, summarizeOrders, type OrderKind, type OrderRecord } from '../../../pages/settings/orders/orders-view'
import type { UiDomainApis } from '../../bridge'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { settle, useLoaded } from '../use-loaded'
import { copyText } from './copy'
import type {} from './domains'
import { InvoicesTab } from './InvoicesTab'
import { findInvoiceOrder } from './mapping'
import { readAllOrders, toOrderRecords } from './orders-source'
import { useToday } from './today'

/** 充值码的兑换不在订单接口里，查不到，筛选里不列。 */
const listedKinds: ReadonlyArray<OrderKind> = ['topup', 'subscription']

interface InvoiceTarget {
  readonly startOrderRef: string | null
  readonly showOrderRef: string | null
}

const noTarget: InvoiceTarget = { startOrderRef: null, showOrderRef: null }

function OrdersSettings(props: HostSettingsProps) {
  const { billing, domains, readyDomains, intent, showToast, openSection } = props
  const today = useToday()
  const invoice: UiDomainApis['invoice'] | null = readyDomains.includes('invoice') ? domains.invoice : null
  const load = useCallback(async () => {
    const [orders, capabilities] = await Promise.all([readAllOrders(billing), billing.getCapabilities()])
    if (!orders.ok) return orders
    if (!capabilities.ok) return capabilities
    return uiOk({ orders: orders.data, siteId: capabilities.data.siteId })
  }, [billing])
  const { data: loaded, retry } = useLoaded(load)

  const [fresh, setFresh] = useState<InvoiceOverview | null>(null)
  const loadOverview = useCallback(async () => {
    if (!invoice) return uiOk(null)
    const result = await invoice.getOverview()
    if (result.ok) setFresh(result.data)
    return result
  }, [invoice])
  const { data: readOverview, retry: retryOverview } = useLoaded<InvoiceOverview | null, string>(loadOverview)
  const refreshes = useRef(0)
  const refreshOverview = useCallback(async () => {
    if (!invoice) return null
    const id = refreshes.current += 1
    const result = await settle(() => invoice.getOverview())
    if (!result.ok || id !== refreshes.current) return null
    setFresh(result.data)
    return result.data
  }, [invoice])
  const overview = readOverview.status === 'ready' ? fresh ?? readOverview.value : null

  const [tab, setTab] = useState<'orders' | 'invoices'>(invoice && (intent?.kind === 'invoice-order' || intent?.kind === 'show-invoices') ? 'invoices' : 'orders')
  const [target, setTarget] = useState(noTarget)
  const [filter, setFilter] = useState(intent?.kind === 'show-order' ? { ...defaultOrdersFilter, search: intent.tradeNo } : defaultOrdersFilter)
  const [expandedId, setExpandedId] = useState(intent?.kind === 'show-order' ? intent.tradeNo : null)

  const value = loaded.status === 'ready' ? loaded.value : null
  const orders = useMemo(() => (value ? toOrderRecords(value.orders, value.siteId, overview?.orders) : []), [value, overview])
  const filtered = filterOrders(orders, filter, today)
  const start = (filter.page - 1) * filter.pageSize
  const data: OrdersData = value
    ? { status: 'ready', orders: filtered.slice(start, start + filter.pageSize), total: filtered.length, summary: summarizeOrders(filtered), hasAny: orders.length > 0 }
    : { status: loaded.status === 'failed' ? 'failed' : 'loading' }

  // 付完款直接点“开发票”过来的，要等能开的订单读到了才知道是哪一笔。
  const paidTradeNo = intent?.kind === 'invoice-order' ? intent.tradeNo : null
  const paidOrder = paidTradeNo === null ? undefined : overview?.orders.find(({ tradeNo }) => tradeNo === paidTradeNo)
  const startOrderRef = target.startOrderRef ?? (paidOrder?.state === 'available' ? paidOrder.orderRef : null)

  function showInvoices(next: InvoiceTarget) {
    if (invoice) {
      setTarget(next)
      return setTab('invoices')
    }
    // 新的开票还没接通时，照旧打开原来的开票窗口。
    void settle(() => billing.topup.openInvoicePortal()).then((result) => { if (!result.ok) showToast({ text: result.error.customerMessage }) })
  }

  function openOrderInvoice(order: OrderRecord) {
    const original = value?.orders.find(({ id, tradeNo }) => (tradeNo || String(id)) === order.id)
    const match = original && overview ? findInvoiceOrder(original, overview.orders) : undefined
    if (match) showInvoices(match.state === 'available' ? { ...noTarget, startOrderRef: match.orderRef } : { ...noTarget, showOrderRef: match.orderRef })
  }

  async function continuePayment(order: OrderRecord) {
    // 还能回到原来那一单的，回去就行；回不去的把金额先选好，让客户看过再付。
    const current = readyDomains.includes('payments') ? await settle(() => domains.payments.getCurrent()) : null
    if (current?.ok && current.data?.tradeNo === order.number && current.data.canReopen) {
      const reopened = await settle(() => domains.payments.reopen({ tradeNo: order.number }))
      if (!reopened.ok) showToast({ text: reopened.error.customerMessage })
      return openSection(order.kind === 'subscription' ? 'subscription' : 'recharge')
    }
    const original = value?.orders.find(({ tradeNo }) => tradeNo === order.number)
    if (order.kind === 'subscription' || !original) return openSection(order.kind === 'subscription' ? 'subscription' : 'recharge')
    openSection('recharge', { kind: 'prefill-topup', amount: original.amount, methodId: original.paymentMethod })
  }

  if (tab === 'invoices' && invoice) {
    return (
      <InvoicesTab
        invoice={invoice}
        overview={overview ? { status: 'ready', value: overview } : readOverview.status === 'failed' ? readOverview : { status: 'loading' }}
        today={today}
        startOrderRef={startOrderRef}
        showOrderRef={target.showOrderRef}
        refreshOverview={refreshOverview}
        retryOverview={retryOverview}
        onShowOrders={() => { setTarget(noTarget); setTab('orders') }}
        showToast={showToast}
      />
    )
  }
  return (
    <OrdersPage
      data={data}
      filter={filter}
      kinds={listedKinds}
      today={today}
      earliest={orders.at(-1)?.day ?? today}
      expandedId={expandedId}
      onExpand={setExpandedId}
      onFilterChange={setFilter}
      onShowInvoices={() => showInvoices(noTarget)}
      onRecharge={() => openSection('recharge')}
      onContinuePayment={(order) => void continuePayment(order)}
      onOpenInvoice={openOrderInvoice}
      onCopy={(text) => copyText(text, showToast)}
      onRetry={retry}
    />
  )
}

export const ordersSettings = defineSettingsPage({ section: 'orders', requires: [], Page: OrdersSettings })
