import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { SubscriptionPlan, SubscriptionSelfSnapshot } from '../../xingmang/core/billing-contract'
import type { UiSiteId } from '../../xingmang/core/common'
import type { NewApiSubscription, NewApiSubscriptionPlan, SubscriptionQuotaPeriod } from '../new-api-client'
import { toUiSubscriptionPlans, toUiSubscriptionSelf } from './billing-subscriptions'

const now = Date.parse('2026-12-01T00:00:00Z')

function plan(overrides: Partial<NewApiSubscriptionPlan> = {}): NewApiSubscriptionPlan {
  return {
    id: 42, title: '服务端月度方案', subtitle: '按月重置', priceAmount: 12.75, currency: 'USD',
    durationUnit: 'month', durationValue: 1, customSeconds: 0, allowBalancePay: true,
    allowWalletOverflow: true, maxPurchasePerUser: 2, totalAmount: 5_000_000,
    upgradeGroup: 'Group A', downgradeGroup: 'Group B', quotaResetPeriod: 'monthly',
    quotaResetCustomSeconds: 0, stripePriceId: null, creemProductId: null, waffoPancakeProductId: null,
    ...overrides,
  }
}

function record(overrides: Partial<NewApiSubscription> = {}): NewApiSubscription {
  return {
    id: 1, planId: 42, status: 'active', source: 'order', amountTotal: 5_000_000, amountUsed: 625_000,
    startedAt: '2026-11-02T00:00:00Z', endsAt: '2026-12-02T00:00:00Z', nextResetAt: null,
    ...overrides,
  }
}

function period(overrides: Partial<SubscriptionQuotaPeriod> = {}): SubscriptionQuotaPeriod {
  return { period: 'daily', limit: 5.25, used: 1, limitState: 'limited', windowStartedAt: null, ...overrides }
}

// Cross-check the real UI types in the test project, whose rootDir includes xingmang/core.
function snapshot(site: UiSiteId, rows: NewApiSubscription[], plans = [plan()]): SubscriptionSelfSnapshot {
  return toUiSubscriptionSelf(site, {
    billingPreference: 'wallet_only', activeSubscriptions: rows, allSubscriptions: rows,
  }, plans, now)
}

describe('toUiSubscriptionPlans', () => {
  it('keeps the server names and price but exposes only provider names, never product ids or extra fields', () => {
    const raw = { ...plan({ stripePriceId: 'price-1', creemProductId: 'item-2', waffoPancakeProductId: 'product-3' }), internal: 'hidden' }
    const plans: readonly SubscriptionPlan[] = toUiSubscriptionPlans('xm', [raw, plan({ id: 7, totalAmount: 0 })])
    expect(plans[0]).toMatchObject({
      title: '服务端月度方案', priceAmount: 12.75, upgradeGroup: 'Group A', downgradeGroup: 'Group B',
      totalAmount: 5_000_000, supportedProviders: ['epay', 'stripe', 'creem', 'waffo-pancake'],
    })
    expect(plans[1]).toMatchObject({ totalAmount: 0, supportedProviders: ['epay'] })
    for (const key of ['stripePriceId', 'creemProductId', 'waffoPancakeProductId', 'internal']) {
      expect(plans[0]).not.toHaveProperty(key)
    }
  })

  it('keeps only epay for history accounts and never turns an empty catalog into a synthetic plan', () => {
    expect(toUiSubscriptionPlans('api', [plan({ title: '', stripePriceId: 'price-1' })])).toMatchObject([{
      title: '', allowBalancePay: false, allowWalletOverflow: false, totalAmount: null, supportedProviders: ['epay'],
    }])
    expect(toUiSubscriptionPlans('xm', [])).toEqual([])
  })

  it('skips plans with invalid id, price, or history duration while preserving valid zero-price plans', () => {
    const invalidXm = [
      plan({ id: 0 }),
      plan({ id: 1, priceAmount: -1 }),
      plan({ id: 2, priceAmount: Number.NaN }),
      plan({ id: 3, priceAmount: Number.POSITIVE_INFINITY }),
      plan({ id: 4, priceAmount: '10' as never }),
      plan({ id: 5, priceAmount: null as never }),
      plan({ id: 6, priceAmount: undefined as never }),
    ]
    const xm = toUiSubscriptionPlans('xm', [...invalidXm, plan({ id: 10, priceAmount: -0 }), plan({ id: 11, priceAmount: 9.9 })])
    expect(xm.map((item) => ({ id: item.id, priceAmount: item.priceAmount }))).toEqual([
      { id: 10, priceAmount: 0 },
      { id: 11, priceAmount: 9.9 },
    ])
    expect(Object.is(xm[0]!.priceAmount, -0)).toBe(false)

    const api = toUiSubscriptionPlans('api', [
      plan({ id: 1, durationValue: 0 }),
      plan({ id: 2, durationValue: -1 }),
      plan({ id: 3, durationValue: Number.NaN }),
      plan({ id: 4, priceAmount: -0.01 }),
      plan({ id: 20, priceAmount: 0, durationValue: 30 }),
    ])
    expect(api.map((item) => ({ id: item.id, priceAmount: item.priceAmount, durationValue: item.durationValue }))).toEqual([
      { id: 20, priceAmount: 0, durationValue: 30 },
    ])
    expect(snapshot('xm', [], invalidXm).state).toBe('no-subscription')
  })
})

describe('toUiSubscriptionSelf', () => {
  it('distinguishes no plans, available plans and active entitlements even after delisting', () => {
    expect(snapshot('xm', [], []).state).toBe('no-subscription')
    expect(snapshot('xm', []).state).toBe('unsubscribed')
    expect(snapshot('xm', [record()], [])).toMatchObject({
      state: 'subscribed', activeSubscriptions: [{ planTitle: '' }],
    })
    expect(snapshot('xm', [record()])).toMatchObject({
      state: 'subscribed', billingPreference: 'wallet_only',
      activeSubscriptions: [{ planTitle: '服务端月度方案', remainingQuotaStatus: 'known', remainingAmount: 8.75 }],
    })
  })

  it('retains expired and cancelled history while excluding it from currently active entitlements', () => {
    const expired = record({ endsAt: new Date(now).toISOString() })
    const cancelled = record({ id: 2, status: 'cancelled' })
    expect(snapshot('xm', [expired, cancelled])).toMatchObject({
      state: 'unsubscribed', activeSubscriptions: [], allSubscriptions: [{ status: 'expired' }, { status: 'cancelled' }],
    })
    expect(expired.status).toBe('active')
  })

  it('respects the server active list, future start dates and unverifiable expiry dates', () => {
    const future = record({ id: 2, startedAt: '2026-12-01T12:00:00Z' })
    const invalid = record({ id: 3, endsAt: '' })
    const self = toUiSubscriptionSelf('xm', {
      billingPreference: 'subscription_first',
      activeSubscriptions: [future, invalid],
      allSubscriptions: [record(), future, invalid],
    }, [plan()], now)
    expect(self.state).toBe('unsubscribed')
    expect(self.activeSubscriptions).toEqual([])
    expect(self.allSubscriptions.map((row) => row.id)).toEqual([1, 2, 3])
  })

  it.each([
    [null, 500, 'unknown', null],
    [500, null, 'unknown', null],
    [0, null, 'unlimited', null],
    [1, 0, 'known', 0.000002],
    [100, 101, 'known', 0],
    [-1, 1, 'unknown', null],
    [Number.NaN, 1, 'unknown', null],
  ] as const)('distinguishes xm raw quota %s and usage %s', (amountTotal, amountUsed, remainingQuotaStatus, remainingAmount) => {
    const row = record({ amountTotal, amountUsed })
    expect(snapshot('xm', [row]).activeSubscriptions[0]).toMatchObject({ remainingQuotaStatus, remainingAmount })
  })

  it('does not join a history group id to a plan id or sum the simultaneous USD windows', () => {
    const daily = { ...period(), privateField: 'hidden' }
    const weekly = period({ period: 'weekly', limit: 12.5, used: 11.25 })
    const monthly = period({ period: 'monthly', limitState: 'unknown', limit: null, used: null })
    const raw = { ...record({ groupName: '服务端档位', quotaPeriods: [daily, weekly, monthly] }), internal: 'hidden' }
    const self = snapshot('api', [raw])
    expect(self.billingPreference).toBeNull()
    expect(self.activeSubscriptions[0]).toMatchObject({
      planTitle: '', groupName: '服务端档位', amountTotal: null, amountUsed: null,
      remainingQuotaStatus: 'known', remainingAmount: 1.25,
      quotaPeriods: [period(), weekly, monthly],
    })
    expect(self.activeSubscriptions[0]).not.toHaveProperty('internal')
    expect(self.activeSubscriptions[0].quotaPeriods?.[0]).not.toHaveProperty('privateField')
    expect(self.activeSubscriptions[0].quotaPeriods?.[0]).not.toBe(daily)
  })

  it('requires explicit unlimited windows and keeps a depleted USD window at zero', () => {
    const unlimited = period({ limitState: 'unlimited', limit: null, used: null })
    const unknown = period({ limitState: 'unknown', limit: null, used: null })
    const cases = [
      { windows: undefined, status: 'unknown', amount: null },
      { windows: [], status: 'unknown', amount: null },
      { windows: [unlimited], status: 'unlimited', amount: null },
      { windows: [unlimited, unknown], status: 'unknown', amount: null },
      { windows: [period({ used: null })], status: 'unknown', amount: null },
      { windows: [period({ used: 5.26 })], status: 'known', amount: 0 },
    ]
    for (const { windows, status, amount } of cases) {
      expect(snapshot('api', [record({ quotaPeriods: windows })]).activeSubscriptions[0]).toMatchObject({
        remainingQuotaStatus: status, remainingAmount: amount,
      })
    }
  })

  it('never assigns a catalog title or raw xm quota to a matching history group id with random inputs', () => {
    fc.assert(fc.property(fc.integer({ min: 1 }), fc.string({ minLength: 1 }), fc.string(), (id, title, groupName) => {
      const row = record({ planId: id, groupName })
      const mapped = snapshot('api', [row], [plan({ id, title })]).activeSubscriptions[0]
      expect(mapped).toMatchObject({ planTitle: '', groupName, amountTotal: null, amountUsed: null })
    }))
  })
})
