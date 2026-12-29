import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { settingTarget } from '../../../app/settings-search-context'
import { uiOk } from '../result'
import type { TopupOrder } from '../../../../core/billing-contract'
import type { InvoiceOverview } from '../../../../core/invoice-contract'
import type { PaymentSnapshot } from '../../../../core/payment-contract'
import { OrdersPage, type OrdersData } from '../../../pages/settings/orders/OrdersPage'
import { defaultOrdersFilter, filterOrders, refundStatuses, summarizeOrders, type OrderKind, type OrderRecord } from '../../../pages/settings/orders/orders-view'
import type { UiDomainApis } from '../../bridge'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { useLatestRequest } from '../../latest-request'
import { countPages } from '../../../pages/settings/records/pagination'
import { readResult } from '../../../pages/shared/read-result'
import { settle, useLoaded } from '../use-loaded'
import { copyText } from './copy'
import type {} from './domains'
import { InvoicesTab } from './InvoicesTab'
import { findInvoiceOrder, withholdRefundedOrders } from './mapping'
import { readAllOrders, toOrderRecords } from './orders-source'
import { paymentHistoryReview } from './payment-controller'
import { useToday } from './today'
import { useOlderOrders } from './use-older-orders'
import { revealPayment, useResumableOrders } from './use-payment'

/** 充值码的兑换不在订单接口里，查不到，筛选里不列。 */
const listedKinds: ReadonlyArray<OrderKind> = ['topup', 'subscription']

interface InvoiceTarget {
  readonly startOrderRef: string | null
  readonly showOrderRef: string | null
}

const settledStages: ReadonlySet<PaymentSnapshot['stage']> = new Set(['success', 'failed', 'expired'])

const noTarget: InvoiceTarget = { startOrderRef: null, showOrderRef: null }

/** 付款在别处有了结果，这里跟着变，订单也要重新读。 */
function useOrderPayments(payments: UiDomainApis['payments'] | null, onSettled: () => void, retryOrders: () => void, showToast: HostSettingsProps['showToast']) {
  const [payment, setPayment] = useState<PaymentSnapshot | null>(null)
  const [review, setReview] = useState<{ historyReview: string; current(): boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const confirming = useRef(false)
  const latest = useLatestRequest()
  const read = useCallback(() => {
    if (!payments) return
    const current = latest.begin()
    setBusy(true)
    void settle(() => payments.getCurrent()).then((result) => {
      if (!current()) return
      const historyReview = result.ok ? null : paymentHistoryReview(result.error)
      setBusy(false)
      setPayment(result.ok ? result.data : null)
      setReview(historyReview ? { historyReview, current } : null)
    })
  }, [payments, latest])
  useEffect(() => {
    setPayment(null)
    setReview(null)
    confirming.current = false
    setBusy(false)
    if (!payments) return undefined
    const unsubscribe = payments.subscribe((event) => {
      if (event.type !== 'payment-changed') return
      if (event.payment && settledStages.has(event.payment.stage)) onSettled()
      // 已收起的旧单也会在自动查询结束时发通知。通知里没有损坏记录的核对凭据，
      // 必须重新读。客户已经点过确认时等这次写完再读，不能把旧按钮提前放开。
      if (!event.payment || event.payment.acknowledged) {
        if (!event.payment) setPayment(null)
        if (!confirming.current) read()
        return
      }
      latest.invalidate()
      confirming.current = false
      setReview(null)
      setBusy(false)
      setPayment(event.payment)
    })
    read()
    return () => {
      latest.invalidate()
      unsubscribe()
    }
  }, [payments, onSettled, read, latest])

  async function confirm() {
    if (!payments || !review?.current()) return
    // 一点击就让这一次读到的按钮失效，连点、换人或新到账都不能沿用旧的核对。
    const current = latest.begin()
    confirming.current = true
    setBusy(true)
    const result = await settle(() => payments.acknowledge({ historyReview: review.historyReview }))
    if (!current()) return
    confirming.current = false
    setReview(null)
    if (result.ok) showToast({ text: '已恢复付款。如需付款，请重新下单。' })
    else {
      showToast({ text: result.error.customerMessage })
      // 原件有可能又变了。只重读，必须看到这次的订单后由客户再次确认。
      retryOrders()
    }
    read()
  }

  const resumable = useResumableOrders(payment, onSettled)
  return { resumable, historyReview: review ? { busy, onConfirm: () => void confirm() } : undefined }
}

function OrdersSettings(props: HostSettingsProps) {
  const { billing, domains, readyDomains, intent, showToast, openSection } = props
  const today = useToday()
  const invoice: UiDomainApis['invoice'] | null = readyDomains.includes('invoice') ? domains.invoice : null
  const payments: UiDomainApis['payments'] | null = readyDomains.includes('payments') ? domains.payments : null
  const load = useCallback(async (current: () => boolean) => {
    const capabilities = await readResult(() => billing.getCapabilities())
    if (!capabilities.ok) return capabilities
    const orders = await readAllOrders(billing, current)
    if (!orders.ok) return orders
    return uiOk({ ...orders.data, siteId: capabilities.data.siteId })
  }, [billing])
  const { data: loaded, refresh: refreshOrders, refreshFailure, retry } = useLoaded(load, { timeout: 'per-page' })

  const value = loaded.status === 'ready' ? loaded.value : null
  const knownOrders = useRef<readonly TopupOrder[]>([])
  knownOrders.current = value?.orders ?? knownOrders.current

  const [fresh, setFresh] = useState<InvoiceOverview | null>(null)
  /** 第一次读和后台重读共用一个号，晚回来的旧结果不能盖掉新的。 */
  const latestOverview = useLatestRequest()
  const loadOverview = useCallback(async () => {
    if (!invoice) return uiOk(null)
    const current = latestOverview.begin()
    const result = await invoice.getOverview()
    if (result.ok && current()) setFresh(result.data)
    return result
  }, [invoice, latestOverview])
  const { data: readOverview, retry: retryOverview } = useLoaded<InvoiceOverview | null, string>(loadOverview)
  const refreshOverview = useCallback(async () => {
    if (!invoice) return null
    const current = latestOverview.begin()
    const result = await settle(() => invoice.getOverview())
    if (!result.ok || !current()) return null
    setFresh(result.data)
    return withholdRefundedOrders(result.data, knownOrders.current)
  }, [invoice, latestOverview])
  const onSettled = useCallback(() => {
    refreshOrders()
    void refreshOverview()
  }, [refreshOrders, refreshOverview])
  const { resumable, historyReview } = useOrderPayments(payments, onSettled, retry, showToast)
  const reopening = useRef(false)
  const latestReopen = useLatestRequest()
  // 客户又下了一单以后，前一单在后台到账不会再报付款变动，只有余额会变。
  useEffect(() => billing.subscribe((event) => { if (event.type === 'balance-changed') onSettled() }), [billing, onSettled])
  // 第一次没读到，后来付完款重读到了，也用读到的。
  const reported = fresh ?? (readOverview.status === 'ready' ? readOverview.value : null)
  const overview = useMemo(() => reported && withholdRefundedOrders(reported, value?.orders ?? []), [reported, value])

  const searchTarget = useContext(settingTarget)
  const showInvoiceTab = intent ? intent.kind === 'invoice-order' || intent.kind === 'show-invoices' : searchTarget?.tab === 'invoices'
  const [tab, setTab] = useState<'orders' | 'invoices'>(invoice && showInvoiceTab ? 'invoices' : 'orders')
  const [target, setTarget] = useState(noTarget)
  const [filter, setFilter] = useState(intent?.kind === 'show-order' ? { ...defaultOrdersFilter, search: intent.tradeNo } : defaultOrdersFilter)
  const [expandedId, setExpandedId] = useState(intent?.kind === 'show-order' ? intent.tradeNo : null)

  const orders = useMemo(() => (value ? toOrderRecords(value.orders, value.siteId, resumable, overview?.orders) : []), [value, overview, resumable])
  const nearby = filterOrders(orders, filter, today)
  const search = filter.search.trim()
  // 手上只有最近的那些，搜的单号又不在里面，才去站点找。历史账号的站点不认单号搜索，问了也没用。
  const wanted = !refreshFailure && value?.partial && value.siteId === 'xm' && search !== '' && !orders.some(({ number }) => number.toUpperCase().includes(search.toUpperCase())) ? search : null
  const { data: older, retry: retrySearch } = useOlderOrders(billing, wanted)
  const olderOrders = older.status === 'ready' ? older.value : []
  const filtered = wanted !== null && value ? filterOrders(toOrderRecords(olderOrders, value.siteId, resumable, overview?.orders), filter, today) : nearby
  // 重新读过以后可能少了几笔，停在没有的那一页会是空的，退到最后一页。
  const start = (Math.min(filter.page, countPages(filtered.length, filter.pageSize)) - 1) * filter.pageSize
  // 到账后没能核实整份名单，就不能再按旧的待支付状态操作，也不能用旧的空列表说没有订单。
  const data: OrdersData = loaded.status !== 'ready' ? loaded
    : refreshFailure ? { status: 'failed', message: `之前的订单状态和合计尚未核实。${refreshFailure}` }
    : older.status !== 'ready' ? older
    : { status: 'ready', orders: filtered.slice(start, start + filter.pageSize), total: filtered.length, summary: summarizeOrders(filtered), hasAny: orders.length > 0, recentOnly: loaded.value.partial ? loaded.value.orders.length : undefined }

  // 付完款直接点“开发票”过来的，要等能开的订单读到了才知道是哪一笔。
  const paidTradeNo = intent?.kind === 'invoice-order' ? intent.tradeNo : null
  const paidOrder = paidTradeNo === null ? undefined : overview?.orders.find(({ tradeNo }) => tradeNo === paidTradeNo)
  // 订单还没读到就不知道哪几笔退过款，等一等再列。订单读不到的，照开票服务说的来。
  const invoicesReady = overview !== null && loaded.status !== 'loading'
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
    const original = [...(value?.orders ?? []), ...olderOrders].find(({ id, tradeNo }) => (tradeNo || String(id)) === order.id)
    const match = original && overview ? findInvoiceOrder(original, overview.orders) : undefined
    if (match) showInvoices(match.state === 'available' ? { ...noTarget, startOrderRef: match.orderRef } : { ...noTarget, showOrderRef: match.orderRef })
  }

  /** 只回到原来那一单，绝不在这里另下一单。结果在付款那一页看。 */
  async function continuePayment(order: OrderRecord) {
    if (!payments || reopening.current) return
    reopening.current = true
    const current = latestReopen.begin()
    const reopened = await settle(() => payments.reopen({ tradeNo: order.number }))
    reopening.current = false
    if (!current()) return
    if (!reopened.ok) return showToast({ text: reopened.error.customerMessage })
    if (reopened.data.tradeNo !== order.number) return showToast({ text: '订单已变化，请重新选择。' })
    revealPayment(payments, reopened.data.tradeNo)
    openSection(reopened.data.kind === 'subscription' ? 'subscription' : 'recharge')
  }

  if (tab === 'invoices' && invoice) {
    return (
      <InvoicesTab
        invoice={invoice}
        overview={invoicesReady ? { status: 'ready', value: overview } : readOverview.status === 'failed' ? readOverview : { status: 'loading' }}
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
      historyReview={historyReview}
      filter={filter}
      kinds={listedKinds}
      extraStatuses={value?.siteId === 'api' ? refundStatuses : undefined}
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
      onRetry={loaded.status === 'ready' && !refreshFailure && older.status === 'failed' ? retrySearch : retry}
    />
  )
}

export const ordersSettings = defineSettingsPage({ section: 'orders', requires: [], Page: OrdersSettings })
