import { describe, expect, it, vi } from 'vitest'
import type { ExternalClientStatus } from '../external-client-contract'
import { relayProviderBaseUrls } from '../relay-sites'
import type { SystemService, SystemSnapshot } from '../system-service'
import type { AgentToolId } from '../ui-bridge/core/agents-contract'
import type { ChatProviderAvailability, ChatProviderCatalogSnapshot } from '../ui-bridge/core/chat-contract'
import { agentTools, buildAgentsSnapshot, cliUpdateTarget, currentSource, describeLocation, readChatToolInstallations, type AgentToolFacts } from './tool-facts'

const home = 'C:\\Users\\zhang'

function cli(overrides: object = {}) {
  return {
    installed: true, version: '1.0.0', path: null, installDirectory: `${home}\\AppData\\Roaming\\npm`, latestVersion: '1.0.0', updateAvailable: false,
    installSource: 'npm', uninstall: { available: true, reason: null, manualCommand: null }, ...overrides,
  }
}

function provider(overrides: object = {}) {
  return { hasApiKey: true, matchesRelay: true, configurationOwnership: 'account', model: 'model-a', codexAuthMode: 'apikey', ...overrides }
}

function facts(overrides: { clis?: object; codexDesktop?: object; providers?: object; rest?: object } = {}): AgentToolFacts {
  return {
    system: {
      clis: { codex: cli(), claude: cli(), grok: cli({ installed: false }), gemini: cli({ installed: false }), ...overrides.clis },
      desktopApps: { codex: { installed: false, ...overrides.codexDesktop } },
    },
    externals: [], antigravity: { supported: true, cliInstalled: false, desktopInstalled: true, configured: true },
    harness: { installedVersion: '0.8.2', nodeVersion: '24.22.3', ready: true },
    config: { workspace: '', providers: { codex: provider(), claude: provider(), grok: provider(), gemini: provider(), ...overrides.providers } },
    officialProviders: [],
    ...overrides.rest,
  } as unknown as AgentToolFacts
}

function tool(id: AgentToolId, given: AgentToolFacts, platform: NodeJS.Platform = 'win32') {
  const snapshot = buildAgentsSnapshot(given, { operations: new Map(), needsRestart: new Set(), homeDirectory: home, platform, accountLabel: '当前账号' })
  return snapshot.tools.find((entry) => entry.id === id)
}

describe('agent tool names', () => {
  it('uses customer names for notices without changing installation targets', () => {
    expect(agentTools.deepseek).toMatchObject({ name: 'DeepSeek', target: { kind: 'deepseek' } })
    expect(agentTools['claude-desktop']).toMatchObject({ name: 'Claude 桌面端', target: { kind: 'external', tool: 'claudeDesktop' } })
  })
})

describe('chat tool installations', () => {
  function catalog(entries: Record<string, ChatProviderAvailability>) {
    const providers = Object.entries(entries).map(([id, availability]) => ({ id, availability }))
    return { providers } as unknown as ChatProviderCatalogSnapshot
  }

  function system() {
    return {
      recentScan: vi.fn<SystemService['recentScan']>(() => null),
      cachedScan: vi.fn<SystemService['cachedScan']>(async () => null),
      getLastExternalClients: vi.fn<SystemService['getLastExternalClients']>(() => null),
      cachedExternalClients: vi.fn<SystemService['cachedExternalClients']>(async () => []),
    }
  }

  function scan(overrides?: Parameters<typeof facts>[0]) {
    return facts(overrides).system as SystemSnapshot
  }

  function claudeDesktop(installed: boolean, detectionError: string | null = null) {
    return { tool: 'claudeDesktop', installed, detectionError } as ExternalClientStatus
  }

  const unknown = ['codex', 'claude', 'dsh'].map(providerId => ({ providerId, installed: null, desktopInstalled: null }))

  it('reports the CLI and desktop independently and prefers in-memory detections over disk', async () => {
    const service = system()
    service.recentScan.mockResolvedValue(scan({ clis: { claude: cli({ installed: false }) } }))
    service.getLastExternalClients.mockReturnValue([claudeDesktop(true)])
    expect(await readChatToolInstallations(service, catalog({ dsh: 'ready' }), 'win32')).toEqual([
      { providerId: 'codex', installed: true, desktopInstalled: false },
      { providerId: 'claude', installed: false, desktopInstalled: true },
      { providerId: 'dsh', installed: true, desktopInstalled: null },
    ])
    expect(service.cachedScan).not.toHaveBeenCalled()
    expect(service.cachedExternalClients).not.toHaveBeenCalled()
  })

  it('reads only offline cache entries when there are no in-memory detections', async () => {
    const service = system()
    service.cachedScan.mockResolvedValue(scan({
      clis: { codex: cli({ unrecognizedInstall: true }) }, codexDesktop: { installed: true },
    }))
    service.cachedExternalClients.mockResolvedValue([claudeDesktop(false)])
    expect(await readChatToolInstallations(service, catalog({ dsh: 'not-installed' }), 'darwin')).toEqual([
      { providerId: 'codex', installed: false, desktopInstalled: true },
      { providerId: 'claude', installed: true, desktopInstalled: false },
      { providerId: 'dsh', installed: false, desktopInstalled: null },
    ])
    expect(service.cachedScan).toHaveBeenCalledWith({ startScan: false })
  })

  it('prefers live detections over the catalog and explicit catalog evidence over stale disk results', async () => {
    const service = system()
    const providers = catalog({ codex: 'not-installed', claude: 'ready' })
    const snapshot = scan({ clis: { claude: cli({ installed: false }) } })
    service.recentScan.mockResolvedValueOnce(snapshot)
    service.cachedScan.mockResolvedValue({ ...snapshot, cachedAt: '2026-12-01T00:00:00.000Z' })
    const live = await readChatToolInstallations(service, providers, 'win32')
    expect(live.map(item => item.installed)).toEqual([true, false, null])
    const stale = await readChatToolInstallations(service, providers, 'win32')
    expect(stale.map(item => item.installed)).toEqual([false, true, null])
  })

  it('does not infer absence from missing snapshots, failed probes or unavailable providers', async () => {
    expect(await readChatToolInstallations(undefined, null, 'win32')).toEqual(unknown)
    expect(await readChatToolInstallations(system(), null, 'win32')).toEqual(unknown)
    const service = system()
    service.recentScan.mockResolvedValue(scan({
      clis: { codex: cli({ installed: false, detectionFailed: true }), claude: undefined },
      codexDesktop: { installed: false, detectionFailed: true },
    }))
    service.getLastExternalClients.mockReturnValue([claudeDesktop(false, 'failed')])
    const providers = catalog({ codex: 'not-configured', claude: 'unsupported-on-platform', dsh: 'unavailable' })
    expect(await readChatToolInstallations(service, providers, 'win32')).toEqual(unknown)
  })

  it('takes explicit CLI evidence from the catalog and ignores unsupported desktops on Linux', async () => {
    const service = system()
    service.cachedScan.mockResolvedValue(scan({ clis: { codex: undefined, claude: undefined } }))
    const providers = catalog({ codex: 'ready', claude: 'not-installed', other: 'ready' })
    expect(await readChatToolInstallations(service, providers, 'linux')).toEqual([
      { providerId: 'codex', installed: true, desktopInstalled: null },
      { providerId: 'claude', installed: false, desktopInstalled: null },
      unknown[2],
    ])
    expect(service.getLastExternalClients).not.toHaveBeenCalled()
    expect(service.cachedExternalClients).not.toHaveBeenCalled()
  })

  it('keeps completed desktop and catalog facts when a scan is slow and later rejects', async () => {
    vi.useFakeTimers()
    try {
      const service = system()
      let rejectScan!: (error: Error) => void
      service.recentScan.mockReturnValue(new Promise<SystemSnapshot>((_, reject) => { rejectScan = reject }))
      service.cachedExternalClients.mockResolvedValue([claudeDesktop(true)])
      const done = vi.fn()
      void readChatToolInstallations(service, catalog({ codex: 'ready' }), 'win32').then(done)
      await vi.advanceTimersByTimeAsync(35)
      expect(done).toHaveBeenCalledWith([
        { providerId: 'codex', installed: true, desktopInstalled: null },
        { providerId: 'claude', installed: null, desktopInstalled: true },
        unknown[2],
      ])
      rejectScan(new Error('late scan failure'))
      await vi.advanceTimersByTimeAsync(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retains the system result if the external client cache fails', async () => {
    const service = system()
    service.recentScan.mockResolvedValue(scan())
    service.cachedExternalClients.mockRejectedValue(new Error('cache failed'))
    expect(await readChatToolInstallations(service, null, 'win32')).toEqual([
      { providerId: 'codex', installed: true, desktopInstalled: false },
      { providerId: 'claude', installed: true, desktopInstalled: null },
      unknown[2],
    ])
  })
})

describe('agent tool facts', () => {
  it('reports the signed DeepSeek desktop separately from the command line and its account', () => {
    const both = facts({ rest: { deepSeekDesktop: { supported: true, installed: true, version: '0.4.0-rc.2', path: 'D:\\Apps\\DeepSeek Harness.exe' } } })
    expect(tool('deepseek-desktop', both)).toMatchObject({
      status: { kind: 'installed', version: '0.4.0-rc.2', updateVersion: null },
      source: null, sources: [], canReinstall: false, canUninstall: false,
    })
    expect(tool('deepseek-desktop', { ...both, deepSeekDesktopUninstallSupported: true })).toMatchObject({
      canUninstall: true, canReinstall: false, source: null, sources: [],
    })
    expect(tool('deepseek-desktop', {
      ...both, deepSeekDesktopUninstallSupported: true, deepSeekDesktop: { supported: true, installed: false },
    })?.canUninstall).toBe(false)
    expect(tool('deepseek', both)?.status).toMatchObject({ kind: 'installed', version: '0.8.2' })
    expect(tool('deepseek-desktop', facts())?.status.kind).toBe('checking')
    expect(tool('deepseek-desktop', facts({ rest: { deepSeekDesktop: null } }))?.status.kind).toBe('unknown')
    expect(tool('deepseek-desktop', facts({ rest: { deepSeekDesktop: { supported: false } } }), 'linux')).toMatchObject({
      desktopUnsupported: true, status: { kind: 'not-installed' },
    })
  })

  it('keeps "not checked yet", "could not tell", and "not installed" apart', () => {
    expect(tool('codex', { officialProviders: [] })?.status).toEqual({ kind: 'checking' })
    expect(tool('codex', facts({ rest: { system: null } }))?.status).toEqual({ kind: 'unknown' })
    expect(tool('codex', facts({ clis: { codex: cli({ installed: false, detectionFailed: true }) } }))?.status).toEqual({ kind: 'unknown' })
    expect(tool('grok', facts())?.status).toEqual({ kind: 'not-installed' })
    expect(tool('codex', facts({ clis: { codex: cli({ unrecognizedInstall: true }) } }))?.status).toEqual({ kind: 'not-installed' })
    // 运行环境没了的 DeepSeek 用不了，再装一次。
    expect(tool('deepseek', facts({ rest: { harness: { installedVersion: '0.8.2', nodeVersion: null, ready: false } } }))?.status).toEqual({ kind: 'not-installed' })
  })

  it('claims the signed-in account only for a config proven to belong to it', () => {
    expect(tool('claude', facts())?.source).toBe('account')
    for (const own of [{ configurationOwnership: 'unknown' }, { configurationOwnership: 'manual', matchesRelay: false }, { configurationOwnership: 'changed' }, { matchesRelay: false }, { hasApiKey: false }]) {
      const view = tool('claude', facts({ providers: { claude: provider(own) } }))
      expect(view?.source, JSON.stringify(own)).toBeNull()
      expect(view?.modelId).toBeNull()
    }
    expect(tool('claude', facts({ providers: { claude: provider({ configurationOwnership: 'manual' }) } }))).toMatchObject({ source: 'customer-own-credential', modelId: null })
    // 客户填的正好是账号里那一把，也算他自己填的：自动写密钥照样不动它，得能点“账号”切回去。
    expect(tool('claude', facts({ providers: { claude: provider({ configurationOwnership: 'manual', configurationAccountMatched: true }) } }))?.source).toBe('customer-own-credential')
    expect(tool('claude', facts({ providers: { claude: provider({ configurationOwnership: 'unknown', configurationAccountMatched: true }) } }))?.source).toBe('account')
    expect(tool('claude', facts({ rest: { officialProviders: ['claude'] } }))?.source).toBe('official')
    expect(tool('codex', facts({ providers: { codex: provider({ codexAuthMode: 'chatgpt' }) } }))?.source).toBe('official')
  })

  it.each(['codex', 'codex-desktop'] as const)('shows the existing DeepSeek account without offering it for %s', id => {
    const codex = provider({ codexDeepSeek: true, matchesRelay: false, configurationOwnership: 'manual' })
    const given = facts({ codexDesktop: { installed: true }, providers: { codex }, rest: { officialProviders: ['codex'] } })
    expect(tool(id, given)).toMatchObject({
      codexDeepSeek: true, source: null, modelId: null,
      sources: ['account', 'official', 'customer-own-credential'],
    })
    expect(tool('deepseek', given)).not.toHaveProperty('codexDeepSeek')
    for (const overrides of [{ configReadFailed: true }, { hasApiKey: false }, { codexAuthBroken: true }, { codexAuthMode: 'chatgpt' }]) {
      const other = facts({ codexDesktop: { installed: true }, providers: { codex: { ...codex, ...overrides } } })
      expect(tool(id, other)).not.toHaveProperty('codexDeepSeek')
    }
  })

  it.each([
    ['solov', 'solov'], ['solov-api', 'solov-api'], ['solov', 'solov-api'], ['solov-api', 'solov'],
  ])('leaves both Codex tools unselected on %s when ChatGPT still points to %s', (site, previousSite) => {
    const codex = provider({
      exists: true, codexAuthMode: 'chatgpt', hasApiKey: false, matchesRelay: false,
      baseUrl: relayProviderBaseUrls(site).codex, actualBaseUrl: relayProviderBaseUrls(previousSite, 'direct').codex,
    })
    for (const officialProviders of [[], ['codex']]) {
      const state = facts({ providers: { codex }, codexDesktop: { installed: true }, rest: { officialProviders } })
      for (const id of ['codex', 'codex-desktop'] as const) {
        expect(tool(id, state)).toMatchObject({ source: null, modelId: null })
      }
    }
  })

  it.each([
    ['account', {}, 'account'],
    ['manual', { configurationAccountMatched: true }, 'customer-own-credential'],
    ['unknown', { configurationAccountMatched: true }, 'account'],
    ['unknown', { usesAnotherAccount: true }, null],
    ['changed', {}, null],
  ] as const)('prefers the current Codex relay configuration over a stale official flag (%s, %#)', (configurationOwnership, extra, source) => {
    const state = facts({
      codexDesktop: { installed: true }, rest: { officialProviders: ['codex'] },
      providers: { codex: provider({ exists: true, configurationOwnership, ...extra }) },
    })
    for (const id of ['codex', 'codex-desktop'] as const) {
      expect(tool(id, state)).toMatchObject({ source, modelId: source === 'account' ? 'model-a' : null })
    }
  })

  it('lets the customer choose the same source again only when Grok needs a rebuild', () => {
    const grok = (configBroken: boolean, officialProviders: string[]) => tool('grok', facts({
      clis: { grok: cli() }, providers: { grok: provider({ configBroken }) }, rest: { officialProviders },
    }))
    expect(grok(true, ['grok'])?.source).toBeNull()
    expect(grok(true, [])?.source).toBeNull()
    expect(grok(false, ['grok'])?.source).toBe('official')
    expect(grok(false, [])?.source).toBe('account')
    expect(tool('claude', facts({ providers: { claude: provider({ configBroken: true }) }, rest: { officialProviders: ['claude'] } }))?.source).toBe('official')
  })

  it('offers no update or reinstall for a copy the customer installed another way', () => {
    const outside = cli({ installSource: 'path', updateAvailable: true, latestVersion: '2.0.0' })
    const view = tool('codex', facts({ clis: { codex: outside } }))
    expect(view?.status).toMatchObject({ kind: 'installed', updateVersion: null })
    expect(view?.canReinstall).toBe(false)
    // 官方安装器装的 Claude Code 能先卸再装回来，只有卸得掉时才给更新。
    const native = cli({ installSource: 'native', updateAvailable: true, latestVersion: '2.0.0' })
    expect(tool('claude', facts({ clis: { claude: native } }))?.status).toMatchObject({ updateVersion: '2.0.0' })
    const stuck = { ...native, uninstall: { available: false, reason: null, manualCommand: null } }
    expect(tool('claude', facts({ clis: { claude: stuck } }))?.status).toMatchObject({ updateVersion: null })
  })

  it('follows the verified version list before the newest version', () => {
    const advice = { recommendedVersion: '1.5.0', blockedReason: null, onRecommended: false, pinned: true, rollbackAvailable: true, recommendedIsNewer: true }
    const status = cli({ updateAvailable: true, latestVersion: '2.0.0', versionAdvice: advice }) as never
    expect(cliUpdateTarget('codex', status)).toEqual({ version: '1.5.0', label: '1.5.0' })
    const ahead = cli({ updateAvailable: true, latestVersion: '2.0.0', versionAdvice: { ...advice, recommendedIsNewer: false } }) as never
    expect(cliUpdateTarget('codex', ahead)).toBeNull()
  })

  it.each([true, false])('carries only a removable CLI target and its external flag (%s) next to the redacted location', (external) => {
    const targetId = 'a1'.repeat(32)
    const uninstall = { available: true, targetId, external, manualCommand: 'never expose this' }
    const given = facts({
      clis: { codex: cli({ uninstall }), claude: cli({ uninstall: { ...uninstall, available: false } }), grok: cli({ installed: false, uninstall }) },
      codexDesktop: { installed: true, uninstall },
    })
    const codex = tool('codex', given)
    expect(codex).toMatchObject({
      canUninstall: true, locationLabel: '用户文件夹\\AppData\\Roaming\\npm', uninstallTargetId: targetId, uninstallExternal: external,
    })
    expect(JSON.stringify(codex)).not.toMatch(/zhang|never expose this/)
    for (const id of ['claude', 'grok', 'codex-desktop'] as const) {
      expect(tool(id, given)).not.toHaveProperty('uninstallTargetId')
      expect(tool(id, given)).not.toHaveProperty('uninstallExternal')
    }
  })

  it('never shows the user name in a location, and hides store folders', () => {
    expect(describeLocation(`${home}\\AppData\\Roaming\\npm`, home, 'win32')).toBe('用户文件夹\\AppData\\Roaming\\npm')
    expect(describeLocation('/Users/zhang/.xingmang/tools', '/Users/zhang', 'darwin')).toBe('用户文件夹/.xingmang/tools')
    expect(describeLocation('D:\\AI', home, 'win32')).toBe('D:\\AI')
    expect(describeLocation('C:\\Program Files\\WindowsApps\\OpenAI.Codex_1', home, 'win32')).toBeNull()
    expect(JSON.stringify(tool('codex', facts()))).not.toContain('zhang')
  })

  it('selects no account while Antigravity runs on settings from elsewhere', () => {
    const status = { supported: true, cliInstalled: true, desktopInstalled: true, configured: false } as const
    for (const id of ['antigravity', 'antigravity-desktop'] as const) {
      expect(currentSource(id, facts({ rest: { antigravity: { ...status, external: true } } }))).toBeNull()
      expect(currentSource(id, facts({ rest: { antigravity: { ...status, official: true } } }))).toBe('official')
    }
  })

  it('lists only the tools this computer can run', () => {
    expect(tool('antigravity', facts({ rest: { antigravity: { supported: false } } }))).toBeUndefined()
    expect(tool('workbuddy', facts(), 'linux')).toBeUndefined()
    expect(tool('codex', facts(), 'linux')).toBeDefined()
  })
})
