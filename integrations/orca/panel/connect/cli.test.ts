import { describe, expect, it, vi } from 'vitest'
import { inheritedKeyExpiredMessage } from '../../../../electron/account-key-quota'
import { relayProviderBaseUrls } from '../../../../electron/relay-sites'
import { client, fixture } from './fixtures.test-support'
import { connectAccountTools } from './index'

describe('Orca selected CLI connection', () => {
  it.each([
    ['codex', 'Codex CLI'], ['claude', 'Claude Code'], ['grok', 'Grok CLI'],
  ] as const)('configures only %s once, with no full-account sync or desktop work', async (id, name) => {
    const { api, system, session, config, clients, listeners } = fixture()
    for (const cli of Object.values(system.clis)) cli.installed = true
    system.desktopApps.codex.installed = true
    clients.push(client('claudeDesktop'), client('workbuddy'))
    Object.assign(config.providers.grok, { exists: true, grokInstallerOnly: true })
    const connect = () => connectAccountTools(api, session, id)
    const success = { connected: [name], warnings: [] }
    expect(await Promise.all([connect(), connect()])).toEqual([success, success])
    expect(await connect()).toEqual(success)
    expect(api.configureManagedCliKeys).toHaveBeenCalledExactlyOnceWith({ providers: [id], preferredModels: {} })
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
    expect(api.scanExternalClients).not.toHaveBeenCalled()
    expect(api.configureExternalTool).not.toHaveBeenCalled()
    expect(api.inspectAntigravity).not.toHaveBeenCalled()
    expect(listeners.size).toBe(0)
  })

  it.each(['desktop-only', 'cached', 'detection-failed', 'probe-error', 'unrecognized', 'pending', 'wrong-site', 'unknown-owner'] as const)(
    'requires a fresh CLI installation and known ownership for %s', async (reason) => {
      const { api, system, config, settings, session } = fixture()
      system.desktopApps.codex.installed = true
      system.clis.codex.installed = reason !== 'desktop-only'
      if (reason === 'cached') system.cachedAt = 'old'
      if (reason === 'detection-failed') system.clis.codex.detectionFailed = true
      if (reason === 'probe-error') system.clis.codex.detectionError = 'private-detail'
      if (reason === 'unrecognized') system.clis.codex.unrecognizedInstall = true
      if (reason === 'pending') config.ownershipPending = true
      if (reason === 'wrong-site') settings.relaySiteId = 'solov-api'
      if (reason === 'unknown-owner') delete config.providers.codex.configurationOwnership
      const result = await connectAccountTools(api, session, 'codex')
      expect(result.connected).toEqual([])
      expect(result.warnings.join()).toContain('Codex CLI')
      expect(result.warnings.join()).not.toContain('private-detail')
      expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
      expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    })

  it.each(['manual', 'unknown', 'changed', 'official', 'foreign', 'replaced', 'selected-key'] as const)(
    'preserves the %s configuration even when other tools can be connected', async (kind) => {
      const { api, session, system, owned, settings } = fixture()
      system.clis.codex.installed = system.clis.claude.installed = true
      if (kind === 'official') settings.officialProviders = ['codex']
      else if (kind === 'foreign') owned('codex', { actualBaseUrl: relayProviderBaseUrls('solov-api', 'primary').codex })
      else if (kind === 'replaced') owned('codex', { configurationKeyReplaced: true })
      else if (kind === 'selected-key') owned('codex', { model: '', configurationAccountMatched: false })
      else owned('codex', { configurationOwnership: kind, configurationAccountMatched: true })
      const result = await connectAccountTools(api, session, 'codex')
      expect(result.connected).toEqual([])
      expect(result.warnings.join()).toContain('保留')
      expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
      expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
    })

  it('retains the selected account key and model on a permitted route change', async () => {
    const { api, session, system, owned } = fixture('solov-api', 'primary')
    system.clis.codex.installed = true
    owned('codex', { model: 'selected-model', actualBaseUrl: relayProviderBaseUrls('solov-api', 'direct').codex })
    expect(await connectAccountTools(api, session, 'codex')).toEqual({ connected: ['Codex CLI'], warnings: [] })
    expect(api.configureManagedCliKeys).toHaveBeenCalledExactlyOnceWith({
      providers: ['codex'], keepKeys: ['codex'], preferredModels: { codex: 'selected-model' },
    })
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
  })

  it.each(['uninstalled', 'other-key', 'file-change', 'new-session'] as const)(
    'rechecks before writing and stops on %s', async (reason) => {
      const { api, session, system, config, owned, change } = fixture()
      system.clis.claude.installed = true
      vi.mocked(api.scanSystem).mockResolvedValueOnce(structuredClone(system)).mockImplementationOnce(async () => {
        if (reason === 'new-session') {
          change({ authenticated: false, account: null })
          change(session)
        }
        return structuredClone(system)
      })
      vi.mocked(api.getConfig).mockResolvedValueOnce(structuredClone(config))
      if (reason === 'uninstalled') system.clis.claude.installed = false
      if (reason === 'other-key') owned('claude', { configurationOwnership: 'manual' })
      if (reason === 'file-change') config.providers.claude.updatedAt = 'new'
      const result = await connectAccountTools(api, session, 'claude')
      expect(result.connected).toEqual([])
      expect(result.warnings).toHaveLength(1)
      if (reason === 'new-session') expect(result.warnings[0]).toContain('账号已变化')
      expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    })

  it.each(['expired', 'refused', 'silent', 'unverified', 'uninstalled', 'unrecognized', 'thrown'] as const)(
    'does not report a successful connection for %s', async (reason) => {
      const { api, session, system, owned } = fixture()
      system.clis.grok.installed = true
      vi.mocked(api.configureManagedCliKeys).mockImplementationOnce(async () => {
        if (reason === 'thrown') throw new Error('private-detail')
        if (reason !== 'unverified') owned('grok')
        if (reason === 'uninstalled') system.clis.grok.installed = false
        if (reason === 'unrecognized') system.clis.grok.unrecognizedInstall = true
        return {
          configured: reason === 'silent' ? [] : ['grok'],
          failed: reason === 'expired' || reason === 'refused'
            ? [{ provider: 'grok', message: reason === 'expired' ? inheritedKeyExpiredMessage : 'private-detail' }] : [],
        }
      })
      const result = await connectAccountTools(api, session, 'grok')
      expect(result.connected).toEqual([])
      expect(result.warnings.join()).toContain(reason === 'expired' ? '确认' : '重试')
      expect(result.warnings.join()).not.toContain('private-detail')
      expect(api.configureManagedCliKeys).toHaveBeenCalledTimes(1)
    })

  it('invalidates the queued CLI after the same account logs out and back in', async () => {
    const { api, session, system, change, listeners } = fixture()
    system.clis.codex.installed = system.clis.grok.installed = true
    vi.mocked(api.configureManagedCliKeys).mockImplementationOnce(async () => {
      change({ authenticated: false, account: null })
      change(session)
      return { configured: ['codex'], failed: [] }
    })
    const results = await Promise.all([connectAccountTools(api, session, 'codex'), connectAccountTools(api, session, 'grok')])
    for (const result of results) expect(result.warnings.join()).toContain('账号已变化')
    expect(api.configureManagedCliKeys).toHaveBeenCalledExactlyOnceWith({ providers: ['codex'], preferredModels: {} })
    expect(listeners.size).toBe(0)
  })

  it.each(['before', 'queued', 'confirming', 'saving'] as const)(
    'discards results when the request expires at phase %s', async (phase) => {
      const { api, session, system, owned, listeners } = fixture()
      system.clis.codex.installed = system.clis.grok.installed = true
      let active = phase !== 'before'
      if (phase === 'confirming') {
        vi.mocked(api.getAccountSession).mockImplementation(async () => {
          if (vi.mocked(api.scanSystem).mock.calls.length === 2) active = false
          return session
        })
      }
      vi.mocked(api.configureManagedCliKeys).mockImplementationOnce(async ({ providers }) => {
        active = false
        owned(providers[0])
        return { configured: providers, failed: [] }
      })
      const first = phase === 'queued' ? connectAccountTools(api, session, 'grok') : undefined
      const result = await connectAccountTools(api, session, 'codex', () => active)
      if (first) expect((await first).connected).toEqual(['Grok CLI'])
      expect(result.connected).toEqual([])
      expect(result.warnings.join()).toContain('失效')
      expect(api.configureManagedCliKeys).toHaveBeenCalledTimes(phase === 'queued' || phase === 'saving' ? 1 : 0)
      expect(listeners.size).toBe(0)
    })

  it('does not reuse a stale request or report success to a stale duplicate', async () => {
    const { api, session, system } = fixture()
    system.clis.codex.installed = true
    let firstActive = true
    let duplicateActive = true
    const first = connectAccountTools(api, session, 'codex', () => firstActive)
    firstActive = false
    const next = connectAccountTools(api, session, 'codex')
    const duplicate = connectAccountTools(api, session, 'codex', () => duplicateActive)
    duplicateActive = false
    expect((await first).connected).toEqual([])
    expect((await next).connected).toEqual(['Codex CLI'])
    expect((await duplicate).connected).toEqual([])
    expect(api.configureManagedCliKeys).toHaveBeenCalledTimes(1)
  })
})
