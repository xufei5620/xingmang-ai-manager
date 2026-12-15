import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { ToolConfigOwnershipStore } from './tool-config-ownership'
import { providerBaseUrls, type ProviderId } from './catalog'
import { createRelayEndpointRoutingSnapshot, relayProviderBaseUrls, type RelayEndpointRoutingSnapshot } from './relay-sites'
import type { RunningToolsReport } from './running-tools'
import { inspectProviderConfig, saveProviderConfig } from './config-files'
import { createSystemService, type SystemServiceOptions } from './system-service'
import { createService, resetSystemServiceTestState, sub2ApiProviderBaseUrls, temporaryDirectories } from './system-service.test-support'

afterEach(resetSystemServiceTestState)

describe('createSystemService', () => {
  it('persists pending endpoint preferences without changing live transport or snapshot', async () => {
    const relayFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'fixture-model' }] }))
    const service = createService({ relayFetch })
    const saved = await service.updateStoredConfig({ version: 2, relayEndpointIds: { solov: 'direct' } })
    expect(saved.relayEndpointIds).toEqual({ solov: 'direct' })
    expect(saved.activeRelayEndpointIds).toEqual({ solov: 'auto', 'solov-api': 'auto' })
    expect(service.readStoredConfig().activeRelayEndpointIds).toEqual(saved.activeRelayEndpointIds)
    await service.fetchAvailableModels('sk-fixture')
    expect(relayFetch.mock.calls[0][0]).toBe('https://xm.solov.cc/v1/models')
  })

  it('reports the line auto is on right now next to the preferences frozen at startup', async () => {
    let line: 'primary' | 'direct' = 'direct'
    const service = createService({ relayEndpointRouting: createRelayEndpointRoutingSnapshot({ 'solov-api': 'primary' },
      () => ({ solov: { line, settled: true } })) })
    expect(service.readStoredConfig()).toMatchObject({ activeRelayEndpointIds: { solov: 'auto', 'solov-api': 'primary' },
      relayRouteLines: { solov: { line: 'direct', settled: true }, 'solov-api': { line: 'primary', settled: true } } })
    line = 'primary'
    expect((await service.updateStoredConfig({ version: 2, theme: 'light' })).relayRouteLines?.solov).toEqual({ line: 'primary', settled: true })
    expect(service.readStoredConfig().relayRouteLines?.solov).toEqual({ line: 'primary', settled: true })
  })

  it('checks models for a tool on the line the tool will use and for the AI workspace through the routed fetch', async () => {
    const relayFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'tool-model' }] }))
    const relayRoutedFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'workspace-model' }] }))
    const service = createService({ relayFetch, relayRoutedFetch,
      relayEndpointRouting: createRelayEndpointRoutingSnapshot({}, () => ({ solov: { line: 'direct', settled: true } })) })
    await expect(service.fetchAvailableModels('sk-fixture', { bypassCache: true })).resolves.toEqual(['tool-model'])
    await expect(service.fetchAvailableModels('sk-fixture', { bypassCache: true, routed: true })).resolves.toEqual(['workspace-model'])
    expect(relayFetch.mock.calls.map((call) => call[0])).toEqual(['https://xm-direct.solov.cc/v1/models'])
    expect(relayRoutedFetch.mock.calls.map((call) => call[0])).toEqual(['https://xm-direct.solov.cc/v1/models'])
  })

  it.each(['claude', 'codex', 'gemini', 'grok'] satisfies ProviderId[])(
    'uses one selected origin for the %s write and its model probe after restart', async (provider) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-selected-endpoint-'))
      temporaryDirectories.push(root)
      const providerRoots = { userHome: root, codexHome: path.join(root, '.codex') }
      const relayFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'fixture-model' }] }))
      const service = createService({ providerRoots, relayFetch,
        relayEndpointRouting: createRelayEndpointRoutingSnapshot({ solov: 'direct' }) })
      await service.saveConfig({ provider, apiKey: 'sk-fixture', model: 'fixture-model', mode: 'reset' }, false)
      const direct = relayProviderBaseUrls('solov', 'direct')
      expect(relayFetch.mock.calls[0][0]).toBe(`${direct.claude}/v1/models`)
      const written = inspectProviderConfig(provider, providerRoots, providerBaseUrls)
      expect(written.actualBaseUrl).toBe(direct[provider])
      expect(written.matchesRelay).toBe(true)
      expect(inspectProviderConfig(provider, providerRoots, sub2ApiProviderBaseUrls).matchesRelay).toBe(false)
    },
  )

  it('keeps a recognized existing native endpoint during an ordinary save with no line preference', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-preserved-endpoint-'))
    temporaryDirectories.push(root)
    const providerRoots = { userHome: root, codexHome: path.join(root, '.codex') }
    const direct = relayProviderBaseUrls('solov', 'direct')
    saveProviderConfig('codex', 'sk-fixture', 'fixture-model', 'reset', providerRoots, {}, direct)
    const relayFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'fixture-model' }] }))
    const service = createService({ providerRoots, relayFetch })
    await service.saveConfig({ provider: 'codex', apiKey: '', model: 'fixture-model', mode: 'merge' }, false)
    expect(inspectProviderConfig('codex', providerRoots, providerBaseUrls).actualBaseUrl).toBe(direct.codex)
    expect(relayFetch.mock.calls[0][0]).toBe(`${direct.claude}/v1/models`)
  })

  it('applies an explicit primary preference through the normal config ownership flow', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-explicit-endpoint-'))
    temporaryDirectories.push(root)
    const providerRoots = { userHome: root, codexHome: path.join(root, '.codex') }
    saveProviderConfig('codex', 'sk-fixture', 'fixture-model', 'reset', providerRoots, {}, relayProviderBaseUrls('solov', 'direct'))
    const relayFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'fixture-model' }] }))
    const service = createService({ providerRoots, relayFetch,
      relayEndpointRouting: createRelayEndpointRoutingSnapshot({ solov: 'primary' }) })
    await service.saveConfig({ provider: 'codex', apiKey: '', model: 'fixture-model', mode: 'merge' }, false)
    const written = service.getConfig(false).providers.codex
    expect(written.actualBaseUrl).toBe(providerBaseUrls.codex)
    expect(written.configurationOwnership).not.toBe('account')
    expect(relayFetch.mock.calls[0][0]).toBe('https://xm.solov.cc/v1/models')
  })

  async function automaticRouteFixture(options: {
    provider?: ProviderId
    source?: 'primary' | 'direct' | 'historical'
    explicit?: boolean
    report?: RunningToolsReport | Error
    routing?: RelayEndpointRoutingSnapshot
    runtimeLog?: { log: ReturnType<typeof vi.fn> }
  } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-route-migration-'))
    temporaryDirectories.push(root)
    const provider = options.provider ?? 'codex'
    const roots = { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') }
    const sourceUrls = options.source === 'historical'
      ? { claude: 'https://38.147.105.28:8443', codex: 'https://38.147.105.28:8443/v1',
        gemini: 'https://38.147.105.28:8443', grok: 'https://38.147.105.28:8443/v1' }
      : relayProviderBaseUrls('solov', options.source ?? 'primary')
    saveProviderConfig(provider, 'sk-migration-fixture', 'fixture-model', 'reset', roots, {}, sourceUrls)
    const owner = JSON.stringify(['solov', 9])
    const account = { owner: owner as string | null }
    const ownership = new ToolConfigOwnershipStore(path.join(root, 'tool-config-ownership'))
    await ownership.write(provider, inspectProviderConfig(provider, roots, sourceUrls), 'account', owner)
    let modelsReturned = false
    const relayFetch = vi.fn<typeof fetch>(async () => {
      modelsReturned = true
      return Response.json({ data: [{ id: 'fixture-model' }] })
    })
    const inspectRunning = vi.fn(async () => {
      expect(modelsReturned).toBe(true)
      if (options.report instanceof Error) throw options.report
      return options.report ?? { running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false }
    })
    const service = createSystemService(new AppSettingsStore(path.join(root, 'settings.json'), root), {
      managerDataDirectory: root, providerRoots: roots, getExternalClientAccountId: () => account.owner,
      relayEndpointRouting: options.routing ?? createRelayEndpointRoutingSnapshot(options.explicit === false ? {} : { solov: 'direct' }),
      relayFetch, inspectRunningToolsForTemplateFill: inspectRunning,
      resolveCliInstallation: async () => null,
      inspectCodexDesktopForModelCatalog: async () => ({ installed: false, version: null }),
      ...(options.runtimeLog ? { runtimeLog: options.runtimeLog as unknown as SystemServiceOptions['runtimeLog'] } : {}),
    })
    function files(): Record<string, string> {
      const result: Record<string, string> = {}
      function collect(directory: string): void {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const file = path.join(directory, entry.name)
          if (entry.isDirectory()) collect(file)
          else result[path.relative(root, file)] = fs.readFileSync(file).toString('base64')
        }
      }
      collect(root)
      return result
    }
    return { provider, service, inspectRunning, relayFetch, files, account,
      save: (automatic = true) => service.saveConfig({ provider, apiKey: '', model: 'fixture-model', mode: 'merge' },
        false, undefined, { source: 'account', automatic }) }
  }

  // #941：工具开着也照样跟着换线路，重开它才用上新地址；问它开没开、提示重开是渲染层写完以后的事。
  it.each([
    { label: 'a CLI is open', report: { running: ['codex'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false } },
    { label: 'the CLI state is unknown', report: { running: [], unknown: ['codex'], codexDesktopRunning: false, canRestartCodexDesktop: false } },
    { label: 'Codex desktop is open', report: { running: [], unknown: [], codexDesktopRunning: true, canRestartCodexDesktop: false } },
    { label: 'Codex desktop cannot be checked', report: { running: [], unknown: [], codexDesktopRunning: null, canRestartCodexDesktop: false } },
    { label: 'the process probe fails', report: new Error('fixture process probe failed') },
  ] satisfies Array<{ label: string; report: RunningToolsReport | Error }>)(
    'follows the current line during automatic route migration when $label', async ({ report }) => {
      const f = await automaticRouteFixture({ report })
      await f.save()
      expect(f.inspectRunning).not.toHaveBeenCalled()
      expect(f.service.getConfig(false).providers.codex.actualBaseUrl).toBe('https://xm-direct.solov.cc/v1')
      expect(f.service.getConfig(false).providers.codex.configurationOwnership).toBe('account')
    },
  )

  it.each(['claude', 'codex', 'gemini', 'grok'] satisfies ProviderId[])(
    'moves %s to an explicitly chosen line through an automatic write', async (provider) => {
      const f = await automaticRouteFixture({ provider })
      await f.save()
      expect(f.service.getConfig(false).providers[provider].actualBaseUrl).toBe(relayProviderBaseUrls('solov', 'direct')[provider])
      expect(f.service.getConfig(false).providers[provider].configurationOwnership).toBe('account')
    },
  )

  it('migrates a CLI once auto has settled on a line', async () => {
    const f = await automaticRouteFixture({ routing: createRelayEndpointRoutingSnapshot({}, () => ({ solov: { line: 'direct', settled: true } })) })
    await f.save()
    expect(f.service.getConfig(false).providers.codex.actualBaseUrl).toBe('https://xm-direct.solov.cc/v1')
    expect(f.service.getConfig(false).providers.codex.configurationOwnership).toBe('account')
  })

  it('keeps a recognized line while auto has not settled yet', async () => {
    const f = await automaticRouteFixture({ source: 'direct', routing: createRelayEndpointRoutingSnapshot({}, () => ({ solov: { line: 'primary', settled: false } })) })
    await f.save()
    expect(f.service.getConfig(false).providers.codex.actualBaseUrl).toBe('https://xm-direct.solov.cc/v1')
  })

  it('moves a CLI back to the default line after auto falls back, even while the tool is open', async () => {
    const f = await automaticRouteFixture({ source: 'direct', report: {
      running: ['codex'], unknown: [], codexDesktopRunning: true, canRestartCodexDesktop: false,
    }, routing: createRelayEndpointRoutingSnapshot({}, () => ({ solov: { line: 'primary', settled: true } })) })
    await f.save()
    expect(f.service.getConfig(false).providers.codex.actualBaseUrl).toBe(providerBaseUrls.codex)
    expect(f.service.getConfig(false).providers.codex.configurationOwnership).toBe('account')
  })

  it('moves a CLI still on the retired IP test entry to the direct domain, even while Codex desktop is open', async () => {
    const f = await automaticRouteFixture({ source: 'historical', report: {
      running: [], unknown: [], codexDesktopRunning: true, canRestartCodexDesktop: false,
    } })
    await f.save()
    expect(f.service.getConfig(false).providers.codex.actualBaseUrl).toBe('https://xm-direct.solov.cc/v1')
    expect(f.service.getConfig(false).providers.codex.configurationOwnership).toBe('account')
  })

  // #1159：换线路这一轮沿用客户自己选的那把（account-cli-provisioner 的 keepKeys），空 Key 就是沿用配置里那把。
  it('keeps the configured key when an automatic route migration reuses it', async () => {
    const f = await automaticRouteFixture()
    await f.save()
    expect(f.service.revealApiKey('codex', false)).toBe('sk-migration-fixture')
    expect(f.service.getConfig(false).providers.codex.actualBaseUrl).toBe('https://xm-direct.solov.cc/v1')
  })

  it('logs which line a followed configuration came from and went to, without addresses', async () => {
    const log = vi.fn()
    const f = await automaticRouteFixture({ runtimeLog: { log } })
    await f.save()
    expect(log).toHaveBeenCalledWith('info', 'config', 'route.followed', '工具配置已换到当前连接线路', { provider: 'codex', from: 'primary', to: 'direct', kind: 'tool', mode: 'merge', readback: true })
    expect(JSON.stringify(log.mock.calls)).not.toContain('solov.cc')
  })

  it('refuses an automatic route migration when the account changes during the model query', async () => {
    const f = await automaticRouteFixture()
    const before = f.files()
    f.relayFetch.mockImplementationOnce(async () => {
      f.account.owner = JSON.stringify(['solov', 10])
      return Response.json({ data: [{ id: 'fixture-model' }] })
    })
    await expect(f.save()).rejects.toThrow('账号已变化')
    expect(f.files()).toEqual(before)
  })

  it.each([
    { label: 'manual account configuration', source: 'primary' as const, explicit: true, automatic: false },
    { label: 'ordinary account refresh on the active route', source: 'direct' as const, explicit: true, automatic: true },
    { label: 'a known native route without an explicit line choice', source: 'direct' as const, explicit: false, automatic: true },
  ])('saves $label without asking which tools are open or logging a followed line', async ({ source, explicit, automatic }) => {
    const log = vi.fn()
    const f = await automaticRouteFixture({ source, explicit, report: new Error('must not be used'), runtimeLog: { log } })
    await f.save(automatic)
    expect(f.inspectRunning).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalledWith('info', 'config', 'route.followed', expect.anything(), expect.anything())
  })
})
