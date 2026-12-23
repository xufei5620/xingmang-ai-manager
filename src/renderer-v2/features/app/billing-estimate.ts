import type { AccountBalance, AccountSubscriptionSelf, RelaySite } from '../../../../electron/ipc-contract'
import { dollars } from '../../business-common'

export interface BillingEstimateInput {
  realm: RelaySite['accountBackend']
  /** 未读到、读取失败或已换账号时传 null，不能当成没有订阅。 */
  self: AccountSubscriptionSelf | null
  planNames: ReadonlyMap<number, string>
  balance: AccountBalance | null
  /** 这次确认的总价，保留不足一美分的精度。 */
  costUsd: number | null
  group: string
  nowSec: number
}

type Subscription = AccountSubscriptionSelf['activeSubscriptions'][number]
const uncertain = '扣费来源：不确定，以用量记录为准。'

function apiText(balance: AccountBalance | null): string {
  const current = balance && Number.isFinite(balance.displayAmount) ? `当前余额 ${dollars(balance.displayAmount)}。` : ''
  return `预计扣费来源：API。${current}`
}

function subscriptionText(name?: string): string {
  return name ? `预计扣费来源：订阅 · ${name}。` : '预计扣费来源：订阅。'
}

function coversCost({ amountTotal, amountUsed }: Subscription, costUsd: number, quotaPerUnit: number): boolean {
  // 只有明确的 0 表示不限额。有限额时按本次账号的换算比例逐份算，不能合并多份的余量。
  if (amountTotal === 0) return true
  if (amountTotal === null || !Number.isFinite(amountTotal) || amountTotal < 0
    || amountUsed === null || !Number.isFinite(amountUsed) || amountUsed < 0 || amountUsed >= amountTotal
    || !Number.isFinite(quotaPerUnit) || quotaPerUnit <= 0) return false
  const remainingUsd = (amountTotal - amountUsed) / quotaPerUnit
  return Number.isFinite(remainingUsd) && remainingUsd >= costUsd
}

export function billingEstimateText({ realm, self, planNames, balance, costUsd: quote, group, nowSec }: BillingEstimateInput): string {
  const now = nowSec * 1000
  if (!self || !Number.isFinite(now)) return uncertain
  const active: Subscription[] = []
  for (const item of self.activeSubscriptions) {
    if (item.status !== 'active') continue
    const start = Date.parse(item.startedAt)
    const end = Date.parse(item.endsAt)
    if (start > now || end <= now) continue
    if (!Number.isFinite(start) || !Number.isFinite(end)) return uncertain
    active.push(item)
  }

  // 历史账号没有按模型的报价，扣费来源只跟这次实际用的分组走。
  if (realm === 'sub2api') {
    if (!active.length) return apiText(balance)
    return group.trim() && active.some((item) => item.groupName === group) ? subscriptionText(group) : uncertain
  }

  const preference = self.billingPreference
  if (self.billingDataIncomplete || preference === null) return uncertain
  // 只有余额可扣时，未知报价或余额不足不改变扣费来源。是否允许提交由原有余额检查决定。
  if (preference === 'wallet_only' || !active.length) {
    return preference === 'subscription_only' ? uncertain : apiText(balance)
  }
  if (quote === null || !Number.isFinite(quote) || quote < 0) return uncertain
  // 与 account-price-list.ts 的单价精度一致，消除多段合计带来的浮点尾差。
  const costUsd = Math.round(quote * 1e10) / 1e10
  if (preference === 'wallet_first') {
    return balance && Number.isFinite(balance.displayAmount) && balance.displayAmount >= costUsd ? apiText(balance) : uncertain
  }
  if (preference !== 'subscription_first' && preference !== 'subscription_only') return uncertain
  if (!active.some((item) => coversCost(item, costUsd, balance?.quotaPerUnit ?? 0))) return uncertain

  // 首页取最晚到期的一份，服务端先扣最早到期的一份。只有每份都同名才报名字。
  const names = active.map((item) => planNames.get(item.planId)?.trim())
  return subscriptionText(names.every((name) => name === names[0]) ? names[0] : undefined)
}
