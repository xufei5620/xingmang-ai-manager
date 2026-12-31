import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { switchAccountSource } from '../account-source-switch'
import type { AccountToolSetup, ToolSetupState } from '../account-tool-setup-service'
import { createAccountWorkGate } from '../account-work-gate'
import { providerBaseUrls, type ActiveProviderId } from '../catalog'
import { macosFolderAccessHintLines } from '../cli-exit-hint'
import { inspectProviderConfig, saveProviderConfig, switchProviderToOfficialAccount, toNativeConfigSummary } from '../config-files'
import { chatGptTokens, providerRoots, removeTemporaryHomes, temporaryHome, testModels } from '../config-files.test-support'
import { createConfigReadCache } from '../config-read-cache'
import { classifyConnectionResponse } from '../connection-check'
import { fixture as externalFixture, removeTemporaryDirectories, selectedKey, selectedModel } from '../external-client-service.test-support'
import { createInstallAccountCheck, InstallAccountGateError, type InstallAccountCheckDependencies } from '../install-account-gate'
import { handOffInstallCancellation, InstallCancellationRegistry, InstallCancelledError } from '../install-cancellation'
import { registerAntigravityHandlers } from '../ipc/handlers/antigravity'
import { createIpcHandlerContext, type IpcHandlerContext } from '../ipc/handlers/context'
import { registerConfigHandlers } from '../ipc/handlers/config'
import { registerExternalClientHandlers } from '../ipc/handlers/external-clients'
import { registerToolHandlers } from '../ipc/handlers/tools'
import type { RendererMessageTarget } from '../system-service'
import { createToolInstallBoard } from '../tool-install-board'
import type { AgentsDomainEvent, AgentToolId, ConversationToolId } from '../ui-bridge/core/agents-contract'
import { agentsDomain } from '../ui-bridge/domains/agents'
import { setPageNamesUi } from '../ui-page-names'
import { createInstallFailureObserver } from '../usage-stats'
import { externalClientProcessIds } from '../external-client-contract'
import { createAgentsService, describeOwnKeyFailure, type ExpiredKeyChoice } from './agents-service'
import { createMacCodexSettings, readToolSettings } from './codex-settings'
import type { DeepSeekDesktopChange, DeepSeekDesktopStatus, DeepSeekDesktopUninstall } from './deepseek-desktop'
import type { HostOperations } from './host-operations'

vi.mock('electron', () => ({ clipboard: {}, shell: {} }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function cli(installed: boolean, extra: object = {}) {
  return { installed, version: installed ? '1.0.0' : null, installDirectory: installed ? '/opt/tools' : null, installSource: 'npm', updateAvailable: false, latestVersion: null, uninstall: { available: installed, reason: null, manualCommand: null }, ...extra }
}

type Handler = (args: readonly unknown[], target: RendererMessageTarget) => unknown

function createFixture(overrides: Record<string, Handler> = {}, window: RendererMessageTarget | null = { isDestroyed: () => false, send: vi.fn() }, extra: Partial<Parameters<typeof createAgentsService>[0]> = {}, launchProject?: HostOperations['launchProject']) {
  const installed = new Set<string>(['claude'])
  const officialProviders: string[] = []
  const cliInstalled = vi.fn(async (provider: ActiveProviderId) => installed.has(provider))
  const scan = vi.fn(async () => ({ clis: Object.fromEntries(['codex', 'claude', 'grok', 'gemini'].map((id) => [id, cli(installed.has(id))])), desktopApps: { codex: cli(installed.has('codex-desktop')) } }) as never)
  let toolsChanged = () => {}
  const config = { workspace: '', providers: Object.fromEntries(['codex', 'claude', 'grok', 'gemini'].map((id) => [id, { hasApiKey: true, matchesRelay: true, configurationOwnership: 'account', model: 'model-a' }])) }
  const handlers: Record<string, Handler> = {
    'config:get': () => config,
    'external-clients:scan': () => [],
    'antigravity:inspect': () => ({ supported: true, cliInstalled: false, desktopInstalled: false, configured: false }),
    'cli:install': ([provider]) => { installed.add(String(provider)) },
    'cli:uninstall': ([provider]) => { installed.delete(String(provider)); return { outcome: 'uninstalled', previousVersion: '1.0.0' } },
    'cli:cancel-install': () => ({ cancelled: true, reason: null }),
    'workspace:choose': () => '/work/project',
    'cli:launch': () => ({}),
    'tools:inspect-running': () => ({ running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false }),
    ...overrides,
  }
  const run = vi.fn(async (channel: string, args: readonly unknown[], target: RendererMessageTarget) => {
    const handler = handlers[channel]
    if (!handler) throw new Error(`unexpected ${channel}`)
    return handler(args, target)
  })
  let revision = 1
  let userId = 7
  const events: AgentsDomainEvent[] = []
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const whenReady = vi.fn<AccountToolSetup['whenReady']>(async () => ({ status: 'ready' }))
  const retry = vi.fn<AccountToolSetup['retry']>(async () => undefined)
  const confirmReplacement = vi.fn<AccountToolSetup['confirmReplacement']>(async () => undefined)
  const setupStates: Record<ActiveProviderId, ToolSetupState> = { claude: { kind: 'ready' }, codex: { kind: 'ready' }, grok: { kind: 'ready' } }
  const confirmExpiredKey = vi.fn<(name: string) => Promise<ExpiredKeyChoice>>(async () => 'cancel')
  const assertInstallAccount = vi.fn<IpcHandlerContext['assertInstallAccount']>(async () => {})
  const installHarness = vi.fn()
  const service = createAgentsService({
    platform: 'win32',
    readSettings: () => null,
    macCodexLaunchTime: async () => 'stopped',
    macCodexSettings: async () => 'unknown',
    homeDirectory: '/home/x',
    launchChoiceDirectory: '',
    confirmAnotherAccount: async () => 'cancel',
    readWorkBuddyOwnModels: async () => [],
    async inspectExternalClient(tool) {
      const statuses = await handlers['external-clients:scan']([], { isDestroyed: () => false, send: vi.fn() })
      return (statuses as import('../external-client-contract').ExternalClientStatus[]).find(entry => entry.tool === tool)!
    },
    operations: { run: run as never, assertInstallAccount, launchProject, confirmNewLaunchWorkspace: async (_target, folder) => folder },
    system: {
      scan, cliInstalled,
      subscribeToolsChanged(listener) { toolsChanged = listener; return () => { toolsChanged = () => {} } },
      officialProviders: () => officialProviders,
      harness: { inspect: async () => ({ installedVersion: null, nodeVersion: null, ready: false }), install: installHarness },
      toolSetup: { whenReady, retry, confirmReplacement, states: () => setupStates },
    },
    captureAccount() {
      const captured = revision
      return { lease: { siteId: 'xm', userId, sessionRevision: captured }, isCurrent: () => captured === revision }
    },
    beginAccountWork: vi.fn(),
    windowTarget: () => window,
    confirmExpiredKey,
    ...extra,
    openDirectory: vi.fn(async () => undefined),
    runtimeLog,
  })
  service.subscribe((event) => events.push(event))
  const statusOf = async (id: AgentToolId) => {
    const result = await service.getSnapshot()
    return result.ok ? result.data.tools.find((tool) => tool.id === id)?.status : undefined
  }
  const notices = () => events.flatMap((event) => (event.type === 'notice' ? [event.message] : []))
  async function ready() {
    await service.getSnapshot()
    await vi.waitFor(async () => expect(await statusOf('claude')).toMatchObject({ kind: 'installed' }))
    await vi.waitFor(() => expect(run.mock.calls.map(([channel]) => channel)).toContain('config:get'))
  }
  return { service, runtimeLog, run, events, notices, statusOf, ready, whenReady, retry, confirmReplacement, setupStates, confirmExpiredKey, assertInstallAccount, installHarness, installed, officialProviders, config, scan, cliInstalled, toolsChanged: () => toolsChanged(), switchUser() { revision += 1; userId += 1; service.accountChanged(true) } }
}

function createCheckedInstallFixture(reads: Pick<InstallAccountCheckDependencies, 'readBalance' | 'readSubscription'>) {
  const install = vi.fn()
  const installAccountCheck = createInstallAccountCheck({
    accountScope: () => 'xm:7', supportsSubscriptions: () => true, sessionSettled: async () => {}, ...reads,
  })
  const handlers: Record<string, Handler> = {
    'external-clients:scan': () => ['claudeDesktop', 'workbuddy'].map((tool) => ({ tool, installed: false })),
  }
  const ctx = createIpcHandlerContext({
    options: {
      installAccountCheck, runtimeLog: { log: vi.fn(), exception: vi.fn() },
      accountService: { getSessionState: vi.fn(), listUsableGroups: vi.fn(), getSubscriptionSelf: vi.fn(), listKeys: vi.fn() },
      systemService: { installCli: install, installCodexDesktop: install, installExternalClient: install },
    } as unknown as IpcHandlerContext['options'],
    startupGate: undefined, accountSessionReady: Promise.resolve(),
    registerTrustedHandler(channel, handler) {
      if (channel === 'cli:install' || channel === 'desktop:install-codex' || channel === 'external-clients:install') {
        handlers[channel] = (args, target) => handler({ sender: target } as Parameters<typeof handler>[0], ...args)
      }
    },
  })
  registerToolHandlers(ctx)
  registerExternalClientHandlers(ctx)
  const gate = createAccountWorkGate({ assertReady() {}, revision: () => 1 })
  const app = createFixture(handlers, undefined, { beginAccountWork: gate.queue })
  app.assertInstallAccount.mockImplementation(ctx.assertInstallAccount)
  app.installHarness.mockImplementation(install)
  onTestFinished(() => { app.service.dispose(); ctx.sensitiveClipboard.dispose() })
  return { ...app, install, installAccountCheck }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('DeepSeek desktop changes', () => {
  const toolId = 'deepseek-desktop'
  const request = { toolIds: [toolId] } as const
  const installed = { supported: true, installed: true, version: '0.4.0-rc.2', path: 'D:\\Apps\\DeepSeek Harness.exe' } as const
  const missing = { supported: true, installed: false } as const

  async function fixture(status: DeepSeekDesktopStatus = missing) {
    const gate = createAccountWorkGate({ assertReady() {}, revision: () => 1 })
    const inspect = vi.fn(async () => status)
    const install = vi.fn<(change: DeepSeekDesktopChange) => Promise<void>>()
    const uninstall = vi.fn<(change: DeepSeekDesktopUninstall) => Promise<void>>()
    const finished = vi.fn()
    const app = createFixture({}, undefined, {
      deepSeekDesktop: { inspect, install, uninstall, launch: vi.fn() },
      beginAccountWork: gate.queue, onInstallFinished: finished,
    })
    onTestFinished(() => app.service.dispose())
    await app.ready()
    return { ...app, inspect, install, uninstall, finished, gate }
  }

  it('installs only on an individual request, reads the real version and never prepares an account', async () => {
    const f = await fixture()
    f.install.mockImplementation(async change => {
      await change.assertAllowed()
      change.report('downloading', 37)
      await change.assertAllowed()
      change.report('installing')
      f.inspect.mockResolvedValue(installed)
    })
    expect(await f.service.install({ toolIds: [toolId, 'codex'] })).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(f.service.activeCount()).toBe(0))
    expect(f.install).not.toHaveBeenCalled()
    expect(f.installed.has('codex')).toBe(true)
    f.whenReady.mockClear()
    f.run.mockClear()
    expect(await f.service.install(request)).toMatchObject({ ok: true })
    await vi.waitFor(async () => expect(await f.statusOf(toolId)).toEqual({ kind: 'installed', version: installed.version, updateVersion: null }))
    expect(f.assertInstallAccount).toHaveBeenCalledTimes(2)
    expect(f.assertInstallAccount).toHaveBeenCalledWith(toolId, f.install.mock.calls[0][0].signal)
    expect(f.whenReady).not.toHaveBeenCalled()
    expect(f.run).not.toHaveBeenCalled()
    expect(f.installHarness).not.toHaveBeenCalled()
    expect(f.notices().at(-1)).toMatch(/DeepSeek 桌面端已安装.*原版.*账号设置/)
    expect(await f.service.install(request)).toMatchObject({ ok: false })
    expect(await f.service.reinstall({ toolId })).toMatchObject({ ok: false })
    expect(await f.service.update({ toolId })).toMatchObject({ ok: false })
    expect(await f.service.setSource({ toolId, source: 'account' })).toMatchObject({ ok: false })
    expect(f.install).toHaveBeenCalledOnce()
  })

  it('refuses an unsupported or inconclusive desktop check even if the installer exists', async () => {
    const f = await fixture({ supported: false })
    expect(await f.service.install(request)).toMatchObject({ ok: false, error: { code: 'NOT_SUPPORTED' } })
    f.inspect.mockRejectedValue(new Error('识别失败'))
    await f.service.recheck()
    await vi.waitFor(async () => expect(await f.statusOf(toolId)).toEqual({ kind: 'unknown' }))
    expect(await f.service.install(request)).toMatchObject({ ok: false })
    expect(f.install).not.toHaveBeenCalled()
    expect(f.assertInstallAccount).not.toHaveBeenCalled()
  })

  it('keeps the card busy until the cancelled download stops, ignores late progress and seals the retry', async () => {
    const f = await fixture()
    const cleaning = deferred<void>()
    const writing = deferred<void>()
    f.install.mockImplementationOnce(async change => {
      change.report('downloading', 42)
      await cleaning.promise
      change.assertCurrent()
    }).mockImplementationOnce(async change => {
      change.report('verifying')
      change.report('installing')
      await writing.promise
      f.inspect.mockResolvedValue(installed)
    })
    expect(await f.service.install(request)).toMatchObject({ ok: true })
    expect(await f.statusOf(toolId)).toMatchObject({ step: 'download', percent: 42, cancellable: true })
    const first = f.install.mock.calls[0][0]
    expect(await f.service.cancelInstall({ toolId })).toMatchObject({ ok: true })
    expect(first.signal.aborted).toBe(true)
    expect(await f.statusOf(toolId)).toMatchObject({ step: 'cancelling', cancellable: false })
    await f.service.install(request)
    expect(f.install).toHaveBeenCalledOnce()
    cleaning.resolve()
    await vi.waitFor(() => expect(f.service.activeCount()).toBe(0))
    expect(f.finished).not.toHaveBeenCalled()
    expect(await f.service.install(request)).toMatchObject({ ok: true })
    first.report('queued')
    expect(await f.statusOf(toolId)).toMatchObject({ kind: 'running', step: 'install', percent: null, cancellable: false })
    expect(await f.service.cancelInstall({ toolId })).toMatchObject({ ok: false, error: { code: 'NOT_CANCELLABLE' } })
    expect(f.install.mock.calls[1][0].signal.aborted).toBe(false)
    writing.resolve()
    await vi.waitFor(() => expect(f.service.activeCount()).toBe(0))
    expect(f.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ succeeded: true }))
  })

  it('detaches a cancelled account check and stops on a second refusal before writing', async () => {
    const f = await fixture()
    const late = deferred<void>()
    const download = vi.fn()
    const write = vi.fn()
    f.assertInstallAccount.mockReturnValueOnce(late.promise).mockResolvedValueOnce().mockRejectedValueOnce(new InstallAccountGateError('recharge'))
    f.install.mockImplementation(async change => {
      await change.assertAllowed()
      download()
      await change.assertAllowed()
      write()
    })
    expect(await f.service.install(request)).toMatchObject({ ok: true })
    expect(f.assertInstallAccount).toHaveBeenCalledOnce()
    await f.service.cancelInstall({ toolId })
    await vi.waitFor(() => expect(f.service.activeCount()).toBe(0))
    await f.service.install(request)
    late.resolve()
    await vi.waitFor(async () => expect(await f.statusOf(toolId)).toMatchObject({ kind: 'failed', task: 'install', title: '余额不足' }))
    expect(download).toHaveBeenCalledOnce()
    expect(write).not.toHaveBeenCalled()
    expect(f.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ succeeded: false }))
    f.switchUser()
    expect(await f.statusOf(toolId)).toEqual({ kind: 'not-installed' })
  })

  it.each(['install', 'uninstall'] as const)('drops a queued %s on an account switch without notifying the next person', async task => {
    const f = await fixture(task === 'install' ? missing : installed)
    const wait = deferred<void>()
    const write = vi.fn()
    f[task].mockImplementation(async change => {
      change.report('queued')
      await wait.promise
      await change.assertAllowed()
      write()
    })
    const result = await (task === 'install' ? f.service.install(request) : f.service.uninstall({ toolId }))
    expect(result).toMatchObject({ ok: true })
    expect(await f.statusOf(toolId)).toMatchObject({ kind: 'waiting', task })
    expect([f.service.activeCount(), f.service.accountBoundCount()]).toEqual([1, 1])
    f.gate.abortQueued()
    expect(f[task].mock.calls[0][0].signal.aborted).toBe(true)
    f.switchUser()
    wait.resolve()
    await vi.waitFor(() => expect(f.service.activeCount()).toBe(0))
    expect(write).not.toHaveBeenCalled()
    expect(f.assertInstallAccount).not.toHaveBeenCalled()
    expect(f.finished).not.toHaveBeenCalled()
    expect(f.notices()).toEqual([])
    expect(await f.statusOf(toolId)).not.toMatchObject({ kind: 'failed' })
  })

  it('lets an installer already writing finish after a switch without sending its result to the next user', async () => {
    const f = await fixture()
    const writing = deferred<void>()
    f.install.mockImplementation(async change => {
      change.report('installing')
      await writing.promise
      f.inspect.mockResolvedValue(installed)
    })
    expect(await f.service.install(request)).toMatchObject({ ok: true })
    // 系统已经接手，退出登录的提示不能再说它会停。
    await vi.waitFor(() => expect([f.service.activeCount(), f.service.accountBoundCount()]).toEqual([1, 0]))
    f.gate.abortQueued()
    f.switchUser()
    expect(f.install.mock.calls[0][0].signal.aborted).toBe(false)
    writing.resolve()
    await vi.waitFor(async () => expect(await f.statusOf(toolId)).toMatchObject({ kind: 'installed', version: installed.version }))
    expect(f.finished).not.toHaveBeenCalled()
    expect(f.notices()).toEqual([])
  })

  it('asks to remove the copy the customer was looking at, even if another one turns up while waiting', async () => {
    const f = await fixture(installed)
    const moved = '安装已变动，请重新检测。'
    const wait = deferred<void>()
    f.uninstall.mockImplementationOnce(async change => {
      change.report('queued')
      await wait.promise
      change.report('checking')
      throw new Error(moved)
    })
    expect(await f.service.uninstall({ toolId })).toMatchObject({ ok: true })
    expect(await f.statusOf(toolId)).toMatchObject({ kind: 'waiting', task: 'uninstall' })
    const other = { ...installed, version: '0.5.0', path: 'E:\\Tools\\DeepSeek Harness.exe' }
    f.inspect.mockResolvedValue(other)
    wait.resolve()
    await vi.waitFor(() => expect(f.notices()).toContain(moved))
    expect(f.uninstall.mock.calls[0][0].confirmed).toEqual({ path: installed.path, version: installed.version })
    await vi.waitFor(async () => expect(await f.statusOf(toolId)).toEqual({ kind: 'installed', version: other.version, updateVersion: null }))
    // 重新看过、再点一次，才轮到现在这一份。
    f.uninstall.mockResolvedValueOnce()
    expect(await f.service.uninstall({ toolId })).toMatchObject({ ok: true })
    expect(f.uninstall.mock.calls[1][0].confirmed).toEqual({ path: other.path, version: other.version })
    await vi.waitFor(() => expect(f.service.activeCount()).toBe(0))
  })

  it('uninstalls only the program, keeping the running-app hint and never checking balance', async () => {
    const f = await fixture(installed)
    const exit = '请先退出 DeepSeek 桌面端，再试一次。'
    const removing = deferred<void>()
    f.uninstall.mockRejectedValueOnce(new Error(exit)).mockImplementationOnce(async change => {
      await change.assertAllowed()
      change.report('installing')
      await removing.promise
      f.inspect.mockResolvedValue(missing)
    })
    expect(await f.service.uninstall({ toolId })).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(f.notices()).toContain(exit))
    expect(await f.statusOf(toolId)).toMatchObject({ kind: 'installed' })
    expect(await f.service.uninstall({ toolId })).toMatchObject({ ok: true })
    await vi.waitFor(async () => expect(await f.statusOf(toolId)).toMatchObject({ task: 'uninstall', step: 'install', cancellable: false }))
    expect(await f.service.cancelInstall({ toolId })).toMatchObject({ ok: false, error: { code: 'NOT_CANCELLABLE' } })
    expect(await f.service.uninstall({ toolId })).toMatchObject({ ok: false, error: { code: 'TOOL_BUSY' } })
    removing.resolve()
    await vi.waitFor(async () => expect(await f.statusOf(toolId)).toEqual({ kind: 'not-installed' }))
    expect(f.notices().at(-1)).toMatch(/已卸载.*设置.*对话/)
    expect(f.assertInstallAccount).not.toHaveBeenCalled()
    expect(f.finished).not.toHaveBeenCalled()
    expect(f.whenReady).not.toHaveBeenCalled()
  })
})

describe('agents service', () => {
  it('waits for a slower DeepSeek desktop check before committing to the CLI fallback', async () => {
    const result = deferred<{ supported: true; installed: true; version: string; path: string }>()
    const desktop = { inspect: vi.fn(() => result.promise), launch: vi.fn(async () => {}) }
    const openDeepSeekTerminal = vi.fn()
    const f = createFixture({}, undefined, { deepSeekDesktop: desktop, openDeepSeekTerminal })
    await f.ready()
    expect(desktop.inspect).toHaveBeenCalledOnce()
    await f.service.launch({ toolId: 'deepseek' })
    result.resolve({ supported: true, installed: true, version: '0.4.0-rc.2', path: 'D:\\Apps\\DeepSeek Harness.exe' })
    await vi.waitFor(() => expect(f.notices()).toEqual(['已打开 DeepSeek 桌面端']))
    expect(desktop.launch).toHaveBeenCalledOnce()
    expect(openDeepSeekTerminal).not.toHaveBeenCalled()
    // The renderer can still be showing its earlier CLI-only snapshot.
    await f.service.launch({ toolId: 'deepseek' })
    await vi.waitFor(() => expect(desktop.launch).toHaveBeenCalledTimes(2))
    expect(f.run.mock.calls.some(([channel]) => channel === 'workspace:choose')).toBe(false)
  })

  it('opens the verified DeepSeek desktop once without choosing a folder or preparing account settings', async () => {
    const opened = deferred<void>()
    const desktop = {
      inspect: vi.fn(async () => ({ supported: true, installed: true, version: '0.4.0-rc.2', path: 'D:\\Apps\\DeepSeek Harness.exe' } as const)),
      launch: vi.fn(() => opened.promise),
    }
    const f = createFixture({}, undefined, { deepSeekDesktop: desktop })
    await f.ready()
    expect(await f.statusOf('deepseek-desktop')).toEqual({ kind: 'installed', version: '0.4.0-rc.2', updateVersion: null })
    const request = { toolId: 'deepseek-desktop' } as const
    expect(await f.service.uninstall(request)).toMatchObject({ ok: false, error: { code: 'NOT_SUPPORTED' } })
    await Promise.all([f.service.launch(request), f.service.launch(request)])
    expect(desktop.launch).toHaveBeenCalledTimes(1)
    opened.reject(new Error('请先核对桌面端的安装位置。'))
    await vi.waitFor(() => expect(f.notices()).toContain('请先核对桌面端的安装位置。'))
    expect(f.run.mock.calls.some(([channel]) => channel === 'workspace:choose')).toBe(false)
    expect(f.whenReady).not.toHaveBeenCalled()
  })

  it('looks again right after a failed open, so a desktop app removed in the system gives way to the CLI', async () => {
    const inspect = vi.fn(async () => ({ supported: true, installed: true, version: '0.4.0-rc.2' as string | null, path: 'D:\\Apps\\DeepSeek Harness.exe' }))
    const desktop = { inspect, launch: vi.fn(async () => { throw new Error('未找到 DeepSeek 桌面端，请安装后重新检测。') }) }
    const f = createFixture({}, undefined, { deepSeekDesktop: desktop as never })
    await f.ready()
    inspect.mockResolvedValue({ supported: true, installed: false } as never)
    await f.service.launch({ toolId: 'deepseek-desktop' })
    await vi.waitFor(async () => expect((await f.statusOf('deepseek-desktop'))?.kind).toBe('not-installed'))
    expect(inspect).toHaveBeenCalledTimes(2)
  })

  it('never installs or configures a DeepSeek desktop through a stale request', async () => {
    const f = createFixture({}, undefined, {
      deepSeekDesktop: { inspect: async () => ({ supported: true, installed: false }), launch: vi.fn() },
    })
    await f.ready()
    const toolId = 'deepseek-desktop'
    expect(await f.service.install({ toolIds: [toolId] })).toMatchObject({ ok: false, error: { code: 'NOT_SUPPORTED' } })
    expect(await f.service.setSource({ toolId, source: 'account' })).toMatchObject({ ok: false })
    expect(await f.service.uninstall({ toolId })).toMatchObject({ ok: false })
    expect(f.installHarness).not.toHaveBeenCalled()
    expect(f.assertInstallAccount).not.toHaveBeenCalled()
  })

  it('hands only the chosen workspace to the original DeepSeek CLI and honors cancellation and account changes', async () => {
    const folder = deferred<string>()
    const choose = vi.fn().mockResolvedValueOnce('/work/first').mockResolvedValueOnce(null).mockReturnValueOnce(folder.promise)
    const openDeepSeekTerminal = vi.fn(async () => {})
    const f = createFixture({ 'workspace:choose': choose }, undefined, { openDeepSeekTerminal })
    const request = { toolId: 'deepseek' } as const
    expect((await f.service.launch(request)).ok).toBe(true)
    await vi.waitFor(() => expect(f.notices()).toContain('已打开 DeepSeek'))
    expect(openDeepSeekTerminal).toHaveBeenCalledWith('/work/first', expect.any(Function), undefined)
    await f.service.launch(request)
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'launch-cancelled')).toBe(true))
    await f.service.launch(request)
    f.switchUser()
    folder.resolve('/work/late')
    await vi.waitFor(() => expect(f.runtimeLog.exception).toHaveBeenCalled())
    expect(openDeepSeekTerminal).toHaveBeenCalledTimes(1)
    expect(f.whenReady).not.toHaveBeenCalled()
  })

  it('counts a failed background install once, but never a cancellation or a successful retry', async () => {
    const observe = vi.fn()
    let failure: Error | null = new Error('EACCES in a private folder')
    const fixture = createFixture({
      'cli:install': (_args, target) => {
        target.send('cli:install-progress', { provider: 'codex', stage: 'download', percent: 10 })
        if (failure) throw failure
        fixture.installed.add('codex')
      },
    }, undefined, { onInstallFailure: createInstallFailureObserver(observe) })
    await fixture.ready()
    for (const error of [failure, new InstallCancelledError(), null]) {
      failure = error
      expect(await fixture.service.install({ toolIds: ['codex'] })).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(fixture.service.activeCount()).toBe(0))
      await fixture.service.getSnapshot()
    }
    expect(observe.mock.calls).toEqual([[{ kind: 'install', target: 'codex', category: 'machine', detail: { step: 'download', reason: 'permission' } }]])
    expect(await fixture.statusOf('codex')).toMatchObject({ kind: 'installed' })
  })

  it.each(['update', 'reinstall'] as const)('keeps the chosen task when a Codex %s download fails', async (action) => {
    const observe = vi.fn()
    const onInstallFinished = vi.fn()
    const fixture = createFixture({
      'cli:install': (_args, target) => {
        target.send('cli:install-progress', { provider: 'codex', stage: 'download', percent: 10 })
        throw new Error('read ECONNRESET')
      },
    }, undefined, { onInstallFailure: createInstallFailureObserver(observe), onInstallFinished })
    fixture.scan.mockResolvedValue({
      clis: { claude: cli(true), codex: cli(true, { updateAvailable: true, latestVersion: '1.1.0' }) },
      desktopApps: { codex: cli(false) },
    } as never)
    await fixture.ready()
    expect(await fixture.statusOf('codex')).toMatchObject({ kind: 'installed', version: '1.0.0', updateVersion: '1.1.0' })
    expect(await fixture.service[action]({ toolId: 'codex' })).toMatchObject({ ok: true })
    const task = action === 'update' ? 'update' : 'install'
    await vi.waitFor(async () => expect(await fixture.statusOf('codex')).toMatchObject({ kind: 'failed', task }))
    expect(onInstallFinished.mock.calls).toEqual([[{ name: 'Codex', task, succeeded: false }]])
    expect(observe.mock.calls).toStrictEqual([[{
      kind: 'install', target: 'codex', category: 'network', detail: { step: 'download', reason: 'interrupted' },
      ...(action === 'update' ? { toolUpdate: true } : {}),
    }]])
  })

  it('installs, waits for the key to be written, then says it is done', async () => {
    const key = deferred<{ status: 'ready' }>()
    const fixture = createFixture({
      'cli:install': (_args, target) => {
        target.send('cli:install-progress', { provider: 'codex', stage: 'download', percent: 30 })
        fixture.installed.add('codex')
      },
    })
    await fixture.ready()
    fixture.whenReady.mockReturnValue(key.promise)
    expect(await fixture.service.install({ toolIds: ['codex'] })).toMatchObject({ ok: true })
    await vi.waitFor(async () => expect(await fixture.statusOf('codex')).toMatchObject({ kind: 'running', step: 'configure', cancellable: false }))
    expect(fixture.events).toContainEqual(expect.objectContaining({ type: 'snapshot-changed', snapshot: expect.objectContaining({ tools: expect.arrayContaining([expect.objectContaining({ id: 'codex', status: expect.objectContaining({ step: 'download', percent: 30 }) })]) }) }))
    expect(fixture.service.activeCount()).toBe(1)
    expect(fixture.notices()).toEqual([])
    key.resolve({ status: 'ready' })
    await vi.waitFor(async () => expect(await fixture.statusOf('codex')).toMatchObject({ kind: 'installed' }))
    expect(fixture.notices()).toEqual(['Codex 已装好，可以开始对话'])
    expect(fixture.service.activeCount()).toBe(0)
  })

  it('keeps a late setup failure with the login that started the installation', async () => {
    const app = createFixture()
    await app.ready()
    const waiting = deferred<Awaited<ReturnType<AccountToolSetup['whenReady']>>>()
    app.whenReady.mockReturnValue(waiting.promise)
    await app.service.install({ toolIds: ['codex'] })
    await vi.waitFor(() => expect(app.whenReady).toHaveBeenCalledWith('codex'))
    app.switchUser()
    waiting.resolve({ status: 'needs-attention', action: 'retry', reason: '请检查原账号' })
    await vi.waitFor(() => expect(app.service.activeCount()).toBe(0))
    expect(app.notices()).toEqual([])
    expect(await app.statusOf('codex')).toMatchObject({ kind: 'installed' })
  })

  it('notices DeepSeek being installed from the home page', async () => {
    let changed = () => {}
    let ready = false
    const inspect = vi.fn(async () => ({ installedVersion: ready ? '0.3.0' : null, nodeVersion: 'v24.22.3', ready }))
    const fixture = createFixture({}, undefined, {
      system: {
        scan: async () => ({ clis: {}, desktopApps: {} }) as never, officialProviders: () => [], harness: { inspect, install: vi.fn() },
        subscribeToolsChanged: (listener) => { changed = listener; return () => undefined },
      },
    })
    await fixture.service.getSnapshot()
    await vi.waitFor(async () => expect(await fixture.statusOf('deepseek')).toEqual({ kind: 'not-installed' }))
    ready = true
    changed()
    await vi.waitFor(async () => expect(await fixture.statusOf('deepseek')).toMatchObject({ kind: 'installed' }))
  })

  // 装完喊一声「工具变了」，写完账号配置又喊一声。慢的电脑上看一遍要好几秒，客户只该等装完那一遍。
  it.each(['install', 'update', 'uninstall'] as const)('shows how an %s ended after a single look at the computer', async (task) => {
    let version = task === 'install' ? null : '1.0.0'
    let changed = () => {}
    const looks: (() => void)[] = []
    let slow = false
    const change = (next: string | null) => { version = next; changed() }
    const fixture = createFixture({
      'cli:install': () => change('1.1.0'),
      'cli:uninstall': () => { change(null); return { outcome: 'uninstalled', previousVersion: '1.0.0' } },
    }, undefined, {
      system: {
        scan: async () => {
          const found = version
          if (slow) await new Promise<void>((resolve) => { looks.push(resolve) })
          return { clis: { claude: cli(found !== null, { version: found, updateAvailable: found === '1.0.0', latestVersion: '1.1.0' }) }, desktopApps: {} } as never
        },
        officialProviders: () => [],
        harness: { inspect: async () => ({ installedVersion: null, nodeVersion: null, ready: false }), install: vi.fn() },
        subscribeToolsChanged: (listener) => { changed = listener; return () => undefined },
        toolSetup: { whenReady: async () => { changed(); return { status: 'ready' } }, retry: vi.fn(), confirmReplacement: vi.fn(), states: () => fixture.setupStates },
      },
    })
    await fixture.service.getSnapshot()
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toMatchObject({ kind: task === 'install' ? 'not-installed' : 'installed' }))
    slow = true
    if (task === 'install') await fixture.service.install({ toolIds: ['claude'] })
    else await fixture.service[task]({ toolId: 'claude' })
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'running', task, cancellable: false }))
    await vi.waitFor(() => expect(looks).toHaveLength(1))
    looks[0]()
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toMatchObject(task === 'uninstall' ? { kind: 'not-installed' } : { kind: 'installed', version: '1.1.0' }))
    for (const finish of looks) finish()
  })

  it.each(['claude', 'codex', 'grok', 'codex-desktop', 'claude-desktop', 'workbuddy'] as const)(
    'honours immediate cancellation during the account check for %s and keeps the next install independent',
    async (toolId) => {
      const checking = deferred<void>()
      const writing = deferred<void>()
      const registry = new InstallCancellationRegistry()
      const install = vi.fn(async () => {
        const handle = registry.begin(toolId)
        handle.seal('正在写入程序文件，无法取消。')
        try { await writing.promise } finally { handle.release() }
      })
      const cancel = vi.fn(() => registry.cancel(toolId))
      const operations: Record<string, Handler> = {
        'external-clients:scan': () => ['claudeDesktop', 'workbuddy'].map((tool) => ({ tool, installed: false })),
      }
      const registerTrustedHandler: IpcHandlerContext['registerTrustedHandler'] = (channel, handler) => {
        if (channel.includes('install') && !channel.includes('uninstall')) {
          operations[channel] = (args, target) => handler({ sender: target } as Parameters<typeof handler>[0], ...args)
        }
      }
      const ctx = {
        registerTrustedHandler, assertInstallAccount: () => checking.promise,
        options: { runtimeLog: { log: vi.fn(), exception: vi.fn() } },
        service: {
          installCli: install, installCodexDesktop: install, installExternalClient: install,
          cancelCliInstall: cancel, cancelCodexDesktopInstall: cancel, cancelExternalClientInstall: cancel,
        },
      } as unknown as IpcHandlerContext
      registerToolHandlers(ctx)
      registerExternalClientHandlers(ctx)
      const app = createFixture(operations)
      app.installed.delete('claude')
      await app.service.getSnapshot()
      await vi.waitFor(async () => expect(await app.statusOf(toolId)).toMatchObject({ kind: 'not-installed' }))
      try {
        expect(await app.service.install({ toolIds: [toolId] })).toMatchObject({ ok: true })
        const result = await app.service.cancelInstall({ toolId })
        expect(app.service.activeCount()).toBe(0)
        expect(await app.statusOf(toolId)).toEqual({ kind: 'not-installed' })
        checking.resolve()
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(install).not.toHaveBeenCalled()
        expect(cancel).not.toHaveBeenCalled()
        expect(result).toMatchObject({ ok: true })
        expect(await app.statusOf(toolId)).toMatchObject({ kind: 'not-installed' })
        expect(app.whenReady).not.toHaveBeenCalled()
        expect(app.notices()).toEqual([])

        await app.service.install({ toolIds: [toolId] })
        await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(1))
        expect(await app.service.cancelInstall({ toolId })).toMatchObject({
          ok: false, error: { code: 'NOT_CANCELLABLE', customerMessage: '正在写入程序文件，无法取消。' },
        })
      } finally {
        checking.resolve()
        writing.resolve()
        await vi.waitFor(() => expect(app.service.activeCount()).toBe(0))
      }
    },
  )

  it('stops a Grok download but explains a cancel that reaches the service after installation', async () => {
    const registry = new InstallCancellationRegistry()
    const download = deferred<void>()
    const configure = deferred<void>()
    const app = createFixture({
      'cli:install': async ([provider], target) => {
        handOffInstallCancellation(target)
        const handle = registry.begin(String(provider))
        try {
          target.send('cli:install-progress', { provider, stage: 'download', percent: 80 })
          await download.promise
          handle.throwIfCancelled()
          app.installed.add(String(provider))
        } finally {
          handle.release()
        }
      },
      'cli:cancel-install': ([provider]) => registry.cancel(String(provider)),
    }, undefined, { platform: 'darwin' })
    await app.ready()
    await app.service.install({ toolIds: ['grok'] })
    expect(await app.statusOf('grok')).toMatchObject({ step: 'download', cancellable: true })
    const cancelled = await app.service.cancelInstall({ toolId: 'grok' })
    download.resolve()
    expect(cancelled.ok).toBe(true)
    await vi.waitFor(() => expect(app.service.activeCount()).toBe(0))
    expect(await app.statusOf('grok')).toEqual({ kind: 'not-installed' })
    expect(app.whenReady).not.toHaveBeenCalled()
    expect(app.notices()).toEqual([])

    app.whenReady.mockImplementationOnce(async () => {
      await configure.promise
      return { status: 'ready' }
    })
    await app.service.install({ toolIds: ['grok'] })
    await vi.waitFor(async () => expect(await app.statusOf('grok')).toMatchObject({ step: 'configure', cancellable: false }))
    const duringSetup = await app.service.cancelInstall({ toolId: 'grok' })
    configure.resolve()
    await vi.waitFor(async () => expect(await app.statusOf('grok')).toMatchObject({ kind: 'installed' }))
    const tooLate = { ok: false, error: { code: 'NOT_CANCELLABLE', customerMessage: '已经装好了，这次没来得及取消。' } }
    const afterSetup = await app.service.cancelInstall({ toolId: 'grok' })
    expect([duringSetup, afterSetup]).toMatchObject([tooLate, tooLate])
    expect(await app.statusOf('grok')).toMatchObject({ kind: 'installed' })
  })

  it('does not turn a manual WorkBuddy install into a failed task, alone or in a batch', async () => {
    const finished = vi.fn()
    const install = vi.fn(async () => { throw new Error('当前系统不支持一键安装') })
    const app = createFixture({
      'external-clients:scan': () => [{ tool: 'workbuddy', installed: false, installSupported: false }],
      'external-clients:install': install,
    }, undefined, { onInstallFinished: finished })
    await app.ready()
    expect(await app.service.install({ toolIds: ['workbuddy'] })).toMatchObject({
      ok: false, error: { code: 'NOT_SUPPORTED', customerMessage: expect.stringContaining('自行安装') },
    })
    expect(await app.service.install({ toolIds: ['workbuddy', 'codex'] })).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(app.service.activeCount()).toBe(0))
    expect(install).not.toHaveBeenCalled()
    expect(await app.statusOf('workbuddy')).toEqual({ kind: 'not-installed' })
    expect(finished).toHaveBeenCalledExactlyOnceWith({ name: 'Codex', task: 'install', succeeded: true })
  })

  it.each(['antigravity', 'antigravity-desktop'] as const)('cancels only the current %s download and refuses to interrupt its installer', async (toolId) => {
    const operations: Record<string, Handler> = {}
    const registerTrustedHandler: IpcHandlerContext['registerTrustedHandler'] = (channel, handler) => {
      if (channel === 'antigravity:install') operations[channel] = (args, target) => handler({ sender: target } as Parameters<typeof handler>[0], ...args)
    }
    const checking = deferred<void>()
    const writing = deferred<void>()
    const finished = vi.fn()
    const signals: AbortSignal[] = []
    const install = vi.fn(async (target: string, _resolve: unknown, report: (event: object) => void, signal?: AbortSignal) => {
      if (!signal) throw new Error('没有收到取消信号')
      signals.push(signal)
      report({ target, phase: 'downloading', percent: 42 })
      if (signals.length === 1) {
        await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      } else {
        report({ target, phase: 'installing', percent: null })
        await writing.promise
        throw new Error('安装程序出现错误')
      }
    })
    registerAntigravityHandlers({
      registerTrustedHandler, assertInstallAccount: () => checking.promise,
      options: {}, service: { antigravity: { install, bindFollowKey: vi.fn() } },
    } as unknown as IpcHandlerContext, { confirmNewLaunchWorkspace: vi.fn() })
    const app = createFixture(operations, undefined, { onInstallFinished: finished })
    await app.ready()
    try {
      await app.service.install({ toolIds: [toolId] })
      expect(await app.service.cancelInstall({ toolId })).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(app.service.activeCount()).toBe(0))
      checking.resolve()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(install).not.toHaveBeenCalled()
      await app.service.install({ toolIds: [toolId] })
      await vi.waitFor(async () => expect(await app.statusOf(toolId)).toMatchObject({ step: 'download', percent: 42, cancellable: true }))
      expect(await app.service.cancelInstall({ toolId })).toMatchObject({ ok: true })
      await vi.waitFor(async () => expect(await app.statusOf(toolId)).toEqual({ kind: 'not-installed' }))
      expect(signals[0].aborted).toBe(true)
      expect(finished).not.toHaveBeenCalled()
      expect(app.notices()).toEqual([])
      await app.service.install({ toolIds: [toolId] })
      await vi.waitFor(async () => expect(await app.statusOf(toolId)).toMatchObject({ step: 'install', cancellable: false }))
      expect(await app.service.cancelInstall({ toolId })).toMatchObject({ ok: false, error: { code: 'NOT_CANCELLABLE', customerMessage: '正在安装，请稍等。' } })
      expect(signals[1].aborted).toBe(false)
      writing.resolve()
      await vi.waitFor(async () => expect(await app.statusOf(toolId)).toMatchObject({ kind: 'failed', detail: '安装程序出现错误' }))
      expect(finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ succeeded: false }))
    } finally {
      checking.resolve()
      writing.resolve()
      app.service.dispose()
    }
  })

  it.each(['claude', 'codex', 'grok', 'codex-desktop', 'claude-desktop', 'workbuddy', 'deepseek'] as const)(
    'checks the balance again for %s when the cancelled refusal arrives during the retry',
    async (toolId) => {
      const old = deferred<number>()
      const fresh = deferred<number>()
      const readBalance = vi.fn(async () => ({ quota: await fresh.promise, quotaPerUnit: 500_000 }))
        .mockImplementationOnce(async () => ({ quota: await old.promise, quotaPerUnit: 500_000 }))
      const app = createCheckedInstallFixture({ readBalance, readSubscription: async () => ({ billingPreference: null, activeSubscriptions: [] }) })
      app.installed.delete('claude')
      await app.service.getSnapshot()
      await vi.waitFor(async () => expect(await app.statusOf(toolId)).toEqual({ kind: 'not-installed' }))
      expect(await app.service.install({ toolIds: [toolId] })).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(readBalance).toHaveBeenCalledTimes(1))
      expect(await app.service.cancelInstall({ toolId })).toMatchObject({ ok: true })
      expect(await app.service.install({ toolIds: [toolId] })).toMatchObject({ ok: true })
      old.resolve(0)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(app.install).not.toHaveBeenCalled()
      expect(app.service.activeCount()).toBe(1)
      fresh.resolve(1)
      await vi.waitFor(() => expect(app.service.activeCount()).toBe(0))
      expect(readBalance).toHaveBeenCalledTimes(2)
      expect(app.install).toHaveBeenCalledTimes(1)
      expect(await app.statusOf(toolId)).not.toMatchObject({ kind: 'failed' })
    },
  )

  it('keeps a shared subscription check for the other tool without reusing its late approval for a retry', async () => {
    const old = deferred<void>()
    const readBalance = vi.fn(async () => ({ quota: 0, quotaPerUnit: 500_000 }))
    const readSubscription = vi.fn<InstallAccountCheckDependencies['readSubscription']>(async () => ({ billingPreference: null, activeSubscriptions: [] }))
      .mockImplementationOnce(async () => {
        await old.promise
        return { billingPreference: null, activeSubscriptions: [{
          id: 1, planId: 3, status: 'active', source: 'order', startedAt: '2026-01-01T00:00:00Z',
          endsAt: '2099-01-01T00:00:00Z', amountTotal: 500_000, amountUsed: 0, nextResetAt: null,
        }] }
      })
    const app = createCheckedInstallFixture({ readBalance, readSubscription })
    await app.ready()
    await app.service.install({ toolIds: ['grok', 'codex'] })
    await vi.waitFor(() => expect(readSubscription).toHaveBeenCalledTimes(1))
    expect(await app.service.cancelInstall({ toolId: 'codex' })).toMatchObject({ ok: true })
    await app.service.install({ toolIds: ['codex'] })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const retried = await app.statusOf('codex')
    expect(app.install).not.toHaveBeenCalled()
    old.resolve()
    await vi.waitFor(() => expect(app.service.activeCount()).toBe(0))
    expect(retried).toMatchObject({ kind: 'failed', title: '余额不足' })
    expect(await app.statusOf('codex')).toEqual(retried)
    expect(app.install).toHaveBeenCalledTimes(1)
    expect(app.install.mock.calls[0][0]).toBe('grok')
    expect(readBalance).toHaveBeenCalledTimes(2)
    expect(readSubscription).toHaveBeenCalledTimes(2)
    expect(await app.installAccountCheck.allowsBucketObjects()).toBe(false)
  })

  describe.each(['codex', 'deepseek'] as const)('cancelling the account check for %s', (toolId) => {
    async function startCheck() {
      const first = deferred<void>()
      const next = deferred<void>()
      const install = vi.fn()
      const onInstallFinished = vi.fn()
      const gate = createAccountWorkGate({ assertReady() {}, revision: () => 1 })
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-install-check-')))
      const installs = createToolInstallBoard({ filePath: path.join(root, 'unfinished.json') })
      const app = createFixture({
        'cli:install': async (_args, target) => {
          await app.assertInstallAccount(toolId)
          handOffInstallCancellation(target)
          install()
          app.installed.add(toolId)
        },
      }, undefined, { installs, onInstallFinished, beginAccountWork: gate.queue })
      onTestFinished(async () => {
        app.service.dispose()
        await installs.whenSaved()
        await fs.promises.rm(root, { recursive: true, force: true })
      })
      app.installHarness.mockImplementation(install)
      app.assertInstallAccount.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
      await app.ready()
      expect(await app.service.install({ toolIds: [toolId] })).toMatchObject({ ok: true })
      expect(app.assertInstallAccount).toHaveBeenCalledTimes(1)
      expect(installs.current(toolId)).toMatchObject({ page: 'agents', cancellable: true })
      expect(await app.service.cancelInstall({ toolId })).toMatchObject({ ok: true })
      return { ...app, first, next, install, onInstallFinished, installs }
    }

    it('releases the card and the shared install even when the check never answers', async () => {
      const app = await startCheck()
      expect(app.service.activeCount()).toBe(0)
      expect(await app.statusOf(toolId)).toEqual({ kind: 'not-installed' })
      expect(app.installs.current(toolId)).toBeNull()
      expect(app.installs.failure(toolId)).toBeNull()
      expect(app.install).not.toHaveBeenCalled()
      expect(app.onInstallFinished).not.toHaveBeenCalled()
    })

    it('ignores an approval one second after cancellation', async () => {
      const app = await startCheck()
      vi.useFakeTimers()
      setTimeout(() => app.first.resolve(), 1000)
      await vi.advanceTimersByTimeAsync(999)
      expect(await app.statusOf(toolId)).toEqual({ kind: 'not-installed' })
      await vi.advanceTimersByTimeAsync(1)
      expect(app.install).not.toHaveBeenCalled()
      expect(app.whenReady).not.toHaveBeenCalled()
      expect(app.notices()).toEqual([])
      expect(app.onInstallFinished).not.toHaveBeenCalled()
      expect(await app.statusOf(toolId)).toEqual({ kind: 'not-installed' })
    })

    it('lets a new install start immediately and ignores the first answer while the second check is pending', async () => {
      const app = await startCheck()
      await app.service.install({ toolIds: [toolId] })
      expect(app.assertInstallAccount).toHaveBeenCalledTimes(2)
      app.first.resolve()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(app.service.activeCount()).toBe(1)
      expect(app.installs.current(toolId)).toMatchObject({ page: 'agents', cancellable: true })
      expect(app.install).not.toHaveBeenCalled()
      expect(app.notices()).toEqual([])
      app.next.resolve()
      await vi.waitFor(() => expect(app.service.activeCount()).toBe(0))
      expect(app.install).toHaveBeenCalledTimes(1)
      expect(app.onInstallFinished).toHaveBeenCalledTimes(1)
      expect(app.onInstallFinished).toHaveBeenCalledWith(expect.objectContaining({ succeeded: true }))
    })
  })

  it('installs only what is missing, and never starts the same tool twice', async () => {
    const gate = deferred<void>()
    const fixture = createFixture({ 'cli:install': () => gate.promise })
    await fixture.ready()
    await fixture.service.install({ toolIds: ['codex', 'claude'] })
    await fixture.service.install({ toolIds: ['codex'] })
    const installs = fixture.run.mock.calls.filter(([channel]) => channel === 'cli:install')
    expect(installs.map(([, args]) => args)).toEqual([['codex']])
    expect(await fixture.service.uninstall({ toolId: 'codex' })).toMatchObject({ ok: false, error: { code: 'TOOL_BUSY' } })
    gate.resolve()
  })

  it('starts a failed reinstall again on retry although the old copy is still there', async () => {
    let fails = true
    const fixture = createFixture({ 'cli:install': () => { if (fails) throw new Error('网络断开') } })
    await fixture.ready()
    expect(await fixture.service.install({ toolIds: ['claude'] })).toMatchObject({ ok: false })
    await fixture.service.reinstall({ toolId: 'claude' })
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'failed', task: 'install', installed: true }))
    fails = false
    expect(await fixture.service.install({ toolIds: ['claude'] })).toMatchObject({ ok: true })
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'installed' }))
    expect(fixture.notices()).toEqual(['Claude Code 已装好，可以开始对话'])
  })

  it('keeps the reason on the card when an install fails, and drops it after a cancel', async () => {
    let failure: Error = new Error('C 盘空间不足，只剩 640 MB，请先清理 C 盘再试')
    const fixture = createFixture({ 'cli:install': () => { throw failure } })
    await fixture.ready()
    await fixture.service.install({ toolIds: ['codex'] })
    await vi.waitFor(async () => expect(await fixture.statusOf('codex')).toMatchObject({ kind: 'failed', task: 'install', reason: 'disk-space' }))
    // 客户把日志发给客服，得查得出是什么原因。
    expect(fixture.runtimeLog.log).toHaveBeenCalledWith('warn', 'maintenance', 'agents.task.stopped', expect.any(String), { tool: 'codex', task: 'install', error: failure })
    fixture.runtimeLog.log.mockClear()
    failure = new InstallCancelledError()
    await fixture.service.install({ toolIds: ['codex'] })
    await vi.waitFor(async () => expect(await fixture.statusOf('codex')).toEqual({ kind: 'not-installed' }))
    expect(fixture.runtimeLog.log).toHaveBeenCalledWith('info', 'maintenance', 'agents.task.stopped', expect.any(String), { tool: 'codex', task: 'install' })
  })

  it('reports how an install or an update ended, but not one the customer cancelled', async () => {
    const onInstallFinished = vi.fn()
    let failure: Error | null = null
    const fixture = createFixture({ 'cli:install': () => { if (failure) throw failure; fixture.installed.add('codex') } }, undefined, { onInstallFinished })
    await fixture.ready()
    const install = async () => {
      await fixture.service.install({ toolIds: ['codex'] })
      await vi.waitFor(() => expect(fixture.service.activeCount()).toBe(0))
    }
    failure = new InstallCancelledError()
    await install()
    expect(onInstallFinished).not.toHaveBeenCalled()
    failure = new Error('网络中断')
    await install()
    failure = null
    await install()
    expect(onInstallFinished.mock.calls).toEqual([
      [{ name: 'Codex', task: 'install', succeeded: false }], [{ name: 'Codex', task: 'install', succeeded: true }],
    ])
  })

  it('opens a tool in the remembered project, and stays silent when the customer backs out', async () => {
    const fixture = createFixture()
    await fixture.ready()
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.notices()).toEqual(['已打开 Claude Code']))
    expect(fixture.run).toHaveBeenCalledWith('cli:launch', ['claude', '/work/project', 'new'], expect.anything())
    const declined = createFixture({ 'cli:launch': () => ({ declined: true }) })
    await declined.ready()
    await declined.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(declined.run).toHaveBeenCalledWith('cli:launch', expect.anything(), expect.anything()))
    await Promise.resolve()
    expect(declined.notices()).toEqual([])
    await vi.waitFor(() => expect(declined.events).toContainEqual({ type: 'launch-cancelled', toolId: 'claude', sessionRevision: 1 }))
    const noWindow = createFixture({}, null)
    await noWindow.ready()
    expect(await noWindow.service.launch({ toolId: 'claude' })).toMatchObject({ ok: false })
  })

  describe('conversation launch', () => {
    const request = { toolId: 'claude', conversationId: 'talk-1' } as const
    type LaunchProject = NonNullable<HostOperations['launchProject']>

    it.each(['codex', 'claude', 'codex-desktop'] as const)('opens %s with the verified project and still checks the account', async (toolId) => {
      const resolveConversationWorkspace = vi.fn(async () => '/project/talk')
      const launch = vi.fn<LaunchProject>(async (_tool, _mode, _window, project) => {
        await project.verify()
        return { workspaceReadOnly: true }
      })
      const app = createFixture({}, undefined, { resolveConversationWorkspace }, launch)
      app.installed.add(toolId)
      const provider = toolId === 'codex-desktop' ? 'codex' : toolId
      app.config.providers[provider].configurationOwnership = 'unknown'
      await app.ready()
      await app.service.launch({ ...request, toolId })
      await vi.waitFor(() => expect(app.notices()).toHaveLength(1))
      expect(app.whenReady).toHaveBeenCalledWith(provider)
      expect(resolveConversationWorkspace.mock.calls).toEqual([['talk-1', provider], ['talk-1', provider]])
      expect(launch).toHaveBeenCalledWith(toolId, 'open', expect.anything(), expect.objectContaining({ workspace: '/project/talk' }))
      expect(app.run.mock.calls.map(([channel]) => channel)).not.toContain('workspace:choose')
      expect(app.events).toContainEqual(expect.objectContaining({ action: 'launch', tone: 'success', toolId, conversationId: 'talk-1' }))
      expect(app.notices()[0]).toContain('只读')
      expect(app.notices()[0]).toContain('可能未使用当前账号')
      expect(app.notices()[0]).not.toContain('/project/talk')
    })

    it('opens the DeepSeek CLI in the verified project and only brings the desktop app forward', async () => {
      // 页面点下去先经过正式入口的核对，再到这里。入口不收的，这里做得再对客户也打不开。
      const fromPage = (toolId: ConversationToolId) => agentsDomain.methods.launch.input({ ...request, toolId })
      const resolveConversationWorkspace = vi.fn().mockResolvedValueOnce('/project/talk').mockResolvedValueOnce('/project/talk')
        .mockResolvedValueOnce('/project/talk').mockResolvedValueOnce('/project/other')
      const openDeepSeekTerminal = vi.fn(async () => {})
      const choose = vi.fn()
      const app = createFixture({ 'workspace:choose': choose }, undefined, { resolveConversationWorkspace, openDeepSeekTerminal })
      await app.service.launch(fromPage('deepseek'))
      await vi.waitFor(() => expect(app.notices()).toEqual(['已打开 DeepSeek']))
      expect(resolveConversationWorkspace.mock.calls).toEqual([['talk-1', 'dsh'], ['talk-1', 'dsh']])
      expect(openDeepSeekTerminal).toHaveBeenCalledWith('/project/talk', expect.any(Function), expect.any(Function))
      // 打开前项目换了位置，不能悄悄开到旧文件夹。
      await app.service.launch(fromPage('deepseek'))
      await vi.waitFor(() => expect(app.notices()).toContain('这段对话的工作文件夹已更改，请重新打开。'))
      expect(openDeepSeekTerminal).toHaveBeenCalledTimes(1)
      expect(choose).not.toHaveBeenCalled()

      const launchDesktop = vi.fn(async () => {})
      const resolve = vi.fn(async () => '/project/talk')
      const desktop = createFixture({}, undefined, {
        resolveConversationWorkspace: resolve,
        deepSeekDesktop: { inspect: vi.fn(async () => ({ supported: true, installed: true, version: null })), launch: launchDesktop } as never,
      })
      await desktop.service.launch(fromPage('deepseek-desktop'))
      await vi.waitFor(() => expect(launchDesktop).toHaveBeenCalledTimes(1))
      expect(resolve).not.toHaveBeenCalled()
    })

    it('uses the ordinary opener only for a confirmed default workspace', async () => {
      const launch = vi.fn<LaunchProject>()
      const resolveConversationWorkspace = vi.fn(async () => null)
      const app = createFixture({}, undefined, { resolveConversationWorkspace }, launch)
      await app.ready()
      await app.service.launch(request)
      await vi.waitFor(() => expect(app.notices()).toEqual(['已打开 Claude Code']))
      expect(resolveConversationWorkspace).toHaveBeenCalledWith('talk-1', 'claude')
      expect(app.run).toHaveBeenCalledWith('cli:launch', ['claude', '/work/project', 'new'], expect.anything())
      expect(launch).not.toHaveBeenCalled()
    })

    it.each(['missing', 'empty', 'unwired', 'no-opener', 'moved', 'became-default', 'account'])('never falls back to another project when the target is %s', async (reason) => {
      let reads = 0
      async function resolveConversationWorkspace() {
        if (reason === 'missing') throw new Error('未找到项目。')
        if (reason === 'empty') return ''
        if (++reads > 1) {
          if (reason === 'moved') return '/different/project'
          if (reason === 'became-default') return null
          if (reason === 'account') app.switchUser()
        }
        return '/project/talk'
      }
      const opened = vi.fn()
      const launch = vi.fn<LaunchProject>(async (_tool, _mode, _window, project) => {
        await project.verify()
        opened()
        return undefined
      })
      const app = createFixture({}, undefined, reason === 'unwired' ? {} : { resolveConversationWorkspace }, reason === 'no-opener' ? undefined : launch)
      await app.ready()
      await app.service.launch(request)
      await vi.waitFor(() => expect(app.notices()).toHaveLength(1))
      expect(app.events).toContainEqual(expect.objectContaining({ action: 'launch', sessionRevision: 1, tone: 'problem', ...request }))
      expect(app.run.mock.calls.map(([channel]) => channel)).not.toContain('workspace:choose')
      expect(app.run.mock.calls.map(([channel]) => channel)).not.toContain('cli:launch')
      expect(opened).not.toHaveBeenCalled()
    })

    it('pins the clicked project before asking about an expired key', async () => {
      let workspace = '/project/first'
      const opened = vi.fn()
      const launch = vi.fn<LaunchProject>(async (_tool, _mode, _window, project) => {
        await project.verify()
        opened()
        return undefined
      })
      const app = createFixture({}, undefined, { resolveConversationWorkspace: async () => workspace }, launch)
      await app.ready()
      app.whenReady.mockResolvedValueOnce({ status: 'needs-attention', reason: '原密钥已到期。', action: 'confirm-key' })
      app.confirmExpiredKey.mockImplementationOnce(async () => {
        workspace = '/project/other'
        return 'keep'
      })
      await app.service.launch(request)
      await vi.waitFor(() => expect(app.notices()).toHaveLength(1))
      expect(app.confirmExpiredKey).toHaveBeenCalledOnce()
      expect(opened).not.toHaveBeenCalled()
      expect(app.notices()[0]).toContain('工作文件夹已更改')
    })

    it('stops when the default conversation disappears while the ordinary picker is open', async () => {
      let exists = true
      const app = createFixture({
        'workspace:choose': () => {
          exists = false
          return '/work/remembered'
        },
      }, undefined, {
        async resolveConversationWorkspace() {
          if (!exists) throw new Error('这段对话已移除。')
          return null
        },
      })
      await app.ready()
      await app.service.launch(request)
      await vi.waitFor(() => expect(app.notices()).toHaveLength(1))
      expect(app.run.mock.calls.map(([channel]) => channel)).not.toContain('cli:launch')
      expect(app.notices()).toEqual(['这段对话已移除。'])
    })

    it('only shares an unfinished launch with the very same conversation', async () => {
      const ready = deferred<{ status: 'ready' }>()
      const launch = vi.fn<LaunchProject>(async () => ({ declined: true }))
      const app = createFixture({}, undefined, { resolveConversationWorkspace: async () => '/project/talk' }, launch)
      await app.ready()
      app.whenReady.mockReturnValueOnce(ready.promise)
      expect(await app.service.launch(request)).toMatchObject({ ok: true })
      expect(await app.service.launch(request)).toMatchObject({ ok: true })
      const busy = { ok: false, error: { code: 'TOOL_BUSY' } }
      expect(await app.service.launch({ ...request, conversationId: 'talk-2' })).toMatchObject(busy)
      expect(await app.service.launch({ toolId: request.toolId })).toMatchObject(busy)
      ready.resolve({ status: 'ready' })
      await vi.waitFor(() => expect(app.events).toContainEqual({ type: 'launch-cancelled', sessionRevision: 1, ...request }))
      expect(launch).toHaveBeenCalledOnce()
      expect(app.notices()).toEqual([])
    })
  })

  it('distinguishes the launch result from other notices for the same tool', async () => {
    const app = createFixture({ 'cli:launch': () => { throw new Error('请检查安装位置。') } })
    await app.ready()
    await app.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(app.notices()).toEqual(['请检查安装位置。']))
    expect(app.events.filter((event) => event.type === 'notice')).toEqual([
      { type: 'notice', action: 'launch', toolId: 'claude', sessionRevision: 1, tone: 'problem', message: '请检查安装位置。' },
    ])
  })

  it('does not attach a new account to an unfinished launch or pass it the previous failure', async () => {
    const first = deferred<void>()
    const launch = vi.fn<Handler>().mockReturnValueOnce(first.promise)
    const app = createFixture({ 'cli:launch': launch })
    await app.ready()
    const input = { toolId: 'claude' } as const
    await app.service.launch(input)
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1))
    app.switchUser()
    const next = await app.service.launch(input)
    first.reject(new Error('前一个账号的项目无法打开。'))
    await vi.waitFor(() => expect(app.runtimeLog.exception).toHaveBeenCalled())
    expect(next).toMatchObject({ ok: false, error: { code: 'TOOL_BUSY' } })
    expect(app.notices().join('')).not.toContain('前一个账号')
    expect(app.events.filter((event) => event.type === 'notice' && event.sessionRevision !== 1)).toEqual([])
    await app.service.launch(input)
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(2))
  })

  it('opens nothing once the account changed while the key or the folder was still being settled', async () => {
    const waiting = createFixture()
    await waiting.ready()
    const key = deferred<{ status: 'ready' }>()
    waiting.whenReady.mockReturnValueOnce(key.promise)
    await waiting.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(waiting.whenReady).toHaveBeenCalledWith('claude'))
    waiting.switchUser()
    key.resolve({ status: 'ready' })
    await vi.waitFor(() => expect(waiting.notices()).toEqual([expect.stringContaining('账号已更换，请重新打开')]))
    expect(waiting.run).not.toHaveBeenCalledWith('cli:launch', expect.anything(), expect.anything())

    const folder = deferred<string>()
    const choosing = createFixture({ 'workspace:choose': () => folder.promise })
    await choosing.ready()
    await choosing.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(choosing.run).toHaveBeenCalledWith('workspace:choose', expect.anything(), expect.anything()))
    choosing.switchUser()
    folder.resolve('/work/other')
    await vi.waitFor(() => expect(choosing.notices()).toEqual([expect.stringContaining('账号已更换，请重新打开')]))
    expect(choosing.run).not.toHaveBeenCalledWith('cli:launch', expect.anything(), expect.anything())
  })

  it('does not open a desktop app for the next account when the switch comes while the settings are being read again', async () => {
    const fixture = createFixture()
    await fixture.ready()
    fixture.whenReady.mockResolvedValueOnce({ status: 'needs-attention', reason: '文件被占用，请重试。', action: 'retry' })
    const reading = deferred<unknown>()
    fixture.retry.mockImplementationOnce(async () => { fixture.run.mockImplementationOnce(() => reading.promise as never) })
    await fixture.service.launch({ toolId: 'codex-desktop' })
    await vi.waitFor(() => expect(fixture.run.mock.results.at(-1)?.value).toBe(reading.promise))
    expect(fixture.run.mock.calls.at(-1)?.[0]).toBe('config:get')
    fixture.switchUser()
    reading.resolve(fixture.config)
    await vi.waitFor(() => expect(fixture.notices()).toEqual([expect.stringContaining('账号已更换，请重新打开')]))
    expect(fixture.run).not.toHaveBeenCalledWith('desktop:launch-codex', expect.anything(), expect.anything())
  })

  it('connects the account again on open when the last attempt failed, then opens the tool', async () => {
    const fixture = createFixture()
    await fixture.ready()
    fixture.config.providers.claude.hasApiKey = false
    fixture.whenReady.mockResolvedValueOnce({ status: 'needs-attention', reason: '文件被占用，请重试。', action: 'retry' })
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.notices()).toEqual(['已打开 Claude Code']))
    expect(fixture.retry).toHaveBeenCalledWith('claude')
    fixture.whenReady.mockResolvedValue({ status: 'needs-attention', reason: '文件被占用，请重试。', action: 'retry' })
    fixture.run.mockClear()
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.notices()).toHaveLength(2))
    expect(fixture.notices()[1]).toContain('文件被占用')
    expect(fixture.run).not.toHaveBeenCalledWith('cli:launch', expect.anything(), expect.anything())
  })

  it('replaces an expired key only when the customer says so on open', async () => {
    const fixture = createFixture()
    await fixture.ready()
    fixture.whenReady.mockResolvedValue({ status: 'needs-attention', reason: '原密钥已到期。', action: 'confirm-key' })
    const launches = () => fixture.run.mock.calls.filter(([channel]) => channel === 'cli:launch').length
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.confirmExpiredKey).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    expect(launches()).toBe(0)
    expect(fixture.confirmReplacement).not.toHaveBeenCalled()

    fixture.confirmExpiredKey.mockResolvedValue('replace')
    fixture.confirmReplacement.mockImplementationOnce(async () => { fixture.whenReady.mockResolvedValueOnce({ status: 'ready' }) })
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(launches()).toBe(1))
    expect(fixture.confirmReplacement).toHaveBeenCalledWith('claude')

    fixture.confirmExpiredKey.mockClear().mockResolvedValue('keep')
    for (const count of [2, 3]) {
      await vi.waitFor(async () => {
        await fixture.service.launch({ toolId: 'claude' })
        expect(launches()).toBe(count)
      })
    }
    expect(fixture.confirmExpiredKey).toHaveBeenCalledTimes(1)
    expect(fixture.confirmReplacement).toHaveBeenCalledTimes(1)
  })

  it.each(['missing-key', 'launch-failed', 'declined', 'no-folder', 'desktop'])(
    'offers to replace the expired key again after an unsuccessful direct open (%s)',
    async problem => {
      const toolId = problem === 'desktop' ? 'codex-desktop' : 'claude'
      const provider = problem === 'desktop' ? 'codex' : 'claude'
      let first = true
      const launch = vi.fn(() => {
        if (first && (problem === 'launch-failed' || problem === 'desktop')) throw new Error('未能打开工具。')
        return { declined: first && problem === 'declined' }
      })
      const fixture = createFixture({
        'workspace:choose': () => first && problem === 'no-folder' ? null : '/work/project',
        'cli:launch': launch,
        'desktop:launch-codex': launch,
      })
      await fixture.ready()
      if (problem === 'missing-key') fixture.config.providers.claude.hasApiKey = false
      fixture.whenReady.mockResolvedValue({ status: 'needs-attention', reason: '原密钥已到期。', action: 'confirm-key' })
      fixture.confirmExpiredKey.mockResolvedValueOnce('keep').mockResolvedValueOnce('replace')
      fixture.confirmReplacement.mockImplementationOnce(async () => { fixture.whenReady.mockResolvedValueOnce({ status: 'ready' }) })
      await fixture.service.launch({ toolId })
      // launch accepts immediately. Drain the mocked picker and launch before the next click.
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(fixture.confirmExpiredKey).toHaveBeenCalledTimes(1)
      expect(fixture.confirmReplacement).not.toHaveBeenCalled()
      first = false
      await fixture.service.launch({ toolId })
      await vi.waitFor(() => expect(fixture.notices()).toHaveLength(problem === 'declined' || problem === 'no-folder' ? 1 : 2))
      expect(fixture.confirmExpiredKey).toHaveBeenCalledTimes(2)
      expect(fixture.confirmReplacement).toHaveBeenCalledWith(provider)
      expect(fixture.notices().at(-1)).toContain('已打开')
    },
  )

  it('leaves an expired key alone when the account changed while the customer was being asked', async () => {
    const fixture = createFixture()
    await fixture.ready()
    const answer = deferred<ExpiredKeyChoice>()
    fixture.whenReady.mockResolvedValue({ status: 'needs-attention', reason: '原密钥已到期。', action: 'confirm-key' })
    fixture.confirmExpiredKey.mockReturnValueOnce(answer.promise)
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.confirmExpiredKey).toHaveBeenCalled())
    fixture.switchUser()
    answer.resolve('replace')
    await vi.waitFor(() => expect(fixture.notices()).toEqual([expect.stringContaining('账号已更换')]))
    expect(fixture.confirmReplacement).not.toHaveBeenCalled()
  })

  it('connects what is still missing when the customer checks again', async () => {
    const fixture = createFixture()
    await fixture.ready()
    fixture.installed.add('grok')
    fixture.setupStates.claude = { kind: 'needs-attention', reason: '文件被占用', action: 'retry' }
    fixture.setupStates.codex = { kind: 'not-installed' }
    fixture.setupStates.grok = { kind: 'not-installed' }
    await fixture.service.recheck()
    await vi.waitFor(() => expect(fixture.retry.mock.calls.flat().sort()).toEqual(['claude', 'grok']))
  })

  it('does not promise to install another tool while an earlier confirmation is pending', async () => {
    const answer = deferred<boolean>()
    const fixture = createFixture({}, undefined, { confirmElevatedInstall: () => answer.promise })
    await fixture.ready()
    await fixture.service.install({ toolIds: ['codex'] })
    expect(await fixture.service.install({ toolIds: ['grok'] })).toMatchObject({ ok: false, error: { code: 'TOOL_BUSY' } })
    answer.resolve(false)
  })

  it('ends the wait for every requested CLI when the administrator prompt is declined', async () => {
    const answer = deferred<boolean>()
    const fixture = createFixture({}, undefined, { confirmElevatedInstall: () => answer.promise })
    await fixture.ready()
    await fixture.service.install({ toolIds: ['codex', 'grok'] })
    answer.resolve(false)
    await Promise.resolve()
    expect(fixture.events.filter((event) => event.type === 'notice')).toEqual(['codex', 'grok'].map((toolId) =>
      expect.objectContaining({ toolId, tone: 'problem', message: '已取消安装' })))
    expect(fixture.run.mock.calls.some(([channel]) => channel === 'cli:install')).toBe(false)
  })

  it('never starts a CLI install for a different account after the administrator prompt', async () => {
    const answer = deferred<boolean>()
    const fixture = createFixture({}, undefined, { confirmElevatedInstall: () => answer.promise })
    await fixture.ready()
    await fixture.service.install({ toolIds: ['codex'] })
    fixture.switchUser()
    answer.resolve(true)
    await Promise.resolve()
    expect(fixture.run.mock.calls.some(([channel]) => channel === 'cli:install')).toBe(false)
    expect(fixture.notices()).toEqual([])
  })

  it('asks once before installing command line tools with administrator rights, and installs nothing when refused', async () => {
    const answers = [false, true]
    const confirmElevatedInstall = vi.fn(async () => answers.shift() ?? false)
    const fixture = createFixture({}, undefined, { confirmElevatedInstall })
    await fixture.ready()
    const installs = () => fixture.run.mock.calls.filter(([channel]) => channel === 'cli:install').map(([, args]) => args[0])
    await fixture.service.install({ toolIds: ['codex'] })
    await fixture.service.install({ toolIds: ['codex'] })
    expect(confirmElevatedInstall).toHaveBeenCalledTimes(1)
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    expect(installs()).toEqual([])
    await fixture.service.install({ toolIds: ['codex'] })
    await vi.waitFor(() => expect(installs()).toEqual(['codex']))
    await fixture.service.install({ toolIds: ['grok'] })
    await vi.waitFor(() => expect(installs()).toEqual(['codex', 'grok']))
    expect(confirmElevatedInstall).toHaveBeenCalledTimes(2)
  })

  it('installs a desktop app without waiting for the administrator question', async () => {
    const answer = deferred<boolean>()
    const fixture = createFixture({ 'desktop:install-codex': () => undefined }, undefined, { confirmElevatedInstall: () => answer.promise })
    await fixture.ready()
    await fixture.service.install({ toolIds: ['codex', 'codex-desktop'] })
    await vi.waitFor(() => expect(fixture.run.mock.calls.map(([channel]) => channel)).toContain('desktop:install-codex'))
    answer.resolve(false)
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    expect(fixture.run.mock.calls.map(([channel]) => channel)).not.toContain('cli:install')
  })

  describe('managed configuration from another account', () => {
    it('refreshes only the image reminder when cleanup finishes after the account transition', async () => {
      let state: 'another' | 'paused' = 'another'
      const inspect = vi.fn(async () => state)
      const app = createFixture({}, undefined, {
        operations: {
          imageSkill: { inspect, switchToCurrent: vi.fn() },
          run: async channel => channel === 'config:get' ? { providers: {} } : channel === 'antigravity:inspect' ? null : [],
          assertInstallAccount: vi.fn(), confirmNewLaunchWorkspace: vi.fn(),
        },
      })
      onTestFinished(() => app.service.dispose())
      app.service.imageSkillChanged?.()
      expect(inspect).not.toHaveBeenCalled()
      await app.service.getSnapshot()
      await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce())
      app.switchUser()
      app.service.accountSettled()
      await vi.waitFor(() => expect(app.events).toContainEqual(expect.objectContaining({
        type: 'snapshot-changed', sessionRevision: 2, snapshot: expect.objectContaining({ imageSkillAccount: 'another' }),
      })))
      state = 'paused'
      app.service.imageSkillChanged?.()
      await vi.waitFor(() => expect(app.events).toContainEqual(expect.objectContaining({
        type: 'snapshot-changed', sessionRevision: 2, snapshot: expect.objectContaining({ imageSkillAccount: 'paused' }),
      })))
      expect(await app.service.getSnapshot()).toMatchObject({ data: { imageSkillAccount: 'paused' } })
      expect(app.scan).toHaveBeenCalledOnce()
    })

    it('only switches a pending image skill once and discards a late answer after a user change', async () => {
      const switching = deferred<boolean>()
      const gate = createAccountWorkGate({ assertReady() {}, revision: () => 1 })
      const imageSkill = { inspect: vi.fn(async () => 'paused' as const), switchToCurrent: vi.fn(() => switching.promise) }
      const app = createFixture({}, undefined, {
        beginAccountWork: gate.queue,
        operations: {
          imageSkill,
          run: async channel => channel === 'config:get' ? { providers: {} } : channel === 'antigravity:inspect' ? null : [],
          assertInstallAccount: vi.fn(), confirmNewLaunchWorkspace: vi.fn(),
        },
      })
      expect(await app.service.switchImageSkillAccount()).toMatchObject({ ok: false })
      await app.service.getSnapshot()
      await vi.waitFor(() => expect(app.events).toContainEqual(expect.objectContaining({ snapshot: expect.objectContaining({ imageSkillAccount: 'paused' }) })))
      const active = app.service.switchImageSkillAccount()
      expect(await app.service.switchImageSkillAccount()).toMatchObject({ ok: false, error: { code: 'TOOL_BUSY' } })
      expect(imageSkill.switchToCurrent).toHaveBeenCalledOnce()
      expect(await app.service.getSnapshot()).toMatchObject({ data: { imageSkillAccount: 'switching' } })
      app.switchUser()
      switching.resolve(true)
      expect(await active).toMatchObject({ ok: false })
      const current = await app.service.getSnapshot()
      expect(current.ok && current.data).not.toHaveProperty('imageSkillAccount')
      app.service.dispose()
    })

    function anotherAccount() {
      return { hasApiKey: true, matchesRelay: true, configurationOwnership: 'unknown', usesAnotherAccount: true }
    }

    async function launch(app: ReturnType<typeof createFixture>, toolId: AgentToolId) {
      const finished = new Promise<void>(resolve => {
        const stop = app.service.subscribe(event => {
          if (event.type === 'snapshot-changed' || event.toolId !== toolId) return
          stop()
          resolve()
        })
      })
      expect(await app.service.launch({ toolId })).toMatchObject({ ok: true })
      await finished
    }

    it.each(['antigravity', 'antigravity-desktop'] as const)('stops before opening %s with an unverified managed account', async toolId => {
      const open = vi.fn(() => ({}))
      const ask = vi.fn(async () => 'keep' as const)
      const app = createFixture({
        'antigravity:inspect': () => ({
          supported: true, cliInstalled: true, desktopInstalled: true, configured: false, accountUnverified: true,
        }),
        'antigravity:open-cli': open, 'antigravity:open-desktop': open,
      }, undefined, { confirmAnotherAccount: ask })
      onTestFinished(() => app.service.dispose())
      await app.ready()
      await launch(app, toolId)
      expect(open).not.toHaveBeenCalled()
      expect(ask).not.toHaveBeenCalled()
      expect(app.events.at(-1)).toMatchObject({ type: 'notice', tone: 'problem', message: expect.stringContaining('未能确认') })
    })

    it.each(['antigravity', 'antigravity-desktop'] as const)('confirms %s independently and updates both snapshots after changing the shared gateway', async (toolId) => {
      let switched = false
      const ask = vi.fn(async () => 'cancel' as const)
      const open = vi.fn()
      const replace = vi.fn(() => { switched = true; return { message: '已切换' } })
      const app = createFixture({
        'antigravity:inspect': () => ({
          supported: true, cliInstalled: true, desktopInstalled: true, configured: switched, usesAnotherAccount: !switched,
        }),
        'antigravity:switch-source': replace,
        'antigravity:open-cli': open,
        'antigravity:open-desktop': open,
      }, undefined, { confirmAnotherAccount: ask })
      await app.ready()
      const cards = async () => {
        const result = await app.service.getSnapshot()
        return result.ok ? result.data.tools.filter(tool => tool.id.startsWith('antigravity')) : []
      }
      expect(await cards()).toMatchObject([{ usesAnotherAccount: true, source: null }, { usesAnotherAccount: true, source: null }])
      await launch(app, toolId)
      expect(ask).toHaveBeenCalledOnce()
      expect(open).not.toHaveBeenCalled()
      expect(replace).not.toHaveBeenCalled()
      expect(await app.service.setSource({ toolId, source: 'account', onlyIfAnotherAccount: true })).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(app.notices()).toContain('已切换'))
      expect(replace).toHaveBeenCalledExactlyOnceWith(['account', true], expect.anything())
      expect(await cards()).toMatchObject([{ source: 'account' }, { source: 'account' }])
      expect((await cards()).some(tool => tool.usesAnotherAccount)).toBe(false)
      app.service.dispose()
    })

    it.each(['claude', 'codex', 'grok', 'codex-desktop', 'claude-desktop', 'workbuddy'] as const)(
      'asks before opening %s, with cancellation leaving both the tool and the configuration alone',
      async (toolId) => {
        const ask = vi.fn(async () => 'cancel' as const)
        const open = vi.fn()
        const app = createFixture({
          'config:get': () => ({ providers: { claude: anotherAccount(), codex: anotherAccount(), grok: anotherAccount() } }),
          'external-clients:scan': () => ['workbuddy', 'claudeDesktop'].map(tool => ({
            tool, installed: true, configurationSource: 'other', configured: false, usesAnotherAccount: true,
          })),
          'cli:launch': open, 'desktop:launch-codex': open, 'external-clients:launch': open,
        }, undefined, { confirmAnotherAccount: ask })
        app.installed.add(toolId)
        await app.ready()
        const result = await app.service.getSnapshot()
        expect(result.ok && result.data.tools.find(entry => entry.id === toolId)).toMatchObject({ usesAnotherAccount: true, source: null })
        expect(ask).not.toHaveBeenCalled()
        await launch(app, toolId)
        expect(app.events.at(-1)).toEqual({ type: 'launch-cancelled', toolId, sessionRevision: 1 })
        expect(ask).toHaveBeenCalledOnce()
        expect(open).not.toHaveBeenCalled()
        expect(app.run.mock.calls.map(([channel]) => channel)).not.toContain('config:switch-account-source')
      },
    )

    it('remembers an explicit keep for just this account and tool across logins and restarts', async () => {
      const directory = fs.realpathSync(temporaryHome())
      onTestFinished(removeTemporaryHomes)
      const ask = vi.fn(async () => 'keep' as const)
      const open = vi.fn()
      function start() {
        const app = createFixture({
          'config:get': () => ({ providers: { claude: anotherAccount(), codex: anotherAccount() } }),
          'cli:launch': open,
        }, undefined, {
          confirmAnotherAccount: ask, launchChoiceDirectory: directory,
          readSettings: () => ({ fingerprint: 'a'.repeat(64), start: 1, end: 1 }),
        })
        onTestFinished(() => app.service.dispose())
        return app
      }
      const first = start()
      await first.ready()
      await launch(first, 'claude')
      const app = start()
      await app.ready()
      await launch(app, 'claude')
      expect(open).toHaveBeenCalledTimes(2)
      expect(ask).toHaveBeenCalledOnce()
      await launch(app, 'codex')
      app.switchUser()
      await launch(app, 'claude')
      expect(open).toHaveBeenCalledTimes(4)
      expect(ask).toHaveBeenCalledTimes(3)
      for (const instance of [first, app]) expect(instance.run.mock.calls.map(([channel]) => channel)).not.toContain('config:switch-account-source')
    })

    it.each(['third-account', 'current', 'official', 'own-key', 'unreadable'] as const)(
      'asks again after the previously accepted tool configuration changes (%s)', async scenario => {
        const directory = fs.realpathSync(temporaryHome())
        onTestFinished(removeTemporaryHomes)
        let fingerprint: string | null = 'a'.repeat(64)
        let other = true
        const ask = vi.fn<() => Promise<'keep' | 'cancel'>>().mockResolvedValueOnce('keep').mockResolvedValue('cancel')
        const open = vi.fn()
        const app = createFixture({
          'config:get': () => ({ providers: { codex: other ? anotherAccount() : { configurationOwnership: 'account', hasApiKey: true, matchesRelay: true } } }),
          'cli:launch': open,
          'config:switch-account-source': () => { other = false; return { message: '已切换' } },
          'models:list': () => ['gpt-x'],
          'config:save': () => { other = false },
        }, undefined, {
          confirmAnotherAccount: ask, launchChoiceDirectory: directory,
          readSettings: () => fingerprint ? { fingerprint, start: 1, end: 1 } : null,
        })
        onTestFinished(() => app.service.dispose())
        app.installed.add('codex')
        app.installed.add('codex-desktop')
        await app.ready()
        await launch(app, 'codex')
        expect(open).toHaveBeenCalledOnce()
        // 两端共用配置。从桌面端换回去，再恢复原文件，不能把旧选择也恢复回来。
        if (scenario === 'third-account') fingerprint = 'c'.repeat(64)
        else if (scenario === 'unreadable') fingerprint = null
        else if (scenario === 'own-key') {
          expect(await app.service.saveOwnKey({ toolId: 'codex-desktop', ownApiKey: 'fixture-only' })).toMatchObject({ ok: true })
        } else {
          const changed = new Promise<void>(resolve => app.service.subscribe(event => {
            if (event.type === 'notice' && event.action === 'change') resolve()
          }))
          const source = scenario === 'current' ? 'account' : 'official'
          expect(await app.service.setSource({ toolId: 'codex-desktop', source })).toMatchObject({ ok: true })
          await changed
        }
        if (scenario !== 'third-account' && scenario !== 'unreadable') expect(other).toBe(false)
        other = true
        await launch(app, 'codex')
        expect(ask).toHaveBeenCalledTimes(2)
        expect(open).toHaveBeenCalledOnce()
      },
    )

    it.each(['workbuddy', 'claudeDesktop'] as const)('keeps only the confirmed external account for %s even with the same model', async tool => {
      const external = externalFixture({ preserveExternalClientAccount: true })
      onTestFinished(removeTemporaryDirectories)
      external.runtimeStatuses.find(status => status.tool === tool)!.installed = true
      const configure = async (user: number, apiKey: string) => {
        external.setUser(user)
        await external.service.configureExternalTool(tool, { apiKey, model: selectedModel }, undefined, 'account')
        external.setUser(7)
        expect((await external.service.scanExternalClient(tool)).usesAnotherAccount).toBe(true)
      }
      await configure(17, selectedKey)
      const toolId = tool === 'workbuddy' ? tool : 'claude-desktop'
      const ask = vi.fn<() => Promise<'keep' | 'cancel'>>().mockResolvedValueOnce('keep').mockResolvedValue('cancel')
      const open = vi.fn()
      const directory = path.join(fs.realpathSync(external.directory), 'choice')
      const app = createFixture({ 'external-clients:launch': open }, undefined, {
        confirmAnotherAccount: ask, launchChoiceDirectory: directory,
        inspectExternalClient: id => external.service.scanExternalClient(id),
      })
      onTestFinished(() => app.service.dispose())
      await app.ready()
      await launch(app, toolId)
      await launch(app, toolId)
      expect(ask).toHaveBeenCalledOnce()
      expect(open).toHaveBeenCalledTimes(2)
      expect(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), 'utf8')).not.toContain(selectedKey)
      await configure(19, 'sk-fixture-third')
      await launch(app, toolId)
      expect(ask).toHaveBeenCalledTimes(2)
      expect(open).toHaveBeenCalledTimes(2)
    })

    it.each(['keep', 'replace'] as const)('does not apply a %s answer to a different account installed during the question', async choice => {
      const directory = fs.realpathSync(temporaryHome())
      onTestFinished(removeTemporaryHomes)
      let fingerprint = 'a'.repeat(64)
      const open = vi.fn()
      const app = createFixture({
        'config:get': () => ({ providers: { claude: anotherAccount() } }),
        'cli:launch': open,
      }, undefined, {
        launchChoiceDirectory: directory,
        readSettings: () => ({ fingerprint, start: 1, end: 1 }),
        async confirmAnotherAccount() { fingerprint = 'c'.repeat(64); return choice },
      })
      onTestFinished(() => app.service.dispose())
      await app.ready()
      await launch(app, 'claude')
      expect(open).not.toHaveBeenCalled()
      expect(app.run.mock.calls.map(([channel]) => channel)).not.toContain('config:switch-account-source')
      expect(app.notices()).toEqual([expect.stringContaining('来源已变化')])
      expect(fs.readdirSync(directory)).toEqual([])
    })

    it.each(['manual', 'account', 'switch-failed', 'still-other'] as const)(
      'does not open the previous configuration when a switch cannot be verified (%s)', async reason => {
        let current = anotherAccount()
        const switchSource = vi.fn(() => {
          if (reason === 'switch-failed') throw new Error('未能切换，已恢复到切换前的配置。')
          return { message: '已写入' }
        })
        const app = createFixture({
          'config:get': () => ({ providers: { claude: current } }),
          'config:switch-account-source': switchSource,
        }, undefined, {
          async confirmAnotherAccount() {
            if (reason === 'manual') current = { ...current, usesAnotherAccount: false, configurationOwnership: 'manual' }
            if (reason === 'account') app.switchUser()
            return 'replace'
          },
        })
        await app.ready()
        await launch(app, 'claude')
        expect(app.events.at(-1)).toMatchObject({ action: 'launch', tone: 'problem', sessionRevision: 1 })
        expect(switchSource).toHaveBeenCalledTimes(reason === 'manual' || reason === 'account' ? 0 : 1)
        expect(app.run.mock.calls.map(([channel]) => channel)).not.toContain('cli:launch')
      },
    )

    it('switches through the existing configuration service before opening and verifies the result', async () => {
      const ask = vi.fn(async () => 'replace' as const)
      let switched = false
      const app = createFixture({
        'config:get': () => ({ providers: { claude: switched ? { hasApiKey: true, matchesRelay: true, configurationOwnership: 'account' } : anotherAccount() } }),
        'config:switch-account-source': () => { switched = true; return { message: '已换成当前账号' } },
      }, undefined, { confirmAnotherAccount: ask })
      await app.ready()
      await launch(app, 'claude')
      expect(app.notices()).toHaveLength(1)
      expect(ask).toHaveBeenCalledOnce()
      const calls = app.run.mock.calls.map(([channel]) => channel)
      expect(calls.filter(channel => channel === 'config:switch-account-source' || channel === 'cli:launch'))
        .toEqual(['config:switch-account-source', 'cli:launch'])
      expect(app.run).toHaveBeenCalledWith('config:switch-account-source', ['claude', 'account', true], expect.anything())
      expect(calls.lastIndexOf('config:get')).toBeGreaterThan(calls.indexOf('config:switch-account-source'))
      expect(app.notices()).toEqual(['已打开 Claude Code'])
    })

    it.each([
      ['another offered model', [selectedModel, 'gpt-5.4'], selectedModel],
      ['nothing when no other model is offered', ['gpt-5.4'], null],
    ] as const)('connects WorkBuddy without replacing the customer\'s own model of the same name: %s', async (_name, offered, added) => {
      const external = externalFixture()
      onTestFinished(removeTemporaryDirectories)
      const client = external.runtimeStatuses.find(({ tool }) => tool === 'workbuddy')!
      Object.assign(client, { installed: true, workBuddyEditions: ['domestic', 'overseas'] })
      const [domestic, overseas] = ['.workbuddy', '.workbuddy-ai'].map(name => path.join(external.userHome, name, 'models.json'))
      const own = { id: 'gpt-5.4', name: '我的模型', vendor: 'Custom', url: 'https://own.example/v1/chat/completions', apiKey: 'sk-own', extra: 1 }
      const before = JSON.stringify([own])
      fs.mkdirSync(path.dirname(overseas), { recursive: true })
      fs.writeFileSync(overseas, before)
      const app = createFixture({
        'config:get': () => {
          const empty = { hasApiKey: false, matchesRelay: false, model: '' }
          return { providers: { codex: { hasApiKey: true, matchesRelay: true, configurationOwnership: 'account', model: 'gpt-5.4' }, claude: empty, grok: empty } }
        },
        'external-clients:scan': () => external.service.scanExternalClients(true),
        'models:list-configured': () => [...offered],
        'config:configure-external-tool': ([tool, input]) => {
          const { model, automatic } = input as { model: string; automatic?: true }
          return external.service.configureExternalTool(tool as 'workbuddy', { apiKey: selectedKey, model }, undefined, 'configured', { automatic })
        },
      }, undefined, { readWorkBuddyOwnModels: external.service.readWorkBuddyOwnModels })
      onTestFinished(() => app.service.dispose())
      await app.ready()
      await vi.waitFor(async () => expect(await app.statusOf('workbuddy')).toMatchObject({ kind: 'installed' }))
      expect(await app.service.setSource({ toolId: 'workbuddy', source: 'account' })).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(app.notices()).toHaveLength(1))
      if (added) {
        expect(app.notices()[0]).toContain(added)
        expect(app.notices()[0]).toContain('原有的 gpt-5.4 未改动')
        const saved = JSON.parse(fs.readFileSync(overseas, 'utf8'))
        expect(saved).toEqual([own, expect.objectContaining({ id: added, apiKey: selectedKey })])
        expect(JSON.parse(fs.readFileSync(domestic, 'utf8'))).toEqual([expect.objectContaining({ id: added, apiKey: selectedKey })])
      } else {
        expect(app.notices()[0]).toContain('同名的模型')
        expect(fs.readFileSync(overseas, 'utf8')).toBe(before)
        expect(fs.existsSync(domestic)).toBe(false)
      }
    })

    it.each(['manual', 'automatic', 'same name'])('keeps a saved WorkBuddy setup retryable after a failed check: %s', async mode => {
      const external = externalFixture()
      onTestFinished(removeTemporaryDirectories)
      const client = external.runtimeStatuses.find(({ tool }) => tool === 'workbuddy')!
      Object.assign(client, { installed: true, workBuddyEditions: ['domestic'] })
      const file = path.join(external.userHome, '.workbuddy', 'models.json')
      const own = { id: 'gpt-5.4', name: '自选模型', vendor: 'Custom', url: 'https://own.example/v1/chat/completions' }
      if (mode === 'same name') {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, JSON.stringify([own]))
      }
      const saves: boolean[] = []
      // 先让写入前的型号核对通过，只有写完以后的复查被拒。
      external.relayFetch
        .mockResolvedValueOnce(Response.json({ data: [{ id: selectedModel }, { id: 'gpt-5.4' }] }))
        .mockResolvedValueOnce(Response.json({ error: { message: 'private probe detail' } }, { status: 403 }))
      const scan = vi.fn(async () => (await external.service.scanExternalClients(true))
        .map(entry => mode === 'automatic' ? entry : { ...entry, pristine: false }))
      const app = createFixture({
        'external-clients:scan': scan,
        'models:list-configured': () => ['gpt-5.4', selectedModel],
        'config:configure-external-tool': async ([, input]) => {
          const { model, automatic } = input as { model: string; automatic?: true }
          const result = await external.service.configureExternalTool('workbuddy', { apiKey: selectedKey, model }, undefined, 'configured', { automatic })
          saves.push(result.connectionVerified)
          return result
        },
      }, undefined, { readWorkBuddyOwnModels: external.service.readWorkBuddyOwnModels })
      onTestFinished(() => app.service.dispose())
      app.config.providers.codex.model = 'gpt-5.4'
      const connect = () => app.service.setSource({ toolId: 'workbuddy', source: 'account' })
      async function card() {
        const state = await app.service.getSnapshot()
        return state.ok && state.data.tools.find(({ id }) => id === 'workbuddy')
      }
      await app.ready()
      await vi.waitFor(async () => expect(await app.statusOf('workbuddy')).toMatchObject({ kind: 'installed' }))
      if (mode !== 'automatic') await connect()
      await vi.waitFor(() => expect(saves).toEqual([false]))
      expect((await scan()).find(entry => entry.tool === 'workbuddy')).toMatchObject({ configured: true })
      await vi.waitFor(() => expect(app.notices()).toHaveLength(1))
      expect(app.notices()[0]).toMatch(/已保存.*连接.*重试/)
      expect(app.notices()[0]).not.toMatch(/已切换|private probe detail/)
      expect(app.events).toContainEqual(expect.objectContaining({ type: 'notice', toolId: 'workbuddy', tone: 'problem' }))
      if (mode === 'automatic') {
        expect(app.runtimeLog.log).toHaveBeenCalledWith('warn', 'config', 'agents.external-connect', expect.any(String),
          { tool: 'workbuddy', outcome: 'unverified' })
      }
      if (mode === 'same name') expect(app.notices()[0]).toContain('原有的 gpt-5.4 未改动')
      const calls = scan.mock.calls.length
      await app.service.recheck({ toolId: 'workbuddy' })
      await vi.waitFor(() => expect(scan.mock.calls.length).toBeGreaterThan(calls))
      await scan.mock.results.at(-1)?.value
      expect(await card()).toMatchObject({ source: null, sources: ['account'] })
      expect(saves).toEqual([false])
      const retry = await connect()
      expect(retry).toEqual({ ok: true, data: { accepted: true } })
      expect(await connect()).toMatchObject({ ok: false, error: { code: 'TOOL_BUSY' } })
      await vi.waitFor(() => expect(app.notices()).toHaveLength(2))
      expect(saves).toEqual([false, true])
      expect(await card()).toMatchObject({ source: 'account' })
      expect(await connect()).toMatchObject({ ok: true, data: { noChange: true } })
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(mode === 'same name'
        ? [own, expect.objectContaining({ id: selectedModel })]
        : [expect.objectContaining({ id: 'gpt-5.4' })])
    })

    it('stops a WorkBuddy retry if another account takes over during model selection', async () => {
      let saved = false
      let another = false
      const write = vi.fn(() => {
        saved = true
        return { connectionVerified: false, connection: null }
      })
      const app = createFixture({
        'external-clients:scan': () => [{
          tool: 'workbuddy', installed: true, model: 'model-a', configured: saved && !another, usesAnotherAccount: another,
          configurationSource: another ? 'other' : saved ? 'xingmang' : 'missing',
        }],
        'models:list-configured': () => {
          if (saved) another = true
          return ['model-a']
        },
        'config:configure-external-tool': write,
      })
      onTestFinished(() => app.service.dispose())
      await app.ready()
      const connect = () => app.service.setSource({ toolId: 'workbuddy', source: 'account' })
      await connect()
      await vi.waitFor(() => expect(app.notices()[0]).toContain('已保存'))
      await connect()
      await vi.waitFor(() => expect(app.notices()).toHaveLength(2))
      expect(another).toBe(true)
      expect(write).toHaveBeenCalledOnce()
      expect(app.notices()[1]).toContain('账号来源已变化')
      const state = await app.service.getSnapshot()
      expect(state.ok && state.data.tools.find(({ id }) => id === 'workbuddy')).toMatchObject({ usesAnotherAccount: true })
    })

    it.each([false, true])('ignores a late WorkBuddy check after a user change (automatic: %s)', async automatic => {
      const answer = deferred<{ connectionVerified: false }>()
      const write = vi.fn(() => answer.promise)
      let switched = false
      const app = createFixture({
        'external-clients:scan': () => [{
          tool: 'workbuddy', installed: true, pristine: automatic && !switched, configured: switched,
          configurationSource: switched ? 'xingmang' : 'missing',
        }],
        'models:list-configured': () => ['model-a'],
        'config:configure-external-tool': write,
      })
      onTestFinished(() => app.service.dispose())
      await app.ready()
      if (!automatic) await app.service.setSource({ toolId: 'workbuddy', source: 'account' })
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce())
      switched = true
      app.switchUser()
      app.service.accountSettled()
      answer.resolve({ connectionVerified: false })
      await vi.waitFor(async () => {
        const state = await app.service.getSnapshot()
        expect(state.ok && state.data.tools.find(({ id }) => id === 'workbuddy')).toMatchObject({ source: 'account' })
      })
      expect(app.notices()).toEqual([])
      expect(await app.service.setSource({ toolId: 'workbuddy', source: 'account' })).toMatchObject({ ok: true, data: { noChange: true } })
      expect(write).toHaveBeenCalledOnce()
    })

    it.each(['workbuddy', 'claude-desktop'] as const)('reconnects %s with the current account and its existing model before opening', async toolId => {
      const tool = toolId === 'workbuddy' ? 'workbuddy' : 'claudeDesktop'
      const model = tool === 'workbuddy' ? 'gpt-6' : 'claude-opus-5'
      let switched = false
      const open = vi.fn()
      const save = vi.fn(() => { switched = true })
      const app = createFixture({
        'config:get': () => ({ providers: { claude: anotherAccount(), codex: anotherAccount(), grok: anotherAccount() } }),
        'external-clients:scan': () => [{ tool, model, installed: true, configured: switched, usesAnotherAccount: !switched, configurationSource: switched ? 'xingmang' : 'other' }],
        'external-clients:switch-source': () => ({ outcome: 'reconnect' }),
        'account:list-keys': () => ({ keys: [{ id: 3, status: 1, name: 'current', group: 'standard' }] }),
        'account:list-groups': () => [{ name: 'standard' }],
        'account:get-key-options': () => ({ automatic: null }),
        'account:list-key-models': () => [model],
        'config:configure-external-tool': save,
        'external-clients:launch': open,
      }, undefined, { confirmAnotherAccount: async () => 'replace' })
      await app.ready()
      await launch(app, toolId)
      expect(app.notices()).toHaveLength(1)
      expect(save).toHaveBeenCalledExactlyOnceWith([tool, { credential: { kind: 'account', keyId: 3 }, model }, true], expect.anything())
      expect(app.run.mock.calls.map(([channel]) => channel)).not.toContain('external-clients:switch-source')
      expect(open).toHaveBeenCalledOnce()
      expect(save.mock.invocationCallOrder[0]).toBeLessThan(open.mock.invocationCallOrder[0])
    })

    function externalSwitch(tool: 'workbuddy' | 'claudeDesktop', replaceModel: boolean) {
      const toolId = tool === 'workbuddy' ? 'workbuddy' : 'claude-desktop'
      let switched = false
      const model = tool === 'workbuddy' ? 'gpt-6.3-astra' : 'claude-opus-5'
      const old = replaceModel ? 'claude-sonnet-4-6' : model
      let processes: number[] | undefined = [51, 52]
      const open = vi.fn()
      const save = vi.fn(() => {
        switched = true
        return { model, restartRequired: tool === 'claudeDesktop' }
      })
      const app = createFixture({
        'external-clients:scan': () => [{
          tool, installed: true, running: true, [externalClientProcessIds]: processes,
          model: switched ? model : old, configured: switched, usesAnotherAccount: !switched,
          configurationSource: switched ? 'xingmang' : 'other',
        }],
        'models:list-configured': () => [model],
        'config:configure-external-tool': save,
        'external-clients:launch': open,
      }, undefined, { confirmAnotherAccount: async () => 'replace' })
      async function switchCard() {
        await app.ready()
        expect(await app.service.setSource({ toolId, source: 'account', onlyIfAnotherAccount: true })).toMatchObject({ ok: true })
        await vi.waitFor(() => expect(app.notices()).toHaveLength(1))
      }
      async function pending() {
        const state = await app.service.getSnapshot()
        return state.ok && state.data.tools.find(({ id }) => id === toolId)?.needsRestart
      }
      return { app, open, save, switchCard, pending, setProcesses(ids?: number[]) { processes = ids } }
    }

    it.each(['workbuddy', 'claudeDesktop'] as const)('reports the confirmed replacement model on the %s card', async tool => {
      const f = externalSwitch(tool, true)
      await f.switchCard()
      expect(f.save).toHaveBeenCalledExactlyOnceWith([tool, expect.objectContaining({ model: 'claude-sonnet-4-6' }), true], expect.anything())
      expect(f.app.notices()[0]).toContain('型号')
      expect(f.app.notices()[0]).toContain(tool === 'workbuddy' ? 'gpt-6.3-astra' : 'claude-opus-5')
      expect(await f.pending()).toBe(tool === 'claudeDesktop')
    })

    it.each([true, false])('opens a running WorkBuddy after its live account switch, replacement=%s', async replaceModel => {
      const f = externalSwitch('workbuddy', replaceModel)
      await f.app.ready()
      await launch(f.app, 'workbuddy')
      expect(f.open).toHaveBeenCalledOnce()
      expect(await f.pending()).toBe(false)
      expect(f.app.notices()[0]).not.toContain('完全退出')
      if (replaceModel) expect(f.app.notices()[0]).toContain('gpt-6.3-astra')
    })

    it.each(['launch', 'recheck'])('recognizes a manual Claude restart on %s only once all old processes have left', async entry => {
      const f = externalSwitch('claudeDesktop', false)
      await f.switchCard()
      for (const ids of [undefined, [52, 61]]) {
        f.setProcesses(ids)
        await launch(f.app, 'claude-desktop')
        expect(f.open).not.toHaveBeenCalled()
        expect(await f.pending()).toBe(true)
      }
      f.setProcesses([61, 62])
      if (entry === 'recheck') {
        await f.app.service.recheck()
        await vi.waitFor(async () => expect(await f.pending()).toBe(false))
      }
      await launch(f.app, 'claude-desktop')
      expect(f.open).toHaveBeenCalledOnce()
      expect(await f.pending()).toBe(false)
    })

    it('uses the current running state on the next open after switching an external tool', async () => {
      let running = true
      let switched = false
      const open = vi.fn()
      const app = createFixture({
        'external-clients:scan': () => [{ tool: 'claudeDesktop', installed: true, running, configured: switched, usesAnotherAccount: !switched }],
        'models:list-configured': () => ['claude-opus-5'],
        'config:configure-external-tool': () => { switched = true },
        'external-clients:launch': open,
      }, undefined, { confirmAnotherAccount: async () => 'replace' })
      await app.ready()
      await launch(app, 'claude-desktop')
      expect(app.notices()[0]).toContain('完全退出')
      expect(open).not.toHaveBeenCalled()
      running = false
      await launch(app, 'claude-desktop')
      expect(open).toHaveBeenCalledOnce()
    })

    it.each([true, false])('says to quit an external tool that was open when its card switched the account, and stops once it is closed (open: %s)', async (open) => {
      // It was opened or closed after the page last looked, so only a fresh look tells.
      let running = !open
      let switched = false
      const app = createFixture({
        'external-clients:scan': () => [{ tool: 'claudeDesktop', installed: true, running, configured: switched, usesAnotherAccount: !switched, configurationSource: switched ? 'xingmang' : 'other' }],
        'models:list-configured': () => ['claude-opus-5'],
        'config:configure-external-tool': () => { switched = true },
      })
      await app.ready()
      running = open
      const finished = new Promise<AgentsDomainEvent>((resolve) => app.service.subscribe((event) => {
        if (event.type === 'notice' && event.action === 'change') resolve(event)
      }))
      expect(await app.service.setSource({ toolId: 'claude-desktop', source: 'account', onlyIfAnotherAccount: true })).toMatchObject({ ok: true })
      const notice = await finished
      expect(notice).toMatchObject({ tone: 'success', message: '已切换' })
      if (open) expect(notice).toMatchObject({ restartHint: '请完全退出 Claude 桌面端后重新打开，让新的账号设置生效。' })
      else expect(notice).not.toHaveProperty('restartHint')
      const pending = async () => {
        const state = await app.service.getSnapshot()
        return state.ok && state.data.tools.find(({ id }) => id === 'claude-desktop')?.needsRestart
      }
      expect(await pending()).toBe(open)
      running = false
      await app.service.recheck()
      await vi.waitFor(async () => expect(await pending()).toBe(false))
    })

    it('keeps what the self-check found when switching and opening in one go', async () => {
      let switched = false
      const app = createFixture({
        'config:get': () => ({ providers: { claude: switched ? { hasApiKey: true, matchesRelay: true, configurationOwnership: 'account' } : anotherAccount() } }),
        'config:switch-account-source': () => {
          switched = true
          return { message: '已改用当前账号，但余额不足。请充值后重试。', verified: false }
        },
      }, undefined, { confirmAnotherAccount: async () => 'replace' })
      await app.ready()
      await launch(app, 'claude')
      expect(app.run.mock.calls.filter(([channel]) => channel === 'cli:launch')).toHaveLength(1)
      expect(app.notices()).toEqual(['已打开 Claude Code。已改用当前账号，但余额不足。请充值后重试'])
      expect(app.events.at(-1)).toMatchObject({ action: 'launch', tone: 'success', warning: true })
    })

    it('does not overwrite a manual edit made while the card was visible', async () => {
      let current = anotherAccount()
      const write = vi.fn(() => ({ message: '已换成当前账号' }))
      const app = createFixture({
        'config:get': () => ({ providers: { claude: current } }),
        'config:switch-account-source': write,
      })
      await app.ready()
      current = { ...current, configurationOwnership: 'manual', usesAnotherAccount: false }
      const finished = new Promise<void>(resolve => app.service.subscribe(event => {
        if (event.type === 'notice' && event.action === 'change') resolve()
      }))
      expect(await app.service.setSource({ toolId: 'claude', source: 'account', onlyIfAnotherAccount: true })).toMatchObject({ ok: true })
      await finished
      expect(app.notices()).toHaveLength(1)
      expect(write).not.toHaveBeenCalled()
      expect(app.notices()[0]).toContain('重新检测')
    })

    it('rechecks the lending tool inside the host before a guarded desktop switch', async () => {
      const configure = vi.fn()
      const config = { hasApiKey: true, matchesRelay: true, configurationOwnership: 'unknown' }
      const handlers = new Map<string, (...args: unknown[]) => unknown>()
      const ctx = {
        registerTrustedHandler: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
        options: { previewOnboarding: false },
        accountService: { getSessionState: () => ({ authenticated: true, account: { userId: 7 } }) },
        service: { getConfig: () => ({ providers: { codex: config } }), revealApiKey: () => 'fixture-only', configureExternalTool: configure },
      } as unknown as IpcHandlerContext
      const request = { credential: { kind: 'configured', provider: 'codex' }, model: 'gpt-6' }
      const save = (guard: unknown, input: object = request) => handlers.get('config:configure-external-tool')!({}, 'workbuddy', input, guard)
      registerConfigHandlers(ctx)
      await expect(save(true)).rejects.toThrow()
      registerConfigHandlers(ctx, 'agents')
      for (const invalid of ['yes', 1, null, false]) await expect(save(invalid)).rejects.toThrow()
      await expect(save(true, { ...request, automatic: true })).rejects.toThrow()
      await expect(save(true, { ...request, credential: { kind: 'manual', apiKey: 'fixture-only' } })).rejects.toThrow()
      await expect(save(true)).rejects.toThrow('当前账号')
      expect(configure).not.toHaveBeenCalled()
      config.configurationOwnership = 'account'
      await save(true)
      expect(configure).toHaveBeenCalledExactlyOnceWith('workbuddy', expect.objectContaining({ model: request.model }), expect.any(Function), 'configured', { onlyIfAnotherAccount: true })
    })
  })

  it('says so when an opened tool may still spend another account, and changes nothing by itself', async () => {
    const fixture = createFixture()
    fixture.config.providers.claude = { ...fixture.config.providers.claude, configurationOwnership: 'unknown' }
    await fixture.ready()
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.notices()).toEqual(['已打开 Claude Code。该工具可能未使用当前账号，请在「…」（管理）中确认「账号来源」']))
    expect(fixture.run.mock.calls.map(([channel]) => channel)).not.toContain('config:switch-account-source')
  })

  it.each(['claude', 'codex-desktop'] as const)('uses the current source in both directions on every open of %s', async (toolId) => {
    let ownership = 'account'
    const app = createFixture({
      'config:get': () => ({
        providers: Object.fromEntries(['claude', 'codex'].map((id) => [id, {
          hasApiKey: true, matchesRelay: true, configurationOwnership: ownership,
        }])),
      }),
      'desktop:launch-codex': () => undefined,
    })
    await app.ready()
    ownership = 'unknown'
    await app.service.launch({ toolId })
    await vi.waitFor(() => expect(app.notices()).toHaveLength(1))
    expect(app.notices()[0]).toContain('可能未使用当前账号')
    ownership = 'account'
    await app.service.launch({ toolId })
    await vi.waitFor(() => expect(app.notices()).toHaveLength(2))
    expect(app.notices()[1]).not.toContain('可能未使用当前账号')
  })

  it('does not reuse a stale account warning or lose the read-only warning after a folder choice', async () => {
    let ownership = 'unknown'
    const app = createFixture({
      'config:get': () => ({ providers: { claude: { hasApiKey: true, matchesRelay: true, configurationOwnership: ownership } } }),
      'workspace:choose': () => { ownership = 'manual'; return '/project' },
      'cli:launch': () => ({ workspaceReadOnly: true }),
    })
    await app.ready()
    await app.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(app.notices()).toHaveLength(1))
    expect(app.notices()[0]).toContain('只读')
    expect(app.notices()[0]).not.toContain('可能未使用当前账号')
  })

  it('stops before choosing a folder if the launch configuration cannot be checked', async () => {
    const read = vi.fn<() => unknown>()
    const app = createFixture({ 'config:get': read })
    read.mockReturnValue(app.config)
    await app.ready()
    read.mockImplementation(() => { throw new Error('暂时不能读取') })
    await app.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(app.notices()).toHaveLength(1))
    expect(app.notices()[0]).toContain('未能读取工具配置')
    expect(app.whenReady).not.toHaveBeenCalled()
    expect(app.run.mock.calls.filter(([channel]) => channel === 'workspace:choose' || channel === 'cli:launch')).toEqual([])
  })

  it('opens with advice when the source cannot be read instead of assuming the old source', async () => {
    let fail = false
    const app = createFixture({
      // 初检通过后，选完文件夹时才读不到来源。
      'workspace:choose': () => { fail = true; return '/project' },
      'config:get': () => {
        if (fail) throw new Error('暂时不能读取')
        return { providers: { claude: { hasApiKey: true, matchesRelay: true, configurationOwnership: 'account' } } }
      },
    })
    await app.ready()
    await app.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(app.notices()).toHaveLength(1))
    expect(app.notices()[0]).toMatch(/已打开.*未能确认.*账号来源/)
    expect(app.run).toHaveBeenCalledWith('cli:launch', expect.anything(), expect.anything())
  })

  it('does not start a CLI under the next account during the final source check', async () => {
    const pending = deferred<unknown>()
    let waiting = false
    const app = createFixture({
      'config:get': () => waiting ? pending.promise : { providers: { claude: { hasApiKey: true, matchesRelay: true, configurationOwnership: 'account' } } },
      'workspace:choose': () => { waiting = true; return '/project' },
    })
    await app.ready()
    app.run.mockClear()
    await app.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(app.run.mock.calls.map(([channel]) => channel)).toEqual(['config:get', 'workspace:choose', 'config:get']))
    expect(app.run.mock.calls.at(-1)?.[0]).toBe('config:get')
    app.switchUser()
    pending.resolve({ providers: {} })
    await vi.waitFor(() => expect(app.runtimeLog.exception).toHaveBeenCalled())
    expect(app.run).not.toHaveBeenCalledWith('cli:launch', expect.anything(), expect.anything())
    expect(app.events.filter((event) => event.type === 'notice' && event.sessionRevision !== 1)).toEqual([])
  })

  it.each([
    ['改用当前账号未完成：该文件已被设为只读（错误码 EPERM）。原配置未改动。', /未改动.*取消只读/],
    ['切回官方账号未完成：该工具的设置文件夹归电脑管理员所有（错误码 EACCES）。已恢复到切换前的配置。', /已恢复.*管理员/],
    ['切换前的备份未完成，已取消切换，配置未改动：EACCES', /备份.*未改动/],
    [`改用当前账号未完成：${'很长的原因'.repeat(42)}。自动恢复也未完成（EPERM），请在设置中恢复切换前的备份。`, /自动恢复.*未完成.*备份/],
    ['切回官方账号未完成：该文件已被设为只读（错误码 EPERM）。自动恢复也未完成（EACCES），请在设置中恢复切换前的备份。', /自动恢复.*未完成.*备份/],
    ['EPERM', /未能切换/],
  ] as const)('keeps the known switch outcome without exposing technical details (%#)', async (message, expected) => {
    const fixture = createFixture({ 'config:switch-account-source': () => { throw new Error(message) } })
    await fixture.ready()
    await fixture.service.setSource({ toolId: 'claude', source: 'official' })
    await vi.waitFor(() => expect(fixture.notices()).toHaveLength(1))
    expect(fixture.notices()[0]).toMatch(expected)
    expect(fixture.notices()[0]).not.toMatch(/仍使用原来|错误码|EPERM|EACCES|很长的原因/)
  })

  it('does not promise the old settings after a failed credential save or hide a recovery failure', () => {
    const describe = (reason: string) => describeOwnKeyFailure(new Error(reason), 'private-input')
    expect(describe('配置写入失败，且部分文件无法自动回滚；请从 .bak 备份恢复')).toMatch(/恢复.*未完成.*备份/)
    expect(describe('配置已写入，但临时文件无法安全清理')).toContain('已写入')
    expect(describe('该文件已被设为只读（错误码 EPERM）')).toContain('取消只读')
    expect(describe('private-input EPERM')).not.toMatch(/原来的设置|private-input|EPERM/)
  })

  it('treats a cancelled DeepSeek switch as neither a change nor a failure on both Codex tools', async () => {
    const cancel = vi.fn(() => null)
    const app = createFixture({ 'config:switch-account-source': cancel })
    Object.assign(app.config.providers.codex, { matchesRelay: false, codexDeepSeek: true, configurationOwnership: 'manual' })
    app.installed.add('codex')
    app.installed.add('codex-desktop')
    await app.ready()
    for (const toolId of ['codex', 'codex-desktop'] as const) {
      const published = deferred<void>()
      const unsubscribe = app.service.subscribe(event => { if (event.type === 'change-cancelled' && event.toolId === toolId) published.resolve() })
      await expect(app.service.setSource({ toolId, source: 'account' })).resolves.toMatchObject({ ok: true })
      await published.promise
      unsubscribe()
    }
    expect(cancel).toHaveBeenCalledTimes(2)
    expect(app.runtimeLog.exception).not.toHaveBeenCalled()
    expect(app.notices()).toEqual([])
  })

  it('switches the account source through the one path that backs up and rolls back', async () => {
    const fixture = createFixture({
      'config:switch-account-source': () => ({ message: '已切换到官方账号', runningTools: { running: ['claude'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false } }),
    })
    await fixture.ready()
    await vi.waitFor(async () => expect(await fixture.service.setSource({ toolId: 'claude', source: 'account' })).toMatchObject({ ok: true }))
    expect(fixture.run.mock.calls.some(([channel]) => channel === 'config:switch-account-source')).toBe(false)
    expect(await fixture.service.setSource({ toolId: 'claude', source: 'official' })).toMatchObject({ ok: true })
    expect(await fixture.service.setSource({ toolId: 'claude', source: 'official' })).toMatchObject({ ok: false, error: { code: 'TOOL_BUSY' } })
    await vi.waitFor(() => expect(fixture.notices()).toEqual(['已切换到官方账号']))
    const result = await fixture.service.getSnapshot()
    expect(result.ok && result.data.tools.find(({ id }) => id === 'claude')?.needsRestart).toBe(true)
  })

  // The same notice can follow a click on the card, in its dialog (「在终端中打开」) or in the terminal, so it names no button.
  it.each(['codex', 'claude', 'grok'] as const)('names no button that may be out of reach after a failed %s launch', async (toolId) => {
    setPageNamesUi('1.0')
    onTestFinished(() => setPageNamesUi('classic'))
    const app = createFixture({
      'cli:launch': () => { throw new Error(macosFolderAccessHintLines.unreadable[1]) },
    })
    app.installed.add(toolId)
    await app.ready()
    await app.service.launch({ toolId })
    await vi.waitFor(() => expect(app.notices()).toHaveLength(1))
    const advice = app.notices()[0]!.split('再返回星芒').at(-1)
    expect(advice).toBe('打开这个工具。')
  })

  // 变更记录会真的原子落盘。等服务的完成事件，不用轮询猜写完了没有。
  function nextNotice(app: ReturnType<typeof createFixture>): Promise<void> {
    return new Promise<void>((resolve) => {
      const unsubscribe = app.service.subscribe((event) => {
        if (event.type !== 'notice') return
        unsubscribe()
        resolve()
      })
    })
  }

  it.each([
    ['codex', 'chatgpt'],
    ['codex-desktop', 'apikey'],
  ] as const)('lets %s switch back to official once with %s on a relay and refreshes both tools from disk', async (toolId, mode) => {
    const roots = providerRoots(fs.realpathSync(temporaryHome()))
    onTestFinished(removeTemporaryHomes)
    saveProviderConfig('codex', 'test-only', testModels.codex, 'reset', roots, {}, providerBaseUrls)
    if (mode === 'chatgpt') {
      // 在终端重新登录只改了登录文件，地址还留在原处。
      fs.writeFileSync(path.join(roots.codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: chatGptTokens() }))
    }
    const read = () => toNativeConfigSummary(inspectProviderConfig('codex', roots))
    const switchSource = vi.fn(() => {
      switchProviderToOfficialAccount('codex', roots)
      return { message: '已切回官方账号' }
    })
    const app = createFixture({
      'config:get': () => ({ providers: { codex: read() } }),
      'config:switch-account-source': switchSource,
    })
    app.installed.add('codex')
    app.installed.add('codex-desktop')
    if (mode === 'apikey') app.officialProviders.push('codex')
    await app.ready()
    const before = read()
    expect(before).toMatchObject({ codexAuthMode: mode, hasApiKey: mode === 'apikey', matchesRelay: mode === 'apikey' })
    expect(before.actualBaseUrl).toBe(providerBaseUrls.codex)
    const done = nextNotice(app)
    expect(await app.service.setSource({ toolId, source: 'official' })).toEqual({ ok: true, data: { accepted: true } })
    await done
    expect(app.notices()).toEqual(['已切回官方账号'])
    expect(app.run).toHaveBeenCalledWith('config:switch-account-source', ['codex', 'official'], expect.anything())
    const after = read()
    expect(after).toMatchObject({ actualBaseUrl: '', hasApiKey: false })
    if (mode === 'chatgpt') expect(after.codexAuthMode).toBe('chatgpt')
    const snapshot = await app.service.getSnapshot()
    for (const id of ['codex', 'codex-desktop'] as const) {
      expect(snapshot.ok && snapshot.data.tools.find((tool) => tool.id === id)?.source).toBe('official')
      expect(await app.service.setSource({ toolId: id, source: 'official' })).toMatchObject({ data: { noChange: true } })
    }
    expect(switchSource).toHaveBeenCalledTimes(1)
  })

  describe('opening Codex Desktop after a settings change', () => {
    const desktop = { toolId: 'codex-desktop' } as const
    const changedAt = Date.parse('2026-12-28T06:00:00.000Z')

    afterEach(removeTemporaryHomes)

    async function openDesktop(app: ReturnType<typeof createFixture>, twice = false) {
      const completed = nextNotice(app)
      if (twice) await Promise.all([app.service.launch(desktop), app.service.launch(desktop)])
      else await app.service.launch(desktop)
      await completed
    }

    function macSettings() {
      const roots = providerRoots(fs.realpathSync(temporaryHome()))
      fs.mkdirSync(roots.codexHome)
      const file = path.join(roots.codexHome, 'config.toml')
      fs.writeFileSync(file, 'model = "model-a"\n')
      let time = changedAt
      const now = () => time
      const observe = createMacCodexSettings(path.join(roots.userHome, 'data'), roots, now)
      const readSettings = (provider: ActiveProviderId) => readToolSettings(provider, roots, now)
      return { file, now, observe, readSettings, advance() { time += 60_000 } }
    }

    it.each(['started', 'running', 'quit', 'unknown'] as const)(
      'uses the Mac process state after confirming an account switch (%s)', async scenario => {
        const settings = macSettings()
        let started: number | 'stopped' | null = scenario === 'started' ? 'stopped' : changedAt - 1
        let switched = false
        const launch = vi.fn()
        const app = createFixture({
          'config:get': () => ({ providers: { codex: {
            hasApiKey: true, matchesRelay: true,
            configurationOwnership: switched ? 'account' : 'unknown', usesAnotherAccount: !switched,
          } } }),
          'config:switch-account-source': () => {
            switched = true
            fs.writeFileSync(settings.file, 'model = "model-b"\n')
            return { message: '已换成当前账号' }
          },
          'tools:inspect-running': () => ({ running: [], unknown: [], codexDesktopRunning: started !== 'stopped' }),
          'desktop:launch-codex': launch,
        }, undefined, {
          platform: 'darwin', readSettings: settings.readSettings, macCodexSettings: settings.observe,
          macCodexLaunchTime: async () => started, now: settings.now,
          async confirmAnotherAccount() {
            started = scenario === 'quit' ? 'stopped' : scenario === 'unknown' ? null : changedAt - 1
            settings.advance()
            return 'replace'
          },
        })
        onTestFinished(() => app.service.dispose())
        app.installed.add('codex-desktop')
        await app.ready()
        await openDesktop(app)
        expect(switched).toBe(true)
        if (scenario !== 'quit') {
          expect(launch).not.toHaveBeenCalled()
          expect(app.notices().at(-1)).toMatch(/账号已换好.*⌘Q.*完全退出/)
          await openDesktop(app)
          expect(launch).not.toHaveBeenCalled()
          started = 'stopped'
          await openDesktop(app)
        }
        expect(launch).toHaveBeenCalledOnce()
        expect(app.notices().at(-1)).toBe('已打开 Codex 桌面端')
      },
    )

    it('distinguishes plain launches from advice without parsing the localized text', async () => {
      const settings = macSettings()
      let started: number | 'stopped' | null = 'stopped'
      const app = createFixture({ 'desktop:launch-codex': () => {} }, undefined, {
        platform: 'darwin', readSettings: settings.readSettings, macCodexSettings: settings.observe,
        macCodexLaunchTime: async () => started, now: settings.now,
      })
      await app.ready()
      await openDesktop(app)
      started = null
      await openDesktop(app)
      const notices = app.events.filter(event => event.type === 'notice')
      expect(notices[0]).not.toHaveProperty('warning')
      expect(notices[1]).toMatchObject({ warning: true, message: expect.stringContaining('如果 Codex 桌面端还开着') })
    })

    it('observes settings after starting the Mac app before a later background change', async () => {
      const settings = macSettings()
      let started: number | 'stopped' = 'stopped'
      const launch = vi.fn(() => {
        started = settings.now() + 1
        settings.advance()
      })
      const app = createFixture({ 'desktop:launch-codex': launch }, undefined, {
        platform: 'darwin', readSettings: settings.readSettings, macCodexSettings: settings.observe,
        macCodexLaunchTime: async () => started, now: settings.now,
      })
      await app.ready()
      await openDesktop(app)
      settings.advance()
      fs.writeFileSync(settings.file, 'model = "model-b"\n')
      await openDesktop(app)
      expect(app.notices().at(-1)).toMatch(/仍在运行.*⌘Q/)
      expect(launch).toHaveBeenCalledOnce()
    })

    it('does not record a provisional source when an automatic refresh races rollback', async () => {
      const settings = macSettings()
      await settings.observe('stopped')
      settings.advance()
      const checking = deferred<void>()
      const finish = deferred<void>()
      const launch = vi.fn<Handler>()
      const app = createFixture({
        'desktop:launch-codex': launch,
        'config:switch-account-source': async () => {
          fs.writeFileSync(settings.file, 'model = "temporary"\n')
          checking.resolve()
          await finish.promise
          fs.writeFileSync(settings.file, 'model = "model-a"\n')
          throw new Error('已恢复到切换前的配置。')
        },
      }, undefined, {
        platform: 'darwin', readSettings: settings.readSettings, macCodexSettings: settings.observe,
        macCodexLaunchTime: async () => changedAt, now: settings.now,
      })
      app.installed.add('codex-desktop')
      await app.ready()
      await app.service.setSource({ ...desktop, source: 'official' })
      await checking.promise
      const done = nextNotice(app)
      app.toolsChanged()
      await vi.waitFor(() => expect(app.run.mock.calls.filter(([name]) => name === 'config:get').length).toBeGreaterThan(1))
      settings.advance()
      finish.resolve()
      await done
      await openDesktop(app)
      expect(app.notices().at(-1)).toBe('已打开 Codex 桌面端')
      expect(launch).toHaveBeenCalledOnce()
    })

    it('never applies a delayed stopped report to a newer configuration', async () => {
      const settings = macSettings()
      const app = createFixture({
        'models:list': () => ['gpt-x'],
        'config:save': () => fs.writeFileSync(settings.file, 'model = "model-b"\n'),
        'tools:inspect-running': () => {
          settings.advance()
          fs.writeFileSync(settings.file, 'model = "model-c"\n')
          return { running: [], unknown: [], codexDesktopRunning: false }
        },
      }, undefined, { platform: 'darwin', macCodexSettings: settings.observe, readSettings: settings.readSettings, now: settings.now })
      app.installed.add('codex')
      await app.ready()
      expect((await app.service.saveOwnKey({ toolId: 'codex', ownApiKey: 'fixture-only' })).ok).toBe(true)
      // 打开新窗口前后又改过一次。迟到的「已退出」不能把这次变化当成启动时的基线。
      expect(await settings.observe(changedAt - 1)).toBe('outdated')
    })

    it.each(['win32', 'darwin'] as const)('ignores formatting-only Codex rewrites on %s', async platform => {
      const settings = macSettings()
      const auth = path.join(path.dirname(settings.file), 'auth.json')
      fs.writeFileSync(settings.file, '\uFEFF# local comment\n\nmodel = "model-a"\n')
      fs.writeFileSync(auth, '{"OPENAI_API_KEY":"fixture-only"}')
      const app = createFixture({
        'models:list': () => ['gpt-x'],
        'config:save': () => {
          fs.writeFileSync(settings.file, 'model = "model-a"\n')
          fs.writeFileSync(auth, JSON.stringify({ OPENAI_API_KEY: 'fixture-only' }, null, 2))
        },
        'tools:inspect-running': () => ({ running: ['codex'], unknown: [], codexDesktopRunning: true, canRestartCodexDesktop: true }),
      }, undefined, { platform, readSettings: settings.readSettings, macCodexSettings: settings.observe, now: settings.now })
      app.installed.add('codex')
      app.installed.add('codex-desktop')
      await app.ready()
      const saved = await app.service.saveOwnKey({ ...desktop, ownApiKey: 'fixture-only' })
      expect(saved).toEqual({ ok: true, data: { accepted: true } })
      const state = await app.service.getSnapshot()
      expect(state.ok && state.data.tools.filter(tool => tool.needsRestart)).toEqual([])
    })

    it('does not ask to quit after identical writes from either entry, even when the window is open', async () => {
      const settings = macSettings()
      const auth = path.join(path.dirname(settings.file), 'auth.json')
      const save = () => {
        fs.writeFileSync(settings.file, 'model = "model-a"\n')
        fs.writeFileSync(auth, '{"OPENAI_API_KEY":"fixture-only"}')
      }
      save()
      await settings.observe()
      settings.advance()
      const launch = vi.fn<Handler>()
      const app = createFixture({
        'models:list': () => ['gpt-x'],
        'config:save': save,
        'tools:inspect-running': () => ({ running: ['codex'], unknown: [], codexDesktopRunning: true }),
        'desktop:launch-codex': launch,
      }, undefined, { platform: 'darwin', readSettings: settings.readSettings, macCodexSettings: settings.observe, macCodexLaunchTime: async () => changedAt, now: settings.now })
      app.installed.add('codex')
      app.installed.add('codex-desktop')
      await app.ready()
      for (const toolId of ['codex-desktop', 'codex', 'codex-desktop'] as const) {
        const result = await app.service.saveOwnKey({ toolId, ownApiKey: 'fixture-only' })
        expect(result).toEqual({ ok: true, data: { accepted: true } })
        await openDesktop(app)
        expect(app.notices().at(-1)).toBe('已打开 Codex 桌面端')
      }
      expect(launch).toHaveBeenCalledTimes(3)
    })

    it.each(['project trust', 'official token refresh'])('activates the same Mac window after Codex updates %s', async edit => {
      const settings = macSettings()
      const auth = path.join(path.dirname(settings.file), 'auth.json')
      const login = (revision: number) => fs.writeFileSync(auth, JSON.stringify({
        auth_mode: 'chatgpt', tokens: { account_id: 'same-account', id_token: 'mock-' + revision, access_token: 'mock-' + revision },
      }))
      login(1)
      await settings.observe()
      settings.advance()
      const launch = vi.fn<Handler>()
      const app = createFixture({ 'desktop:launch-codex': launch }, undefined, {
        platform: 'darwin', readSettings: settings.readSettings, macCodexSettings: settings.observe,
        macCodexLaunchTime: async () => changedAt, now: settings.now,
      })
      await app.ready()
      await openDesktop(app)
      settings.advance()
      if (edit === 'project trust') fs.appendFileSync(settings.file, '\n[projects."/work/project"]\ntrust_level = "trusted"\n')
      else login(2)
      await openDesktop(app)
      expect(launch.mock.calls.map(([args]) => args)).toEqual([['open'], ['open']])
      expect(app.notices()).toEqual(['已打开 Codex 桌面端', '已打开 Codex 桌面端'])
    })

    it.each(['identified', 'unidentified'])('opens with conditional advice only for the window predating an official account switch (%s)', async kind => {
      const settings = macSettings()
      const auth = path.join(path.dirname(settings.file), 'auth.json')
      const login = (account: string | undefined, revision: number) => fs.writeFileSync(auth, JSON.stringify({
        auth_mode: 'chatgpt', tokens: { account_id: account, id_token: 'mock-' + revision, access_token: 'mock-' + revision },
      }))
      const first = kind === 'identified' ? 'first-account' : undefined
      login(first, 1)
      await settings.observe()
      settings.advance()
      let started = changedAt
      const launch = vi.fn<Handler>()
      const app = createFixture({ 'desktop:launch-codex': launch }, undefined, {
        platform: 'darwin', macCodexSettings: settings.observe, macCodexLaunchTime: async () => started, now: settings.now,
      })
      await app.ready()
      login(first, kind === 'identified' ? 2 : 1)
      await openDesktop(app)
      expect(app.notices().at(-1)).toBe('已打开 Codex 桌面端')
      settings.advance()
      login(kind === 'identified' ? 'second-account' : undefined, 3)
      await openDesktop(app)
      expect(app.notices().at(-1)).toMatch(/已打开.*如果 Codex 桌面端还开着.*⌘Q/)
      started = settings.now() + 1
      settings.advance()
      await openDesktop(app)
      expect(app.notices().at(-1)).toBe('已打开 Codex 桌面端')
      expect(launch).toHaveBeenCalledTimes(3)
      expect(JSON.stringify([app.events, app.runtimeLog.log.mock.calls])).not.toContain('-account')
    })

    it('does not ask to quit when the original model is restored before the running check returns', async () => {
      const settings = macSettings()
      await settings.observe()
      settings.advance()
      const launch = vi.fn<Handler>()
      const app = createFixture({
        'models:list': () => ['gpt-x'],
        'config:save': () => fs.writeFileSync(settings.file, 'model = "model-b"\n'),
        'tools:inspect-running': () => {
          settings.advance()
          fs.writeFileSync(settings.file, 'model = "model-a"\n')
          return { running: [], unknown: [], codexDesktopRunning: true }
        },
        'desktop:launch-codex': launch,
      }, undefined, {
        platform: 'darwin', macCodexLaunchTime: async () => changedAt, macCodexSettings: settings.observe,
        readSettings: settings.readSettings, now: settings.now,
      })
      app.installed.add('codex-desktop')
      await app.ready()
      expect(await app.service.saveOwnKey({ ...desktop, ownApiKey: 'fixture-only' })).toEqual({ ok: true, data: { accepted: true } })
      await openDesktop(app)
      expect(launch).toHaveBeenCalledOnce()
      expect(app.notices().at(-1)).toBe('已打开 Codex 桌面端')
    })

    it.each(['Xingmang', 'system'])('does not ask a window opened by %s after saving to quit when the running check arrives late', async via => {
      const settings = macSettings()
      const checking = deferred<void>()
      const running = deferred<void>()
      let started: number | 'stopped' = 'stopped'
      const launch = vi.fn(() => { started = settings.now() })
      const app = createFixture({
        'account:configure-managed-clis': () => {
          fs.writeFileSync(settings.file, 'model = "model-b"\n')
          return { configured: ['codex'], failed: [] }
        },
        'tools:inspect-running': async () => {
          checking.resolve()
          await running.promise
          return { running: [], unknown: [], codexDesktopRunning: true }
        },
        'desktop:launch-codex': launch,
      }, undefined, {
        platform: 'darwin', readSettings: settings.readSettings, macCodexSettings: settings.observe,
        macCodexLaunchTime: async () => started, now: settings.now,
      })
      app.installed.add('codex')
      app.installed.add('codex-desktop')
      await app.ready()
      await app.service.setModel({ toolId: 'codex', modelId: 'model-b' })
      await checking.promise
      settings.advance()
      if (via === 'Xingmang') await openDesktop(app)
      else started = settings.now()
      settings.advance()
      const done = nextNotice(app)
      running.resolve()
      await done
      const notice = app.events.find(event => event.type === 'notice' && event.action === 'change')
      expect(notice).toMatchObject({ tone: 'success', message: '默认模型已更改' })
      expect(notice).not.toHaveProperty('restartHint')
      await openDesktop(app)
      expect(app.notices().at(-1)).toBe('已打开 Codex 桌面端')
      expect(launch).toHaveBeenCalledTimes(via === 'Xingmang' ? 2 : 1)
    })

    it('gives conditional advice when the Mac launch falls inside the write interval', async () => {
      const settings = macSettings()
      const launch = vi.fn<Handler>()
      const app = createFixture({
        'models:list': () => ['gpt-x'],
        'config:save': () => {
          settings.advance()
          fs.writeFileSync(settings.file, 'model = "model-b"\n')
        },
        'tools:inspect-running': () => ({ running: [], unknown: [], codexDesktopRunning: true }),
        'desktop:launch-codex': launch,
      }, undefined, {
        platform: 'darwin', readSettings: settings.readSettings, macCodexSettings: settings.observe,
        macCodexLaunchTime: async () => changedAt + 1, now: settings.now,
      })
      app.installed.add('codex-desktop')
      await app.ready()
      const result = await app.service.saveOwnKey({ ...desktop, ownApiKey: 'fixture-only' })
      expect(result).toMatchObject({ data: { restartHint: expect.stringMatching(/^如果 Codex.*⌘Q/) } })
      await openDesktop(app)
      expect(launch).toHaveBeenCalledOnce()
      expect(app.notices().at(-1)).toMatch(/已打开.*如果 Codex.*⌘Q/)
    })

    it('drops advice if the account changes during the final Mac settings check', async () => {
      const settings = macSettings()
      const checking = deferred<void>()
      const checked = deferred<'outdated'>()
      const app = createFixture({
        'models:list': () => ['gpt-x'],
        'config:save': () => fs.writeFileSync(settings.file, 'model = "model-b"\n'),
        'tools:inspect-running': () => ({ running: [], unknown: [], codexDesktopRunning: true }),
      }, undefined, {
        platform: 'darwin', readSettings: settings.readSettings, now: settings.now,
        macCodexLaunchTime: async () => changedAt - 1,
        macCodexSettings: async (started, reading) => {
          if (typeof started !== 'number') return settings.observe(started, reading)
          checking.resolve()
          return checked.promise
        },
      })
      app.installed.add('codex-desktop')
      await app.ready()
      const saving = app.service.saveOwnKey({ ...desktop, ownApiKey: 'fixture-only' })
      await checking.promise
      app.switchUser()
      checked.resolve('outdated')
      expect(await saving).toEqual({ ok: true, data: { accepted: true } })
    })

    it('keeps an exit reminder across an identical resave until the previous window exits', async () => {
      const settings = macSettings()
      const started = vi.fn<() => Promise<number | 'stopped' | null>>(async () => changedAt - 1)
      const launch = vi.fn<Handler>()
      const app = createFixture({
        'models:list': () => ['gpt-x'],
        'config:save': () => fs.writeFileSync(settings.file, 'model = "model-b"\n'),
        'tools:inspect-running': () => ({ running: [], unknown: [], codexDesktopRunning: true }),
        'desktop:launch-codex': launch,
      }, undefined, { platform: 'darwin', readSettings: settings.readSettings, macCodexSettings: settings.observe, macCodexLaunchTime: started, now: settings.now })
      app.installed.add('codex-desktop')
      await app.ready()
      const save = () => app.service.saveOwnKey({ ...desktop, ownApiKey: 'fixture-only' })
      const first = await save()
      expect(first).toMatchObject({ data: { restartHint: expect.stringContaining('⌘Q') } })
      expect(first.ok && first.data.restartHint).not.toContain('如果')
      settings.advance()
      expect(await save()).toEqual({ ok: true, data: { accepted: true } })
      await openDesktop(app)
      expect(launch).not.toHaveBeenCalled()
      expect(app.notices().at(-1)).toMatch(/仍在运行.*⌘Q/)
      started.mockResolvedValue('stopped')
      await openDesktop(app)
      expect(launch).toHaveBeenCalledOnce()
      expect(app.notices().at(-1)).toBe('已打开 Codex 桌面端')
    })

    it.each(['long', 'unchanged', 'changed'] as const)('separates the quota warning from any exit advice on switch (%s)', async (scenario) => {
      const settings = macSettings()
      const check = classifyConnectionResponse({ name: 'Codex', model: 'model-a', protocol: 'openai-models' }, 403, '用户额度不足', {})
      const summary = scenario === 'long' ? '当前账号余额不足，无法使用这个模型，请先为当前账号充值后再试' : check.summary
      const nextStep = scenario === 'long' ? '请前往个人中心查看当前账号的余额和用量，确认充值到账以后再重新检查该工具的连接' : check.nextStep
      const switchSource = async () => {
        if (scenario !== 'unchanged') fs.writeFileSync(settings.file, 'model = "model-b"\n')
      }
      const change = () => switchAccountSource({
        wasOfficial: () => true, createBackup: () => ({ id: 'fixture' }), restoreBackup: () => {},
        writeAccountConfig: switchSource, writeOfficialConfig: async () => {}, setOfficialPreference: async () => {},
        restoreOfficialCredentials: async () => {}, officialLoginPresent: () => true,
        checkConnection: async () => ({
          provider: 'codex', siteId: 'solov', ...check, status: 403, endpoint: null,
          model: null, detail: null, durationMs: 1, checkedAt: '2026-12-28T00:00:00.000Z',
          summary, nextStep,
        }),
        inspectRunning: async () => ({ running: [], unknown: ['codex'], codexDesktopRunning: true, canRestartCodexDesktop: false }),
      }, 'codex', 'account')
      const switchAccount = vi.fn(change)
      const app = createFixture({ 'config:switch-account-source': switchAccount }, undefined, {
        platform: 'darwin', readSettings: settings.readSettings, macCodexSettings: settings.observe, now: settings.now,
        macCodexLaunchTime: async () => changedAt - 1,
      })
      app.config.providers.codex.configurationOwnership = 'manual'
      app.installed.add('codex-desktop')
      await app.ready()
      const done = nextNotice(app)
      await app.service.setSource({ ...desktop, source: 'account' })
      await done
      const switched = await switchAccount.mock.results[0].value
      if (scenario === 'long') expect(switched.message.length).toBeGreaterThan(160)
      expect(app.notices()[0]).toContain(scenario === 'long' ? '余额不足' : '账号额度不足')
      expect(app.notices()[0]).toContain(nextStep)
      expect(app.notices()[0]).not.toContain('⌘Q')
      const notice = app.events.find(event => event.type === 'notice')
      expect(notice).toMatchObject({ action: 'change', sessionRevision: 1 })
      if (scenario === 'unchanged') expect(notice?.restartHint).toBeUndefined()
      else expect(notice?.restartHint).toContain('⌘Q')
    })

    it.each(['EPERM', '/tmp/fixture', '文件被占用'.repeat(40)])('keeps manual recovery instructions after a failed switch and restore (%#)', async reason => {
      const settings = macSettings()
      const restoreBackup = vi.fn(() => { throw new Error(reason) })
      const app = createFixture({
        'config:switch-account-source': () => switchAccountSource({
          wasOfficial: () => true, createBackup: () => ({ id: 'fixture' }), restoreBackup,
          writeAccountConfig: async () => fs.writeFileSync(settings.file, 'model = "model-b"\n'),
          writeOfficialConfig: async () => {}, setOfficialPreference: async () => {},
          restoreOfficialCredentials: async () => {}, officialLoginPresent: () => true,
          checkConnection: async () => ({
            provider: 'codex', siteId: 'solov', ok: false, layer: 'credential', status: 401, endpoint: null,
            model: null, detail: null, durationMs: 1, checkedAt: '2026-12-28T00:00:00.000Z',
            summary: '密钥不可用', nextStep: '请重新登录',
          }),
        }, 'codex', 'account'),
      })
      app.config.providers.codex.configurationOwnership = 'manual'
      app.installed.add('codex-desktop')
      await app.ready()
      const done = nextNotice(app)
      await app.service.setSource({ ...desktop, source: 'account' })
      await done
      expect(restoreBackup).toHaveBeenCalledWith('fixture')
      expect(fs.readFileSync(settings.file, 'utf8')).toContain('model-b')
      expect(app.events).toContainEqual(expect.objectContaining({
        action: 'change', sessionRevision: 1, tone: 'problem',
        message: expect.stringMatching(/自动恢复.*未完成.*查看备份.*切换前/),
      }))
      expect(app.notices()[0]).not.toContain(reason)
      expect(app.notices()[0]).not.toContain('仍使用原来的账号')
    })

    it('scopes a failed switch to the initiating login just like a successful one', async () => {
      const app = createFixture({ 'config:switch-account-source': () => { throw new Error('账号暂时无法切换') } })
      app.installed.add('codex-desktop')
      await app.ready()
      const done = nextNotice(app)
      await app.service.setSource({ ...desktop, source: 'official' })
      await done
      expect(app.events).toContainEqual(expect.objectContaining({
        type: 'notice', tone: 'problem', action: 'change', sessionRevision: 1, message: '账号暂时无法切换',
      }))
    })

    it('does not block activation on a newer file timestamp when the file is byte-for-byte identical', async () => {
      const settings = macSettings()
      await settings.observe()
      settings.advance()
      const launch = vi.fn<Handler>()
      const app = createFixture({ 'desktop:launch-codex': launch }, undefined, {
        platform: 'darwin', macCodexLaunchTime: async () => changedAt, now: settings.now,
        macCodexSettings: settings.observe,
      })
      await app.ready()
      for (const offset of [1, 2]) {
        fs.writeFileSync(settings.file, 'model = "model-a"\n')
        Object.assign(app.config.providers.codex, { updatedAt: new Date(changedAt + offset).toISOString() })
        await openDesktop(app)
        expect(app.notices()).toHaveLength(offset)
      }
      expect(launch).toHaveBeenCalledTimes(2)
      expect(app.notices()).toEqual(['已打开 Codex 桌面端', '已打开 Codex 桌面端'])
    })

    it.each([true, null, false])('returns only conditional restart advice after a personal key save (running: %s)', async (running) => {
      const app = createFixture({
        'models:list': () => ['gpt-x'],
        'config:save': () => undefined,
        'tools:inspect-running': () => ({ running: [], unknown: [], codexDesktopRunning: running, canRestartCodexDesktop: false }),
      }, undefined, { platform: 'darwin' })
      app.installed.add('codex')
      app.installed.add('codex-desktop')
      await app.ready()
      for (const toolId of ['codex', 'codex-desktop'] as const) {
        const ownApiKey = 'test-only-customer-credential-' + toolId
        const result = await app.service.saveOwnKey({ toolId, ownApiKey })
        expect(result.ok).toBe(true)
        if (running === false) expect(result).toEqual({ ok: true, data: { accepted: true } })
        else expect(result).toMatchObject({ data: { accepted: true, restartHint: expect.stringMatching(/Codex.*⌘Q.*完全退出/) } })
        expect(JSON.stringify([result, app.events, app.runtimeLog.log.mock.calls, app.runtimeLog.exception.mock.calls])).not.toContain(ownApiKey)
      }
    })

    it('stops a previous login before looking at the next Codex configuration on a late model reply', async () => {
      const models = deferred<string[]>()
      const inspect = vi.fn<Parameters<typeof createAgentsService>[0]['macCodexSettings']>(async () => 'unknown')
      const app = createFixture({ 'models:list': () => models.promise }, undefined, {
        platform: 'darwin', macCodexSettings: inspect,
      })
      app.installed.add('codex')
      await app.ready()
      const saving = app.service.saveOwnKey({ toolId: 'codex', ownApiKey: 'preview-only' })
      app.switchUser()
      inspect.mockClear()
      models.resolve(['gpt-x'])
      expect(await saving).toMatchObject({ ok: false, error: { code: 'CREDENTIAL_NOT_SAVED' } })
      expect(app.run.mock.calls.some(([channel]) => channel === 'config:save')).toBe(false)
      expect(inspect).not.toHaveBeenCalled()
    })

    it('tracks a key replacement through the writer even with identical previews and no timestamp in the summary', async () => {
      const settings = macSettings()
      const auth = path.join(path.dirname(settings.file), 'auth.json')
      const save = (middle: string) => fs.writeFileSync(auth, JSON.stringify({ OPENAI_API_KEY: 'fixture-' + middle + '-suffix' }))
      save('first')
      const launch = vi.fn<Handler>()
      const startedAt = vi.fn(async () => changedAt - 1)
      const app = createFixture({
        'models:list': () => ['gpt-x'],
        'config:save': () => save('other'),
        'tools:inspect-running': () => ({ running: [], unknown: [], codexDesktopRunning: true }),
        'desktop:launch-codex': launch,
      }, undefined, { platform: 'darwin', readSettings: settings.readSettings, macCodexLaunchTime: startedAt, macCodexSettings: settings.observe, now: settings.now })
      app.installed.add('codex-desktop')
      await app.ready()
      const result = await app.service.saveOwnKey({ ...desktop, ownApiKey: 'fixture-other-suffix' })
      expect(result).toMatchObject({ ok: true, data: { restartHint: expect.stringContaining('⌘Q') } })
      settings.advance()
      await openDesktop(app)
      expect(launch).not.toHaveBeenCalled()
      expect(app.notices().at(-1)).toContain('⌘Q')
      startedAt.mockResolvedValue(changedAt + 1)
      await openDesktop(app)
      expect(launch).toHaveBeenCalledOnce()
      expect(app.notices().at(-1)).toBe('已打开 Codex 桌面端')
    })

    it.each(['账号余额不足', '该工具的额度已用完', '本次未能确认可用'])('keeps the source switch warning and the Mac advice together (%s)', async (warning) => {
      const message = `已改用当前账号，但${warning}。请先检查账号和用量，确认可用后再试。Codex 还在运行。已经打开的窗口仍会使用先前的设置，请退出后重新打开。如果桌面端还在运行，也请退出再重新打开，以便让刚设置的账号生效。没有保存的内容请先保存。`
      expect(message.length).toBeLessThanOrEqual(160)
      const app = createFixture({
        'config:switch-account-source': () => ({ message, runningTools: { running: ['codex'], unknown: [], codexDesktopRunning: null } }),
      }, undefined, { platform: 'darwin' })
      app.config.providers.codex.configurationOwnership = 'manual'
      app.installed.add('codex-desktop')
      await app.ready()
      await app.service.setSource({ ...desktop, source: 'account' })
      await vi.waitFor(() => expect(app.notices()).toHaveLength(1))
      expect(app.notices()[0]).toContain(warning)
      expect(app.notices()[0]).not.toContain('⌘Q')
      expect(app.events).toContainEqual(expect.objectContaining({
        type: 'notice', action: 'change', sessionRevision: 1, restartHint: expect.stringMatching(/如果 Codex.*⌘Q.*完全退出/),
      }))
    })

    async function changed(platform: 'win32' | 'darwin', change: 'model' | 'source', running: boolean | null = true) {
      const settings = macSettings()
      if (change === 'source') fs.writeFileSync(settings.file, 'model = "model-a"\nmodel_provider = "Example"\n[model_providers.Example]\nbase_url = "https://one.invalid/v1"\n')
      const observe = vi.fn(settings.observe)
      const report = { running: ['codex'], unknown: [], codexDesktopRunning: running, canRestartCodexDesktop: platform === 'win32' }
      const launch = vi.fn<Handler>()
      const inspect = vi.fn(async () => report)
      const startedAt = vi.fn<() => Promise<number | 'stopped' | null>>(async () => {
        const { codexDesktopRunning } = await inspect()
        if (codexDesktopRunning === null) return null
        return codexDesktopRunning ? changedAt + (running ? -1 : 1) : 'stopped'
      })
      const app = createFixture({
        'tools:inspect-running': inspect,
        'account:configure-managed-clis': () => {
          fs.writeFileSync(settings.file, 'model = "model-b"\n')
          return { configured: ['codex'], failed: [] }
        },
        'config:switch-account-source': () => {
          fs.writeFileSync(settings.file, 'model = "model-a"\nmodel_provider = "openai"\n')
          return { message: '已切换到官方账号', runningTools: report }
        },
        'desktop:launch-codex': launch,
      }, undefined, { platform, readSettings: settings.readSettings, macCodexLaunchTime: startedAt, macCodexSettings: observe, now: settings.now })
      app.installed.add('codex')
      app.installed.add('codex-desktop')
      await app.ready()
      const completed = nextNotice(app)
      const result = change === 'model'
        ? await app.service.setModel({ toolId: 'codex', modelId: 'model-b' })
        : await app.service.setSource({ ...desktop, source: 'official' })
      expect(result.ok).toBe(true)
      await completed
      expect(app.notices()).toHaveLength(1)
      // 保存后的核对和每次点开各查一次。后面的用例单独计「打开原版」。
      expect(startedAt).toHaveBeenCalledTimes(platform === 'darwin' && running ? 1 : 0)
      startedAt.mockClear()
      inspect.mockClear()
      settings.advance()
      const snapshot = await app.service.getSnapshot()
      const restart = (id: AgentToolId) => snapshot.ok && snapshot.data.tools.find((tool) => tool.id === id)?.needsRestart
      return { ...app, report, launch, inspect, restart, startedAt, observe }
    }

    it.each(['model', 'source'] as const)('activates a Mac app relaunched outside Xingmang after the change (%s)', async (change) => {
      const app = await changed('darwin', change)
      app.report.codexDesktopRunning = false
      await app.service.recheck()
      app.report.codexDesktopRunning = true
      app.startedAt.mockResolvedValue(changedAt + 1)
      for (const count of [2, 3]) {
        await openDesktop(app)
        expect(app.notices()).toHaveLength(count)
      }
      expect(app.launch.mock.calls.map(([args]) => args)).toEqual([['open'], ['open']])
      expect(app.notices().slice(1)).toEqual(Array(2).fill('已打开 Codex 桌面端'))
    })

    it.each(['model', 'source'] as const)('checks again after an inconclusive first Mac launch (%s)', async (change) => {
      const app = await changed('darwin', change, null)
      await openDesktop(app)
      expect(app.notices()).toHaveLength(2)
      expect(app.notices()[1]).toMatch(/已打开.*如果.*⌘Q.*完全退出/)
      app.report.codexDesktopRunning = true
      app.startedAt.mockResolvedValue(changedAt + 1)
      await openDesktop(app)
      expect(app.notices()).toHaveLength(3)
      expect(app.launch.mock.calls.map(([args]) => args)).toEqual([['open'], ['open']])
      expect(app.notices()[2]).toBe('已打开 Codex 桌面端')
    })

    it('only asks a Mac user to quit when a running copy demonstrably predates the settings', async () => {
      const app = await changed('darwin', 'model')
      app.startedAt.mockResolvedValueOnce(null).mockResolvedValueOnce(changedAt).mockResolvedValueOnce(changedAt - 1)
      for (const count of [2, 3, 4]) {
        await openDesktop(app)
        expect(app.notices()).toHaveLength(count)
      }
      expect(app.launch.mock.calls.map(([args]) => args)).toEqual([['open'], ['open']])
      expect(app.notices()[1]).toMatch(/已打开.*如果.*⌘Q/)
      expect(app.notices()[3]).toMatch(/仍在运行.*⌘Q/)
    })

    it('checks the current settings on each Mac open even without a change in this session', async () => {
      const launch = vi.fn<Handler>()
      const startedAt = vi.fn(async () => changedAt)
      const settings = macSettings()
      await settings.observe()
      settings.advance()
      const app = createFixture({
        'desktop:launch-codex': launch,
      }, undefined, { platform: 'darwin', macCodexLaunchTime: startedAt, macCodexSettings: settings.observe, now: settings.now })
      await app.ready()
      await openDesktop(app)
      expect(app.notices()).toEqual(['已打开 Codex 桌面端'])
      settings.advance()
      fs.writeFileSync(settings.file, 'model = "model-b"\n')
      await openDesktop(app)
      expect(app.notices()[1]).toMatch(/仍在运行.*⌘Q/)
      fs.writeFileSync(settings.file, 'model = [')
      await openDesktop(app)
      expect(app.notices()[2]).toMatch(/已打开.*如果.*⌘Q/)
      expect(startedAt).toHaveBeenCalledTimes(3)
      expect(launch.mock.calls.map(([args]) => args)).toEqual([['open'], ['open']])
    })

    it('does not open Codex after an account change during the Mac timestamp check', async () => {
      const app = await changed('darwin', 'model')
      const reading = deferred<typeof app.config>()
      app.startedAt.mockImplementationOnce(async () => {
        app.run.mockImplementationOnce(() => reading.promise)
        return changedAt + 1
      })
      const reads = app.run.mock.calls.length
      await app.service.launch(desktop)
      await vi.waitFor(() => expect(app.run.mock.calls.length).toBe(reads + 2))
      expect(app.startedAt).toHaveBeenCalledOnce()
      expect(app.run.mock.calls.at(-1)?.[0]).toBe('config:get')
      app.switchUser()
      reading.resolve(app.config)
      await vi.waitFor(() => expect(app.notices().at(-1)).toContain('账号已更换'))
      expect(app.launch).not.toHaveBeenCalled()
    })

    it.each(['model', 'source'] as const)('explains how to quit on macOS and opens once after quitting (%s)', async (change) => {
      const app = await changed('darwin', change)
      expect(app.restart('codex')).toBe(true)
      expect(app.restart('codex-desktop')).toBe(false)
      expect(app.events).toContainEqual(expect.objectContaining({ action: 'change', restartHint: expect.stringMatching(/Codex.*⌘Q.*完全退出/) }))
      expect(app.notices()[0]).not.toContain('⌘Q')
      await openDesktop(app)
      expect(app.notices()).toHaveLength(2)
      expect(app.notices()[1]).toMatch(/Codex.*⌘Q.*完全退出/)
      expect(app.launch).not.toHaveBeenCalled()
      app.report.codexDesktopRunning = false
      await openDesktop(app, true)
      expect(app.notices()).toHaveLength(3)
      expect(app.launch.mock.calls.map(([args]) => args)).toEqual([['open']])
      expect(app.notices()[2]).toContain('已打开 Codex 桌面端')
    })

    it.each(['model', 'source'] as const)('opens on the first click if the Mac app already quit (%s)', async (change) => {
      const app = await changed('darwin', change)
      app.report.codexDesktopRunning = false
      await app.service.recheck()
      await openDesktop(app)
      expect(app.notices()).toHaveLength(2)
      expect(app.launch.mock.calls.map(([args]) => args)).toEqual([['open']])
    })

    it.each(['model', 'source'] as const)('keeps a single Windows restart and clears it on success (%s)', async (change) => {
      const app = await changed('win32', change)
      expect(app.restart('codex-desktop')).toBe(true)
      await openDesktop(app, true)
      expect(app.notices()).toHaveLength(2)
      await openDesktop(app)
      expect(app.notices()).toHaveLength(3)
      expect(app.launch.mock.calls.map(([args]) => args)).toEqual([['restart'], ['open']])
      expect(app.startedAt).not.toHaveBeenCalled()
      expect(app.observe).not.toHaveBeenCalled()
    })

    it('can still bring an up-to-date Mac app to the front', async () => {
      const app = await changed('darwin', 'model', false)
      app.report.codexDesktopRunning = true
      await openDesktop(app)
      expect(app.notices()).toHaveLength(2)
      expect(app.launch.mock.calls.map(([args]) => args)).toEqual([['open']])
    })

    it('does not trust a start time in the future after a clock adjustment', async () => {
      const app = await changed('darwin', 'model')
      app.startedAt.mockResolvedValue(changedAt + 120_000)
      await openDesktop(app)
      expect(app.notices()).toHaveLength(2)
      expect(app.launch.mock.calls.map(([args]) => args)).toEqual([['open']])
      expect(app.notices().at(-1)).toMatch(/如果.*⌘Q.*完全退出/)
    })

    it('allows an ordinary Mac open with conditional advice when the process check fails', async () => {
      const app = await changed('darwin', 'model')
      app.inspect.mockRejectedValueOnce(new Error('检测失败'))
      await openDesktop(app)
      expect(app.notices()).toHaveLength(2)
      expect(app.launch.mock.calls.map(([args]) => args)).toEqual([['open']])
      expect(app.notices().at(-1)).toMatch(/如果.*⌘Q.*完全退出/)
    })

    it('does not launch with the next account while checking whether the Mac app quit', async () => {
      const app = await changed('darwin', 'source')
      const check = deferred<typeof app.report>()
      app.inspect.mockReturnValueOnce(check.promise)
      await app.service.launch(desktop)
      await vi.waitFor(() => expect(app.inspect).toHaveBeenCalledTimes(1))
      app.switchUser()
      check.resolve({ ...app.report, codexDesktopRunning: false })
      await vi.waitFor(() => expect(app.notices().at(-1)).toContain('账号已更换'))
      expect(app.launch).not.toHaveBeenCalled()
    })

    it('does not read the next account settings if the Mac launch date arrives late', async () => {
      const app = await changed('darwin', 'model')
      const clock = deferred<number>()
      app.startedAt.mockReturnValueOnce(clock.promise)
      await app.service.launch(desktop)
      await vi.waitFor(() => expect(app.startedAt).toHaveBeenCalledOnce())
      app.switchUser()
      const reads = app.run.mock.calls.length
      clock.resolve(changedAt + 1)
      await vi.waitFor(() => expect(app.notices().at(-1)).toContain('账号已更换'))
      expect(app.run.mock.calls.slice(reads)).toEqual([])
      expect(app.launch).not.toHaveBeenCalled()
    })
  })

  it('still opens a readable customer configuration when only its source is unconfirmed', async () => {
    const fixture = createFixture()
    fixture.config.providers.claude.configurationOwnership = 'unknown'
    await fixture.ready()
    fixture.whenReady.mockResolvedValue({ status: 'needs-attention', action: 'switch-source', reason: '来源尚未确认' })
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.notices()[0]).toContain('已打开'))
    expect(fixture.run.mock.calls.map(([channel]) => channel)).toContain('cli:launch')
  })

  it('does not open when a fresh read finds damage after the last snapshot', async () => {
    const fixture = createFixture()
    await fixture.ready()
    fixture.whenReady.mockResolvedValue({ status: 'needs-attention', action: 'switch-source', blockLaunch: true, reason: '配置文件已损坏' })
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.notices()[0]).toContain('配置文件已损坏'))
    expect(fixture.run.mock.calls.map(([channel]) => channel)).not.toContain('cli:launch')
  })

  it.each(['before launch', 'during setup'] as const)('publishes damage found %s and allows repair using the same source', async (when) => {
    const read = vi.fn<() => unknown>()
    const fixture = createFixture({
      'config:get': read,
      'config:switch-account-source': () => { read.mockReturnValue(fixture.config); return { message: '已修复' } },
    })
    read.mockReturnValue(fixture.config)
    await fixture.ready()
    const before = await fixture.service.getSnapshot()
    expect(before.ok && before.data.tools.find(({ id }) => id === 'claude')).toMatchObject({ source: 'account', modelId: 'model-a' })
    fixture.events.length = 0
    // The last snapshot still has a good config, even though the next disk read will not.
    const broken = structuredClone(fixture.config)
    Object.assign(broken.providers.claude, { configBroken: true })
    if (when === 'before launch') read.mockReturnValue(broken)
    else fixture.whenReady.mockImplementationOnce(async () => {
      read.mockReturnValue(broken)
      return { status: 'needs-attention', action: 'switch-source', blockLaunch: true, reason: '配置文件已损坏' }
    })
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.notices()).toHaveLength(1))
    expect(fixture.notices()[0]).toContain('配置文件已损坏')
    expect(fixture.events[0]).toMatchObject({
      type: 'snapshot-changed',
      snapshot: { tools: expect.arrayContaining([expect.objectContaining({ id: 'claude', configIssue: 'broken', modelId: null })]) },
    })
    expect(fixture.scan).toHaveBeenCalledTimes(1)
    expect(fixture.whenReady).toHaveBeenCalledTimes(when === 'before launch' ? 0 : 1)
    expect(fixture.run.mock.calls.filter(([channel]) => ['workspace:choose', 'cli:launch', 'config:switch-account-source'].includes(channel))).toEqual([])
    expect((await fixture.service.setSource({ toolId: 'claude', source: 'account' })).ok).toBe(true)
    await vi.waitFor(() => expect(fixture.notices()).toContain('已修复'))
    expect(fixture.run).toHaveBeenCalledWith('config:switch-account-source', ['claude', 'account'], expect.anything())
    const after = await fixture.service.getSnapshot()
    expect(after.ok && after.data.tools.find(({ id }) => id === 'claude')?.configIssue).toBeUndefined()
  })

  it('discards the blocked launch check if the account changes during the reread', async () => {
    const read = vi.fn<() => unknown>()
    const fixture = createFixture({ 'config:get': read })
    read.mockReturnValue(fixture.config)
    await fixture.ready()
    const pending = deferred<unknown>()
    fixture.whenReady.mockImplementationOnce(async () => {
      read.mockReturnValueOnce(pending.promise)
      return { status: 'needs-attention', action: 'switch-source', blockLaunch: true, reason: '配置文件已损坏' }
    })
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(read.mock.results.at(-1)?.value).toBe(pending.promise))
    fixture.switchUser()
    fixture.service.accountSettled()
    pending.resolve({ providers: { claude: { configBroken: true } } })
    await vi.waitFor(() => expect(fixture.notices()).toEqual([expect.stringContaining('账号已更换')]))
    const snapshots = fixture.events.flatMap((event) => event.type === 'snapshot-changed' && event.sessionRevision === 2
      ? event.snapshot.tools.filter(({ id }) => id === 'claude') : [])
    expect(snapshots.at(-1)?.source).toBe('account')
    expect(snapshots.some((tool) => tool.configIssue)).toBe(false)
    expect(fixture.run).not.toHaveBeenCalledWith('cli:launch', expect.anything(), expect.anything())
  })

  async function unreadableGrok() {
    // A temporary lock can clear without changing the file stamp or expiring the read cache.
    const cache = createConfigReadCache<unknown>({ now: () => 1 })
    const read = vi.fn<() => unknown>(() => ({ providers: { grok: { configReadFailed: true } } }))
    const fixture = createFixture({
      'config:get': () => cache.read('same-account', [], () => ({ value: read(), stamps: new Map() })),
      'config:switch-account-source': () => ({ message: '已切换到官方账号' }),
      'models:list': () => ['grok-4.6'],
      'config:save': () => ({}),
    })
    fixture.installed.add('grok')
    await fixture.ready()
    expect(read).toHaveBeenCalledTimes(1)
    function expectNoAction() {
      expect(fixture.whenReady).not.toHaveBeenCalled()
      const actions = ['config:switch-account-source', 'config:save', 'models:list', 'workspace:choose', 'cli:launch']
      expect(fixture.run.mock.calls.filter(([channel]) => actions.includes(channel))).toEqual([])
    }
    return { ...fixture, read, expectNoAction }
  }

  it('rechecks Grok on the same page and launches only once for twelve concurrent clicks', async () => {
    const fixture = await unreadableGrok()
    fixture.read.mockReturnValue(fixture.config)
    await Promise.all(Array.from({ length: 12 }, () => fixture.service.launch({ toolId: 'grok' })))
    await vi.waitFor(() => expect(fixture.notices()).toHaveLength(1))
    expect(fixture.read).toHaveBeenCalledTimes(2)
    expect(fixture.notices()).toEqual(['已打开 Grok'])
    expect(fixture.run.mock.calls.filter(([channel]) => channel === 'cli:launch')).toHaveLength(1)
    expect(fixture.scan).toHaveBeenCalledTimes(1)
    const snapshot = await fixture.service.getSnapshot()
    expect(snapshot.ok && snapshot.data.tools.find(({ id }) => id === 'grok')?.source).toBe('account')
  })

  it('rechecks Grok before switching and skips a switch if the recovered source already matches', async () => {
    const fixture = await unreadableGrok()
    fixture.read.mockReturnValue(fixture.config)
    expect(await fixture.service.setSource({ toolId: 'grok', source: 'account' })).toMatchObject({ ok: true })
    expect(fixture.read).toHaveBeenCalledTimes(2)
    expect(fixture.run).not.toHaveBeenCalledWith('config:switch-account-source', expect.anything(), expect.anything())
    const other = await unreadableGrok()
    other.read.mockReturnValue(other.config)
    expect(await other.service.setSource({ toolId: 'grok', source: 'official' })).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(other.notices()).toEqual(['已切换到官方账号']))
    expect(other.run).toHaveBeenCalledWith('config:switch-account-source', ['grok', 'official'], expect.anything())
  })

  it('allows a customer credential after Grok becomes readable again', async () => {
    const fixture = await unreadableGrok()
    fixture.read.mockReturnValue(fixture.config)
    expect(await fixture.service.saveOwnKey({ toolId: 'grok', ownApiKey: 'local-fixture-only' })).toMatchObject({ ok: true })
    expect(fixture.run).toHaveBeenCalledWith('config:save', [expect.objectContaining({ provider: 'grok', mode: 'merge' })], expect.anything())
  })

  it.each(['launch', 'switch', 'save'])('stops a Grok %s if the account changes during a reread', async (action) => {
    const fixture = await unreadableGrok()
    const pending = deferred<unknown>()
    fixture.read.mockReturnValue(pending.promise)
    const result = action === 'launch' ? fixture.service.launch({ toolId: 'grok' })
      : action === 'switch' ? fixture.service.setSource({ toolId: 'grok', source: 'official' })
        : fixture.service.saveOwnKey({ toolId: 'grok', ownApiKey: 'local-fixture-only' })
    await vi.waitFor(() => expect(fixture.read).toHaveBeenCalledTimes(2))
    fixture.switchUser()
    pending.resolve(fixture.config)
    if (action === 'launch') await vi.waitFor(() => expect(fixture.notices()[0]).toContain('账号已更换'))
    else expect(await result).toMatchObject({ ok: false, error: { customerMessage: expect.stringContaining('账号已更换') } })
    fixture.expectNoAction()
  })

  it('keeps blocking actions if the config reread throws and retries on the next click', async () => {
    const fixture = await unreadableGrok()
    fixture.read.mockImplementation(() => { throw new Error('read failed') })
    await fixture.service.launch({ toolId: 'grok' })
    await vi.waitFor(() => expect(fixture.notices()[0]).toContain('读取'))
    expect(await fixture.service.setSource({ toolId: 'grok', source: 'official' })).toMatchObject({ ok: false, error: { code: 'READ_FAILED' } })
    expect(await fixture.service.saveOwnKey({ toolId: 'grok', ownApiKey: 'local-fixture-only' })).toMatchObject({ ok: false, error: { code: 'READ_FAILED' } })
    fixture.expectNoAction()
    fixture.read.mockReturnValue(fixture.config)
    await fixture.service.launch({ toolId: 'grok' })
    await vi.waitFor(() => expect(fixture.notices()[1]).toBe('已打开 Grok'))
  })

  it('does not open, switch or probe a credential for an unreadable Grok', async () => {
    const fixture = createFixture()
    fixture.installed.add('grok')
    Object.assign(fixture.config.providers.grok, { configReadFailed: true, hasApiKey: false, matchesRelay: false })
    await fixture.ready()
    expect(await fixture.service.setSource({ toolId: 'grok', source: 'official' })).toMatchObject({ ok: false, error: { code: 'READ_FAILED' } })
    expect(await fixture.service.saveOwnKey({ toolId: 'grok', ownApiKey: 'test-only-input' })).toMatchObject({ ok: false, error: { code: 'READ_FAILED' } })
    await fixture.service.launch({ toolId: 'grok' })
    await vi.waitFor(() => expect(fixture.notices()[0]).toContain('读取'))
    expect(fixture.run.mock.calls.map(([channel]) => channel).filter((name) => ['config:switch-account-source', 'config:save', 'models:list', 'workspace:choose', 'cli:launch'].includes(name))).toEqual([])
  })

  it.each([
    ['grok', { configBroken: true, grokLoginMode: 'oidc' }],
    ['grok', { grokModelIncomplete: true }],
    ['codex', { codexAuthBroken: true }],
    ['claude', { configBroken: true }],
  ] as const)('requires an explicit repair of %s even with an existing login or key (%#)', async (toolId, problem) => {
    const fixture = createFixture({
      'config:switch-account-source': () => ({ message: '已修复' }),
      'models:list': () => ['grok-4.6', 'claude-a', 'gpt-6-astra'],
      'config:save': () => ({}),
    })
    fixture.installed.add(toolId)
    Object.assign(fixture.config.providers[toolId], problem, { officialLoginPresent: true })
    await fixture.ready()
    await fixture.service.launch({ toolId })
    await vi.waitFor(() => expect(fixture.notices()[0]).toMatch(/配置.*账号来源/))
    expect(fixture.run.mock.calls.map(([channel]) => channel)).not.toContain('workspace:choose')
    const snapshot = await fixture.service.getSnapshot()
    expect(snapshot.ok && snapshot.data.tools.find(({ id }) => id === toolId)).toMatchObject({
      configIssue: 'grokModelIncomplete' in problem ? 'incomplete' : 'broken', modelId: null,
    })
    expect((await fixture.service.setSource({ toolId, source: 'account' })).ok).toBe(true)
    await vi.waitFor(() => expect(fixture.notices()).toContain('已修复'))
    expect(fixture.run).toHaveBeenCalledWith('config:switch-account-source', [toolId, 'account'], expect.anything())
    expect((await fixture.service.saveOwnKey({ toolId, ownApiKey: 'local-fixture-only' })).ok).toBe(true)
    expect(fixture.run).toHaveBeenCalledWith('config:save', [expect.objectContaining({ provider: toolId, mode: 'repair' })], expect.anything())
  })

  it('backs up before an internal repair with a customer key and keeps the public save contract unchanged', async () => {
    const saveConfig = vi.fn(async () => ({}))
    const backupBeforeReset = vi.fn(async () => {})
    const config = { configBroken: true }
    let save!: (payload: unknown) => Promise<unknown>
    const registerTrustedHandler: IpcHandlerContext['registerTrustedHandler'] = (channel, handler) => {
      if (channel === 'config:save') save = async (value) => handler({} as Parameters<typeof handler>[0], value)
    }
    const ctx = {
      registerTrustedHandler, options: { previewOnboarding: false }, accountService: {}, backupBeforeReset,
      service: { saveConfig, getConfig: () => ({ providers: { grok: config } }) },
    } as unknown as IpcHandlerContext
    const input = { provider: 'grok', mode: 'repair', apiKey: 'local-fixture-only', model: 'grok-4.6' }
    registerConfigHandlers(ctx)
    await expect(save(input)).rejects.toThrow('配置保存方式错误')
    registerConfigHandlers(ctx, 'agents')
    backupBeforeReset.mockRejectedValueOnce(new Error('备份失败'))
    await expect(save(input)).rejects.toThrow('备份失败')
    expect(saveConfig).not.toHaveBeenCalled()
    await save(input)
    expect(backupBeforeReset).toHaveBeenCalledTimes(2)
    expect(backupBeforeReset.mock.invocationCallOrder[1]).toBeLessThan(saveConfig.mock.invocationCallOrder[0])
    expect(saveConfig).toHaveBeenCalledWith(input, false)
    config.configBroken = false
    await expect(save(input)).rejects.toThrow('重新检测')
    expect(saveConfig).toHaveBeenCalledOnce()
  })

  it('leaves a customer-owned key alone when asked to change the model', async () => {
    const fixture = createFixture()
    fixture.config.providers.claude.configurationOwnership = 'manual'
    await fixture.ready()
    expect(await fixture.service.setModel({ toolId: 'claude', modelId: 'x' })).toMatchObject({ ok: false, error: { code: 'NOT_SUPPORTED' } })
    expect(await fixture.service.listModels({ toolId: 'claude' })).toEqual({ ok: true, data: [] })
    expect(fixture.run.mock.calls.some(([channel]) => String(channel).startsWith('account:') || String(channel).startsWith('models:'))).toBe(false)
  })

  it('acknowledges unchanged settings without starting a writer or promising a later event', async () => {
    const write = vi.fn(() => ({ configured: ['claude'], failed: [] }))
    const app = createFixture({ 'account:configure-managed-clis': write })
    await app.ready()
    const same = await app.service.setModel({ toolId: 'claude', modelId: 'model-a' })
    const source = await app.service.setSource({ toolId: 'claude', source: 'account' })
    expect(write).not.toHaveBeenCalled()
    expect(same).toEqual({ ok: true, data: { accepted: true, noChange: true } })
    expect(source).toEqual(same)
    expect(app.notices()).toEqual([])
  })

  it('changes only the model, keeping the key already in the config', async () => {
    const fixture = createFixture({ 'account:configure-managed-clis': () => ({ configured: ['claude'], failed: [] }) })
    await fixture.ready()
    await vi.waitFor(async () => expect(await fixture.service.setModel({ toolId: 'claude', modelId: 'claude-b' })).toMatchObject({ ok: true }))
    await vi.waitFor(() => expect(fixture.notices()).toEqual(['默认模型已更改']))
    expect(fixture.run).toHaveBeenCalledWith('account:configure-managed-clis', [{ providers: ['claude'], preferredModels: { claude: 'claude-b' }, keepKeys: ['claude'] }], expect.anything())
  })

  it('saves a customer key through the config writer and never says it back', async () => {
    const key = 'sk-customer-secret-value-0001'
    const saved: unknown[] = []
    const fixture = createFixture({
      'models:list': () => ['gpt-x', 'claude-a', 'claude-b'],
      'config:save': ([input]) => { saved.push(input); fixture.config.providers.claude = { ...fixture.config.providers.claude, configurationOwnership: 'manual' } },
      'tools:inspect-running': () => ({ running: ['claude'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false }),
    })
    fixture.config.providers.claude.model = 'claude-b'
    await fixture.ready()
    const outcome = await fixture.service.saveOwnKey({ toolId: 'claude', ownApiKey: ` ${key}\u200b` })
    expect(outcome).toMatchObject({ ok: true })
    expect(saved).toEqual([{ provider: 'claude', apiKey: key, model: 'claude-b', mode: 'merge' }])
    const result = await fixture.service.getSnapshot()
    expect(result.ok && result.data.tools.find(({ id }) => id === 'claude')).toMatchObject({ source: 'customer-own-credential', modelId: null, needsRestart: true })
    expect(JSON.stringify([outcome, result, fixture.events, fixture.runtimeLog.log.mock.calls, fixture.runtimeLog.exception.mock.calls])).not.toContain(key)
  })

  it('writes nothing for a key that is empty, masked, unusable or refused, and keeps it out of the message and the log', async () => {
    const key = 'sk-customer-secret-value-0002'
    let answer: () => unknown = () => ['gpt-x']
    const fixture = createFixture({ 'models:list': () => answer() })
    await fixture.ready()
    const attempts = [
      await fixture.service.saveOwnKey({ toolId: 'claude', ownApiKey: '\u200b \u200b' }),
      await fixture.service.saveOwnKey({ toolId: 'claude', ownApiKey: 'sk-abcd**********wxyz' }),
      await fixture.service.saveOwnKey({ toolId: 'claude', ownApiKey: key }),
    ]
    answer = () => { throw new Error(`模型查询失败，服务返回 401：无效的令牌 ${key}`) }
    attempts.push(await fixture.service.saveOwnKey({ toolId: 'claude', ownApiKey: key }))
    for (const attempt of attempts) expect(attempt).toMatchObject({ ok: false, error: { code: 'CREDENTIAL_NOT_SAVED' } })
    expect(fixture.run.mock.calls.some(([channel]) => channel === 'config:save')).toBe(false)
    expect(fixture.runtimeLog.log).toHaveBeenCalledTimes(1)
    expect(JSON.stringify([attempts, fixture.events, fixture.runtimeLog.log.mock.calls, fixture.runtimeLog.exception.mock.calls])).not.toContain(key)
  })

  it('does not write a key checked for the previous account', async () => {
    const models = deferred<string[]>()
    const fixture = createFixture({ 'models:list': () => models.promise })
    await fixture.ready()
    const saving = fixture.service.saveOwnKey({ toolId: 'claude', ownApiKey: 'sk-customer-secret-value-0003' })
    expect(await fixture.service.saveOwnKey({ toolId: 'claude', ownApiKey: 'sk-customer-secret-value-0004' })).toMatchObject({ ok: false, error: { code: 'TOOL_BUSY' } })
    fixture.switchUser()
    models.resolve(['claude-a'])
    expect(await saving).toMatchObject({ ok: false, error: { code: 'CREDENTIAL_NOT_SAVED' } })
    expect(fixture.run.mock.calls.some(([channel]) => channel === 'config:save')).toBe(false)
  })

  it('names the button that sets the account up again when Antigravity was installed without it', async () => {
    const fixture = createFixture({ 'antigravity:install': () => ({ configureError: '写入失败' }) })
    await fixture.ready()
    await fixture.service.install({ toolIds: ['antigravity'] })
    await vi.waitFor(() => expect(JSON.stringify(fixture.events)).toContain('Antigravity 已安装，开始使用时会再次配置账号。'))
  })

  it('takes a customer key only for tools whose config it writes', async () => {
    const fixture = createFixture()
    await fixture.ready()
    for (const toolId of ['deepseek', 'claude-desktop', 'workbuddy', 'antigravity', 'antigravity-desktop'] as const) {
      expect(await fixture.service.saveOwnKey({ toolId, ownApiKey: 'sk-customer-secret-value-0005' }), toolId).toMatchObject({ ok: false, error: { code: 'NOT_SUPPORTED' } })
    }
  })

  it('tells an empty balance, a used-up limit and a refused group apart from a dead key', () => {
    const describeProbe = (answer: string) => describeOwnKeyFailure(new Error(`模型查询失败，服务返回 ${answer}`), 'sk-customer-secret-value-0006')
    expect(describeProbe('403：用户额度不足, 剩余额度: 0')).toContain('余额不足')
    expect(describeProbe('403：token quota is not enough, token remain quota: 1')).toContain('请调高额度')
    expect(describeProbe('403：无权访问 vip 分组')).toContain('分组不可用')
    expect(describeProbe('401：无效的令牌')).toContain('API Key 无效')
    for (const answer of ['403：用户额度不足', '403：token quota is not enough', '403：无权访问 vip 分组', '403：别的原因', '500']) expect(describeProbe(answer)).not.toContain('无效')
  })

  it('never repeats the key in a failure message, whatever the failure says', () => {
    const words = fc.string({ maxLength: 40 })
    fc.assert(fc.property(fc.stringMatching(/^[A-Za-z0-9_-]{16,60}$/), words, words, (key, before, after) => {
      for (const text of [`${before}${key}${after}`, `保存失败：${before}${key}${after}`, `模型查询失败，服务返回 401：${key}`]) {
        expect(describeOwnKeyFailure(new Error(text), key)).not.toContain(key)
      }
    }))
  })

  it('drops a config read for the previous account', async () => {
    const slow = deferred<unknown>()
    let reads = 0
    const fixture = createFixture({ 'config:get': () => { reads += 1; return reads === 1 ? slow.promise : { workspace: '', providers: {} } } })
    await fixture.service.getSnapshot()
    await vi.waitFor(() => expect(reads).toBe(1))
    fixture.switchUser()
    slow.resolve(fixture.config)
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'installed' }))
    const result = await fixture.service.getSnapshot()
    expect(result.ok && result.data.tools.find(({ id }) => id === 'claude')?.source).toBeNull()
  })

  function nativeUpdateScan(targetId?: string, installDirectory: string | null = '/opt/original') {
    return {
      clis: { claude: cli(true, {
        installSource: 'native', installDirectory, updateAvailable: true, latestVersion: '2.0.0',
        uninstall: { available: true, external: true, targetId },
      }) },
      desktopApps: { codex: cli(false) },
    } as never
  }

  it('requires a current target and a displayable location before a replacement update', async () => {
    const targetId = '1'.repeat(64)
    const confirmed = { toolId: 'claude', targetId } as const
    const fixture = createFixture()
    fixture.scan.mockResolvedValue(nativeUpdateScan(targetId))
    await fixture.ready()
    await expect(fixture.service.update({ toolId: 'claude' })).resolves.toMatchObject({ ok: false })
    await expect(fixture.service.update({ ...confirmed, targetId: '2'.repeat(64) })).resolves.toMatchObject({ ok: false })
    for (const scan of [nativeUpdateScan(), nativeUpdateScan(targetId, null), nativeUpdateScan(targetId, '  ')]) {
      const stale = createFixture()
      stale.scan.mockResolvedValue(scan)
      await stale.ready()
      await expect(stale.service.update(confirmed)).resolves.toMatchObject({ ok: false })
      expect(stale.run.mock.calls.filter(([channel]) => channel.startsWith('cli:'))).toEqual([])
    }
    expect(fixture.run.mock.calls.filter(([channel]) => channel.startsWith('cli:'))).toEqual([])
    await expect(fixture.service.update(confirmed)).resolves.toMatchObject({ ok: true })
    await vi.waitFor(() => expect(fixture.run).toHaveBeenCalledWith('cli:install', ['claude'], expect.anything()))
    expect(fixture.run.mock.calls.filter(([name]) => name === 'cli:uninstall').map(([, args]) => args))
      .toEqual([['claude', { reinstall: true, targetId }]])
  })

  it('asks again for the current selection on a failed replacement update retry', async () => {
    const first = '1'.repeat(64)
    const second = '2'.repeat(64)
    const fixture = createFixture({ 'cli:uninstall': () => { throw new Error('文件被占用') } })
    fixture.scan.mockResolvedValueOnce(nativeUpdateScan(first)).mockResolvedValue(nativeUpdateScan(second, '/opt/new'))
    await fixture.ready()
    const request = { toolId: 'claude', targetId: first } as const
    await fixture.service.update(request)
    await vi.waitFor(async () => {
      const snapshot = await fixture.service.getSnapshot()
      expect(snapshot.ok && snapshot.data.tools.find(tool => tool.id === 'claude')).toMatchObject({
        status: { kind: 'failed', task: 'update' }, updateRequiresUninstall: true,
        locationLabel: '/opt/new', uninstallExternal: true, uninstallTargetId: second,
      })
    })
    await expect(fixture.service.update({ toolId: 'claude' })).resolves.toMatchObject({ ok: false })
    await expect(fixture.service.update(request)).resolves.toMatchObject({ ok: false })
    expect(fixture.run.mock.calls.filter(([name]) => name === 'cli:uninstall')).toHaveLength(1)
    await expect(fixture.service.update({ ...request, targetId: second })).resolves.toMatchObject({ ok: true })
    expect(fixture.run).toHaveBeenCalledWith('cli:uninstall', ['claude', { reinstall: true, targetId: second }], expect.anything())
  })

  it('returns to management of the kept copy after a replacement update without retrying installation', async () => {
    const targetId = '3'.repeat(64)
    const onInstallFinished = vi.fn()
    const fixture = createFixture({ 'cli:uninstall': () => ({
      outcome: 'uninstalled', previousVersion: '1', removedDirectory: '/opt/original', remainingDirectory: '/opt/other',
    }) }, undefined, { onInstallFinished })
    fixture.scan.mockResolvedValueOnce(nativeUpdateScan(targetId)).mockResolvedValue({
      clis: { claude: cli(true, { installDirectory: '/opt/other', version: '2.0.0' }) }, desktopApps: { codex: cli(false) },
    } as never)
    await fixture.ready()
    const request = { toolId: 'claude', targetId } as const
    await fixture.service.update(request)
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toEqual({ kind: 'installed', version: '2.0.0', updateVersion: null }))
    expect(fixture.notices()).toEqual([expect.stringMatching(/已卸载.*original.*已保留.*other/)])
    expect(fixture.run.mock.calls.some(([name]) => name === 'cli:install')).toBe(false)
    expect(fixture.whenReady).not.toHaveBeenCalled()
    expect(onInstallFinished).not.toHaveBeenCalled()
    expect(fixture.scan).toHaveBeenLastCalledWith(true)
  })

  it('keeps a prior scan from clearing the need to verify a remaining launcher', async () => {
    const targetId = '5'.repeat(64)
    const prior = deferred<void>()
    const fixture = createFixture({ 'cli:uninstall': () => ({
      outcome: 'uninstalled', previousVersion: '1', removedDirectory: '/opt/original', remainingUnknown: true,
    }) })
    fixture.scan.mockResolvedValueOnce(nativeUpdateScan(targetId)).mockImplementationOnce(async () => {
      await prior.promise
      return { clis: { claude: cli(false) }, desktopApps: { codex: cli(false) } } as never
    }).mockResolvedValue({
      clis: { claude: cli(true, { installSource: 'path', path: null, version: null }) }, desktopApps: { codex: cli(false) },
    } as never)
    await fixture.ready()
    await fixture.service.recheck()
    await vi.waitFor(() => expect(fixture.scan).toHaveBeenCalledTimes(2))
    await fixture.service.uninstall({ toolId: 'claude', targetId })
    await vi.waitFor(() => expect(fixture.notices().at(-1)).toContain('未能确认'))
    prior.resolve()
    await vi.waitFor(() => expect(fixture.scan).toHaveBeenCalledTimes(3))
    await vi.waitFor(() => expect(fixture.service.activeCount()).toBe(0))
    expect(await fixture.statusOf('claude')).toEqual({ kind: 'unknown' })
  })

  it.each(['update', 'uninstall'] as const)('offers only a check for an unverified copy after %s and never reports a leftover launcher as usable', async action => {
    const targetId = '4'.repeat(64)
    const fixture = createFixture({ 'cli:uninstall': () => ({
      outcome: 'uninstalled', previousVersion: '1', removedDirectory: '/opt/original', remainingUnknown: true,
    }) })
    fixture.scan.mockResolvedValueOnce(nativeUpdateScan(targetId)).mockResolvedValue({
      clis: { claude: cli(true, { installSource: 'path', path: null, installDirectory: '/opt/other', version: null }) },
      desktopApps: { codex: cli(false) },
    } as never)
    await fixture.ready()
    const request = { toolId: 'claude', targetId } as const
    await fixture.service[action](request)
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toEqual({ kind: 'unknown' }))
    expect(fixture.notices()).toEqual([expect.stringMatching(/已卸载.*original.*未能确认.*重新检测/)])
    fixture.run.mockClear()
    fixture.scan.mockClear()
    await fixture.service.recheck({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.scan).toHaveBeenCalledWith(true))
    expect(await fixture.statusOf('claude')).toEqual({ kind: 'unknown' })
    expect(fixture.run).not.toHaveBeenCalled()
    // 另一家点重新检测仍需读自己的检测结果。
    await fixture.service.recheck({ toolId: 'workbuddy' })
    await vi.waitFor(() => expect(fixture.run).toHaveBeenCalledWith('external-clients:scan', [true], expect.anything()))
    fixture.run.mockClear()
    fixture.scan.mockResolvedValue({ clis: { claude: cli(false) }, desktopApps: { codex: cli(false) } } as never)
    await fixture.service.recheck({ toolId: 'claude' })
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toEqual({ kind: 'not-installed' }))
    expect(fixture.run).not.toHaveBeenCalled()
    expect(fixture.retry).not.toHaveBeenCalled()
  })

  it('uninstalls the program, and says so when the customer has to finish it', async () => {
    const fixture = createFixture()
    await fixture.ready()
    await fixture.service.uninstall({ toolId: 'claude' })
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toEqual({ kind: 'not-installed' }))
    expect(fixture.notices()).toEqual(['Claude Code 已卸载'])
    const manual = createFixture({ 'cli:uninstall': () => ({ outcome: 'manual-required', previousVersion: null, error: 'EPERM', manualHelp: { reason: 'EPERM C:\\Users\\zhang', manualCommand: null } }) })
    await manual.ready()
    await manual.service.uninstall({ toolId: 'claude' })
    await vi.waitFor(() => expect(manual.notices()).toEqual(['Claude Code 未能自动卸载：请联系客服协助处理。']))
    for (const { service, cliInstalled } of [fixture, manual]) {
      service.foreground()
      expect(cliInstalled).not.toHaveBeenCalled()
    }
  })

  it('reports which CLI was removed and which was left alone after rechecking', async () => {
    const fixture = createFixture({ 'cli:uninstall': () => ({
      outcome: 'uninstalled', previousVersion: '1', removedDirectory: '/opt/a', remainingDirectory: '/opt/b',
    }) })
    await fixture.ready()
    await fixture.service.uninstall({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.notices().at(-1)).toMatch(/已卸载.*\/opt\/a.*保留.*\/opt\/b/))
  })

  it('rejects stale and missing confirmations before dispatch and forwards the confirmed id', async () => {
    const fixture = createFixture()
    const targetId = 'a'.repeat(64)
    fixture.scan.mockResolvedValueOnce({
      clis: { claude: cli(true, { uninstall: { available: true, targetId } }) }, desktopApps: { codex: cli(false) },
    } as never)
    await fixture.ready()
    await expect(fixture.service.uninstall({ toolId: 'claude', targetId: 'b'.repeat(64) })).resolves.toMatchObject({ ok: false })
    await expect(fixture.service.uninstall({ toolId: 'claude' })).resolves.toMatchObject({ ok: false })
    expect(fixture.run.mock.calls.some(([name]) => name === 'cli:uninstall')).toBe(false)
    await expect(fixture.service.uninstall({ toolId: 'claude', targetId })).resolves.toMatchObject({ ok: true })
    expect(fixture.run).toHaveBeenCalledWith('cli:uninstall', ['claude', { targetId }], expect.anything())
  })

  async function delegate() {
    vi.useFakeTimers()
    const fixture = createFixture({ 'cli:uninstall': () => ({ outcome: 'delegated', previousVersion: '1.0.0' }) })
    await fixture.ready()
    await fixture.service.uninstall({ toolId: 'claude' })
    await vi.advanceTimersByTimeAsync(0)
    expect(fixture.service.activeCount()).toBe(0)
    expect(fixture.cliInstalled).not.toHaveBeenCalled()
    fixture.run.mockClear()
    fixture.scan.mockClear()
    return fixture
  }

  it('checks the exact delegated folder even if a different copy is visible or the search misses the target', async () => {
    vi.useFakeTimers()
    const installDirectory = path.join(temporaryHome(), '选中的工具')
    onTestFinished(removeTemporaryHomes)
    fs.mkdirSync(installDirectory)
    const targetId = 'c'.repeat(64)
    const fixture = createFixture({ 'cli:uninstall': () => ({ outcome: 'delegated', previousVersion: '1.0.0' }) })
    fixture.scan.mockResolvedValueOnce({
      clis: { claude: cli(true, { installDirectory, uninstall: { available: true, delegated: true, targetId } }) },
      desktopApps: { codex: cli(false) },
    } as never)
    await fixture.ready()
    await fixture.service.uninstall({ toolId: 'claude', targetId })
    await vi.advanceTimersByTimeAsync(0)
    fixture.installed.delete('claude')
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(0)
    expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'installed' })
    fs.rmdirSync(installDirectory)
    fixture.installed.add('claude')
    // 另一个名字已不够，第二份要有自己的安装包和程序。
    const prefix = path.join(path.dirname(installDirectory), '保留的工具')
    const other = path.join(prefix, 'node_modules', '@anthropic-ai', 'claude-code')
    const command = path.join(prefix, 'claude.cmd')
    fs.mkdirSync(other, { recursive: true })
    fs.writeFileSync(command, '@node "%~dp0node_modules\\@anthropic-ai\\claude-code\\cli.js" %*')
    fs.writeFileSync(path.join(other, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version: '1.0.0', bin: 'cli.js' }))
    fs.writeFileSync(path.join(other, 'cli.js'), '#!/usr/bin/env node\n')
    fixture.scan.mockResolvedValueOnce({
      clis: { claude: cli(true, { installDirectory: other, path: command }) }, desktopApps: { codex: cli(false) },
    } as never)
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.waitFor(() => expect(fixture.notices().at(-1)).toMatch(/已卸载.*选中的工具.*已保留.*保留的工具.*claude-code/))
    expect(fs.readFileSync(path.join(other, 'cli.js'), 'utf8')).toBe('#!/usr/bin/env node\n')
    expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'installed' })
    expect(vi.getTimerCount()).toBe(0)
    expect(fixture.retry).not.toHaveBeenCalled()
  })

  it('keeps the result of an interrupted post-uninstall scan distinct from a failed uninstall', async () => {
    const fixture = createFixture({ 'cli:uninstall': () => ({
      outcome: 'uninstalled', previousVersion: '1', removedDirectory: '/opt/a', remainingUnknown: true,
    }) })
    await fixture.ready()
    await fixture.service.uninstall({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.notices().at(-1)).toMatch(/已卸载.*\/opt\/a.*未能确认.*重新检测/))
    expect(fixture.events).toContainEqual(expect.objectContaining({ type: 'notice', tone: 'problem' }))
  })

  it('does not count a dangling command as an independent installation after a delegated uninstall', async () => {
    const targetId = 'a'.repeat(64)
    const directory = path.join(temporaryHome(), '甲')
    onTestFinished(removeTemporaryHomes)
    const fixture = createFixture({ 'cli:uninstall': () => ({ outcome: 'delegated', previousVersion: '1' }) })
    onTestFinished(() => fixture.service.dispose())
    fixture.scan.mockResolvedValueOnce({
      clis: { codex: cli(true, { installDirectory: directory, uninstall: { available: true, delegated: true, targetId } }), claude: cli(true) },
      desktopApps: { codex: cli(false) },
    } as never).mockResolvedValue({
      clis: { codex: cli(true, { installDirectory: '/opt/other', installSource: 'path', path: null, version: null }) },
      desktopApps: { codex: cli(false) },
    } as never)
    fixture.cliInstalled.mockResolvedValue(true)
    await fixture.ready()
    await fixture.service.uninstall({ toolId: 'codex', targetId })
    await vi.waitFor(() => expect(fixture.service.activeCount()).toBe(0))
    fixture.service.foreground()
    await vi.waitFor(() => expect(fixture.notices().at(-1)).toMatch(/已卸载.*甲.*未能确认.*重新检测/))
    expect(await fixture.statusOf('codex')).toEqual({ kind: 'unknown' })
    expect(fixture.notices().join('')).not.toContain('已保留')
  })

  it('coalesces repeated focus while identifying a remaining copy and drops late results after sign-out', async () => {
    vi.useFakeTimers()
    const targetId = 'd'.repeat(64)
    const directory = path.join(temporaryHome(), 'removed')
    onTestFinished(removeTemporaryHomes)
    const fixture = createFixture({ 'cli:uninstall': () => ({ outcome: 'delegated', previousVersion: '1.0.0' }) })
    const pending = deferred<void>()
    fixture.scan.mockResolvedValueOnce({
      clis: { claude: cli(true, { installDirectory: directory, uninstall: { available: true, delegated: true, targetId } }) },
      desktopApps: { codex: cli(false) },
    } as never).mockImplementationOnce(async () => {
      await pending.promise
      return { clis: { claude: cli(true) }, desktopApps: { codex: cli(false) } } as never
    })
    await fixture.ready()
    await fixture.service.uninstall({ toolId: 'claude', targetId })
    await vi.advanceTimersByTimeAsync(0)
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(0)
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(0)
    fixture.switchUser()
    pending.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(fixture.cliInstalled).toHaveBeenCalledTimes(1)
    expect(fixture.notices()).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps a retained-file warning without saying the selected copy failed to uninstall', async () => {
    const fixture = createFixture({ 'cli:uninstall': () => ({
      outcome: 'manual-required', previousVersion: '1', removedDirectory: '/opt/a', remainingDirectory: '/opt/b',
      manualHelp: { reason: '旧版本文件仍在使用。', manualCommand: null },
    }) })
    await fixture.ready()
    await fixture.service.uninstall({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.notices()).toHaveLength(1))
    expect(fixture.notices()[0]).toMatch(/已卸载.*\/opt\/a.*保留.*\/opt\/b.*旧版本/)
    expect(fixture.notices()[0]).not.toContain('未能自动卸载')
  })

  it('pushes a delegated uninstall on return without scanning all tools or retrying setup', async () => {
    const fixture = await delegate()
    fixture.installed.delete('claude')
    expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'installed' })
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(0)
    const latest = fixture.events.at(-1)
    expect(latest?.type === 'snapshot-changed' && latest.snapshot.tools.find(({ id }) => id === 'claude')?.status).toEqual({ kind: 'not-installed' })
    expect(await fixture.statusOf('claude')).toEqual({ kind: 'not-installed' })
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fixture.cliInstalled.mock.calls).toEqual([['claude']])
    expect(fixture.notices()).toEqual(['请在打开的窗口中完成卸载。返回星芒后会自动检查是否已卸载。'])
    expect(fixture.scan).not.toHaveBeenCalled()
    expect(fixture.run).not.toHaveBeenCalled()
    expect(fixture.retry).not.toHaveBeenCalled()
  })

  it('still confirms removal when the customer retries a delegated uninstall', async () => {
    let removed = false
    const fixture = createFixture({ 'cli:uninstall': () => removed ? { outcome: 'not-installed', previousVersion: null } : { outcome: 'delegated', previousVersion: '1.0.0' } })
    await fixture.ready()
    await fixture.service.uninstall({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.service.activeCount()).toBe(0))
    removed = true
    fixture.installed.delete('claude')
    await fixture.service.uninstall({ toolId: 'claude' })
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toEqual({ kind: 'not-installed' }))
    expect(fixture.notices().at(-1)).toBe('Claude Code 已卸载')
    fixture.service.foreground()
    expect(fixture.cliInstalled).not.toHaveBeenCalled()
  })

  it('remembers an early return and rejects an older installed snapshot after a delegated uninstall', async () => {
    vi.useFakeTimers()
    const handoff = deferred<void>()
    const stale = deferred<void>()
    const fixture = createFixture({ 'cli:uninstall': async () => {
      await handoff.promise
      fixture.toolsChanged()
      return { outcome: 'delegated', previousVersion: '1.0.0' }
    } })
    await fixture.ready()
    fixture.scan.mockImplementationOnce(async () => {
      await stale.promise
      return { clis: { claude: cli(true), codex: cli(true) }, desktopApps: { codex: cli(false) } } as never
    })
    await fixture.service.uninstall({ toolId: 'claude' })
    fixture.service.foreground()
    expect(fixture.cliInstalled).not.toHaveBeenCalled()
    fixture.installed.delete('claude')
    handoff.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(fixture.cliInstalled.mock.calls).toEqual([['claude']])
    expect(await fixture.statusOf('claude')).toEqual({ kind: 'not-installed' })
    stale.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(await fixture.statusOf('claude')).toEqual({ kind: 'not-installed' })
    expect(await fixture.statusOf('codex')).toMatchObject({ kind: 'installed' })
  })

  it('retries a running delegated uninstall and a failed read without overlapping checks', async () => {
    const fixture = await delegate()
    const slow = deferred<boolean>()
    fixture.cliInstalled.mockReturnValueOnce(slow.promise).mockRejectedValueOnce(new Error('检测未完成'))
    fixture.service.foreground()
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fixture.cliInstalled).toHaveBeenCalledTimes(1)
    slow.resolve(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fixture.cliInstalled.mock.calls.length).toBeGreaterThan(1)
    expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'installed' })
    fixture.installed.delete('claude')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await fixture.statusOf('claude')).toEqual({ kind: 'not-installed' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['switch', 'quit', 'dispose', 'timeout'])('drops an in-flight delegated uninstall check after %s', async (end) => {
    const fixture = await delegate()
    const slow = deferred<boolean>()
    fixture.cliInstalled.mockReturnValueOnce(slow.promise)
    fixture.service.foreground()
    if (end === 'switch') fixture.switchUser()
    if (end === 'quit') fixture.service.stopUninstallChecks()
    if (end === 'dispose') fixture.service.dispose()
    if (end === 'timeout') await vi.advanceTimersByTimeAsync(120_000)
    const before = fixture.events.length
    slow.resolve(false)
    await vi.advanceTimersByTimeAsync(0)
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fixture.events).toHaveLength(before)
    expect(fixture.cliInstalled).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never extends a delegated uninstall beyond two minutes on repeated focus', async () => {
    const fixture = await delegate()
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(90_000)
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(30_000)
    const count = fixture.cliInstalled.mock.calls.length
    expect(count).toBeGreaterThan(2)
    expect(fixture.notices().at(-1)).toMatch(/未能确认.*卸载.*重新检测/)
    expect(fixture.events.at(-1)).toMatchObject({ type: 'notice', tone: 'problem' })
    expect(vi.getTimerCount()).toBe(0)
    fixture.service.foreground()
    expect(fixture.cliInstalled).toHaveBeenCalledTimes(count)
    expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'installed' })
  })

  it('goes quiet after dispose', async () => {
    const gate = deferred<void>()
    const fixture = createFixture({ 'cli:install': () => gate.promise })
    await fixture.ready()
    await fixture.service.install({ toolIds: ['codex'] })
    fixture.service.dispose()
    const before = fixture.events.length
    gate.resolve()
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    expect(fixture.events).toHaveLength(before)
  })
})
