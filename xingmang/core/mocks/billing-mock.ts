import type {
  BillingBalanceSnapshot,
  BillingCapabilities,
  BillingDomainEvent,
  BillingDomainService,
  BillingErrorCode,
  SubscriptionBillingPreference,
  SubscriptionDomainService,
  SubscriptionPlan,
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
}

export interface MockBillingController {
  readonly service: BillingDomainService
  resetForStateChange(): void
  emitAccountReset(lease: UiAccountLease | null): void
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
  const base: TopupPaymentMethod[] = [
    { type: 'alipay', displayName: '支付宝', provider: 'epay', minTopup: 1 },
  ]
  if (scenario !== 'failure') {
    base.push({ type: 'wxpay', displayName: '微信支付', provider: 'epay', minTopup: 1 })
  }
  if (siteId === 'xm') {
    base.push({ type: 'stripe', displayName: '国际银行卡', provider: 'stripe', minTopup: 5 })
  }
  return base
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
      minTopup: 1,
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
    minTopup: 1,
    amountOptions: [10, 20, 50, 100, 200],
    discounts: {},
    creditMultiplier: 1.5,
  }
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
        totalAmount: 50,
        upgradeGroup: 'vip-standard',
        downgradeGroup: '',
        quotaResetPeriod: 'daily',
        quotaResetCustomSeconds: 0,
        supportedProviders: ['epay', 'stripe'],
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
  let balanceAmount = 25.5
  let availableAffiliateQuota = 10
  let billingPreference: SubscriptionBillingPreference | null = 'subscription_first'
  let activeSubscriptions: SubscriptionRecord[] = []
  let orders: TopupOrder[] = []

  function emit(event: BillingDomainEvent): void {
    for (const listener of listeners) {
      listener(event)
    }
  }

  function resetAccountData(): void {
    const scenario = reader.getScenario()
    const siteId = reader.getSiteId()
    orderSeq = 1000
    availableAffiliateQuota = siteId === 'api' ? 12.5 : 10
    balanceAmount = scenario === 'zero-balance' ? 0 : siteId === 'xm' ? 25.5 : 18.2
    billingPreference = siteId === 'xm' ? 'subscription_first' : null

    if (
      scenario === 'no-subscription' ||
      scenario === 'unsubscribed' ||
      scenario === 'zero-balance' ||
      scenario === 'unauthenticated'
    ) {
      activeSubscriptions = []
    } else if (siteId === 'xm') {
      activeSubscriptions = [
        {
          id: 501,
          planId: 101,
          planTitle: '标准月度套餐',
          status: 'active',
          source: 'xm',
          remainingQuotaStatus: 'known',
          remainingAmount: 37.5,
          amountTotal: 50,
          amountUsed: 12.5,
          groupName: 'vip-standard',
          startedAt: '2026-12-01T00:00:00.000Z',
          endsAt: '2027-01-01T00:00:00.000Z',
          nextResetAt: '2026-12-25T00:00:00.000Z',
        },
      ]
    } else {
      activeSubscriptions = [
        {
          id: 601,
          planId: 201,
          planTitle: '历史套餐档位',
          status: 'active',
          source: 'api-history',
          remainingQuotaStatus: 'unlimited',
          remainingAmount: null,
          amountTotal: null,
          amountUsed: null,
          quotaPeriods: [
            {
              period: 'daily',
              limit: 20,
              limitState: 'limited',
              used: 3.4,
              windowStartedAt: '2026-12-24T00:00:00.000Z',
            },
            {
              period: 'weekly',
              limit: null,
              limitState: 'unlimited',
              used: 12.8,
              windowStartedAt: '2026-12-21T00:00:00.000Z',
            },
          ],
          groupName: 'legacy-tier',
          startedAt: '2026-12-01T00:00:00.000Z',
          endsAt: '2027-01-01T00:00:00.000Z',
          nextResetAt: null,
        },
      ]
    }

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
              createdAt: '2026-12-23T12:00:00.000Z',
              completedAt: '2026-12-23T12:01:00.000Z',
              status: 'success',
            },
          ]
  }

  resetAccountData()

  function requireAuth(): UiResult<UiAccountLease, BillingErrorCode> {
    const scenario = reader.getScenario()
    const lease = reader.getLease()
    if (scenario === 'unauthenticated' || !lease) {
      return uiErr('UNAUTHENTICATED', '请先登录当前账号后再查看或操作充值与订阅。', { actionHint: 'sign-in' })
    }
    return uiOk(lease)
  }

  function currentBalanceSnapshot(siteId: UiSiteId): BillingBalanceSnapshot {
    const perUnit = siteId === 'xm' ? 500_000 : 1
    return {
      siteId,
      quota: Math.round(balanceAmount * perUnit),
      usedQuota: Math.round(4.5 * perUnit),
      quotaPerUnit: perUnit,
      quotaDisplayType: 'USD',
      usdExchangeRate: 7.2,
      displayAmount: balanceAmount,
    }
  }

  function currentSubscriptionSnapshot(): SubscriptionSelfSnapshot {
    const plans = buildPlans(reader.getScenario(), reader.getSiteId())
    const state: SubscriptionStateKind =
      plans.length === 0 ? 'no-subscription' : activeSubscriptions.length === 0 ? 'unsubscribed' : 'subscribed'
    return {
      state,
      billingPreference,
      activeSubscriptions,
      allSubscriptions: activeSubscriptions,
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
      if (siteId === 'xm') {
        const discount = info.discounts[String(input.amount)] ?? 1
        return uiOk({
          amount: input.amount,
          payableAmount: Math.round(input.amount * discount * 100) / 100,
        })
      }
      // 历史账号充值时附带 2% 渠道手续费，实付金额向上保留两位小数。
      return uiOk({
        amount: input.amount,
        payableAmount: Math.ceil(input.amount * 1.02 * 100) / 100,
      })
    },

    async createTopupPayment(input) {
      const auth = requireAuth()
      if (!auth.ok) return auth
      if (!Number.isSafeInteger(input.amount) || input.amount <= 0) {
        return uiErr('INVALID_INPUT', '充值数量必须为正整数。')
      }
      const scenario = reader.getScenario()
      const siteId = reader.getSiteId()
      const methods = buildPaymentMethods(scenario, siteId)
      if (!methods.some((m) => m.type === input.paymentMethod.trim())) {
        return uiErr('PAYMENT_METHOD_UNAVAILABLE', '该付款方式已暂停使用，请更换其他付款方式。', {
          actionHint: 'choose-other-payment',
        })
      }
      orderSeq += 1
      const tradeNo = `XM-${orderSeq}`
      orders = [
        {
          id: orderSeq,
          amount: input.amount,
          paidAmount: input.amount,
          tradeNo,
          paymentMethod: input.paymentMethod,
          paymentProvider: 'epay',
          createdAt: new Date().toISOString(),
          completedAt: scenario === 'failure' ? null : new Date().toISOString(),
          status: scenario === 'failure' ? 'failed' : 'pending',
        },
        ...orders,
      ]
      if (scenario === 'failure') {
        emit({
          type: 'payment-window-terminal',
          event: { status: 'failed', tradeNo },
        })
      }
      return uiOk({ opened: true, tradeNo })
    },

    async closePaymentWindow() {
      const auth = requireAuth()
      if (!auth.ok) return auth
      emit({
        type: 'payment-window-terminal',
        event: { status: 'closed', tradeNo: orders[0]?.tradeNo ?? null, confirming: true },
      })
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
        orders: filtered.slice(start, start + pageSize),
      })
    },

    async redeemTopupCode(input) {
      const auth = requireAuth()
      if (!auth.ok) return auth
      const code = input.code.trim()
      if (!code || code.length > 256) {
        return uiErr('INVALID_INPUT', '请输入有效的兑换码。')
      }
      if (reader.getScenario() === 'failure' || code.toLowerCase() === 'invalid') {
        return uiErr('REDEMPTION_INVALID', '兑换码无效或已被使用。')
      }
      balanceAmount = Math.round((balanceAmount + 10) * 100) / 100
      const snapshot = currentBalanceSnapshot(reader.getSiteId())
      emit({ type: 'balance-changed', balance: snapshot })
      emit({ type: 'usage-changed', scope: 'redemption' })
      return uiOk({ quotaAdded: 10 * snapshot.quotaPerUnit, type: 'balance' })
    },

    async transferAffiliateQuota(input) {
      const auth = requireAuth()
      if (!auth.ok) return auth
      const siteId = reader.getSiteId()
      if (!Number.isFinite(input.quota) || input.quota <= 0) {
        return uiErr('INVALID_INPUT', '邀请额度格式有误。')
      }
      if (siteId === 'api' && Math.abs(input.quota - availableAffiliateQuota) > 1e-9) {
        return uiErr('AFFILIATE_TRANSFER_REJECTED', '返利只能一次性全部转入，请使用当前可转余额。')
      }
      if (input.quota > availableAffiliateQuota) {
        return uiErr('AFFILIATE_TRANSFER_REJECTED', '可转入邀请额度不足。')
      }
      availableAffiliateQuota = Math.round((availableAffiliateQuota - input.quota) * 100) / 100
      balanceAmount = Math.round((balanceAmount + input.quota) * 100) / 100
      emit({ type: 'balance-changed', balance: currentBalanceSnapshot(siteId) })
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
      emit({ type: 'subscription-changed', subscription: currentSubscriptionSnapshot() })
      return uiOk({ billingPreference: input.preference })
    },

    async createSubscriptionPayment(input) {
      const auth = requireAuth()
      if (!auth.ok) return auth
      const scenario = reader.getScenario()
      const siteId = reader.getSiteId()
      const plans = buildPlans(scenario, siteId)
      const plan = plans.find((p) => p.id === input.planId)
      if (!plan) {
        return uiErr('PLAN_NOT_FOUND', '未找到对应的订阅套餐。')
      }
      if (!plan.supportedProviders.includes(input.provider)) {
        return uiErr('PAYMENT_METHOD_UNAVAILABLE', '所选套餐暂不支持该支付渠道，请更换支付方式。', {
          actionHint: 'choose-other-payment',
        })
      }
      if (input.provider === 'epay') {
        const method = input.paymentMethod?.trim() ?? ''
        const methods = buildPaymentMethods(scenario, siteId)
        if (!method || !methods.some((m) => m.type === method)) {
          return uiErr('PAYMENT_METHOD_UNAVAILABLE', '该付款方式已暂停使用，请更换其他付款方式。', {
            actionHint: 'choose-other-payment',
          })
        }
      }
      orderSeq += 1
      const tradeNo = `SUB-${orderSeq}`
      if (scenario === 'failure') {
        emit({
          type: 'payment-window-terminal',
          event: { status: 'unconfirmed', tradeNo, confirming: false },
        })
      }
      return uiOk({
        opened: true,
        tradeNo,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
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
      const plan = buildPlans(scenario, siteId).find((p) => p.id === input.planId)
      if (!plan) {
        return uiErr('PLAN_NOT_FOUND', '未找到对应的订阅套餐。')
      }
      if (!plan.allowBalancePay) {
        return uiErr('UNSUPPORTED', '该订阅套餐仅支持在线支付购买。')
      }
      if (balanceAmount < plan.priceAmount) {
        return uiErr('INSUFFICIENT_BALANCE', '当前账号余额不足以购买该订阅套餐，请先充值或选择在线支付。', {
          actionHint: 'topup',
        })
      }
      balanceAmount = Math.round((balanceAmount - plan.priceAmount) * 100) / 100
      activeSubscriptions = [
        ...activeSubscriptions,
        {
          id: 700 + orderSeq,
          planId: plan.id,
          planTitle: plan.title,
          status: 'active',
          source: 'balance',
          remainingQuotaStatus: plan.totalAmount === null ? 'unknown' : 'known',
          remainingAmount: plan.totalAmount,
          amountTotal: plan.totalAmount,
          amountUsed: 0,
          groupName: plan.upgradeGroup,
          startedAt: new Date().toISOString(),
          endsAt: '2027-01-24T00:00:00.000Z',
          nextResetAt: null,
        },
      ]
      emit({ type: 'balance-changed', balance: currentBalanceSnapshot(siteId) })
      emit({ type: 'subscription-changed', subscription: currentSubscriptionSnapshot() })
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

  return {
    service,
    resetForStateChange() {
      resetAccountData()
    },
    emitAccountReset(lease) {
      resetAccountData()
      emit({ type: 'account-scope-reset', lease })
    },
  }
}
