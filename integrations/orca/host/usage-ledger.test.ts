import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { buildAccountKeyName } from '../../../electron/catalog'
import type { AccountSessionState, AccountUsagePage, AccountUsageQuery, AccountUsageRecord } from '../../../electron/ipc-contract'
import { buildUsage } from '../preview/fixture-wallet'
import { readUsageLedger } from './usage-ledger'

const now = new Date(2026, 0, 3, 13, 30, 0, 123)
const session: AccountSessionState = {
  authenticated: true, siteId: 'solov',
  account: { userId: 9, username: '测试账号', quota: null, usedQuota: null, role: null, group: null },
}
const base = { session, now, days: 1 as const, current: () => true }
const sample = buildUsage(now.getTime(), {}).records[0]

function record(id: number, change: Partial<AccountUsageRecord> = {}): AccountUsageRecord {
  return {
    ...sample, id, requestId: 'request-' + id, createdAt: new Date(now.getTime() - id * 1000).toISOString(),
    modelName: 'gpt-5.4', tokenName: 'xingmang-desktop-codex', group: 'GPT',
    promptTokens: 12, completionTokens: 4, quota: 7,
    details: { ...sample.details, cacheTokens: 5, cacheCreationTokens: 20 },
    ...change,
  }
}

function page(records: AccountUsageRecord[], total = records.length, number = 1, pageSize = 100): AccountUsagePage {
  return { page: number, pageSize, total, records, stats: { quota: 99, rpm: 5, tpm: 400 } }
}

describe('readUsageLedger', () => {
  it('keeps only usage rows, with real token counters, raw quota, local dates and safe fields', async () => {
    const getUsage = vi.fn(async () => page([record(1), record(2, { type: 5, quota: 0 }), record(3, { type: 1 }), record(4, { type: 6 })]))
    const result = await readUsageLedger({ ...base, getUsage })
    expect(getUsage).toHaveBeenCalledExactlyOnceWith({
      startTimestamp: new Date(2026, 0, 3).getTime() / 1000, endTimestamp: Math.floor(now.getTime() / 1000),
      page: 1, pageSize: 100, recordsOnly: true,
    })
    const row = { tool: 'codex', time: now.getTime() - 1000, model: 'gpt-5.4', input: 12, output: 4, cache: 5, quota: 7, failed: false }
    expect(result).toEqual({
      at: now.getTime(), partial: false, scanned: 4, total: 4,
      rows: [row, { ...row, time: now.getTime() - 2000, failed: true, quota: 0 }],
    })
  })

  it('recognizes managed keys including the Gemini slot without inferring clients from model names', async () => {
    const pairs = [
      ['测试账号-Claude-MAX', 'Claude-MAX'], ['xingmang-desktop-claude', 'default'],
      ['测试账号-GPT', 'GPT'], ['xingmang-desktop-codex', 'GPT'],
      ['测试账号-Gemini', 'Gemini'], ['xingmang-desktop-gemini', 'Gemini'],
      ['测试账号-Grok-high', 'Grok-high'], ['xingmang-desktop-grok', 'grok-heavy'],
      ['xingmang-chat', 'GPT'], ['测试账号-GPT-对话', 'GPT'], ['测试账号-默认', '默认'],
      ['测试账号-GPT-image', 'GPT-image'], ['测试账号-claude-gpt', 'claude-gpt'], ['other-GPT', 'GPT'],
      ['自定义', 'GPT'], ['xingmang-desktop-unknown', 'GPT'], ['xingmang-desktop-claude', 'GPT'],
    ]
    const getUsage = async () => page(pairs.map(([tokenName, group], index) => record(index + 1, { tokenName, group })))
    const { rows } = await readUsageLedger({ ...base, getUsage })
    expect(rows.map((row) => row.tool)).toEqual([
      'claude', 'claude', 'codex', 'codex', 'antigravity', 'antigravity', 'grok', 'grok',
      ...Array(9).fill('other'),
    ])
  })

  it('uses the actual UTF-8 bounded managed key name for long account names', async () => {
    const username = '用户'.repeat(10)
    const group = 'Claude-MAX'
    const tokenName = buildAccountKeyName(username, group)!
    const result = await readUsageLedger({
      ...base, session: { ...session, account: { ...session.account!, username } },
      getUsage: async () => page([record(1, { tokenName, group })]),
    })
    expect(result.rows[0].tool).toBe('claude')
  })

  it('queries historical accounts with inclusive calendar dates and retains fractional charges', async () => {
    const getUsage = vi.fn(async () => page([
      record(1, { quota: 0.001 }), record(2, { tokenName: '测试账号-GPT' }),
      record(3, { tokenName: 'xingmang-desktop-gemini', group: 'Gemini' }),
    ]))
    const result = await readUsageLedger({ ...base, session: { ...session, siteId: 'solov-api' }, days: 7, getUsage })
    expect(getUsage).toHaveBeenCalledExactlyOnceWith({
      startDate: '2025-12-28', endDate: '2026-01-03', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      page: 1, pageSize: 100,
    })
    expect(result.rows[0].quota).toBe(0.001)
    expect(result.rows.map((row) => row.tool)).toEqual(['codex', 'other', 'antigravity'])
  })

  it.each([[undefined, 5], [2, 2], [99, 20]])('bounds even a large account to %s requested pages', async (maxPages, expected) => {
    const getUsage = vi.fn(async (query: AccountUsageQuery) => {
      const number = query.page!
      return page(Array.from({ length: 100 }, (_, i) => record((number - 1) * 100 + i + 1)), 4000, number)
    })
    const result = await readUsageLedger({ ...base, maxPages, getUsage })
    expect(getUsage).toHaveBeenCalledTimes(expected)
    expect(result).toMatchObject({ partial: true, total: 4000, scanned: expected * 100 })
    expect(result.rows).toHaveLength(expected * 100)
  })

  it('deduplicates overlapping pages, detects no progress and never claims full coverage', async () => {
    const getUsage = vi.fn(async ({ page: number }: AccountUsageQuery) =>
      page(number === 1 ? [record(1), record(2)] : [record(2), record(3)], 8, number, 2))
    const result = await readUsageLedger({ ...base, getUsage })
    expect(getUsage).toHaveBeenCalledTimes(3)
    expect(result).toMatchObject({ scanned: 3, total: 8, partial: true })
    expect(result.rows).toHaveLength(3)
  })

  it('ignores a repeated event when a growing log shifts positions but preserves separate charges for the same request', async () => {
    const overlap = record(2)
    const getUsage = vi.fn(async ({ page: number }: AccountUsageQuery) => number === 1
      ? page([record(1), overlap], 3, 1, 2)
      : page([{ ...overlap, id: 3 }, { ...overlap, id: 4, quota: 10 }], 4, 2, 2))
    const result = await readUsageLedger({ ...base, getUsage })
    expect(result).toMatchObject({ partial: true, scanned: 3, total: 3 })
    expect(result.rows.map((row) => row.quota)).toEqual([7, 7, 10])
  })

  it('accepts shorter backend pages without losing records and keeps one fixed 30-day window', async () => {
    const getUsage = vi.fn(async ({ page: number }: AccountUsageQuery) =>
      page([record(number!, { modelName: 'anthropic/claude-sonnet-4-20250514' })], 2, number, 1))
    const result = await readUsageLedger({ ...base, days: 30, getUsage })
    expect(getUsage.mock.calls.map(([q]) => q.startTimestamp)).toEqual(Array(2).fill(new Date(2025, 11, 5).getTime() / 1000))
    expect(result).toMatchObject({ partial: false, scanned: 2, total: 2 })
    expect(result.rows[0].model).toBe('anthropic/claude-sonnet-4-20250514')
  })

  it('distinguishes an empty account from a failed first page and marks a later failure partial', async () => {
    const error = new Error('private backend detail')
    const getUsage = async () => { throw error }
    await expect(readUsageLedger({ ...base, getUsage: async () => page([]) }))
      .resolves.toMatchObject({ rows: [], scanned: 0, total: 0, partial: false })
    await expect(readUsageLedger({ ...base, getUsage })).rejects.toThrow('用量读取失败')
    await expect(readUsageLedger({ ...base, getUsage: async (q) => q.page === 1 ? page([record(1)], 2, 1, 1) : getUsage() }))
      .resolves.toMatchObject({ scanned: 1, total: 2, partial: true })
  })

  it('invalidates a whole batch after a session change, even when the backend fails', async () => {
    for (const fail of [true, false]) {
      let valid = true
      const getUsage = vi.fn(async () => {
        valid = false
        if (fail) throw new Error('obsolete backend error')
        return page([record(1)], 12)
      })
      await expect(readUsageLedger({ ...base, getUsage, current: () => valid })).rejects.toThrow('账号刚刚切换')
      expect(getUsage).toHaveBeenCalledTimes(1)
    }
    const getUsage = vi.fn(async () => page([]))
    await expect(readUsageLedger({ ...base, getUsage, current: () => false })).rejects.toThrow()
    await expect(readUsageLedger({ ...base, getUsage, session: { authenticated: false, account: null } })).rejects.toThrow()
    expect(getUsage).not.toHaveBeenCalled()
  })

  it('does not pass malformed counters or records outside the current interval as complete data', async () => {
    const getUsage = async () => page([
      record(1, { promptTokens: -10, completionTokens: NaN, quota: Infinity }),
      record(2, { createdAt: 'not a date' }), record(3, { createdAt: new Date(2026, 0, 2).toISOString() }),
    ])
    const result = await readUsageLedger({ ...base, getUsage })
    expect(result.partial).toBe(true)
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]).toMatchObject({ input: 0, output: 0, quota: 0 })
  })

  it('never copies account, request, key or user-controlled model secrets into results', async () => {
    const secrets = ['a@b.example', 'sk-secretvalue', 'gpt-5-sk-secretvalue', 'gpt-5_ghp_private',
      'https://example.com/private', 'Bearer secret', 'gpt-5\nprivate', 'gpt-5.' + 'a'.repeat(110), 'gpt-5.eyJhbGciOiJIUzI1NiJ9.xyz.abc']
    const getUsage = async () => page(secrets.map((modelName, i) => record(i + 1, {
      modelName, requestId: 'private-request-' + i, content: 'private-log', upstreamRequestId: 'private-id',
      tokenName: '测试账号-GPT', group: 'GPT',
    })))
    const result = await readUsageLedger({ ...base, getUsage })
    expect(result.rows).toHaveLength(secrets.length)
    for (const secret of [...secrets, 'private-', '测试账号']) expect(JSON.stringify(result)).not.toContain(secret)
    expect(result.rows.every((row) => row.model === '未知型号')).toBe(true)
  })

  it('does not copy arbitrary side fields or model suffixes containing an email with random inputs', async () => {
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 80 }), async (value) => {
      const marker = 'private@' + value
      const result = await readUsageLedger({ ...base, getUsage: async () =>
        page([record(1, { tokenName: marker, group: marker, content: marker, modelName: 'gpt-' + marker })]) })
      expect(result.rows[0]).toMatchObject({ model: '未知型号', tool: 'other' })
      expect(JSON.stringify(result)).not.toContain('private@')
    }), { numRuns: 40 })
  })
})
