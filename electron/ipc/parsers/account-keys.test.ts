import { describe, expect, it } from 'vitest'
import {
  parseAccountKeyCliConfigurationInput,
  parseAccountKeyCreateInput,
  parseAccountRevokeKeyId,
  parseManagedCliConfigurationInput,
} from './account-keys'

describe('parseAccountRevokeKeyId', () => {
  it('accepts a positive safe integer', () => {
    expect(parseAccountRevokeKeyId(42)).toBe(42)
  })

  it('rejects anything that could change the request path', () => {
    for (const id of ['42', '../42', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, null]) {
      expect(() => parseAccountRevokeKeyId(id)).toThrow('密钥 ID 格式错误')
    }
  })
})

describe('parseAccountKeyCliConfigurationInput', () => {
  it('accepts an active tool, a key id and a save mode', () => {
    expect(parseAccountKeyCliConfigurationInput({ provider: 'claude', keyId: 7, model: ' claude-opus ', mode: 'reset' }))
      .toEqual({ provider: 'claude', keyId: 7, model: 'claude-opus', mode: 'reset' })
  })

  it('rejects a retired tool, a string key id and an unknown mode', () => {
    expect(() => parseAccountKeyCliConfigurationInput({ provider: 'gemini', keyId: 7, model: 'm', mode: 'merge' })).toThrow('未知的 CLI 类型')
    expect(() => parseAccountKeyCliConfigurationInput({ provider: 'codex', keyId: '7', model: 'm', mode: 'merge' })).toThrow('密钥 ID 格式错误')
    expect(() => parseAccountKeyCliConfigurationInput({ provider: 'codex', keyId: 7, model: 'm', mode: 'replace' })).toThrow('未知的配置写入模式')
    expect(() => parseAccountKeyCliConfigurationInput(null)).toThrow('账号密钥配置信息格式错误')
  })
})

describe('parseAccountKeyCreateInput', () => {
  const valid = { name: 'yoyo-default', group: 'default', remainQuota: 0, unlimitedQuota: true, expiredTime: -1 }

  it('accepts the never-expires marker and rejects other non-positive expiry times', () => {
    expect(parseAccountKeyCreateInput(valid)).toEqual(valid)
    for (const expiredTime of [0, -2, 1.5, '1700000000']) {
      expect(() => parseAccountKeyCreateInput({ ...valid, expiredTime })).toThrow('过期时间格式错误')
    }
  })

  const tooLong = '密钥名称过长，中文最多 16 个字，英文和数字最多 50 个。'

  it('applies the xm site name limit unless the key is for the legacy account site', () => {
    const name = 'n'.repeat(51)
    expect(parseAccountKeyCreateInput({ ...valid, name: 'n'.repeat(50) }).name).toBe('n'.repeat(50))
    expect(() => parseAccountKeyCreateInput({ ...valid, name })).toThrow(tooLong)
    expect(parseAccountKeyCreateInput({ ...valid, name }, true).name).toBe(name)
    // The legacy account site keeps its own limit and its own wording.
    expect(() => parseAccountKeyCreateInput({ ...valid, name: 'n'.repeat(101) }, true)).toThrow('密钥名称格式错误')
  })

  it('counts the xm site name limit in UTF-8 bytes, so 16 Chinese characters fit and 17 do not', () => {
    expect(parseAccountKeyCreateInput({ ...valid, name: '星'.repeat(16) }).name).toBe('星'.repeat(16))
    expect(parseAccountKeyCreateInput({ ...valid, name: `${'星'.repeat(16)}ab` }).name).toBe(`${'星'.repeat(16)}ab`)
    expect(() => parseAccountKeyCreateInput({ ...valid, name: '星'.repeat(17) })).toThrow(tooLong)
    expect(() => parseAccountKeyCreateInput({ ...valid, name: `${'x'.repeat(47)}😀` })).toThrow(tooLong)
    expect(() => parseAccountKeyCreateInput({ ...valid, name: `${'星'.repeat(17)}\0` })).toThrow(tooLong)
    // Surrounding spaces are trimmed before sending, so they do not count.
    expect(parseAccountKeyCreateInput({ ...valid, name: ` ${'星'.repeat(16)} ` }).name).toBe('星'.repeat(16))
    // The legacy account site keeps its own limit.
    expect(parseAccountKeyCreateInput({ ...valid, name: '星'.repeat(17) }, true).name).toBe('星'.repeat(17))
  })

  it('keeps the generic wording for every malformed name that is not too long, and accepts exactly what it did before', () => {
    for (const name of [undefined, null, 42, '', '   ', 'a\0b', ' '.repeat(60)]) {
      expect(() => parseAccountKeyCreateInput({ ...valid, name })).toThrow('密钥名称格式错误')
    }
    // Padding is trimmed before the byte count, but the raw-length cap still
    // applies afterwards, so a padded name that fits once trimmed is rejected
    // exactly as before -- only the too-long wording changed, not the limit.
    expect(() => parseAccountKeyCreateInput({ ...valid, name: ` ${'n'.repeat(50)} ` })).toThrow('密钥名称格式错误')
  })

  it('allows a fractional quota only for the legacy account site, and never a zero limit there', () => {
    expect(() => parseAccountKeyCreateInput({ ...valid, unlimitedQuota: false, remainQuota: 1.5 })).toThrow('额度格式错误')
    expect(parseAccountKeyCreateInput({ ...valid, unlimitedQuota: false, remainQuota: 1.5 }, true).remainQuota).toBe(1.5)
    expect(() => parseAccountKeyCreateInput({ ...valid, unlimitedQuota: false, remainQuota: 0 }, true)).toThrow('额度格式错误')
  })
})

describe('parseManagedCliConfigurationInput', () => {
  it('skips a retired tool left in renderer state and keeps the rest', () => {
    expect(parseManagedCliConfigurationInput({ providers: ['codex'], preferredModels: { gemini: 'gemini-pro', codex: 'gpt-6-astra' } }))
      .toEqual({ providers: ['codex'], preferredModels: { codex: 'gpt-6-astra' } })
  })

  it('rejects keeping a key for a tool outside this configuration, and keeping keys on an explicit rewrite', () => {
    expect(() => parseManagedCliConfigurationInput({ providers: ['codex'], keepKeys: ['claude'] }))
      .toThrow('沿用现有密钥的工具不在这次的配置目标里')
    expect(() => parseManagedCliConfigurationInput({ providers: ['codex'], intent: 'explicit', keepKeys: ['codex'] }))
      .toThrow('CLI 配置意图无效')
  })

  // 首页「立即修复」交 repair（0.2.24 深查 X-1）；别的照旧报错。
  it('accepts the repair mode next to merge and reset', () => {
    for (const mode of ['merge', 'reset', 'repair'] as const) {
      expect(parseManagedCliConfigurationInput({ providers: ['codex'], mode })).toEqual({ providers: ['codex'], preferredModels: {}, mode })
    }
    expect(() => parseManagedCliConfigurationInput({ providers: ['codex'], mode: 'erase-all' })).toThrow('未知的配置写入模式')
  })

  it('rejects duplicate targets and an explicit rewrite of several tools at once', () => {
    expect(() => parseManagedCliConfigurationInput({ providers: ['codex', 'codex'] })).toThrow('CLI 配置目标不能重复')
    expect(() => parseManagedCliConfigurationInput({ providers: ['codex', 'claude'], intent: 'explicit' }))
      .toThrow('请逐个确认需要替换的工具配置')
  })
})

it('limits subscription checks to a valid account, automatic merge and a bounded group filter', () => {
  const input = { providers: ['claude'], subscriptionCheck: { kind: 'activate', userId: 17, group: 'Claude 包月' } }
  expect(parseManagedCliConfigurationInput(input)).toMatchObject(input)
  for (const extra of [{ intent: 'explicit' }, { mode: 'reset' }, { mode: 'repair' }, { keepKeys: ['claude'] },
    ...[{ userId: -1 }, { userId: '17' }, { kind: 'restore' }, { kind: 'other' }, { group: 'x'.repeat(129) }, { group: 'a\nb' }]
      .map(change => ({ subscriptionCheck: { ...input.subscriptionCheck, ...change } }))]) {
    expect(() => parseManagedCliConfigurationInput({ ...input, ...extra })).toThrow('订阅核对参数无效')
  }
})
