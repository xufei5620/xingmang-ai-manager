import type { UsageBillingKind, UsageBillingSource, UsageConversation, UsageOrigin, UsageRequest, UsageSourceId } from '../../../../core/usage-contract'
import { describeRecentDay, toLocalDay, toLocalTime, type Day } from '../records/calendar'
import { formatMoney, formatSpent, type Currency } from '../records/money'

export type UsageBillingFilter = UsageBillingKind | 'refunded'

export interface UsageRecordsFilter {
  view: 'conversations' | 'requests'
  sourceId: UsageSourceId | null
  model: string | null
  billing: UsageBillingFilter | null
  search: string
  conversationId: string | null
  page: number
  pageSize: number
}

export const defaultUsageFilter: UsageRecordsFilter = {
  view: 'conversations',
  sourceId: null,
  model: null,
  billing: null,
  search: '',
  conversationId: null,
  page: 1,
  pageSize: 20,
}

/** 换了筛选就回到第一页，不然会停在一页空的上面。 */
export function refineUsageFilter(filter: UsageRecordsFilter, change: Partial<Omit<UsageRecordsFilter, 'page'>>): UsageRecordsFilter {
  return { ...filter, ...change, page: 1 }
}

export function clearUsageFilter(filter: UsageRecordsFilter): UsageRecordsFilter {
  return { ...defaultUsageFilter, view: filter.view, pageSize: filter.pageSize }
}

export function isUsageFiltered({ sourceId, model, billing, search, conversationId }: UsageRecordsFilter): boolean {
  return sourceId !== null || model !== null || billing !== null || search !== '' || conversationId !== null
}

export function describeUsageBilling(source: UsageBillingSource): string {
  switch (source.kind) {
    case 'balance': return 'API'
    case 'subscription': return source.planTitle ? `订阅 · ${source.planTitle}` : '订阅套餐'
    case 'free': return '—'
    case 'unknown': return '不确定'
  }
}

export function describeBillingSources(sources: ReadonlyArray<UsageBillingSource>): string {
  return [...new Set(sources.map(describeUsageBilling))].join('、') || '不确定'
}

export const billingFilterLabels: Readonly<Record<UsageBillingFilter, string>> = {
  balance: 'API',
  subscription: '订阅套餐',
  free: '未扣费',
  unknown: '不确定',
  refunded: '退款',
}

interface TitledUsage {
  origin: UsageOrigin
  title: string | null
  keyName: string | null
}

/** faint 的写成灰色：那不是对话的名字。 */
export function describeUsageTitle({ origin, title, keyName }: TitledUsage): { text: string; faint: boolean } {
  switch (origin) {
    case 'conversation': return title ? { text: title, faint: false } : { text: '未命名对话', faint: true }
    case 'external-app': return keyName ? { text: keyName, faint: false } : { text: '未命名密钥', faint: true }
    case 'other-device': return { text: '其他设备', faint: true }
    case 'unmatched': return { text: '未关联对话', faint: true }
  }
}

/** 没扣钱写“—”，退回来的写成“+”。 */
export function describeUsageAmount(amount: number, currency: Currency, digits = 2): string {
  if (amount === 0) return '—'
  return amount < 0 ? `+${formatMoney(-amount, currency, digits)}` : formatSpent(amount, currency, digits)
}

export function describeDuration(milliseconds: number): string {
  const seconds = milliseconds / 1000
  return seconds > 90 ? `${Math.round(seconds / 60)} 分钟` : `${Math.round(seconds)} 秒`
}

export function describeSeconds(milliseconds: number): string {
  return `${(milliseconds / 1000).toFixed(1)} 秒`
}

const effortNames: Readonly<Record<string, string>> = { none: '关', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' }

/** 认不出的档位照站点给的写。 */
export function describeEffort(effort: string): string {
  return effortNames[effort.toLowerCase()] ?? effort
}

export interface UsageShare {
  key: string
  amount: number
  sourceId: UsageSourceId
  /** 按模型分时才有。 */
  model: string | null
}

export interface UsageShareSummary {
  shares: ReadonlyArray<UsageShare>
  /** 排在第四名以后的加在一起；没有就是 null。 */
  restAmount: number | null
  highest: number
}

const smallestShare = .004
const mostShares = 5

export function summarizeShares(all: ReadonlyArray<UsageShare>): UsageShareSummary {
  const ranked = all.filter(({ amount }) => amount > smallestShare).sort((left, right) => right.amount - left.amount)
  const overflowing = ranked.length > mostShares
  const shares = overflowing ? ranked.slice(0, mostShares - 1) : ranked
  const restAmount = overflowing ? ranked.slice(mostShares - 1).reduce((sum, { amount }) => sum + amount, 0) : null
  return { shares, restAmount, highest: Math.max(.01, restAmount ?? 0, ...shares.map(({ amount }) => amount)) }
}

export function describeRequestVolume(request: UsageRequest): string {
  if (request.outcome === 'completed' && request.imageCount !== null) return `${request.imageCount} 张`
  if (request.inputTokens === null || request.outputTokens === null) return '—'
  return `${request.inputTokens.toLocaleString('en-US')} / ${request.outputTokens.toLocaleString('en-US')}`
}

export function describeConversationVolume(conversation: UsageConversation): string {
  if (conversation.imageCount === null) return `${conversation.requestCount.toLocaleString('en-US')} 次`
  return conversation.outcome === 'completed' ? `${conversation.imageCount} 张` : '—'
}

/** 记录太多、没有全部读到时写明从哪一刻算起，不让客户把这些数当成全部。 */
export function describePartialUsage(coveredFrom: string, today: Day): string {
  return `记录较多，这里只统计${describeRecentDay(toLocalDay(coveredFrom), today)} ${toLocalTime(coveredFrom)} 以后的。缩短日期范围可查看更早的记录。`
}
