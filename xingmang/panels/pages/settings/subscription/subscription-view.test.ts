import { describe, expect, it } from 'vitest'
import { activeSubscription } from '../../../fixtures/billing'
import { describeChargeSource, describeEndDay, describePlanPeriod, describePlanQuota, describeSubscriptionEnd, resolveSubscriptionPhase } from './subscription-view'

describe('subscription wording', () => {
  it('describes how long a plan lasts', () => {
    expect(describePlanPeriod({ durationUnit: 'month', durationValue: 1, customSeconds: 0 })).toBe('/ 月')
    expect(describePlanPeriod({ durationUnit: 'month', durationValue: 3, customSeconds: 0 })).toBe('/ 3 个月')
    expect(describePlanPeriod({ durationUnit: 'custom', durationValue: 0, customSeconds: 2_592_000 })).toBe('/ 30 天')
    expect(describePlanPeriod({ durationUnit: 'custom', durationValue: 0, customSeconds: 0 })).toBe('')
  })

  it('does not turn an unknown quota into a number', () => {
    expect(describePlanQuota({ resetPeriod: 'monthly', amount: 140 }, 'CNY')).toBe('每月额度 ¥140')
    expect(describePlanQuota({ resetPeriod: 'daily', amount: 'unlimited' }, 'CNY')).toBe('每日额度不限')
    expect(describePlanQuota({ resetPeriod: 'never', amount: null }, 'CNY')).not.toMatch(/\d/)
  })

  it('works out where the current subscription stands', () => {
    const today = '2026-12-23'
    expect(resolveSubscriptionPhase(activeSubscription, today)).toBe('active')
    expect(resolveSubscriptionPhase({ ...activeSubscription, endsOn: '2026-12-26' }, today)).toBe('ending-soon')
    expect(resolveSubscriptionPhase({ ...activeSubscription, usedAmount: 140 }, today)).toBe('exhausted')
    expect(resolveSubscriptionPhase({ ...activeSubscription, usedAmount: null }, today)).toBe('active')
    expect(resolveSubscriptionPhase({ ...activeSubscription, endsOn: '2026-12-22' }, today)).toBe('ended')
    expect(resolveSubscriptionPhase({ ...activeSubscription, ended: true }, today)).toBe('ended')
    expect(describeSubscriptionEnd({ ...activeSubscription, endsOn: today }, 'ending-soon', today)).toContain('今天是最后一天')
    expect(describeEndDay('2027-12-22', today)).toContain('2027')
  })

  it('says where money comes from the way the customer chose', () => {
    const today = '2026-12-23'
    const used = { ...activeSubscription, usedAmount: 140 }
    const other = { ...activeSubscription, id: 'other' }
    expect(describeChargeSource(used, [used], 'subscription_first', today)).toBe('当前从余额扣费')
    expect(describeChargeSource(used, [used], 'subscription_only', today)).toBe('当前不从余额扣费')
    expect(describeChargeSource(used, [used, other], 'subscription_first', today)).toBe('当前使用其他订阅')
    expect(describeChargeSource(used, [used, { ...other, ended: true }], 'subscription_first', today)).toBe('当前从余额扣费')
    expect(describeChargeSource(used, [used], null, today)).toBeNull()
  })
})
