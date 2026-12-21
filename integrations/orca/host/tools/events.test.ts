import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAccountWorkGate } from '../../../../electron/account-work-gate'
import * as antigravityConfig from '../../../../electron/antigravity-config-file'
import type { AntigravityProgress } from '../../../../electron/antigravity-service'
import { ipcEventChannels } from '../../../../electron/ipc-contract'
import type { InstallationQueueSnapshot } from '../../../../electron/installation-queue'
import type { RendererMessageTarget, SystemService } from '../../../../electron/system-service'
import { createPanelProgressTarget, createPanelToolService, waitForToolOperations } from './events'

describe('Orca tool panel lifecycle', () => {
  const userHome = '/isolated-tool-home'
  afterEach(() => { vi.restoreAllMocks() })

  it('forwards only native progress to the supplied panel while both owners are alive', () => {
    let closed = false
    let destroyed = false
    const sender = { isDestroyed: () => destroyed, send: vi.fn() }
    const emit = vi.fn()
    const target = createPanelProgressTarget(sender, emit, () => closed)
    const channel = ipcEventChannels.onCodexDesktopInstallProgress
    target.send(channel, { phase: 'preparing' })
    target.send(ipcEventChannels.onAccountSessionChanged, {})
    target.send(ipcEventChannels.onGitRuntimeInstallProgress, {})
    target.send(ipcEventChannels.onPythonRuntimeInstallProgress, {})
    destroyed = true
    target.send(channel, { phase: 'verifying' })
    destroyed = false
    closed = true
    expect(target.isDestroyed()).toBe(true)
    target.send(channel, { phase: 'installing' })
    expect(emit).toHaveBeenCalledOnce()
    expect(emit).toHaveBeenCalledWith(channel, { phase: 'preparing' })
    expect(sender.send).not.toHaveBeenCalled()
    expect(createPanelProgressTarget(sender, undefined, () => false)).toBe(sender)
  })

  it('reads desktop inventory without running a full key or route follow', async () => {
    const gate = createAccountWorkGate({ assertReady: vi.fn(), revision: () => 1 })
    const scanExternalClient = vi.fn(async (tool: string) => ({ tool }))
    const scanExternalClients = vi.fn()
    const service = createPanelToolService({ scanExternalClient, scanExternalClients } as unknown as SystemService,
      { accountWork: gate, onToolEvent: vi.fn(), userHome }, vi.fn(), () => false)
    expect(await service.scanExternalClients(true)).toEqual([{ tool: 'claudeDesktop' }, { tool: 'workbuddy' }])
    expect(scanExternalClients).not.toHaveBeenCalled()
  })

  it('keeps the original CLI cancellation handle reachable while the account gate tracks installation', async () => {
    const gate = createAccountWorkGate({ assertReady: vi.fn(), revision: () => 1 })
    const run = vi.spyOn(gate, 'run')
    const sender = { isDestroyed: () => false, send: vi.fn() }
    const report = vi.fn()
    const progress = { provider: 'claude', state: 'output', message: '正在安装' }
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    const installCli = vi.fn((_provider: string, target: RendererMessageTarget) => {
      target.send(ipcEventChannels.onInstallProgress, progress)
      return pending
    })
    const cancelCliInstall = vi.fn(() => ({ cancelled: true, reason: null }))
    const assertCanInstall = vi.fn(async () => {})
    const service = createPanelToolService({ installCli, cancelCliInstall } as unknown as SystemService,
      { accountWork: gate, onToolEvent: report, userHome }, assertCanInstall, () => false)
    const result = service.installCli('claude', sender)
    const idle = vi.fn()
    const drain = gate.whenIdle().then(idle)
    await Promise.resolve()
    expect(assertCanInstall).toHaveBeenCalledOnce()
    expect(installCli).toHaveBeenCalledExactlyOnceWith('claude', expect.any(Object))
    expect(report).toHaveBeenCalledExactlyOnceWith(ipcEventChannels.onInstallProgress, progress)
    expect(sender.send).not.toHaveBeenCalled()
    expect(service.cancelCliInstall('claude')).toEqual({ cancelled: true, reason: null })
    expect(cancelCliInstall).toHaveBeenCalledExactlyOnceWith('claude')
    expect(run).toHaveBeenCalledOnce()
    expect(idle).not.toHaveBeenCalled()
    finish()
    await Promise.all([result, drain])
    expect(idle).toHaveBeenCalledOnce()
  })

  it('forwards ordinary Node.js progress and preserves the installer result', async () => {
    const gate = createAccountWorkGate({ assertReady: vi.fn(), revision: () => 1 })
    const sender = { isDestroyed: () => false, send: vi.fn() }
    const report = vi.fn()
    const progress = { phase: 'downloading', message: '正在下载', percent: 33, source: null }
    const result = { installed: true, systemRestartRequired: true }
    const installNodeRuntime = vi.fn(async (target: RendererMessageTarget) => {
      target.send(ipcEventChannels.onNodeRuntimeInstallProgress, progress)
      return result
    })
    const assertCanInstall = vi.fn(async () => {})
    const service = createPanelToolService({ installNodeRuntime } as unknown as SystemService,
      { accountWork: gate, onToolEvent: report, userHome }, assertCanInstall, () => false)
    await expect(service.installNodeRuntime(sender, {})).resolves.toBe(result)
    expect(assertCanInstall).toHaveBeenCalledOnce()
    expect(installNodeRuntime).toHaveBeenCalledExactlyOnceWith(expect.any(Object))
    expect(report).toHaveBeenCalledExactlyOnceWith(ipcEventChannels.onNodeRuntimeInstallProgress, progress)
    expect(sender.send).not.toHaveBeenCalled()
  })

  it.each(['cli', 'desktop'] as const)('protects an external gateway before installing Antigravity %s', async (target) => {
    const gate = createAccountWorkGate({ assertReady: vi.fn(), revision: () => 1 })
    const read = vi.spyOn(antigravityConfig, 'readAntigravityConfigBlocks').mockResolvedValue({ gateway: { enabled: false } })
    const install = vi.fn()
    const resolve = vi.fn()
    const source = { readStoredConfig: () => ({}), antigravity: { install } } as unknown as SystemService
    const service = createPanelToolService(source, { accountWork: gate, userHome }, async () => {}, () => false)
    await expect(service.antigravity?.install(target, resolve)).rejects.toThrow('已保留')
    expect(read).toHaveBeenCalledExactlyOnceWith({ homeDirectory: userHome })
    expect(install).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('allows the native installer to keep Google mode without inspecting third-party settings', async () => {
    const gate = createAccountWorkGate({ assertReady: vi.fn(), revision: () => 1 })
    const read = vi.spyOn(antigravityConfig, 'readAntigravityConfigBlocks').mockRejectedValue(new Error('unreadable'))
    const status = { supported: true, cliInstalled: true, desktopInstalled: false, configured: false, official: true }
    const install = vi.fn(async () => ({ status }))
    const resolve = vi.fn()
    const source = { readStoredConfig: () => ({ antigravityOfficial: true }), antigravity: { install } } as unknown as SystemService
    const service = createPanelToolService(source, { accountWork: gate, userHome }, async () => {}, () => false)
    await expect(service.antigravity?.install('cli', resolve)).resolves.toEqual({ status })
    expect(install).toHaveBeenCalledOnce()
    expect(read).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('routes Antigravity CLI progress to its own signal and keeps setup failures separate from install failures', async () => {
    const gate = createAccountWorkGate({ assertReady: vi.fn(), revision: () => 1 })
    const progress: AntigravityProgress = { target: 'cli', phase: 'configuring', percent: null }
    const result = {
      status: { supported: true, cliInstalled: true, desktopInstalled: false, configured: false },
      configureError: '暂时无法写入设置',
    }
    const install = vi.fn(async (_target: string, _resolve: unknown, report: (step: AntigravityProgress) => void) => {
      report(progress)
      return result
    })
    const report = vi.fn()
    const originalReport = vi.fn()
    const assertCanInstall = vi.fn(async () => {})
    vi.spyOn(antigravityConfig, 'readAntigravityConfigBlocks').mockResolvedValue({})
    const source = { readStoredConfig: () => ({}), antigravity: { install } } as unknown as SystemService
    const service = createPanelToolService(source, { accountWork: gate, onToolEvent: report, userHome }, assertCanInstall, () => false)
    const resolve = vi.fn(async () => { throw new Error('unexpected key lookup') })
    await expect(service.antigravity?.install('cli', resolve, originalReport)).resolves.toEqual(result)
    expect(assertCanInstall).toHaveBeenCalledOnce()
    expect(install).toHaveBeenCalledExactlyOnceWith('cli', expect.any(Function), expect.any(Function))
    expect(report).toHaveBeenCalledExactlyOnceWith(ipcEventChannels.onAntigravityInstallProgress, progress)
    expect(originalReport).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('prevents installation when eligibility is refused or the panel closes during the check', async () => {
    const gate = createAccountWorkGate({ assertReady: vi.fn(), revision: () => 1 })
    const sender = { isDestroyed: () => false, send: vi.fn() }
    const install = vi.fn(async () => {})
    const source = { installCli: install, installNodeRuntime: install } as unknown as SystemService
    for (const closed of [false, true]) {
      let disposed = false
      const service = createPanelToolService(source, { accountWork: gate, userHome }, async () => {
        if (!closed) throw new Error('安装资格不足')
        disposed = true
      }, () => disposed)
      const expected = closed ? '已关闭' : '安装资格不足'
      await expect(service.installCli('grok', sender)).rejects.toThrow(expected)
      await expect(service.installNodeRuntime(sender)).rejects.toThrow(expected)
    }
    expect(install).not.toHaveBeenCalled()
  })

  it('waits for both account work and native jobs before releasing the process for a new panel', async () => {
    const listeners = new Set<(snapshot: InstallationQueueSnapshot) => void>()
    const whenIdle = vi.fn(async () => undefined)
    const finished = vi.fn()
    const result = waitForToolOperations({ whenIdle }, {
      inspectInstallationQueue: () => ({ activeKeys: ['first'], pendingKeys: ['second'] }),
      onInstallationQueueChange(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }).then(finished)
    await Promise.resolve()
    expect(whenIdle).toHaveBeenCalledOnce()
    expect(listeners.size).toBe(1)
    for (const listener of listeners) listener({ activeKeys: ['second'], pendingKeys: [] })
    expect(listeners.size).toBe(1)
    expect(finished).not.toHaveBeenCalled()
    for (const listener of listeners) listener({ activeKeys: [], pendingKeys: [] })
    await result
    expect(finished).toHaveBeenCalledOnce()
    expect(listeners.size).toBe(0)
  })
})
