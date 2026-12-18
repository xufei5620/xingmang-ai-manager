import { describe, expect, it, vi } from 'vitest'
import {
  accountSwitchNeedsAttention,
  accountSwitchRestartHint,
  accountSyncCandidates,
  confirmSwitchedAccountKey,
  preserveAccountSwitchResult,
  previousAccountSwitchResult,
  readAccountSyncContext,
  switchAccountWithOptionalSync,
  type AccountSwitchBridge,
  type AccountSyncContext,
} from './account-switch-sync'
import {
  readManualSourceMarker,
  writeManualSourceMarker,
  type SourceMarkerStorage,
} from './features/tools/source-marker'
import { relayProviderBaseUrls } from '../../electron/relay-sites'
import { inheritedKeyExpiredMessage } from '../../electron/account-key-quota'
import type { AccountSiteId } from './account-context'

function memoryStorage(): SourceMarkerStorage {
  const values = new Map<string, string>()
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value) },
    removeItem: (key) => { values.delete(key) },
  }
}

function setup() {
  const config = {
    baseUrl: 'https://xm.solov.cc/v1',
    hasApiKey: true,
    matchesRelay: true,
    model: 'original-model',
  }
  const context: AccountSyncContext = {
    configs: {
      claude: { ...config },
      codex: { ...config, codexAuthMode: 'chatgpt' },
      // Gemini CLI 已下线：主进程回来的数据里还带着它（装着、还是星芒密钥），界面不能列它、写它。
      gemini: { ...config },
      grok: { ...config },
    },
    clis: {
      claude: { installed: true },
      codex: { installed: true },
      gemini: { installed: true },
      grok: { installed: true },
    },
    officialProviders: [],
    origin: 'https://xm.solov.cc',
  }
  const fresh = structuredClone(context)
  const calls: string[] = []
  const session = {
    authenticated: true,
    account: {
      userId: 8,
      username: 'target',
      group: 'default',
      quota: 100,
      usedQuota: 0,
      role: 1,
    },
  }
  const api = {
    switchSavedAccount: vi.fn<AccountSwitchBridge['switchSavedAccount']>(
      async () => {
        calls.push('switch')
        return session
      },
    ),
    getAccountSession: vi.fn<AccountSwitchBridge['getAccountSession']>(
      async () => session,
    ),
    getConfig: vi.fn(async () => {
      calls.push('config')
      return { providers: fresh.configs }
    }),
    scanSystem: vi.fn(async (_refresh?: boolean) => {
      calls.push('scan')
      return { clis: fresh.clis, desktopApps: fresh.desktopApps }
    }),
    getSettings: vi.fn(async () => ({
      officialProviders: [...fresh.officialProviders],
      relaySiteId: 'solov',
    })),
    configureManagedCliKeys: vi.fn<
      AccountSwitchBridge['configureManagedCliKeys']
    >(async (input) => {
      calls.push('configure')
      return { configured: input.providers, failed: [] }
    }),
  } satisfies AccountSwitchBridge
  return {
    api,
    context,
    fresh,
    calls,
    target: { id: 'saved-8', userId: 8, origin: context.origin },
  }
}

describe('saved account explicit CLI key sync', () => {
  for (const configurationOwnership of ['changed', 'unknown'] as const) it(`keeps ${configurationOwnership} keys selectable but unconfirmed until matched`, () => {
    const h = setup()
    const config = h.context.configs.claude
    config.configurationOwnership = configurationOwnership
    config.configurationAccountMatched = false
    const candidate = () => accountSyncCandidates(h.context).find((item) => item.provider === 'claude')
    expect(candidate()).toMatchObject({ eligible: true, reason: '密钥待确认' })
    config.configurationAccountMatched = true
    expect(candidate()).toMatchObject({ eligible: true, reason: '当前账号' })
  })
  it('confirms one switched tool at a time and does not retain confirmation data in switch history', async () => {
    const h = setup()
    for (const provider of ['claude', 'grok'] as const)
      h.api.configureManagedCliKeys.mockResolvedValueOnce({ configured: [], failed: [{ provider, message: inheritedKeyExpiredMessage }] })
    const result = await switchAccountWithOptionalSync(h.api, h.target, ['claude', 'grok'], h.context, h.context.origin)
    expect(result.expiryConfirmations?.map((entry) => entry.provider)).toEqual(['claude', 'grok'])
    const updated = await confirmSwitchedAccountKey(h.api, result, 'claude', () => true)
    expect(updated.configured).toEqual(['claude'])
    expect(updated.expiryConfirmations?.map((entry) => entry.provider)).toEqual(['grok'])
    expect(h.api.configureManagedCliKeys).toHaveBeenLastCalledWith({
      providers: ['claude'], preferredModels: { claude: 'original-model' }, intent: 'explicit', confirmExpiredReplacement: true,
    })
    preserveAccountSwitchResult(updated)
    expect(previousAccountSwitchResult(h.target.origin, 8)?.expiryConfirmations).toBeUndefined()
  })
  for (const change of ['account', 'site', 'config', 'official', 'installation', 'session', 'provider'] as const) it(`rejects a stale switch key confirmation after a change of ${change}`, async () => {
    const h = setup()
    h.api.configureManagedCliKeys.mockResolvedValueOnce({ configured: [], failed: [{ provider: 'claude', message: inheritedKeyExpiredMessage }] })
    const result = await switchAccountWithOptionalSync(h.api, h.target, ['claude'], h.context, h.context.origin)
    const session = await h.api.getAccountSession()
    if (change === 'account') h.api.getAccountSession.mockResolvedValue({ ...session, account: { ...session.account!, userId: 9 } })
    if (change === 'site') h.api.getAccountSession.mockResolvedValue({ ...session, siteId: 'solov-api' })
    if (change === 'config') h.fresh.configs.claude.updatedAt = '2026-12-17'
    if (change === 'official') h.fresh.officialProviders = ['claude']
    if (change === 'installation') h.fresh.clis.claude = { installed: false }
    await expect(confirmSwitchedAccountKey(h.api, result, change === 'provider' ? 'grok' : 'claude', () => change !== 'session')).rejects.toThrow()
    expect(h.api.configureManagedCliKeys).toHaveBeenCalledTimes(1)
  })
  for (const change of ['none', 'key', 'auth', 'timestamp'] as const) it(`preserves explicit cross-platform sync only for unchanged relay config (${change})`, async () => {
    const h = setup()
    const oldConfig = { ...h.context.configs.claude, baseUrl: 'https://xm.solov.cc', actualBaseUrl: 'https://xm.solov.cc', apiKeyPreview: 'sk-ab••••1234', updatedAt: '2026-09-09T00:00:00Z' }
    h.context.configs.claude = oldConfig
    h.fresh.configs.claude = { ...oldConfig, baseUrl: 'https://api.solov.cc', matchesRelay: false,
      ...(change === 'key' ? { apiKeyPreview: 'sk-cd••••5678' } : {}),
      ...(change === 'auth' ? { codexAuthMode: 'chatgpt' as const } : {}),
      ...(change === 'timestamp' ? { updatedAt: '2026-09-09T00:01:00Z' } : {}) }
    const active = { authenticated: true, siteId: 'solov-api' as const, account: { userId: 8 } as Awaited<ReturnType<AccountSwitchBridge['getAccountSession']>>['account'] }
    h.api.switchSavedAccount.mockResolvedValue(active)
    h.api.getAccountSession.mockResolvedValue(active)
    const result = await switchAccountWithOptionalSync(h.api, { ...h.target, origin: 'https://api.solov.cc' }, ['claude'], h.context, h.context.origin)
    expect(result.configured).toEqual(change === 'none' ? ['claude'] : [])
    expect(h.api.configureManagedCliKeys).toHaveBeenCalledTimes(change === 'none' ? 1 : 0)
    if (change === 'none') expect(h.api.configureManagedCliKeys).toHaveBeenCalledWith({
      providers: ['claude'], preferredModels: { claude: 'original-model' }, intent: 'explicit',
    })
  })
  describe('across platforms with relay routes', () => {
    type Addresses = Record<'claude' | 'codex', string>
    const siteOrigins: Record<AccountSiteId, string> = { solov: 'https://xm.solov.cc', 'solov-api': 'https://api.solov.cc' }
    function routeUrls(site: AccountSiteId, route: 'primary' | 'direct'): Addresses {
      const urls = relayProviderBaseUrls(site, route)
      return { claude: urls.claude, codex: urls.codex }
    }
    // before = 切换前主进程按上一个账号生效线路报的地址，actual = 工具配置里实际写着的，
    // after = 切过去以后主进程按新账号生效线路报的地址。
    async function switchAcross(from: AccountSiteId, to: AccountSiteId, addresses: { before: Addresses; actual: Addresses; after: Addresses; desktopOnly?: boolean }) {
      const h = setup()
      h.context.origin = siteOrigins[from]
      if (addresses.desktopOnly) for (const state of [h.context, h.fresh]) {
        state.clis.codex = { installed: false }
        state.desktopApps = { codex: { installed: true } }
      }
      for (const provider of ['claude', 'codex'] as const) {
        h.context.configs[provider] = { ...h.context.configs[provider], codexAuthMode: provider === 'codex' ? 'apikey' : undefined,
          baseUrl: addresses.before[provider], actualBaseUrl: addresses.actual[provider], apiKeyPreview: 'sk-ab••••1234', updatedAt: '2026-09-09T00:00:00Z' }
        h.fresh.configs[provider] = { ...h.context.configs[provider], baseUrl: addresses.after[provider], matchesRelay: false, configurationOwnership: 'unknown' }
      }
      const active = { authenticated: true, ...(to === 'solov-api' ? { siteId: 'solov-api' as const } : {}),
        account: { userId: 8 } as Awaited<ReturnType<AccountSwitchBridge['getAccountSession']>>['account'] }
      h.api.switchSavedAccount.mockResolvedValue(active)
      h.api.getAccountSession.mockResolvedValue(active)
      const result = await switchAccountWithOptionalSync(h.api, { ...h.target, origin: siteOrigins[to] }, ['claude', 'codex'], h.context, h.context.origin, memoryStorage())
      return { h, result }
    }

    it('rewrites selected tools from an xm account on the backup route to a historical account', async () => {
      const direct = routeUrls('solov', 'direct')
      const { h, result } = await switchAcross('solov', 'solov-api', { before: direct, actual: direct, after: routeUrls('solov-api', 'primary') })
      expect(result.configured).toEqual(['claude', 'codex'])
      expect(result.skipped).toEqual([])
      expect(h.api.configureManagedCliKeys.mock.calls).toEqual([
        [{ providers: ['claude'], preferredModels: { claude: 'original-model' }, intent: 'explicit' }],
        [{ providers: ['codex'], preferredModels: { codex: 'original-model' }, intent: 'explicit' }],
      ])
    })

    it('rewrites selected tools from a historical account to an xm account on the backup route', async () => {
      const historical = routeUrls('solov-api', 'primary')
      const { result } = await switchAcross('solov-api', 'solov', { before: historical, actual: historical, after: routeUrls('solov', 'direct') })
      expect(result.configured).toEqual(['claude', 'codex'])
      expect(result.skipped).toEqual([])
    })

    it('recognises an unchanged previous relay for a desktop-only Codex install after switching sites', async () => {
      const direct = routeUrls('solov', 'direct')
      const { result } = await switchAcross('solov', 'solov-api', {
        before: direct, actual: direct, after: routeUrls('solov-api', 'primary'), desktopOnly: true,
      })
      expect(result.configured).toEqual(['claude', 'codex'])
      expect(result.skipped).toEqual([])
    })

    it('accepts the previous xm account tools still on another of its registered routes', async () => {
      // 换线路那次工具还开着、没迁过去的，以及按别名写着的，都还是星芒账号这个站的地址。
      const { result } = await switchAcross('solov', 'solov-api', {
        before: routeUrls('solov', 'direct'),
        actual: { claude: routeUrls('solov', 'primary').claude, codex: 'https://38.147.105.28:8443/v1' },
        after: routeUrls('solov-api', 'primary'),
      })
      expect(result.configured).toEqual(['claude', 'codex'])
    })

    it('keeps tools whose address is not a registered route of the previous account', async () => {
      const { h, result } = await switchAcross('solov', 'solov-api', {
        before: routeUrls('solov', 'direct'),
        actual: { claude: 'https://38.147.105.28', codex: routeUrls('solov-api', 'primary').codex },
        after: routeUrls('solov-api', 'primary'),
      })
      expect(result.configured).toEqual([])
      expect(result.skipped).toEqual([
        { provider: 'claude', message: '正在使用其他来源的配置，保持原配置' },
        { provider: 'codex', message: '正在使用其他来源的配置，保持原配置' },
      ])
      expect(h.api.configureManagedCliKeys).not.toHaveBeenCalled()
    })

    it('keeps tools while the new account still reports a route of the previous one', async () => {
      const direct = routeUrls('solov', 'direct')
      const { h, result } = await switchAcross('solov', 'solov-api', { before: direct, actual: direct, after: routeUrls('solov', 'primary') })
      expect(result.configured).toEqual([])
      expect(result.skipped.map((entry) => entry.provider)).toEqual(['claude', 'codex'])
      expect(h.api.configureManagedCliKeys).not.toHaveBeenCalled()
    })
  })
  it('defaults to no CLI writes and rejects another account origin before switching', async () => {
    const h = setup()
    const result = await switchAccountWithOptionalSync(
      h.api,
      h.target,
      [],
      null,
      h.context.origin,
    )
    expect(result.configured).toEqual([])
    expect(h.api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(h.api.getConfig).not.toHaveBeenCalled()
    expect(h.api.scanSystem).not.toHaveBeenCalled()
    await expect(
      switchAccountWithOptionalSync(
        h.api,
        { ...h.target, origin: 'https://other.invalid' },
        [],
        null,
        h.context.origin,
      ),
    ).rejects.toThrow('账号记录暂时无法使用')
    expect(h.api.switchSavedAccount).toHaveBeenCalledTimes(1)
  })
  it('offers only installed, detected, relay-key tools and excludes native official auth modes', () => {
    const h = setup()
    const eligible = () => accountSyncCandidates(h.context)
      .filter((item) => item.eligible)
      .map((item) => item.provider)
    expect(eligible()).toEqual(['claude', 'grok'])
    h.context.clis.grok.installed = false
    expect(eligible()).toEqual(['claude'])
    h.context.clis.grok.installed = true
    h.context.officialProviders = ['grok']
    h.context.clis.claude.detectionFailed = true
    expect(accountSyncCandidates(h.context).some((item) => item.eligible)).toBe(
      false,
    )
  })
  it('offers the shared Codex config once for a desktop-only install and rechecks it before writing', async () => {
    const h = setup()
    h.fresh.clis.codex = { installed: false, detectionFailed: true }
    h.fresh.configs.codex.codexAuthMode = 'apikey'
    const desktop = { installed: true, detectionFailed: false }
    const api = { ...h.api, scanSystem: async () => ({ clis: h.fresh.clis, desktopApps: { codex: { ...desktop } } }) }
    const context = await readAccountSyncContext(api)
    const candidates = accountSyncCandidates(context).filter((candidate) => candidate.provider === 'codex')
    expect(candidates).toMatchObject([{ name: 'Codex 桌面端', eligible: true, reason: '当前账号' }])
    const result = await switchAccountWithOptionalSync(api, h.target, ['codex'], context, context.origin)
    expect(result.configured).toEqual(['codex'])
    expect(h.api.configureManagedCliKeys).toHaveBeenCalledTimes(1)
    expect(h.api.configureManagedCliKeys).toHaveBeenCalledWith({
      providers: ['codex'], preferredModels: { codex: 'original-model' }, intent: 'explicit',
    })
    desktop.installed = false
    const skipped = await switchAccountWithOptionalSync(api, h.target, ['codex'], context, context.origin)
    expect(skipped.skipped).toEqual([{ provider: 'codex', message: '尚未完成检测，保持原配置' }])
    expect(h.api.configureManagedCliKeys).toHaveBeenCalledTimes(1)
  })
  it('keeps official Codex auth out of the switch even with the desktop installed', async () => {
    const h = setup()
    h.fresh.clis.codex.installed = false
    const context = await readAccountSyncContext({ ...h.api, scanSystem: async () => ({ clis: h.fresh.clis, desktopApps: { codex: { installed: true } } }) })
    expect(accountSyncCandidates(context)).toContainEqual(expect.objectContaining({ provider: 'codex', eligible: false, reason: '官方账号' }))
  })
  // Gemini CLI 下线（yoyo 2026-10-14）：它的配置里就算还是星芒密钥，切换账号时也不列、不写。
  it('never offers or rewrites the retired Gemini CLI', async () => {
    const h = setup()
    expect(accountSyncCandidates(h.context).map((item) => item.provider)).toEqual(['claude', 'codex', 'grok'])
    const result = await switchAccountWithOptionalSync(h.api, h.target, ['gemini'], h.context, h.context.origin)
    expect(result.configured).toEqual([])
    expect(result.skipped).toEqual([{ provider: 'gemini', message: '未满足同步条件，保持原配置' }])
    expect(h.api.configureManagedCliKeys).not.toHaveBeenCalled()
  })
  it('shows a manual relay key and keeps explicit account switching available', () => {
    const h = setup()
    const storage = memoryStorage()
    writeManualSourceMarker(
      storage,
      h.context.configs.claude.baseUrl,
      'claude',
      true,
    )
    expect(accountSyncCandidates(h.context, storage)).toContainEqual(
      expect.objectContaining({
        provider: 'claude',
        eligible: true,
        reason: '自己的密钥',
      }),
    )
  })
  it('uses durable manual ownership when the renderer marker is absent', () => {
    const h = setup()
    h.context.configs.claude.configurationOwnership = 'manual'
    expect(accountSyncCandidates(h.context, null)).toContainEqual(expect.objectContaining({
      provider: 'claude', eligible: true, reason: '自己的密钥',
    }))
    h.context.configs.claude.matchesRelay = false
    expect(accountSyncCandidates(h.context, null)).toContainEqual(expect.objectContaining({
      provider: 'claude', eligible: false, reason: '正在使用其他来源的配置',
    }))
  })
  it('does not inspect or write CLI configs after switching fails', async () => {
    const h = setup()
    h.api.switchSavedAccount.mockRejectedValueOnce(new Error('登录已过期'))
    await expect(
      switchAccountWithOptionalSync(
        h.api,
        h.target,
        ['claude'],
        h.context,
        h.context.origin,
      ),
    ).rejects.toThrow('登录已过期')
    expect(h.api.getConfig).not.toHaveBeenCalled()
    expect(h.api.configureManagedCliKeys).not.toHaveBeenCalled()
  })
  it('rechecks actual state after switching and passes only still-eligible selected tools with fresh models', async () => {
    const h = setup()
    h.fresh.configs.grok.matchesRelay = false
    h.fresh.configs.claude.model = 'fresh-model'
    const result = await switchAccountWithOptionalSync(
      h.api,
      h.target,
      ['claude', 'grok', 'codex'],
      h.context,
      h.context.origin,
    )
    expect(h.calls[0]).toBe('switch')
    expect(h.api.scanSystem).toHaveBeenCalledWith(true)
    expect(h.api.configureManagedCliKeys).toHaveBeenCalledWith({
      providers: ['claude'],
      preferredModels: { claude: 'fresh-model' },
      intent: 'explicit',
    })
    expect(result.configured).toEqual(['claude'])
    expect(result.skipped.map((entry) => entry.provider)).toEqual([
      'codex',
      'grok',
    ])
  })
  it('syncs selected tools individually with explicit consent after the old account ownership becomes unknown', async () => {
    const h = setup()
    h.context.configs.claude.configurationOwnership = 'account'
    h.context.configs.grok.configurationOwnership = 'account'
    h.fresh.configs.claude.configurationOwnership = 'unknown'
    h.fresh.configs.grok.configurationOwnership = 'unknown'
    h.fresh.configs.grok.model = 'grok-model'
    const result = await switchAccountWithOptionalSync(h.api, h.target, ['claude', 'grok', 'claude'], h.context, h.context.origin)
    expect(result.configured).toEqual(['claude', 'grok'])
    expect(h.api.configureManagedCliKeys.mock.calls).toEqual([
      [{ providers: ['claude'], preferredModels: { claude: 'original-model' }, intent: 'explicit' }],
      [{ providers: ['grok'], preferredModels: { grok: 'grok-model' }, intent: 'explicit' }],
    ])
    expect(h.api.getAccountSession).toHaveBeenCalledTimes(4)
  })
  it('retains partial failures after the account has switched and can restore their report', async () => {
    const h = setup()
    const storage = memoryStorage()
    for (const provider of ['claude', 'grok'] as const) {
      writeManualSourceMarker(
        storage,
        h.context.configs[provider].baseUrl,
        provider,
        true,
      )
    }
    writeManualSourceMarker(
      storage,
      'https://other.example/v1',
      'claude',
      true,
    )
    h.api.configureManagedCliKeys.mockResolvedValueOnce({
      configured: ['claude'],
      failed: [],
    }).mockResolvedValueOnce({
      configured: [],
      failed: [{ provider: 'grok', message: '配置文件正在使用' }],
    })
    const result = await switchAccountWithOptionalSync(
      h.api,
      h.target,
      ['claude', 'grok'],
      h.context,
      h.context.origin,
      storage,
    )
    expect(result.configured).toEqual(['claude'])
    expect(result.failed).toEqual([
      { provider: 'grok', message: '配置文件正在使用' },
    ])
    expect(
      readManualSourceMarker(
        storage,
        h.context.configs.claude.baseUrl,
        'claude',
      ),
    ).toBe(false)
    expect(
      readManualSourceMarker(
        storage,
        h.context.configs.grok.baseUrl,
        'grok',
      ),
    ).toBe(true)
    expect(
      readManualSourceMarker(
        storage,
        'https://other.example/v1',
        'claude',
      ),
    ).toBe(true)
    preserveAccountSwitchResult(result)
    expect(previousAccountSwitchResult(h.target.origin, 8)).toEqual(result)
    expect(previousAccountSwitchResult('https://other.invalid', 8)).toBeNull()
  })
  it('continues remaining selected tools when one explicit request fails', async () => {
    const h = setup()
    h.api.configureManagedCliKeys.mockRejectedValueOnce(new Error('配置文件正在使用'))
    const result = await switchAccountWithOptionalSync(h.api, h.target, ['claude', 'grok'], h.context, h.context.origin)
    expect(result.configured).toEqual(['grok'])
    expect(result.failed).toEqual([{ provider: 'claude', message: '配置文件正在使用' }])
    expect(h.api.configureManagedCliKeys).toHaveBeenCalledTimes(2)
  })
  it.each(['another-user', 'another-origin', 'signed-out'] as const)('keeps partial success and stops before the next tool for %s', async (change) => {
    const h = setup()
    h.api.configureManagedCliKeys.mockImplementationOnce(async (input) => {
      const account = { userId: change === 'another-user' ? 9 : 8 } as Awaited<ReturnType<AccountSwitchBridge['getAccountSession']>>['account']
      h.api.getAccountSession.mockResolvedValue(change === 'signed-out'
        ? { authenticated: false, account: null }
        : { authenticated: true, account, siteId: change === 'another-origin' ? 'solov-api' : 'solov' })
      return { configured: input.providers, failed: [] }
    })
    const result = await switchAccountWithOptionalSync(h.api, h.target, ['claude', 'grok'], h.context, h.context.origin)
    expect(result.configured).toEqual(['claude'])
    expect(result.failed).toEqual([{ provider: 'grok', message: '账号状态已变化，已停止同步工具密钥。' }])
    expect(h.api.configureManagedCliKeys).toHaveBeenCalledTimes(1)
  })
  it('retains earlier failures when a later account change interrupts the remaining tools', async () => {
    const h = setup()
    h.context.configs.codex.codexAuthMode = 'apikey'
    h.fresh.configs.codex.codexAuthMode = 'apikey'
    h.api.configureManagedCliKeys.mockRejectedValueOnce(new Error('第一个配置失败'))
      .mockImplementationOnce(async (input) => {
        h.api.getAccountSession.mockResolvedValue({ authenticated: false, account: null })
        return { configured: input.providers, failed: [] }
      })
    const result = await switchAccountWithOptionalSync(h.api, h.target, ['claude', 'grok', 'codex'], h.context, h.context.origin)
    expect(result.configured).toEqual(['grok'])
    expect(result.failed).toEqual([
      { provider: 'claude', message: '第一个配置失败' },
      { provider: 'codex', message: '账号状态已变化，已停止同步工具密钥。' },
    ])
    expect(h.api.configureManagedCliKeys).toHaveBeenCalledTimes(2)
  })
  it('stops writes if another account becomes active during revalidation', async () => {
    const h = setup()
    h.api.getAccountSession.mockResolvedValueOnce({
      authenticated: false,
      account: null,
    })
    const result = await switchAccountWithOptionalSync(
      h.api,
      h.target,
      ['claude'],
      h.context,
      h.context.origin,
    )
    expect(h.api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(result.failed).toEqual([
      {
        provider: 'claude',
        message: '账号状态已变化，已停止同步工具密钥。',
      },
    ])
  })
  it('stops writes if the same user id becomes active in the other platform after reading tool state', async () => {
    const h = setup()
    const account = { userId: 8 } as Awaited<ReturnType<AccountSwitchBridge['getAccountSession']>>['account']
    h.api.getAccountSession.mockResolvedValueOnce({ authenticated: true, account, siteId: 'solov' })
      .mockResolvedValueOnce({ authenticated: true, account, siteId: 'solov-api' })
    const result = await switchAccountWithOptionalSync(h.api, h.target, ['claude'], h.context, h.context.origin)
    expect(h.api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(result.failed[0].message).toBe('账号状态已变化，已停止同步工具密钥。')
  })
})

describe('saved account switch restart hint', () => {
  function running(overrides: Partial<Awaited<ReturnType<NonNullable<AccountSwitchBridge['inspectRunningTools']>>>> = {}) {
    return { running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: true, ...overrides }
  }

  it('asks only about the tools that just got the new key, after writing them', async () => {
    const h = setup()
    const inspectRunningTools = vi.fn(async (_providers: Parameters<NonNullable<AccountSwitchBridge['inspectRunningTools']>>[0]) => {
      h.calls.push('inspect')
      return running({ running: ['claude'] })
    })
    const result = await switchAccountWithOptionalSync({ ...h.api, inspectRunningTools }, h.target, ['claude', 'grok'], h.context, h.context.origin, memoryStorage())
    expect(inspectRunningTools).toHaveBeenCalledWith(['claude', 'grok'])
    expect(h.calls.at(-1)).toBe('inspect')
    expect(accountSwitchRestartHint(result)).toBe('Claude Code 仍在运行，需关闭后重新打开才会使用当前账号。')
    expect(accountSwitchNeedsAttention(result)).toBe(true)
  })

  it('does not ask or warn when no tool was rewritten', async () => {
    const h = setup()
    const inspectRunningTools = vi.fn(async () => running({ running: ['claude'] }))
    const result = await switchAccountWithOptionalSync({ ...h.api, inspectRunningTools }, h.target, [], null, h.context.origin)
    expect(inspectRunningTools).not.toHaveBeenCalled()
    expect(accountSwitchRestartHint(result)).toBe('')
    expect(accountSwitchNeedsAttention(result)).toBe(false)
  })

  it('keeps the dialog open when every selected tool was skipped after the recheck', async () => {
    const h = setup()
    h.fresh.configs.claude.matchesRelay = false
    const inspectRunningTools = vi.fn(async () => running())
    const result = await switchAccountWithOptionalSync({ ...h.api, inspectRunningTools }, h.target, ['claude'], h.context, h.context.origin, memoryStorage())
    expect(result.configured).toEqual([])
    expect(result.failed).toEqual([])
    expect(result.skipped.map((entry) => entry.provider)).toEqual(['claude'])
    expect(inspectRunningTools).not.toHaveBeenCalled()
    expect(accountSwitchNeedsAttention(result)).toBe(true)
  })

  it('stays quiet when the rewritten tools are all closed', async () => {
    const h = setup()
    const result = await switchAccountWithOptionalSync({ ...h.api, inspectRunningTools: async () => running() }, h.target, ['claude'], h.context, h.context.origin, memoryStorage())
    expect(result.configured).toEqual(['claude'])
    expect(accountSwitchNeedsAttention(result)).toBe(false)
  })

  it('hedges instead of failing the switch when the check cannot run', async () => {
    const h = setup()
    h.context.configs.codex.codexAuthMode = 'apikey'
    h.fresh.configs.codex.codexAuthMode = 'apikey'
    const result = await switchAccountWithOptionalSync({ ...h.api, inspectRunningTools: async () => { throw new Error('denied') } }, h.target, ['codex'], h.context, h.context.origin, memoryStorage())
    expect(result.configured).toEqual(['codex'])
    expect(result.runningTools).toEqual(running({ unknown: ['codex'], codexDesktopRunning: null, canRestartCodexDesktop: false }))
    expect(accountSwitchRestartHint(result)).toBe('如 Codex CLI、Codex 桌面端 仍在运行，需关闭后重新打开才会使用当前账号。')
  })
})

