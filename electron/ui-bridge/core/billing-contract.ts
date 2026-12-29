// 不要改这里。这一份抄自 xingmang/core/billing-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiAccountLease, UiResult, UiSiteId, UiUnsubscribe } from './common'

export type BillingErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  | 'UNSUPPORTED'
  | 'PAYMENT_METHOD_UNAVAILABLE'
  | 'PAYMENT_WINDOW_REJECTED'
  | 'INVOICE_PORTAL_UNAVAILABLE'
  | 'INSUFFICIENT_BALANCE'
  | 'PLAN_NOT_FOUND'
  | 'REDEMPTION_INVALID'
  | 'AFFILIATE_TRANSFER_REJECTED'
  | 'BACKEND_GUARD_BLOCKED'
  | 'NETWORK_ERROR'
  | 'SERVER_ERROR'

export type SubscriptionBillingPreference =
  | 'subscription_first'
  | 'wallet_first'
  | 'subscription_only'
  | 'wallet_only'

export type SubscriptionPaymentProvider = 'epay' | 'stripe' | 'creem' | 'waffo-pancake'

export type TopupPaymentProvider = 'epay' | 'stripe' | 'creem' | 'waffo' | 'waffo-pancake'

export interface BillingCapabilities {
  readonly siteId: UiSiteId
  readonly supportsTopup: boolean
  readonly supportsRedemption: boolean
  readonly supportsAffiliateTransfer: boolean
  readonly affiliateTransferFullBalanceOnly: boolean
  readonly supportsInvoicePortal: boolean
  readonly supportsSubscriptions: boolean
  readonly supportsSubscriptionPreference: boolean
  readonly supportsSubscriptionOnlinePayment: boolean
  readonly supportsSubscriptionBalancePurchase: boolean
  readonly supportedSubscriptionProviders: readonly SubscriptionPaymentProvider[]
}

export interface BillingBalanceSnapshot {
  readonly siteId: UiSiteId
  readonly quota: number
  readonly usedQuota: number
  readonly quotaPerUnit: number
  readonly quotaDisplayType: string
  readonly usdExchangeRate: number
  readonly displayAmount: number
}

export interface TopupPaymentMethod {
  readonly type: string
  readonly displayName: string
  readonly provider: TopupPaymentProvider
  readonly minTopup: number
  /** 历史站声明的渠道币种，只用于下单前核对。 */
  readonly currency?: string | null
}

export interface TopupInfo {
  /** 本机有付款记录未能核实，只提示客户查看订单，不推断付款结果。 */
  readonly paymentNeedsReview?: true
  readonly onlineTopupEnabled: boolean
  readonly stripeTopupEnabled: boolean
  readonly creemTopupEnabled: boolean
  readonly waffoPancakeTopupEnabled: boolean
  readonly redemptionEnabled: boolean
  readonly paymentComplianceConfirmed: boolean
  readonly paymentComplianceTermsVersion: string | null
  readonly paymentMethods: readonly TopupPaymentMethod[]
  readonly minTopup: number
  readonly amountOptions: readonly number[]
  readonly discounts: Readonly<Record<string, number>>
  readonly creditMultiplier?: number
  /** 从这个金额起，按倍数算不出准确的实付或到账（有赠送、打折的档位，或者没说清倍数和币种）。没有就不带。 */
  readonly creditUnknownFrom?: number
}

export interface TopupQuoteInput {
  readonly amount: number
}

export interface TopupQuoteResult {
  readonly amount: number
  /** 实付金额，保留服务端按折扣/手续费算出的最终付款数字。 */
  readonly payableAmount: number
}

export interface TopupPaymentInput {
  readonly amount: number
  readonly paymentMethod: string
}

export interface TopupCheckoutOpenedResult {
  readonly opened: true
  readonly tradeNo: string | null
}

/** 退款的三种只有会另外标明退款的账号才有，都是付过款的单子，不能再付，也不算进已付。 */
export type TopupOrderStatus = 'pending' | 'success' | 'failed' | 'expired' | 'unknown' | 'refunding' | 'partially-refunded' | 'refunded'

/** balance：充值余额；subscription：买套餐。 */
export type TopupOrderKind = 'balance' | 'subscription'

export interface TopupOrder {
  readonly id: number
  readonly amount: number
  readonly paidAmount: number
  /** 这一单返回的实付币种。历史站缺少完整实付时为 null。 */
  readonly paidCurrency?: string | null
  readonly tradeNo: string
  readonly paymentMethod: string
  readonly paymentProvider: string
  readonly createdAt: string
  readonly completedAt: string | null
  readonly status: TopupOrderStatus
  /** 账号服务没说是哪种就不带，由界面自己认。 */
  readonly kind?: TopupOrderKind
}

export interface TopupOrdersQuery {
  readonly page?: number
  readonly pageSize?: number
  readonly keyword?: string
}

export interface TopupOrdersPage {
  /** 只在第一页提示，含没有查到订单的情况。 */
  readonly paymentNeedsReview?: true
  readonly page: number
  readonly pageSize: number
  readonly total: number
  readonly orders: readonly TopupOrder[]
}

export interface TopupRedemptionResult {
  readonly quotaAdded: number
  readonly type?: 'balance' | 'subscription' | 'concurrency'
}

export interface TopupAffiliateTransferInput {
  readonly quota: number
}

/** 按量充值域接口：与订阅购买严格分离，付款页面由主进程独立安全窗口承载。 */
export interface TopupDomainService {
  getTopupInfo(): Promise<UiResult<TopupInfo, BillingErrorCode>>
  quoteTopupAmount(input: TopupQuoteInput): Promise<UiResult<TopupQuoteResult, BillingErrorCode>>
  createTopupPayment(input: TopupPaymentInput): Promise<UiResult<TopupCheckoutOpenedResult, BillingErrorCode>>
  closePaymentWindow(): Promise<UiResult<{ readonly closed: true }, BillingErrorCode>>
  listTopupOrders(query?: TopupOrdersQuery): Promise<UiResult<TopupOrdersPage, BillingErrorCode>>
  redeemTopupCode(input: { readonly code: string }): Promise<UiResult<TopupRedemptionResult, BillingErrorCode>>
  transferAffiliateQuota(
    input: TopupAffiliateTransferInput,
  ): Promise<UiResult<{ readonly transferred: true }, BillingErrorCode>>
  openInvoicePortal(): Promise<UiResult<{ readonly opened: true }, BillingErrorCode>>
}

export type SubscriptionStateKind = 'no-subscription' | 'unsubscribed' | 'subscribed'

/** 套餐标题与等级名称完全沿用服务端返回字段，不自编等级名称；无套餐时列表返回空数组。 */
export interface SubscriptionPlan {
  readonly id: number
  readonly title: string
  readonly subtitle: string
  readonly priceAmount: number
  readonly currency: string
  readonly durationUnit: 'year' | 'month' | 'day' | 'hour' | 'custom'
  readonly durationValue: number
  readonly customSeconds: number
  readonly allowBalancePay: boolean
  readonly allowWalletOverflow: boolean
  readonly maxPurchasePerUser: number
  /** 星芒账号下为原始额度整数单位（每美元 500_000 单位，0 表示不限量）；历史账号下为 null（改看周期规则）。 */
  readonly totalAmount: number | null
  readonly upgradeGroup: string
  readonly downgradeGroup: string
  readonly quotaResetPeriod: 'never' | 'daily' | 'weekly' | 'monthly' | 'custom'
  readonly quotaResetCustomSeconds: number
  readonly supportedProviders: readonly SubscriptionPaymentProvider[]
}

export interface SubscriptionQuotaPeriod {
  readonly period: 'daily' | 'weekly' | 'monthly'
  readonly limit: number | null
  readonly limitState: 'limited' | 'unlimited' | 'unknown'
  readonly used: number | null
  readonly windowStartedAt: string | null
}

export interface SubscriptionRecord {
  readonly id: number
  readonly planId: number
  readonly planTitle: string
  readonly status: string
  readonly source: string
  readonly remainingQuotaStatus: 'known' | 'unlimited' | 'unknown'
  /** 换算后的展示美元剩余额度；仅在 remainingQuotaStatus === 'known' 时为非负数值，否则为 null。 */
  readonly remainingAmount: number | null
  /** 星芒账号下为原始额度整数单位（每美元 500_000 单位，0 表示不限量）；历史账号下为 null。 */
  readonly amountTotal: number | null
  /** 星芒账号下为已用原始额度整数单位；历史账号下为 null。 */
  readonly amountUsed: number | null
  readonly quotaPeriods?: readonly SubscriptionQuotaPeriod[]
  readonly groupName?: string
  readonly startedAt: string
  readonly endsAt: string
  readonly nextResetAt: string | null
}

export interface SubscriptionSelfSnapshot {
  /**
   * 三态订阅归属状态：
   * - no-subscription：当前账号下暂无可选订阅套餐；
   * - unsubscribed：存在可选套餐但当前尚未购买；
   * - subscribed：存在至少一条生效中的订阅记录。
   */
  readonly state: SubscriptionStateKind
  readonly billingPreference: SubscriptionBillingPreference | null
  readonly activeSubscriptions: readonly SubscriptionRecord[]
  readonly allSubscriptions: readonly SubscriptionRecord[]
}

export type SubscriptionPaymentInput =
  | {
      readonly planId: number
      readonly provider: 'epay'
      readonly paymentMethod: string
    }
  | {
      readonly planId: number
      readonly provider: Exclude<SubscriptionPaymentProvider, 'epay'>
      readonly paymentMethod?: undefined
    }

export interface SubscriptionCheckoutOpenedResult {
  readonly opened: true
  readonly tradeNo: string | null
  readonly expiresAt: string | null
}

export interface SubscriptionBalancePurchaseResult {
  readonly purchased: true
}

/** 购买订阅域接口：支持列表查询、扣费顺序切换（依账号能力）及在线/余额购订。 */
export interface SubscriptionDomainService {
  listPlans(): Promise<UiResult<readonly SubscriptionPlan[], BillingErrorCode>>
  getSelf(): Promise<UiResult<SubscriptionSelfSnapshot, BillingErrorCode>>
  updateBillingPreference(input: {
    readonly preference: SubscriptionBillingPreference
  }): Promise<UiResult<{ readonly billingPreference: SubscriptionBillingPreference }, BillingErrorCode>>
  createSubscriptionPayment(
    input: SubscriptionPaymentInput,
  ): Promise<UiResult<SubscriptionCheckoutOpenedResult, BillingErrorCode>>
  purchaseWithBalance(input: { readonly planId: number }): Promise<UiResult<SubscriptionBalancePurchaseResult, BillingErrorCode>>
  closePaymentWindow(): Promise<UiResult<{ readonly closed: true }, BillingErrorCode>>
}

export interface PaymentWindowTerminalEvent {
  readonly status: 'success' | 'expired' | 'failed' | 'closed' | 'unconfirmed'
  readonly tradeNo: string | null
  readonly confirming?: boolean
}

export type BillingDomainEvent =
  | { readonly type: 'payment-window-terminal'; readonly sessionRevision: number; readonly event: PaymentWindowTerminalEvent }
  | { readonly type: 'balance-changed'; readonly sessionRevision: number; readonly balance: BillingBalanceSnapshot }
  | { readonly type: 'subscription-changed'; readonly sessionRevision: number; readonly subscription: SubscriptionSelfSnapshot }
  | { readonly type: 'usage-changed'; readonly sessionRevision: number; readonly scope: string }
  | { readonly type: 'account-scope-reset'; readonly sessionRevision: number; readonly lease: UiAccountLease | null }

export interface BillingDomainService {
  getCapabilities(): Promise<UiResult<BillingCapabilities, BillingErrorCode>>
  getBalance(): Promise<UiResult<BillingBalanceSnapshot, BillingErrorCode>>
  readonly topup: TopupDomainService
  readonly subscription: SubscriptionDomainService
  subscribe(listener: (event: BillingDomainEvent) => void): UiUnsubscribe
}
