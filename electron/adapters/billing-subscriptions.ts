import type {
  NewApiSubscription,
  NewApiSubscriptionPaymentProvider,
  NewApiSubscriptionPlan,
  NewApiSubscriptionSelf,
  SubscriptionQuotaPeriod,
} from '../new-api-client'

// 主进程构建的 rootDir 限定在 electron，测试再用 xingmang/core 的正式类型校验输出。
type UiSiteId = 'xm' | 'api'
type UiPlan = Omit<NewApiSubscriptionPlan, 'stripePriceId' | 'creemProductId' | 'waffoPancakeProductId'> & {
  supportedProviders: readonly NewApiSubscriptionPaymentProvider[]
}

interface RemainingQuota {
  remainingQuotaStatus: 'known' | 'unlimited' | 'unknown'
  remainingAmount: number | null
}

interface UiSubscription extends NewApiSubscription, RemainingQuota {
  planTitle: string
}

interface UiSubscriptionSelf extends Pick<NewApiSubscriptionSelf, 'billingPreference'> {
  state: 'no-subscription' | 'unsubscribed' | 'subscribed'
  activeSubscriptions: readonly UiSubscription[]
  allSubscriptions: readonly UiSubscription[]
}

const xmQuotaPerUsd = 500_000

function rawQuota(value: number | null): number | null {
  return value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function isValidPlan(siteId: UiSiteId, plan: NewApiSubscriptionPlan): boolean {
  if (!plan || typeof plan !== 'object') return false
  if (typeof plan.id !== 'number' || !Number.isSafeInteger(plan.id) || plan.id <= 0) return false
  if (typeof plan.priceAmount !== 'number' || !Number.isFinite(plan.priceAmount) || plan.priceAmount < 0) return false
  if (siteId === 'api' && (typeof plan.durationValue !== 'number' || !Number.isFinite(plan.durationValue) || plan.durationValue <= 0)) {
    return false
  }
  return true
}

export function toUiSubscriptionPlans(siteId: UiSiteId, plans: readonly NewApiSubscriptionPlan[]): readonly UiPlan[] {
  return plans.flatMap((plan) => {
    if (!isValidPlan(siteId, plan)) return []
    const supportedProviders: NewApiSubscriptionPaymentProvider[] = ['epay']
    if (siteId === 'xm') {
      if (plan.stripePriceId?.trim()) supportedProviders.push('stripe')
      if (plan.creemProductId?.trim()) supportedProviders.push('creem')
      if (plan.waffoPancakeProductId?.trim()) supportedProviders.push('waffo-pancake')
    }
    return [{
      id: plan.id, title: plan.title, subtitle: plan.subtitle,
      priceAmount: plan.priceAmount === 0 ? 0 : plan.priceAmount, currency: plan.currency,
      durationUnit: plan.durationUnit, durationValue: plan.durationValue, customSeconds: plan.customSeconds,
      allowBalancePay: siteId === 'xm' && plan.allowBalancePay,
      allowWalletOverflow: siteId === 'xm' && plan.allowWalletOverflow,
      maxPurchasePerUser: plan.maxPurchasePerUser, totalAmount: siteId === 'xm' ? rawQuota(plan.totalAmount) : null,
      upgradeGroup: plan.upgradeGroup, downgradeGroup: plan.downgradeGroup, quotaResetPeriod: plan.quotaResetPeriod,
      quotaResetCustomSeconds: plan.quotaResetCustomSeconds, supportedProviders,
    }]
  })
}

function xmRemaining(total: number | null, used: number | null): RemainingQuota {
  if (total === 0) return { remainingQuotaStatus: 'unlimited', remainingAmount: null }
  if (total === null || used === null) return { remainingQuotaStatus: 'unknown', remainingAmount: null }
  return { remainingQuotaStatus: 'known', remainingAmount: Math.max(0, total - used) / xmQuotaPerUsd }
}

function historyRemaining(periods: readonly SubscriptionQuotaPeriod[]): RemainingQuota {
  // 日、周、月限制同时生效。没有可计算的窗口时，只有明确都不限量才能显示不限量。
  let tightest: number | null = null
  let allUnlimited = periods.length > 0
  for (const { limitState, limit, used } of periods) {
    if (limitState === 'unlimited') continue
    allUnlimited = false
    if (limitState !== 'limited' || limit === null || used === null
      || !Number.isFinite(limit) || limit <= 0 || !Number.isFinite(used) || used < 0) continue
    const remaining = Math.max(0, limit - used)
    tightest = tightest === null ? remaining : Math.min(tightest, remaining)
  }
  if (tightest !== null) return { remainingQuotaStatus: 'known', remainingAmount: tightest }
  return { remainingQuotaStatus: allUnlimited ? 'unlimited' : 'unknown', remainingAmount: null }
}

export function toUiSubscriptionSelf(
  siteId: UiSiteId,
  self: NewApiSubscriptionSelf,
  plans: readonly NewApiSubscriptionPlan[],
  nowMs = Date.now(),
): UiSubscriptionSelf {
  const validPlans = plans.filter((plan) => isValidPlan(siteId, plan))
  // 历史站的 planId 来自 group_id，即便碰巧与商品编号相同，也不能拿它查套餐名。
  const titles = new Map(siteId === 'xm' ? validPlans.map((plan) => [plan.id, plan.title] as const) : [])

  function toRecord(row: NewApiSubscription): UiSubscription {
    const amountTotal = siteId === 'xm' ? rawQuota(row.amountTotal) : null
    const amountUsed = siteId === 'xm' ? rawQuota(row.amountUsed) : null
    const periods = siteId === 'api' ? row.quotaPeriods?.map(({ period, limit, limitState, used, windowStartedAt }) => ({
      period, limit, limitState, used, windowStartedAt,
    })) : undefined
    return {
      id: row.id, planId: row.planId, planTitle: titles.get(row.planId) ?? '', source: row.source,
      status: row.status === 'active' && Date.parse(row.endsAt) <= nowMs ? 'expired' : row.status,
      amountTotal, amountUsed,
      ...(siteId === 'xm' ? xmRemaining(amountTotal, amountUsed) : historyRemaining(periods ?? [])),
      ...(periods ? { quotaPeriods: periods } : {}),
      ...(row.groupName !== undefined ? { groupName: row.groupName } : {}),
      startedAt: row.startedAt, endsAt: row.endsAt, nextResetAt: row.nextResetAt,
    }
  }

  const activeSubscriptions = self.activeSubscriptions.filter((row) => {
    // 老记录可能没有起点，仍按服务端的生效列表判断；到期时间必须能确认。
    if (row.status !== 'active' || Date.parse(row.startedAt) > nowMs) return false
    return Date.parse(row.endsAt) > nowMs
  }).map(toRecord)
  // 已下架的套餐仍可能有生效中的订阅，不能用可购商品列表抹掉客户已有的权益。
  return {
    state: activeSubscriptions.length ? 'subscribed' : validPlans.length ? 'unsubscribed' : 'no-subscription',
    billingPreference: siteId === 'xm' ? self.billingPreference : null,
    activeSubscriptions,
    allSubscriptions: self.allSubscriptions.map(toRecord),
  }
}
