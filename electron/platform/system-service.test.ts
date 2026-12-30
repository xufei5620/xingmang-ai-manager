import { describe, expect, it, vi } from 'vitest'
import type { App } from 'electron'
import type { PlatformPreferences } from './contract'
import { loginLaunchArgument } from '../login-launch'
import {
  migrateLegacyWindowsLoginItem,
  notificationSettingsTarget,
  PlatformSystemService,
  describeSessionProxy,
  removeWindowsLoginItem,
  summarizeSessionProxy,
  type PlatformSystemDependencies,
} from './system-service'

function setup(platform = 'win32', packaged = true) {
  let preferences: PlatformPreferences = {
    version: 1,
    themePreference: 'light',
    highContrast: false,
  }
  let login: ReturnType<App['getLoginItemSettings']> = {
    openAtLogin: false,
    wasOpenedAtLogin: false,
    status: 'not-registered',
    executableWillLaunchAtLogin: false,
    launchItems: [],
  }
  // Windows 按「路径 + 参数」整条比对开机项；null 表示没登记。
  let registeredArgs: string[] | null = null
  let registeredEnabled = true
  function sameArgs(left: readonly string[] | undefined, right: readonly string[]) {
    const actual = left ?? []
    return actual.length === right.length && actual.every((value, index) => value === right[index])
  }
  let themeListener: () => void = () => undefined
  const nativeTheme = {
    themeSource: 'light' as PlatformPreferences['themePreference'],
    shouldUseDarkColors: false,
    shouldUseHighContrastColors: false,
    on: vi.fn((_event: 'updated', listener: () => void) => {
      themeListener = listener
    }),
    removeListener: vi.fn(),
  }
  const store = {
    read: () => ({ ...preferences }),
    update: vi.fn(async (patch: Partial<PlatformPreferences>) => {
      preferences = { ...preferences, ...patch }
      return { ...preferences }
    }),
  }
  const app = {
    getLoginItemSettings: vi.fn(
      (options?: Parameters<App['getLoginItemSettings']>[0]) => {
        if (platform !== 'win32' || registeredArgs === null) return { ...login }
        const registered = registeredArgs
        return {
          ...login,
          openAtLogin: sameArgs(options?.args, registered),
          executableWillLaunchAtLogin: registeredEnabled,
        }
      },
    ),
    setLoginItemSettings: vi.fn(
      (value: Parameters<App['setLoginItemSettings']>[0]) => {
        registeredArgs = value.openAtLogin === true ? [...(value.args ?? [])] : null
        registeredEnabled = value.openAtLogin === true && value.enabled !== false
        login = {
          ...login,
          openAtLogin: value.openAtLogin === true,
          executableWillLaunchAtLogin: registeredEnabled,
        }
      },
    ),
  }
  const dependencies: PlatformSystemDependencies = {
    app,
    nativeTheme,
    store,
    platform,
    packaged,
    executablePath: 'C:/Test App/xingmang.exe',
    resolveProxy: vi.fn(async () => 'PROXY localhost:7890; DIRECT'),
  }
  const service = new PlatformSystemService(dependencies)
  return {
    service,
    dependencies,
    app,
    store,
    nativeTheme,
    themeUpdated: () => themeListener(),
    setLogin: (patch: Partial<typeof login>) => {
      login = { ...login, ...patch }
    },
    registerWindowsLoginItem: (args: string[], enabled = true) => {
      registeredArgs = args
      registeredEnabled = enabled
    },
    registeredWindowsLoginArgs: () => registeredArgs,
  }
}

describe('platform system preferences', () => {
  it('refreshes an imported theme without persisting a stale second write', async () => {
    const state = setup()
    const changed = vi.fn()
    state.service.subscribe(changed)
    await state.store.update({ themePreference: 'dark' })
    await state.service.refreshAfterTransfer()
    expect(state.nativeTheme.themeSource).toBe('dark')
    expect(state.store.update).toHaveBeenCalledTimes(1)
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ preferences: expect.objectContaining({ themePreference: 'dark' }) }))
  })

  it('follows native theme updates without rewriting unrelated preferences', async () => {
    const state = setup()
    const changed = vi.fn()
    state.service.subscribe(changed)
    await state.service.setThemePreference('system')
    state.nativeTheme.shouldUseDarkColors = true
    state.themeUpdated()
    expect(state.nativeTheme.themeSource).toBe('system')
    expect(changed).toHaveBeenLastCalledWith(
      expect.objectContaining({
        appearance: {
          theme: 'dark',
          highContrast: false,
          systemHighContrast: false,
        },
      }),
    )
    expect(state.store.update).toHaveBeenCalledTimes(1)
    await state.service.setHighContrast(true)
    expect(state.service.getState().appearance.highContrast).toBe(true)
    state.service.dispose()
    expect(state.nativeTheme.removeListener).toHaveBeenCalledOnce()
  })
  it('does not change the active theme when storage refuses the update', async () => {
    const state = setup()
    state.store.update.mockRejectedValueOnce(new Error('test disk failure'))
    await expect(state.service.setThemePreference('dark')).rejects.toThrow(
      'disk failure',
    )
    expect(state.nativeTheme.themeSource).toBe('light')
    expect(state.service.getState().preferences.themePreference).toBe('light')
    await expect(state.service.setHighContrast(true)).resolves.toMatchObject({
      preferences: { highContrast: true },
    })
  })
  it('sets only this packaged executable as a login item and verifies the OS result', async () => {
    const state = setup()
    await expect(state.service.setStartup(true)).resolves.toMatchObject({
      startup: { requested: true, enabled: true },
    })
    expect(state.app.setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: true,
      path: 'C:/Test App/xingmang.exe',
      args: [loginLaunchArgument],
    })
    expect(state.service.getState().startup.note).toContain('托盘')
    expect(state.store.update).not.toHaveBeenCalled()
    state.app.setLoginItemSettings.mockImplementationOnce(() => undefined)
    await expect(state.service.setStartup(false)).rejects.toThrow(
      '系统未保存',
    )
  })
  // 决定单 D26：Windows 上写开机项多半是被 360、火绒拦了，叫客户去它的提示里放行；别的系统照旧。
  it('points a Windows login item the OS did not keep at the security software prompt', async () => {
    const windows = setup()
    windows.app.setLoginItemSettings.mockImplementationOnce(() => undefined)
    await expect(windows.service.setStartup(true)).rejects.toThrow(
      '系统未保存开机启动设置。如已安装 360、火绒等安全软件，请在其弹出的提示中点击「允许」，然后重新开启此开关。',
    )
    const mac = setup('darwin')
    mac.app.setLoginItemSettings.mockImplementationOnce(() => undefined)
    await expect(mac.service.setStartup(true)).rejects.toThrow(
      '系统未保存开机启动设置，请在系统设置中检查。',
    )
  })
  // 决定单 D30：Mac 上没有「托盘」，同一个图标在屏幕顶部的菜单栏里。
  it('describes login starts in the menu bar on macOS', async () => {
    const state = setup('darwin')
    expect(state.service.getState().startup.note).toBe('开启后，开机时将在菜单栏中待命，不弹出窗口，开机后数分钟内也不会占用系统资源。')
    await state.service.setStartup(true)
    expect(state.service.getState().startup.note).toBe('开机后在菜单栏中待命，不弹出窗口；开机后数分钟内不进行检测和更新，以免占用系统资源。需要时请点击屏幕顶部的星芒图标。')
    expect(state.service.getState().startup.note).not.toContain('托盘')
  })
  it('still reports a login item registered by an older version without the login argument', async () => {
    const state = setup()
    state.registerWindowsLoginItem([])
    expect(state.service.getState().startup).toMatchObject({
      requested: true,
      enabled: true,
    })
    await expect(state.service.setStartup(false)).resolves.toMatchObject({
      startup: { requested: false, enabled: false },
    })
    expect(state.registeredWindowsLoginArgs()).toBeNull()
  })
  it('rewrites an older Windows login item so login starts stay in the tray', () => {
    const state = setup()
    state.registerWindowsLoginItem([])
    expect(migrateLegacyWindowsLoginItem(state.dependencies)).toBe(true)
    expect(state.app.setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: true,
      path: 'C:/Test App/xingmang.exe',
      args: [loginLaunchArgument],
      enabled: true,
    })
    expect(state.registeredWindowsLoginArgs()).toEqual([loginLaunchArgument])
    state.app.setLoginItemSettings.mockClear()
    expect(migrateLegacyWindowsLoginItem(state.dependencies)).toBe(false)
    expect(state.app.setLoginItemSettings).not.toHaveBeenCalled()
  })
  it('keeps a login item the user disabled in Task Manager disabled while migrating it', () => {
    const state = setup()
    state.registerWindowsLoginItem([], false)
    expect(migrateLegacyWindowsLoginItem(state.dependencies)).toBe(true)
    expect(state.app.setLoginItemSettings).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false }),
    )
    expect(state.service.getState().startup).toMatchObject({
      requested: true,
      enabled: false,
    })
  })
  it('removes both the current and the pre-0.2.9 Windows login item on uninstall', () => {
    for (const args of [[loginLaunchArgument], []]) {
      const state = setup()
      state.registerWindowsLoginItem(args)
      expect(removeWindowsLoginItem(state.dependencies)).toBe(true)
      expect(state.app.setLoginItemSettings).toHaveBeenCalledWith({
        openAtLogin: false,
        path: 'C:/Test App/xingmang.exe',
        args: [loginLaunchArgument],
      })
      expect(state.registeredWindowsLoginArgs()).toBeNull()
    }
  })
  it('reports a Windows login item that is still registered after removal', () => {
    const state = setup()
    state.registerWindowsLoginItem([loginLaunchArgument])
    state.app.setLoginItemSettings.mockImplementation(() => undefined)
    expect(removeWindowsLoginItem(state.dependencies)).toBe(false)
  })
  it('does not touch login items that were never registered or outside packaged Windows', () => {
    for (const state of [setup(), setup('win32', false), setup('darwin')]) {
      expect(migrateLegacyWindowsLoginItem(state.dependencies)).toBe(false)
      expect(state.app.setLoginItemSettings).not.toHaveBeenCalled()
    }
  })
  it('keeps macOS approval requirements distinct from enabled startup', async () => {
    const state = setup('darwin')
    state.setLogin({ status: 'requires-approval' })
    await expect(state.service.setStartup(true)).resolves.toMatchObject({
      startup: { requested: true, enabled: false, approvalRequired: true },
    })
    expect(state.app.setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: true,
    })
  })
  it('does not read or mutate native login entries in development or unsupported systems', async () => {
    for (const state of [setup('win32', false), setup('linux')]) {
      expect(state.service.getState().startup.supported).toBe(false)
      await expect(state.service.setStartup(true)).rejects.toThrow('不能设置')
      expect(state.app.getLoginItemSettings).not.toHaveBeenCalled()
      expect(state.app.setLoginItemSettings).not.toHaveBeenCalled()
    }
  })
  it('turns Linux autostart on and off through the XDG launcher, never through Electron login items', async () => {
    const state = setup('linux')
    let file = { requested: false, enabled: false }
    const linuxAutostart = {
      inspect: vi.fn(() => ({ ...file })),
      set: vi.fn(async (enabled: boolean) => { file = { requested: enabled, enabled } }),
    }
    let tray: boolean | null = true
    const service = new PlatformSystemService({ ...state.dependencies, linuxAutostart, trayAvailable: () => tray })

    expect(service.getState().startup).toEqual({
      supported: true, requested: false, enabled: false, approvalRequired: false,
      note: '开启后，开机时将在托盘中待命，不弹出窗口，开机后数分钟内也不会占用系统资源。',
    })
    await expect(service.setStartup(true)).resolves.toMatchObject({ startup: { requested: true, enabled: true } })
    expect(linuxAutostart.set).toHaveBeenLastCalledWith(true)
    expect(service.getState().startup.note).toBe('开机后在托盘中待命，不弹出窗口；开机后数分钟内不进行检测和更新，以免占用系统资源。需要时请点击托盘图标。')
    await expect(service.setStartup(false)).resolves.toMatchObject({ startup: { requested: false, enabled: false } })
    expect(linuxAutostart.set).toHaveBeenLastCalledWith(false)
    expect(state.app.getLoginItemSettings).not.toHaveBeenCalled()
    expect(state.app.setLoginItemSettings).not.toHaveBeenCalled()

    // 任务栏上没地方放托盘时开机直接弹窗口，说明不能再说「在托盘里待命」。
    tray = false
    expect(service.getState().startup.note).toBe('开启后，开机时将自动打开星芒窗口，开机后数分钟内也不会占用系统资源。')
    file = { requested: true, enabled: true }
    expect(service.getState().startup.note).toBe('开机后自动打开星芒窗口；开机后数分钟内不进行检测和更新，以免占用系统资源。')
    tray = null
    expect(service.getState().startup.note).toContain('托盘')
  })
  it('says how to fix a Linux launcher the desktop switched off', () => {
    const state = setup('linux')
    const service = new PlatformSystemService({ ...state.dependencies, linuxAutostart: { inspect: () => ({ requested: true, enabled: false }), set: vi.fn() } })
    expect(service.getState().startup).toMatchObject({ supported: true, requested: true, enabled: false, note: expect.stringContaining('关闭后重新开启') })
  })
  it('reports a Linux launcher it cannot read as off and keeps going', () => {
    const state = setup('linux')
    const onError = vi.fn()
    const service = new PlatformSystemService({ ...state.dependencies, onError, linuxAutostart: { inspect: () => { throw new Error('boom') }, set: vi.fn() } })
    expect(service.getState().startup).toMatchObject({ supported: true, requested: false, enabled: false })
    expect(onError).toHaveBeenCalled()
  })
  it('keeps Linux autostart off in development and ignores the Linux launcher on Windows and macOS', async () => {
    const linuxAutostart = { inspect: vi.fn(() => ({ requested: true, enabled: true })), set: vi.fn(async () => undefined) }
    const development = setup('linux', false)
    const devService = new PlatformSystemService({ ...development.dependencies, linuxAutostart })
    expect(devService.getState().startup).toMatchObject({ supported: false, note: '开发模式不设置开机自动启动。' })
    await expect(devService.setStartup(true)).rejects.toThrow('不能设置')
    for (const [platform, note] of [
      ['win32', '开启后，开机时将在托盘中待命，不弹出窗口，开机后数分钟内也不会占用系统资源。'],
      ['darwin', '开启后，开机时将在菜单栏中待命，不弹出窗口，开机后数分钟内也不会占用系统资源。'],
    ] as const) {
      const state = setup(platform)
      const service = new PlatformSystemService({ ...state.dependencies, linuxAutostart, trayAvailable: () => false })
      expect(service.getState().startup.note).toBe(note)
      await service.setStartup(true)
      expect(state.app.setLoginItemSettings).toHaveBeenCalled()
    }
    expect(linuxAutostart.inspect).not.toHaveBeenCalled()
    expect(linuxAutostart.set).not.toHaveBeenCalled()
  })
  it('reads only the fixed application route and never claims Node traffic was changed', async () => {
    const state = setup()
    const proxy = await state.service.getProxyStatus()
    expect(state.dependencies.resolveProxy).toHaveBeenCalledWith(
      'https://xm.solov.cc',
    )
    expect(proxy).toMatchObject({
      readOnly: true,
      scope: 'electron-session',
      route: 'proxy',
    })
    expect(proxy.note).toContain('账号、AI 请求')
    expect(proxy.note).toContain('不会更改电脑或工具的网络设置')
    expect(JSON.stringify(proxy)).not.toContain('localhost')
    expect(summarizeSessionProxy('DIRECT; PROXY localhost:7890').route).toBe(
      'direct',
    )
    expect(summarizeSessionProxy('PROXY user:secret@host:123').route).toBe(
      'unknown',
    )
  })
  it('says why the app window is direct after the broken proxy was bypassed', () => {
    expect(describeSessionProxy('DIRECT', true)).toEqual({
      route: 'direct',
      summary: '应用窗口当前直接连接（本机代理无法连接，本次已自动绕过）',
    })
    expect(describeSessionProxy('DIRECT', false).summary).toBe(
      '应用窗口当前直接连接',
    )
    // A proxy route is reported as it is; the bypass note only explains DIRECT.
    expect(describeSessionProxy('PROXY 127.0.0.1:7890', true).route).toBe(
      'proxy',
    )
  })
  it('says the account and AI chat already go direct while the window still follows the proxy', () => {
    // 已知30：代理开着、只是不转发星芒时，只有连星芒的请求改了直连。
    expect(describeSessionProxy('PROXY 127.0.0.1:7890', false, true)).toEqual({
      route: 'proxy',
      summary: '应用窗口当前通过转发连接（账号和 AI 对话已自动切换为直接连接）',
    })
    expect(describeSessionProxy('PROXY 127.0.0.1:7890', false, false).summary).toBe(
      '应用窗口当前通过转发连接',
    )
    expect(describeSessionProxy('DIRECT', false, true).summary).toBe(
      '应用窗口当前直接连接',
    )
  })
  it('persists granular notification and privacy preferences without any network or startup mutation', async () => {
    const h = setup()
    await h.service.setNotificationPreference('balance', false)
    await h.service.setPrivacyPreference('anonymousUsage', true)
    expect(h.service.getState().preferences).toMatchObject({
      // 关掉一项不该顺手关掉别的：没被点过的开关一律保持默认开着，
      // 其中 cliUpdate 是 0.2.9 才加的，老文件里根本没有这一项。
      notifications: {
        install: true,
        balance: false,
        task: true,
        cliUpdate: true,
      },
      privacy: { anonymousUsage: true },
    })
    expect(h.dependencies.resolveProxy).not.toHaveBeenCalled()
    expect(h.app.setLoginItemSettings).not.toHaveBeenCalled()
    expect(h.service.testNotification()).toBe('unsupported')
  })
  it('points the notification settings button at a fixed system page on Windows and macOS only', () => {
    expect(notificationSettingsTarget('win32')).toBe('ms-settings:notifications')
    expect(notificationSettingsTarget('darwin')).toBe(
      'x-apple.systempreferences:com.apple.Notifications-Settings.extension',
    )
    expect(notificationSettingsTarget('linux')).toBeNull()
    expect(notificationSettingsTarget('freebsd')).toBeNull()
  })
  it('opens the system notification settings through the injected opener and nothing else', async () => {
    for (const [platform, target] of [
      ['win32', 'ms-settings:notifications'],
      ['darwin', 'x-apple.systempreferences:com.apple.Notifications-Settings.extension'],
    ] as const) {
      const h = setup(platform)
      const openExternal = vi.fn(async () => undefined)
      h.dependencies.openExternal = openExternal
      await expect(h.service.openNotificationSettings()).resolves.toBe(true)
      expect(openExternal).toHaveBeenCalledTimes(1)
      expect(openExternal).toHaveBeenCalledWith(target)
      expect(h.store.update).not.toHaveBeenCalled()
      expect(h.app.setLoginItemSettings).not.toHaveBeenCalled()
    }
  })
  it('reports the notification settings as not opened on Linux or without an opener', async () => {
    const linux = setup('linux')
    const openExternal = vi.fn(async () => undefined)
    linux.dependencies.openExternal = openExternal
    await expect(linux.service.openNotificationSettings()).resolves.toBe(false)
    expect(openExternal).not.toHaveBeenCalled()
    await expect(setup('win32').service.openNotificationSettings()).resolves.toBe(false)
  })
  it('lets a refused system settings page surface as a failure', async () => {
    const h = setup('darwin')
    h.dependencies.openExternal = vi.fn(async () => {
      throw new Error('系统没让打开')
    })
    await expect(h.service.openNotificationSettings()).rejects.toThrow('系统没让打开')
  })
  it('stores the anonymous usage switch only once it is turned, and keeps it off after that', async () => {
    const h = setup()
    expect(h.service.getState().preferences.privacy).toBeUndefined()
    await h.service.setPrivacyPreference('anonymousUsage', false)
    expect(h.service.getState().preferences.privacy).toEqual({ anonymousUsage: false })
    await h.service.setNotificationPreference('balance', false)
    expect(h.service.getState().preferences.privacy).toEqual({ anonymousUsage: false })
  })
  it('tells the main process side about a privacy switch only after it is stored', async () => {
    const h = setup()
    const seen: unknown[] = []
    h.dependencies.onPrivacyChanged = (kind, enabled) => {
      seen.push([kind, enabled, h.store.read().privacy])
    }
    await h.service.setPrivacyPreference('anonymousUsage', false)
    expect(seen).toEqual([['anonymousUsage', false, { anonymousUsage: false }]])
  })
  it('keeps a stored privacy switch saved when the main process side throws', async () => {
    const h = setup()
    const failure = new Error('listener failed')
    h.dependencies.onPrivacyChanged = () => { throw failure }
    h.dependencies.onError = vi.fn()
    await expect(h.service.setPrivacyPreference('anonymousUsage', false)).resolves.toMatchObject({
      preferences: { privacy: { anonymousUsage: false } },
    })
    expect(h.dependencies.onError).toHaveBeenCalledWith(failure)
  })
})
