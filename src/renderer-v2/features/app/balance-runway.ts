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
}

/** 按最近用量不够这么多天就算余额低。 */
export const lowRunwayDays = 7
/** 算不出用量时的退路，和「余额跌破 $5」那条提醒同一个数。 */
export const lowBalanceFallbackUsd = 5
/** 进度条按这么多天算满。 */
const fullRunwayDays = 30

const dayMs = 86_400_000

export function buildBalanceRunway({ walletUsd, subscription, subscriptionUnknown = false, subscriptionOnly = false, weekUsageUsd, now = Date.now() }: {
  walletUsd: number | null
  subscription: UsableSubscription | null
  /** 订阅还没读到（刚登录、读失败）：subscription 的 null 不代表没有订阅。缺省 = 读到了。 */
  subscriptionUnknown?: boolean
  /** 扣费顺序是「只用订阅」（不管手上有没有能扣的订阅）；缺省 = 不是。 */
  subscriptionOnly?: boolean
  /** 最近 7 天花了多少美元；没读到为 null。 */
  weekUsageUsd: number | null
  /** 算订阅还有几天到期用的「现在」；缺省 = 此刻。 */
  now?: number
}): BalanceRunway | null {
  if (walletUsd === null) return null
  // 不知道有没有订阅，就算不出能花多少：不说还能用几天，也不挂「余额低」「余额为零」（F1）。
  // 钱包 $0、靠订阅用的客户在这段时间里被说成「用完了」，比晚一会儿说更糟。
  if (!subscription && subscriptionUnknown) return { usableUsd: null, days: null, low: false }
  // 「只用订阅」、手上却没有能扣的订阅（用完了、到期了）：钱包里的钱不会被扣，不能拿它算还能用几天
  // （S5，接手 #2375：订阅用完那一刻从「不足 1 天」跳成「预计可用 100 天」）。不说天数、不挂「余额低」——
  // 充钱包也解决不了，要续订阅或改扣费顺序。
  if (!subscription && subscriptionOnly) return { usableUsd: null, days: null, low: false }
  // 订阅额度会按天、按周或按月恢复（resetsAt）：剩下的只是这一期的，用完到点又回来，不能当一次性的钱
  // 去除日均。每天 $10、每天用 $8 的客户下午剩 $2，按一次性算天天说「不到 1 天就会用完」（F2）。
  // 订阅先扣、钱包兜底时，日均里有多少是订阅包掉的也分不出来，拿钱包单算同样会误报。这时同不限额的订阅：
  // 不说还能用几天、不挂「余额低」，提醒只看订阅自己快到期（首页 subscriptionWarning）。
  if (subscription?.resetsAt) return { usableUsd: null, days: null, low: false }
  // 「只用订阅」的账号钱包里的钱不会被扣，只算订阅剩下的。
  const usableUsd = !subscription ? walletUsd
    : subscription.remainingUsd === null ? null
      : subscription.subscriptionOnly ? subscription.remainingUsd
        : walletUsd + subscription.remainingUsd
  const estimate = usableUsd !== null && weekUsageUsd !== null && weekUsageUsd > 0
    ? runwayDays(walletUsd, subscription, weekUsageUsd / 7, now)
    : null
  const days = estimate ? Math.max(0, Math.floor(estimate.days)) : null
  // 撑不到的原因是订阅到期、不是钱不够时，不算「余额低」：首页那句「仅剩 $x……用尽后工具将暂停使用」、
  // 侧栏的「余额不足，」都说的是钱，快到期另由首页订阅到期那条提醒（subscriptionWarning）说。
  const low = days !== null ? days < lowRunwayDays && !estimate?.endsFirst : usableUsd !== null && usableUsd < lowBalanceFallbackUsd
  return { usableUsd, days, low, ...(!subscription && walletUsd <= 0 ? { empty: true as const } : {}) }
}

/**
 * 按每天花多少算还能用几天。订阅剩下的额度只能在到期前扣：到期先到，剩下的额度就用不上了，不能照额度算
 * （F4，接手 #2375：只用订阅、还有 10 天到期，以前按额度说「预计可用 56 天」）。先扣哪一边看扣费顺序：
 * 先扣订阅时订阅那几天在前、钱包接着用；先扣余额时钱包那几天在前，订阅只剩到期前没过完的那一段。
 * 订阅赶在到期前用得完时，算法同以前：钱包和订阅剩下的加起来除以日均。
 */
function runwayDays(walletUsd: number, subscription: UsableSubscription | null, dailyUsd: number, now: number): { days: number; endsFirst?: true } {
  const remainingUsd = subscription?.remainingUsd
  if (!subscription || remainingUsd === null || remainingUsd === undefined) return { days: walletUsd / dailyUsd }
  const together = { days: (subscription.subscriptionOnly ? remainingUsd : walletUsd + remainingUsd) / dailyUsd }
  const ends = Date.parse(subscription.endsAt)
  if (!Number.isFinite(ends)) return together
  const leftDays = Math.max(0, (ends - now) / dayMs)
  const subscriptionDays = remainingUsd / dailyUsd
  // endsFirst：最后停在订阅到期那一刻（之后没有钱包可接着扣）。
  if (subscription.subscriptionOnly) return subscriptionDays <= leftDays ? together : { days: leftDays, endsFirst: true }
  if (subscription.walletFirst) {
    const walletDays = walletUsd / dailyUsd
    if (walletDays >= leftDays) return { days: walletDays }
    return walletDays + subscriptionDays <= leftDays ? together : { days: leftDays, endsFirst: true }
  }
  return subscriptionDays <= leftDays ? together : { days: leftDays + walletUsd / dailyUsd }
}

/**
 * 顶部余额和「充值」按钮的颜色档位。有能用的订阅一律算够；订阅还没读到时，钱包看着不够的也先用中性档，
 * 免得靠订阅用的客户刚打开软件就看到一片红（F1）。
 */
export function balanceTier(walletUsd: number | null, subscription: UsableSubscription | null, subscriptionUnknown = false): 'ok' | 'warn' | 'bad' | 'zero' | 'neutral' {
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
  if (!runway || runway.days === null) return null
  if (balanceRunwayEmpty(runway)) return '余额已用尽，请充值后使用'
  const lead = runway.low ? '余额不足，' : '按近期用量，'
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
