import { describe, expect, it } from 'vitest'
import type { UsableSubscription } from '../../../../electron/subscription-summary'
import { balanceRunwayMeter, balanceRunwayText, balanceTier, buildBalanceRunway } from './balance-runway'

function plan(overrides: Partial<UsableSubscription> = {}): UsableSubscription {
  return { name: '月卡', remainingUsd: 20, endsAt: '2099-11-01T00:00:00Z', expiringSoon: false, lowRemaining: false, subscriptionOnly: false, ...overrides }
}

describe('balance runway', () => {
  it('never spends wallet funds in subscription-only mode, including the instant a plan ends', () => {
    const now = Date.parse('2026-12-12T00:00:00Z')
    const subscription = plan({ subscriptionOnly: true, remainingUsd: 56, endsAt: new Date(now + 10 * 86400000).toISOString() })
    const base = { walletUsd: 100, weekUsageUsd: 7, subscriptionOnly: true, now }
    expect(buildBalanceRunway({ ...base, subscription })?.days).toBe(10)
    expect(buildBalanceRunway({ ...base, subscription, now: Date.parse(subscription.endsAt) - 1000 })?.days).toBe(0)
    for (const expired of [subscription, { ...subscription, remainingUsd: 0 }, null]) {
      const result = buildBalanceRunway({ ...base, subscription: expired, now: Date.parse(subscription.endsAt) })
      expect(result).toMatchObject({ usableUsd: 0, days: null, low: false })
      expect(balanceRunwayText(result)).toContain('只用订阅')
    }
    expect(buildBalanceRunway({ ...base, subscription: { ...subscription, remainingUsd: 1 } })?.days).toBe(1)
    expect(buildBalanceRunway({ ...base, subscription: { ...subscription, remainingUsd: 0 } })?.days).toBeNull()
  })

  it('only counts the portion spendable before expiry in the selected order', () => {
    const now = Date.parse('2026-12-12T00:00:00Z')
    const base = { walletUsd: 4, weekUsageUsd: 7, now }
    const limited = plan({ remainingUsd: 56, endsAt: new Date(now + 10 * 86400000).toISOString() })
    expect(buildBalanceRunway({ ...base, subscription: { ...limited, walletFirst: true } })?.days).toBe(10)
    expect(buildBalanceRunway({ ...base, subscription: limited })?.days).toBe(14)
    expect(buildBalanceRunway({ ...base, subscription: { ...limited, walletFirst: true }, walletUsd: 100 })?.days).toBe(100)
    expect(buildBalanceRunway({ ...base, subscription: { ...limited, byGroup: true } })?.days).toBeNull()
    expect(buildBalanceRunway({ ...base, subscription: limited, weekUsageUsd: Infinity })?.days).toBeNull()
    expect(buildBalanceRunway({ ...base, subscription: limited, weekUsageUsd: 0 })?.days).toBeNull()
    expect(buildBalanceRunway({ ...base, subscription: null, walletUsd: 0.001 })?.empty).toBeUndefined()
  })

  it('divides the wallet by the average daily spend of the last seven days', () => {
    expect(buildBalanceRunway({ walletUsd: 30, subscription: null, weekUsageUsd: 14 })).toEqual({ usableUsd: 30, days: 15, low: false })
  })

  it('counts what is left on the subscription on top of the wallet', () => {
    expect(buildBalanceRunway({ walletUsd: 0, subscription: plan({ remainingUsd: 20 }), weekUsageUsd: 7 })?.days).toBe(20)
    expect(buildBalanceRunway({ walletUsd: 4, subscription: plan({ remainingUsd: 6 }), weekUsageUsd: 7 })?.usableUsd).toBe(10)
  })

  it('leaves the wallet out when the account only spends its subscription', () => {
    expect(buildBalanceRunway({ walletUsd: 100, subscription: plan({ remainingUsd: 3, subscriptionOnly: true }), weekUsageUsd: 7 })).toEqual({ usableUsd: 3, days: 3, low: true, subscriptionOnly: true })
  })

  it('calls it low below seven days, whatever the amount', () => {
    expect(buildBalanceRunway({ walletUsd: 60, subscription: null, weekUsageUsd: 70 })).toMatchObject({ days: 6, low: true })
    expect(buildBalanceRunway({ walletUsd: 3, subscription: null, weekUsageUsd: 0.7 })).toMatchObject({ days: 30, low: false })
  })

  it('falls back to the $5 line when there is no usage to go by', () => {
    expect(buildBalanceRunway({ walletUsd: 4.99, subscription: null, weekUsageUsd: null })).toEqual({ usableUsd: 4.99, days: null, low: true })
    expect(buildBalanceRunway({ walletUsd: 5, subscription: null, weekUsageUsd: 0 })).toEqual({ usableUsd: 5, days: null, low: false })
  })

  it('never calls an unlimited subscription low and gives no day count for it', () => {
    expect(buildBalanceRunway({ walletUsd: 0, subscription: plan({ remainingUsd: null }), weekUsageUsd: 7 })).toEqual({ usableUsd: null, days: null, low: false })
  })

  it('does not divide a quota that comes back every day, week or month by the daily spend (F2)', () => {
    // 每天 $10、每天用 $8：下午剩 $2 时按一次性额度算是「不到 1 天」，其实明天 0 点又回来。
    const daily = plan({ remainingUsd: 2, lowRemaining: true, resetsAt: '2026-10-21T16:00:00Z' })
    expect(buildBalanceRunway({ walletUsd: 0, subscription: daily, weekUsageUsd: 56 })).toEqual({ usableUsd: null, days: null, low: false })
    expect(buildBalanceRunway({ walletUsd: 0, subscription: { ...daily, subscriptionOnly: true }, weekUsageUsd: 56 })).toEqual({ usableUsd: null, days: null, low: false })
    // 订阅先扣、钱包兜底：日均里多少是订阅包掉的分不出来，钱包单算一样不说低。
    expect(buildBalanceRunway({ walletUsd: 1, subscription: daily, weekUsageUsd: 56 })).toEqual({ usableUsd: null, days: null, low: false })
    expect(balanceRunwayText(buildBalanceRunway({ walletUsd: 0, subscription: daily, weekUsageUsd: 56 }))).toBeNull()
    // 这一期赶不到到期前再恢复（resetsAt 为 null）的，剩下的就是最后这些：照旧按一次性算。
    expect(buildBalanceRunway({ walletUsd: 0, subscription: plan({ remainingUsd: 2, resetsAt: null }), weekUsageUsd: 56 })).toEqual({ usableUsd: 2, days: 0, low: true })
    expect(buildBalanceRunway({ walletUsd: 0, subscription: plan({ remainingUsd: 2 }), weekUsageUsd: 56 })).toEqual({ usableUsd: 2, days: 0, low: true })
  })

  it('neither counts days nor calls the wallet low or empty while the subscription is unread', () => {
    const unread = buildBalanceRunway({ walletUsd: 0, subscription: null, subscriptionUnknown: true, weekUsageUsd: 7 })
    expect(unread).toEqual({ usableUsd: null, days: null, low: false })
    expect(balanceRunwayText(unread)).toBeNull()
    expect(buildBalanceRunway({ walletUsd: 3, subscription: null, subscriptionUnknown: true, weekUsageUsd: null })).toEqual({ usableUsd: null, days: null, low: false })
    // 读到了、确实没有订阅：照旧算「用完了」。
    expect(buildBalanceRunway({ walletUsd: 0, subscription: null, subscriptionUnknown: false, weekUsageUsd: 7 })).toEqual({ usableUsd: 0, days: 0, low: true, empty: true })
    // 一份读到的订阅不受影响。
    expect(buildBalanceRunway({ walletUsd: 0, subscription: plan({ remainingUsd: 20 }), subscriptionUnknown: true, weekUsageUsd: 7 })?.days).toBe(20)
  })

  it('says nothing until the balance has been read', () => {
    expect(buildBalanceRunway({ walletUsd: null, subscription: plan(), weekUsageUsd: 7 })).toBeNull()
    expect(balanceRunwayText(null)).toBeNull()
  })

  it('words the line the way the account card shows it', () => {
    expect(balanceRunwayText({ usableUsd: 30, days: 15, low: false })).toBe('按近期用量，预计可用 15 天')
    expect(balanceRunwayText({ usableUsd: 3, days: 3, low: true })).toBe('余额不足，预计可用 3 天')
    expect(balanceRunwayText({ usableUsd: 0.2, days: 0, low: true })).toBe('余额不足，预计不足 1 天')
    expect(balanceRunwayText({ usableUsd: 900, days: 400, low: false })).toBe('按近期用量，可用一年以上')
    expect(balanceRunwayText({ usableUsd: 4, days: null, low: true })).toBeNull()
  })

  it('says the money is gone, not "less than a day", once the wallet is at zero with no subscription', () => {
    expect(buildBalanceRunway({ walletUsd: 0, subscription: null, weekUsageUsd: 7 })).toEqual({ usableUsd: 0, days: 0, low: true, empty: true })
    expect(balanceRunwayText({ usableUsd: 0, days: 0, low: true, empty: true })).toBe('余额已用尽，请充值后使用')
    // 订阅客户的钱包常是 0、扣的却是订阅，不算用完；还剩一点钱、按用量撑不到一天的照旧说「不到 1 天」。
    expect(buildBalanceRunway({ walletUsd: 0, subscription: plan({ remainingUsd: 20 }), weekUsageUsd: 7 })?.empty).toBeUndefined()
    expect(buildBalanceRunway({ walletUsd: 0.2, subscription: null, weekUsageUsd: 7 })?.empty).toBeUndefined()
    expect(balanceRunwayText({ usableUsd: 0, days: null, low: true, empty: true })).toBeNull()
  })

  it('fills the meter over thirty days and keeps a sliver when almost empty', () => {
    expect(balanceRunwayMeter(15)).toBe(50)
    expect(balanceRunwayMeter(0)).toBe(6)
    expect(balanceRunwayMeter(400)).toBe(100)
  })
})

describe('balance tier', () => {
  it('colours the wallet by how much is left when there is no subscription', () => {
    expect(balanceTier(0, null)).toBe('zero')
    expect(balanceTier(-0.03, null)).toBe('zero')
    expect(balanceTier(4.99, null)).toBe('bad')
    expect(balanceTier(19.99, null)).toBe('warn')
    expect(balanceTier(20, null)).toBe('ok')
    expect(balanceTier(null, null)).toBe('neutral')
  })

  it('counts a usable subscription as enough', () => {
    expect(balanceTier(0, plan())).toBe('ok')
    expect(balanceTier(null, plan())).toBe('ok')
  })

  it('stays neutral instead of red while the subscription is unread', () => {
    expect(balanceTier(0, null, true)).toBe('neutral')
    expect(balanceTier(3, null, true)).toBe('neutral')
    expect(balanceTier(10, null, true)).toBe('neutral')
    expect(balanceTier(20, null, true)).toBe('ok')
  })
})
