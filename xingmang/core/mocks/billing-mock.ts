import type {
  BillingBalanceSnapshot,
  BillingCapabilities,
  BillingDomainEvent,
  BillingDomainService,
  BillingErrorCode,
  SubscriptionBillingPreference,
  SubscriptionDomainService,
  SubscriptionPaymentProvider,
  SubscriptionPlan,
  SubscriptionQuotaPeriod,
  SubscriptionRecord,
  SubscriptionSelfSnapshot,
  SubscriptionStateKind,
  TopupDomainService,
  TopupInfo,
  TopupOrder,
  TopupPaymentMethod,
} from '../billing-contract'
import { uiErr, uiOk, type UiAccountLease, type UiResult, type UiSiteId, type UiUnsubscribe } from '../common'
import type { MockChatScenarioId } from './chat-mock'

export interface MockBillingStateReader {
  getScenario(): MockChatScenarioId
  getLease(): UiAccountLease | null
  getSiteId(): UiSiteId
  getSessionRevision(): number
  now?(): Date
}

export interface MockBillingFundsStatus {
  readonly available: boolean
  readonly billingPreference: SubscriptionBillingPreference | null
  readonly hasWalletFunds: boolean
  readonly hasUsableSubscription: boolean
}

export interface MockBillingController {
  readonly service: BillingDomainService
  hasAvailableFunds(): boolean
  getFundsStatus(): MockBillingFundsStatus
  resetStateForStateChange(): void
  resetStateForAccountSwitch(): void
  broadcastAccountReset(lease: UiAccountLease | null, targetRevision: number): void
  resetForStateChange(): void
  emitAccountReset(lease: UiAccountLease | null): void
}

const XM_QUOTA_PER_UNIT = 500_000
const XM_USD_EXCHANGE_RATE = 7.2
const DAY_MS = 86_400_000

function roundUsd(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * DAY_MS)
}

function computeSubscriptionEndsAt(startedAt: Date, plan: SubscriptionPlan): string {
  const value = Math.max(1, plan.durationValue)
  if (plan.durationUnit === 'year') {
    return addDays(startedAt, 365 * value).toISOString()
  }
  if (plan.durationUnit === 'month') {
    return addDays(startedAt, 30 * value).toISOString()
  }
  if (plan.durationUnit === 'day') {
    return addDays(startedAt, value).toISOString()
  }
  if (plan.durationUnit === 'hour') {
    return new Date(startedAt.getTime() + value * 3_600_000).toISOString()
  }
  const customMs = Math.max(60, plan.customSeconds) * 1000
  return new Date(startedAt.getTime() + customMs).toISOString()
}

function resolveSubscriptionRemaining(input: {
  readonly quotaPeriods?: readonly SubscriptionQuotaPeriod[]
  readonly amountTotal: number | null
  readonly amountUsed: number | null
  readonly quotaPerUnit: number
}): { readonly remainingQuotaStatus: 'known' | 'unlimited' | 'unknown'; readonly remainingAmount: number | null } {
  if (input.quotaPeriods) {
    let tightest: number | null = null
    let hasUnknown = false
    for (const period of input.quotaPeriods) {
      if (period.limitState === 'unlimited') continue
      if (period.limitState === 'unknown' || period.limit === null || period.used === null) {
        hasUnknown = true
        continue
      }
      const left = roundUsd(Math.max(0, period.limit - period.used))
      tightest = tightest === null ? left : Math.min(tightest, left)
    }
    if (tightest !== null) {
      return { remainingQuotaStatus: 'known', remainingAmount: tightest }
    }
    if (hasUnknown || input.quotaPeriods.length === 0) {
      return { remainingQuotaStatus: 'unknown', remainingAmount: null }
    }
    return { remainingQuotaStatus: 'unlimited', remainingAmount: null }
  }

  if (input.amountTotal === null) {
    return { remainingQuotaStatus: 'unknown', remainingAmount: null }
  }
  if (input.amountTotal <= 0) {
    return { remainingQuotaStatus: 'unlimited', remainingAmount: null }
  }
  if (input.amountUsed === null || input.quotaPerUnit <= 0) {
    return { remainingQuotaStatus: 'unknown', remainingAmount: null }
  }
  return {
    remainingQuotaStatus: 'known',
    remainingAmount: Math.max(0, input.amountTotal - input.amountUsed) / input.quotaPerUnit,
  }
}

function buildCapabilities(siteId: UiSiteId): BillingCapabilities {
  if (siteId === 'xm') {
    return {
      siteId,
      supportsTopup: true,
      supportsRedemption: true,
      supportsAffiliateTransfer: true,
      affiliateTransferFullBalanceOnly: false,
      supportsInvoicePortal: true,
      supportsSubscriptions: true,
      supportsSubscriptionPreference: true,
      supportsSubscriptionOnlinePayment: true,
      supportsSubscriptionBalancePurchase: true,
      supportedSubscriptionProviders: ['epay', 'stripe', 'creem', 'waffo-pancake'],
    }
  }
  return {
    siteId,
    supportsTopup: true,
    supportsRedemption: true,
    supportsAffiliateTransfer: true,
    affiliateTransferFullBalanceOnly: true,
    supportsInvoicePortal: true,
    supportsSubscriptions: true,
    supportsSubscriptionPreference: false,
    supportsSubscriptionOnlinePayment: true,
    supportsSubscriptionBalancePurchase: false,
    supportedSubscriptionProviders: ['epay'],
  }
}

function buildPaymentMethods(scenario: MockChatScenarioId, siteId: UiSiteId): readonly TopupPaymentMethod[] {
  if (siteId === 'xm') {
    const methods: TopupPaymentMethod[] = [{ type: 'alipay', displayName: '支付宝', provider: 'epay', minTopup: 5 }]
    if (scenario !== 'failure') {
      methods.push({ type: 'wxpay', displayName: '微信支付', provider: 'epay', minTopup: 10 })
    }
    methods.push({ type: 'stripe', displayName: 'Stripe', provider: 'stripe', minTopup: 20 })
    return methods
  }
  const methods: TopupPaymentMethod[] = [{ type: 'alipay', displayName: '支付宝', provider: 'epay', minTopup: 10 }]
  if (scenario !== 'failure') {
    methods.push({ type: 'wxpay', displayName: '微信支付', provider: 'epay', minTopup: 20 })
  }
  return methods
}

function buildTopupInfo(scenario: MockChatScenarioId, siteId: UiSiteId): TopupInfo {
  const paymentMethods = buildPaymentMethods(scenario, siteId)
  if (siteId === 'xm') {
    return {
      onlineTopupEnabled: true,
      stripeTopupEnabled: true,
      creemTopupEnabled: false,
      waffoPancakeTopupEnabled: false,
      redemptionEnabled: true,
      paymentComplianceConfirmed: true,
      paymentComplianceTermsVersion: '2026-10',
      paymentMethods,
      minTopup: 5,
      amountOptions: [10, 50, 100, 200, 500],
      discounts: { '100': 0.95, '500': 0.9 },
    }
  }
  return {
    onlineTopupEnabled: true,
    stripeTopupEnabled: false,
    creemTopupEnabled: false,
    waffoPancakeTopupEnabled: false,
    redemptionEnabled: true,
    paymentComplianceConfirmed: true,
    paymentComplianceTermsVersion: null,
    paymentMethods,
    minTopup: 10,
    amountOptions: [10, 20, 50, 100, 200],
    discounts: {},
    creditMultiplier: 1.5,
  }
}

function computeTopupPayableAmount(siteId: UiSiteId, info: TopupInfo, amount: number): number {
  if (siteId === 'xm') {
    const discount = info.discounts[String(amount)] ?? 1
    return Math.round(amount * discount * 100) / 100
  }
  return Math.ceil(amount * 1.02 * 100) / 100
}

function buildPlans(scenario: MockChatScenarioId, siteId: UiSiteId): readonly SubscriptionPlan[] {
  if (scenario === 'no-subscription') return []
  if (siteId === 'xm') {
    return [
      {
        id: 101,
        title: '标准月度套餐',
        subtitle: '按服务端配置规则重置额度',
        priceAmount: 20,
        currency: 'USD',
        durationUnit: 'month',
        durationValue: 1,
        customSeconds: 0,
        allowBalancePay: true,
        allowWalletOverflow: true,
        maxPurchasePerUser: 0,
        totalAmount: 25_000_000,
        upgradeGroup: 'vip-standard',
        downgradeGroup: '',
        quotaResetPeriod: 'daily',
        quotaResetCustomSeconds: 0,
        supportedProviders: ['epay', 'stripe'],
      },
      {
        id: 102,
        title: '畅用不限量月度套餐',
        subtitle: '全周期不限额度用量档位',
        priceAmount: 5,
        currency: 'USD',
        durationUnit: 'month',
        durationValue: 1,
        customSeconds: 0,
        allowBalancePay: true,
        allowWalletOverflow: true,
        maxPurchasePerUser: 0,
        totalAmount: 0,
        upgradeGroup: 'vip-unlimited',
        downgradeGroup: '',
        quotaResetPeriod: 'never',
        quotaResetCustomSeconds: 0,
        supportedProviders: ['epay', 'stripe'],
      },
      {
        id: 103,
        title: '弹性额度月度套餐',
        subtitle: '额度规则由服务端动态核算',
        priceAmount: 4,
        currency: 'USD',
        durationUnit: 'month',
        durationValue: 1,
        customSeconds: 0,
        allowBalancePay: true,
        allowWalletOverflow: true,
        maxPurchasePerUser: 0,
        totalAmount: null,
        upgradeGroup: 'vip-flex',
        downgradeGroup: '',
        quotaResetPeriod: 'never',
        quotaResetCustomSeconds: 0,
        supportedProviders: ['epay'],
      },
    ]
  }
  return [
    {
      id: 201,
      title: '历史套餐档位',
      subtitle: '周期额度以账号实际配置为准',
      priceAmount: 19,
      currency: 'USD',
      durationUnit: 'month',
      durationValue: 1,
      customSeconds: 0,
      allowBalancePay: false,
      allowWalletOverflow: true,
      maxPurchasePerUser: 0,
      totalAmount: null,
      upgradeGroup: 'legacy-tier',
      downgradeGroup: '',
      quotaResetPeriod: 'daily',
      quotaResetCustomSeconds: 0,
      supportedProviders: ['epay'],
    },
  ]
}

export function createMockBillingService(reader: MockBillingStateReader): MockBillingController {
  const listeners = new Set<(event: BillingDomainEvent) => void>()
  let orderSeq = 1000
  let subscriptionSeq = 700
  let xmBalanceQuotaRaw = 12_750_000
  let apiBalanceUsd = 18.2
  let availableAffiliateQuotaRaw = 5_000_000
  let availableAffiliateQuotaUsd = 12.5
  let billingPreference: SubscriptionBillingPreference | null = 'subscription_first'
  let activeSubscriptions: SubscriptionRecord[] = []
  let orders: TopupOrder[] = []
  let activeCheckout: { readonly tradeNo: string; readonly sessionRevision: number } | null = null
  const redeemedCodes = new Set<string>()

  function nowDate(): Date {
    return reader.now ? reader.now() : new Date()
  }

  function nowIso(): string {
    return nowDate().toISOString()
  }

  let activeDispatchRevision: number | null = null
  let sameRevisionQueue: BillingDomainEvent[] = []

  function dispatchSingleEvent(event: BillingDomainEvent): void {
    if (event.sessionRevision !== reader.getSessionRevision()) {
      return
    }
    const snapshotListeners = [...listeners]
    for (const listener of snapshotListeners) {
      if (event.sessionRevision !== reader.getSessionRevision()) {
        break
      }
      if (!listeners.has(listener)) {
        continue
      }
      listener(event)
    }
  }

  function emitSequence(sessionRevision: number, events: readonly BillingDomainEvent[]): void {
    if (events.length === 0 || sessionRevision !== reader.getSessionRevision()) {
      return
    }
    const matching = events.filter((event) => event.sessionRevision === sessionRevision)
    if (matching.length === 0) {
      return
    }
    if (activeDispatchRevision !== null && sessionRevision === activeDispatchRevision) {
      sameRevisionQueue.push(...matching)
      return
    }
    const prevDispatchRevision = activeDispatchRevision
    const prevQueue = sameRevisionQueue
    activeDispatchRevision = sessionRevision
    sameRevisionQueue = [...matching]
    try {
      while (sameRevisionQueue.length > 0) {
        if (reader.getSessionRevision() !== activeDispatchRevision) {
          sameRevisionQueue = []
          break
        }
        const next = sameRevisionQueue.shift()!
        dispatchSingleEvent(next)
      }
    } finally {
      activeDispatchRevision = prevDispatchRevision
      sameRevisionQueue = prevDispatchRevision === reader.getSessionRevision() ? prevQueue : []
    }
  }

  function emit(event: BillingDomainEvent): void {
    emitSequence(event.sessionRevision, [event])
  }

  function buildSeedSubscriptions(scenario: MockChatScenarioId, siteId: UiSiteId): SubscriptionRecord[] {
    if (
      scenario === 'no-subscription' ||
      scenario === 'unsubscribed' ||
      scenario === 'zero-balance' ||
      scenario === 'unauthenticated'
    ) {
      return []
    }
    const baseNow = nowDate()
    const startedAt = addDays(baseNow, -5).toISOString()
    const endsAt = addDays(baseNow, 25).toISOString()
    const nextResetAt = addDays(baseNow, 1).toISOString()
    const windowDay = addDays(baseNow, 0).toISOString()
    const windowWeek = addDays(baseNow, -3).toISOString()

    if (siteId === 'xm') {
      if (scenario === 'stale-defaults' || scenario === 'awaiting-answer') {
        const remaining = resolveSubscriptionRemaining({
          amountTotal: 0,
          amountUsed: 0,
          quotaPerUnit: XM_QUOTA_PER_UNIT,
        })
        return [
          {
            id: 502,
            planId: 102,
            planTitle: '畅用不限量月度套餐',
            status: 'active',
            source: 'xm',
            remainingQuotaStatus: remaining.remainingQuotaStatus,
            remainingAmount: remaining.remainingAmount,
            amountTotal: 0,
            amountUsed: 0,
            groupName: 'vip-unlimited',
            startedAt,
            endsAt,
            nextResetAt: null,
          },
        ]
      }
      if (scenario === 'context-unknown') {
        const remaining = resolveSubscriptionRemaining({
          amountTotal: null,
          amountUsed: null,
          quotaPerUnit: XM_QUOTA_PER_UNIT,
        })
        return [
          {
            id: 503,
            planId: 103,
            planTitle: '弹性额度月度套餐',
            status: 'active',
            source: 'xm',
            remainingQuotaStatus: remaining.remainingQuotaStatus,
            remainingAmount: remaining.remainingAmount,
            amountTotal: null,
            amountUsed: null,
            groupName: 'vip-flex',
            startedAt,
            endsAt,
            nextResetAt: null,
          },
        ]
      }
      const amountTotal = 25_000_000
      const amountUsed = 6_250_000
      const remaining = resolveSubscriptionRemaining({
        amountTotal,
        amountUsed,
        quotaPerUnit: XM_QUOTA_PER_UNIT,
      })
      return [
        {
          id: 501,
          planId: 101,
          planTitle: '标准月度套餐',
          status: 'active',
          source: 'xm',
          remainingQuotaStatus: remaining.remainingQuotaStatus,
          remainingAmount: remaining.remainingAmount,
          amountTotal,
          amountUsed,
          groupName: 'vip-standard',
          startedAt,
          endsAt,
          nextResetAt,
        },
      ]
    }

    if (scenario === 'stale-defaults' || scenario === 'awaiting-answer') {
      const quotaPeriods: readonly SubscriptionQuotaPeriod[] = [
        { period: 'daily', limit: null, limitState: 'unlimited', used: 4.5, windowStartedAt: windowDay },
        { period: 'weekly', limit: null, limitState: 'unlimited', used: 14.2, windowStartedAt: windowWeek },
      ]
      const remaining = resolveSubscriptionRemaining({
        quotaPeriods,
        amountTotal: null,
        amountUsed: null,
        quotaPerUnit: 1,
      })
      return [
        {
          id: 602,
          planId: 201,
          planTitle: '历史不限量套餐',
          status: 'active',
          source: 'api-history',
          remainingQuotaStatus: remaining.remainingQuotaStatus,
          remainingAmount: remaining.remainingAmount,
          amountTotal: null,
          amountUsed: null,
          quotaPeriods,
          groupName: 'legacy-tier',
          startedAt,
          endsAt,
          nextResetAt: null,
        },
      ]
    }

    if (scenario === 'context-unknown') {
      const quotaPeriods: readonly SubscriptionQuotaPeriod[] = [
        { period: 'daily', limit: null, limitState: 'unknown', used: null, windowStartedAt: null },
      ]
      const remaining = resolveSubscriptionRemaining({
        quotaPeriods,
        amountTotal: null,
        amountUsed: null,
        quotaPerUnit: 1,
      })
      return [
        {
          id: 603,
          planId: 201,
          planTitle: '历史未知余量套餐',
          status: 'active',
          source: 'api-history',
          remainingQuotaStatus: remaining.remainingQuotaStatus,
          remainingAmount: remaining.remainingAmount,
          amountTotal: null,
          amountUsed: null,
          quotaPeriods,
          groupName: 'legacy-tier',
          startedAt,
          endsAt,
          nextResetAt: null,
        },
      ]
    }

    const quotaPeriods: readonly SubscriptionQuotaPeriod[] = [
      { period: 'daily', limit: 20, limitState: 'limited', used: 3.4, windowStartedAt: windowDay },
      { period: 'weekly', limit: null, limitState: 'unlimited', used: 12.8, windowStartedAt: windowWeek },
    ]
    const remaining = resolveSubscriptionRemaining({
      quotaPeriods,
      amountTotal: null,
      amountUsed: null,
      quotaPerUnit: 1,
    })
    return [
      {
        id: 601,
        planId: 201,
        planTitle: '历史套餐档位',
        status: 'active',
        source: 'api-history',
        remainingQuotaStatus: remaining.remainingQuotaStatus,
        remainingAmount: remaining.remainingAmount,
        amountTotal: null,
        amountUsed: null,
        quotaPeriods,
        groupName: 'legacy-tier',
        startedAt,
        endsAt,
        nextResetAt: null,
      },
    ]
  }

  function resetAccountData(clearRedeemedCodes: boolean): void {
    const scenario = reader.getScenario()
    const siteId = reader.getSiteId()
    orderSeq = 1000
    subscriptionSeq = 700
    activeCheckout = null
    if (clearRedeemedCodes) {
      redeemedCodes.clear()
    }
    availableAffiliateQuotaRaw = 5_000_000
    availableAffiliateQuotaUsd = 12.5
    xmBalanceQuotaRaw = scenario === 'zero-balance' ? 0 : Math.round(25.5 * XM_QUOTA_PER_UNIT)
    apiBalanceUsd = scenario === 'zero-balance' ? 0 : 18.2
    billingPreference = siteId === 'xm' ? 'subscription_first' : null
    activeSubscriptions = buildSeedSubscriptions(scenario, siteId)

    const orderCreated = addDays(nowDate(), -1).toISOString()
    const orderDone = new Date(Date.parse(orderCreated) + 60_000).toISOString()
    orders =
      scenario === 'unauthenticated'
        ? []
        : [
            {
              id: 1,
              amount: 50,
              paidAmount: 47.5,
              tradeNo: 'XM202612240001',
              paymentMethod: 'alipay',
              paymentProvider: 'epay',
              createdAt: orderCreated,
              completedAt: orderDone,
              status: 'success',
            },
          ]
  }

  resetAccountData(true)

  function requireAuth(): UiResult<UiAccountLease, BillingErrorCode> {
    const scenario = reader.getScenario()
    const lease = reader.getLease()
    if (scenario === 'unauthenticated' || !lease) {
      return uiErr('UNAUTHENTICATED', '请先登录当前账号后再查看或操作充值与订阅。', { actionHint: 'sign-in' })
    }
    return uiOk(lease)
  }

  function currentBalanceSnapshot(siteId: UiSiteId): BillingBalanceSnapshot {
    if (siteId === 'xm') {
      return {
        siteId,
        quota: xmBalanceQuotaRaw,
        usedQuota: Math.round(4.5 * XM_QUOTA_PER_UNIT),
        quotaPerUnit: XM_QUOTA_PER_UNIT,
        quotaDisplayType: 'USD',
        usdExchangeRate: XM_USD_EXCHANGE_RATE,
        displayAmount: xmBalanceQuotaRaw / XM_QUOTA_PER_UNIT,
      }
    }
    return {
      siteId,
      quota: apiBalanceUsd,
      usedQuota: 0,
      quotaPerUnit: 1,
      quotaDisplayType: 'USD',
      usdExchangeRate: 1,
      displayAmount: apiBalanceUsd,
    }
  }

  function isSubscriptionCurrentlyActive(sub: SubscriptionRecord, nowMs: number): boolean {
    if (sub.status !== 'active') return false
    const endsMs = Date.parse(sub.endsAt)
    return Number.isFinite(endsMs) && endsMs > nowMs
  }

  function resolveSubscriptionsAtNow(): {
    readonly active: readonly SubscriptionRecord[]
    readonly all: readonly SubscriptionRecord[]
  } {
    const nowMs = nowDate().getTime()
    const active: SubscriptionRecord[] = []
    const all: SubscriptionRecord[] = []
    for (const sub of activeSubscriptions) {
      if (isSubscriptionCurrentlyActive(sub, nowMs)) {
        active.push(sub)
        all.push(sub)
      } else {
        const normalized: SubscriptionRecord =
          sub.status === 'active' ? { ...sub, status: 'expired' } : sub
        all.push(normalized)
      }
    }
    return { active, all }
  }

  function currentSubscriptionSnapshot(): SubscriptionSelfSnapshot {
    const plans = buildPlans(reader.getScenario(), reader.getSiteId())
    const { active, all } = resolveSubscriptionsAtNow()
    const state: SubscriptionStateKind =
      plans.length === 0 ? 'no-subscription' : active.length === 0 ? 'unsubscribed' : 'subscribed'
    return {
      state,
      billingPreference,
      activeSubscriptions: active,
      allSubscriptions: all,
    }
  }

  const topup: TopupDomainService = {
    async getTopupInfo() {
      const auth = requireAuth()
      if (!auth.ok) return auth
      return uiOk(buildTopupInfo(reader.getScenario(), reader.getSiteId()))
    },

    async quoteTopupAmount(input) {
      const auth = requireAuth()
      if (!auth.ok) return auth
      if (!Number.isSafeInteger(input.amount) || input.amount <= 0) {
        return uiErr('INVALID_INPUT', '请输入大于 0 的整数充值数量。')
      }
      const siteId = reader.getSiteId()
      const info = buildTopupInfo(reader.getScenario(), siteId)
      return uiOk({
        amount: input.amount,
        payableAmount: computeTopupPayableAmount(siteId, info, input.amount),
      })
    },

    async createTopupPayment(input) {
      const auth = requireAuth()
      if (!auth.ok) return auth
      if (!Number.isSafeInteger(input.amount) || input.amount <= 0) {
        return uiErr('INVALID_INPUT', '充值数量必须为正整数。')
      }
      const methodType = typeof input.paymentMethod === 'string' ? input.paymentMethod.trim() : ''
      if (!methodType || methodType.length > 64) {
        return uiErr('INVALID_INPUT', '支付方式格式有误。')
      }
      const scenario = reader.getScenario()
      const siteId = reader.getSiteId()
      const info = buildTopupInfo(scenario, siteId)
      const matchedMethod = info.paymentMethods.find((m) => m.type === methodType)
      if (!matchedMethod || (matchedMethod.provider !== 'epay' && (matchedMethod.provider !== 'stripe' || siteId !== 'xm'))) {
        return uiErr('PAYMENT_METHOD_UNAVAILABLE', '该付款方式已暂停使用或不支持按量充值，请更换其他付款方式。', {
          actionHint: 'choose-other-payment',
        })
      }
      const effectiveMin = Math.max(info.minTopup, matchedMethod.minTopup)
      if (input.amount < effectiveMin) {
        return uiErr('INVALID_INPUT', `当前支付方式单笔最低充值金额为 ${effectiveMin}。`)
      }

      orderSeq += 1
      const tradeNo = `XM-${orderSeq}`
      const paidAmount = computeTopupPayableAmount(siteId, info, input.amount)
      const failed = scenario === 'failure'
      orders = [
        {
          id: orderSeq,
          amount: input.amount,
          paidAmount,
          tradeNo,
          paymentMethod: matchedMethod.type,
          paymentProvider: matchedMethod.provider,
          createdAt: nowIso(),
          completedAt: null,
          status: failed ? 'failed' : 'pending',
        },
        ...orders,
      ]

      if (failed) {
        activeCheckout = null
        emit({
          type: 'payment-window-terminal',
          sessionRevision: auth.data.sessionRevision,
          event: { status: 'failed', tradeNo },
        })
      } else {
        activeCheckout = { tradeNo, sessionRevision: auth.data.sessionRevision }
      }
      return uiOk({ opened: true, tradeNo })
    },

    async closePaymentWindow() {
      const auth = requireAuth()
      if (!auth.ok) return auth
      if (activeCheckout && activeCheckout.sessionRevision === auth.data.sessionRevision) {
        const closingTradeNo = activeCheckout.tradeNo
        activeCheckout = null
        emit({
          type: 'payment-window-terminal',
          sessionRevision: auth.data.sessionRevision,
          event: { status: 'closed', tradeNo: closingTradeNo, confirming: true },
        })
      } else {
        activeCheckout = null
      }
      return uiOk({ closed: true })
    },

    async listTopupOrders(query) {
      const auth = requireAuth()
      if (!auth.ok) return auth
      const page = query?.page ?? 1
      const pageSize = query?.pageSize ?? 20
      const kw = query?.keyword?.trim()
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
        return uiErr('INVALID_INPUT', '订单分页参数格式有误。')
      }
      const filtered = kw ? orders.filter((o) => o.tradeNo.includes(kw)) : orders
      const start = (page - 1) * pageSize
      return uiOk({
        page,
        pageSize,
        total: filtered.length,
        orders: filtered.slice(start, start + pageSize).map(order => ({ ...order })),
      })
    },

    async redeemTopupCode(input) {
      const auth = requireAuth()
      if (!auth.ok) return auth
      const code = input.code.trim()
      if (!code || code.length > 256) {
        return uiErr('INVALID_INPUT', '请输入有效的兑换码。')
      }
      const normalized = code.toLowerCase()
      if (reader.getScenario() === 'failure' || normalized === 'invalid' || redeemedCodes.has(normalized)) {
        return uiErr('REDEMPTION_INVALID', '兑换码无效或已被使用。')
      }
      redeemedCodes.add(normalized)
      const siteId = reader.getSiteId()
      let quotaAdded: number
      if (siteId === 'xm') {
        quotaAdded = 10 * XM_QUOTA_PER_UNIT
        xmBalanceQuotaRaw += quotaAdded
      } else {
        quotaAdded = 10
        apiBalanceUsd = roundUsd(apiBalanceUsd + 10)
      }
      const snapshot = currentBalanceSnapshot(siteId)
      const rev = auth.data.sessionRevision
      emitSequence(rev, [
        { type: 'balance-changed', sessionRevision: rev, balance: snapshot },
        { type: 'usage-changed', sessionRevision: rev, scope: 'redemption' },
      ])
      return uiOk({ quotaAdded, type: 'balance' })
    },

    async transferAffiliateQuota(input) {
      const auth = requireAuth()
      if (!auth.ok) return auth
      const siteId = reader.getSiteId()
      if (siteId === 'xm') {
        if (!Number.isSafeInteger(input.quota) || input.quota <= 0) {
          return uiErr('INVALID_INPUT', '邀请额度必须为大于 0 的整数单位。')
        }
        if (input.quota > availableAffiliateQuotaRaw) {
          return uiErr('AFFILIATE_TRANSFER_REJECTED', '可转入邀请额度不足。')
        }
        availableAffiliateQuotaRaw -= input.quota
        xmBalanceQuotaRaw += input.quota
        emit({ type: 'balance-changed', sessionRevision: auth.data.sessionRevision, balance: currentBalanceSnapshot(siteId) })
        return uiOk({ transferred: true })
      }
      if (!Number.isFinite(input.quota) || input.quota <= 0) {
        return uiErr('INVALID_INPUT', '邀请额度格式有误。')
      }
      if (Math.abs(input.quota - availableAffiliateQuotaUsd) > 1e-9) {
        return uiErr('AFFILIATE_TRANSFER_REJECTED', '返利只能一次性全部转入，请使用当前可转余额。')
      }
      availableAffiliateQuotaUsd = 0
      apiBalanceUsd = roundUsd(apiBalanceUsd + input.quota)
      emit({ type: 'balance-changed', sessionRevision: auth.data.sessionRevision, balance: currentBalanceSnapshot(siteId) })
      return uiOk({ transferred: true })
    },

    async openInvoicePortal() {
      const auth = requireAuth()
      if (!auth.ok) return auth
      if (reader.getScenario() === 'failure') {
        return uiErr('INVOICE_PORTAL_UNAVAILABLE', '开票中心打开失败，请稍后重试；如仍无法打开，请联系客服。', {
          retryable: true,
          actionHint: 'retry',
        })
      }
      return uiOk({ opened: true })
    },
  }

  const subscription: SubscriptionDomainService = {
    async listPlans() {
      const auth = requireAuth()
      if (!auth.ok) return auth
      return uiOk(buildPlans(reader.getScenario(), reader.getSiteId()))
    },

    async getSelf() {
      const auth = requireAuth()
      if (!auth.ok) return auth
      return uiOk(currentSubscriptionSnapshot())
    },

    async updateBillingPreference(input) {
      const auth = requireAuth()
      if (!auth.ok) return auth
      if (reader.getSiteId() === 'api') {
        return uiErr('UNSUPPORTED', '当前账号暂不支持修改订阅与余额的扣费顺序。')
      }
      billingPreference = input.preference
      emit({
        type: 'subscription-changed',
        sessionRevision: auth.data.sessionRevision,
        subscription: currentSubscriptionSnapshot(),
      })
      return uiOk({ billingPreference: input.preference })
    },

    async createSubscriptionPayment(input) {
      const auth = requireAuth()
      if (!auth.ok) return auth
      if (!Number.isSafeInteger(input.planId) || input.planId <= 0) {
        return uiErr('INVALID_INPUT', '订阅套餐编号格式有误。')
      }
      const validProviders = new Set<SubscriptionPaymentProvider>(['epay', 'stripe', 'creem', 'waffo-pancake'])
      if (!validProviders.has(input.provider)) {
        return uiErr('INVALID_INPUT', '订阅支付渠道格式有误。')
      }
      const rawPaymentMethod = (input as { readonly paymentMethod?: unknown }).paymentMethod
      if (input.provider !== 'epay' && rawPaymentMethod !== undefined) {
        return uiErr('INVALID_INPUT', '当前订阅支付渠道不接受支付方式参数。')
      }

      const scenario = reader.getScenario()
      const siteId = reader.getSiteId()
      const caps = buildCapabilities(siteId)
      const plans = buildPlans(scenario, siteId)
      const plan = plans.find((p) => p.id === input.planId)
      if (!plan) {
        return uiErr('PLAN_NOT_FOUND', '未找到对应的订阅套餐。')
      }
      if (!caps.supportedSubscriptionProviders.includes(input.provider) || !plan.supportedProviders.includes(input.provider)) {
        return uiErr('PAYMENT_METHOD_UNAVAILABLE', '所选套餐暂不支持该支付渠道，请更换支付方式。', {
          actionHint: 'choose-other-payment',
        })
      }

      const info = buildTopupInfo(scenario, siteId)
      if (input.provider === 'epay') {
        if (typeof rawPaymentMethod !== 'string') {
          return uiErr('INVALID_INPUT', '订阅支付方式不能为空。')
        }
        const method = rawPaymentMethod.trim()
        if (!method || method.length > 64) {
          return uiErr('INVALID_INPUT', '订阅支付方式格式有误。')
        }
        const matched = info.paymentMethods.find((m) => m.type === method && m.provider === 'epay')
        if (!matched) {
          return uiErr('PAYMENT_METHOD_UNAVAILABLE', '该付款方式已暂停使用，请更换其他付款方式。', {
            actionHint: 'choose-other-payment',
          })
        }
      } else if (input.provider === 'stripe' && !info.stripeTopupEnabled) {
        return uiErr('PAYMENT_METHOD_UNAVAILABLE', '该支付渠道当前未启用，请更换支付方式。', {
          actionHint: 'choose-other-payment',
        })
      }

      orderSeq += 1
      const tradeNo = `SUB-${orderSeq}`
      if (scenario === 'failure') {
        activeCheckout = null
        emit({
          type: 'payment-window-terminal',
          sessionRevision: auth.data.sessionRevision,
          event: { status: 'unconfirmed', tradeNo, confirming: false },
        })
      } else {
        activeCheckout = { tradeNo, sessionRevision: auth.data.sessionRevision }
      }
      return uiOk({
        opened: true,
        tradeNo,
        expiresAt: new Date(nowDate().getTime() + 15 * 60_000).toISOString(),
      })
    },

    async purchaseWithBalance(input) {
      const auth = requireAuth()
      if (!auth.ok) return auth
      const scenario = reader.getScenario()
      const siteId = reader.getSiteId()
      if (siteId === 'api') {
        return uiErr('UNSUPPORTED', '当前账号暂不支持使用余额购买订阅。')
      }
      if (!Number.isSafeInteger(input.planId) || input.planId <= 0) {
        return uiErr('INVALID_INPUT', '订阅套餐编号格式有误。')
      }
      const plan = buildPlans(scenario, siteId).find((p) => p.id === input.planId)
      if (!plan) {
        return uiErr('PLAN_NOT_FOUND', '未找到对应的订阅套餐。')
      }
      if (!plan.allowBalancePay) {
        return uiErr('UNSUPPORTED', '该订阅套餐仅支持在线支付购买。')
      }
      const priceQuotaRaw = Math.round(plan.priceAmount * XM_QUOTA_PER_UNIT)
      if (xmBalanceQuotaRaw < priceQuotaRaw) {
        return uiErr('INSUFFICIENT_BALANCE', '当前账号余额不足以购买该订阅套餐，请先充值或选择在线支付。', {
          actionHint: 'topup',
        })
      }
      xmBalanceQuotaRaw -= priceQuotaRaw
      subscriptionSeq += 1
      const started = nowDate()
      const amountUsed = plan.totalAmount === null || plan.totalAmount <= 0 ? null : 0
      const remaining = resolveSubscriptionRemaining({
        amountTotal: plan.totalAmount,
        amountUsed,
        quotaPerUnit: XM_QUOTA_PER_UNIT,
      })
      activeSubscriptions = [
        ...activeSubscriptions,
        {
          id: subscriptionSeq,
          planId: plan.id,
          planTitle: plan.title,
          status: 'active',
          source: 'balance',
          remainingQuotaStatus: remaining.remainingQuotaStatus,
          remainingAmount: remaining.remainingAmount,
          amountTotal: plan.totalAmount,
          amountUsed,
          groupName: plan.upgradeGroup,
          startedAt: started.toISOString(),
          endsAt: computeSubscriptionEndsAt(started, plan),
          nextResetAt: null,
        },
      ]
      const rev = auth.data.sessionRevision
      emitSequence(rev, [
        { type: 'balance-changed', sessionRevision: rev, balance: currentBalanceSnapshot(siteId) },
        { type: 'subscription-changed', sessionRevision: rev, subscription: currentSubscriptionSnapshot() },
      ])
      return uiOk({ purchased: true })
    },

    async closePaymentWindow() {
      return topup.closePaymentWindow()
    },
  }

  const service: BillingDomainService = {
    async getCapabilities() {
      return uiOk(buildCapabilities(reader.getSiteId()))
    },

    async getBalance() {
      const auth = requireAuth()
      if (!auth.ok) return auth
      return uiOk(currentBalanceSnapshot(reader.getSiteId()))
    },

    topup,
    subscription,

    subscribe(listener): UiUnsubscribe {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  function getFundsStatusImpl(): MockBillingFundsStatus {
    const scenario = reader.getScenario()
    const lease = reader.getLease()
    if (scenario === 'unauthenticated' || !lease) {
      return {
        available: false,
        billingPreference,
        hasWalletFunds: false,
        hasUsableSubscription: false,
      }
    }
    const siteId = reader.getSiteId()
    const hasWalletFunds = siteId === 'xm' ? xmBalanceQuotaRaw > 0 : apiBalanceUsd > 0
    const { active } = resolveSubscriptionsAtNow()
    const hasUsableSubscription = active.some(
      (sub) =>
        sub.remainingQuotaStatus === 'unlimited' ||
        sub.remainingQuotaStatus === 'unknown' ||
        (sub.remainingAmount !== null && sub.remainingAmount > 0),
    )
    const available =
      billingPreference === 'subscription_only'
        ? hasUsableSubscription
        : billingPreference === 'wallet_only'
          ? hasWalletFunds
          : hasWalletFunds || hasUsableSubscription
    return {
      available,
      billingPreference,
      hasWalletFunds,
      hasUsableSubscription,
    }
  }

  return {
    service,
    getFundsStatus: getFundsStatusImpl,
    hasAvailableFunds() {
      return getFundsStatusImpl().available
    },
    resetStateForStateChange() {
      resetAccountData(false)
    },
    resetStateForAccountSwitch() {
      resetAccountData(true)
    },
    broadcastAccountReset(lease, targetRevision) {
      if (reader.getSessionRevision() !== targetRevision) return
      emit({ type: 'account-scope-reset', sessionRevision: targetRevision, lease })
    },
    resetForStateChange() {
      resetAccountData(false)
    },
    emitAccountReset(lease) {
      resetAccountData(true)
      emit({ type: 'account-scope-reset', sessionRevision: reader.getSessionRevision(), lease })
    },
  }
}
