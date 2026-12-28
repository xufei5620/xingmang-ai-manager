import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { activeProviderIds, type ActiveProviderId } from './catalog'
import type { NativeConfigSummary } from './config-files'
import { inheritedKeyExpiredMessage } from './account-key-quota'
import { blockedByNetwork, buildToolSetupPlan, describeToolSetupFailure, resolveToolKeySource, toolConnectionConfigured, type ToolInstallState } from './account-tool-setup-plan'

const base = { baseUrl: 'https://xm.solov.cc', actualBaseUrl: 'https://xm.solov.cc', matchesRelay: true, hasApiKey: true, exists: true, model: 'm', files: [] }

function config(value: Partial<NativeConfigSummary> = {}): NativeConfigSummary {
  return { ...base, configurationOwnership: 'account', ...value } as unknown as NativeConfigSummary
}

function plan(value: NativeConfigSummary, options: Partial<Parameters<typeof buildToolSetupPlan>[0]> = {}, provider: ActiveProviderId = 'claude') {
  const installs = Object.fromEntries(activeProviderIds.map((id) => [id, { installed: true, detectionFailed: false }])) as Record<ActiveProviderId, ToolInstallState>
  const configs = Object.fromEntries(activeProviderIds.map((id) => [id, value])) as Record<ActiveProviderId, NativeConfigSummary>
  return buildToolSetupPlan({ configs, installs, officialProviders: [], mode: 'restore', only: [provider], ...options })
}

const missing = config({ configurationOwnership: 'missing', hasApiKey: false, exists: false, actualBaseUrl: '', matchesRelay: false, model: '' })

describe('account tool setup plan', () => {
  it('writes a tool that was never configured', () => {
    expect(plan(missing).targets).toEqual(['claude'])
  })

  it('never configures unreadable or damaged files in the background regardless of the previous login', () => {
    fc.assert(fc.property(fc.record({
      hasApiKey: fc.boolean(), exists: fc.boolean(), matchesRelay: fc.boolean(),
      grokLoginMode: fc.constantFrom(null, 'oidc'), configurationAccountMatched: fc.boolean(),
    }), fc.constantFrom('configBroken', 'configReadFailed', 'grokModelIncomplete'), fc.boolean(), (fields, problem, official) => {
      const value = config({ ...fields, [problem]: true })
      expect(plan(value, { mode: 'login', officialProviders: official ? ['grok'] : [] }, 'grok').targets).toEqual([])
      expect(toolConnectionConfigured(value, 'grok')).toBe(false)
    }))
  })

  it('leaves a connected tool alone on restore, but rewrites it after its key changed or on login', () => {
    expect(plan(config())).toMatchObject({ targets: [], skipped: { claude: 'configured' } })
    expect(plan(config({ configurationKeyReplaced: true })).targets).toEqual(['claude'])
    expect(plan(config(), { mode: 'login' }).targets).toEqual(['claude'])
  })

  it.each([
    ['a customer key', config({ configurationOwnership: 'manual' }), 'customer-key'],
    ['an unread legacy choice', config({ configurationOwnership: 'unknown' }), 'unconfirmed'],
    ['an edited config', config({ configurationOwnership: 'changed' }), 'unconfirmed'],
    ['another service', config({ configurationOwnership: 'unknown', matchesRelay: false, actualBaseUrl: 'https://example.com' }), 'unconfirmed'],
    ['another service without a key', config({ configurationOwnership: 'unknown', hasApiKey: false, matchesRelay: false, actualBaseUrl: 'https://example.com' }), 'unconfirmed'],
    ['an existing config without a key', config({ configurationOwnership: 'unknown', hasApiKey: false, actualBaseUrl: '' }), 'official'],
  ] as const)('never writes over %s', (_name, value, reason) => {
    for (const mode of ['login', 'restore'] as const) {
      expect(plan(value, { mode })).toMatchObject({ targets: [], skipped: { claude: reason } })
    }
  })

  it('never writes over a config unless it is account-owned, absent or a proven shadowed Codex key, with random inputs', () => {
    const ownership = fc.constantFrom('account', 'manual', 'unknown', 'missing', 'changed', undefined)
    fc.assert(fc.property(fc.record({
      configurationOwnership: ownership, hasApiKey: fc.boolean(), matchesRelay: fc.boolean(), exists: fc.boolean(),
      actualBaseUrl: fc.constantFrom('', 'https://xm.solov.cc', 'https://example.com'), model: fc.constantFrom('', 'm'),
      codexDeepSeek: fc.boolean(), codexProviderShadowed: fc.boolean(), configurationAccountMatched: fc.boolean(),
      configurationKeyReplaced: fc.boolean(), codexAuthMode: fc.constantFrom(null, 'chatgpt', 'apikey'),
      configBroken: fc.boolean(), codexAuthBroken: fc.boolean(),
    }), fc.constantFrom(...activeProviderIds), fc.constantFrom('login', 'restore'), fc.boolean(), (raw, provider, mode, official) => {
      const value = config(raw as Partial<NativeConfigSummary>)
      const { targets } = plan(value, { mode: mode as 'login' | 'restore', officialProviders: official ? [provider] : [] }, provider)
      if (!targets.length) return
      expect(official).toBe(false)
      const untouched = !raw.hasApiKey && resolveToolKeySource(value, provider) === 'missing'
      const shadowed = provider === 'codex' && raw.codexProviderShadowed && raw.configurationAccountMatched && raw.configurationOwnership === 'unknown'
      expect(raw.configurationOwnership === 'account' || untouched || shadowed).toBe(true)
    }))
  })

  it('does not call a broken or half-switched config connected', () => {
    expect(toolConnectionConfigured(config({ configBroken: true }), 'claude')).toBe(false)
    expect(toolConnectionConfigured(config({ codexProviderShadowed: true }), 'codex')).toBe(false)
    expect(toolConnectionConfigured(config({ codexAuthMode: 'chatgpt' } as Partial<NativeConfigSummary>), 'codex')).toBe(false)
    expect(toolConnectionConfigured(config({ model: '' }), 'claude')).toBe(false)
    expect(toolConnectionConfigured(config({ configurationOwnership: 'manual' }), 'claude')).toBe(true)
  })
})

describe('account tool setup reasons', () => {
  it('asks for confirmation only when the key expired', () => {
    expect(describeToolSetupFailure(inheritedKeyExpiredMessage, 'claude').action).toBe('confirm-key')
    expect(describeToolSetupFailure('写入失败', 'claude').action).toBe('retry')
  })

  it('keeps paths, codes, addresses and keys out of customer text', () => {
    for (const message of [
      'EACCES: permission denied, open C:\\Users\\someone\\.claude\\settings.json', '写入 /Users/someone/.codex 失败',
      'Request failed with status 500', '请求失败 sk-abcdefghijklmnopqrstuvwxyz123456', '请求 https://example.com 失败',
      '账号 API Key 数量超过安全分页上限',
    ]) expect(describeToolSetupFailure(message, 'claude').reason).toMatch(/^[^A-Za-z\\/\d]+$/)
    expect(describeToolSetupFailure('Claude Code 还开着，请关闭后重试', 'claude').reason).toBe('Claude Code 还开着，请关闭后重试')
  })

  it('waits for the network only when nothing else went wrong', () => {
    expect(blockedByNetwork(['net::ERR_INTERNET_DISCONNECTED'])).toBe(true)
    expect(blockedByNetwork(['net::ERR_INTERNET_DISCONNECTED', '分组不存在、不可用或名称重复'])).toBe(false)
    expect(blockedByNetwork([])).toBe(false)
  })
})
