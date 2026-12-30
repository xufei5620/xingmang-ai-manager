import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createBalanceAlerts,
  createSpendSpikeRecordStore,
  crossedLowBalance,
  readSpendBaseline,
  type BalanceAlertObservation,
  type BalanceAlertsOptions,
} from './balance-alerts'
import type { EmptyBalanceRecord } from './empty-balance-alert'
import type { NewApiAccountUsageQuery, NewApiSubscriptionSelf } from './new-api-client'
import { spendSpikeQuietPeriod, type SpendBaseline } from './spend-spike'

const unit = 500_000
const minute = 60_000

function dollars(value: number) {
  return value * unit
}

function alertsFixture(baseline: SpendBaseline = { hourQuota: dollars(10), weekQuota: dollars(10) }) {
  const notify = vi.fn()
  const readBaseline = vi.fn(async () => baseline)
  const notified = new Map<string, number>()
  const alerts = createBalanceAlerts({
    notify,
    readBaseline,
    readNotifiedAt: (account) => notified.get(account) ?? null,
    rememberNotifiedAt: (account, at) => { notified.set(account, at) },
  })
  let at = 1_000_000_000
  async function see(balance: number, overrides: Partial<BalanceAlertObservation> = {}) {
    at += minute
    await alerts.observe({ scope: 'solov:7', userId: 7, quota: dollars(balance), quotaPerUnit: unit, at, supportsUsage: true, subscribed: false, ...overrides })
  }
  return { notify, readBaseline, see, now: () => at }
}

describe('low balance crossing', () => {
  it('only counts a drop from at least five dollars to below five', () => {
    expect(crossedLowBalance(null, 1)).toBe(false)
    expect(crossedLowBalance(5, 4.99)).toBe(true)
    expect(crossedLowBalance(4.99, 1)).toBe(false)
    expect(crossedLowBalance(6, 5)).toBe(false)
  })
})

describe('balance alerts', () => {
  it('notifies once when the same account drops below five dollars', async () => {
    const h = alertsFixture()
    await h.see(6, { supportsUsage: false })
    await h.see(4, { supportsUsage: false })
    await h.see(3, { supportsUsage: false })
    expect(h.notify.mock.calls).toEqual([['balance', `balance:7:${h.now() - minute}`]])
  })

  it('does not call a wallet low while a usable subscription is paying first', async () => {
    const h = alertsFixture()
    await h.see(6, { supportsUsage: false, subscribed: true })
    await h.see(4, { supportsUsage: false, subscribed: true })
    expect(h.notify).not.toHaveBeenCalled()
  })

  it('does not compare one account with the next', async () => {
    const h = alertsFixture()
    await h.see(6, { supportsUsage: false })
    await h.see(4, { scope: 'solov:8', userId: 8, supportsUsage: false })
    expect(h.notify).not.toHaveBeenCalled()
  })

  it('skips a balance without a usable unit and keeps comparing with the last good one', async () => {
    const h = alertsFixture()
    await h.see(6, { supportsUsage: false })
    await h.see(4, { quotaPerUnit: 0, supportsUsage: false })
    expect(h.notify).not.toHaveBeenCalled()
    await h.see(3, { supportsUsage: false })
    expect(h.notify).toHaveBeenCalledOnce()
  })

  it('checks usage and reports a spending spike when the account can read usage', async () => {
    const h = alertsFixture()
    await h.see(100)
    await h.see(90)
    expect(h.readBaseline).toHaveBeenCalledOnce()
    expect(h.notify).toHaveBeenCalledWith('spend', `spend:solov-7:${h.now()}`, { cents: 1000, multiple: null })
  })

  it('keeps the six hour spending quiet period apart for the same user number on the two sites', async () => {
    const h = alertsFixture()
    await h.see(100)
    await h.see(90)
    // 星芒账号和历史账号的用户编号碰巧一样：一边刚说过，不能把另一边也压下去。
    await h.see(100, { scope: 'solov-api:7' })
    await h.see(90, { scope: 'solov-api:7' })
    expect(h.notify.mock.calls.filter(([kind]) => kind === 'spend').map(([, eventKey]) => eventKey))
      .toEqual([`spend:solov-7:${h.now() - 2 * minute}`, `spend:solov-api-7:${h.now()}`])
  })

  it('never reads usage for an account that cannot', async () => {
    const h = alertsFixture()
    await h.see(100, { supportsUsage: false })
    await h.see(90, { supportsUsage: false })
    expect(h.readBaseline).not.toHaveBeenCalled()
    expect(h.notify).not.toHaveBeenCalled()
  })
})

describe('empty balance notice', () => {
  function emptyFixture(claimed = new Set<string>(), looking = { value: false }, subscription?: BalanceAlertsOptions['subscription']) {
    const notify = vi.fn()
    const emptyRecord: EmptyBalanceRecord = {
      async claim(account) {
        if (claimed.has(account)) return false
        claimed.add(account)
        return true
      },
      release: vi.fn(async (account: string) => { claimed.delete(account) }),
    }
    const alerts = createBalanceAlerts({
      notify,
      readBaseline: vi.fn(async () => ({ hourQuota: 0, weekQuota: 0 })),
      readNotifiedAt: () => null,
      rememberNotifiedAt: () => undefined,
      emptyRecord,
      subscription,
      holdEmptyNotice: () => looking.value,
    })
    let at = 1_000_000_000
    async function see(balance: number, overrides: Partial<BalanceAlertObservation> = {}) {
      at += minute
      await alerts.observe({ scope: 'solov:7', userId: 7, quota: dollars(balance), quotaPerUnit: unit, at, supportsUsage: false, subscribed: false, ...overrides })
    }
    return { notify, see, claimed, emptyRecord, alerts, now: () => at }
  }

  it('tells a pay-as-you-go account once when the wallet runs out, and again only after a top-up', async () => {
    const h = emptyFixture()
    await h.see(3)
    await h.see(0)
    await h.see(-0.4)
    expect(h.notify.mock.calls).toEqual([['balance', `balance-empty:7:${h.now() - minute}`]])
    await h.see(20)
    await h.see(0)
    expect(h.notify).toHaveBeenCalledTimes(2)
    expect(h.notify).toHaveBeenLastCalledWith('balance', `balance-empty:7:${h.now()}`)
  })

  it('tells an account that is already empty on the first reading', async () => {
    const h = emptyFixture()
    await h.see(0)
    expect(h.notify.mock.calls).toEqual([['balance', `balance-empty:7:${h.now()}`]])
  })

  it('still notifies once for simultaneous observations of the same empty wallet', async () => {
    const h = emptyFixture()
    await Promise.all([h.see(0), h.see(0)])
    expect(h.notify).toHaveBeenCalledOnce()
  })

  const noPlan: NewApiSubscriptionSelf = { billingPreference: 'subscription_first', activeSubscriptions: [], allSubscriptions: [] }
  const active = {
    id: 1, planId: 3, status: 'active', source: 'order', amountTotal: dollars(2), amountUsed: 0,
    startedAt: '2020-01-01T00:00:00Z', endsAt: '2099-01-01T00:00:00Z', nextResetAt: null,
  }

  function refreshingWallet() {
    const read = vi.fn(async () => noPlan)
    const publish = vi.fn()
    const isCurrent = vi.fn(() => true)
    return { ...emptyFixture(undefined, undefined, { read, publish, isCurrent }), read, publish, isCurrent }
  }

  it.each(['solov', 'solov-api'])('rechecks usable quota for %s each time a wallet could need a warning', async (site) => {
    const h = refreshingWallet()
    const see = (amount: number) => h.see(amount, { scope: `${site}:7`, subscribed: null })
    const plan = (spent: number): NewApiSubscriptionSelf => ({
      ...noPlan,
      activeSubscriptions: site === 'solov' ? [{ ...active, amountUsed: dollars(spent) }] : [{
        ...active, amountTotal: null, amountUsed: null, source: 'sub2api',
        quotaPeriods: [{ period: 'daily', limitState: 'limited', limit: 2, used: spent, windowStartedAt: null }],
      }],
    })
    await see(6)
    h.read.mockResolvedValue(plan(1))
    await see(4)
    await see(0)
    expect(h.publish).toHaveBeenLastCalledWith(plan(1))
    expect(h.notify).not.toHaveBeenCalled()
    h.read.mockResolvedValue(plan(2))
    await see(0)
    await see(0)
    expect(h.notify).toHaveBeenCalledOnce()
    h.read.mockResolvedValue(plan(0))
    await see(0)
    expect(h.claimed.size).toBe(0)
    h.read.mockResolvedValue(noPlan)
    await see(0)
    expect(h.notify).toHaveBeenCalledTimes(2)
  })

  it('does not treat a failed or incomplete read as proof of an empty wallet', async () => {
    const h = refreshingWallet()
    await h.see(9)
    h.read.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ...noPlan, billingDataIncomplete: true })
    await h.see(0)
    await h.see(0)
    expect(h.publish).toHaveBeenLastCalledWith(null)
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.claimed.size).toBe(0)
    await h.see(0)
    expect(h.notify).toHaveBeenCalledOnce()
  })

  it('does not publish, alert or claim when the subscription belongs to a previous login', async () => {
    const h = refreshingWallet()
    const first = h.see(0)
    h.isCurrent.mockReturnValue(false)
    await first
    expect(h.publish).not.toHaveBeenCalled()
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.claimed.size).toBe(0)
  })

  it('lets a newly confirmed usable plan supersede a slow background read without a second spend sample', async () => {
    const h = refreshingWallet()
    await h.see(0)
    const paid = { ...noPlan, activeSubscriptions: [active] }
    const previous = h.see(0)
    await h.alerts.observeSubscription(paid)
    await previous
    expect(h.publish).toHaveBeenLastCalledWith(paid)
    expect(h.claimed.size).toBe(0)
    await h.see(0)
    expect(h.notify).toHaveBeenCalledTimes(2)
  })

  it('coalesces overlapping refreshes and checks the last wallet with a fresh plan snapshot', async () => {
    const h = refreshingWallet()
    let finish!: (value: NewApiSubscriptionSelf) => void
    h.read.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const first = h.see(0)
    const second = h.see(0)
    const funded = h.see(7)
    expect(h.read).toHaveBeenCalledTimes(1)
    finish(noPlan)
    await Promise.all([first, second, funded])
    expect(h.read).toHaveBeenCalledTimes(2)
    expect(h.publish).toHaveBeenCalledExactlyOnceWith(noPlan)
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.claimed.size).toBe(0)
  })

  it('rearms on a confirmed top-up even if the next charge overtakes the plan refresh', async () => {
    const h = refreshingWallet()
    await h.see(0)
    expect(h.notify).toHaveBeenCalledOnce()
    const credited = h.see(1)
    const spent = h.see(0)
    await Promise.all([credited, spent])
    expect(h.notify).toHaveBeenCalledTimes(2)
  })

  it('rechecks the latest plan if another balance arrives while the notice is being saved', async () => {
    const h = refreshingWallet()
    let write!: () => void
    let saving!: () => void
    const started = new Promise<void>(resolve => { saving = resolve })
    const claim = h.emptyRecord.claim
    h.emptyRecord.claim = async (scope, at) => {
      if (!await claim(scope, at)) return false
      await new Promise<void>(resolve => {
        write = resolve
        saving()
      })
      return true
    }
    const first = h.see(0, { subscribed: null })
    await started
    let answer!: (self: NewApiSubscriptionSelf) => void
    h.read.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    const second = h.see(0, { subscribed: null })
    write()
    await new Promise(resolve => setImmediate(resolve))
    answer({ ...noPlan, activeSubscriptions: [active] })
    await Promise.all([first, second])
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.claimed.size).toBe(0)
  })

  it('stays quiet when the same empty spell was already told before a restart', async () => {
    const h = emptyFixture(new Set(['solov:7']))
    await h.see(0)
    expect(h.notify).not.toHaveBeenCalled()
  })

  it('waits for the subscription read before calling a zero wallet empty', async () => {
    const h = emptyFixture()
    await h.see(0, { subscribed: null })
    expect(h.notify).not.toHaveBeenCalled()
    await h.see(0, { subscribed: true })
    expect(h.notify).not.toHaveBeenCalled()
    // The subscription ran out: now the zero wallet is the whole story.
    await h.see(0, { subscribed: false })
    expect(h.notify.mock.calls).toEqual([['balance', `balance-empty:7:${h.now()}`]])
  })

  it('does not turn an unknown subscription into a low balance warning while waiting for confirmation', async () => {
    const h = emptyFixture()
    await h.see(8)
    await h.see(0, { subscribed: null })
    expect(h.notify).not.toHaveBeenCalled()
    await h.see(0, { subscribed: true })
    expect(h.notify).not.toHaveBeenCalled()
  })

  it('keeps the crossing until a later read confirms there is no usable plan', async () => {
    const h = emptyFixture()
    await h.see(8)
    await h.see(4, { subscribed: null })
    expect(h.notify).not.toHaveBeenCalled()
    await h.see(3)
    expect(h.notify.mock.calls).toEqual([['balance', `balance:7:${h.now()}`]])
  })

  it('clears the record as soon as a usable subscription pays again', async () => {
    const h = emptyFixture()
    await h.see(0)
    await h.see(0, { subscribed: true })
    expect(h.claimed.has('solov:7')).toBe(false)
    await h.see(0)
    expect(h.notify).toHaveBeenCalledTimes(2)
  })

  it('sends only the empty notice when one reading drops from above five dollars straight to zero', async () => {
    const h = emptyFixture()
    await h.see(6)
    await h.see(0)
    expect(h.notify.mock.calls).toEqual([['balance', `balance-empty:7:${h.now()}`]])
  })

  it('still sends the low-balance notice for a drop that leaves money in the wallet', async () => {
    const h = emptyFixture()
    await h.see(6)
    await h.see(4)
    expect(h.notify.mock.calls).toEqual([['balance', `balance:7:${h.now()}`]])
  })

  it('keeps each account to its own empty spell', async () => {
    const h = emptyFixture()
    await h.see(0)
    await h.see(0, { scope: 'solov:8', userId: 8 })
    expect(h.notify.mock.calls.map(([, key]) => key)).toEqual([`balance-empty:7:${h.now() - minute}`, `balance-empty:8:${h.now()}`])
  })

  it('holds the empty notice while the customer is looking at 星芒 and sends it on a later reading', async () => {
    const looking = { value: true }
    const h = emptyFixture(new Set(), looking)
    // A new account is empty from the start; the guide and the home page already say so on screen.
    await h.see(0)
    await h.see(0)
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.claimed.has('solov:7')).toBe(false)
    looking.value = false
    await h.see(0)
    expect(h.notify.mock.calls).toEqual([['balance', `balance-empty:7:${h.now()}`]])
  })

  it('does not fall back to the low-balance notice while the empty notice is held', async () => {
    const looking = { value: false }
    const h = emptyFixture(new Set(), looking)
    await h.see(6)
    looking.value = true
    await h.see(0)
    expect(h.notify).not.toHaveBeenCalled()
    looking.value = false
    await h.see(0)
    expect(h.notify.mock.calls).toEqual([['balance', `balance-empty:7:${h.now()}`]])
  })

  it('sends the empty notice when it cannot tell whether the customer is looking', async () => {
    const notify = vi.fn()
    const alerts = createBalanceAlerts({
      notify,
      readBaseline: vi.fn(async () => ({ hourQuota: 0, weekQuota: 0 })),
      readNotifiedAt: () => null,
      rememberNotifiedAt: () => undefined,
      emptyRecord: { claim: async () => true, release: async () => undefined },
      holdEmptyNotice: () => { throw new Error('window state unavailable') },
    })
    await alerts.observe({ scope: 'solov:7', userId: 7, quota: 0, quotaPerUnit: unit, at: 5, supportsUsage: false, subscribed: false })
    expect(notify.mock.calls).toEqual([['balance', 'balance-empty:7:5']])
  })

  it('keeps the old behaviour when no record is wired', async () => {
    const h = alertsFixture()
    await h.see(0, { supportsUsage: false })
    expect(h.notify).not.toHaveBeenCalled()
  })
})

describe('spend baseline', () => {
  it('reads the last hour and the last week by timestamp', async () => {
    const getUsage = vi.fn(async (query: NewApiAccountUsageQuery) => ({
      stats: { quota: query.endTimestamp! - query.startTimestamp! === 3600 ? 11 : 22 },
    }))
    const now = new Date('2026-10-26T12:00:00Z')
    expect(await readSpendBaseline({ dateOnly: false, getUsage }, now)).toEqual({ hourQuota: 11, weekQuota: 22 })
    const end = Math.floor(now.getTime() / 1000)
    expect(getUsage.mock.calls).toEqual([
      [{ type: 2, statsOnly: true, startTimestamp: end - 3600, endTimestamp: end }],
      [{ type: 2, statsOnly: true, startTimestamp: end - 7 * 86400, endTimestamp: end }],
    ])
  })

  it('falls back to a seven day date range for accounts that only query by date', async () => {
    const getUsage = vi.fn(async (_query: NewApiAccountUsageQuery) => ({ stats: { quota: 33 } }))
    const baseline = await readSpendBaseline({ dateOnly: true, getUsage }, new Date('2026-10-26T12:00:00Z'))
    expect(baseline).toEqual({ hourQuota: null, weekQuota: 33 })
    expect(getUsage).toHaveBeenCalledOnce()
    expect(getUsage.mock.calls[0]?.[0]).toMatchObject({ page: 1, pageSize: 1, startDate: expect.any(String), endDate: expect.any(String), timezone: expect.any(String) })
    // 历史账号那边见到不认识的字段就整个拒掉。
    expect(getUsage.mock.calls[0]?.[0]).not.toHaveProperty('statsOnly')
  })
})

describe('spend spike record store', () => {
  const directories: string[] = []
  afterEach(() => {
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
  })
  function tempDirectory() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-spend-spike-'))
    directories.push(directory)
    return directory
  }

  it('remembers when each account was told, across a restart', async () => {
    const directory = tempDirectory()
    const at = 1_000_000_000
    const store = createSpendSpikeRecordStore(directory, () => at)
    expect(await store.readNotifiedAt('7')).toBeNull()
    await store.rememberNotifiedAt('7', at)
    expect(await store.readNotifiedAt('7')).toBe(at)
    const reopened = createSpendSpikeRecordStore(directory, () => at + minute)
    expect(await reopened.readNotifiedAt('7')).toBe(at)
  })

  it('drops records whose quiet period is over', async () => {
    const directory = tempDirectory()
    const at = 1_000_000_000
    await createSpendSpikeRecordStore(directory, () => at).rememberNotifiedAt('7', at)
    const later = createSpendSpikeRecordStore(directory, () => at + spendSpikeQuietPeriod)
    expect(await later.readNotifiedAt('7')).toBeNull()
  })

  it('does not repeat a spending notice told under the bare user number before the upgrade', async () => {
    const directory = tempDirectory()
    const told = 1_000_000_000
    // 旧版写下的样子：只有用户编号。
    fs.writeFileSync(path.join(directory, 'spend-spike-notified.json'), `${JSON.stringify({ 7: told })}\n`)
    let now = told + minute
    const notify = vi.fn()
    const alerts = createBalanceAlerts({
      notify,
      readBaseline: async () => ({ hourQuota: dollars(10), weekQuota: dollars(10) }),
      ...createSpendSpikeRecordStore(directory, () => now),
    })
    async function see(balance: number) {
      now += minute
      await alerts.observe({ scope: 'solov:7', userId: 7, quota: dollars(balance), quotaPerUnit: unit, at: now, supportsUsage: true, subscribed: false })
    }
    await see(100)
    await see(90)
    expect(notify).not.toHaveBeenCalled()
    now = told + spendSpikeQuietPeriod
    await see(100)
    await see(90)
    expect(notify).toHaveBeenCalledOnce()
    expect(JSON.parse(fs.readFileSync(path.join(directory, 'spend-spike-notified.json'), 'utf8'))).toEqual({ 'solov:7': now })
  })

  it('treats an unreadable record as no record', async () => {
    const directory = tempDirectory()
    fs.writeFileSync(path.join(directory, 'spend-spike-notified.json'), '{not json')
    const store = createSpendSpikeRecordStore(directory, () => 1)
    expect(await store.readNotifiedAt('7')).toBeNull()
    await store.rememberNotifiedAt('7', 1)
    expect(JSON.parse(fs.readFileSync(path.join(directory, 'spend-spike-notified.json'), 'utf8'))).toEqual({ 7: 1 })
  })
})
