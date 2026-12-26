import { isRecord } from '../input-guards'

export type InvoiceType = 'ordinary' | 'special'
export type InvoiceRequestStatus = 'pending-review' | 'approved' | 'issued' | 'needs-changes' | 'rejected' | 'withdrawn' | 'voided' | 'credit-noted' | 'unknown'

export interface InvoiceOrder {
  orderRef: string
  kind: 'topup' | 'subscription' | 'adjustment' | 'other'
  state: 'available' | 'held' | 'issued' | 'unavailable'
  planTitle: null
  amountMinor: number
  occurredAt: string
  tradeNo: string | null
  topupOrderId: number | null
}
export interface InvoiceProfile {
  id: string
  kind: 'business' | 'personal'
  title: string
  taxId: string
  email: string
  address: string
  phone: string
  bankName: string
  bankAccount: string
  revision: number
}
export interface InvoiceRequest {
  id: string
  status: InvoiceRequestStatus
  type: InvoiceType | null
  title: string
  taxId: string
  email: string
  amountMinor: number
  orderRefs: string[]
  invoiceNumber: string | null
  hasDocument: boolean
  reissueRequested: boolean
  reason: string | null
  revision: number
  createdAt: string
  issuedAt: string | null
}

/** 开票只认人民币，一律用“分”的整数。 */
export const invoiceCurrency = 'CNY'

/** 金额是十进制整数字符串。读不准的宁可报错，不当成 0 给客户看。 */
export function parseMinor(value: unknown): number {
  const amount = typeof value === 'string' && /^-?\d{1,15}$/.test(value) ? Number(value) : Number.NaN
  if (!Number.isSafeInteger(amount)) throw new Error('开票金额格式不正确')
  return amount
}
function parseText(value: unknown, limit = 320): string {
  return typeof value === 'string' ? value.slice(0, limit) : ''
}
function parseId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9:._-]{1,200}$/.test(value)) throw new Error('开票编号格式不正确')
  return value
}
function parseRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('开票记录版本不正确')
  return value
}
function parseTime(value: unknown): string {
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN
  if (!Number.isFinite(at)) throw new Error('开票时间格式不正确')
  return new Date(at).toISOString()
}
export function parseList<T>(value: unknown, parse: (item: Record<string, unknown>) => T): T[] {
  if (!Array.isArray(value)) throw new Error('开票列表格式不正确')
  return value.map((item) => {
    if (!isRecord(item)) throw new Error('开票列表格式不正确')
    return parse(item)
  })
}

const orderKinds: Readonly<Record<string, InvoiceOrder['kind']>> = {
  'newapi:top_up': 'topup',
  'sub2api:payment_order': 'topup',
  'newapi:subscription_order': 'subscription',
  'newapi:admin_adjust': 'adjustment',
  'sub2api:admin_balance': 'adjustment',
}

function resolveOrderState(available: number, held: number, issued: number): Pick<InvoiceOrder, 'state' | 'amountMinor'> {
  if (available > 0) return { state: 'available', amountMinor: available }
  if (held > 0) return { state: 'held', amountMinor: held }
  if (issued > 0) return { state: 'issued', amountMinor: issued }
  return { state: 'unavailable', amountMinor: 0 }
}

export function parseInvoiceOrder(value: Record<string, unknown>): InvoiceOrder {
  const orderRef = parseId(value.origin_ref)
  const [site = '', type = '', id = ''] = orderRef.split(':')
  const kind = Object.hasOwn(orderKinds, `${site}:${type}`) ? orderKinds[`${site}:${type}`]! : 'other'
  const orderId = kind === 'topup' && /^\d{1,15}$/.test(id) ? Number(id) : null
  const amounts = [value.available_minor, value.held_minor, value.issued_minor].map(parseMinor) as [number, number, number]
  // 退过款要先处理的、不是人民币的，都不让选。
  const usable = value.currency === invoiceCurrency && value.status !== 'refund_attention'
  return {
    orderRef,
    kind,
    ...(usable ? resolveOrderState(...amounts) : { state: 'unavailable' as const, amountMinor: 0 }),
    planTitle: null,
    occurredAt: parseTime(value.occurred_at),
    tradeNo: parseText(value.trade_no, 255) || null,
    topupOrderId: orderId,
  }
}

export function parseInvoiceProfile(value: Record<string, unknown>): InvoiceProfile {
  const data = isRecord(value.data) ? value.data : {}
  if (data.profile_kind !== 'business' && data.profile_kind !== 'personal') throw new Error('开票抬头格式不正确')
  return {
    id: parseId(value.profile_id),
    kind: data.profile_kind,
    title: parseText(data.title),
    taxId: parseText(data.tax_id),
    email: parseText(data.email),
    address: parseText(data.address),
    phone: parseText(data.phone),
    bankName: parseText(data.bank_name),
    bankAccount: parseText(data.bank_account),
    revision: parseRevision(value.revision),
  }
}

const requestStatuses: Readonly<Record<string, InvoiceRequestStatus>> = {
  pending_review: 'pending-review',
  approved: 'approved',
  issued: 'issued',
  needs_changes: 'needs-changes',
  rejected: 'rejected',
  withdrawn: 'withdrawn',
  voided: 'voided',
  credit_noted: 'credit-noted',
}
const explainedStatuses: ReadonlySet<InvoiceRequestStatus> = new Set(['needs-changes', 'rejected', 'voided'])
const documentedStatuses: ReadonlySet<InvoiceRequestStatus> = new Set(['issued', 'credit-noted', 'voided'])

export function parseInvoiceRequest(value: Record<string, unknown>): InvoiceRequest {
  const profile = isRecord(value.profile_snapshot) ? value.profile_snapshot : {}
  const status = typeof value.status === 'string' && Object.hasOwn(requestStatuses, value.status) ? requestStatuses[value.status]! : 'unknown'
  const lines = parseList(value.lines, (line) => ({ orderRef: parseId(line.origin_ref), excluded: line.excluded === true }))
  return {
    id: parseId(value.request_id),
    status,
    type: value.invoice_type === 'ordinary' || value.invoice_type === 'special' ? value.invoice_type : null,
    title: parseText(profile.title),
    taxId: parseText(profile.tax_id),
    email: parseText(profile.email),
    amountMinor: parseMinor(value.amount_minor),
    orderRefs: lines.filter(({ excluded }) => !excluded).map(({ orderRef }) => orderRef),
    invoiceNumber: parseText(value.invoice_number, 64) || null,
    hasDocument: documentedStatuses.has(status) && parseText(value.pdf_ref) !== '',
    reissueRequested: false,
    reason: explainedStatuses.has(status) ? parseText(value.reason, 1_000) || null : null,
    revision: parseRevision(value.revision),
    createdAt: parseTime(value.created_at),
    issuedAt: value.issued_at ? parseTime(value.issued_at) : null,
  }
}
