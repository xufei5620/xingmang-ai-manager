import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import type { ClaudeDesktopLaunchContext } from './claude-desktop-acceleration'
import type { ExternalClientRuntimeStatus } from './external-client-contract'
import { fixture, removeTemporaryDirectories, selectedKey, selectedModel } from './external-client-service.test-support'
import { buildExternalClientRejectionLogDetail, claudeDesktopStartupCheckAnswered, createExternalClientRouteService, openCodeConfiguredByEnvironment, workBuddyConfiguredByEnvironment } from './external-client-route-service'
import type { SystemServiceOptions } from './system-service'
import { createServiceContext } from './system-service-context'
import * as externalToolConfig from './external-tool-config'
import { createRelayEndpointRoutingSnapshot, type RelayRouteLine } from './relay-sites'

// #1070 第 3 步把三个外部桌面客户端那一段搬成了 createExternalClientRouteService，原来手抄三份的排队收成了
// queueExternalConfigWork。写配置、换线路的全过程仍由 external-client-service.test.ts 经 createSystemService
// 覆盖；这里钉住收拢后的排队：一件一件来，前一件失败不挡后一件，各自拿到自己的结果。

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function createService(fetchAvailableModels: (apiKey: string) => Promise<string[]>, options: SystemServiceOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-external-client-route-service-'))
  temporaryDirectories.push(root)
  const store = new AppSettingsStore(path.join(root, 'settings.json'), root)
  const runtime: NonNullable<SystemServiceOptions['externalClientRuntime']> = {
    scan: vi.fn(async () => []),
    scanOne: vi.fn(),
    install: vi.fn(),
    cancelInstall: vi.fn(() => ({ cancelled: false, reason: '该工具当前没有正在进行的安装。' })),
    launch: vi.fn(async () => ({})),
    stillRunning: vi.fn(async () => null),
  }
  const context = createServiceContext(store, {
    platform: 'linux',
    managerDataDirectory: root,
    providerRoots: { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') },
    externalClientRuntime: runtime,
    ...options,
  })
  return { runtime, context, service: createExternalClientRouteService(context, { fetchAvailableModels }) }
}

describe('workbench Claude Desktop installation', () => {
  const installed: ExternalClientRuntimeStatus = {
    tool: 'claudeDesktop', installed: true, running: false, version: '1.2.3', path: '/Applications/Claude.app',
    installDirectory: '/Applications', installSupported: true, launchSupported: true, detectionError: null, installHint: null,
  }

  it('passes only the install guards, without seeding, configuring, launching or publishing a classic scan', async () => {
    const fetchModels = vi.fn(async () => [])
    const remoteFeatureOff = vi.fn(() => true)
    const inspectClaudeDesktopStoreVirtualization = vi.fn()
    const downloadFetch = vi.fn<typeof fetch>()
    const getExternalClientAccountId = vi.fn(() => null)
    const { service, runtime } = createService(fetchModels, {
      platform: 'darwin', remoteFeatureOff, inspectClaudeDesktopStoreVirtualization, downloadFetch, getExternalClientAccountId,
    })
    const target = { isDestroyed: () => false, send: vi.fn() }
    const assertInstallAllowed = vi.fn()
    const progress = { tool: 'claudeDesktop', phase: 'checking', percent: null, message: '正在检测' } as const
    vi.mocked(runtime.install).mockImplementation(async (_tool, report) => {
      report?.(progress)
      return installed
    })
    await expect(service.installWorkbenchClaudeDesktop(target, assertInstallAllowed)).resolves.toBeUndefined()
    expect(runtime.install).toHaveBeenCalledExactlyOnceWith('claudeDesktop', expect.any(Function), {
      assertInstallAllowed, assertInstallCurrent: expect.any(Function),
    })
    expect(target.send).toHaveBeenCalledExactlyOnceWith('external-clients:install-progress', progress)
    expect(service.getLastExternalClients()).toBeNull()
    for (const call of [runtime.scan, runtime.scanOne, runtime.launch, getExternalClientAccountId, fetchModels,
      inspectClaudeDesktopStoreVirtualization, remoteFeatureOff, downloadFetch]) expect(call).not.toHaveBeenCalled()
  })

  it('binds the synchronous pre-deployment check to the original workbench target', async () => {
    const { service, runtime } = createService(async () => [], { platform: 'win32' })
    let stale = false
    vi.mocked(runtime.install).mockImplementation(async (_tool, _progress, request) => {
      if (!request || !('assertInstallAllowed' in request)) throw new Error('缺少安装检查')
      request.assertInstallCurrent?.()
      stale = true
      request.assertInstallCurrent?.()
      return installed
    })
    await expect(service.installWorkbenchClaudeDesktop({ isDestroyed: () => stale, send: vi.fn() }, vi.fn())).rejects.toThrow('重新检测')
  })

  it.each([{ installed: false }, { path: null }, { detectionError: '检测失败' }, { tool: 'workbuddy' }] as const)(
    'rejects an unconfirmed runtime result (%#)', async (partial) => {
      const { service, runtime } = createService(async () => [], { platform: 'win32' })
      vi.mocked(runtime.install).mockResolvedValueOnce({ ...installed, ...partial })
      await expect(service.installWorkbenchClaudeDesktop({ isDestroyed: () => true, send: vi.fn() }, vi.fn())).rejects.toThrow('无法确认')
    })
})

describe('Claude Desktop account switch with a toolbox menu', () => {
  afterEach(removeTemporaryDirectories)
  const opus = 'claude-opus-5-5'
  const haiku = 'claude-haiku-4-5'
  const fallback = 'claude-sonnet-5'

  async function savedMenu(legacy = false, options: {
    site?: 'solov' | 'solov-api'
    rejectHaiku?: boolean
    startup?: string[]
  } = {}) {
    const f = fixture({ preserveExternalClientAccount: true, site: options.site, nativeClaudePaths: !!options.startup })
    const offered = (models: string[]) => Response.json({ data: models.map(id => ({ id })) })
    if (options.rejectHaiku) {
      const respond = f.relayFetch.getMockImplementation()!
      f.relayFetch.mockImplementation(async (url, init) => {
        if (String(url).endsWith('/v1/messages') && JSON.parse(String(init?.body)).model === haiku) {
          return Response.json({ error: { message: '型号不可用' } }, { status: 400 })
        }
        return respond(url, init)
      })
    }
    f.relayFetch.mockResolvedValueOnce(offered([selectedModel, opus, haiku]))
    const { path: file } = await f.service.configureExternalTool('claudeDesktop', { apiKey: selectedKey, model: selectedModel }, undefined, 'account')
    const before = fs.readFileSync(file, 'utf8')
    const written = options.rejectHaiku ? [selectedModel, opus] : [selectedModel, opus, haiku]
    expect(JSON.parse(before).inferenceModels).toEqual(written.map(name => ({ name })))
    const folder = path.join(f.managerDataDirectory, 'external-clients', 'claude-desktop')
    const marker = path.join(folder, fs.readdirSync(folder).find(name => name.endsWith('.json'))!)
    if (legacy) {
      const { version, profileDirectory, id } = JSON.parse(fs.readFileSync(marker, 'utf8'))
      fs.writeFileSync(marker, JSON.stringify({ version, profileDirectory, id }))
    }
    if (options.startup) {
      f.relayFetch.mockClear().mockResolvedValueOnce(offered(options.startup))
      await f.restart().checkClaudeDesktopModels?.()
      expect(f.relayFetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/v1/models'])
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).inferenceModels).toEqual(options.startup.map(name => ({ name })))
    }
    f.setUser(18)
    f.setSite(options.site === 'solov-api' ? 'solov' : 'solov-api')
    f.relayFetch.mockClear()
    const confirm = (models: string[]) => {
      f.relayFetch.mockResolvedValueOnce(offered(models))
      return f.service.configureExternalTool('claudeDesktop', { apiKey: 'next-fixture', model: selectedModel }, undefined, 'account', { onlyIfAnotherAccount: true })
    }
    return { f, file, before, marker, confirm }
  }

  it.each(['solov', 'solov-api'] as const)('protects a plain model added back after startup pruning on %s', async site => {
    const startup = [selectedModel, opus]
    const { file, before, marker, confirm } = await savedMenu(false, { site, startup })
    fs.writeFileSync(file, before)
    const originalMarker = fs.readFileSync(marker, 'utf8')
    await expect(confirm(startup)).rejects.toThrow('已保留原配置')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    expect(fs.readFileSync(marker, 'utf8')).toBe(originalMarker)
    expect(JSON.parse(originalMarker).savedAlternatives).toEqual([opus])
  })

  it.each(['solov', 'solov-api'] as const)('does not claim a failed probe added by hand to a legacy menu on %s', async site => {
    const { f, file, before, marker, confirm } = await savedMenu(true, { site, rejectHaiku: true })
    const record = path.join(f.managerDataDirectory, 'external-clients', 'claude-desktop-models', path.basename(file))
    expect(JSON.parse(fs.readFileSync(record, 'utf8')).models).toContain(haiku)
    const edited = JSON.parse(before)
    edited.inferenceModels.push({ name: haiku })
    const original = JSON.stringify(edited)
    fs.writeFileSync(file, original)
    const originalMarker = fs.readFileSync(marker, 'utf8')
    await expect(confirm([selectedModel, opus])).rejects.toThrow('已保留原配置')
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
    expect(fs.readFileSync(marker, 'utf8')).toBe(originalMarker)
    expect(f.relayFetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/v1/models'])
  })

  it.each(['solov', 'solov-api'] as const)('keeps an edited default while pruning saved alternatives on %s', async site => {
    const { file, before, marker, confirm } = await savedMenu(false, { site })
    const edited = JSON.parse(before)
    const first = { name: selectedModel, displayName: '常用' }
    edited.inferenceModels[0] = first
    const original = JSON.stringify(edited)
    fs.writeFileSync(file, original)
    const originalMarker = fs.readFileSync(marker, 'utf8')
    const result = await confirm([selectedModel, opus])
    expect(result).toMatchObject({ model: selectedModel, files: [file, marker] })
    expect(result.backups.map(backup => fs.readFileSync(backup, 'utf8'))).toEqual([original, originalMarker])
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).inferenceModels).toEqual([first, { name: opus }])
    expect(JSON.parse(fs.readFileSync(marker, 'utf8')).savedAlternatives).toEqual([opus])
  })

  it.each([
    { offered: [selectedModel, haiku], expected: [selectedModel, haiku] },
    { offered: [selectedModel], expected: [selectedModel] },
    { offered: [opus], expected: [opus] },
    { offered: [fallback], expected: [fallback] },
  ])('switches a saved menu to $expected with one lookup and backs up both changed files', async ({ offered, expected }) => {
    const { f, file, before, marker, confirm } = await savedMenu()
    const originalMarker = fs.readFileSync(marker, 'utf8')
    const result = await confirm(offered)
    expect(result).toMatchObject({ model: expected[0], files: [file, marker], connection: null })
    expect(f.relayFetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/v1/models'])
    expect(result.backups.map(backup => fs.readFileSync(backup, 'utf8'))).toEqual([before, originalMarker])
    expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toEqual({ ...JSON.parse(originalMarker), savedAlternatives: expected.slice(1) })
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).inferenceModels).toEqual(expected.map(name => ({ name })))
    expect(await f.service.scanExternalClient('claudeDesktop')).toMatchObject({ configured: true, model: expected[0] })
  })

  it.each([
    { name: 'claude-fable-5' },
    { name: haiku, displayName: '自选' },
    { name: haiku, options: { enabled: false } },
    haiku,
  ])('does not remove a personal or unrecognized menu entry (%#)', async entry => {
    const { file, before, confirm } = await savedMenu()
    const edited = JSON.parse(before)
    edited.inferenceModels[2] = entry
    const original = JSON.stringify(edited)
    fs.writeFileSync(file, original)
    await expect(confirm([selectedModel, opus])).rejects.toThrow('已保留原配置')
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
    expect(fs.readdirSync(path.dirname(file)).filter(name => name.includes('.bak.'))).toEqual([])
  })

  it('keeps an older menu even with a matching profile and candidate record', async () => {
    const { file, before, marker, confirm } = await savedMenu(true)
    const originalMarker = fs.readFileSync(marker, 'utf8')
    await expect(confirm([selectedModel, opus])).rejects.toThrow('已保留原配置')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    expect(fs.readFileSync(marker, 'utf8')).toBe(originalMarker)
    expect(fs.readdirSync(path.dirname(file)).filter(name => name.includes('.bak.'))).toEqual([])
  })

  it('recognizes a saved menu without relying on a candidate record', async () => {
    const { f, file, before, marker, confirm } = await savedMenu()
    fs.unlinkSync(path.join(f.managerDataDirectory, 'external-clients', 'claude-desktop-models', path.basename(file)))
    const originalMarker = fs.readFileSync(marker, 'utf8')
    const result = await confirm([selectedModel, opus])
    expect(result).toMatchObject({ model: selectedModel, files: [file, marker] })
    expect(result.backups.map(backup => fs.readFileSync(backup, 'utf8'))).toEqual([before, originalMarker])
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).inferenceModels).toEqual([{ name: selectedModel }, { name: opus }])
  })

  it('rolls the profile back if updating the saved alternatives fails', async () => {
    const { file, before, marker, confirm } = await savedMenu()
    const originalMarker = fs.readFileSync(marker, 'utf8')
    const rename = fs.renameSync.bind(fs)
    let profileChanged = false
    const failure = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === marker) {
        profileChanged = fs.readFileSync(file, 'utf8') !== before
        throw new Error('模拟归属记录写入失败')
      }
      rename(from, to)
    })
    try {
      await expect(confirm([selectedModel, opus])).rejects.toThrow('原配置已保留或恢复')
    } finally {
      failure.mockRestore()
    }
    expect(profileChanged).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    expect(fs.readFileSync(marker, 'utf8')).toBe(originalMarker)
  })

  it.each([true, false])('still recognizes its remaining entries after switching and restarting (pruned at startup=%s)', async pruned => {
    const { f, file, confirm } = await savedMenu(false, pruned ? { startup: [selectedModel, opus] } : {})
    await confirm([selectedModel, opus])
    f.setUser(19)
    f.relayFetch.mockResolvedValueOnce(Response.json({ data: [{ id: selectedModel }] }))
    const switched = await f.restart().configureExternalTool('claudeDesktop', { apiKey: 'third-fixture', model: selectedModel },
      undefined, 'account', { onlyIfAnotherAccount: true })
    expect(switched.model).toBe(selectedModel)
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).inferenceModels).toEqual([{ name: selectedModel }])
  })

  it('switches a fully supported legacy menu without claiming its entries after a restart', async () => {
    const { f, file, marker, confirm } = await savedMenu(true)
    const originalMarker = fs.readFileSync(marker, 'utf8')
    const result = await confirm([selectedModel, opus, haiku])
    expect(result.files).toEqual([file])
    const before = fs.readFileSync(file, 'utf8')
    expect(JSON.parse(before).inferenceModels).toEqual([selectedModel, opus, haiku].map(name => ({ name })))
    f.setUser(19)
    f.relayFetch.mockResolvedValueOnce(Response.json({ data: [{ id: selectedModel }] }))
    await expect(f.restart().configureExternalTool('claudeDesktop', { apiKey: 'third-fixture', model: selectedModel },
      undefined, 'account', { onlyIfAnotherAccount: true })).rejects.toThrow('已保留原配置')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    expect(fs.readFileSync(marker, 'utf8')).toBe(originalMarker)
  })

  it('leaves an older menu alone if its record belongs to a different key', async () => {
    const { f, file, before, confirm } = await savedMenu(true)
    const record = path.join(f.managerDataDirectory, 'external-clients', 'claude-desktop-models', path.basename(file))
    const saved = JSON.parse(fs.readFileSync(record, 'utf8'))
    fs.writeFileSync(record, JSON.stringify({ ...saved, key: 'different' }))
    await expect(confirm([selectedModel])).rejects.toThrow('已保留原配置')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  })

  it('does not claim a model the customer added back after the previous switch', async () => {
    const { f, file, confirm } = await savedMenu()
    await confirm([selectedModel, opus])
    const edited = JSON.parse(fs.readFileSync(file, 'utf8'))
    edited.inferenceModels.push({ name: haiku })
    const content = JSON.stringify(edited)
    fs.writeFileSync(file, content)
    f.setUser(19)
    f.relayFetch.mockResolvedValueOnce(Response.json({ data: [{ id: selectedModel }, { id: opus }] }))
    await expect(f.restart().configureExternalTool('claudeDesktop', { apiKey: 'third-fixture', model: selectedModel },
      undefined, 'account', { onlyIfAnotherAccount: true })).rejects.toThrow('已保留原配置')
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
  })

  it('preserves a personal edit made while looking up a narrower offer', async () => {
    const { f, file, before, confirm } = await savedMenu()
    const edited = JSON.parse(before)
    edited.inferenceModels[2].displayName = '保留这项'
    const content = JSON.stringify(edited)
    f.relayFetch.mockImplementationOnce(async () => {
      fs.writeFileSync(file, content)
      return Response.json({ data: [{ id: selectedModel }] })
    })
    await expect(confirm([selectedModel])).rejects.toThrow(/已变化|修改|重新检测/)
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    expect(fs.readdirSync(path.dirname(file)).filter(name => name.includes('.bak.'))).toEqual([])
  })
})

describe('external clients follow the route in the main process', () => {
  afterEach(() => vi.restoreAllMocks())

  // 两站的文件改写、备份由 external-client-service.route-follow.test.ts 覆盖。这里把盘点、配置和归属换成
  // 替身，让会话重建、路线变化和关机正好落在异步检查与写文件之间。
  function headlessFixture() {
    const line: RelayRouteLine = { line: 'direct', settled: true }
    const session = { owner: 'account-17' as string | null, revision: 1, site: 'solov', current: true }
    const fetchAvailableModels = vi.fn(async () => ['test-model'])
    const readCurrentManagedCliKeys = vi.fn(async () => [])
    const externalClientsChanged = vi.fn()
    const runAccountWork = vi.fn((task: () => Promise<unknown>) => task())
    const routeTimers: { callback: () => void; delayMs: number }[] = []
    const { context, runtime, service } = createService(fetchAvailableModels, {
      getRelaySiteId: () => session.site,
      getExternalClientAccountId: () => session.owner,
      getExternalClientSessionRevision: () => session.revision,
      relayEndpointRouting: createRelayEndpointRoutingSnapshot({}, () => ({ solov: line })),
      readCurrentManagedCliKeys,
      runAccountWork: runAccountWork as <T>(task: () => Promise<T>) => Promise<T>,
      onExternalClientsChanged: externalClientsChanged,
      scheduleToolRoute: (callback, delayMs) => {
        const timer = { callback, delayMs }
        routeTimers.push(timer)
        return () => { if (routeTimers.includes(timer)) routeTimers.splice(routeTimers.indexOf(timer), 1) }
      },
    })
    const workbuddy: ExternalClientRuntimeStatus = {
      tool: 'workbuddy', installed: true, running: false, detectionError: null, version: null,
      path: 'WorkBuddy', installDirectory: null, installHint: null, installSupported: true, launchSupported: true,
    }
    vi.mocked(runtime.scan).mockImplementation(async () => [{ ...workbuddy }, { ...workbuddy, tool: 'opencode' }])
    const recorded = vi.spyOn(context.externalOwnership, 'recorded').mockReturnValue(true)
    const matches = vi.spyOn(context.externalOwnership, 'matches').mockImplementation((_tool, _owner, url) => url === 'https://xm.solov.cc/v1')
    const rewrite = vi.spyOn(context.externalOwnership, 'rewrite').mockResolvedValue(undefined)
    vi.spyOn(externalToolConfig, 'inspectExternalToolConnection').mockReturnValue({
      configurationSource: 'other', configured: false, configurationError: null, model: 'test-model',
    })
    vi.spyOn(externalToolConfig, 'resolveExternalToolProbeCredential').mockImplementation((_tool, _platform, _roots, url, belongs) =>
      url === 'https://xm.solov.cc/v1' && belongs?.('sk-test') ? { apiKey: 'sk-test', model: 'test-model' } : null)
    const write = vi.spyOn(externalToolConfig, 'followExternalToolRoute').mockResolvedValue({ path: '', files: [], backups: [], supportsRelay: true })
    const follow = () => service.followExternalClientRoutesNow(() => session.current)
    return { service, runtime, session, line, workbuddy, fetchAvailableModels, readCurrentManagedCliKeys, runAccountWork, follow, recorded,
      matches, write, rewrite, externalClientsChanged, routeTimers }
  }

  it('checks active clients only, without reading or changing managed keys', async () => {
    const f = headlessFixture()
    await f.follow()
    expect(f.write).toHaveBeenCalledTimes(1)
    expect(f.write.mock.calls[0][0]).toBe('workbuddy')
    expect(f.rewrite).toHaveBeenCalledWith('workbuddy', f.session.owner, 'https://xm-direct.solov.cc/v1', 'sk-test')
    expect(f.readCurrentManagedCliKeys).not.toHaveBeenCalled()
  })

  it('keeps the main-process cancellation guard when the window rereads a pending client', async () => {
    const f = headlessFixture()
    f.workbuddy.running = true
    await f.follow()
    expect(f.externalClientsChanged).toHaveBeenCalledTimes(1)
    await f.service.scanExternalClients()
    expect(f.routeTimers).toHaveLength(1)
    f.session.current = false
    f.routeTimers.splice(0)[0].callback()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.runtime.stillRunning).not.toHaveBeenCalled()
    expect(f.routeTimers).toEqual([])
  })

  it('clears the pending hint when the active route goes back before the client quits', async () => {
    const f = headlessFixture()
    f.workbuddy.running = true
    await f.follow()
    expect(f.routeTimers).toHaveLength(1)
    f.line.line = 'primary'
    await f.follow()
    expect(f.routeTimers).toEqual([])
    expect(f.externalClientsChanged).toHaveBeenCalledTimes(2)
    expect(f.fetchAvailableModels).not.toHaveBeenCalled()
    expect(f.write).not.toHaveBeenCalled()
  })

  it('checks again after exit without following keys or reviving a cancelled timer', async () => {
    const f = headlessFixture()
    f.workbuddy.running = true
    await f.follow()
    await f.follow()
    expect(f.routeTimers).toHaveLength(1)
    expect(f.write).not.toHaveBeenCalled()
    expect(f.externalClientsChanged).toHaveBeenCalledTimes(1)
    const { callback } = f.routeTimers.splice(0)[0]
    f.workbuddy.running = false
    vi.mocked(f.runtime.stillRunning!).mockResolvedValue(false)
    callback()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.write).toHaveBeenCalledTimes(1)
    expect(f.routeTimers).toEqual([])
    callback()
    expect(f.runtime.stillRunning).toHaveBeenCalledTimes(1)
    expect(f.readCurrentManagedCliKeys).not.toHaveBeenCalled()
  })

  it('checks a client that quit as tracked account work', async () => {
    const f = headlessFixture()
    f.workbuddy.running = true
    await f.follow()
    f.workbuddy.running = false
    vi.mocked(f.runtime.stillRunning!).mockResolvedValue(false)
    f.runAccountWork.mockClear()
    f.routeTimers.splice(0)[0].callback()
    await vi.waitFor(() => expect(f.write).toHaveBeenCalledTimes(1))
    expect(f.runAccountWork).toHaveBeenCalledTimes(1)
    await f.runAccountWork.mock.results[0].value
    expect(f.routeTimers).toEqual([])
  })

  it('does not start a scan without a current session, a settled route and active client ownership', async () => {
    const f = headlessFixture()
    f.line.settled = false
    await f.follow()
    f.line.settled = true
    f.session.current = false
    await f.follow()
    f.session.current = true
    f.session.owner = null
    await f.follow()
    f.session.owner = JSON.stringify(['solov', 18])
    f.recorded.mockImplementation((tool) => tool === 'opencode')
    await f.follow()
    expect(f.runtime.scan).not.toHaveBeenCalled()
    expect(f.fetchAvailableModels).not.toHaveBeenCalled()
    expect(f.readCurrentManagedCliKeys).not.toHaveBeenCalled()
    expect(f.write).not.toHaveBeenCalled()
  })

  it.each(['revision', 'account', 'site', 'line', 'cancel', 'dispose', 'ownership'])('abandons a pending write after a change to %s', async (change) => {
    const f = headlessFixture()
    f.fetchAvailableModels.mockImplementationOnce(async () => {
      if (change === 'revision') f.session.revision++
      if (change === 'account') f.session.owner = JSON.stringify(['solov', 18])
      if (change === 'site') f.session.site = 'solov-api'
      if (change === 'line') f.line.line = 'primary'
      if (change === 'cancel') f.session.current = false
      if (change === 'dispose') f.service.cancelPendingExternalRouteRecheck()
      if (change === 'ownership') f.matches.mockReturnValue(false)
      return ['test-model']
    })
    await f.follow()
    expect(f.fetchAvailableModels).toHaveBeenCalledTimes(1)
    expect(f.write).not.toHaveBeenCalled()
    expect(f.readCurrentManagedCliKeys).not.toHaveBeenCalled()
    expect(f.rewrite).not.toHaveBeenCalled()
    expect(f.externalClientsChanged).not.toHaveBeenCalled()
    expect(f.routeTimers).toEqual([])
  })

  it.each(['revision', 'line', 'cancel', 'dispose'])('drops a pending exit check when %s changes during the process probe', async (change) => {
    const f = headlessFixture()
    const desktop = f.workbuddy
    desktop.running = true
    await f.follow()
    const scans = vi.mocked(f.runtime.scan).mock.calls.length
    expect(f.routeTimers).toHaveLength(1)
    vi.mocked(f.runtime.stillRunning!).mockImplementationOnce(async () => {
      desktop.running = false
      if (change === 'revision') f.session.revision++
      if (change === 'line') f.line.line = 'primary'
      if (change === 'cancel') f.session.current = false
      if (change === 'dispose') f.service.cancelPendingExternalRouteRecheck()
      return false
    })
    f.routeTimers.splice(0)[0].callback()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.runtime.stillRunning).toHaveBeenCalledTimes(1)
    expect(f.runtime.scan).toHaveBeenCalledTimes(scans)
    expect(f.write).not.toHaveBeenCalled()
    expect(f.routeTimers).toEqual([])
  })
})

describe('external client route service', () => {
  it('runs config writes one at a time and lets the next one run after a failure', async () => {
    let releaseModels!: (models: string[]) => void
    const fetchAvailableModels = vi.fn(() => new Promise<string[]>((resolve) => { releaseModels = resolve }))
    const { service } = createService(fetchAvailableModels)
    const settled: string[] = []

    const first = service.configureExternalTool('opencode', { apiKey: 'sk-first', model: 'gpt-fixture' })
      .catch((error: unknown) => { settled.push(`first:${(error as Error).message}`) })
    const second = service.configureExternalTool('workbuddy', { apiKey: 'sk-second', model: '' })
      .catch((error: unknown) => { settled.push(`second:${(error as Error).message}`) })
    await vi.waitFor(() => expect(fetchAvailableModels).toHaveBeenCalledTimes(1))
    expect(settled).toEqual([])

    releaseModels([])
    await Promise.all([first, second])

    expect(settled).toEqual(['first:当前密钥不支持所选模型，请重新检测', 'second:请选择有效模型'])
    expect(fetchAvailableModels).toHaveBeenCalledTimes(1)
  })

  it('hands launching and cancelling a client to the runtime', async () => {
    const { runtime, service } = createService(async () => [])
    vi.mocked(runtime.launch).mockResolvedValueOnce({ preparationSkipped: 'elevated' })

    await expect(service.launchExternalClient('claudeDesktop')).resolves.toEqual({ preparationSkipped: 'elevated' })
    expect(service.cancelExternalClientInstall('opencode')).toEqual({ cancelled: false, reason: '该工具当前没有正在进行的安装。' })

    expect(runtime.launch).toHaveBeenCalledWith('claudeDesktop')
    expect(runtime.cancelInstall).toHaveBeenCalledWith('opencode')
  })

  // #1373: Claude Desktop downloads its components from the official site on first
  // use, so the line has to be up before it starts.
  it('connects acceleration before launching Claude Desktop, and only for Claude Desktop', async () => {
    const order: string[] = []
    const prepareClaudeDesktopLaunch = vi.fn(async (_context: ClaudeDesktopLaunchContext) => { order.push('prepare') })
    const { runtime, service } = createService(async () => [], { prepareClaudeDesktopLaunch })
    vi.mocked(runtime.launch).mockImplementation(async () => { order.push('launch'); return {} })

    await service.launchExternalClient('claudeDesktop')
    await service.launchExternalClient('opencode')

    expect(order).toEqual(['prepare', 'launch', 'launch'])
    expect(prepareClaudeDesktopLaunch).toHaveBeenCalledOnce()
    // This runtime never says where it found the client, so whether it runs cannot be told yet.
    await expect(prepareClaudeDesktopLaunch.mock.calls[0][0].isDesktopRunning()).resolves.toBeNull()
  })

  it('still opens Claude Desktop when acceleration fails, and counts it gone after a launch that failed', async () => {
    const prepareClaudeDesktopLaunch = vi.fn(async (_context: ClaudeDesktopLaunchContext) => { throw new Error('helper down') })
    const { runtime, service } = createService(async () => [], { prepareClaudeDesktopLaunch })

    await service.launchExternalClient('claudeDesktop')
    expect(runtime.launch).toHaveBeenCalledWith('claudeDesktop')

    vi.mocked(runtime.launch).mockRejectedValueOnce(new Error('尚未检测到客户端，请先安装并重新检测'))
    await expect(service.launchExternalClient('claudeDesktop')).rejects.toThrow('尚未检测到客户端')
    await expect(prepareClaudeDesktopLaunch.mock.calls[1][0].isDesktopRunning()).resolves.toBe(false)
    expect(runtime.stillRunning).not.toHaveBeenCalled()
  })

  it('counts OpenCode as configured by the customer when environment variables point its config elsewhere', () => {
    expect(openCodeConfiguredByEnvironment({})).toBe(false)
    expect(openCodeConfiguredByEnvironment({ XDG_DATA_HOME: path.join(os.tmpdir(), 'xdg-data') })).toBe(false)
    for (const env of [{ OPENCODE_CONFIG: '/custom/opencode.json' }, { OPENCODE_CONFIG_DIR: '/custom' }, { OPENCODE_CONFIG_CONTENT: '{}' }]) {
      expect(openCodeConfiguredByEnvironment(env), JSON.stringify(env)).toBe(true)
    }
    // XDG_DATA_HOME 不是完整路径：看不准它把登录凭据放在哪，当客户自己配过（D7）。
    expect(openCodeConfiguredByEnvironment({ XDG_DATA_HOME: 'relative/data' })).toBe(true)
  })
})

describe('WorkBuddy found but not taken (2026-11-18)', () => {
  it('leaves WorkBuddy alone when the customer moved its configuration with an environment variable', () => {
    expect(workBuddyConfiguredByEnvironment({})).toBe(false)
    expect(workBuddyConfiguredByEnvironment({ WORKBUDDY_CONFIG_DIR: '  ' })).toBe(false)
    expect(workBuddyConfiguredByEnvironment({ WORKBUDDY_CONFIG_DIR: 'D:\\WorkBuddyData' })).toBe(true)
    expect(workBuddyConfiguredByEnvironment({ WORKBUDDY_DATA_FOLDER_NAME: '.workbuddy-test' })).toBe(true)
  })

  it('logs install records it did not take with the home folder masked', () => {
    const home = 'C:\\Users\\张三'
    expect(buildExternalClientRejectionLogDetail([{ tool: 'workbuddy', path: `${home}\\AppData\\Local\\WorkBuddy\\WorkBuddy.exe`, reason: 'reparse' }], home)).toEqual({
      rejected: [{ tool: 'workbuddy', path: '%USERPROFILE%\\AppData\\Local\\WorkBuddy\\WorkBuddy.exe', reason: 'reparse' }],
    })
  })
})

// yoyo 2026-12-14：保存 Claude Desktop 时刚试通过的型号，保存后的复测不再给它发第二条。
describe('claudeDesktopStartupCheckAnswered', () => {
  const answered = { apiKey: 'sk-saved', models: ['claude-sonnet-5-5', 'claude-haiku-5-5'] }

  it('skips the launch-check model only when the same key just answered with it', () => {
    expect(claudeDesktopStartupCheckAnswered({ apiKey: 'sk-saved', startupCheckModel: 'claude-haiku-5-5' }, answered)).toBe(true)
  })

  it('still asks when the key read back is another one, the model was not tried, or nothing was tried', () => {
    expect(claudeDesktopStartupCheckAnswered({ apiKey: 'sk-other', startupCheckModel: 'claude-haiku-5-5' }, answered)).toBe(false)
    expect(claudeDesktopStartupCheckAnswered({ apiKey: 'sk-saved', startupCheckModel: 'claude-haiku-4-5' }, answered)).toBe(false)
    expect(claudeDesktopStartupCheckAnswered({ apiKey: 'sk-saved', startupCheckModel: 'claude-haiku-5-5' }, undefined)).toBe(false)
    expect(claudeDesktopStartupCheckAnswered({ apiKey: 'sk-saved', startupCheckModel: null }, answered)).toBe(false)
  })
})
