import type { InvoiceOrder, InvoiceProfile, InvoiceProfileDetailField, InvoiceRequest, InvoiceRequestStatus, InvoiceType } from '../../../../core/invoice-contract'
import { toLocalDay, type Day } from '../records/calendar'
import type { StateTone } from '../records/RecordParts'

export const invoiceTypeLabels: Readonly<Record<InvoiceType, string>> = { ordinary: '普通发票', special: '专用发票' }

export const invoiceStatuses: Readonly<Record<InvoiceRequestStatus, { label: string; tone: StateTone }>> = {
  'pending-review': { label: '待审核', tone: 'waiting' },
  approved: { label: '已通过', tone: 'passed' },
  issued: { label: '已开具', tone: 'success' },
  'needs-changes': { label: '需修改', tone: 'attention' },
  rejected: { label: '未通过', tone: 'danger' },
  withdrawn: { label: '已撤回', tone: 'off' },
  voided: { label: '已作废', tone: 'off' },
  'credit-noted': { label: '已红冲', tone: 'off' },
  unknown: { label: '待确认', tone: 'waiting' },
}

export const profileFieldLabels: Readonly<Record<InvoiceProfileDetailField, string>> = {
  address: '注册地址',
  phone: '注册电话',
  bankName: '开户银行',
  bankAccount: '银行账号',
}

export function hasIssuedNumber({ status, invoiceNumber }: InvoiceRequest): boolean {
  return invoiceNumber !== null && (status === 'issued' || status === 'voided' || status === 'credit-noted')
}

/** 专用发票只给企业抬头开，还要把服务端点名的几栏填齐。 */
export function canUseSpecialInvoice(profile: InvoiceProfile | null, required: ReadonlyArray<InvoiceProfileDetailField>): boolean {
  return profile !== null && profile.kind === 'business' && profile.taxId !== '' && required.every((field) => profile[field] !== '')
}

export function isValidEmail(email: string): boolean {
  return /^\S+@\S+\.\S+$/.test(email)
}

export function sumOrders(orders: ReadonlyArray<InvoiceOrder>): number {
  return orders.reduce((sum, { amountMinor }) => sum + amountMinor, 0)
}

export function listAvailableOrders(orders: ReadonlyArray<InvoiceOrder>): ReadonlyArray<InvoiceOrder> {
  return orders.filter(({ state }) => state === 'available').sort((left, right) => right.occurredAt.localeCompare(left.occurredAt))
}

export interface InvoiceOrderMonth {
  /** 'YYYY-MM' */
  key: string
  label: string
  orders: ReadonlyArray<InvoiceOrder>
}

/** 新的月份排前面；不是今年的写上年份。 */
export function groupOrdersByMonth(orders: ReadonlyArray<InvoiceOrder>, today: Day): ReadonlyArray<InvoiceOrderMonth> {
  const months = new Map<string, InvoiceOrder[]>()
  for (const order of orders) {
    const key = toLocalDay(order.occurredAt).slice(0, 7)
    months.set(key, [...months.get(key) ?? [], order])
  }
  return [...months].sort(([left], [right]) => right.localeCompare(left)).map(([key, monthOrders]) => {
    const [year, month] = key.split('-')
    return { key, orders: monthOrders, label: `${year === today.slice(0, 4) ? '' : `${year} 年 `}${Number(month)} 月` }
  })
}

const orderKindLabels: Readonly<Record<InvoiceOrder['kind'], string>> = { topup: '充值', subscription: '订阅', adjustment: '客服入账', other: '其他' }

/** 客服入账不是客户下的单，「订单」页里没有，要写明，不然两页的笔数对不上。 */
export function summarizeAvailableOrders(available: ReadonlyArray<InvoiceOrder>, enough: boolean) {
  const adjustments = available.filter(({ kind }) => kind === 'adjustment')
  const count = enough ? `${available.length} 笔可开票` : `共 ${available.length} 笔`
  const label = adjustments.length > 0 ? `${count}，含${orderKindLabels.adjustment} ${adjustments.length} 笔` : count
  return { label, adjustments }
}

export function describeInvoiceOrder({ kind, planTitle }: InvoiceOrder): string {
  return planTitle ? `${orderKindLabels[kind]} · ${planTitle}` : orderKindLabels[kind]
}
