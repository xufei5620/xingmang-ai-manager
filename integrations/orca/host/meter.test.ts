import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountBalance, AccountSessionState, AccountUsagePage, AccountUsageQuery, AccountUsageRecord } from '../../../electron/ipc-contract'
import { buildBalance, buildUsage } from '../preview/fixture-wallet'
import { createMeter } from './meter'
import type { OrcaRealm } from './realm'

const initial = new Date(2026, 0, 3, 13).getTime()
const sample = buildUsage(initial, {}).records[0]
const query = { tool: 'overview', days: 1, page: 1, refresh: false }

function request(id: number, change: Partial<AccountUsageRecord> = {}): AccountUsageRecord {
  return {
    ...sample, id, requestId: 'private-request-' + id, createdAt: new Date(Date.now() - id).toISOString(),
    modelName: 'gpt-5.4', tokenName: 'private-account-GPT', group: 'GPT', content: 'private-content',
    promptTokens: 12, completionTokens: 3, quota: 5000,
    details: { ...sample.details, cacheTokens: 7 }, ...change,
  }
}

function usage(records = [request(1)], total = records.length, page = 1): AccountUsagePage {
  return { page, pageSize: 100, total, records, stats: { quota: 999, rpm: 123, tpm: 111 } }
}

function fixture(ready = Promise.resolve()) {
  const state: AccountSessionState = {
    authenticated: true, siteId: 'solov',
    account: { userId: 7, username: 'private-account', group: null, quota: 1, usedQuota: 2, role: null },
  }
  let revision = 1
  const getBalance = vi.fn<() => Promise<AccountBalance>>(async () => buildBalance())
  const getUsage = vi.fn<(q: AccountUsageQuery) => Promise<AccountUsagePage>>(async () => usage())
  const changed = vi.fn()
  const assertReady = vi.fn()
  const realm = {
    accountSessionReady: ready,
    accountService: { getSessionState: () => state, getSessionRevision: () => revision, getBalance, getUsage },
    realmAccounts: { assertReady },
  } as unknown as OrcaRealm
  const reader = createMeter(realm, changed)
  return { state, reader, getBalance, getUsage, changed, assertReady, advance() { revision++ } }
}

function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(initial)
})
afterEach(() => vi.useRealTimers())

describe('createMeter', () => {
  it('counts only successful managed input and output, shares the ledger, and exports no private fields', async () => {
    const { reader, getBalance, getUsage } = fixture()
    getUsage.mockResolvedValue(usage([
      request(1), request(2, { type: 5 }), request(3, { tokenName: 'private-manual-key' }),
      request(4, { tokenName: 'xingmang-desktop-gemini', group: 'Gemini' }),
    ]))
    const [meter, details, codex] = await Promise.all([reader.meter(false), reader.usage(query), reader.usage({ ...query, tool: 'codex' })])
    expect(meter).toEqual({
      at: initial, partial: false, balance: 85.2, tokens: { claude: 0, codex: 15, antigravity: 15, grok: 0 },
    })
    expect(details).toMatchObject({ at: initial, page: 1, pageSize: 10, total: 4, partial: false })
    expect(details.rows.map((row) => row.tool)).toEqual(['codex', 'codex', 'other', 'antigravity'])
    expect(codex.total).toBe(2)
    expect(codex.rows[0]).toEqual({
      tool: 'codex', model: 'gpt-5.4', time: initial - 1, input: 12, output: 3, cache: 7, cost: 0.01, failed: false,
    })
    expect(codex.rows[1].failed).toBe(true)
    expect(JSON.stringify([meter, details])).not.toMatch(/private|quota|requestId|tokenName|session/i)
    expect(getBalance).toHaveBeenCalledTimes(1)
    expect(getUsage).toHaveBeenCalledTimes(1)
  })

  it('paginates after filtering and cannot mutate the cached ledger through an earlier result', async () => {
    const { reader, getUsage } = fixture()
    getUsage.mockResolvedValue(usage(Array.from({ length: 24 }, (_, i) => request(i + 1, i % 2 ? {} : { tokenName: 'manual' }))))
    const q = { ...query, days: 30, tool: 'codex', page: 2 }
    const first = await reader.usage(q)
    expect(first).toMatchObject({ total: 12, page: 2, pageSize: 10 })
    expect(first.rows.map((row) => row.time)).toEqual([initial - 22, initial - 24])
    first.rows[0].input = 500
    expect((await reader.usage(q)).rows[0].input).toBe(12)
    expect((await reader.usage({ ...q, tool: 'grok' })).rows).toEqual([])
    expect(getUsage).toHaveBeenCalledTimes(1)
  })

  it('preserves partial coverage and reuses the shared conversion rate across independent periods', async () => {
    const { reader, getUsage, getBalance } = fixture()
    getUsage.mockImplementation(async (q) => usage([request(1)], 501, q.page))
    expect(await reader.meter(false)).toMatchObject({ partial: true, tokens: { codex: 15 } })
    expect(await reader.usage(query)).toMatchObject({ partial: true, total: 1 })
    getUsage.mockResolvedValue(usage([]))
    await reader.usage({ ...query, days: 7 })
    await reader.usage({ ...query, days: 30 })
    expect(getUsage).toHaveBeenCalledTimes(4)
    expect(getBalance).toHaveBeenCalledTimes(1)
  })

  it('keeps either side readable on a failure and never forwards raw network errors', async () => {
    const first = fixture()
    first.getBalance.mockRejectedValue(new Error('private balance details'))
    expect(await first.reader.meter(false)).toMatchObject({ balance: null, tokens: { codex: 15 }, partial: true })
    expect((await first.reader.usage(query)).rows[0].cost).toBeNull()
    const second = fixture()
    second.getUsage.mockRejectedValue(new Error('private log details'))
    expect(await second.reader.meter(false)).toMatchObject({ balance: 85.2, tokens: null, partial: true })
    vi.setSystemTime(initial + 4000)
    expect((await second.reader.meter(false)).at).toBe(initial)
    await expect(second.reader.usage(query)).rejects.toThrow('用量读取失败')
    expect(second.getUsage).toHaveBeenCalledTimes(1)
    const third = fixture()
    third.getBalance.mockResolvedValue({ ...buildBalance(), displayAmount: 0, quotaPerUnit: 0 })
    expect((await third.reader.meter(false)).balance).toBe(0)
    expect((await third.reader.usage(query)).rows[0].cost).toBeNull()
  })

  it('coalesces refreshes in flight, throttles clicks and expires at the next local midnight', async () => {
    const { reader, getUsage, getBalance } = fixture()
    const slow = pending<AccountUsagePage>()
    getUsage.mockReturnValueOnce(slow.promise)
    const calls = [reader.meter(true), reader.meter(false), reader.usage({ ...query, refresh: true })]
    await vi.waitFor(() => expect(getUsage).toHaveBeenCalledTimes(1))
    slow.resolve(usage())
    await Promise.all(calls)
    const finished = Date.now()
    await reader.meter(true)
    expect(getUsage).toHaveBeenCalledTimes(1)
    vi.setSystemTime(finished + 5000)
    await reader.meter(true)
    expect(getUsage).toHaveBeenCalledTimes(2)
    vi.setSystemTime(finished + 64_999)
    await reader.meter(false)
    expect(getUsage).toHaveBeenCalledTimes(2)
    vi.setSystemTime(finished + 65_000)
    await reader.meter(false)
    expect(getUsage).toHaveBeenCalledTimes(3)
    vi.setSystemTime(new Date(2026, 0, 3, 23, 59, 59))
    await reader.meter(false)
    vi.setSystemTime(new Date(2026, 0, 4, 0, 0, 1))
    await reader.meter(false)
    expect(getUsage).toHaveBeenCalledTimes(5)
    expect(getBalance).toHaveBeenCalledTimes(5)
  })

  it('refreshes the real balance after payment without another ledger scan', async () => {
    const { reader, getUsage, getBalance } = fixture()
    expect((await reader.meter(false)).balance).toBe(85.2)
    getBalance.mockResolvedValue({ ...buildBalance(), displayAmount: 135.2 })
    vi.setSystemTime(initial + 999)
    await reader.meter(true)
    expect(getBalance).toHaveBeenCalledTimes(1)
    vi.setSystemTime(initial + 1000)
    expect((await reader.meter(true)).balance).toBe(135.2)
    expect(getBalance).toHaveBeenCalledTimes(2)
    expect(getUsage).toHaveBeenCalledTimes(1)
  })

  it('ignores profile notifications for the same login and signals each actual transition once', async () => {
    const { reader, getBalance, getUsage, state, changed, advance } = fixture()
    getBalance.mockImplementation(async () => {
      state.account!.quota = 100
      reader.invalidate()
      return buildBalance()
    })
    await reader.meter(false)
    reader.invalidate()
    await reader.meter(false)
    expect(changed).not.toHaveBeenCalled()
    expect(getUsage).toHaveBeenCalledTimes(1)
    state.siteId = 'solov-api'
    reader.invalidate()
    reader.invalidate()
    expect(changed).toHaveBeenCalledTimes(1)
    await reader.meter(false)
    expect(getUsage.mock.calls[1][0]).toHaveProperty('timezone')
    expect(getUsage.mock.calls[1][0]).not.toHaveProperty('recordsOnly')
    advance()
    reader.invalidate()
    expect(changed).toHaveBeenCalledTimes(2)
    await reader.meter(false)
    expect(getBalance).toHaveBeenCalledTimes(3)
    state.authenticated = false
    reader.invalidate()
    expect(changed).toHaveBeenCalledTimes(3)
    await expect(reader.meter(false)).rejects.toThrow()
  })

  it('waits for startup, rejects busy sessions, and never starts a read while signed out', async () => {
    const gate = pending<void>()
    const { reader, getBalance, getUsage, state, assertReady } = fixture(gate.promise)
    const start = reader.meter(false)
    await Promise.resolve()
    expect(getBalance).not.toHaveBeenCalled()
    gate.resolve()
    await start
    assertReady.mockImplementationOnce(() => { throw new Error('private session detail') })
    await expect(reader.meter(false)).rejects.toThrow('账号')
    state.authenticated = false
    await expect(reader.usage(query)).rejects.toThrow()
    expect(getUsage).toHaveBeenCalledTimes(1)
  })

  it('drops late pages even when a different login uses the same account id', async () => {
    const { reader, advance, getUsage, getBalance } = fixture()
    const slow = pending<AccountUsagePage>()
    getUsage.mockReturnValueOnce(slow.promise)
    const requestA = reader.meter(false)
    await vi.waitFor(() => expect(getUsage).toHaveBeenCalledTimes(1))
    advance()
    reader.invalidate()
    getBalance.mockResolvedValue({ ...buildBalance(), displayAmount: 1 })
    getUsage.mockResolvedValue(usage([]))
    const requestB = await reader.meter(false)
    expect(requestB).toMatchObject({ balance: 1, tokens: { codex: 0 } })
    slow.resolve(usage([request(1)], 500))
    await expect(requestA).rejects.toThrow('账号')
    expect(await reader.meter(false)).toEqual(requestB)
    expect(getUsage).toHaveBeenCalledTimes(2)
  })

  it('never replaces the next day with a response from before midnight', async () => {
    const { reader, getUsage, changed } = fixture()
    const slow = pending<AccountUsagePage>()
    const yesterday = usage()
    getUsage.mockReturnValueOnce(slow.promise)
    const old = reader.meter(false)
    await vi.waitFor(() => expect(getUsage).toHaveBeenCalledTimes(1))
    vi.setSystemTime(new Date(2026, 0, 4, 0, 0, 5))
    getUsage.mockResolvedValue(usage([]))
    const today = await reader.meter(false)
    slow.resolve(yesterday)
    await expect(old).rejects.toThrow()
    expect(await reader.meter(false)).toEqual(today)
    expect(today.tokens?.codex).toBe(0)
    expect(changed).not.toHaveBeenCalled()
  })

  it('checks revision without a notification and invalidates all outstanding reads on disposal', async () => {
    for (const dispose of [true, false]) {
      const { reader, changed, advance, getBalance } = fixture()
      const slow = pending<AccountBalance>()
      getBalance.mockReturnValueOnce(slow.promise)
      const work = reader.usage(query)
      await vi.waitFor(() => expect(getBalance).toHaveBeenCalledTimes(1))
      if (dispose) reader.dispose()
      advance()
      slow.resolve(buildBalance())
      await expect(work).rejects.toThrow()
      if (dispose) {
        reader.invalidate()
        await expect(reader.meter(false)).rejects.toThrow()
      }
      expect(changed).not.toHaveBeenCalled()
    }
  })

  it('rejects malformed IPC parameters before any account reads', async () => {
    const { reader, getBalance, getUsage } = fixture()
    for (const value of [null, [], {}, Object.create(query), { ...query, tool: 'other' }, { ...query, days: 0 },
      { ...query, days: '1' }, { ...query, page: 0 }, { ...query, page: Infinity }, { ...query, page: 2.2 },
      { ...query, refresh: 1 }, { ...query, refresh: undefined }, { ...query, username: 'private' }]) {
      await expect(reader.usage(value)).rejects.toThrow('参数')
    }
    await fc.assert(fc.asyncProperty(fc.jsonValue(), async (extra) => {
      await expect(reader.usage({ ...query, extra })).rejects.toThrow('参数')
    }), { numRuns: 25 })
    await expect(reader.meter(1 as unknown as boolean)).rejects.toThrow('参数')
    expect(getBalance).not.toHaveBeenCalled()
    expect(getUsage).not.toHaveBeenCalled()
  })
})
