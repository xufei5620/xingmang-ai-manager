import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import type { ClaudeDesktopLaunchContext } from './claude-desktop-acceleration'
import type { ExternalClientRuntimeStatus } from './external-client-contract'
import { buildExternalClientRejectionLogDetail, claudeDesktopStartupCheckAnswered, createExternalClientRouteService, openCodeConfiguredByEnvironment, workBuddyConfiguredByEnvironment } from './external-client-route-service'
import type { SystemServiceOptions } from './system-service'
import { createServiceContext } from './system-service-context'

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
  return { runtime, service: createExternalClientRouteService(context, { fetchAvailableModels }) }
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
