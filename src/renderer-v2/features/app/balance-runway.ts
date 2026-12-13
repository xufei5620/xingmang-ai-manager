import { useEffect, useRef, useState } from 'react'
import type { AccountBalance } from '../../../../electron/ipc-contract'
import type { UsableSubscription } from '../../../../electron/subscription-summary'
import type { BalanceUsage, ToolsApi } from '../tools/api'

/** 余额折成美元；还没读到、换算比例不对时为 null。 */
export function balanceDollars(balance: AccountBalance | null): number | null {
  return balance && balance.quotaPerUnit > 0 ? balance.quota / balance.quotaPerUnit : null
}

/**
 * 「余额还能用多久」：侧栏账号卡上那行小字、进度条，和侧栏「充值」后面的「余额低」读同一个判断
 * （v4 方案问 6）。按最近 7 天的用量算，订阅剩下的额度也算进去；算不出用量时退回「不到 $5」。
 */
export interface BalanceRunway {
  /** 能花的美元：钱包加上订阅剩下的；订阅不限额、额度会按期恢复、或订阅还没读到（不知道有没有）时为 null。 */
  usableUsd: number | null
  /** 约还能用几天；订阅不限额、额度会按期恢复、最近 7 天没用量或用量还没读到时为 null。 */
  days: number | null
  low: boolean
  /** 钱包是 $0、也没有订阅（和首页 homeWalletEmpty 同一个判断）：几处不再说「不到 1 天就会用完」，改说用完了。缺省 = 不是。 */
  empty?: boolean
  subscriptionOnly?: boolean
  grouped?: boolean
  cappedByExpiry?: boolean
}

/** 按最近用量不够这么多天就算余额低。 */
export const lowRunwayDays = 7
/** 算不出用量时的退路，和「余额跌破 $5」那条提醒同一个数。 */
export const lowBalanceFallbackUsd = 5
/** 进度条按这么多天算满。 */
const fullRunwayDays = 30

export function buildBalanceRunway({ walletUsd, subscription, subscriptionUnknown = false, weekUsageUsd, subscriptionOnly, now = Date.now() }: {
  /** 订阅耗尽或到期后也不能丢掉此设置。 */
  subscriptionOnly?: boolean
  now?: number
  walletUsd: number | null
  subscription: UsableSubscription | null
  /** 订阅还没读到（刚登录、读失败）：subscription 的 null 不代表没有订阅。缺省 = 读到了。 */
  subscriptionUnknown?: boolean
  /** 最近 7 天花了多少美元；没读到为 null。 */
  weekUsageUsd: number | null
}): BalanceRunway | null {
  if (walletUsd === null || !Number.isFinite(walletUsd)) return null
  const uncertain = { usableUsd: null, days: null, low: false }
  if (!subscription && subscriptionUnknown) return uncertain
  const only = subscriptionOnly || subscription?.subscriptionOnly
  const until = subscription ? Date.parse(subscription.endsAt) : 0
  if (subscription && !Number.isFinite(until)) return uncertain
  if (until <= now) subscription = null
  if (only && (!subscription || subscription.remainingUsd === 0)) {
    return { usableUsd: 0, days: null, low: false, subscriptionOnly: true }
  }
  // 历史账号的不同分组不能相加；多个套餐或滚动额度也无法从总花费推断每份的扣费速度。
  if (subscription?.byGroup) return { ...uncertain, grouped: true }
  if (subscription && (subscription.resetsAt || subscription.multiple || subscription.remainingUsd === null
    || !Number.isFinite(subscription.remainingUsd) || subscription.remainingUsd < 0)) return uncertain
  const daily = weekUsageUsd !== null && Number.isFinite(weekUsageUsd) && weekUsageUsd > 0 ? weekUsageUsd / 7 : null
  const wallet = only ? 0 : walletUsd
  const extra = subscription?.remainingUsd ?? 0
  const usableUsd = wallet + extra
  let days: number | null = null
  let cappedByExpiry = false
  if (daily) {
    const walletDays = Math.max(0, wallet) / daily
    const term = Math.max(0, (until - now) / 86_400_000 - (subscription?.walletFirst ? walletDays : 0))
    cappedByExpiry = extra > 0 && extra / daily > term
    days = Math.floor(Math.max(0, wallet / daily + Math.min(extra / daily, term)))
  }
  const low = days !== null ? days < lowRunwayDays : usableUsd < lowBalanceFallbackUsd
  return { usableUsd, days, low, ...(!subscription && walletUsd <= 0 ? { empty: true as const } : {}),
    ...(only ? { subscriptionOnly: true } : {}), ...(cappedByExpiry ? { cappedByExpiry: true } : {}) }
}

/**
 * 顶部余额和「充值」按钮的颜色档位。有能用的订阅一律算够；订阅还没读到时，钱包看着不够的也先用中性档，
 * 免得靠订阅用的客户刚打开软件就看到一片红（F1）。
 */
export function balanceTier(walletUsd: number | null, subscription: UsableSubscription | null, subscriptionUnknown = false): 'ok' | 'warn' | 'bad' | 'zero' | 'neutral' {
  if (subscription?.quotaUnknown || subscription?.byGroup) return 'neutral'
  if (subscription) return 'ok'
  if (walletUsd === null || subscriptionUnknown && walletUsd < 20) return 'neutral'
  return walletUsd <= 0 ? 'zero' : walletUsd < 5 ? 'bad' : walletUsd < 20 ? 'warn' : 'ok'
}

/** 钱包是 $0、没订阅、按最近用量算出来「0 天」：这时说「不到 1 天就会用完」是错的，钱已经没了。 */
export function balanceRunwayEmpty(runway: BalanceRunway | null): runway is BalanceRunway & { days: number } {
  return runway?.empty === true && runway.days !== null && runway.days < 1
}

/** 账号卡上那行小字；天数算不出来时为 null，那一行留给别的说明。 */
export function balanceRunwayText(runway: BalanceRunway | null): string | null {
  if (runway?.subscriptionOnly && runway.usableUsd === 0) return '只用订阅，当前无可用额度'
  if (runway?.grouped) return '订阅按分组单独计费'
  if (!runway || runway.days === null) return null
  if (balanceRunwayEmpty(runway)) return '余额已用尽，请充值后使用'
  const lead = runway.subscriptionOnly ? '只用订阅，' : runway.cappedByExpiry ? '按有效期，' : runway.low ? '余额不足，' : '按近期用量，'
  if (runway.days > 365) return `${lead}可用一年以上`
  if (runway.days < 1) return `${lead}预计不足 1 天`
  return `${lead}预计可用 ${runway.days} 天`
}

/** 进度条宽度（百分比）：30 天算满，再少也留一点，看得出是条进度条。 */
export function balanceRunwayMeter(days: number): number {
  return Math.max(6, Math.min(100, Math.round(days / fullRunwayDays * 100)))
}

/** 侧栏一直在，用量却要多问后台两次：换账号时读一次，之后最多十分钟一次。 */
export const runwayUsageRefreshMs = 10 * 60_000

/**
 * 账号卡要的最近用量。跟着余额刷新（tick）看一眼：首页一分钟内读过的直接拿来，
 * 离上次自己读不到十分钟就不再问后台。scope 为 null（没登录、这个账号看不了用量）时不读。
 */
export function useRunwayUsage(api: Pick<ToolsApi, 'balanceUsage' | 'peekBalanceUsage'>, scope: string | null, tick: number | undefined): BalanceUsage | null {
  const [usage, setUsage] = useState<{ scope: string; usage: BalanceUsage } | null>(null)
  const loadedAt = useRef<{ scope: string; at: number } | null>(null)
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  useEffect(() => {
    if (!scope) return
    const peeked = api.peekBalanceUsage(scope)
    // 缓存里还是手上这一份就不换：每次都换一个新外壳，余额每刷新一次侧栏就多重画一遍（R8）。
    if (peeked) setUsage((current) => current?.scope === scope && current.usage === peeked ? current : { scope, usage: peeked })
    const last = loadedAt.current
    if (last?.scope === scope && Date.now() - last.at < runwayUsageRefreshMs) return
    loadedAt.current = { scope, at: Date.now() }
    // 换了账号，上一个账号的用量回来了也不要。
    api.balanceUsage(scope).then((value) => { if (scopeRef.current === scope) setUsage({ scope, usage: value }) }, () => undefined)
  }, [api, scope, tick])
  return usage && usage.scope === scope ? usage.usage : null
}
