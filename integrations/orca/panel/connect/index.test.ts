import { describe, expect, it, vi } from 'vitest'
import { relayProviderBaseUrls } from '../../../../electron/relay-sites'
import { account, client, fixture } from './fixtures.test-support'
import { connectAccountTools } from './index'

describe('Orca account tool configuration', () => {
  it.each(['solov', 'solov-api'] as const)('shares Codex configuration only once for %s', async (site) => {
    const { api, session, system, listeners } = fixture(site, site === 'solov' ? 'direct' : 'primary')
    system.desktopApps.codex.installed = true
    system.clis.gemini.installed = true
    const results = await Promise.all([connectAccountTools(api, session, 'login'), connectAccountTools(api, session, 'login')])
    expect(results).toEqual(Array(2).fill({ connected: ['Codex 桌面端'], warnings: [] }))
    expect(api.configureManagedCliKeys).toHaveBeenCalledExactlyOnceWith({ providers: ['codex'], preferredModels: {} })
    expect(api.syncManagedCliKeys).toHaveBeenCalledTimes(1)
    expect(listeners.size).toBe(0)
  })

  it('only configures the named desktop app even with other installed tools', async () => {
    const { api, system, session } = fixture()
    system.desktopApps.codex.installed = true
    system.clis.claude.installed = true
    system.clis.codex.installed = true
    system.clis.grok.installed = true
    expect(await connectAccountTools(api, session, 'codexDesktop')).toEqual({ connected: ['Codex 桌面端'], warnings: [] })
    expect(api.configureManagedCliKeys).toHaveBeenCalledExactlyOnceWith({ providers: ['codex'], preferredModels: {} })
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
    expect(api.scanExternalClients).not.toHaveBeenCalled()
    expect(api.inspectAntigravity).not.toHaveBeenCalled()
  })

  it('uses the desktop installation alone and skips syncing unrelated keys', async () => {
    const { api, session, system } = fixture()
    system.desktopApps.codex.installed = true
    expect(await connectAccountTools(api, session, 'codexDesktop')).toEqual({ connected: ['Codex 桌面端'], warnings: [] })
    expect(await connectAccountTools(api, session, 'codexDesktop')).toEqual({ connected: ['Codex 桌面端'], warnings: [] })
    expect(api.configureManagedCliKeys).toHaveBeenCalledExactlyOnceWith({ providers: ['codex'], preferredModels: {} })
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
  })

  it('rechecks the desktop even when the CLI remains installed', async () => {
    const { api, session, system } = fixture()
    system.clis.codex.installed = system.desktopApps.codex.installed = true
    vi.mocked(api.scanSystem).mockResolvedValueOnce(structuredClone(system))
    system.desktopApps.codex.installed = false
    const result = await connectAccountTools(api, session, 'codexDesktop')
    expect(result.connected).toEqual([])
    expect(result.warnings.join()).toContain('Codex 桌面端')
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
  })

  it('serializes CLI and desktop requests without replacing the shared profile twice', async () => {
    const { api, session, system } = fixture()
    system.clis.codex.installed = system.desktopApps.codex.installed = true
    const results = await Promise.all([connectAccountTools(api, session, 'codex'), connectAccountTools(api, session, 'codexDesktop')])
    expect(results).toEqual([{ connected: ['Codex CLI'], warnings: [] }, { connected: ['Codex 桌面端'], warnings: [] }])
    expect(api.configureManagedCliKeys).toHaveBeenCalledTimes(1)
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
  })

  it('does not configure the CLI instead of a missing desktop install', async () => {
    const { api, session, system } = fixture()
    system.clis.codex.installed = true
    expect((await connectAccountTools(api, session, 'codexDesktop')).connected).toEqual([])
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
  })

  it('skips official, custom and unknown sources even when cache matches', async () => {
    const { api, session, system, config, owned } = fixture()
    for (const id of ['claude', 'grok', 'codex'] as const) system.clis[id].installed = true
    config.providers.claude.officialLoginPresent = true
    owned('codex', { configurationOwnership: 'unknown', configurationAccountMatched: true, codexProviderShadowed: true })
    owned('grok', { configurationOwnership: 'manual' })
    const result = await connectAccountTools(api, session, 'login')
    expect(result.connected).toEqual([])
    expect(result.warnings).toHaveLength(3)
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
  })

  it.each(['ownershipPending', 'cached', 'wrong-site', 'wrong-line', 'no-install'] as const)('prevents unsafe bootstrap for %s', async (kind) => {
    const { api, config, system, settings, session } = fixture()
    system.clis.codex.installed = kind !== 'no-install'
    if (kind === 'ownershipPending') config.ownershipPending = true
    if (kind === 'cached') system.cachedAt = 'cached'
    if (kind === 'wrong-site') settings.relaySiteId = 'solov-api'
    if (kind === 'wrong-line') config.providers.codex.baseUrl = relayProviderBaseUrls('solov', 'primary').codex
    await connectAccountTools(api, session, 'restore')
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
  })

  it('keeps the current model and key when only the historical route changes', async () => {
    const { api, session, system, owned } = fixture('solov-api', 'primary')
    system.clis.codex.installed = true
    owned('codex', { actualBaseUrl: relayProviderBaseUrls('solov-api', 'direct').codex, model: 'customer-model' })
    expect(await connectAccountTools(api, session, 'restore')).toEqual({ connected: ['Codex CLI'], warnings: [] })
    expect(api.configureManagedCliKeys).toHaveBeenCalledExactlyOnceWith({
      providers: ['codex'], keepKeys: ['codex'], preferredModels: { codex: 'customer-model' },
    })
  })

  it('does not fall back to another model on regrouping or replace a selected key', async () => {
    const { api, session, system, owned } = fixture()
    system.clis.claude.installed = true
    owned('claude', { model: 'customer-model', configurationKeyReplaced: true })
    vi.mocked(api.syncManagedCliKeys).mockResolvedValue({ ready: [], failed: [], regrouped: ['claude'] })
    expect((await connectAccountTools(api, session, 'login')).warnings.length).toBeGreaterThan(0)
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
  })

  it('requires a verified account configuration even after a successful response', async () => {
    const { api, session, system } = fixture()
    system.clis.codex.installed = true
    vi.mocked(api.configureManagedCliKeys).mockResolvedValue({ configured: ['codex'], failed: [] })
    const result = await connectAccountTools(api, session, 'restore')
    expect(result.connected).toEqual([])
    expect(result.warnings.length).toBeGreaterThan(0)
  })

  it('stops writes when the tool disappears between planning and saving', async () => {
    const { api, session, system } = fixture()
    system.clis.codex.installed = true
    const snapshot = structuredClone(system)
    system.clis.codex.installed = false
    vi.mocked(api.scanSystem).mockResolvedValueOnce(snapshot).mockResolvedValueOnce(snapshot)
    const result = await connectAccountTools(api, session, 'login')
    expect(result.connected).toEqual([])
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
  })

  it('recognizes a same-numbered account on a different site before the first read', async () => {
    const { api, session, user } = fixture()
    user.current = account('solov-api')
    expect((await connectAccountTools(api, session, 'login')).warnings.join()).toContain('账号已变化')
    expect(api.scanSystem).not.toHaveBeenCalled()
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
  })

  it('invalidates running and queued work after logging out and back into the same account', async () => {
    const { api, session, change, clients, listeners, system } = fixture()
    system.clis.codex.installed = true
    clients.push(client('claudeDesktop'))
    vi.mocked(api.syncManagedCliKeys).mockImplementationOnce(async () => {
      change({ authenticated: false, account: null })
      change(session)
      return { ready: [], failed: [] }
    })
    const results = await Promise.all([connectAccountTools(api, session, 'login'), connectAccountTools(api, session, 'claudeDesktop')])
    expect(results.every((result) => result.connected.length === 0 && result.warnings.join().includes('账号已变化'))).toBe(true)
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(api.configureExternalTool).not.toHaveBeenCalled()
    expect(listeners.size).toBe(0)
  })

  it('does not reflect service exceptions in warnings', async () => {
    const { api, session, system } = fixture()
    system.clis.codex.installed = true
    vi.mocked(api.syncManagedCliKeys).mockRejectedValue(new Error('fixture-private-data'))
    const result = await connectAccountTools(api, session, 'login')
    expect(result.connected).toEqual([])
    expect(result.warnings.join()).not.toContain('fixture-private-data')
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
  })
})
