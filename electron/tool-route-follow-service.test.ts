import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { providerConfigPaths, saveProviderConfig } from './config-files'
import { createRelayEndpointRoutingSnapshot, relayProviderBaseUrls } from './relay-sites'
import type { SystemServiceOptions } from './system-service'
import { createServiceContext } from './system-service-context'
import { toolConfigIdentity } from './tool-config-ownership'
import { createToolRouteFollowService, supportsAccountRoute } from './tool-route-follow-service'
import { migrateLegacyManualSourceMarkers } from './tool-route-source-marker'

// #1070 第 3 步把换线路定点改写工具配置那一段搬成了 createToolRouteFollowService。改写、重试、回头核对的全过程
// 仍由 system-service-tool-route.test.ts 经 createSystemService 覆盖；这里钉住搬家新接上的那几处：没有账号归属时
// 一个都不碰，退出时连外部客户端那边的定时一起撤。

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function createService(options: SystemServiceOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-tool-route-follow-service-'))
  temporaryDirectories.push(root)
  const store = new AppSettingsStore(path.join(root, 'settings.json'), root)
  const context = createServiceContext(store, {
    platform: 'linux',
    managerDataDirectory: root,
    providerRoots: { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') },
    ...options,
  })
  const cancelPendingExternalRouteRecheck = vi.fn()
  const inspectRunningTools = vi.fn(async () => ({ running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false }))
  const mergeToolRouteLocked = vi.fn()
  const codexRouteRewritten = vi.fn()
  const service = createToolRouteFollowService(context, {
    inspectRunningTools, cancelPendingExternalRouteRecheck, mergeToolRouteLocked, codexRouteRewritten,
  })
  return { service, context, cancelPendingExternalRouteRecheck, mergeToolRouteLocked, codexRouteRewritten }
}

describe('tool route follow service', () => {
  it.each(['direct', 'primary'] as const)('keeps an old revert on %s until the manual marker arrives, without delaying another tool', async (target) => {
    const owner = JSON.stringify(['solov', 42])
    const { service, context } = createService({
      getExternalClientAccountId: () => owner, getExternalClientSessionRevision: () => 1,
      getRelaySiteId: () => 'solov',
      relayEndpointRouting: createRelayEndpointRoutingSnapshot({}, () => ({ solov: { line: target, settled: true } })),
      scheduleToolRoute: () => () => {},
    })
    const { providerRoots, configOwnership, toolRouteFollow, inspectNativeProviderConfig } = context
    const primary = relayProviderBaseUrls('solov', 'primary')
    const direct = relayProviderBaseUrls('solov', 'direct')
    saveProviderConfig('codex', 'fixture-key', 'fixture-model', 'reset', providerRoots, {}, primary)
    const original = inspectNativeProviderConfig('codex')
    const previous = { ...original, actualBaseUrl: direct.codex }
    await configOwnership.write('codex', previous, 'account', owner, 9)
    const oldRecord = { revertIdentity: toolConfigIdentity(original), originalKept: true }
    await toolRouteFollow.write({ version: 1, providers: { codex: oldRecord } })
    const files = providerConfigPaths('codex', providerRoots)
    const bytes = () => files.map((file) => fs.readFileSync(file))
    const before = bytes()
    saveProviderConfig('claude', 'another-key', 'fixture-model', 'reset', providerRoots, {}, target === 'primary' ? direct : primary)
    await configOwnership.write('claude', inspectNativeProviderConfig('claude'), 'account', owner)

    const source = () => configOwnership.read('codex', inspectNativeProviderConfig('codex'), owner)
    expect(source()).toBe('changed')
    expect(await service.followToolRoutes({ reason: 'startup', providers: ['codex', 'claude'] })).toEqual({ rewritten: ['claude'] })
    for (const reason of ['route-changed', 'verify', 'retry'] as const) {
      expect(await service.followToolRoutes({ reason, providers: ['codex'] })).toEqual({ rewritten: [] })
    }
    expect(source()).toBe('changed')
    expect(toolRouteFollow.read().providers.codex).toEqual(oldRecord)
    await migrateLegacyManualSourceMarkers(context, [{ provider: 'codex', siteId: 'solov' }])
    expect(source()).toBe('manual')
    expect(configOwnership.read('codex', previous, owner)).toBe('account')
    expect(bytes()).toEqual(before)
  })

  it.each(['startup', 'session change'] as const)('forgets a successful targeted rewrite after a %s', async (boundary) => {
    const owner = JSON.stringify(['solov', 42])
    let revision = 1
    const { service, context, codexRouteRewritten } = createService({
      getExternalClientAccountId: () => owner, getExternalClientSessionRevision: () => revision,
      getRelaySiteId: () => 'solov',
      relayEndpointRouting: createRelayEndpointRoutingSnapshot({}, () => ({ solov: { line: 'direct', settled: true } })),
      scheduleToolRoute: () => () => {},
    })
    const { providerRoots, configOwnership, inspectNativeProviderConfig } = context
    saveProviderConfig('codex', 'fixture-key', 'fixture-model', 'reset', providerRoots, {}, relayProviderBaseUrls('solov', 'primary'))
    await configOwnership.write('codex', inspectNativeProviderConfig('codex'), 'account', owner)
    const [file] = providerConfigPaths('codex', providerRoots)
    const before = fs.readFileSync(file)
    expect(await service.followToolRoutes({ reason: 'startup', providers: ['codex'] })).toEqual({ rewritten: ['codex'] })
    expect(codexRouteRewritten).toHaveBeenCalledTimes(1)
    fs.writeFileSync(file, before)
    if (boundary === 'session change') revision++
    const reason = boundary === 'startup' ? 'startup' : 'verify'
    expect(await service.followToolRoutes({ reason, providers: ['codex'] })).toEqual({ rewritten: [] })
    expect(codexRouteRewritten).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(file)).toEqual(before)
    expect(configOwnership.read('codex', inspectNativeProviderConfig('codex'), owner)).toBe('changed')
  })

  it.each(['targeted', 'merge'] as const)('skips a protected manual destination before backup, model checks or retries in %s mode', async (mode) => {
    const owner = JSON.stringify(['solov', 42])
    const backup = vi.fn(async () => undefined)
    const schedule = vi.fn(() => () => {})
    const followed = vi.fn()
    const { service, context, mergeToolRouteLocked } = createService({
      getExternalClientAccountId: () => owner, getRelaySiteId: () => 'solov', getToolRouteRewriteMode: () => mode,
      relayEndpointRouting: createRelayEndpointRoutingSnapshot({}, () => ({ solov: { line: 'direct', settled: true } })),
      scheduleToolRoute: schedule, onToolRouteFollowed: followed,
    })
    service.bindToolRouteAccount({ backup })
    const { providerRoots, configOwnership, inspectNativeProviderConfig } = context
    saveProviderConfig('codex', 'fixture-key', 'fixture-model', 'reset', providerRoots, {}, relayProviderBaseUrls('solov', 'primary'))
    const account = inspectNativeProviderConfig('codex')
    const manual = { ...account, actualBaseUrl: relayProviderBaseUrls('solov', 'direct').codex }
    await configOwnership.write('codex', account, 'account', owner, 9)
    await configOwnership.rememberLegacyManualIfMissing('codex', manual, owner, () => manual)

    expect(await service.followToolRoutes({ reason: 'startup', providers: ['codex'] })).toEqual({ rewritten: [] })
    expect(backup).not.toHaveBeenCalled()
    expect(mergeToolRouteLocked).not.toHaveBeenCalled()
    expect(schedule).not.toHaveBeenCalled()
    expect(followed).not.toHaveBeenCalled()
    expect(inspectNativeProviderConfig('codex').actualBaseUrl).toBe(account.actualBaseUrl)
    expect(configOwnership.read('codex', manual, owner)).toBe('manual')
  })

  it('leaves every tool alone while no account owns the configs', async () => {
    const inspectProviderConfig = vi.fn()
    const { service } = createService({ getExternalClientAccountId: () => null, inspectProviderConfig })

    await expect(service.followToolRoutes({ reason: 'route-changed' })).resolves.toEqual({ rewritten: [] })
    expect(inspectProviderConfig).not.toHaveBeenCalled()
  })

  it('also stops the external client check-back when it is disposed', () => {
    const { service, cancelPendingExternalRouteRecheck } = createService()

    service.disposeToolRoutes()
    service.disposeToolRoutes()

    expect(cancelPendingExternalRouteRecheck).toHaveBeenCalledTimes(2)
  })
})

describe('supportsAccountRoute', () => {
  const connected = { hasApiKey: true, matchesRelay: true, codexAuthMode: 'apikey' as const }

  it('checks that an account-owned config can actually use a site key', () => {
    expect(supportsAccountRoute(connected)).toBe(true)
    expect(supportsAccountRoute({ ...connected, hasApiKey: false })).toBe(false)
    expect(supportsAccountRoute({ ...connected, matchesRelay: false })).toBe(false)
    expect(supportsAccountRoute({ ...connected, codexAuthMode: 'chatgpt' })).toBe(false)
    expect(supportsAccountRoute({ ...connected, configBroken: true })).toBe(false)
  })
})
