import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import type {
  App,
  BrowserWindow,
  IpcMain,
  IpcMainInvokeEvent,
  NativeTheme,
} from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installPlatformSystemApi } from './install-system-api'
import * as appearanceBridge from './appearance-change-bridge'
import { PlatformSettingsStore } from './settings-store'
import { platformChannels } from './contract'
import { notificationSettingsTarget } from './system-service'
import { hostNotifier } from './host-notification-bridge'
import { platformSystemService } from './system-service-bridge'
import { attachRendererDelivery, detachRendererDelivery, setNotificationAccount } from './renderer-delivery-bridge'
import { ipcEventChannels } from '../ipc-contract'
import { watchMainWindowRecovery } from '../window-recovery'

const roots: string[] = []
beforeEach(() => { setNotificationAccount('xm:1', () => true) })
afterEach(() => {
  setNotificationAccount(null)
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true })
})

function notificationRuntimeFixture() {
  const created: { title: string; body: string; click?: () => void; close: () => void }[] = []
  return {
    created,
    runtime: {
      supported: () => true,
      create: (options: { title: string; body: string; silent: boolean }) => {
        const entry: (typeof created)[number] = { title: options.title, body: options.body, close: vi.fn() }
        created.push(entry)
        return {
          on: (event: string, listener: (...args: unknown[]) => void) => { if (event === 'click') entry.click = () => listener() },
          show: () => undefined,
          close: entry.close,
          removeAllListeners: () => undefined,
        }
      },
    },
  }
}

function installFixture(
  notificationRuntime?: ReturnType<typeof notificationRuntimeFixture>['runtime'],
  openExternal?: (url: string) => Promise<void>,
  classic = true,
) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'xingmang-platform-install-'),
  )
  roots.push(root)
  const app = Object.assign(new EventEmitter(), {
    getPath: vi.fn(() => root),
    isPackaged: false,
    getLoginItemSettings: vi.fn(),
    setLoginItemSettings: vi.fn(),
  })
  const nativeTheme = Object.assign(new EventEmitter(), {
    themeSource: 'system',
    shouldUseDarkColors: false,
    shouldUseHighContrastColors: false,
  })
  const handlers = new Map<
    string,
    (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
  >()
  const ipcMain = {
    handle: (
      channel: string,
      handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
    ) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  }
  const session = {
    registerPreloadScript: vi.fn(() => 'preload-id'),
    unregisterPreloadScript: vi.fn(),
    resolveProxy: vi.fn(async () => 'DIRECT'),
  }
  const frame = { url: 'http://127.0.0.1:5174/index.html' }
  const contents = {
    getType: () => 'window',
    isDestroyed: () => false,
    mainFrame: frame,
    getURL: () => frame.url,
    session,
    send: vi.fn(),
  }
  const windowTitle = { value: '星芒AI管理工具' }
  const window = Object.assign(new EventEmitter(), {
    webContents: contents,
    getTitle: () => windowTitle.value,
    isDestroyed: () => false,
    getParentWindow: () => null,
  })
  const onError = vi.fn()
  const dispose = installPlatformSystemApi({
    app: app as unknown as App,
    nativeTheme: nativeTheme as unknown as NativeTheme,
    renderer: classic ? {
      ipcMain: ipcMain as unknown as IpcMain,
      policy: () => ({
        rendererRoot: root,
        devServerUrl: 'http://127.0.0.1:5174',
      }),
    } : undefined,
    platformPreloadPath: path.join(root, 'platform-preload.js'),
    onError,
    ...(notificationRuntime ? { notificationRuntime } : {}),
    ...(openExternal ? { openExternal } : {}),
  })
  return { root, app, nativeTheme, handlers, session, frame, contents, window, windowTitle, onError, dispose }
}

describe('additional sandbox preload registration', () => {
  it('reads preferences once for the first appearance without probing login items, then uses fresh state', async () => {
    const { root, app, nativeTheme, window, contents, onError, dispose } = installFixture()
    const file = path.join(root, 'platform-settings.json')
    const read = vi.spyOn(PlatformSettingsStore.prototype, 'read')
    const notify = vi.spyOn(appearanceBridge, 'notifyAppearanceChanged')
    try {
      app.isPackaged = process.platform === 'win32' || process.platform === 'darwin'
      app.getLoginItemSettings.mockReturnValue({ openAtLogin: false })
      nativeTheme.shouldUseDarkColors = true
      nativeTheme.shouldUseHighContrastColors = true
      fs.writeFileSync(file, JSON.stringify({ version: 1, themePreference: 'system', highContrast: false }))
      app.emit('browser-window-created', {}, window as unknown as BrowserWindow)
      await Promise.resolve()
      expect(onError).not.toHaveBeenCalled()
      expect(notify).toHaveBeenCalledTimes(1)
      expect(notify).toHaveBeenCalledWith({ theme: 'dark', highContrast: true })
      expect(read).toHaveBeenCalledTimes(1)
      expect(app.getLoginItemSettings).not.toHaveBeenCalled()

      fs.writeFileSync(file, JSON.stringify({ version: 1, themePreference: 'light', highContrast: false }))
      nativeTheme.shouldUseHighContrastColors = false
      nativeTheme.emit('updated')
      expect(notify).toHaveBeenCalledTimes(2)
      expect(notify).toHaveBeenLastCalledWith({ theme: 'light', highContrast: false })
      expect(contents.send).toHaveBeenCalledWith(platformChannels.stateChanged, expect.objectContaining({
        preferences: expect.objectContaining({ themePreference: 'light' }),
        appearance: { theme: 'light', highContrast: false, systemHighContrast: false },
      }))
      if (app.isPackaged) expect(app.getLoginItemSettings).toHaveBeenCalled()
    } finally {
      notify.mockRestore()
      read.mockRestore()
      dispose()
    }
  })

  it('registers before navigation, exposes handlers only to the captured owner, and disposes cleanly', async () => {
    const { root, app, handlers, session, frame, contents, window, onError, dispose } = installFixture()
    expect(session.registerPreloadScript).not.toHaveBeenCalled()
    app.emit('browser-window-created', {}, window as unknown as BrowserWindow)
    await Promise.resolve()
    expect(session.registerPreloadScript).toHaveBeenCalledWith({
      type: 'frame',
      filePath: path.join(root, 'platform-preload.js'),
    })
    const event = {
      sender: contents,
      senderFrame: frame,
    } as unknown as IpcMainInvokeEvent
    expect(handlers.get(platformChannels.getState)!(event)).toMatchObject({
      startup: { supported: false },
    })
    await expect(
      handlers.get(platformChannels.setHighContrast)!(event, true),
    ).resolves.toMatchObject({ preferences: { highContrast: true } })
    expect(contents.send).toHaveBeenCalledWith(
      platformChannels.stateChanged,
      expect.objectContaining({
        appearance: expect.objectContaining({ highContrast: true }),
      }),
    )
    expect(app.getLoginItemSettings).not.toHaveBeenCalled()
    expect(app.setLoginItemSettings).not.toHaveBeenCalled()
    expect(session.resolveProxy).not.toHaveBeenCalled()
    window.emit('closed')
    expect(() => handlers.get(platformChannels.getState)!(event)).toThrow(
      '非主应用窗口',
    )
    dispose()
    expect(handlers.size).toBe(0)
    expect(session.unregisterPreloadScript).toHaveBeenCalledWith('preload-id')
    expect(onError).not.toHaveBeenCalled()
  })
  it('captures a main window whose title is applied after the creation event, as on macOS', async () => {
    const { root, app, session, window, windowTitle, onError, dispose } = installFixture()
    windowTitle.value = ''
    app.emit('browser-window-created', {}, window as unknown as BrowserWindow)
    // NativeWindowMac takes the constructor's title only after Electron has
    // emitted browser-window-created, still inside the same constructor call.
    windowTitle.value = '星芒AI管理工具'
    await Promise.resolve()
    expect(session.registerPreloadScript).toHaveBeenCalledWith({
      type: 'frame',
      filePath: path.join(root, 'platform-preload.js'),
    })
    dispose()
    expect(onError).not.toHaveBeenCalled()
  })

  it('hands only the fixed notification settings page of this system to the injected opener', async () => {
    const openExternal = vi.fn(async () => undefined)
    const { app, handlers, frame, contents, window, onError, dispose } = installFixture(undefined, openExternal)
    app.emit('browser-window-created', {}, window as unknown as BrowserWindow)
    await Promise.resolve()
    const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent
    const target = notificationSettingsTarget(process.platform)
    await expect(handlers.get(platformChannels.openNotificationSettings)!(event)).resolves.toBe(target !== null)
    // Linux 没有统一能打开的那一页：不去碰系统，按没打开回给界面。
    expect(openExternal.mock.calls).toEqual(target ? [[target]] : [])
    dispose()
    expect(onError).not.toHaveBeenCalled()
  })

  it('ignores a window that is not titled as the main window once constructed', async () => {
    const { app, session, window, windowTitle, dispose } = installFixture()
    windowTitle.value = '图片预览'
    app.emit('browser-window-created', {}, window as unknown as BrowserWindow)
    await Promise.resolve()
    expect(session.registerPreloadScript).not.toHaveBeenCalled()
    dispose()
  })
})

describe('host activity notifications', () => {
  it.each([
    { activity: 'balance', eventKey: 'balance' },
    { activity: 'spend', eventKey: 'spend', detail: { cents: 400, multiple: 5 } },
    { activity: 'announcement', eventKey: 'promo:spring' },
    { activity: 'announcement', eventKey: 'notice' },
    { activity: 'task', eventKey: 'chat:a' },
    { terminal: { tool: 'claude', event: 'failed', reason: 'billing' }, eventKey: 'terminal' },
    { terminal: { tool: 'codex', event: 'finished' }, eventKey: 'finished' },
    { event: 'paymentSettled', eventKey: 'payment' },
  ] as const)('closes $eventKey for the old account and never opens it under another account', async (request) => {
    const notices = notificationRuntimeFixture()
    const { app, window, dispose } = installFixture(notices.runtime, undefined, false)
    Object.assign(window, { isMinimized: () => false, show: vi.fn(), focus: vi.fn() })
    app.emit('browser-window-created', {}, window as unknown as BrowserWindow)
    await Promise.resolve()
    const held: (() => void)[] = []
    const hold = (_key: string, send: () => void) => { held.push(send) }
    const open = vi.fn()
    const mismatch = vi.fn()
    attachRendererDelivery(hold, open, mismatch)
    try {
      setNotificationAccount('xm:1', () => true)
      expect(hostNotifier()(request)).toBe('requested')
      const notice = notices.created[0]
      setNotificationAccount('xm:1', () => true)
      expect(notice.close).not.toHaveBeenCalled()
      setNotificationAccount('api:1', () => true)
      expect(notice.close).toHaveBeenCalledOnce()
      // The OS may already have dispatched a click before we closed its notification.
      notice.click!()
      expect(mismatch).not.toHaveBeenCalled()
      for (const send of held) send()
      expect(open).not.toHaveBeenCalled()
      expect(mismatch).toHaveBeenCalledExactlyOnceWith()
      expect(hostNotifier()(request)).toBe('requested')
      setNotificationAccount(null)
      expect(notices.created[1].close).toHaveBeenCalledOnce()
    } finally {
      detachRendererDelivery(hold)
      dispose()
      setNotificationAccount(null)
    }
  })

  it('checks payment clicks again at delivery even after switching away and back, preserving global notices', async () => {
    const notices = notificationRuntimeFixture()
    const { app, window, dispose } = installFixture(notices.runtime, undefined, false)
    Object.assign(window, { isMinimized: () => false, show: vi.fn(), focus: vi.fn() })
    app.emit('browser-window-created', {}, window as unknown as BrowserWindow)
    await Promise.resolve()
    const held: (() => void)[] = []
    const hold = (_key: string, send: () => void) => { held.push(send) }
    const open = vi.fn()
    const mismatch = vi.fn()
    attachRendererDelivery(hold, open, mismatch)
    try {
      setNotificationAccount('xm:1', () => true)
      expect(hostNotifier()({ event: 'paymentSettled', eventKey: 'p1' })).toBe('requested')
      expect(hostNotifier()({ activity: 'cliUpdate', eventKey: 'tools' })).toBe('requested')
      notices.created[0].click!()
      notices.created[1].click!()
      setNotificationAccount('xm:2', () => true)
      setNotificationAccount('xm:1', () => true)
      for (const send of held.splice(0)) send()
      expect(open.mock.calls).toEqual([['agents']])
      expect(mismatch).toHaveBeenCalledOnce()
      expect(notices.created[1].close).not.toHaveBeenCalled()
      expect(hostNotifier()({ activity: 'cliUpdate', eventKey: 'tools' })).toBe('duplicate')
      expect(hostNotifier()({ event: 'paymentSettled', eventKey: 'p2' })).toBe('requested')
      notices.created[2].click!()
      for (const send of held.splice(0)) send()
      expect(open.mock.calls).toEqual([['agents'], ['recharge']])
    } finally {
      detachRendererDelivery(hold)
      dispose()
      setNotificationAccount(null)
    }
  })

  it('opens the matching 1.0 page after restore without calling the classic renderer', async () => {
    const notifications = notificationRuntimeFixture()
    const { app, window, contents, dispose } = installFixture(notifications.runtime, undefined, false)
    Object.assign(window, { isMinimized: () => false, show: vi.fn(), focus: vi.fn() })
    app.emit('browser-window-created', {}, window as unknown as BrowserWindow)
    await Promise.resolve()
    const held: (() => void)[] = []
    const hold = (_key: string, send: () => void) => { held.push(send) }
    const open = vi.fn()
    attachRendererDelivery(hold, open)
    try {
      const requests = [
        { activity: 'balance', eventKey: 'balance:1' },
        { activity: 'announcement', eventKey: 'notice-42' },
        { activity: 'announcement', eventKey: 'promo:42' },
        { activity: 'cliUpdate', eventKey: 'tools:2' },
        { activity: 'install', eventKey: 'install:1' },
        { activity: 'spend', eventKey: 'spend:1', detail: { cents: 900, multiple: 5 } },
      ] as const
      for (const request of requests) {
        expect(hostNotifier()(request)).toBe('requested')
        notifications.created.at(-1)!.click!()
      }
      expect(hostNotifier()({ terminal: { tool: 'claude', event: 'failed', reason: 'auth' }, eventKey: 'trouble' })).toBe('requested')
      notifications.created.at(-1)!.click!()
      expect(open).not.toHaveBeenCalled()
      for (const send of held) send()
      expect(open.mock.calls).toEqual([['recharge'], ['messages'], ['home'], ['agents'], ['agents'], ['usage'], ['help']])
      expect(contents.send).not.toHaveBeenCalled()
    } finally {
      detachRendererDelivery(hold)
      dispose()
    }
  })

  it('shows the main process balance alert with the renderer wording and holds its click-through page until the renderer is ready', async () => {
    const notifications = notificationRuntimeFixture()
    const { app, window, contents, dispose } = installFixture(notifications.runtime)
    const shown = vi.fn()
    Object.assign(window, { isMinimized: () => false, isVisible: () => true, restore: vi.fn(), show: shown, focus: vi.fn() })
    const recover = vi.fn()
    watchMainWindowRecovery(window as unknown as BrowserWindow, recover)
    app.emit('browser-window-created', {}, window as unknown as BrowserWindow)
    await Promise.resolve()
    const held: (() => void)[] = []
    const holdUntilReady = (_key: string, send: () => void) => { held.push(send) }
    attachRendererDelivery(holdUntilReady)
    try {
      expect(hostNotifier()({ activity: 'balance', eventKey: 'balance:7:1' })).toBe('requested')
      expect(notifications.created).toEqual([expect.objectContaining({ title: '余额不足提醒' })])
      notifications.created[0]!.click!()
      expect(shown).toHaveBeenCalledOnce()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(recover).toHaveBeenCalledOnce()
      expect(contents.send).not.toHaveBeenCalledWith(ipcEventChannels.onNavigate, 'topup')
      for (const send of held) send()
      expect(contents.send).toHaveBeenCalledWith(ipcEventChannels.onNavigate, 'topup')
      expect(hostNotifier()({ activity: 'spend', eventKey: 'spend:7:2', detail: { cents: 1234, multiple: 6 } })).toBe('requested')
      expect(notifications.created[1]).toMatchObject({ body: expect.stringContaining('$12.34') })
    } finally {
      detachRendererDelivery(holdUntilReady)
      dispose()
    }
  })
})

describe('1.0 platform service', () => {
  it('forwards nativeTheme changes without registering preload scripts or classic platform IPC, and cleans up on dispose', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-1.0-appearance-'))
    roots.push(root)
    fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({
      version: 2,
      workspace: root,
      theme: 'system',
    }))
    fs.writeFileSync(path.join(root, 'platform-settings.json'), JSON.stringify({
      version: 1,
      themePreference: 'system',
      highContrast: false,
    }))

    const app = Object.assign(new EventEmitter(), {
      getPath: vi.fn(() => root),
    })
    const nativeTheme = Object.assign(new EventEmitter(), {
      themeSource: 'system' as const,
      shouldUseDarkColors: false,
      shouldUseHighContrastColors: false,
    })
    const session = {
      registerPreloadScript: vi.fn(),
    }
    const send = vi.fn()
    const window = Object.assign(new EventEmitter(), {
      webContents: { getType: () => 'window', isDestroyed: () => false, session, send },
      getTitle: () => '星芒AI管理工具',
      isDestroyed: () => false,
      getParentWindow: () => null,
    })

    // appearance-change-bridge 按模块级 lastDelivered 去重；先推入相反快照，保证后续用例的首次 light 通知必达。
    appearanceBridge.notifyAppearanceChanged({ theme: 'dark', highContrast: true })

    const seen: appearanceBridge.PlatformAppearanceSnapshot[] = []
    const detachListener = appearanceBridge.attachAppearanceChangeListener((appearance) => {
      seen.push(appearance)
    })
    const onError = vi.fn()
    const notifications = notificationRuntimeFixture()
    const dispose = installPlatformSystemApi({
      app: app as unknown as App,
      nativeTheme: nativeTheme as unknown as NativeTheme,
      notificationRuntime: notifications.runtime,
      onError,
    })

    try {
      app.emit('browser-window-created', {}, window as unknown as BrowserWindow)
      await Promise.resolve()

      expect(session.registerPreloadScript).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      expect(seen).toEqual([{ theme: 'light', highContrast: false }])

      nativeTheme.shouldUseDarkColors = true
      nativeTheme.emit('updated')
      expect(seen).toEqual([
        { theme: 'light', highContrast: false },
        { theme: 'dark', highContrast: false },
      ])

      nativeTheme.shouldUseDarkColors = false
      nativeTheme.shouldUseHighContrastColors = true
      nativeTheme.emit('updated')
      expect(seen.at(-1)).toEqual({ theme: 'light', highContrast: true })

      const service = platformSystemService()
      await service?.setThemePreference('dark')
      expect(nativeTheme.themeSource).toBe('dark')
      expect(seen.at(-1)).toEqual({ theme: 'dark', highContrast: true })
      expect(hostNotifier()({ activity: 'balance', eventKey: 'low-1' })).toBe('requested')
      expect(notifications.created).toHaveLength(1)
      expect(send).not.toHaveBeenCalled()
      await service?.setThemePreference('system')

      dispose()
      expect(platformSystemService()).toBeNull()
      expect(hostNotifier()({ activity: 'balance', eventKey: 'low-2' })).toBe('unsupported')
      expect(nativeTheme.listenerCount('updated')).toBe(0)
      seen.splice(3)
      nativeTheme.shouldUseDarkColors = true
      nativeTheme.emit('updated')
      expect(seen).toHaveLength(3)
    } finally {
      detachListener()
      dispose()
    }
  })
})
