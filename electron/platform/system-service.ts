import type { App } from 'electron'
import type { LinuxAutostart } from '../linux-autostart'
import { loginLaunchArgument } from '../login-launch'
import { resolveRelaySite } from '../relay-sites'
import type {
  PlatformActivityKind,
  PlatformActivityDetail,
  PlatformNotificationKind,
  PlatformNotificationResult,
  PlatformPreferences,
  PlatformPrivacyPreference,
  PlatformProxyStatus,
  PlatformSystemState,
  PlatformThemePreference,
} from './contract'
import type { PlatformPreferenceStore } from './settings-store'

export interface PlatformSystemDependencies {
  app: Pick<App, 'getLoginItemSettings' | 'setLoginItemSettings'>
  nativeTheme: {
    themeSource: PlatformThemePreference
    readonly shouldUseDarkColors: boolean
    readonly shouldUseHighContrastColors: boolean
    on(event: 'updated', listener: () => void): unknown
    removeListener(event: 'updated', listener: () => void): unknown
  }
  store: PlatformPreferenceStore
  platform: string
  packaged: boolean
  executablePath: string
  resolveProxy(url: string): Promise<string>
  /** Linux 的开机启动（~/.config/autostart 里那份文件）；Electron 在 Linux 上没有登录项。 */
  linuxAutostart?: LinuxAutostart
  /** 托盘建没建出来；null = 还不知道。只影响 Linux 那句说明。 */
  trayAvailable?: () => boolean | null
  relaySiteId?: () => string | undefined
  /** 现在是否因为系统代理连不上而改成了直连；代理又连得上以后会改回去（见 electron/proxy-bypass.ts）。 */
  proxyBypassed?: () => boolean
  /** 代理开着、只是不转发星芒时，账号和 AI 对话是不是已经改走直连（应用窗口照旧跟着代理）。 */
  proxySiteDirect?: () => boolean
  onError?: (error: unknown) => void
  /** 隐私开关存好以后告诉主进程那一侧：匿名使用统计关掉时要当场删掉本机攒的计数（privacy-change-bridge.ts）。 */
  onPrivacyChanged?: (kind: PlatformPrivacyPreference, enabled: boolean) => void
  notify?: (
    kind: PlatformActivityKind | 'test',
    eventKey: string,
    detail?: PlatformActivityDetail,
  ) => PlatformNotificationResult
  /** 交给系统打开一个固定地址（shell.openExternal）；缺省时「打开系统通知设置」一律回 false。 */
  openExternal?: (url: string) => Promise<void>
}

const startupTrayEnabledNote =
  '开机后在托盘中待命，不弹出窗口；开机后数分钟内不进行检测和更新，以免占用系统资源。需要时请点击托盘图标。'
const startupTrayDisabledNote =
  '开启后，开机时将在托盘中待命，不弹出窗口，开机后数分钟内也不会占用系统资源。'
// Mac 上没有「托盘」这个说法，星芒的图标在屏幕顶部的菜单栏里（深查 TR-5、决定单 D30）。
const startupMenuBarEnabledNote =
  '开机后在菜单栏中待命，不弹出窗口；开机后数分钟内不进行检测和更新，以免占用系统资源。需要时请点击屏幕顶部的星芒图标。'
const startupMenuBarDisabledNote =
  '开启后，开机时将在菜单栏中待命，不弹出窗口，开机后数分钟内也不会占用系统资源。'

/**
 * 设置页「发测试通知」那颗「打开系统通知设置」要打开的系统页（决定单 D68、深查 NT-6）。地址写死在
 * 主进程，渲染层只说「要打开」（I12）。系统里把星芒的通知关了，Electron 多半不报错（Mac 上一般静默），
 * 客户得自己去这一页看星芒有没有被关掉。Linux 各家桌面的设置程序不一样，没有统一能打开的那一页。
 */
export function notificationSettingsTarget(platform: string): string | null {
  if (platform === 'win32') return 'ms-settings:notifications'
  if (platform === 'darwin')
    return 'x-apple.systempreferences:com.apple.Notifications-Settings.extension'
  return null
}

const proxyScopeNote =
  '这里只查看应用窗口如何连接。账号、AI 请求和工具安装继续使用各自原有的连接方式；此处不会更改电脑或工具的网络设置。'

export function summarizeSessionProxy(
  value: string,
): Pick<PlatformProxyStatus, 'route' | 'summary'> {
  const firstRoute = value.slice(0, 2048).split(';', 1)[0].trim()
  if (firstRoute.toUpperCase() === 'DIRECT')
    return { route: 'direct', summary: '应用窗口当前直接连接' }
  if (/^(?:PROXY|HTTPS?|SOCKS[45]?)\s+[^\s;@]+(?::\d+)?$/i.test(firstRoute))
    return { route: 'proxy', summary: '应用窗口当前通过转发连接' }
  return { route: 'unknown', summary: '暂时无法确认应用窗口的连接路径' }
}

/**
 * 直连是星芒替用户绕开坏代理的结果时写明原因，否则用户会以为自己的代理没生效。
 * 代理开着、只是不转发星芒时，应用窗口照旧跟着代理，账号和 AI 对话却已经改了直连，
 * 也写明，免得用户以为要去关代理（已知30）。
 */
export function describeSessionProxy(
  value: string,
  bypassed: boolean,
  siteDirect = false,
): Pick<PlatformProxyStatus, 'route' | 'summary'> {
  const status = summarizeSessionProxy(value)
  if (bypassed && status.route === 'direct')
    return { route: 'direct', summary: '应用窗口当前直接连接（本机代理无法连接，本次已自动绕过）' }
  if (siteDirect && status.route === 'proxy')
    return { route: 'proxy', summary: '应用窗口当前通过转发连接（账号和 AI 对话已自动切换为直接连接）' }
  return status
}

// Windows 的开机项按「程序路径 + 参数」整条比对。0.2.9 之前登记的是不带参数的
// 那一条，查询时要把它也认下来，否则老用户会看到开关是关着的、开机却照样启动。
const legacyWindowsLoginArgs: string[] = []

function windowsLoginItem(executablePath: string) {
  return { path: executablePath, args: [loginLaunchArgument] }
}

// 老版本登记的开机项开机时不带参数，程序分不出是系统拉起的，还会照旧弹窗。
// 同名覆盖写成带参数的那一条；关掉开机启动时 Windows 按名字删，两种写法都能删干净。
// 必须在 setAppUserModelId 之后调用：开机项的名字默认取它，名字不同会留下两条。
export function migrateLegacyWindowsLoginItem(
  dependencies: Pick<
    PlatformSystemDependencies,
    'app' | 'platform' | 'packaged' | 'executablePath'
  >,
): boolean {
  const { app, platform, packaged, executablePath } = dependencies
  if (platform !== 'win32' || !packaged) return false
  const current = windowsLoginItem(executablePath)
  if (app.getLoginItemSettings(current).openAtLogin) return false
  const legacy = app.getLoginItemSettings({
    path: executablePath,
    args: legacyWindowsLoginArgs,
  })
  if (!legacy.openAtLogin) return false
  // 用户在任务管理器里把它禁用过的，迁移后仍然是禁用；不能借迁移替他重新打开。
  app.setLoginItemSettings({
    openAtLogin: true,
    ...current,
    enabled: legacy.executableWillLaunchAtLogin,
  })
  return app.getLoginItemSettings(current).openAtLogin
}

// 卸载时调用。程序文件删掉后，Run 键里那一条每次开机都指着一个不存在的 exe，
// 系统也不会替我们清。和关掉开关走同一个写法：Windows 按名字删，带参数的与
// 0.2.9 之前不带参数的同名，一次删干净。同样必须先 setAppUserModelId。
// 返回删完后两种写法是否都查不到了。
export function removeWindowsLoginItem(
  dependencies: Pick<PlatformSystemDependencies, 'app' | 'executablePath'>,
): boolean {
  const { app, executablePath } = dependencies
  app.setLoginItemSettings({
    openAtLogin: false,
    ...windowsLoginItem(executablePath),
  })
  return (
    !app.getLoginItemSettings(windowsLoginItem(executablePath)).openAtLogin &&
    !app.getLoginItemSettings({
      path: executablePath,
      args: legacyWindowsLoginArgs,
    }).openAtLogin
  )
}

export function resolvePlatformAppearance(
  preferences: Pick<PlatformPreferences, 'themePreference' | 'highContrast'>,
  nativeTheme: Pick<
    PlatformSystemDependencies['nativeTheme'],
    'shouldUseDarkColors' | 'shouldUseHighContrastColors'
  >,
): PlatformSystemState['appearance'] {
  const theme =
    preferences.themePreference === 'system'
      ? nativeTheme.shouldUseDarkColors
        ? 'dark'
        : 'light'
      : preferences.themePreference
  const systemHighContrast = nativeTheme.shouldUseHighContrastColors
  return {
    theme,
    highContrast: preferences.highContrast || systemHighContrast,
    systemHighContrast,
  }
}

export class PlatformSystemService {
  // 仅供首次绘制。之后的状态查询和通知仍然读取最新偏好和系统外观。
  readonly initialAppearance: Readonly<PlatformSystemState['appearance']>
  private readonly listeners = new Set<(state: PlatformSystemState) => void>()
  private queue: Promise<unknown> = Promise.resolve()
  private readonly onThemeUpdate = () => {
    try {
      this.emit()
    } catch (error) {
      this.dependencies.onError?.(error)
    }
  }
  constructor(private readonly dependencies: PlatformSystemDependencies) {
    const preferences = dependencies.store.read()
    dependencies.nativeTheme.themeSource = preferences.themePreference
    this.initialAppearance = this.resolveAppearance(preferences)
    dependencies.nativeTheme.on('updated', this.onThemeUpdate)
  }

  dispose() {
    this.dependencies.nativeTheme.removeListener('updated', this.onThemeUpdate)
    this.listeners.clear()
  }
  subscribe(listener: (state: PlatformSystemState) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private startup(): PlatformSystemState['startup'] {
    const { app, platform, packaged, executablePath, linuxAutostart } = this.dependencies
    if (packaged && linuxAutostart && platform !== 'win32' && platform !== 'darwin')
      return this.linuxStartup(linuxAutostart)
    if ((platform !== 'win32' && platform !== 'darwin') || !packaged)
      return {
        supported: false,
        requested: false,
        enabled: false,
        approvalRequired: false,
        note: !packaged
          ? '开发模式不设置开机自动启动。'
          : '当前系统暂不支持设置开机自动启动。',
      }
    const state = app.getLoginItemSettings(
      platform === 'win32' ? windowsLoginItem(executablePath) : undefined,
    )
    const requested =
      state.openAtLogin ||
      (platform === 'win32' &&
        app.getLoginItemSettings({
          path: executablePath,
          args: legacyWindowsLoginArgs,
        }).openAtLogin)
    const approvalRequired =
      platform === 'darwin' && state.status === 'requires-approval'
    const enabled =
      requested &&
      !approvalRequired &&
      (platform !== 'win32' || state.executableWillLaunchAtLogin)
    return {
      supported: true,
      requested,
      enabled,
      approvalRequired,
      note: approvalRequired
        ? '请在系统设置中允许星芒自动启动。'
        : requested && !enabled
          ? '启动项已登记，但系统尚未允许自动运行。'
          : enabled
            ? platform === 'darwin' ? startupMenuBarEnabledNote : startupTrayEnabledNote
            : platform === 'darwin' ? startupMenuBarDisabledNote : startupTrayDisabledNote,
    }
  }

  // Linux 的任务栏不一定有托盘（linux-tray-host.ts）。没有时开机直接弹窗口
  // （shouldRevealInitialWindow），说明就不能再说「在托盘里待命」。
  private linuxStartup(autostart: LinuxAutostart): PlatformSystemState['startup'] {
    let state = { requested: false, enabled: false }
    try {
      state = autostart.inspect()
    } catch (error) {
      this.dependencies.onError?.(error)
    }
    const tray = this.dependencies.trayAvailable?.() ?? true
    return {
      supported: true,
      requested: state.requested,
      enabled: state.enabled,
      approvalRequired: false,
      note: state.requested && !state.enabled
        ? '开机启动项仍存在，但当前不会生效，可能已在系统设置中被关闭。请将此开关关闭后重新开启。'
        : state.enabled
          ? tray ? startupTrayEnabledNote : '开机后自动打开星芒窗口；开机后数分钟内不进行检测和更新，以免占用系统资源。'
          : tray ? startupTrayDisabledNote : '开启后，开机时将自动打开星芒窗口，开机后数分钟内也不会占用系统资源。',
    }
  }

  private resolveAppearance(preferences: PlatformPreferences): PlatformSystemState['appearance'] {
    return resolvePlatformAppearance(preferences, this.dependencies.nativeTheme)
  }

  getState(): PlatformSystemState {
    const preferences = this.dependencies.store.read()
    return {
      preferences,
      appearance: this.resolveAppearance(preferences),
      startup: this.startup(),
    }
  }

  private emit() {
    const state = this.getState()
    for (const listener of this.listeners) {
      try {
        listener(state)
      } catch (error) {
        this.dependencies.onError?.(error)
      }
    }
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const task = this.queue.catch(() => undefined).then(work)
    this.queue = task
    return task
  }

  /** 导入已经整份提交。照最后存下的主题刷新，不再把刚才的选择写第二遍。 */
  refreshAfterTransfer() {
    return this.serial(async () => {
      this.dependencies.nativeTheme.themeSource = this.dependencies.store.read().themePreference
      this.emit()
    })
  }

  setThemePreference(themePreference: PlatformThemePreference) {
    return this.serial(async () => {
      const before = this.dependencies.store.read()
      await this.dependencies.store.update({ themePreference })
      try {
        this.dependencies.nativeTheme.themeSource = themePreference
      } catch (error) {
        await this.dependencies.store.update({
          themePreference: before.themePreference,
        })
        throw error
      }
      this.emit()
      return this.getState()
    })
  }

  setHighContrast(highContrast: boolean) {
    return this.serial(async () => {
      await this.dependencies.store.update({ highContrast })
      this.emit()
      return this.getState()
    })
  }

  setStartup(enabled: boolean) {
    return this.serial(async () => {
      if (!this.startup().supported)
        throw new Error('当前运行环境不能设置开机自动启动。')
      const { app, platform, executablePath, linuxAutostart } = this.dependencies
      if (linuxAutostart && platform !== 'win32' && platform !== 'darwin')
        await linuxAutostart.set(enabled)
      else
        app.setLoginItemSettings({
          openAtLogin: enabled,
          ...(platform === 'win32' ? windowsLoginItem(executablePath) : {}),
        })
      const state = this.getState()
      // Windows 上写开机项常被 360、火绒这类安全软件拦下，客户该去它弹的提示里放行，不是去翻系统设置
      // （深查 AV-09 第 1 条、决定单 D26）。
      if (state.startup.requested !== enabled)
        throw new Error(platform === 'win32'
          ? '系统未保存开机启动设置。如已安装 360、火绒等安全软件，请在其弹出的提示中点击「允许」，然后重新开启此开关。'
          : '系统未保存开机启动设置，请在系统设置中检查。')
      this.emit()
      return state
    })
  }
  setNotificationPreference(kind: PlatformNotificationKind, enabled: boolean) {
    return this.serial(async () => {
      const current = this.dependencies.store.read()
      await this.dependencies.store.update({
        notifications: {
          install: true,
          balance: true,
          task: true,
          cliUpdate: true,
          announcement: true,
          spend: true,
          acceleration: true,
          cliTrouble: true,
          cliTurn: true,
          ...current.notifications,
          [kind]: enabled,
        },
      })
      this.emit()
      return this.getState()
    })
  }
  setPrivacyPreference(kind: PlatformPrivacyPreference, enabled: boolean) {
    return this.serial(async () => {
      const current = this.dependencies.store.read()
      const privacy = { anonymousUsage: true, ...current.privacy }
      privacy[kind] = enabled
      await this.dependencies.store.update({ privacy })
      // 开关已经存下了：那一侧出错只记下来，不把这次保存算成失败。
      try {
        this.dependencies.onPrivacyChanged?.(kind, enabled)
      } catch (error) {
        this.dependencies.onError?.(error)
      }
      this.emit()
      return this.getState()
    })
  }
  testNotification() {
    return this.dependencies.notify?.('test', 'test') ?? 'unsupported'
  }
  async openNotificationSettings(): Promise<boolean> {
    const target = notificationSettingsTarget(this.dependencies.platform)
    const openExternal = this.dependencies.openExternal
    if (!target || !openExternal) return false
    await openExternal(target)
    return true
  }
  notifyActivity(
    kind: PlatformActivityKind,
    eventKey: string,
    detail?: PlatformActivityDetail,
  ) {
    return this.dependencies.notify?.(kind, eventKey, detail) ?? 'unsupported'
  }

  async getProxyStatus(): Promise<PlatformProxyStatus> {
    const site = resolveRelaySite(this.dependencies.relaySiteId?.())
    const targetOrigin = new URL(site.accountBaseUrl ?? site.websiteUrl).origin
    return {
      readOnly: true,
      scope: 'electron-session',
      targetOrigin,
      ...describeSessionProxy(
        await this.dependencies.resolveProxy(targetOrigin),
        this.dependencies.proxyBypassed?.() ?? false,
        this.dependencies.proxySiteDirect?.() ?? false,
      ),
      note: proxyScopeNote,
    }
  }
}
