import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type {
  AccountSessionState, AntigravityProgress, CodexDesktopInstallProgress, CodexDesktopInstallResult,
  DesktopAppStatus, ExternalClientStatus, InstallCancelResult,
} from '../../../../electron/ipc-contract'
import { platformCapabilitiesFor } from '../../../../electron/platform-capabilities'
import { installAccountGateMessages } from '../../../../electron/install-account-gate-copy'
import { createDesktopController } from './controller'
import { DesktopPanel } from './index'
import {
  antigravityProbe, clientProbe, codexProbe, desktopNotice, visibleTools, type DesktopApi,
} from './model'
import { percentOf } from './operations'

const windows = platformCapabilitiesFor('win32', 'x64')
const mac = platformCapabilitiesFor('darwin', 'arm64')
const session: AccountSessionState = {
  authenticated: true,
  account: { userId: 12, username: 'fixture', group: null, role: null, quota: 0, usedQuota: null },
}

function codex(fields: Partial<DesktopAppStatus> = {}): DesktopAppStatus {
  return {
    installed: false, appVersion: null, version: null, running: false, mirrorVersion: null,
    mirrorUpdateAvailable: null, mirrorError: null, path: null, installDirectory: null, ...fields,
  }
}

function client(fields: Partial<ExternalClientStatus> = {}): ExternalClientStatus {
  return {
    tool: 'claudeDesktop', installed: false, version: null, running: false, path: null, installDirectory: null,
    launchSupported: false, installSupported: true, detectionError: null, installHint: null, configured: false,
    configurationSource: 'missing', configurationError: null, model: null, ...fields,
  }
}

function deferred<T>() {
  let resolve!: (result: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function events<T>() {
  const listeners = new Set<(event: T) => void>()
  return {
    listeners,
    subscribe(fn: (event: T) => void) { listeners.add(fn); return () => { listeners.delete(fn) } },
    emit(event: T) { listeners.forEach((fn) => fn(event)) },
  }
}

function fixture(overrides: Partial<DesktopApi> = {}): DesktopApi {
  const unexpected = async (): Promise<never> => { throw new Error('unexpected call') }
  const subscribe = () => () => {}
  return {
    getCodexDesktopStatus: async () => codex(),
    checkCodexDesktopUpdate: async () => codex(),
    scanExternalClients: async () => [client(), client({ tool: 'workbuddy', installSupported: false })],
    inspectAntigravity: async () => ({ supported: true, desktopInstalled: false, cliInstalled: false, configured: false }),
    launchCodexDesktop: unexpected, launchExternalClient: unexpected, openAntigravityDesktop: unexpected,
    installCodexDesktop: unexpected, installExternalClient: unexpected, installAntigravity: unexpected,
    cancelCodexDesktopInstall: unexpected, cancelExternalClientInstall: unexpected,
    onAntigravitySettingsFollowed: subscribe, onAntigravityInstallProgress: subscribe,
    onExternalClientsChanged: subscribe, onExternalClientLaunchProgress: subscribe, onExternalClientInstallProgress: subscribe,
    onCodexDesktopLaunchProgress: subscribe, onCodexDesktopInstallProgress: subscribe,
    ...overrides,
  }
}

async function mount(api: DesktopApi, capabilities = windows, user = session) {
  const controller = createDesktopController({ api, capabilities, session: user })
  const stop = controller.start()
  await vi.waitFor(() => expect(Object.values(controller.snapshot()).every((row) => !row?.pending)).toBe(true))
  return { ...controller, stop }
}

describe('Desktop detection and permissions', () => {
  it('shows initial version hints without enabling actions before official detection', () => {
    const html = renderToStaticMarkup(createElement(DesktopPanel, {
      api: fixture(), session, capabilities: windows, versions: { codex: '2.3.4.5', claude: '1.2.3.4' },
      onConnected: vi.fn(), onRecharge: vi.fn(),
    }))
    expect(html).toContain('初检 v2.3.4.5')
    expect(html).toContain('初检 v1.2.3.4')
    expect(html).not.toMatch(/已安装|>安装|>打开|接入当前账号|确认更新/)
  })

  it('does not infer installation from failed or cached detection', () => {
    expect(visibleTools(platformCapabilitiesFor('linux', 'x64'))).toEqual([])
    expect(visibleTools(platformCapabilitiesFor('darwin', 'other'))).not.toContain('antigravity')
    expect(codexProbe(codex({ detectionFailed: true }), windows).device).toBeUndefined()
    expect(clientProbe('claudeDesktop', [client({ cachedAt: 'old' })], mac).device).toBeUndefined()
    expect(clientProbe('claudeDesktop', [], windows).device).toBeUndefined()
    expect(antigravityProbe({ supported: false, cliInstalled: true, desktopInstalled: false, configured: false }, session)).toEqual({ hidden: true })
  })

  it('requires a usable package offer, not just the official version', () => {
    const status = codex({ installed: true, updateState: 'available', updateAvailable: true, latestVersion: '3' })
    expect(codexProbe(status, windows).device?.update).toBeUndefined()
    expect(codexProbe({ ...status, mirrorUpdateAvailable: true, mirrorVersion: '2' }, windows).device?.update).toEqual({ target: '2' })
    const claude = client({ installed: true, updateAvailable: true, latestVersion: '3' })
    expect(clientProbe('claudeDesktop', [claude], windows).device?.update).toBeUndefined()
    expect(clientProbe('claudeDesktop', [claude], mac).device?.update).toEqual({ target: '3' })
    expect(clientProbe('workbuddy', [{ ...claude, tool: 'workbuddy', pristine: true }], mac).device)
      .toMatchObject({ canConnect: false, update: undefined })
  })

  it('uses the original gate text and suppresses account paths and malformed progress', () => {
    expect(desktopNotice(new Error('InstallAccountGateError: ' + installAccountGateMessages.recharge), '失败'))
      .toMatchObject({ text: installAccountGateMessages.recharge, recharge: true })
    expect(desktopNotice('无法访问 C:\\Users\\Example Name\\config', '读取失败').text).toBe('读取失败')
    expect([null, 0, 0.8, 100, 101, -2, NaN].map(percentOf)).toEqual([undefined, 0, 1, 100, undefined, undefined, undefined])
  })
})

describe('Desktop actions', () => {
  it('checks the session locally and relies on the original balance and subscription gate', async () => {
    const install = vi.fn<DesktopApi['installExternalClient']>().mockRejectedValue(new Error(installAccountGateMessages.recharge))
    const api = fixture({ installExternalClient: install })
    const guest = await mount(api, windows, { authenticated: false, account: null })
    await guest.run('claudeDesktop', 'install', vi.fn())
    expect(guest.snapshot().claudeDesktop?.notice?.text).toBe(installAccountGateMessages.login)
    expect(install).not.toHaveBeenCalled()
    guest.stop()
    const signedIn = await mount(api)
    await signedIn.run('claudeDesktop', 'install', vi.fn())
    expect(install).toHaveBeenCalledExactlyOnceWith('claudeDesktop')
    expect(signedIn.snapshot().claudeDesktop?.notice?.recharge).toBe(true)
    signedIn.stop()
  })

  it('does not restart applications or switch sources while opening', async () => {
    const api = fixture({
      getCodexDesktopStatus: async () => codex({ installed: true }),
      launchCodexDesktop: vi.fn(async () => ({ restarted: false, status: codex({ installed: true, running: true }) })),
      inspectAntigravity: async () => ({ supported: true, desktopInstalled: true, cliInstalled: false, configured: false, official: true }),
      openAntigravityDesktop: vi.fn(async () => ({ opened: false, closeFirst: true as const })),
    })
    const controller = await mount(api, windows, { authenticated: false, account: null })
    const connect = vi.fn()
    await controller.run('codexDesktop', 'open', connect)
    await controller.run('antigravity', 'open', connect)
    expect(api.launchCodexDesktop).toHaveBeenCalledExactlyOnceWith('open')
    expect(api.openAntigravityDesktop).toHaveBeenCalledTimes(1)
    expect(controller.snapshot().antigravity?.notice?.text).toContain('退出')
    expect(connect).not.toHaveBeenCalled()
    controller.stop()
  })

  it('ignores stale probes and cannot start an install before a real probe returns', async () => {
    const slow = deferred<DesktopAppStatus>()
    const install = vi.fn<DesktopApi['installCodexDesktop']>()
    const api = fixture({
      getCodexDesktopStatus: () => slow.promise, installCodexDesktop: install,
      checkCodexDesktopUpdate: async () => codex({ installed: true, version: '2' }),
    })
    const controller = createDesktopController({ api, capabilities: windows, session })
    const stop = controller.start()
    await controller.run('codexDesktop', 'install', vi.fn())
    expect(install).not.toHaveBeenCalled()
    await controller.refresh('codexDesktop')
    slow.resolve(codex())
    await slow.promise
    expect(controller.snapshot().codexDesktop?.device?.version).toBe('2')
    stop()
  })

  it('requires current consent for a Mac update and never grants permission to close apps', async () => {
    const status = client({ installed: true, version: '1', latestVersion: '2', updateAvailable: true })
    const install = vi.fn(async () => client({ installed: true, version: '2' }))
    const scan = vi.fn(async () => [status])
    const controller = await mount(fixture({ scanExternalClients: scan, installExternalClient: install }), mac)
    const offer = controller.snapshot().claudeDesktop?.device?.update
    const connected = vi.fn()
    await controller.run('claudeDesktop', 'update', connected)
    await controller.refresh('claudeDesktop')
    await controller.run('claudeDesktop', 'update', connected, offer)
    expect(install).not.toHaveBeenCalled()
    await controller.run('claudeDesktop', 'update', connected, controller.snapshot().claudeDesktop?.device?.update)
    expect(install).toHaveBeenCalledWith('claudeDesktop', { update: true, closeRunning: false })
    expect(connected).not.toHaveBeenCalled()
    controller.stop()
  })

  it('rechecks running state after confirmation before handing Codex to the installer', async () => {
    const status = codex({ installed: true, version: '1', updateState: 'available', mirrorUpdateAvailable: true, mirrorVersion: '2' })
    const install = vi.fn<DesktopApi['installCodexDesktop']>()
    const controller = await mount(fixture({
      getCodexDesktopStatus: vi.fn().mockResolvedValueOnce(status).mockResolvedValue({ ...status, running: true }),
      installCodexDesktop: install,
    }))
    await controller.run('codexDesktop', 'update', vi.fn(), controller.snapshot().codexDesktop?.device?.update)
    expect(install).not.toHaveBeenCalled()
    expect(controller.snapshot().codexDesktop?.notice?.text).toContain('退出')
    controller.stop()
  })

  it('deduplicates installs, awaits the connection, and ignores unrelated progress events', async () => {
    const progress = events<AntigravityProgress>()
    const install = deferred<Awaited<ReturnType<DesktopApi['installAntigravity']>>>()
    const connect = deferred<void>()
    const connected = vi.fn(() => connect.promise)
    const api = fixture({ installAntigravity: vi.fn(() => install.promise), onAntigravityInstallProgress: progress.subscribe })
    const controller = await mount(api)
    const running = controller.run('antigravity', 'install', connected)
    await controller.run('antigravity', 'install', connected)
    expect(api.installAntigravity).toHaveBeenCalledExactlyOnceWith('desktop')
    progress.emit({ target: 'desktop', phase: 'downloading', percent: 17 })
    progress.emit({ target: 'cli', phase: 'downloading', percent: 43 })
    expect(controller.snapshot().antigravity?.progress?.percent).toBe(17)
    expect(controller.snapshot().antigravity?.progress?.cancel).toBeUndefined()
    install.resolve({ status: { supported: true, desktopInstalled: true, cliInstalled: false, configured: true } })
    await vi.waitFor(() => expect(connected).toHaveBeenCalledWith('antigravity'))
    expect(controller.snapshot().antigravity?.progress?.label).toContain('账号')
    expect(progress.listeners.size).toBe(0)
    connect.resolve()
    await running
    expect(controller.snapshot().antigravity?.progress).toBeUndefined()
    controller.stop()
  })

  it('keeps the cancellation pending until both IPC calls have settled', async () => {
    const ongoing = deferred<CodexDesktopInstallResult>()
    const cancel = deferred<InstallCancelResult>()
    const controller = await mount(fixture({
      installCodexDesktop: () => ongoing.promise, cancelCodexDesktopInstall: vi.fn(() => cancel.promise),
    }))
    const connected = vi.fn()
    const installing = controller.run('codexDesktop', 'install', connected)
    await vi.waitFor(() => expect(controller.snapshot().codexDesktop?.progress?.cancel).toBeDefined())
    controller.cancel('codexDesktop')
    ongoing.reject(new Error('安装中止'))
    expect(controller.snapshot().codexDesktop?.cancelling).toBe(true)
    cancel.resolve({ cancelled: true, reason: null })
    await installing
    expect(controller.snapshot().codexDesktop?.notice?.text).toBe('安装已取消')
    expect(connected).not.toHaveBeenCalled()
    controller.stop()
  })

  it('leaves the real install result visible when cancellation is refused', async () => {
    const ongoing = deferred<CodexDesktopInstallResult>()
    const controller = await mount(fixture({
      installCodexDesktop: () => ongoing.promise,
      cancelCodexDesktopInstall: async () => ({ cancelled: false, reason: '本步骤无法取消' }),
    }))
    const installing = controller.run('codexDesktop', 'install', vi.fn())
    await vi.waitFor(() => expect(controller.snapshot().codexDesktop?.progress?.cancel).toBeDefined())
    controller.cancel('codexDesktop')
    await vi.waitFor(() => expect(controller.snapshot().codexDesktop?.notice?.text).toBe('本步骤无法取消'))
    ongoing.reject(new Error('安装程序异常退出'))
    await installing
    expect(controller.snapshot().codexDesktop?.notice?.text).toBe('安装程序异常退出')
    controller.stop()
  })

  it('drops callbacks and removes both event subscriptions on account replacement or unmount', async () => {
    const progress = events<CodexDesktopInstallProgress>()
    const changes = events<undefined>()
    const ongoing = deferred<CodexDesktopInstallResult>()
    const connected = vi.fn()
    const controller = await mount(fixture({
      installCodexDesktop: () => ongoing.promise,
      onCodexDesktopInstallProgress: progress.subscribe, onExternalClientsChanged: changes.subscribe,
    }))
    const running = controller.run('codexDesktop', 'install', connected)
    await vi.waitFor(() => expect(progress.listeners.size).toBe(1))
    controller.stop()
    expect(progress.listeners.size + changes.listeners.size).toBe(0)
    ongoing.resolve({ action: 'installed', installedVersion: '2', previousVersion: null })
    await running
    expect(connected).not.toHaveBeenCalled()
  })

  it('allows WorkBuddy launch only and never changes its configuration', async () => {
    const api = fixture({
      scanExternalClients: async () => [client({ tool: 'workbuddy', installed: true, launchSupported: true, pristine: true })],
      launchExternalClient: vi.fn(async () => ({})),
      installExternalClient: vi.fn(),
    })
    const connected = vi.fn()
    const controller = await mount(api)
    await controller.run('workbuddy', 'install', connected)
    await controller.run('workbuddy', 'connect', connected)
    await controller.run('workbuddy', 'open', connected)
    expect(api.launchExternalClient).toHaveBeenCalledExactlyOnceWith('workbuddy')
    expect(api.installExternalClient).not.toHaveBeenCalled()
    expect(connected).not.toHaveBeenCalled()
    controller.stop()
  })
})
