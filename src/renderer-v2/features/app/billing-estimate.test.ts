import { describe, expect, it } from 'vitest'
import type { AccountBalance, AccountSubscriptionSelf } from '../../../../electron/ipc-contract'
import { billingEstimateText, type BillingEstimateInput } from './billing-estimate'

const nowSec = Date.parse('2026-12-23T12:00:00Z') / 1000
const unknown = '扣费来源：不确定，以用量记录为准。'
const api = '预计扣费来源：API。'
const subscription = '预计扣费来源：订阅。'
const named = '预计扣费来源：订阅 · 假套餐 A。'
type Subscription = AccountSubscriptionSelf['activeSubscriptions'][number]

function plan(overrides: Partial<Subscription> = {}): Subscription {
  return {
    id: 1, planId: 7, status: 'active', source: 'test', amountTotal: 500, amountUsed: 100,
    startedAt: '2026-12-22T12:00:00Z', endsAt: '2026-12-24T12:00:00Z', nextResetAt: null,
    ...overrides,
  }
}

function self(billingPreference: AccountSubscriptionSelf['billingPreference'], ...activeSubscriptions: Subscription[]): AccountSubscriptionSelf {
  return { billingPreference, activeSubscriptions, allSubscriptions: activeSubscriptions }
}

function balance(displayAmount: number, quotaPerUnit = 1_000): AccountBalance {
  return { quota: displayAmount * quotaPerUnit, usedQuota: 0, quotaPerUnit, quotaDisplayType: 'USD', usdExchangeRate: 1, displayAmount }
}

function estimate(overrides: Partial<BillingEstimateInput> = {}): string {
  return billingEstimateText({
    realm: 'new-api', self: self('subscription_first', plan()), planNames: new Map([[7, '假套餐 A'], [8, '假套餐 B']]),
    balance: balance(0), group: '假分组', costUsd: 0.4, nowSec, ...overrides,
  })
}

describe('billingEstimateText for new-api', () => {
  it('does not guess a source from incomplete billing data after display defaults are applied', () => {
    const unlimited = self('subscription_first', plan({ amountTotal: 0 }))
    expect(estimate({ self: unlimited })).toBe(named)
    for (const account of [unlimited, self('wallet_only'), self('subscription_first')]) {
      const incomplete = { ...account, billingDataIncomplete: true } satisfies AccountSubscriptionSelf
      expect(estimate({ self: incomplete, balance: balance(12) })).toBe(unknown)
    }
  })

  it('requires a subscription read and a valid quote when an active subscription may be charged', () => {
    expect(estimate({ self: null, balance: balance(12) })).toBe(unknown)
    for (const costUsd of [null, -1, NaN, Infinity]) {
      expect(estimate({ costUsd, self: self('subscription_first', plan({ amountTotal: 0 })) })).toBe(unknown)
      expect(estimate({ costUsd, self: self('wallet_first', plan()), balance: balance(12) })).toBe(unknown)
      expect(estimate({ costUsd, self: self('subscription_only') })).toBe(unknown)
    }
  })

  it('uses the wallet with no subscription or wallet-only preference and omits an unreadable balance', () => {
    for (const account of [self('subscription_first'), self('wallet_only'), self('wallet_only', plan()), self('wallet_first')]) {
      expect(estimate({ self: account, balance: balance(1_234.5) })).toBe(api + '当前余额 $1,234.50。')
      expect(estimate({ self: account, balance: null })).toBe(api)
      expect(estimate({ self: account, balance: balance(0.01) })).toBe(api + '当前余额 $0.01。')
      expect(estimate({ self: account, balance: balance(NaN) })).toBe(api)
      expect(estimate({ self: account, costUsd: null, balance: balance(12) })).toBe(api + '当前余额 $12.00。')
      expect(estimate({ self: account, costUsd: null, balance: null })).toBe(api)
    }
  })

  it('does not infer a fallback when the selected source is unavailable', () => {
    const walletFirst = self('wallet_first', plan())
    expect(estimate({ self: walletFirst, balance: balance(0.4) })).toBe(api + '当前余额 $0.40。')
    for (const wallet of [null, balance(0.39), balance(-1), balance(Infinity), balance(NaN)]) {
      expect(estimate({ self: walletFirst, balance: wallet })).toBe(unknown)
    }
    expect(estimate({ self: self('subscription_only'), balance: balance(50) })).toBe(unknown)
    expect(estimate({ self: self(null, plan()), balance: balance(50) })).toBe(unknown)
    expect(estimate({ self: self(null), balance: balance(50) })).toBe(unknown)
  })

  it('allows zero cost and uses unrounded sub-cent quotes for wallet and subscription decisions', () => {
    expect(estimate({ self: self('wallet_only'), costUsd: 0 })).toBe(api + '当前余额 $0.00。')
    expect(estimate({ self: self('wallet_only'), costUsd: 0.004 })).toBe(api + '当前余额 $0.00。')
    expect(estimate({ costUsd: 0.004, self: self('subscription_first', plan({ amountUsed: 496 })) })).toBe(named)
    expect(estimate({ costUsd: 0.004, self: self('subscription_first', plan({ amountUsed: 497 })) })).toBe(unknown)
  })

  it('does not mistake the rounding noise of a multi-shot total for a missing quota unit', () => {
    const costUsd = 0.1 * 3
    const paid = (remaining: number) => estimate({
      self: self('subscription_first', plan({ amountTotal: 500_000, amountUsed: 500_000 - remaining })),
      balance: balance(0, 500_000), costUsd,
    })
    expect(paid(150_000)).toBe(named)
    expect(paid(149_999)).toBe(unknown)
    const wallet = self('wallet_first', plan())
    expect(estimate({ self: wallet, balance: balance(0.3), costUsd })).toBe(api + '当前余额 $0.30。')
    expect(estimate({ self: wallet, balance: balance(0.299998), costUsd })).toBe(unknown)
  })

  it('checks each subscription independently at the current conversion rate and ignores the wallet when covered', () => {
    for (const preference of ['subscription_first', 'subscription_only'] as const) {
      expect(estimate({ self: self(preference, plan()) })).toBe(named)
      expect(estimate({ self: self(preference, plan({ amountTotal: 0 })), balance: null })).toBe(named)
      const short = plan({ amountUsed: 250 })
      expect(estimate({ self: self(preference, short, plan({ id: 2, amountUsed: 250 })), balance: balance(20) })).toBe(unknown)
      expect(estimate({ self: self(preference, plan({ amountUsed: 500 })), balance: balance(20) })).toBe(unknown)
    }
  })

  it('does not treat a missing or invalid quota as unlimited', () => {
    for (const value of [null, -1, NaN, Infinity]) {
      expect(estimate({ self: self('subscription_first', plan({ amountTotal: value })) })).toBe(unknown)
      expect(estimate({ self: self('subscription_first', plan({ amountUsed: value })) })).toBe(unknown)
    }
    for (const wallet of [null, balance(0, 0), balance(0, -1), balance(0, Infinity), balance(0, NaN)]) {
      expect(estimate({ balance: wallet })).toBe(unknown)
    }
  })

  it('omits an ambiguous name even if only one plan can cover the estimate', () => {
    const second = plan({ id: 2, planId: 8, amountUsed: 300, endsAt: '2026-12-25T12:00:00Z' })
    const subscriptions = self('subscription_first', second, plan())
    expect(estimate({ self: subscriptions })).toBe(subscription)
    expect(estimate({ self: subscriptions, planNames: new Map([[7, '假套餐 A']]) })).toBe(subscription)
    expect(estimate({ self: subscriptions, planNames: new Map([[7, '假套餐 A'], [8, '假套餐 A']]) })).toBe(named)
    expect(estimate({ planNames: new Map() })).toBe(subscription)
  })

  it('checks the active list and the effective time range without consulting previous subscriptions', () => {
    const account = self('subscription_first',
      plan({ status: 'cancelled' }),
      plan({ endsAt: '2026-12-23T12:00:00Z' }),
      plan({ startedAt: '2026-12-23T12:00:01Z' }),
    )
    account.allSubscriptions = [plan()]
    expect(estimate({ self: account, balance: balance(12.4) })).toBe(api + '当前余额 $12.40。')
    expect(estimate({ self: self('subscription_first', plan({ endsAt: '' })), balance: balance(12.4) })).toBe(unknown)
  })
})

describe('billingEstimateText for sub2api', () => {
  const history = { realm: 'sub2api', costUsd: null } as const
  const active = plan({ source: 'sub2api', groupName: '假分组', amountTotal: null, amountUsed: null })

  it('matches the actual group without a model quote or plan lookup, regardless of wallet balance', () => {
    const account = self(null, plan({ ...active, groupName: '其他假分组' }), active)
    for (const wallet of [null, balance(0), balance(100)]) {
      expect(estimate({ ...history, self: account, balance: wallet })).toBe('预计扣费来源：订阅 · 假分组。')
    }
  })

  it('keeps unknown, missing and mismatched subscription groups uncertain', () => {
    expect(estimate({ ...history, self: null })).toBe(unknown)
    expect(estimate({ ...history, self: self(null, active), group: '' })).toBe(unknown)
    expect(estimate({ ...history, self: self(null, active), group: '假分组 2', balance: balance(100) })).toBe(unknown)
    expect(estimate({ ...history, self: self(null, plan({ ...active, groupName: '' })), group: '假套餐 A' })).toBe(unknown)
  })

  it('uses the wallet only when there is no effective subscription', () => {
    expect(estimate({ ...history, self: self(null), balance: null })).toBe(api)
    const expired = plan({ ...active, endsAt: '2026-12-22T23:00:00Z' })
    expect(estimate({ ...history, self: self(null, expired) })).toBe(api + '当前余额 $0.00。')
  })
})
