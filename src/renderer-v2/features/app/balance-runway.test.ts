import { describe, expect, it } from 'vitest'
import type { UsableSubscription } from '../../../../electron/subscription-summary'
import { balanceRunwayMeter, balanceRunwayText, balanceTier, buildBalanceRunway } from './balance-runway'

// 能扣的订阅一定还没到期（resolveUsableSubscription 只挑没过期的），默认的到期日放得足够远；
// 到期日跟天数有关的用例自己给 endsAt 和 now（F4）。
function plan(overrides: Partial<UsableSubscription> = {}): UsableSubscription {
  return { name: '月卡', remainingUsd: 20, endsAt: '2099-01-01T00:00:00Z', expiringSoon: false, lowRemaining: false, subscriptionOnly: false, ...overrides }
}

describe('balance runway', () => {
  it('divides the wallet by the average daily spend of the last seven days', () => {
    expect(buildBalanceRunway({ walletUsd: 30, subscription: null, weekUsageUsd: 14 })).toEqual({ usableUsd: 30, days: 15, low: false })
  })

  it('counts what is left on the subscription on top of the wallet', () => {
    expect(buildBalanceRunway({ walletUsd: 0, subscription: plan({ remainingUsd: 20 }), weekUsageUsd: 7 })?.days).toBe(20)
    expect(buildBalanceRunway({ walletUsd: 4, subscription: plan({ remainingUsd: 6 }), weekUsageUsd: 7 })?.usableUsd).toBe(10)
  })

  it('leaves the wallet out when the account only spends its subscription', () => {
    expect(buildBalanceRunway({ walletUsd: 100, subscription: plan({ remainingUsd: 3, subscriptionOnly: true }), weekUsageUsd: 7 })).toEqual({ usableUsd: 3, days: 3, low: true })
  })

  it('stops counting the subscription at its end date when it runs out of time before quota (F4)', () => {
    const now = Date.parse('2026-12-01T00:00:00Z')
    const inTenDays = '2026-12-11T00:00:00Z'
    // 只用订阅：额度够用 56 天，可 10 天后就到期了。
    expect(buildBalanceRunway({ walletUsd: 100, subscription: plan({ remainingUsd: 56, subscriptionOnly: true, endsAt: inTenDays }), weekUsageUsd: 7, now }))
      .toEqual({ usableUsd: 56, days: 10, low: false })
    // 额度赶在到期前用完：照旧按额度算。
    expect(buildBalanceRunway({ walletUsd: 100, subscription: plan({ remainingUsd: 3, subscriptionOnly: true, endsAt: inTenDays }), weekUsageUsd: 7, now })?.days).toBe(3)
    // 先扣订阅、钱包兜底：订阅那 10 天过完，钱包再撑 5 天。
    expect(buildBalanceRunway({ walletUsd: 5, subscription: plan({ remainingUsd: 56, endsAt: inTenDays }), weekUsageUsd: 7, now })?.days).toBe(15)
    expect(buildBalanceRunway({ walletUsd: 5, subscription: plan({ remainingUsd: 6, endsAt: inTenDays }), weekUsageUsd: 7, now })?.days).toBe(11)
    // 先扣余额：钱包撑 20 天，订阅等不到就到期了，一天也不加。
    expect(buildBalanceRunway({ walletUsd: 20, subscription: plan({ remainingUsd: 56, walletFirst: true, endsAt: inTenDays }), weekUsageUsd: 7, now })?.days).toBe(20)
    // 钱包 3 天用完，订阅从第 4 天扣到第 10 天到期。
    expect(buildBalanceRunway({ walletUsd: 3, subscription: plan({ remainingUsd: 56, walletFirst: true, endsAt: inTenDays }), weekUsageUsd: 7, now })?.days).toBe(10)
    expect(buildBalanceRunway({ walletUsd: 3, subscription: plan({ remainingUsd: 4, walletFirst: true, endsAt: inTenDays }), weekUsageUsd: 7, now })?.days).toBe(7)
    // 还剩半天到期：不到 1 天。钱没少，撑不到是因为到期，不算「余额低」（快到期另有首页的到期提醒）。
    const halfDay = buildBalanceRunway({ walletUsd: 0, subscription: plan({ remainingUsd: 56, subscriptionOnly: true, endsAt: '2026-12-01T12:00:00Z' }), weekUsageUsd: 7, now })
    expect(halfDay).toEqual({ usableUsd: 56, days: 0, low: false })
    expect(balanceRunwayText(halfDay)).toBe('按近期用量，预计不足 1 天')
    expect(buildBalanceRunway({ walletUsd: 3, subscription: plan({ remainingUsd: 56, walletFirst: true, endsAt: '2026-12-06T00:00:00Z' }), weekUsageUsd: 7, now }))
      .toEqual({ usableUsd: 59, days: 5, low: false })
    // 先扣订阅：订阅到期后接着扣的钱包不够 7 天，照旧算「余额低」。
    expect(buildBalanceRunway({ walletUsd: 1, subscription: plan({ remainingUsd: 56, endsAt: '2026-12-04T00:00:00Z' }), weekUsageUsd: 7, now }))
      .toEqual({ usableUsd: 57, days: 4, low: true })
  })

  it('does not fall back to the wallet when the account only spends a subscription it has run out of (S5)', () => {
    // 「只用订阅」、订阅用完了：钱包 $100 不会被扣，不能说「预计可用 100 天」。
    const spent = buildBalanceRunway({ walletUsd: 100, subscription: null, subscriptionOnly: true, weekUsageUsd: 7 })
    expect(spent).toEqual({ usableUsd: null, days: null, low: false })
    expect(balanceRunwayText(spent)).toBeNull()
    // 还有能扣的订阅时照旧只算订阅那份。
    expect(buildBalanceRunway({ walletUsd: 100, subscription: plan({ remainingUsd: 3, subscriptionOnly: true }), subscriptionOnly: true, weekUsageUsd: 7 })?.days).toBe(3)
    // 别的扣费顺序没有订阅时照旧按钱包算。
    expect(buildBalanceRunway({ walletUsd: 100, subscription: null, subscriptionOnly: false, weekUsageUsd: 7 })?.days).toBe(100)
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
