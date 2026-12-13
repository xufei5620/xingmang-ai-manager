import { describe, expect, it, vi } from 'vitest'
import type { AccountSubscriptionPlan, AccountSubscriptionSelf } from '../../../../electron/ipc-contract'
import { createAccountSubscriptionCache, subscriptionCacheMaxAge, subscriptionFirstReadRetry } from './subscription-cache'

const named: AccountSubscriptionSelf = {
  billingPreference: null, allSubscriptions: [],
  activeSubscriptions: [{ id: 1, planId: 3, status: 'active', source: 'sub2api', groupName: '包月', amountTotal: null, amountUsed: null, startedAt: '', endsAt: '2099-01-01T00:00:00Z', nextResetAt: null }],
}
const unnamed: AccountSubscriptionSelf = { ...named, activeSubscriptions: [{ ...named.activeSubscriptions[0], groupName: undefined }] }

function fixture(self = named) {
  let clock = 1_000
  const readSelf = vi.fn<() => Promise<AccountSubscriptionSelf>>().mockResolvedValue(self)
  const readPlanNames = vi.fn(async () => [{ id: 3, title: '月卡' } as AccountSubscriptionPlan])
  const cache = createAccountSubscriptionCache({ readSelf, readPlans: readPlanNames, now: () => clock })
  return { cache, readSelf, readPlanNames, advance: (ms: number) => { clock += ms } }
}

describe('account subscription cache', () => {
  it('does not accept a late pre-purchase or cross-site response after returning to the same account', async () => {
    const { cache, readSelf } = fixture()
    let resolve: (value: AccountSubscriptionSelf) => void = () => undefined
    readSelf.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    const old = cache.refreshIfStale('a:17')
    await cache.refreshIfStale('b:17')
    await cache.refreshIfStale('a:17')
    resolve(unnamed)
    await old
    expect(cache.getSnapshot().self).toBe(named)
    expect(readSelf).toHaveBeenCalledTimes(3)
    readSelf.mockRejectedValueOnce(new Error('HTTP 403'))
    await cache.refreshNow('a:17')
    expect(cache.getSnapshot()).toMatchObject({ failed: true, self: named })
    await cache.refreshNow('a:17')
    expect(cache.getSnapshot().failed).toBeFalsy()
  })

  it('binds the new scope before the balance arrives and blocks an old refresh even with identical ids', async () => {
    const { cache, readSelf } = fixture()
    cache.setScope('history:17')
    expect(readSelf).not.toHaveBeenCalled()
    await cache.readPage('history:17', false)
    cache.setScope('xm:17')
    expect(cache.getSnapshot().self).toBeNull()
    await cache.refreshNow('history:17')
    await expect(cache.readPage('history:17', true)).rejects.toThrow('账号已切换')
    expect(readSelf).toHaveBeenCalledTimes(1)
    readSelf.mockResolvedValueOnce({ ...named, activeSubscriptions: [{ ...named.activeSubscriptions[0], endsAt: '' }] })
    await cache.refreshIfStale('xm:17')
    expect(cache.getSnapshot()).toMatchObject({ scope: 'xm:17', failed: true, self: null })
  })

  it('shares the opening read with the wallet and reloads once on explicit refresh', async () => {
    const { cache, readSelf, readPlanNames } = fixture()
    const first = cache.refreshIfStale('a')
    const second = cache.readPage('a', false)
    await Promise.all([first, second])
    expect(await cache.readPage('a', false)).toMatchObject({ subscriptions: named })
    expect(readSelf).toHaveBeenCalledTimes(1)
    expect(readPlanNames).toHaveBeenCalledTimes(1)
    await cache.readPage('a', true)
    expect(readSelf).toHaveBeenCalledTimes(2)
    expect(readPlanNames).toHaveBeenCalledTimes(2)
    await expect(cache.readPage('b', true)).rejects.toThrow(/账号/)
    expect(readSelf).toHaveBeenCalledTimes(2)
  })

  it('reads at most once per few minutes for the same account', async () => {
    const { cache, readSelf, advance } = fixture()
    await cache.refreshIfStale('a')
    await cache.refreshIfStale('a')
    advance(subscriptionCacheMaxAge - 1)
    await cache.refreshIfStale('a')
    expect(readSelf).toHaveBeenCalledTimes(1)
    advance(1)
    await cache.refreshIfStale('a')
    expect(readSelf).toHaveBeenCalledTimes(2)
    expect(cache.getSnapshot()).toMatchObject({ scope: 'a', self: named })
  })

  it('only reads plan names when a subscription arrives without one', async () => {
    const named = fixture()
    await named.cache.refreshIfStale('a')
    expect(named.readPlanNames).not.toHaveBeenCalled()
    const bare = fixture(unnamed)
    await bare.cache.refreshIfStale('a')
    expect(bare.cache.getSnapshot().planNames.get(3)).toBe('月卡')
  })

  it('drops the previous account at once and reads the new one immediately', async () => {
    const { cache, readSelf } = fixture()
    await cache.refreshIfStale('a')
    const pending = cache.refreshIfStale('b')
    expect(cache.getSnapshot()).toMatchObject({ scope: 'b', self: null })
    await pending
    expect(readSelf).toHaveBeenCalledTimes(2)
    await cache.refreshIfStale(null)
    expect(cache.getSnapshot()).toMatchObject({ scope: null, self: null })
  })

  it('reads again right after a purchase instead of waiting out the few minutes', async () => {
    const { cache, readSelf } = fixture()
    await cache.refreshIfStale('a')
    const bought = { ...named, activeSubscriptions: [{ ...named.activeSubscriptions[0], id: 2 }] }
    readSelf.mockResolvedValueOnce(bought)
    await cache.refreshNow('a')
    expect(readSelf).toHaveBeenCalledTimes(2)
    expect(cache.getSnapshot().self).toBe(bought)
  })

  it('does not trust a read that was already in flight when the purchase landed', async () => {
    const { cache, readSelf } = fixture()
    let release: (value: AccountSubscriptionSelf) => void = () => undefined
    readSelf.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    const before = cache.refreshIfStale('a')
    const after = cache.refreshNow('a')
    release({ ...named, activeSubscriptions: [] })
    await Promise.all([before, after])
    expect(readSelf).toHaveBeenCalledTimes(2)
    expect(cache.getSnapshot().self).toBe(named)
  })

  it('keeps the last good read when a later read fails', async () => {
    const { cache, readSelf, advance } = fixture()
    await cache.refreshIfStale('a')
    readSelf.mockRejectedValueOnce(new Error('offline'))
    advance(subscriptionCacheMaxAge)
    await cache.refreshIfStale('a')
    expect(cache.getSnapshot().self).toBe(named)
  })

  it('marks the account as unread until a read succeeds, not as having no subscription', async () => {
    const { cache, readSelf } = fixture()
    readSelf.mockRejectedValueOnce(new Error('offline'))
    await cache.refreshIfStale('a')
    expect(cache.getSnapshot()).toMatchObject({ scope: 'a', self: null, readAt: null })
  })

  it('retries soon after a failed first read and backs off while it keeps failing', async () => {
    const { cache, readSelf, advance } = fixture()
    readSelf.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'))
    await cache.refreshIfStale('a')
    advance(subscriptionFirstReadRetry - 1)
    await cache.refreshIfStale('a')
    expect(readSelf).toHaveBeenCalledTimes(1)
    advance(1)
    await cache.refreshIfStale('a')
    expect(readSelf).toHaveBeenCalledTimes(2)
    // Second failure in a row: wait twice as long.
    advance(subscriptionFirstReadRetry)
    await cache.refreshIfStale('a')
    expect(readSelf).toHaveBeenCalledTimes(2)
    advance(subscriptionFirstReadRetry)
    await cache.refreshIfStale('a')
    expect(readSelf).toHaveBeenCalledTimes(3)
    expect(cache.getSnapshot()).toMatchObject({ scope: 'a', self: named })
    // Read at last: back to the few-minute rhythm.
    advance(subscriptionFirstReadRetry)
    await cache.refreshIfStale('a')
    expect(readSelf).toHaveBeenCalledTimes(3)
  })

  it('never waits longer than the usual few minutes between failed first reads', async () => {
    const { cache, readSelf, advance } = fixture()
    readSelf.mockRejectedValue(new Error('offline'))
    for (let attempt = 0; attempt < 8; attempt++) {
      await cache.refreshIfStale('a')
      advance(subscriptionCacheMaxAge)
    }
    expect(readSelf).toHaveBeenCalledTimes(8)
  })

  it('keeps the few-minute rhythm when a read fails after one has landed', async () => {
    const { cache, readSelf, advance } = fixture()
    await cache.refreshIfStale('a')
    readSelf.mockRejectedValueOnce(new Error('offline'))
    advance(subscriptionCacheMaxAge)
    await cache.refreshIfStale('a')
    expect(readSelf).toHaveBeenCalledTimes(2)
    advance(subscriptionFirstReadRetry)
    await cache.refreshIfStale('a')
    expect(readSelf).toHaveBeenCalledTimes(2)
  })

  it('starts the retry count over for a new account', async () => {
    const { cache, readSelf, advance } = fixture()
    readSelf.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'))
    await cache.refreshIfStale('a')
    advance(subscriptionFirstReadRetry)
    await cache.refreshIfStale('a')
    await cache.refreshIfStale('b')
    expect(readSelf).toHaveBeenCalledTimes(3)
    advance(subscriptionFirstReadRetry)
    await cache.refreshIfStale('b')
    expect(readSelf).toHaveBeenCalledTimes(4)
  })

  it('ignores a read that lands after the account changed', async () => {
    const { cache, readSelf } = fixture()
    let release!: (value: AccountSubscriptionSelf) => void
    readSelf.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    const first = cache.refreshIfStale('a')
    readSelf.mockResolvedValueOnce(unnamed)
    await cache.refreshIfStale('b')
    release(named)
    await first
    expect(cache.getSnapshot()).toMatchObject({ scope: 'b', self: unnamed })
  })
})
