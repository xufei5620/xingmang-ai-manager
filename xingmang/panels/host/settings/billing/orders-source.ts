import type { InvoiceOrder } from '../../../../core/invoice-contract'
import type { BillingCapabilities, BillingDomainService, BillingErrorCode, TopupOrder } from '../../../../core/billing-contract'
import type { UiResult } from '../../../../core/common'
import { uiOk } from '../result'
import type { OrderRecord } from '../../../pages/settings/orders/orders-view'
import { toOrderRecord } from './mapping'

const pageSize = 100
const mostPages = 20

export interface AllOrders {
  readonly orders: readonly TopupOrder[]
  /** 订单多到没读完，手上只有最近的这些。合计和搜索都只算这些，页面上要写明。 */
  readonly partial: boolean
}

/** 站点只能按订单号搜，日期、类型、状态的筛选和合计要全部读到才算得准。最多读 2000 笔。 */
export async function readAllOrders(billing: Pick<BillingDomainService, 'topup'>): Promise<UiResult<AllOrders, BillingErrorCode>> {
  const orders = new Map<number, TopupOrder>()
  let partial = true
  for (let page = 1; page <= mostPages; page += 1) {
    const result = await billing.topup.listTopupOrders({ page, pageSize })
    if (!result.ok) return result
    for (const order of result.data.orders) orders.set(order.id, order)
    if (result.data.orders.length === 0 || page * result.data.pageSize >= result.data.total) {
      partial = false
      break
    }
  }
  return uiOk({ orders: [...orders.values()], partial })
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

/** openTradeNo 是还能回到付款页的那一单，别的待支付订单都接不上了。 */
export function toOrderRecords(orders: readonly TopupOrder[], siteId: BillingCapabilities['siteId'], openTradeNo: string | null, invoiceOrders: readonly InvoiceOrder[] = []): OrderRecord[] {
  return [...orders]
    .filter(({ createdAt }) => Number.isFinite(Date.parse(createdAt)))
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.id - left.id)
    .map((order) => toOrderRecord(order, siteId, invoiceOrders, openTradeNo))
}
