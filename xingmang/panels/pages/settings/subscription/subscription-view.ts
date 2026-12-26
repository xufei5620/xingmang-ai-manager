import type { SubscriptionBillingPreference, SubscriptionPlan } from '../../../../core/billing-contract'
import { countDays, describeDay, describeFullDay, type Day } from '../records/calendar'
import { formatMoney, type Currency } from '../records/money'

const unitNames: Readonly<Record<SubscriptionPlan['durationUnit'], string>> = { year: '年', month: '月', day: '天', hour: '小时', custom: '' }

/** “/ 月”“/ 3 个月”“/ 30 天”。自定义时长换成天，零头不藏。 */
export function describePlanPeriod({ durationUnit, durationValue, customSeconds }: Pick<SubscriptionPlan, 'durationUnit' | 'durationValue' | 'customSeconds'>): string {
  if (durationUnit === 'custom') {
    const hours = customSeconds / 3600
    if (hours <= 0) return ''
    return hours % 24 === 0 ? `/ ${hours / 24} 天` : `/ ${Math.round(hours * 10) / 10} 小时`
  }
  if (durationValue === 1) return `/ ${unitNames[durationUnit]}`
  return `/ ${durationValue} ${durationUnit === 'month' ? '个' : ''}${unitNames[durationUnit]}`
}

export const quotaPeriodNames: Readonly<Record<SubscriptionPlan['quotaResetPeriod'], string>> = { never: '总额度', daily: '每日额度', weekly: '每周额度', monthly: '每月额度', custom: '每期额度' }

export interface PlanQuota {
  resetPeriod: SubscriptionPlan['quotaResetPeriod']
  /** 'unlimited' 是不限量；null 是站点没说，不写数。 */
  amount: number | 'unlimited' | null
}

export function describePlanQuota({ resetPeriod, amount }: PlanQuota, currency: Currency): string {
  const name = quotaPeriodNames[resetPeriod]
  if (amount === null) return `${name}以站点为准`
  return amount === 'unlimited' ? `${name}不限` : `${name} ${formatMoney(amount, currency, Number.isInteger(amount) ? 0 : 2)}`
}

export type CurrentSubscriptionPhase = 'active' | 'ending-soon' | 'exhausted' | 'ended'

export interface CurrentSubscription {
  id: string
  planTitle: string
  endsOn: Day
  /** 站点说已经失效的，不管日期到没到都算到期。 */
  ended: boolean
  quota: PlanQuota
  /** 站点没说用了多少时是 null。 */
  usedAmount: number | null
}

const endingSoonDays = 3

export function resolveSubscriptionPhase({ endsOn, ended, quota, usedAmount }: CurrentSubscription, today: Day): CurrentSubscriptionPhase {
  if (ended || endsOn < today) return 'ended'
  if (typeof quota.amount === 'number' && usedAmount !== null && usedAmount >= quota.amount) return 'exhausted'
  return countDays({ from: today, to: endsOn }) - 1 <= endingSoonDays ? 'ending-soon' : 'active'
}

/** 跨年的写上年份：一年期的套餐只写几月几日，看不出是哪一年。 */
export function describeEndDay(day: Day, today: Day): string {
  return countDays({ from: today, to: day }) > 300 ? describeFullDay(day) : describeDay(day)
}

export function describeSubscriptionEnd({ endsOn }: CurrentSubscription, phase: CurrentSubscriptionPhase, today: Day): string {
  const day = describeEndDay(endsOn, today)
  if (phase === 'ended') return `${day}已到期`
  if (phase !== 'ending-soon') return `${day}到期`
  const daysLeft = countDays({ from: today, to: endsOn }) - 1
  return daysLeft > 0 ? `${day}到期，剩余 ${daysLeft} 天` : `${day}到期，今天是最后一天`
}

/**
 * 这一份用不了以后从哪里扣，照客户选的扣费顺序说。
 * 还有别的订阅能用、或者站点没有这项设置，都不说从余额扣。
 */
export function describeChargeSource(subscription: CurrentSubscription, all: ReadonlyArray<CurrentSubscription>, preference: SubscriptionBillingPreference | null, today: Day): string | null {
  const usable = all.some((other) => {
    if (other.id === subscription.id) return false
    const phase = resolveSubscriptionPhase(other, today)
    return phase === 'active' || phase === 'ending-soon'
  })
  if (preference === 'subscription_only') return usable ? '当前使用其他订阅' : '当前不从余额扣费'
  if (preference === 'subscription_first') return usable ? '当前使用其他订阅' : '当前从余额扣费'
  return preference === null ? null : '当前从余额扣费'
}

export interface BillingPreferenceOption {
  value: SubscriptionBillingPreference
  label: string
  description: string
}

export const billingPreferences: ReadonlyArray<BillingPreferenceOption> = [
  { value: 'subscription_first', label: '优先使用订阅', description: '订阅额度用完后，从余额扣除' },
  { value: 'wallet_first', label: '优先使用余额', description: '余额用完后，使用订阅额度' },
  { value: 'subscription_only', label: '仅使用订阅', description: '订阅额度用完后停止，不使用余额' },
  { value: 'wallet_only', label: '仅使用余额', description: '不使用订阅额度' },
]
