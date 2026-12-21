import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import type { IpcRegistrationOptions } from '../../../electron/ipc'
import type { TrustedIpcHandler } from '../../../electron/ipc/handlers/context'
import { commands, ipcInvokeChannels, versionsChannel } from '../contract'
import { registerPanelHandlers } from './handlers'

// Only the panel's own IPC registry is available. The shared domain handlers stay real.
vi.mock('electron', () => ({}))

const rendererRoot = path.resolve('panel')
const panelUrl = pathToFileURL(path.join(rendererRoot, 'index.html')).href
const otherUrl = pathToFileURL(path.resolve('workbench', 'index.html')).href
const expected = [...commands.map((name) => ipcInvokeChannels[name]), versionsChannel].sort()

function fixture(url = panelUrl, accountSessionReady = Promise.resolve()) {
  const handlers = new Map<string, TrustedIpcHandler>()
  function handle(channel: string, handler: TrustedIpcHandler) {
    if (handlers.has(channel)) throw new Error('Duplicate handler')
    handlers.set(channel, handler)
  }
  const removeHandler = vi.fn((channel: string) => handlers.delete(channel))
  const mainFrame = { url }
  const getURL = vi.fn(() => url)
  const isDestroyed = vi.fn(() => false)
  const target = { mainFrame, getURL, isDestroyed, ipc: { handle, removeHandler } } as unknown as WebContents
  const event = { sender: target, senderFrame: target.mainFrame } as IpcMainInvokeEvent
  const versions = vi.fn(async () => ({ codex: '1.2.3' }))
  const readStoredConfig = vi.fn(() => ({ theme: 'dark' }))
  const getBalance = vi.fn(async () => ({ balance: 42 }))
  const getSessionState = vi.fn(() => ({ authenticated: true, account: { id: 1 } as object | null }))
  const run = vi.fn((invoke: () => unknown) => invoke())
  const bindToolRouteAccount = vi.fn()
  const bindFollowKey = vi.fn()
  const assertOn = vi.fn(async () => {})
  const assertCanInstall = vi.fn(async () => {})
  const installCli = vi.fn(async () => {})
  const cancelCliInstall = vi.fn(() => ({ cancelled: false, reason: '已进入安装阶段' }))
  const installNodeRuntime = vi.fn(async () => ({ installed: true, action: 'unchanged' }))
  const installAntigravity = vi.fn(async () => ({ status: { cliInstalled: true } }))
  const disposeClipboard = vi.fn()
  const options = {
    urlPolicy: { rendererRoot },
    accountSessionReady,
    accountWork: { run },
    realmAccounts: {},
    accountService: {
      getBalance, getSessionState, listUsableGroups: vi.fn(), getSubscriptionSelf: vi.fn(), listKeys: vi.fn(),
    },
    remoteFeatures: { assertOn },
    installAccountCheck: { assertCanInstall },
    systemService: {
      readStoredConfig, bindToolRouteAccount, installCli, cancelCliInstall, installNodeRuntime,
      antigravity: { bindFollowKey, install: installAntigravity },
    },
    runtimeLog: { log: vi.fn() },
    sensitiveClipboard: { dispose: disposeClipboard },
    externalShell: {},
  } as unknown as IpcRegistrationOptions
  function register() {
    return registerPanelHandlers(target, url, options, versions)
  }
  // Capture the actual listener so a stale reference can still be exercised after disposal.
  function capture(channel: string) {
    const handler = handlers.get(channel)
    if (!handler) throw new Error('Missing handler ' + channel)
    return async (request = event, ...args: unknown[]) => handler(request, ...args)
  }
  return {
    register, capture, handlers, removeHandler, mainFrame, getURL, isDestroyed, event, versions,
    readStoredConfig, getBalance, getSessionState, run, bindToolRouteAccount, bindFollowKey, disposeClipboard,
    assertOn, assertCanInstall, installCli, cancelCliInstall, installNodeRuntime, installAntigravity,
  }
}

describe('registerPanelHandlers', () => {
  it('keeps tool and billing operations locked until the live session is complete', async () => {
    const f = fixture()
    const dispose = f.register()
    for (const state of [
      { authenticated: false, account: null },
      { authenticated: true, account: null },
      { authenticated: true, account: { id: 1 }, restoring: { retrying: true } },
    ]) {
      f.getSessionState.mockReturnValue(state)
      for (const channel of [ipcInvokeChannels.getSettings, ipcInvokeChannels.getAccountBalance, versionsChannel]) {
        await expect(f.capture(channel)()).rejects.toThrow('请先登录')
      }
      await expect(f.capture(ipcInvokeChannels.installCli)(f.event, 'codex')).rejects.toThrow('请先登录')
      await expect(f.capture(ipcInvokeChannels.cancelCliInstall)(f.event, 'codex')).rejects.toThrow('请先登录')
      await expect(f.capture(ipcInvokeChannels.installNodeRuntime)()).rejects.toThrow('请先登录')
      await expect(f.capture(ipcInvokeChannels.installAntigravity)(f.event, 'cli')).rejects.toThrow('请先登录')
    }
    expect(f.assertOn).not.toHaveBeenCalled()
    expect(f.installNodeRuntime).not.toHaveBeenCalled()
    expect(f.cancelCliInstall).not.toHaveBeenCalled()
    expect(f.readStoredConfig).not.toHaveBeenCalled()
    expect(f.getBalance).not.toHaveBeenCalled()
    expect(f.versions).not.toHaveBeenCalled()
    dispose()
  })

  it('uses the original tool handlers without acquiring a second account work slot', async () => {
    const f = fixture()
    const dispose = f.register()
    for (const provider of ['codex', 'claude', 'grok']) {
      await f.capture(ipcInvokeChannels.installCli)(f.event, provider)
      expect(f.assertOn).toHaveBeenLastCalledWith('install:' + provider, expect.any(String))
      expect(f.installCli).toHaveBeenLastCalledWith(provider, f.event.sender, undefined)
      await expect(f.capture(ipcInvokeChannels.cancelCliInstall)(f.event, provider))
        .resolves.toEqual({ cancelled: false, reason: '已进入安装阶段' })
      expect(f.cancelCliInstall).toHaveBeenLastCalledWith(provider)
    }
    await f.capture(ipcInvokeChannels.installAntigravity)(f.event, 'cli')
    expect(f.assertOn).toHaveBeenLastCalledWith('install:antigravityCli', expect.any(String))
    expect(f.installAntigravity).toHaveBeenCalledExactlyOnceWith('cli', expect.any(Function), expect.any(Function))
    expect(f.assertCanInstall).toHaveBeenCalledTimes(4)
    await f.capture(ipcInvokeChannels.installNodeRuntime)()
    expect(f.installNodeRuntime).toHaveBeenCalledExactlyOnceWith(f.event.sender, {})
    expect(f.run).not.toHaveBeenCalled()
    dispose()
  })

  it('denies custom parameters, disabled features and ineligible accounts before native installation', async () => {
    const f = fixture()
    const dispose = f.register()
    const install = f.capture(ipcInvokeChannels.installCli)
    await expect(install(f.event, 'codex', '1.2.3')).rejects.toThrow('此窗口')
    await expect(f.capture(ipcInvokeChannels.cancelCliInstall)(f.event, 'gemini')).rejects.toThrow('此窗口')
    await expect(f.capture(ipcInvokeChannels.installNodeRuntime)(f.event, { reason: 'certificate' })).rejects.toThrow('此窗口')
    await expect(f.capture(ipcInvokeChannels.installAntigravity)(f.event, 'cli', {})).rejects.toThrow('此窗口')
    expect(f.assertOn).not.toHaveBeenCalled()
    f.assertOn.mockRejectedValueOnce(new Error('安装已关闭'))
    await expect(install(f.event, 'claude')).rejects.toThrow('安装已关闭')
    expect(f.assertCanInstall).not.toHaveBeenCalled()
    f.assertCanInstall.mockRejectedValue(new Error('资格不足'))
    await expect(install(f.event, 'grok')).rejects.toThrow('资格不足')
    await expect(f.capture(ipcInvokeChannels.installAntigravity)(f.event, 'cli')).rejects.toThrow('资格不足')
    expect(f.installCli).not.toHaveBeenCalled()
    expect(f.cancelCliInstall).not.toHaveBeenCalled()
    expect(f.installAntigravity).not.toHaveBeenCalled()
    expect(f.installNodeRuntime).not.toHaveBeenCalled()
    dispose()
  })

  it('registers exactly the advertised commands and routes trusted requests to their services', async () => {
    const f = fixture()
    const dispose = f.register()
    expect([...f.handlers.keys()].sort()).toEqual(expected)
    await expect(f.capture(ipcInvokeChannels.getSettings)()).resolves.toEqual({ theme: 'dark' })
    await expect(f.capture(versionsChannel)()).resolves.toEqual({ codex: '1.2.3' })
    expect(f.run).not.toHaveBeenCalled()
    await expect(f.capture(ipcInvokeChannels.getAccountBalance)()).resolves.toEqual({ balance: 42 })
    expect(f.run).toHaveBeenCalledWith(expect.any(Function), { checkRevision: true })
    expect(f.getBalance).toHaveBeenCalledOnce()
    dispose()
  })

  it('rejects other senders, subframes, missing frames, navigation and destroyed owners', async () => {
    const f = fixture()
    const dispose = f.register()
    const { event } = f
    async function denied(request: IpcMainInvokeEvent) {
      for (const channel of [ipcInvokeChannels.getSettings, versionsChannel]) {
        await expect(f.capture(channel)(request)).rejects.toThrow('此窗口')
      }
    }
    const other = fixture().event
    await denied({ ...event, sender: other.sender })
    await denied({ ...event, senderFrame: other.senderFrame })
    await denied({ ...event, senderFrame: null })
    f.mainFrame.url = otherUrl
    await denied(event)
    f.mainFrame.url = panelUrl
    f.getURL.mockReturnValue(otherUrl)
    await denied(event)
    f.getURL.mockReturnValue(panelUrl)
    f.isDestroyed.mockReturnValue(true)
    await denied(event)
    expect(f.readStoredConfig).not.toHaveBeenCalled()
    expect(f.versions).not.toHaveBeenCalled()
    dispose()
  })

  it('rejects a matching owner whose document is outside the panel renderer root', async () => {
    const f = fixture(otherUrl)
    const dispose = f.register()
    for (const channel of [ipcInvokeChannels.getSettings, versionsChannel]) {
      await expect(f.capture(channel)()).rejects.toThrow('此窗口')
    }
    expect(f.readStoredConfig).not.toHaveBeenCalled()
    expect(f.versions).not.toHaveBeenCalled()
    dispose()
  })

  it('rejects disallowed operations before dispatch and never passes arguments to the version probe', async () => {
    const f = fixture()
    const dispose = f.register()
    await expect(f.capture(ipcInvokeChannels.configureManagedCliKeys)(f.event, { mode: 'reset' }))
      .rejects.toThrow('此窗口')
    expect(f.run).not.toHaveBeenCalled()
    const probe = f.capture(versionsChannel)
    await fc.assert(fc.asyncProperty(fc.jsonValue(), async (value) => {
      await expect(probe(f.event, value)).rejects.toThrow('此窗口')
    }))
    expect(f.versions).not.toHaveBeenCalled()
    dispose()
  })

  it.each(['dispose', 'navigate'])('rechecks ownership after account startup on %s', async (change) => {
    let release!: () => void
    const ready = new Promise<void>((resolve) => { release = resolve })
    const f = fixture(panelUrl, ready)
    const dispose = f.register()
    const pending = f.capture(ipcInvokeChannels.getAccountBalance)()
    if (change === 'dispose') dispose()
    else f.getURL.mockReturnValue(otherUrl)
    release()
    await expect(pending).rejects.toThrow('窗口已关闭')
    expect(f.run).not.toHaveBeenCalled()
    expect(f.getBalance).not.toHaveBeenCalled()
    dispose()
  })

  it('removes handlers and service hooks once and rejects retained listeners after disposal', async () => {
    const f = fixture()
    const dispose = f.register()
    const listeners = expected.map(f.capture)
    dispose()
    dispose()
    expect(f.handlers.size).toBe(0)
    expect(f.removeHandler.mock.calls.map(([name]) => name).sort()).toEqual(expected)
    expect(f.bindToolRouteAccount).toHaveBeenLastCalledWith(null)
    expect(f.bindFollowKey).toHaveBeenLastCalledWith(null)
    expect(f.disposeClipboard).toHaveBeenCalledOnce()
    for (const invoke of listeners) await expect(invoke()).rejects.toThrow('此窗口')
    expect(f.readStoredConfig).not.toHaveBeenCalled()
    expect(f.versions).not.toHaveBeenCalled()
    expect(f.run).not.toHaveBeenCalled()
  })

  it('rolls back earlier registrations if the last channel is already taken', () => {
    const f = fixture()
    const existing = vi.fn()
    f.handlers.set(versionsChannel, existing)
    expect(f.register).toThrow('Duplicate handler')
    expect([...f.handlers.entries()]).toEqual([[versionsChannel, existing]])
    expect(f.bindToolRouteAccount).toHaveBeenLastCalledWith(null)
    expect(f.bindFollowKey).toHaveBeenLastCalledWith(null)
    expect(f.disposeClipboard).toHaveBeenCalledOnce()
  })
})
