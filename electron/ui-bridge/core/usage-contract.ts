// 不要改这里。这一份抄自 xingmang/core/usage-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiAccountLease, UiResult, UiSiteId, UiUnsubscribe } from './common'

export type UsageErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  | 'UNSUPPORTED'
  | 'RATE_LIMITED'
  | 'SAVE_FAILED'
  | 'NETWORK_ERROR'
  | 'SERVER_ERROR'

export type UsageCurrency = 'CNY' | 'USD'

/** 这笔用量是谁花的。external-app 是客户自己建的密钥，用在别的软件里；unknown 是认不出来，照实写。 */
export type UsageSourceId =
  | 'codex'
  | 'claude-code'
  | 'grok'
  | 'deepseek'
  | 'antigravity'
  | 'canvas'
  | 'chat'
  | 'external-app'
  | 'unknown'

/**
 * 扣费来源，照服务器返回的写：余额扣的只写“API”；订阅扣的写“订阅 · 套餐名”，没给套餐名写“订阅套餐”；
 * 没扣款写“未扣费”；查不到写“不确定”，不许猜成余额或订阅。
 */
export type UsageBillingSource =
  | { readonly kind: 'balance' }
  | { readonly kind: 'subscription'; readonly planTitle: string | null }
  | { readonly kind: 'free' }
  | { readonly kind: 'unknown' }

export type UsageBillingKind = UsageBillingSource['kind']

export type UsageOutcome = 'completed' | 'failed' | 'refunded'

/**
 * 这笔用量归在哪：conversation 是对得上的对话；external-app 是客户自己建的、用在别的软件里；other-device 是同一个账号在别的电脑上用的；
 * 对不上的一律写 unmatched，单独列，不猜。
 */
export type UsageOrigin = 'conversation' | 'external-app' | 'other-device' | 'unmatched'

export interface UsageCapabilities {
  readonly siteId: UiSiteId
  readonly currency: UsageCurrency
  /** 能不能按对话归在一起。对话服务记下每一轮的请求编号以后才是 true；false 时界面只列请求，不出切换。 */
  readonly supportsConversations: boolean
}

/** 日期一律是客户电脑时区的 'YYYY-MM-DD'，两头都算在内。 */
export interface UsageDaySpan {
  readonly from: string
  readonly to: string
}

export interface UsageDailyAmount {
  readonly day: string
  readonly amount: number
}

export interface UsageOverviewQuery {
  readonly span: UsageDaySpan
}

export interface UsageOverview {
  readonly capabilities: UsageCapabilities
  /** 账号从来没用过时是 null，界面写“暂无使用记录”。 */
  readonly earliestDay: string | null
  readonly totalAmount: number
  /** 没有用量的日子可以不给，界面当作 0。 */
  readonly daily: readonly UsageDailyAmount[]
  /** 只选了一天时给 24 个数，其余时候是 null。 */
  readonly hourly: readonly number[] | null
  readonly bySource: readonly { readonly sourceId: UsageSourceId; readonly amount: number }[]
  readonly byModel: readonly { readonly model: string; readonly sourceId: UsageSourceId; readonly amount: number }[]
  /**
   * 记录太多、只读到最近一部分时，是读到的最早那一刻；全读到了是 null。
   * 这时上面的数只算到这一刻，界面要写明，不能让客户当成全部。
   */
  readonly coveredFrom: string | null
}

export interface UsageRecordsQuery {
  readonly span: UsageDaySpan
  readonly sourceId?: UsageSourceId
  readonly model?: string
  readonly billing?: UsageBillingKind
  readonly outcome?: UsageOutcome
  /** 搜对话标题或请求编号。 */
  readonly search?: string
  readonly conversationId?: string
  readonly page: number
  readonly pageSize: number
}

/** 以下数字都是服务器返回的，服务器没给就是 null，界面不显示那一项，不自己估。 */
export interface UsageRequest {
  /** 服务器给的请求编号；没给时是 null，不能复制。 */
  readonly requestId: string | null
  readonly recordId: string
  readonly occurredAt: string
  readonly sourceId: UsageSourceId
  readonly origin: UsageOrigin
  /** origin 是 conversation 时才有。 */
  readonly conversationId: string | null
  readonly conversationTitle: string | null
  /** 客户自己给密钥起的名字，绝不是密钥本身。 */
  readonly keyName: string | null
  readonly model: string
  readonly billing: UsageBillingSource
  readonly outcome: UsageOutcome
  /** 退款是负数。 */
  readonly amount: number
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly cachedTokens: number | null
  readonly imageCount: number | null
  readonly firstResponseMs: number | null
  readonly durationMs: number | null
  readonly reasoningEffort: string | null
}

export interface UsageConversation {
  /** origin 不是 conversation 时，是归在一起的那一组的编号，一样能用来筛选。 */
  readonly conversationId: string
  readonly origin: UsageOrigin
  readonly title: string | null
  readonly keyName: string | null
  readonly lastUsedAt: string
  readonly sourceId: UsageSourceId
  readonly models: readonly string[]
  /** 同一段对话里扣费来源不止一种时，有几种列几种。 */
  readonly billing: readonly UsageBillingSource[]
  readonly outcome: UsageOutcome
  readonly amount: number
  readonly requestCount: number
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly cachedTokens: number | null
  readonly imageCount: number | null
  readonly durationMs: number | null
  /** 原来的对话还在，能打开。 */
  readonly canOpen: boolean
}

interface UsageRecordsPageBase {
  readonly page: number
  readonly pageSize: number
  readonly total: number
  /** 符合筛选条件的全部加起来，不只是这一页。 */
  readonly totalAmount: number
  /** supportsConversations 为 false 时是 null。 */
  readonly conversationCount: number | null
  readonly requestCount: number
  readonly imageCount: number
  /** 这一页出现的每一天各花了多少，算的是那天符合条件的全部。 */
  readonly dayTotals: readonly UsageDailyAmount[]
  /**
   * 记录太多、只读到最近一部分时，是读到的最早那一刻；全读到了是 null。
   * 这时上面的数只算到这一刻，界面要写明，不能让客户当成全部。
   */
  readonly coveredFrom: string | null
}

export interface UsageRequestsPage extends UsageRecordsPageBase {
  readonly requests: readonly UsageRequest[]
}

export interface UsageConversationsPage extends UsageRecordsPageBase {
  readonly conversations: readonly UsageConversation[]
}

export type UsageExportResult =
  | { readonly saved: true; readonly fileName: string; readonly rowCount: number }
  | { readonly saved: false; readonly reason: 'canceled' }

export type UsageDomainEvent = {
  readonly type: 'account-scope-reset'
  readonly sessionRevision: number
  readonly lease: UiAccountLease | null
}

/** 用量明细，只读。换账号以后旧请求一律返回 ACCOUNT_SWITCHED。 */
export interface UsageDomainService {
  getOverview(query: UsageOverviewQuery): Promise<UiResult<UsageOverview, UsageErrorCode>>
  listRequests(query: UsageRecordsQuery): Promise<UiResult<UsageRequestsPage, UsageErrorCode>>
  /** supportsConversations 为 false 时返回 UNSUPPORTED。 */
  listConversations(query: UsageRecordsQuery): Promise<UiResult<UsageConversationsPage, UsageErrorCode>>
  /** 弹出系统保存框，由客户选位置。返回值只有文件名，不带完整路径。 */
  exportRecords(query: Omit<UsageRecordsQuery, 'page' | 'pageSize'>): Promise<UiResult<UsageExportResult, UsageErrorCode>>
  subscribe(listener: (event: UsageDomainEvent) => void): UiUnsubscribe
}
