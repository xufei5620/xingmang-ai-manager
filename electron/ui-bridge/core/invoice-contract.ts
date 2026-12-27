// 不要改这里。这一份抄自 xingmang/core/invoice-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiAccountLease, UiResult, UiSiteId, UiUnsubscribe } from './common'

export type InvoiceErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  /** 这个账号不能开票，请联系客服。 */
  | 'ACCOUNT_UNAVAILABLE'
  | 'INVALID_INPUT'
  | 'UNSUPPORTED'
  /** 抬头、订单或申请在别处变过，要重新读取再确认。 */
  | 'CONFLICT'
  | 'BELOW_MINIMUM'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  /** 已经发出去、没收到回音。界面写“未收到结果，请先查看开票记录”，不当成失败；看过确实没有再提交，用同一个 clientRequestId，不会开两张。 */
  | 'RESULT_UNKNOWN'
  | 'SAVE_FAILED'
  | 'NETWORK_ERROR'
  | 'SERVER_ERROR'

export type InvoiceType = 'ordinary' | 'special'

/** 专用发票要补哪几栏由服务端说，界面不写死。 */
export type InvoiceProfileDetailField = 'address' | 'phone' | 'bankName' | 'bankAccount'

export interface InvoiceCapabilities {
  readonly siteId: UiSiteId
  /** 服务端没说时只有 ordinary。界面默认并推荐普通发票。 */
  readonly types: readonly InvoiceType[]
  readonly specialRequiredFields: readonly InvoiceProfileDetailField[]
  /** 以下三项返回 false 时，界面不出对应按钮。 */
  readonly supportsReissue: boolean
  readonly supportsSendToEmail: boolean
  readonly supportsProfileRemoval: boolean
}

export type InvoiceOrderKind = 'topup' | 'subscription' | 'adjustment' | 'other'

/** available 可开票；held 已在一张审核中的申请里；issued 已开过；unavailable 不能开（例如已退款）。 */
export type InvoiceOrderState = 'available' | 'held' | 'issued' | 'unavailable'

export interface InvoiceOrder {
  readonly orderRef: string
  readonly kind: InvoiceOrderKind
  readonly state: InvoiceOrderState
  /** 订阅订单买的哪个套餐，对不上时是 null。 */
  readonly planTitle: string | null
  /** 这一笔能开的金额（分）。一笔订单只能整笔开，不能改数。已经在申请里或开过的，是那一次的金额；不能开时是 0。 */
  readonly amountMinor: number
  readonly occurredAt: string
  /** 跟「订单」页对上用：先比 tradeNo，没有再比 topupOrderId；两个都没有就对不上。 */
  readonly tradeNo: string | null
  readonly topupOrderId: number | null
}

export type InvoiceProfileKind = 'business' | 'personal'

export interface InvoiceProfile {
  readonly id: string
  readonly kind: InvoiceProfileKind
  readonly title: string
  readonly taxId: string
  readonly email: string
  readonly address: string
  readonly phone: string
  readonly bankName: string
  readonly bankAccount: string
  readonly revision: number
}

/** 默认抬头、邮箱、类型只记在本机，按账号分开。 */
export interface InvoiceDefaults {
  readonly profileId: string | null
  readonly email: string | null
  readonly type: InvoiceType
}

export interface InvoiceOverview {
  readonly capabilities: InvoiceCapabilities
  /** 一次申请的最低金额（分），以服务端返回为准。 */
  readonly minimumMinor: number
  readonly orders: readonly InvoiceOrder[]
  readonly profiles: readonly InvoiceProfile[]
  readonly defaults: InvoiceDefaults
}

export type InvoiceRequestStatus =
  | 'pending-review'
  | 'approved'
  | 'issued'
  | 'needs-changes'
  | 'rejected'
  | 'withdrawn'
  | 'voided'
  | 'credit-noted'
  | 'unknown'

export interface InvoiceRequest {
  readonly id: string
  readonly status: InvoiceRequestStatus
  /** 服务端给了认不出的类型时是 null，界面不猜。 */
  readonly type: InvoiceType | null
  readonly title: string
  readonly taxId: string
  readonly email: string
  readonly amountMinor: number
  /** 审核时被财务逐笔取消的不算在内。 */
  readonly orderRefs: readonly string[]
  readonly invoiceNumber: string | null
  readonly hasDocument: boolean
  /** 已经为这张发票申请过重开。 */
  readonly reissueRequested: boolean
  /** 财务写给客户看的原因，只在需修改、未通过、已作废时有。 */
  readonly reason: string | null
  readonly revision: number
  readonly createdAt: string
  readonly issuedAt: string | null
}

export interface InvoiceRequestsPage {
  readonly requests: readonly InvoiceRequest[]
  readonly nextCursor: string | null
}

export interface InvoiceSaveProfileInput {
  /** 1 到 64 个字符，只许字母、数字和 -。同一次操作重试时用同一个。 */
  readonly clientRequestId: string
  /** 改已有的抬头时两个都要带。 */
  readonly profileId?: string
  readonly expectedRevision?: number
  readonly kind: InvoiceProfileKind
  readonly title: string
  readonly taxId?: string
  readonly email: string
  readonly address?: string
  readonly phone?: string
  readonly bankName?: string
  readonly bankAccount?: string
}

export type InvoiceSubmitPurpose =
  | { readonly kind: 'new' }
  /** 财务要求修改：同一批订单重新提交一张，原来那张留在记录里。 */
  | { readonly kind: 'resubmit'; readonly requestId: string }
  /** supportsReissue 为 true 才能用。开具后原发票红冲。 */
  | { readonly kind: 'reissue'; readonly requestId: string }

export interface InvoiceSubmitInput {
  readonly purpose: InvoiceSubmitPurpose
  /** 没收到明确结果之前再点提交，用同一个；改过内容再提交，换新的。 */
  readonly clientRequestId: string
  readonly profileId: string
  readonly expectedProfileRevision: number
  /** 跟抬头里存的不一样时，会先存进那个抬头，界面要提前写明。存好了但没提交成，要重新读一遍抬头再让客户提交。 */
  readonly email: string
  readonly type: InvoiceType
  readonly orderRefs: readonly string[]
  /** 客户在申请单上看到的合计（分）。跟提交这一刻的不一样就返回 CONFLICT，不悄悄改数。 */
  readonly expectedAmountMinor: number
}

export type InvoiceSaveDocumentResult =
  | { readonly saved: true; readonly fileName: string }
  | { readonly saved: false; readonly reason: 'canceled' }

export type InvoiceDomainEvent =
  | { readonly type: 'invoices-changed'; readonly sessionRevision: number }
  | { readonly type: 'account-scope-reset'; readonly sessionRevision: number; readonly lease: UiAccountLease | null }

/**
 * 开票。每一张都由客户自己提交，财务审核后开具，没有自动开票。
 * 开票服务的令牌只在主进程，不进返回值、事件和日志；换账号以后旧请求一律返回 ACCOUNT_SWITCHED。
 */
export interface InvoiceDomainService {
  getOverview(): Promise<UiResult<InvoiceOverview, InvoiceErrorCode>>
  listRequests(query?: { readonly cursor?: string }): Promise<UiResult<InvoiceRequestsPage, InvoiceErrorCode>>
  saveProfile(input: InvoiceSaveProfileInput): Promise<UiResult<InvoiceProfile, InvoiceErrorCode>>
  /** supportsProfileRemoval 为 true 才能用。 */
  removeProfile(input: { readonly profileId: string; readonly expectedRevision: number }): Promise<UiResult<{ readonly removed: true }, InvoiceErrorCode>>
  updateDefaults(input: Partial<InvoiceDefaults>): Promise<UiResult<InvoiceDefaults, InvoiceErrorCode>>
  submitRequest(input: InvoiceSubmitInput): Promise<UiResult<InvoiceRequest, InvoiceErrorCode>>
  withdrawRequest(input: {
    readonly clientRequestId: string
    readonly requestId: string
    readonly expectedRevision: number
  }): Promise<UiResult<InvoiceRequest, InvoiceErrorCode>>
  /** 弹出系统保存框，由客户选位置。返回值只有文件名，不带完整路径。 */
  saveDocument(input: { readonly requestId: string }): Promise<UiResult<InvoiceSaveDocumentResult, InvoiceErrorCode>>
  /** supportsSendToEmail 为 true 才能用。发到申请时填的那个邮箱。 */
  sendDocument(input: { readonly requestId: string }): Promise<UiResult<{ readonly sentTo: string }, InvoiceErrorCode>>
  subscribe(listener: (event: InvoiceDomainEvent) => void): UiUnsubscribe
}
