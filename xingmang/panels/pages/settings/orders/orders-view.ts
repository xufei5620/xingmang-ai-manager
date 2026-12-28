import { describeFullDay, describeRecentDay, resolveDayRange, type Day, type DayRange } from '../records/calendar'
import type { Currency } from '../records/money'
import type { StateTone } from '../records/RecordParts'

export type OrderKind = 'topup' | 'subscription' | 'code'
export type OrderStatus = 'paid' | 'pending' | 'expired' | 'failed' | 'unknown' | 'refunding' | 'partially-refunded' | 'refunded'
export type OrderPaymentMethod = 'alipay' | 'wechat' | 'balance' | 'other'

/** 一笔订单。金额单位是元，时间是客户电脑上的。 */
export interface OrderRecord {
  id: string
  kind: OrderKind
  /** 买的哪个套餐，名字照站点返回的写。 */
  planTitle: string | null
  /** 用充值码兑换的没有支付方式，是 null。 */
  method: OrderPaymentMethod | null
  /** 实付和币种不齐的历史订单以付款页为准。 */
  amount: number | null
  currency: Currency | null
  status: OrderStatus
  /** 待支付的这一单还能不能回到原来的付款页。不能的不出“继续支付”。 */
  canContinue: boolean
  day: Day
  time: string
  paidTime: string | null
  /** 订单号或兑换编号。 */
  number: string
  creditedAmount: number | null
  /** 到账金额和每月额度用的货币。 */
  creditCurrency: Currency
  monthlyQuota: number | null
  /** 能不能去开发票：available 可以开，issued 开过或正在开，none 开不了。 */
  invoice: 'available' | 'issued' | 'none'
}

export interface OrdersFilter {
  range: DayRange
  kind: OrderKind | null
  status: OrderStatus | null
  search: string
  page: number
  pageSize: number
}

export const defaultOrdersFilter: OrdersFilter = { range: { preset: 'all' }, kind: null, status: null, search: '', page: 1, pageSize: 20 }

export const orderKindLabels: Readonly<Record<OrderKind, string>> = { topup: '充值', subscription: '订阅', code: '充值码' }

export const orderStatuses: Readonly<Record<OrderStatus, { label: string; tone: StateTone }>> = {
  paid: { label: '已支付', tone: 'success' },
  pending: { label: '待支付', tone: 'attention' },
  expired: { label: '已过期', tone: 'waiting' },
  failed: { label: '支付失败', tone: 'danger' },
  unknown: { label: '待确认', tone: 'waiting' },
  refunding: { label: '退款中', tone: 'attention' },
  'partially-refunded': { label: '部分退款', tone: 'waiting' },
  refunded: { label: '已退款', tone: 'waiting' },
}

/** 付过又退的。不能继续支付、不能开票，也不算进已付。 */
export const refundStatuses: ReadonlyArray<OrderStatus> = ['refunding', 'partially-refunded', 'refunded']

export function isOrdersFiltered({ range, kind, status, search }: OrdersFilter): boolean {
  return !('preset' in range && range.preset === 'all') || kind !== null || status !== null || search !== ''
}

export function filterOrders(orders: ReadonlyArray<OrderRecord>, { range, kind, status, search }: OrdersFilter, today: Day): ReadonlyArray<OrderRecord> {
  const span = resolveDayRange(range, today)
  const wanted = search.trim().toUpperCase()
  return orders.filter((order) => (!span || (order.day >= span.from && order.day <= span.to))
    && (kind === null || order.kind === kind)
    && (status === null || order.status === status)
    && (wanted === '' || order.number.toUpperCase().includes(wanted)))
}

/** 一年以前的要写年份，窄窗口放不下钟点；钟点展开以后看得到。 */
export function describeOrderTime({ day, time }: Pick<OrderRecord, 'day' | 'time'>, today: Day, dayOnly = false): string {
  const label = describeRecentDay(day, today)
  return dayOnly || label === describeFullDay(day) ? label : `${label} ${time}`
}

export interface OrdersSummary {
  /** 在线支付的实付合计。充值码和用余额买的不算，免得同一笔钱算两遍。 */
  paidAmount: number | null
  /** 原来的汇总只记人民币。混合币种或缺实付时不报合计。 */
  paidCurrency?: Currency
  paidCount: number
}

export function summarizeOrders(orders: ReadonlyArray<OrderRecord>): OrdersSummary {
  const paidCount = orders.filter(({ status }) => status === 'paid').length
  // 渠道没有对应的图标，也可能是有实付金额的在线订单。
  const online = orders.filter(({ kind, method }) => kind !== 'code' && method !== 'balance')
  const paid = online.filter(({ status }) => status === 'paid')
  // 全是未付款的订单时，也不能替未知币种或美元订单写出 ¥0.00。
  if (paid.length === 0) return { paidCount, paidAmount: online.every(({ currency }) => currency === 'CNY') ? 0 : null }
  const currency = paid[0].currency
  let paidAmount = 0
  for (const order of paid) {
    if (!currency || order.currency !== currency || order.amount === null) return { paidCount, paidAmount: null }
    paidAmount += order.amount
  }
  return { paidCount, paidAmount, ...(currency === 'USD' && { paidCurrency: currency }) }
}
