import path from 'node:path'
import type {
  App,
  BrowserWindow,
  IpcMain,
  NativeTheme,
  Session,
  WebContents,
} from 'electron'
import { AppSettingsStore } from '../app-settings'
import { ipcEventChannels, type RendererNavigationTarget } from '../ipc-contract'
import type { UiRequestedPage } from '../ui-bridge/contract'
import { isTrustedIpcSenderUrl, type ApplicationUrlPolicy } from '../security'
import { revealMainWindow } from '../window-recovery'
import { platformChannels } from './contract'
import { registerPlatformHandlers, type PlatformIpcLogger } from './ipc'
import { PlatformSettingsStore } from './settings-store'
import { PlatformSystemService } from './system-service'
import { attachPlatformSystemService, detachPlatformSystemService } from './system-service-bridge'
import {
  attachHostNotifier,
  detachHostNotifier,
  type HostNotifier,
} from './host-notification-bridge'
import { notifyPrivacyChanged } from './privacy-change-bridge'
import { notifyAppearanceChanged } from './appearance-change-bridge'
import { proxyBypassActive, proxySiteDirectActive } from './proxy-bypass-bridge'
import { captureNotificationAccount, deliverNotificationClick, requestUiPage } from './renderer-delivery-bridge'
import { trayAvailability } from './tray-availability-bridge'
import { createLinuxAutostart } from '../linux-autostart'
import {
  createPlatformNotifications,
  type PlatformNotificationRuntime,
  type PlatformNotificationTarget,
} from './notifications'

const notificationPages: Record<PlatformNotificationTarget, UiRequestedPage> = {
  home: 'home', chat: 'home', tasks: 'messages', topup: 'recharge',
  announcement: 'messages', usage: 'usage', health: 'help',
}

export interface InstallPlatformApiOptions {
  app: App
  nativeTheme: NativeTheme
  /**
   * 给经典界面的那一半：`xingmang-platform:*` 通道、platform/preload.js 和状态推送。1.0 界面不给，
   * 只在主进程里建系统设置和系统通知，由设置那个领域来用（system-service-bridge.ts）。
   */
  renderer?: { ipcMain: IpcMain; policy: () => ApplicationUrlPolicy }
  isMainWindow?: (window: BrowserWindow) => boolean
  platformPreloadPath?: string
  onError?: (error: unknown) => void
  notificationRuntime?: PlatformNotificationRuntime
  /** 缺省用 Electron 的 shell.openExternal；测试里换成假的，不真去开系统设置。 */
  openExternal?: (url: string) => Promise<void>
  log?: PlatformIpcLogger
}

function matchesMainWindow(
  window: BrowserWindow,
  isMainWindow?: (window: BrowserWindow) => boolean,
): boolean {
  const contents = window.webContents
  const matcher =
    isMainWindow ??
    ((candidate: BrowserWindow) =>
      candidate.getTitle() === '星芒AI管理工具' &&
      candidate.getParentWindow() === null)
  return contents.getType() === 'window' && matcher(window)
}

export function installPlatformSystemApi(
  options: InstallPlatformApiOptions,
): () => void {
  let owner: WebContents | null = null
  let mainWindow: BrowserWindow | null = null
  let service: PlatformSystemService | null = null
  let unsubscribe: (() => void) | null = null
  let notifications: ReturnType<typeof createPlatformNotifications> | null =
    null
  // main.ts 与这里互不 import，加速那两条通知靠这个转接口过来。
  const hostNotifier: HostNotifier = (request) => {
    if (!notifications) return 'unsupported'
    if ('terminal' in request)
      return notifications.notifyTerminal(request.terminal, request.eventKey)
    if ('activity' in request)
      return notifications.notify(
        request.activity,
        request.eventKey,
        request.detail,
      )
    return notifications.notifyHost(
      request.event,
      request.eventKey,
      request.onClick,
    )
  }
  const registrations = new Map<Session, string>()
  const extraPreload = path.resolve(
    options.platformPreloadPath ?? path.join(__dirname, 'preload.js'),
  )
  const { renderer } = options
  const isTrustedOwner = (contents: WebContents | null): contents is WebContents => (
    renderer !== undefined && contents !== null && !contents.isDestroyed() &&
    isTrustedIpcSenderUrl(contents.getURL(), renderer.policy())
  )
  const unregisterHandlers = renderer && registerPlatformHandlers({
    ipcMain: renderer.ipcMain,
    owner: () => owner,
    policy: renderer.policy,
    service: () => {
      if (!service) throw new Error('系统设置尚未准备好。')
      return service
    },
    log: options.log,
  })

  let disposed = false
  const onWindowCreated = (_event: Electron.Event, window: BrowserWindow) => {
    // macOS applies the constructor's title only after this event has been
    // emitted (Windows and Linux read it while building the native window), so
    // the title check waits for the constructor to return. A microtask still
    // runs before any page has loaded, so no page can have retitled the window.
    queueMicrotask(() => {
      if (!disposed && !window.isDestroyed()) captureMainWindow(window)
    })
  }

  const captureMainWindow = (window: BrowserWindow) => {
    const contents = window.webContents
    if (owner && !owner.isDestroyed()) return
    if (!matchesMainWindow(window, options.isMainWindow)) return
    owner = contents
    mainWindow = window
    try {
      if (renderer && !registrations.has(contents.session))
        registrations.set(
          contents.session,
          contents.session.registerPreloadScript({
            type: 'frame',
            filePath: extraPreload,
          }),
        )
      if (!service) {
        const existing = new AppSettingsStore(
          path.join(options.app.getPath('userData'), 'settings.json'),
        )
        const store = new PlatformSettingsStore(
          path.join(options.app.getPath('userData'), 'platform-settings.json'),
          existing.read().theme,
        )
        const notificationRuntime = options.notificationRuntime ?? {
          supported: () =>
            (
              require('electron')
                .Notification as typeof import('electron').Notification
            ).isSupported(),
          create: (configuration) =>
            new (
              require('electron')
                .Notification as typeof import('electron').Notification
            )(configuration),
        }
        notifications = createPlatformNotifications(
          {
            readEnabled: () => existing.read().desktopNotifications !== false,
            captureAccount: captureNotificationAccount,
            readPreferences: () => ({
              install: true,
              balance: true,
              task: true,
              cliUpdate: true,
              announcement: true,
              spend: true,
              acceleration: true,
              cliTrouble: true,
              cliTurn: true,
              ...store.read().notifications,
            }),
            focusMainWindow: () => {
              if (mainWindow) revealMainWindow(mainWindow)
            },
            // 主进程只能认主窗口的页面：窗口被换成别处的地址时不发，同状态推送的口径。
            // 界面缩在托盘里被关掉的，先存着，重新加载好了再发（renderer-delivery-bridge.ts）；
            // 地址到发的那一刻再看。
            openTools: renderer ? undefined : () => requestUiPage('agents'),
            openPage: (target, isCurrent) => {
              if (!renderer) return requestUiPage(notificationPages[target], isCurrent)
              const page: RendererNavigationTarget = target
              deliverNotificationClick(() => {
                if (isTrustedOwner(owner)) owner.send(ipcEventChannels.onNavigate, page)
              }, isCurrent)
            },
            onError: (error) => options.onError?.(error),
          },
          notificationRuntime,
        )
        attachHostNotifier(hostNotifier)
        service = new PlatformSystemService({
          app: options.app,
          nativeTheme: options.nativeTheme,
          store,
          platform: process.platform,
          packaged: options.app.isPackaged,
          executablePath: process.execPath,
          ...(process.platform !== 'win32' && process.platform !== 'darwin'
            ? {
                linuxAutostart: createLinuxAutostart({
                  env: process.env,
                  executablePath: process.execPath,
                }),
              }
            : {}),
          trayAvailable: trayAvailability,
          relaySiteId: () => existing.read().relaySiteId,
          proxyBypassed: proxyBypassActive,
          proxySiteDirect: proxySiteDirectActive,
          resolveProxy: (url) => {
            if (!owner || owner.isDestroyed()) throw new Error('主窗口已关闭。')
            return owner.session.resolveProxy(url)
          },
          onError: options.onError,
          onPrivacyChanged: notifyPrivacyChanged,
          notify: (kind, key, detail) =>
            notifications?.notify(kind, key, detail) ?? 'unsupported',
          // 只会拿到 notificationSettingsTarget 写死的系统设置页地址，同 main.ts 打开网络设置那一条。
          openExternal:
            options.openExternal ??
            ((url) =>
              (
                require('electron').shell as typeof import('electron').shell
              ).openExternal(url)),
        })
        // 首次同步标题栏和画布只需要外观，不必再读设置或查询系统登录项。
        const initial = service.initialAppearance
        notifyAppearanceChanged({
          theme: initial.theme,
          highContrast: initial.highContrast,
        })
        unsubscribe = service.subscribe((state) => {
          notifyAppearanceChanged({
            theme: state.appearance.theme,
            highContrast: state.appearance.highContrast,
          })
          if (isTrustedOwner(owner)) owner.send(platformChannels.stateChanged, state)
        })
        attachPlatformSystemService(service)
      }
      window.once('closed', () => {
        if (owner === contents) {
          owner = null
          mainWindow = null
        }
      })
    } catch (error) {
      options.onError?.(error)
    }
  }
  options.app.on('browser-window-created', onWindowCreated)
  const dispose = () => {
    disposed = true
    options.app.removeListener('browser-window-created', onWindowCreated)
    options.app.removeListener('will-quit', dispose)
    unregisterHandlers?.()
    unsubscribe?.()
    if (service) detachPlatformSystemService(service)
    service?.dispose()
    detachHostNotifier(hostNotifier)
    notifications?.dispose()
    for (const [session, id] of registrations) {
      try {
        session.unregisterPreloadScript(id)
      } catch (error) {
        options.onError?.(error)
      }
    }
    registrations.clear()
    owner = null
    mainWindow = null
  }
  options.app.once('will-quit', dispose)
  return dispose
}
