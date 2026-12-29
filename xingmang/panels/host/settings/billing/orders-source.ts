import type { InvoiceOrder } from '../../../../core/invoice-contract'
import type { PaymentSnapshot } from '../../../../core/payment-contract'
import type { BillingCapabilities, BillingDomainService, BillingErrorCode, TopupOrder } from '../../../../core/billing-contract'
import type { UiResult } from '../../../../core/common'
import { uiOk } from '../result'
import { readResult } from '../../../pages/shared/read-result'
import type { OrderRecord } from '../../../pages/settings/orders/orders-view'
import { toOrderRecord } from './mapping'

const pageSize = 100
const mostPages = 20

export interface AllOrders {
  readonly orders: readonly TopupOrder[]
  readonly paymentNeedsReview?: true
  /** 订单多到没读完，手上只有最近的这些。合计和搜索都只算这些，页面上要写明。 */
  readonly partial: boolean
}

/** 站点只能按订单号搜，日期、类型、状态的筛选和合计要全部读到才算得准。最多读 2000 笔。 */
export async function readAllOrders(billing: Pick<BillingDomainService, 'topup'>, current: () => boolean = () => true): Promise<UiResult<AllOrders>> {
  const orders = new Map<number, TopupOrder>()
  let partial = true
  let paymentNeedsReview = false
  for (let page = 1; page <= mostPages; page += 1) {
    if (!current()) return { ok: false, error: { code: 'STALE', customerMessage: '订单已重新读取。', retryable: false } }
    const result = await readResult(() => billing.topup.listTopupOrders({ page, pageSize }))
    if (!result.ok) return result
    if (result.data.paymentNeedsReview) paymentNeedsReview = true
    for (const order of result.data.orders) orders.set(order.id, order)
    if (result.data.orders.length === 0 || page * result.data.pageSize >= result.data.total) {
      partial = false
      break
    }
  }
  return uiOk({ orders: [...orders.values()], partial, ...(paymentNeedsReview && { paymentNeedsReview: true as const }) })
}

/** 没读全时按订单号去找更早的那一笔。站点要整个单号对上才给，认不得搜索词的会把第一页原样回来，所以再核一遍。 */
export async function findOlderOrders(billing: Pick<BillingDomainService, 'topup'>, tradeNo: string): Promise<UiResult<readonly TopupOrder[], BillingErrorCode>> {
  const result = await billing.topup.listTopupOrders({ page: 1, pageSize: 20, keyword: tradeNo })
  return result.ok ? uiOk(result.data.orders.filter((order) => order.tradeNo.toUpperCase() === tradeNo.toUpperCase())) : result
}

export async function readRecentOrders(billing: Pick<BillingDomainService, 'topup'>): Promise<UiResult<readonly TopupOrder[], BillingErrorCode>> {
  const result = await billing.topup.listTopupOrders({ page: 1, pageSize: 20 })
  return result.ok ? uiOk(result.data.orders) : result
}

/** 站点说待支付还不够，主程序还得认得这一单，能让客户继续核对。 */
export function openTradeNos(payment: PaymentSnapshot | null): ReadonlySet<string> {
  const numbers = new Set(payment?.otherConfirmableTradeNos)
  if (payment?.canReopen) numbers.add(payment.tradeNo)
  return numbers
}

export function toOrderRecords(orders: readonly TopupOrder[], siteId: BillingCapabilities['siteId'], resumable: ReadonlySet<string> | null, invoiceOrders: readonly InvoiceOrder[] = []): OrderRecord[] {
  return [...orders]
    .filter(({ createdAt }) => Number.isFinite(Date.parse(createdAt)))
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.id - left.id)
    .map((order) => toOrderRecord(order, siteId, invoiceOrders, resumable?.has(order.tradeNo) ? order.tradeNo : null))
}
