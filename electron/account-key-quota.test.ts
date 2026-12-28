import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  accountKeyAmount,
  accountKeyExpiredTime,
  accountKeyQuota,
  buildManagedCliKeyLimitUpdate,
  accountKeyListTooLongMessage,
  findAccountKeyById,
  inheritedKeyExpiredMessage,
  inheritedKeySettings,
  isUsedUpKeyLimit,
  isKeyQuotaExhaustedMessage,
  loadManagedCliKeys,
  parseManagedCliKeyLimitAmount,
  resolveHistoricalKeyTotal,
  resolveManagedCliKeyLimits,
  searchAccountKeys,
  accountKeySearchTooLongMessage,
} from './account-key-quota'
import type { AccountKey } from './ipc-contract'

function key(overrides: Partial<AccountKey> & Pick<AccountKey, 'id' | 'name'>): AccountKey {
  return {
    maskedKey: 'sk-••••••••0001',
    group: 'Claude-MAX',
    status: 1,
    remainQuota: 0,
    unlimitedQuota: true,
    usedQuota: 0,
    createdAt: '2026-09-01T00:00:00.000Z',
    expiredAt: null,
    accessedAt: null,
    ...overrides,
  }
}

describe('account key quota conversion', () => {
  it('converts a typed amount into each backend unit', () => {
    expect(accountKeyQuota(0.25, 500_000, 'solov', false)).toBe(125_000)
    expect(accountKeyQuota(0.25, 1, 'solov-api', false)).toBe(0.25)
    expect(accountKeyQuota(0, 1, 'solov-api', true)).toBe(0)
  })

  it('refuses an amount that cannot become a usable limit', () => {
    expect(() => accountKeyQuota(0, 1, 'solov-api', false)).toThrow('大于 0')
    expect(() => accountKeyQuota(0.0000001, 500_000, 'solov', false)).toThrow('范围')
    expect(() => accountKeyQuota(1, 0, 'solov', false)).toThrow('大于 0')
  })

  it('rounds decimal products at the exact half quota unit without nudging lower amounts up', () => {
    expect(accountKeyQuota(0.000249, 500_000, 'solov', false)).toBe(125)
    expect(accountKeyQuota(0.0002489999999999999, 500_000, 'solov', false)).toBe(124)
    expect(accountKeyQuota(1.005, 100, 'solov', false)).toBe(101)
    expect(accountKeyQuota(1e-8, 50_000_000, 'solov', false)).toBe(1)
    expect(accountKeyQuota(2, 0.25, 'solov', false)).toBe(1)
    expect(accountKeyQuota(Number.MAX_SAFE_INTEGER, 1, 'solov', false)).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('rejects unsafe operands as well as unsafe converted amounts', () => {
    for (const invalid of [NaN, Infinity, -Infinity, 0, -1, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => accountKeyQuota(invalid, 0.5, 'solov', false)).toThrow()
      expect(() => accountKeyQuota(0.5, invalid, 'solov', false)).toThrow()
    }
    expect(() => accountKeyQuota(Number.MAX_SAFE_INTEGER, 2, 'solov', false)).toThrow('范围')
    expect(() => accountKeyQuota(9.999999999999997e-9, 50_000_000, 'solov', false)).toThrow('范围')
    expect(accountKeyQuota(NaN, 0, 'solov', true)).toBe(0)
  })

  it('adds historical dollars exactly even when binary subtraction would lose precision', () => {
    expect(resolveHistoricalKeyTotal(0.1, 0.2)).toBe(0.3)
    expect(resolveHistoricalKeyTotal(1e-8, 0)).toBe(1e-8)
    expect(resolveHistoricalKeyTotal(0.1, 999_999_999_999)).toBe(999_999_999_999.1)
    expect(resolveHistoricalKeyTotal(0.9999, 999_999_999_999)).toBe(999_999_999_999.9999)
  })

  it('refuses invalid historical decimals, totals at the limit and totals that would change in JSON', () => {
    for (const invalid of [NaN, Infinity, -Infinity, -1, 1e-9, 1.000000001, 1e12]) {
      expect(resolveHistoricalKeyTotal(invalid, 0)).toBeNull()
      expect(resolveHistoricalKeyTotal(1, invalid)).toBeNull()
    }
    expect(resolveHistoricalKeyTotal(0, 5)).toBeNull()
    expect(resolveHistoricalKeyTotal(1, 999_999_999_999)).toBeNull()
    expect(resolveHistoricalKeyTotal(1e-8, 999_999_999_999)).toBeNull()
    expect(resolveHistoricalKeyTotal(0.12345678, 999_999_999_999)).toBeNull()
  })

  it('rounds whole millionths of a dollar exactly and preserves historical amounts with random inputs', () => {
    const units = fc.integer({ min: 1, max: 1_000_000_000 })
    fc.assert(fc.property(units, fc.integer({ min: 1, max: 500_000 }), (millionths, ratio) => {
      const expected = Math.floor((millionths * ratio + 500_000) / 1_000_000)
      const convert = () => accountKeyQuota(millionths / 1_000_000, ratio, 'solov', false)
      if (expected === 0) expect(convert).toThrow('范围')
      else expect(convert()).toBe(expected)
    }))
    fc.assert(fc.property(units, units, (remaining, used) => {
      expect(resolveHistoricalKeyTotal(remaining / 1e8, used / 1e8)).toBe((remaining + used) / 1e8)
    }))
  })

  it('converts a backend quota back into a display amount and reports unusable input as unknown', () => {
    expect(accountKeyAmount(125_000, 500_000)).toBe(0.25)
    expect(accountKeyAmount(0.25, 1)).toBe(0.25)
    expect(accountKeyAmount(null, 500_000)).toBeNull()
    expect(accountKeyAmount(Number.NaN, 500_000)).toBeNull()
    expect(accountKeyAmount(125_000, 0)).toBeNull()
  })

  it('reads an amount typed by the user and treats a blank field as no limit', () => {
    expect(parseManagedCliKeyLimitAmount('  12.5 ')).toBe(12.5)
    expect(parseManagedCliKeyLimitAmount('')).toBeNull()
    expect(parseManagedCliKeyLimitAmount('   ')).toBeNull()
    expect(() => parseManagedCliKeyLimitAmount('0')).toThrow('大于 0')
    expect(() => parseManagedCliKeyLimitAmount('-3')).toThrow('大于 0')
    expect(() => parseManagedCliKeyLimitAmount('abc')).toThrow('大于 0')
  })

  it('refuses a half-typed number that the field hands over as blank instead of lifting the limit', () => {
    // 数字框里打成「-」「1e」时值是空的，只有 validity.badInput 说明框里其实有字（表单 F10-b）。
    expect(() => parseManagedCliKeyLimitAmount('', true)).toThrow('请填写大于 0 的上限金额，留空表示不限额度。')
    expect(() => parseManagedCliKeyLimitAmount('  ', true)).toThrow('大于 0')
    expect(parseManagedCliKeyLimitAmount('', false)).toBeNull()
  })

  it('writes an expiry back as the server sentinel or whole seconds, and refuses an unreadable one', () => {
    expect(accountKeyExpiredTime(null)).toBe(-1)
    expect(accountKeyExpiredTime('')).toBe(-1)
    expect(accountKeyExpiredTime('2026-09-18T10:00:30.900Z')).toBe(Math.floor(Date.parse('2026-09-18T10:00:30.900Z') / 1000))
    expect(() => accountKeyExpiredTime('never')).toThrow('无法识别')
  })
})

describe('managed CLI key limits', () => {
  const keys = [
    key({ id: 3, name: 'xingmang-desktop-claude', group: 'Claude-MAX', unlimitedQuota: false, remainQuota: 2_500_000, usedQuota: 500_000 }),
    key({ id: 4, name: 'xingmang-desktop-codex', group: 'GPT', usedQuota: 1_000_000 }),
    key({ id: 9, name: 'my-own-key', group: 'GPT' }),
  ]

  it('resolves one row per tool with its used and remaining amounts', () => {
    const limits = resolveManagedCliKeyLimits(keys, 500_000, 'solov')
    expect(limits.map((limit) => limit.provider)).toEqual(['claude', 'codex', 'grok'])
    expect(limits[0]).toMatchObject({ keyName: 'xingmang-desktop-claude', unlimited: false, remaining: 5, used: 1 })
    expect(limits[1]).toMatchObject({ unlimited: true, remaining: null, used: 2 })
    expect(limits[2]).toMatchObject({ key: null, unlimited: true, remaining: null, used: null })
    expect(limits[2].group).toBe('Grok')
  })

  it('leaves the retired Gemini CLI out even when its key is still on the account', () => {
    const withGemini = [...keys, key({ id: 12, name: 'xingmang-desktop-gemini', group: 'Gemini', managedProvider: 'gemini' })]
    expect(resolveManagedCliKeyLimits(withGemini, 500_000, 'solov').map((limit) => limit.provider)).toEqual(['claude', 'codex', 'grok'])
  })

  it('uses the other backend group names and unit when that account is active', () => {
    const limits = resolveManagedCliKeyLimits(
      [key({ id: 1, name: 'xingmang-desktop-codex', group: 'Codex_pro', unlimitedQuota: false, remainQuota: 3.25, usedQuota: 1.75 })],
      1,
      'solov-api',
    )
    expect(limits[1]).toMatchObject({ group: 'Codex_pro', unlimited: false, remaining: 3.25, used: 1.75 })
    expect(limits[0].group).toBe('Claude-MAX(不限客户端)')
  })

  it('prefers the key the main process marked as in use over an older same-named key', () => {
    const keys = [
      key({ id: 11, name: 'xingmang-desktop-claude' }),
      key({ id: 30, name: 'xingmang-desktop-claude', unlimitedQuota: false, remainQuota: 5, managedProvider: 'claude' }),
      key({ id: 31, name: 'renamed-by-user', group: 'Codex_pro', managedProvider: 'codex' }),
    ]
    const limits = resolveManagedCliKeyLimits(keys, 500_000, 'solov')
    expect(limits[0].key?.id).toBe(30)
    expect(limits[0].unlimited).toBe(false)
    expect(limits[1].key?.id).toBe(31)
  })

  it('prefers the key this program provisions when a hand-made key shares its name', () => {
    const duplicates = [
      key({ id: 11, name: 'xingmang-desktop-claude', group: '另一个分组' }),
      key({ id: 12, name: 'xingmang-desktop-claude', group: 'Claude-MAX' }),
    ]
    expect(resolveManagedCliKeyLimits(duplicates, 500_000, 'solov')[0].key?.id).toBe(12)
    expect(resolveManagedCliKeyLimits(duplicates.slice(0, 1), 500_000, 'solov')[0].key?.id).toBe(11)
  })

  it('builds a limit update in each backend unit and keeps the key name, group and expiry', () => {
    const expiredAt = '2027-01-01T00:00:00.000Z'
    const [claude] = resolveManagedCliKeyLimits([key({ id: 3, name: 'xingmang-desktop-claude', expiredAt })], 500_000, 'solov')
    expect(buildManagedCliKeyLimitUpdate(claude, 20, 500_000, 'solov')).toEqual({
      id: 3,
      name: 'xingmang-desktop-claude',
      group: 'Claude-MAX',
      remainQuota: 10_000_000,
      unlimitedQuota: false,
      expiredTime: Date.parse(expiredAt) / 1000,
    })
    const other = resolveManagedCliKeyLimits([key({ id: 7, name: 'xingmang-desktop-codex', group: 'Codex_pro' })], 1, 'solov-api')[1]
    expect(buildManagedCliKeyLimitUpdate(other, 12.5, 1, 'solov-api')).toMatchObject({ id: 7, remainQuota: 12.5, unlimitedQuota: false, expiredTime: -1 })
  })

  it('clears a limit back to unlimited without asking for an amount', () => {
    const [claude] = resolveManagedCliKeyLimits([key({ id: 3, name: 'xingmang-desktop-claude', unlimitedQuota: false, remainQuota: 100 })], 500_000, 'solov')
    expect(buildManagedCliKeyLimitUpdate(claude, null, 500_000, 'solov')).toMatchObject({ remainQuota: 0, unlimitedQuota: true })
  })

  it('refuses to build an update for a tool whose key does not exist yet', () => {
    const [claude] = resolveManagedCliKeyLimits([], 500_000, 'solov')
    expect(() => buildManagedCliKeyLimitUpdate(claude, 5, 500_000, 'solov')).toThrow('尚无对应的密钥')
  })

  it('recognizes the username-group keys this program issues on the xm site', () => {
    const named = [
      key({ id: 20, name: 'yoyo-Claude-MAX', group: 'Claude-MAX', unlimitedQuota: false, remainQuota: 1_000_000 }),
      key({ id: 21, name: 'yoyo-GPT', group: 'GPT' }),
      key({ id: 22, name: 'someone-Grok', group: 'Grok' }),
    ]
    const limits = resolveManagedCliKeyLimits(named, 500_000, 'solov', 'yoyo')
    expect(limits.map((limit) => limit.key?.id ?? null)).toEqual([20, 21, null])
    expect(limits[0]).toMatchObject({ unlimited: false, remaining: 2 })
    // 没有用户名时只认以前的固定名；历史账号那套后端不这样起名。
    expect(resolveManagedCliKeyLimits(named, 500_000, 'solov').map((limit) => limit.key)).toEqual([null, null, null])
    expect(resolveManagedCliKeyLimits([key({ id: 23, name: 'yoyo-Codex_pro', group: 'Codex_pro' })], 1, 'solov-api', 'yoyo')[1].key).toBeNull()
  })

  it('prefers the older fixed-name key when both names are on the account', () => {
    const both = [
      key({ id: 40, name: 'yoyo-GPT', group: 'GPT' }),
      key({ id: 4, name: 'xingmang-desktop-codex', group: 'GPT' }),
    ]
    expect(resolveManagedCliKeyLimits(both, 500_000, 'solov', 'yoyo')[1].key?.id).toBe(4)
  })

  it('falls back to the provisioning group when the backend reports no group for the key', () => {
    const [claude] = resolveManagedCliKeyLimits([key({ id: 3, name: 'xingmang-desktop-claude', group: '' })], 1, 'solov-api')
    expect(buildManagedCliKeyLimitUpdate(claude, 1, 1, 'solov-api').group).toBe('Claude-MAX(不限客户端)')
  })
})

describe('loadManagedCliKeys', () => {
  it('pages until the list is exhausted and keeps only the managed keys', async () => {
    const pages = [
      { total: 150, keys: [key({ id: 1, name: 'other' }), key({ id: 2, name: 'xingmang-desktop-claude' }), key({ id: 4, name: 'renamed', managedProvider: 'gemini' })] },
      { total: 150, keys: [key({ id: 3, name: 'xingmang-desktop-grok', group: 'Grok' })] },
    ]
    const requested: Array<[number, number]> = []
    const found = await loadManagedCliKeys(async (page, pageSize) => {
      requested.push([page, pageSize])
      return pages[page - 1] ?? { total: 150, keys: [] }
    }, 'solov')
    expect(requested).toEqual([[1, 100], [2, 100]])
    expect(found.map((entry) => entry.id)).toEqual([2, 4, 3])
  })

  it('keeps the username-group keys when the username is known', async () => {
    const page = { total: 3, keys: [
      key({ id: 1, name: 'yoyo-GPT', group: 'GPT' }),
      key({ id: 2, name: 'yoyo-default', group: 'default' }),
      key({ id: 3, name: 'xingmang-desktop-claude' }),
    ] }
    expect((await loadManagedCliKeys(async () => page, 'solov', 'yoyo')).map((entry) => entry.id)).toEqual([1, 3])
    expect((await loadManagedCliKeys(async () => page, 'solov')).map((entry) => entry.id)).toEqual([3])
  })

  it('stops after the first page once it already covers the whole list', async () => {
    let calls = 0
    await loadManagedCliKeys(async () => {
      calls++
      return { total: 2, keys: [key({ id: 1, name: 'xingmang-desktop-claude' })] }
    }, 'solov')
    expect(calls).toBe(1)
  })

  it('stops at the safety page limit instead of paging an unbounded list', async () => {
    let calls = 0
    await loadManagedCliKeys(async () => {
      calls++
      return { total: 100_000, keys: [key({ id: calls, name: 'other' })] }
    }, 'solov')
    expect(calls).toBe(5)
  })
})

describe('isKeyQuotaExhaustedMessage', () => {
  it('recognizes a used-up per-key cap but not an empty account balance', () => {
    for (const message of [
      '模型查询失败，服务返回 401：该令牌额度已用尽 TokenStatusExhausted[sk-***]',
      'API Error: 401 该令牌额度已用尽',
      'token quota is not enough, token remain quota: $0.00',
      'The token quota has been used up',
      'API key 额度已用完',
    ]) expect(isKeyQuotaExhaustedMessage(message)).toBe(true)
    for (const message of ['用户额度不足', 'user quota is not enough', '无效的令牌', '模型查询失败，服务返回 401']) {
      expect(isKeyQuotaExhaustedMessage(message)).toBe(false)
    }
  })
})

describe('inheritedKeySettings', () => {
  const now = Date.parse('2026-09-22T00:00:00.000Z')

  it('carries the remaining cap and the expiry over to a replacement', () => {
    expect(inheritedKeySettings(key({ id: 1, name: 'a', unlimitedQuota: false, remainQuota: 2.5, expiredAt: '2027-01-01T00:00:00.000Z' }), 0.01, now))
      .toEqual({ remainQuota: 2.5, unlimitedQuota: false, expiredTime: Date.parse('2027-01-01T00:00:00.000Z') / 1000 })
    expect(inheritedKeySettings(key({ id: 1, name: 'a', expiredAt: '2027-01-01T00:00:00.000Z' }), 1, now))
      .toEqual({ remainQuota: 0, unlimitedQuota: true, expiredTime: Date.parse('2027-01-01T00:00:00.000Z') / 1000 })
  })

  it('has nothing to carry over for an unlimited key that never expires', () => {
    expect(inheritedKeySettings(key({ id: 1, name: 'a' }), 1, now)).toBeNull()
  })

  it('gives a used-up cap the smallest allowed quota instead of lifting it', () => {
    const usedUp = key({ id: 1, name: 'a', unlimitedQuota: false, remainQuota: 0 })
    expect(inheritedKeySettings(usedUp, 1, now)).toEqual({ remainQuota: 1, unlimitedQuota: false, expiredTime: -1 })
    expect(isUsedUpKeyLimit(usedUp)).toBe(true)
    expect(isUsedUpKeyLimit(key({ id: 1, name: 'a', unlimitedQuota: false, remainQuota: 3 }))).toBe(false)
    expect(isUsedUpKeyLimit(key({ id: 1, name: 'a' }))).toBe(false)
  })

  it('refuses to issue a replacement for an expired key', () => {
    expect(() => inheritedKeySettings(key({ id: 1, name: 'a', expiredAt: '2026-01-01T00:00:00.000Z' }), 1, now))
      .toThrow(inheritedKeyExpiredMessage)
  })
})

describe('findAccountKeyById', () => {
  it('pages through the key list and stops at the last page', async () => {
    const pages = [
      { total: 101, keys: Array.from({ length: 100 }, (_, index) => key({ id: index + 1, name: `k${index}` })) },
      { total: 101, keys: [key({ id: 140, name: 'target' })] },
    ]
    const listKeys = async ({ page }: { page: number }) => pages[page - 1]
    await expect(findAccountKeyById(listKeys, 140)).resolves.toMatchObject({ name: 'target' })
    await expect(findAccountKeyById(listKeys, 999)).resolves.toBeNull()
  })

  it('keeps paging past five pages until the list ends', async () => {
    const all = Array.from({ length: 750 }, (_, index) => key({ id: index + 1, name: `k${index}` }))
    const listKeys = async ({ page, pageSize }: { page: number; pageSize: number }) => (
      { total: all.length, keys: all.slice((page - 1) * pageSize, page * pageSize) }
    )
    await expect(findAccountKeyById(listKeys, 720)).resolves.toMatchObject({ name: 'k719' })
    await expect(findAccountKeyById(listKeys, 9_999)).resolves.toBeNull()
  })

  it('counts the keys it has seen, so a backend that serves smaller pages is not cut short', async () => {
    const all = Array.from({ length: 150 }, (_, index) => key({ id: index + 1, name: `k${index}` }))
    const listKeys = async ({ page }: { page: number }) => (
      { total: all.length, keys: all.slice((page - 1) * 50, page * 50) }
    )
    await expect(findAccountKeyById(listKeys, 140)).resolves.toMatchObject({ name: 'k139' })
  })

  it('throws instead of reporting "not found" when the list never ends', async () => {
    const listKeys = async ({ page }: { page: number }) => (
      { total: 1_000_000, keys: [key({ id: page * 1_000, name: `k${page}` })] }
    )
    await expect(findAccountKeyById(listKeys, 7)).rejects.toThrow(accountKeyListTooLongMessage)
  })
})

describe('searchAccountKeys', () => {
  const keys = (count: number) => Array.from({ length: count }, (_, index) => ({ id: index + 1, name: `key-${index + 1}`, group: index % 2 ? 'Codex_pro' : 'default' }))
  function lister(all: Array<{ id: number; name: string; group: string }>) {
    return async ({ page, pageSize }: { page: number; pageSize: number }) => ({ total: all.length, keys: all.slice((page - 1) * pageSize, page * pageSize) })
  }

  it('finds a key that sits beyond the first page and pages the matches', async () => {
    const all = keys(150)
    const result = await searchAccountKeys(lister(all), 'KEY-14', 1, 20)
    expect(result.total).toBe(11)
    expect(result.keys.map((key) => key.id)).toEqual([14, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149])
    const second = await searchAccountKeys(lister(all), 'codex', 2, 20)
    expect(second.total).toBe(75)
    expect(second.keys[0].id).toBe(42)
  })

  it('returns an empty page only after the whole list was read', async () => {
    const result = await searchAccountKeys(lister(keys(3)), 'nothing', 1, 20)
    expect(result).toEqual({ page: 1, pageSize: 20, total: 0, keys: [] })
  })

  it('refuses to pretend it searched everything when the list never ends', async () => {
    await expect(searchAccountKeys(async () => ({ total: 1_000_000, keys: [{ id: 1, name: 'x', group: 'g' }] }), 'y', 1, 20))
      .rejects.toThrow(accountKeySearchTooLongMessage)
  })
})
