import { EventEmitter } from 'node:events'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Menu, MenuItemConstructorOptions, NativeImage } from 'electron'
import { resolveRemoteControlMode, resolveRemoteTrayState } from './remote-control/offered'
import {
  buildApplicationTrayMenu,
  createApplicationTray,
  nextTrayBalanceTextChangeAt,
  resolveTrayUpdateEntry,
  trayBalanceLabel,
  trayBalanceStaleAfterMs,
  trayBalanceText,
  trayKeepAwakeLabel,
  traySubscriptionLabel,
  type ApplicationTrayOptions,
  type ApplicationTrayRuntime,
  type ApplicationTraySnapshot,
  type TrayUpdateEntry,
  type WindowsTrayIcons,
} from './application-tray'

vi.mock('electron', () => ({ Menu: {}, Tray: vi.fn(), nativeImage: {} }))

function fixture(overrides: Partial<ApplicationTrayOptions> = {}, runtimeOverrides: Partial<ApplicationTrayRuntime> = {}) {
  let destroyed = false
  const events = new EventEmitter()
  const handle = Object.assign(events, {
    isDestroyed: vi.fn(() => destroyed),
    setToolTip: vi.fn(),
    setContextMenu: vi.fn(),
    setImage: vi.fn(),
    displayBalloon: vi.fn(),
    destroy: vi.fn(() => { destroyed = true }),
  })
  const options: ApplicationTrayOptions = {
    iconPath: '/assets/tray-16.png', icon2xPath: '/assets/tray-32.png',
    templateIconPath: '/assets/trayTemplate-16.png', templateIcon2xPath: '/assets/trayTemplate-32.png',
    platform: 'win32', getSnapshot: () => ({ installedTools: [] }),
    onOpen: vi.fn(), onLaunchTool: vi.fn(), onNavigate: vi.fn(), onQuit: vi.fn(), onError: vi.fn(), onAvailabilityChange: vi.fn(),
    onAccelerationToggle: vi.fn(), onMenuOpen: vi.fn(),
    ...overrides,
  }
  const runtime: ApplicationTrayRuntime = {
    createImage: vi.fn(() => ({ isEmpty: () => false }) as NativeImage),
    createTray: vi.fn(() => handle),
    buildMenu: vi.fn(() => ({}) as Menu),
    ...runtimeOverrides,
  }
  const controller = createApplicationTray(options, runtime)
  return { handle, options, runtime, controller, destroyExternally: () => { destroyed = true } }
}

function click(menu: MenuItemConstructorOptions[], label: string) {
  const item = menu.find((entry) => entry.label === label)
  expect(item?.click).toBeTypeOf('function')
  ;(item!.click as () => void)()
}

describe('tray update entry', () => {
  const base = { availableVersion: '0.2.12', error: null, failedStep: null, diskShortfall: null } as const
  const shortfall = { neededBytes: 300, freeBytes: 10 }

  it.each([
    { phase: 'available', requiredVersion: '1.3.0' },
    { phase: 'cancelled', requiredVersion: '1.3.0' },
    { phase: 'error', failedStep: 'download', requiredVersion: '1.3.0' },
    { phase: 'downloaded', requiredVersion: '1.3.0' },
    { phase: 'downloaded', requiredVersion: null, downloadedBelowMinimum: true, installMethod: 'system-installer' },
    { phase: 'available', requiredVersion: null, availableBelowMinimum: true, installMethod: 'system-installer' },
  ] as const)('opens updates for a fresh check instead of installing an outdated version (%o)', async change => {
    const update = resolveTrayUpdateEntry({ ...base, availableVersion: '1.2.0', ...change })
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onInstallUpdate: vi.fn() }
    const pending: Promise<unknown>[] = []
    const menu = buildApplicationTrayMenu({ installedTools: [], update }, actions, action => { pending.push(Promise.resolve(action())) })
    expect(menu.map(item => item.label).join(' ')).not.toMatch(/发现新版本|安装新版本/)
    click(menu, '版本更新：版本过低，去检查更新')
    await Promise.all(pending)
    expect(actions.onNavigate).toHaveBeenCalledExactlyOnceWith('updates')
    expect(actions.onInstallUpdate).not.toHaveBeenCalled()
  })

  it('opens the recovery instructions when a handoff blocks rechecking and preserves rollback installs', () => {
    const old = { ...base, phase: 'downloaded' as const, requiredVersion: '1.3.0' }
    const update = resolveTrayUpdateEntry({ ...old, installHandoffLocked: true })
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onInstallUpdate: vi.fn() }
    const menu = buildApplicationTrayMenu({ installedTools: [], update }, actions, () => undefined)
    expect(menu.map(item => item.label)).toContain('版本更新：版本过低，点击查看')
    expect(resolveTrayUpdateEntry({ ...old, rollback: true })).toEqual({ kind: 'downloaded', version: '0.2.12', rollback: true })
  })

  it('keeps an entry for every phase in which a newer version is known', () => {
    expect(resolveTrayUpdateEntry({ ...base, phase: 'available' })).toEqual({ kind: 'available', version: '0.2.12', waitingForDisk: false })
    expect(resolveTrayUpdateEntry({ ...base, phase: 'available', diskShortfall: shortfall }))
      .toEqual({ kind: 'available', version: '0.2.12', waitingForDisk: true })
    expect(resolveTrayUpdateEntry({ ...base, phase: 'downloading' })).toEqual({ kind: 'downloading', version: '0.2.12' })
    expect(resolveTrayUpdateEntry({ ...base, phase: 'downloaded' })).toEqual({ kind: 'downloaded', version: '0.2.12' })
    expect(resolveTrayUpdateEntry({ ...base, phase: 'downloaded', installMethod: 'system-installer' }))
      .toEqual({ kind: 'downloaded', version: '0.2.12', systemInstaller: true })
  })

  it('marks every entry as a rollback when the version on offer is the older one the publisher rolled back to', () => {
    const rollback = { ...base, availableVersion: '0.2.22', rollback: true } as const
    const error = { code: 'install', message: '没装上' }
    expect(resolveTrayUpdateEntry({ ...rollback, phase: 'available' })).toEqual({ kind: 'available', version: '0.2.22', waitingForDisk: false, rollback: true })
    expect(resolveTrayUpdateEntry({ ...rollback, phase: 'downloading' })).toEqual({ kind: 'downloading', version: '0.2.22', rollback: true })
    expect(resolveTrayUpdateEntry({ ...rollback, phase: 'downloaded' })).toEqual({ kind: 'downloaded', version: '0.2.22', rollback: true })
    expect(resolveTrayUpdateEntry({ ...rollback, phase: 'downloaded', installMethod: 'system-installer' }))
      .toEqual({ kind: 'downloaded', version: '0.2.22', systemInstaller: true, rollback: true })
    expect(resolveTrayUpdateEntry({ ...rollback, phase: 'downloaded', error, failedStep: 'install' })).toEqual({ kind: 'failed', version: '0.2.22', rollback: true })
    expect(resolveTrayUpdateEntry({ ...rollback, phase: 'error', error, failedStep: 'download' })).toEqual({ kind: 'failed', version: '0.2.22', rollback: true })
    // 平时的更新不带这个标记。
    expect(resolveTrayUpdateEntry({ ...base, phase: 'downloading', rollback: false })).toEqual({ kind: 'downloading', version: '0.2.12' })
  })

  it('leaves out pages the interface cannot open yet but keeps an update that is ready to install', () => {
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onInstallUpdate: vi.fn(), offeredPages: ['topup'] as const, offersToolLaunch: false }
    const labels = (update: TrayUpdateEntry | null) => buildApplicationTrayMenu({ installedTools: [{ id: 'codex', label: 'Codex CLI' }], update }, actions, (action) => { void action() })
      .flatMap((item) => item.label ? [item.label] : [])
    expect(labels(null)).toEqual(['打开星芒AI管理工具', '未登录', '余额：—', '充值', '退出'])
    expect(labels({ kind: 'downloading', version: '1.0.1' })).not.toContain('版本更新：正在下载新版本 1.0.1')
    expect(labels({ kind: 'downloaded', version: '1.0.1' })).toContain('重启并安装新版本 1.0.1')
  })

  it('greys out the pages that need an account until someone is signed in', () => {
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), accountPages: ['topup'] as const }
    const item = (label: string, signedIn: boolean, options = actions) => buildApplicationTrayMenu({ installedTools: [], signedIn }, options, () => undefined).find((entry) => entry.label === label)
    expect(item('充值', false)?.enabled).toBe(false)
    expect(item('充值', true)?.enabled).not.toBe(false)
    expect(item('设置', false)?.enabled).not.toBe(false)
    expect(item('版本更新', false)?.enabled).not.toBe(false)
  })

  it('does not offer a restart once the installer already failed or a download broke', () => {
    const error = { code: 'install', message: '没装上' }
    expect(resolveTrayUpdateEntry({ ...base, phase: 'downloaded', error, failedStep: 'install' })).toEqual({ kind: 'failed', version: '0.2.12' })
    expect(resolveTrayUpdateEntry({ ...base, phase: 'error', error, failedStep: 'download' })).toEqual({ kind: 'failed', version: '0.2.12' })
  })

  it('shows nothing extra when no newer version is known', () => {
    for (const phase of ['disabled', 'idle', 'checking', 'not-available', 'cancelled'] as const) {
      expect(resolveTrayUpdateEntry({ ...base, phase })).toBeNull()
    }
    // A failed check may leave an older availableVersion behind; it is not a promise of a new version.
    expect(resolveTrayUpdateEntry({ ...base, phase: 'error', error: { code: 'network', message: '断网' }, failedStep: 'check' })).toBeNull()
  })

  it('labels each phase in plain words and installs through the supplied action only when downloaded', () => {
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onInstallUpdate: vi.fn() }
    const label = (update: ApplicationTraySnapshot['update'], withInstall = true) => {
      const menu = buildApplicationTrayMenu({ installedTools: [], update }, withInstall ? actions : { ...actions, onInstallUpdate: undefined }, (action) => { void action() })
      return menu.map((entry) => entry.label).find((text) => typeof text === 'string' && /更新|安装新版本/.test(text))
    }
    expect(label(null)).toBe('版本更新')
    expect(label({ kind: 'available', version: '0.2.12', waitingForDisk: false })).toBe('版本更新：发现新版本 0.2.12')
    expect(label({ kind: 'available', version: '0.2.12', waitingForDisk: true })).toBe('版本更新：新版本 0.2.12 待磁盘空间充足后下载')
    expect(label({ kind: 'downloading', version: '0.2.12' })).toBe('版本更新：正在下载新版本 0.2.12')
    expect(label({ kind: 'downloading', version: null })).toBe('版本更新：正在下载新版本')
    expect(label({ kind: 'downloaded', version: '0.2.12' })).toBe('重启并安装新版本 0.2.12')
    // Linux hands the package to the system installer: the app only closes, it does not restart itself.
    expect(label({ kind: 'downloaded', version: '0.2.12', systemInstaller: true })).toBe('安装新版本 0.2.12')
    expect(label({ kind: 'downloaded', version: '0.2.12' }, false)).toBe('版本更新：新版本 0.2.12 已下载')
    expect(label({ kind: 'failed', version: '0.2.12' })).toBe('版本更新：新版本 0.2.12 更新失败，点击查看')
  })

  it('says the suggested older version instead of a new one when the update is a rollback', () => {
    // D11：退回旧版时那一项跟设置页一样说「建议回退」，读不到版本号时照旧用平时那几句。
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onInstallUpdate: vi.fn() }
    const label = (update: ApplicationTraySnapshot['update'], withInstall = true) => {
      const menu = buildApplicationTrayMenu({ installedTools: [], update }, withInstall ? actions : { ...actions, onInstallUpdate: undefined }, (action) => { void action() })
      return menu.map((entry) => entry.label).find((text) => typeof text === 'string' && /更新|安装新版本|回退/.test(text))
    }
    expect(label({ kind: 'available', version: '0.2.22', waitingForDisk: false, rollback: true })).toBe('版本更新：建议回退至 0.2.22 版')
    expect(label({ kind: 'available', version: '0.2.22', waitingForDisk: true, rollback: true })).toBe('版本更新：建议回退的 0.2.22 版待磁盘空间充足后下载')
    expect(label({ kind: 'downloading', version: '0.2.22', rollback: true })).toBe('版本更新：正在下载建议回退的 0.2.22 版')
    expect(label({ kind: 'downloaded', version: '0.2.22', rollback: true })).toBe('重启并回退至 0.2.22 版')
    expect(label({ kind: 'downloaded', version: '0.2.22', systemInstaller: true, rollback: true })).toBe('回退至 0.2.22 版')
    expect(label({ kind: 'downloaded', version: '0.2.22', rollback: true }, false)).toBe('版本更新：建议回退的 0.2.22 版已下载')
    expect(label({ kind: 'failed', version: '0.2.22', rollback: true })).toBe('版本更新：回退至 0.2.22 版失败，点击查看')
    // 没有版本号时说不出「X 版」，跟平时一样。
    expect(label({ kind: 'downloading', version: null, rollback: true })).toBe('版本更新：正在下载新版本')
    expect(label({ kind: 'downloaded', version: '\n', rollback: true })).toBe('重启并安装新版本')
    expect(label({ kind: 'failed', version: null, rollback: true })).toBe('版本更新：新版本更新失败，点击查看')
  })

  it('installs the rollback through the same action as a normal update', async () => {
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onInstallUpdate: vi.fn() }
    const pending: Promise<unknown>[] = []
    const run = (action: () => unknown) => { pending.push(Promise.resolve(action())) }
    click(buildApplicationTrayMenu({ installedTools: [], update: { kind: 'downloaded', version: '0.2.22', rollback: true } }, actions, run), '重启并回退至 0.2.22 版')
    await Promise.all(pending)
    expect(actions.onInstallUpdate).toHaveBeenCalledOnce()
    expect(actions.onNavigate).not.toHaveBeenCalled()

    click(buildApplicationTrayMenu({ installedTools: [], update: { kind: 'failed', version: '0.2.22', rollback: true } }, actions, run), '版本更新：回退至 0.2.22 版失败，点击查看')
    await Promise.all(pending)
    expect(actions.onNavigate).toHaveBeenCalledExactlyOnceWith('updates')
    expect(actions.onInstallUpdate).toHaveBeenCalledOnce()
  })

  it('routes the downloaded entry to install and every other entry to the updates page', async () => {
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onInstallUpdate: vi.fn() }
    const pending: Promise<unknown>[] = []
    const run = (action: () => unknown) => { pending.push(Promise.resolve(action())) }
    click(buildApplicationTrayMenu({ installedTools: [], update: { kind: 'downloaded', version: '0.2.12' } }, actions, run), '重启并安装新版本 0.2.12')
    await Promise.all(pending)
    expect(actions.onInstallUpdate).toHaveBeenCalledOnce()
    expect(actions.onNavigate).not.toHaveBeenCalled()
    expect(actions.onQuit).not.toHaveBeenCalled()

    click(buildApplicationTrayMenu({ installedTools: [], update: { kind: 'downloading', version: '0.2.12' } }, actions, run), '版本更新：正在下载新版本 0.2.12')
    await Promise.all(pending)
    expect(actions.onOpen).toHaveBeenCalledOnce()
    expect(actions.onNavigate).toHaveBeenCalledExactlyOnceWith('updates')
    expect(actions.onInstallUpdate).toHaveBeenCalledOnce()
  })

  it('strips control characters from a version before it reaches the native menu', () => {
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onInstallUpdate: vi.fn() }
    const menu = buildApplicationTrayMenu({ installedTools: [], update: { kind: 'downloaded', version: '0.2.12\n恶意' } }, actions, () => undefined)
    expect(menu.map((entry) => entry.label)).toContain('重启并安装新版本 0.2.12 恶意')
  })

  it('keeps its own copy of the update entry', () => {
    const update = { kind: 'downloading' as const, version: '0.2.12' }
    const { controller } = fixture({ getSnapshot: () => ({ installedTools: [], update }) })
    update.version = '9.9.9'
    expect(controller.getSnapshot().update).toEqual({ kind: 'downloading', version: '0.2.12' })
  })
})

describe('tray summary and native menu', () => {
  it('distinguishes an unknown balance from a real zero', () => {
    expect(trayBalanceLabel(undefined)).toBe('\u2014')
    expect(trayBalanceLabel(null)).toBe('\u2014')
    expect(trayBalanceLabel(Number.NaN)).toBe('\u2014')
    expect(trayBalanceLabel(Number.POSITIVE_INFINITY)).toBe('\u2014')
    expect(trayBalanceLabel(0)).toBe('USD 0.00')
    expect(trayBalanceLabel(-2.5)).toBe('USD -2.50')
    expect(trayBalanceLabel(1250.75)).toBe('USD 1,250.75')
  })

  it('builds its labels and enabled tools from the supplied live snapshot', () => {
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn() }
    const menu = buildApplicationTrayMenu({
      accountLabel: 'user@example.com', balanceUsd: 4.25,
      installedTools: [{ id: 'codex', label: 'Codex CLI' }, { id: 'claude', label: 'Claude Code', enabled: false }],
      update: { kind: 'available', version: '0.2.0', waitingForDisk: false },
    }, actions, (action) => { void action() })
    expect(menu.map((entry) => entry.label)).toEqual(expect.arrayContaining(['user@example.com', '余额：USD 4.25', '版本更新：发现新版本 0.2.0']))
    const installed = menu.find((entry) => entry.label === '已安装的工具')!.submenu as MenuItemConstructorOptions[]
    expect(installed.map((entry) => [entry.label, entry.enabled])).toEqual([['Codex CLI', true], ['Claude Code', false]])
    click(installed, 'Codex CLI')
    expect(actions.onLaunchTool).toHaveBeenCalledExactlyOnceWith('codex')
    click(menu, '退出')
    expect(actions.onQuit).toHaveBeenCalledOnce()
  })

  it('has an honest empty state and no fabricated account or installed tools', () => {
    const { runtime } = fixture()
    const menu = vi.mocked(runtime.buildMenu).mock.calls[0][0]
    expect(menu.map((entry) => entry.label)).toEqual(expect.arrayContaining(['未登录', '余额：\u2014']))
    expect(menu.find((entry) => entry.label === '已安装的工具')!.submenu).toEqual([{ label: '尚未安装工具', enabled: false }])
  })

  it('shows the main window before navigating from a tray menu action', async () => {
    const order: string[] = []
    const { runtime } = fixture({ onOpen: async () => { order.push('open') }, onNavigate: (target) => { order.push(target) } })
    click(vi.mocked(runtime.buildMenu).mock.calls[0][0], '设置')
    await vi.waitFor(() => expect(order).toEqual(['open', 'settings']))
  })

  it('puts the acceleration status row and its action directly above the top-up entry', () => {
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onAccelerationToggle: vi.fn() }
    const menu = buildApplicationTrayMenu({
      installedTools: [],
      acceleration: { statusLabel: '加速：已连接 · 剩余 12 分钟', actionLabel: '断开加速', actionEnabled: true, action: 'stop' },
    }, actions, (action) => { void action() })
    const labels = menu.map((entry) => entry.label)
    expect(labels.slice(labels.indexOf('加速：已连接 · 剩余 12 分钟'), labels.indexOf('充值') + 1))
      .toEqual(['加速：已连接 · 剩余 12 分钟', '断开加速', '充值'])
    expect(menu.find((entry) => entry.label === '加速：已连接 · 剩余 12 分钟')!.enabled).toBe(false)
    click(menu, '断开加速')
    expect(actions.onAccelerationToggle).toHaveBeenCalledOnce()
  })

  it('keeps a greyed-out acceleration action inert and leaves the rows out entirely without it', () => {
    const toggle = vi.fn()
    const disabled = buildApplicationTrayMenu({
      installedTools: [],
      acceleration: { statusLabel: '加速：当前账号的免费时长已用完', actionLabel: '连接加速', actionEnabled: false, action: 'start' },
    }, { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onAccelerationToggle: toggle }, (action) => { void action() })
    const action = disabled.find((entry) => entry.label === '连接加速')!
    expect(action.enabled).toBe(false)
    const unwired = buildApplicationTrayMenu({
      installedTools: [],
      acceleration: { statusLabel: '加速：未连接', actionLabel: '连接加速', actionEnabled: true, action: 'start' },
    }, { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn() }, (action) => { void action() })
    expect(unwired.find((entry) => entry.label === '连接加速')!.enabled).toBe(false)
    const { runtime } = fixture()
    expect(vi.mocked(runtime.buildMenu).mock.calls[0][0].some((entry) => entry.label?.startsWith('加速：'))).toBe(false)
  })

  it('removes control characters and bounds external text used in native menus', () => {
    const { runtime } = fixture({ getSnapshot: () => ({ installedTools: [], accountLabel: `user\n${'x'.repeat(200)}` }) })
    const account = vi.mocked(runtime.buildMenu).mock.calls[0][0][2].label!
    expect(account).not.toContain('\n')
    expect(account.length).toBe(100)
  })
})

describe('native tray lifecycle', () => {
  it.each(['win32', 'darwin'] as const)('can switch the trial interface before sign-in on %s', (platform) => {
    const onSwitchUi = vi.fn()
    const { controller, runtime } = fixture({
      platform,
      getSnapshot: () => ({ installedTools: [], signedIn: false, accountLabel: null }),
      offeredPages: ['topup', 'settings', 'updates'],
      accountPages: ['topup'],
      offersToolLaunch: false,
      uiSwitchLabel: '切回经典界面',
      onSwitchUi,
    })
    expect(controller.available).toBe(true)
    expect(runtime.createTray).toHaveBeenCalledOnce()
    const menu = vi.mocked(runtime.buildMenu).mock.calls.at(-1)![0]
    expect(menu.find((item) => item.label === '切回经典界面')?.enabled).not.toBe(false)
    click(menu, '切回经典界面')
    expect(onSwitchUi).toHaveBeenCalledOnce()
    controller.dispose()
  })

  it('selects real 16/32px resources and uses macOS template variants', () => {
    const windows = fixture()
    expect(windows.runtime.createImage).toHaveBeenCalledExactlyOnceWith('/assets/tray-16.png', '/assets/tray-32.png', false)
    const mac = fixture({ platform: 'darwin' })
    expect(mac.runtime.createImage).toHaveBeenCalledExactlyOnceWith('/assets/trayTemplate-16.png', '/assets/trayTemplate-32.png', true)
    expect(mac.controller.available).toBe(true)
    mac.handle.emit('click')
    expect(mac.options.onOpen).not.toHaveBeenCalled()
    mac.handle.emit('double-click')
    expect(mac.options.onOpen).toHaveBeenCalledOnce()
  })

  it('shows a balloon only on Windows and only while the tray exists', () => {
    const windows = fixture()
    expect(windows.controller.showBalloon('标题', '正文')).toBe(true)
    expect(windows.handle.displayBalloon).toHaveBeenCalledWith({ iconType: 'info', title: '标题', content: '正文', noSound: true, respectQuietTime: true })
    windows.handle.displayBalloon.mockImplementationOnce(() => { throw new Error('balloon failed') })
    expect(windows.controller.showBalloon('标题', '正文')).toBe(false)
    expect(windows.controller.available).toBe(true)
    windows.controller.dispose()
    expect(windows.controller.showBalloon('标题', '正文')).toBe(false)
    const mac = fixture({ platform: 'darwin' })
    expect(mac.controller.showBalloon('标题', '正文')).toBe(false)
    expect(mac.handle.displayBalloon).not.toHaveBeenCalled()
  })

  it('keeps a recoverable window when the native tray cannot be created', () => {
    const failure = new Error('No system tray implementation')
    const { controller, options } = fixture({}, { createTray: () => { throw failure } })
    expect(controller.available).toBe(false)
    expect(options.onError).toHaveBeenCalledExactlyOnceWith(failure)
    expect(options.onOpen).toHaveBeenCalledOnce()
  })

  it('never advertises availability for an empty icon', () => {
    const { controller, options, runtime } = fixture({}, { createImage: () => ({ isEmpty: () => true }) as NativeImage })
    expect(controller.available).toBe(false)
    expect(runtime.createTray).not.toHaveBeenCalled()
    expect(options.onOpen).toHaveBeenCalledOnce()
    expect(options.onError).toHaveBeenCalledOnce()
  })

  it('updates both the native menu and tooltip from new confirmed data', () => {
    const { controller, runtime, handle } = fixture()
    controller.updateSnapshot({ accountLabel: 'new-user', balanceUsd: 8, installedTools: [{ id: 'gemini', label: 'Gemini CLI' }] })
    const menu = vi.mocked(runtime.buildMenu).mock.calls.at(-1)![0]
    expect(menu[2].label).toBe('new-user')
    expect(menu[3].label).toBe('余额：USD 8.00')
    expect(handle.setToolTip).toHaveBeenLastCalledWith('星芒AI管理工具\n余额：USD 8.00')
  })

  it('refreshes a menu-opening snapshot and does not leak mutable snapshot objects', () => {
    let snapshot: ApplicationTraySnapshot = { installedTools: [], balanceUsd: 1 }
    const { controller, handle } = fixture({ getSnapshot: () => snapshot })
    snapshot = { installedTools: [{ id: 'grok', label: 'Grok CLI' }], balanceUsd: 3 }
    handle.emit('right-click')
    expect(controller.getSnapshot().balanceUsd).toBe(3)
    const copy = controller.getSnapshot()
    copy.installedTools[0].label = 'changed'
    expect(controller.getSnapshot().installedTools[0].label).toBe('Grok CLI')
  })

  it('reads state that can go stale each time the menu is about to open', () => {
    const windows = fixture()
    windows.handle.emit('right-click')
    expect(windows.options.onMenuOpen).toHaveBeenCalledOnce()
    const mac = fixture({ platform: 'darwin' })
    mac.handle.emit('click')
    expect(mac.options.onMenuOpen).toHaveBeenCalledOnce()
    expect(mac.options.onOpen).not.toHaveBeenCalled()
  })

  it('shows the window if a previously created native tray disappears', () => {
    const { controller, destroyExternally, options } = fixture()
    destroyExternally()
    expect(controller.available).toBe(false)
    expect(controller.available).toBe(false)
    expect(options.onOpen).toHaveBeenCalledOnce()
    expect(options.onAvailabilityChange).toHaveBeenLastCalledWith(false)
    expect(options.onError).toHaveBeenCalledOnce()
  })

  it('disables the tray and restores access if native menu updates fail', () => {
    const { controller, handle, options } = fixture()
    handle.setContextMenu.mockImplementationOnce(() => { throw new Error('native menu failed') })
    controller.updateSnapshot({ installedTools: [], balanceUsd: 7 })
    expect(controller.available).toBe(false)
    expect(handle.destroy).toHaveBeenCalledOnce()
    expect(options.onOpen).toHaveBeenCalledOnce()
    expect(options.onError).toHaveBeenCalledOnce()
  })

  it('reports asynchronous menu command failure without an unhandled rejection', async () => {
    const failure = new Error('tool failed to start')
    const { runtime, options } = fixture({ getSnapshot: () => ({ installedTools: [{ id: 'codex', label: 'Codex' }] }), onLaunchTool: async () => { throw failure } })
    const menu = vi.mocked(runtime.buildMenu).mock.calls[0][0]
    click(menu.find((entry) => entry.label === '已安装的工具')!.submenu as MenuItemConstructorOptions[], 'Codex')
    await vi.waitFor(() => expect(options.onError).toHaveBeenCalledExactlyOnceWith(failure))
  })

  it('disposes native listeners and rejects stale commands without reopening during shutdown', () => {
    const { controller, handle, options, runtime } = fixture()
    const menu = vi.mocked(runtime.buildMenu).mock.calls[0][0]
    controller.dispose()
    controller.dispose()
    expect(handle.eventNames()).toEqual([])
    expect(handle.destroy).toHaveBeenCalledOnce()
    expect(controller.available).toBe(false)
    click(menu, '打开星芒AI管理工具')
    controller.updateSnapshot()
    expect(options.onOpen).not.toHaveBeenCalled()
  })
})

describe('windows tray icon follows the taskbar', () => {
  function image(path: string, empty = false) {
    return { path, isEmpty: () => empty } as unknown as NativeImage
  }

  function icons(readDarkTaskbar: WindowsTrayIcons['readDarkTaskbar']): WindowsTrayIcons {
    return { standard: '/assets/tray.ico', darkTaskbar: '/assets/tray-dark.ico', readDarkTaskbar }
  }

  function deferred() {
    let resolve: (dark: boolean | null) => void = () => undefined
    const promise = new Promise<boolean | null>((done) => { resolve = done })
    return { promise, resolve }
  }

  it('starts from the multi-size ICO on Windows so the system picks the exact size for the current scaling', () => {
    const { runtime, controller } = fixture({ windowsIcons: icons(() => new Promise(() => undefined)) })
    expect(runtime.createImage).toHaveBeenCalledExactlyOnceWith('/assets/tray.ico', undefined, false)
    expect(controller.available).toBe(true)
  })

  it('switches to the light-ring icon on a dark taskbar and back when the taskbar turns light', async () => {
    let dark: boolean | null = true
    const read = vi.fn(async () => dark)
    const createImage = vi.fn((path: string) => image(path))
    const { handle, controller } = fixture({ windowsIcons: icons(read) }, { createImage })
    await vi.waitFor(() => expect(handle.setImage).toHaveBeenCalledOnce())
    expect(handle.setImage).toHaveBeenLastCalledWith(expect.objectContaining({ path: '/assets/tray-dark.ico' }))
    dark = false
    controller.refreshWindowsIcon()
    await vi.waitFor(() => expect(handle.setImage).toHaveBeenCalledTimes(2))
    expect(handle.setImage).toHaveBeenLastCalledWith(expect.objectContaining({ path: '/assets/tray.ico' }))
    // 深浅没变、或读不到时不动图标。
    controller.refreshWindowsIcon()
    dark = null
    controller.refreshWindowsIcon()
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4))
    await Promise.resolve()
    expect(handle.setImage).toHaveBeenCalledTimes(2)
  })

  it('reads one at a time and folds calls made during a read into a single follow-up read', async () => {
    const reads = [deferred(), deferred()]
    const read = vi.fn(() => reads[read.mock.calls.length - 1].promise)
    const { handle, controller } = fixture({ windowsIcons: icons(read) })
    controller.refreshWindowsIcon()
    controller.refreshWindowsIcon()
    controller.refreshWindowsIcon()
    expect(read).toHaveBeenCalledOnce()
    reads[0].resolve(false)
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    reads[1].resolve(true)
    await vi.waitFor(() => expect(handle.setImage).toHaveBeenCalledOnce())
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('keeps the current icon when the light-ring ICO cannot be read or the read fails', async () => {
    const failure = new Error('read failed')
    const read = vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(failure)
    const createImage = vi.fn((path: string) => image(path, path.endsWith('tray-dark.ico')))
    const { handle, controller, options } = fixture({ windowsIcons: icons(read) }, { createImage })
    await vi.waitFor(() => expect(options.onError).toHaveBeenCalledOnce())
    controller.refreshWindowsIcon()
    await vi.waitFor(() => expect(options.onError).toHaveBeenLastCalledWith(failure))
    expect(handle.setImage).not.toHaveBeenCalled()
    expect(controller.available).toBe(true)
    expect(options.onOpen).not.toHaveBeenCalled()
  })

  it('falls back to the PNG pair when the ICO is missing and then stops following the taskbar', () => {
    const read = vi.fn(async () => true)
    const createImage = vi.fn((path: string) => image(path, path.endsWith('.ico')))
    const { runtime, controller, options } = fixture({ windowsIcons: icons(read) }, { createImage })
    expect(runtime.createImage).toHaveBeenLastCalledWith('/assets/tray-16.png', '/assets/tray-32.png', false)
    expect(controller.available).toBe(true)
    expect(options.onError).toHaveBeenCalledOnce()
    controller.refreshWindowsIcon()
    expect(read).not.toHaveBeenCalled()
  })

  it('leaves macOS and Linux on their own icons', () => {
    const read = vi.fn(async () => true)
    const mac = fixture({ platform: 'darwin', windowsIcons: icons(read) })
    expect(mac.runtime.createImage).toHaveBeenCalledExactlyOnceWith('/assets/trayTemplate-16.png', '/assets/trayTemplate-32.png', true)
    const linux = fixture({ platform: 'linux', windowsIcons: icons(read) })
    expect(linux.runtime.createImage).toHaveBeenCalledExactlyOnceWith('/assets/tray-16.png', '/assets/tray-32.png', false)
    mac.controller.refreshWindowsIcon()
    linux.controller.refreshWindowsIcon()
    expect(read).not.toHaveBeenCalled()
  })

  it('does not touch the tray once it is disposed during a read', async () => {
    const pending = deferred()
    const { handle, controller } = fixture({ windowsIcons: icons(() => pending.promise) })
    controller.dispose()
    pending.resolve(true)
    await pending.promise
    await Promise.resolve()
    expect(handle.setImage).not.toHaveBeenCalled()
  })
})

describe('application tray subscription line', () => {
  const now = Date.parse('2026-09-25T12:00:00Z')
  const endsAt = new Date(2026, 9, 3, 12).toISOString()
  const self = {
    billingPreference: null, allSubscriptions: [],
    activeSubscriptions: [{ id: 1, planId: 2, status: 'active', source: 'order', amountTotal: 10 * 500_000, amountUsed: 500_000, startedAt: '', endsAt, nextResetAt: null }],
  }

  it('summarises a usable subscription and stays empty without one', () => {
    expect(traySubscriptionLabel(self, 500_000, now)).toBe('剩余 USD 9.00 · 10月3日到期')
    expect(traySubscriptionLabel(null, 500_000, now)).toBeNull()
    expect(traySubscriptionLabel({ ...self, billingPreference: 'wallet_only' }, 500_000, now)).toBeNull()
  })

  it('tells when a daily plan comes back, on the tray clock rather than whenever the menu is read', () => {
    const evening = new Date(2026, 8, 25, 20, 0).getTime()
    const daily = { ...self, activeSubscriptions: self.activeSubscriptions.map((plan) => ({ ...plan, nextResetAt: new Date(2026, 8, 26, 0, 0).toISOString() })) }
    expect(traySubscriptionLabel(daily, 500_000, evening)).toBe('剩余 USD 9.00 · 明天 00:00 恢复 · 10月3日到期')
  })

  it('adds the subscription row under the balance only when there is one', () => {
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn() }
    const labels = (subscriptionLabel?: string) => buildApplicationTrayMenu({ accountLabel: 'u', balanceUsd: 0, subscriptionLabel, installedTools: [] }, actions, () => undefined).map((entry) => entry.label)
    expect(labels('剩余 USD 9.00 · 10月3日到期').slice(3, 5)).toEqual(['余额：USD 0.00', '订阅：剩余 USD 9.00 · 10月3日到期'])
    expect(labels()).not.toContainEqual(expect.stringContaining('订阅'))
  })
})

// F8-3：托盘里的余额是最后一次读到的，后来一直读不到也照旧显示。读到太久的要写多久以前，登录了一个都没读到要说「暂未读到」。
describe('application tray balance that could not be read again', () => {
  const minute = 60_000
  const readAt = Date.parse('2026-11-20T08:00:00Z')
  const at = (ms: number) => readAt + ms
  const signedIn = { balanceUsd: 12.3, balanceReadAt: readAt, signedIn: true }

  afterEach(() => { vi.useRealTimers() })

  it('tells a signed-in account that has no balance yet apart from nobody being signed in', () => {
    expect(trayBalanceText({ signedIn: true }, readAt)).toBe('暂未获取')
    expect(trayBalanceText({ balanceUsd: null, balanceReadAt: null, signedIn: true }, readAt)).toBe('暂未获取')
    expect(trayBalanceText({ balanceUsd: Number.NaN, balanceReadAt: readAt, signedIn: true }, readAt)).toBe('暂未获取')
    expect(trayBalanceText({ signedIn: false }, readAt)).toBe('\u2014')
    expect(trayBalanceText({}, readAt)).toBe('\u2014')
  })

  it('shows the amount alone until it is fifteen minutes old, then how long ago it was read', () => {
    expect(trayBalanceStaleAfterMs).toBe(15 * minute)
    expect(trayBalanceText(signedIn, readAt)).toBe('USD 12.30')
    expect(trayBalanceText(signedIn, at(10 * minute + 30_000))).toBe('USD 12.30')
    expect(trayBalanceText(signedIn, at(15 * minute - 1))).toBe('USD 12.30')
    expect(trayBalanceText(signedIn, at(15 * minute))).toBe('USD 12.30（15 分钟前）')
    expect(trayBalanceText(signedIn, at(23 * minute + 59_000))).toBe('USD 12.30（23 分钟前）')
    expect(trayBalanceText(signedIn, at(60 * minute - 1))).toBe('USD 12.30（59 分钟前）')
    expect(trayBalanceText(signedIn, at(60 * minute))).toBe('USD 12.30（1 小时前）')
    expect(trayBalanceText(signedIn, at(135 * minute))).toBe('USD 12.30（2 小时前）')
    expect(trayBalanceText(signedIn, at(24 * 60 * minute - 1))).toBe('USD 12.30（23 小时前）')
    expect(trayBalanceText(signedIn, at(24 * 60 * minute))).toBe('USD 12.30（1 天前）')
    expect(trayBalanceText({ ...signedIn, balanceUsd: 0 }, at(20 * minute))).toBe('USD 0.00（20 分钟前）')
  })

  it('keeps the old wording without a read time, and counts from the read once a clock set back catches up', () => {
    expect(trayBalanceText({ balanceUsd: 12.3, signedIn: true }, at(3 * 60 * minute))).toBe('USD 12.30')
    expect(trayBalanceText({ ...signedIn, balanceReadAt: Number.NaN }, at(3 * 60 * minute))).toBe('USD 12.30')
    expect(nextTrayBalanceTextChangeAt({ ...signedIn, balanceReadAt: Number.NaN }, readAt)).toBeNull()
    expect(trayBalanceText(signedIn, at(-30 * minute))).toBe('USD 12.30')
    expect(nextTrayBalanceTextChangeAt(signedIn, at(-30 * minute))).toBe(at(15 * minute))
    expect(nextTrayBalanceTextChangeAt({ balanceUsd: 12.3 }, readAt)).toBeNull()
    expect(nextTrayBalanceTextChangeAt({ signedIn: true }, readAt)).toBeNull()
  })

  it('names the next moment the wording changes, at most once a minute, and stops after a day', () => {
    expect(nextTrayBalanceTextChangeAt(signedIn, readAt)).toBe(at(15 * minute))
    expect(nextTrayBalanceTextChangeAt(signedIn, at(15 * minute))).toBe(at(16 * minute))
    expect(nextTrayBalanceTextChangeAt(signedIn, at(59 * minute + 10_000))).toBe(at(60 * minute))
    expect(nextTrayBalanceTextChangeAt(signedIn, at(90 * minute))).toBe(at(120 * minute))
    expect(nextTrayBalanceTextChangeAt(signedIn, at(23 * 60 * minute + 1))).toBe(at(24 * 60 * minute))
    expect(nextTrayBalanceTextChangeAt(signedIn, at(24 * 60 * minute))).toBeNull()
  })

  it('names exactly the moments the wording changes, with random inputs', () => {
    const day = 24 * 60 * minute
    fc.assert(fc.property(fc.integer({ min: -minute, max: 2 * day }), fc.integer({ min: 0, max: day }), (age, probe) => {
      const now = at(age)
      const next = nextTrayBalanceTextChangeAt(signedIn, now)
      const text = trayBalanceText(signedIn, now)
      if (next === null) {
        expect(trayBalanceText(signedIn, now + probe)).toBe(text)
        return
      }
      expect(next).toBeGreaterThan(now)
      expect(next - now).toBeLessThanOrEqual(60 * minute)
      // 一变就是下一档：最多一分钟重建一次菜单。
      const after = nextTrayBalanceTextChangeAt(signedIn, next)
      if (after !== null) expect(after - next).toBeGreaterThanOrEqual(minute)
      // 到点之前一个字都不变，到点那一刻就变：不会漏掉一次，也不会白重建菜单。
      expect(trayBalanceText(signedIn, Math.min(now + probe, next - 1))).toBe(text)
      expect(trayBalanceText(signedIn, next)).not.toBe(text)
    }), { numRuns: 500 })
  })

  it('rebuilds the menu and tooltip on its own when the wording changes, from a fresh snapshot each time', () => {
    vi.useFakeTimers()
    vi.setSystemTime(readAt)
    const getSnapshot = vi.fn((): ApplicationTraySnapshot => ({ installedTools: [], accountLabel: 'u', ...signedIn }))
    const { runtime, handle } = fixture({ getSnapshot })
    const lastBalanceRow = () => vi.mocked(runtime.buildMenu).mock.calls.at(-1)![0][3].label
    expect(lastBalanceRow()).toBe('余额：USD 12.30')
    const built = vi.mocked(runtime.buildMenu).mock.calls.length
    vi.advanceTimersByTime(15 * minute - 1)
    expect(vi.mocked(runtime.buildMenu).mock.calls.length).toBe(built)
    vi.advanceTimersByTime(1)
    expect(lastBalanceRow()).toBe('余额：USD 12.30（15 分钟前）')
    expect(handle.setToolTip).toHaveBeenLastCalledWith('星芒AI管理工具\n余额：USD 12.30（15 分钟前）')
    vi.advanceTimersByTime(minute)
    expect(lastBalanceRow()).toBe('余额：USD 12.30（16 分钟前）')
    expect(getSnapshot).toHaveBeenCalledTimes(3)
  })

  it('starts counting again from a newer read and does nothing extra while the balance is fresh', () => {
    vi.useFakeTimers()
    vi.setSystemTime(readAt)
    let snapshot: ApplicationTraySnapshot = { installedTools: [], ...signedIn }
    const { controller, runtime } = fixture({ getSnapshot: () => snapshot })
    vi.advanceTimersByTime(10 * minute)
    snapshot = { installedTools: [], ...signedIn, balanceUsd: 11, balanceReadAt: at(10 * minute) }
    controller.updateSnapshot()
    const built = vi.mocked(runtime.buildMenu).mock.calls.length
    vi.advanceTimersByTime(15 * minute - 1)
    expect(vi.mocked(runtime.buildMenu).mock.calls.length).toBe(built)
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(1)
    expect(vi.mocked(runtime.buildMenu).mock.calls.at(-1)![0][3].label).toBe('余额：USD 11.00（15 分钟前）')
  })

  it('keeps no timer when there is nothing that will change, and drops it when the tray goes away', () => {
    vi.useFakeTimers()
    vi.setSystemTime(readAt)
    const unread = fixture({ getSnapshot: () => ({ installedTools: [], signedIn: true }) })
    expect(vi.mocked(unread.runtime.buildMenu).mock.calls.at(-1)![0][3].label).toBe('余额：暂未获取')
    expect(unread.handle.setToolTip).toHaveBeenLastCalledWith('星芒AI管理工具\n余额：暂未获取')
    expect(vi.getTimerCount()).toBe(0)
    unread.controller.dispose()

    const getSnapshot = vi.fn((): ApplicationTraySnapshot => ({ installedTools: [], ...signedIn }))
    const read = fixture({ getSnapshot })
    expect(vi.getTimerCount()).toBe(1)
    read.controller.dispose()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(2 * 60 * minute)
    expect(getSnapshot).toHaveBeenCalledOnce()

    vi.setSystemTime(readAt)
    const failing = fixture({ getSnapshot: () => ({ installedTools: [], ...signedIn }) })
    failing.handle.setContextMenu.mockImplementationOnce(() => { throw new Error('native menu failed') })
    vi.advanceTimersByTime(15 * minute)
    expect(failing.controller.available).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('application tray keep-awake line', () => {
  it('says one thing at a time, with the tools working in a terminal first', () => {
    const idle = { tools: [], installing: false, downloadingUpdate: false }
    expect(trayKeepAwakeLabel(idle)).toBeNull()
    expect(trayKeepAwakeLabel({ tools: ['Grok CLI'], installing: true, downloadingUpdate: true })).toBe('Grok CLI 正在运行，已暂停系统自动睡眠')
    expect(trayKeepAwakeLabel({ ...idle, tools: ['Claude Code', 'Gemini CLI'], installing: true })).toBe('AI 工具正在运行，已暂停系统自动睡眠')
    expect(trayKeepAwakeLabel({ ...idle, tools: ['Claude Code'], remoteControl: true })).toBe('Claude Code 正在运行，已暂停系统自动睡眠')
    expect(trayKeepAwakeLabel({ ...idle, remoteControl: true, installing: true, downloadingUpdate: true })).toBe('遥控已开启，已暂停系统自动睡眠')
    expect(trayKeepAwakeLabel({ ...idle, installing: true, downloadingUpdate: true })).toBe('正在安装，已暂停系统自动睡眠')
    expect(trayKeepAwakeLabel({ ...idle, downloadingUpdate: true })).toBe('正在下载星芒新版本，已暂停系统自动睡眠')
  })

  it('shows a greyed-out line under the open entry and at the end of the tooltip, and drops both once sleep is given back', () => {
    const { controller, runtime, handle } = fixture()
    const line = 'Claude Code 正在运行，已暂停系统自动睡眠'
    controller.updateSnapshot({ installedTools: [], balanceUsd: 8, subscriptionLabel: '剩余 USD 9.00 · 10月3日到期', keepAwakeLabel: line })
    const menu = vi.mocked(runtime.buildMenu).mock.calls.at(-1)![0]
    expect(menu[0].label).toBe('打开星芒AI管理工具')
    expect(menu[1]).toEqual({ label: line, enabled: false })
    expect(menu[2].type).toBe('separator')
    expect(handle.setToolTip).toHaveBeenLastCalledWith(`星芒AI管理工具\n余额：USD 8.00\n订阅：剩余 USD 9.00 · 10月3日到期\n${line}`)
    controller.updateSnapshot({ installedTools: [], balanceUsd: 8, keepAwakeLabel: null })
    const after = vi.mocked(runtime.buildMenu).mock.calls.at(-1)![0]
    expect(after[1].type).toBe('separator')
    expect(after.some((entry) => entry.label?.includes('已暂停系统自动睡眠'))).toBe(false)
    expect(handle.setToolTip).toHaveBeenLastCalledWith('星芒AI管理工具\n余额：USD 8.00')
  })
})

describe('application tray remote-control switch', () => {
  it('omits both phone actions from the installed 1.0 menu even with a previously paired device', () => {
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onRemoteControlOn: vi.fn(), onRemoteControlOff: vi.fn() }
    const mode = resolveRemoteControlMode('1.0', true)
    for (const on of [false, true]) {
      const items = buildApplicationTrayMenu({ installedTools: [], ...resolveRemoteTrayState(mode, on, true) }, actions, vi.fn())
      const labels = items.map(({ label }) => label)
      expect(labels).toContain('设置')
      expect(labels).not.toContain('开启遥控')
      expect(labels).not.toContain('关闭遥控')
    }
  })

  it('offers a clickable way to switch phone remote control off right under the keep-awake line while a channel is on', () => {
    const off = vi.fn()
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onRemoteControlOff: off }
    const menu = buildApplicationTrayMenu({ installedTools: [], keepAwakeLabel: '遥控已开启，已暂停系统自动睡眠', remoteControlOn: true }, actions, (action) => { void action() })
    expect(menu.slice(0, 4).map((entry) => entry.label ?? entry.type))
      .toEqual(['打开星芒AI管理工具', '遥控已开启，已暂停系统自动睡眠', '关闭遥控', 'separator'])
    expect(menu[2].enabled).not.toBe(false)
    click(menu, '关闭遥控')
    expect(off).toHaveBeenCalledOnce()
  })

  // 灰字同一时间只说一件：终端里的工具在干活时说的是那件，遥控照样开着，关它的那一项不能跟着不见。
  it('keeps the switch while the keep-awake line is talking about something else', () => {
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onRemoteControlOff: vi.fn() }
    const busy = buildApplicationTrayMenu({ installedTools: [], keepAwakeLabel: 'Claude Code 正在运行，已暂停系统自动睡眠', remoteControlOn: true }, actions, () => undefined)
    expect(busy.map((entry) => entry.label)).toContain('关闭遥控')
    const needsLogin = buildApplicationTrayMenu({ installedTools: [], keepAwakeLabel: null, remoteControlOn: true }, actions, () => undefined)
    expect(needsLogin.slice(0, 3).map((entry) => entry.label ?? entry.type)).toEqual(['打开星芒AI管理工具', '关闭遥控', 'separator'])
  })

  it('leaves the switch out when nothing is on or nothing is wired to switch it off', () => {
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn() }
    const labels = (snapshot: ApplicationTraySnapshot, wired: boolean) => buildApplicationTrayMenu(snapshot, wired ? { ...actions, onRemoteControlOff: vi.fn() } : actions, () => undefined).map((entry) => entry.label)
    expect(labels({ installedTools: [] }, true)).not.toContain('关闭遥控')
    expect(labels({ installedTools: [], remoteControlOn: false }, true)).not.toContain('关闭遥控')
    expect(labels({ installedTools: [], remoteControlOn: true }, false)).not.toContain('关闭遥控')
  })

  // YF-8：都关着、文件夹和配对过的人都齐了时，托盘里能直接打开，不用进设置翻到最底下。
  it('offers to switch phone remote control on in the same place once everything is set up and nothing is on', () => {
    const on = vi.fn()
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onRemoteControlOff: vi.fn(), onRemoteControlOn: on }
    const menu = buildApplicationTrayMenu({ installedTools: [], keepAwakeLabel: null, remoteControlReady: true }, actions, (action) => { void action() })
    expect(menu.slice(0, 3).map((entry) => entry.label ?? entry.type)).toEqual(['打开星芒AI管理工具', '开启遥控', 'separator'])
    expect(menu[1].enabled).not.toBe(false)
    expect(menu.map((entry) => entry.label)).not.toContain('关闭遥控')
    click(menu, '开启遥控')
    expect(on).toHaveBeenCalledOnce()
    // 开着时只给关的那一项，齐不齐都一样。
    const running = buildApplicationTrayMenu({ installedTools: [], remoteControlOn: true, remoteControlReady: true }, actions, () => undefined).map((entry) => entry.label)
    expect(running).toContain('关闭遥控')
    expect(running).not.toContain('开启遥控')
  })

  it('leaves the switch-on item out until everything is set up, or when nothing is wired to it', () => {
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn() }
    const labels = (snapshot: ApplicationTraySnapshot, wired: boolean) => buildApplicationTrayMenu(snapshot, wired ? { ...actions, onRemoteControlOn: vi.fn() } : actions, () => undefined).map((entry) => entry.label)
    expect(labels({ installedTools: [] }, true)).not.toContain('开启遥控')
    expect(labels({ installedTools: [], remoteControlReady: false }, true)).not.toContain('开启遥控')
    expect(labels({ installedTools: [], remoteControlReady: true }, false)).not.toContain('开启遥控')
  })

  it('reports a failed switch-off through the tray error path and drops the item once the tray snapshot says it is off', async () => {
    const failure = new Error('飞书断开失败')
    const { controller, runtime, options } = fixture({ onRemoteControlOff: vi.fn(async () => { throw failure }) })
    controller.updateSnapshot({ installedTools: [], remoteControlOn: true })
    click(vi.mocked(runtime.buildMenu).mock.calls.at(-1)![0], '关闭遥控')
    await vi.waitFor(() => expect(options.onError).toHaveBeenCalledWith(failure))
    controller.updateSnapshot({ installedTools: [], remoteControlOn: false })
    expect(vi.mocked(runtime.buildMenu).mock.calls.at(-1)![0].map((entry) => entry.label)).not.toContain('关闭遥控')
  })

  it('adds UI switch item right before the quit separator only when both label and handler are provided', () => {
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn() }
    const withoutSwitch = buildApplicationTrayMenu({ installedTools: [] }, actions, () => undefined)
    expect(withoutSwitch.map((entry) => entry.label)).not.toContain('切回经典界面')

    const onlyLabel = buildApplicationTrayMenu({ installedTools: [] }, { ...actions, uiSwitchLabel: '切回经典界面' }, () => undefined)
    expect(onlyLabel.map((entry) => entry.label)).not.toContain('切回经典界面')

    const onSwitchUi = vi.fn()
    const run = vi.fn((action: () => unknown) => { void action() })
    const withSwitch = buildApplicationTrayMenu(
      { installedTools: [] },
      { ...actions, uiSwitchLabel: '切回经典界面', onSwitchUi },
      run,
    )
    const labels = withSwitch.map((entry) => entry.label ?? entry.type)
    const settingsIdx = labels.indexOf('设置')
    const switchIdx = labels.indexOf('切回经典界面')
    const quitIdx = labels.indexOf('退出')
    expect(switchIdx).toBe(settingsIdx + 1)
    expect(labels[switchIdx + 1]).toBe('separator')
    expect(quitIdx).toBe(switchIdx + 2)

    click(withSwitch, '切回经典界面')
    expect(run).toHaveBeenCalledOnce()
    expect(onSwitchUi).toHaveBeenCalledOnce()
  })
})
