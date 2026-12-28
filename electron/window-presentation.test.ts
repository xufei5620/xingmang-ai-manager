import fs from 'node:fs'
import path from 'node:path'
import type { BaseWindow, KeyboardEvent as MenuKeyboardEvent, MenuItem } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { readMainWiringSource } from './bootstrap/main-source.test-support'
import { ipcEventChannels } from './ipc-contract'
import {
  applyWindowTheme,
  assetMenuFailureDialog,
  buildMacApplicationMenuTemplate,
  closeDecisionDialogText,
  legacyWindowChrome,
  platformWindowOptions,
  rendererCrashRecoveryDetail,
  resolveWindowPalette,
  setWindowChrome,
  startupFailureMessage,
  titleBarOverlayHeight,
  v4WindowChrome,
  windowIconFileName,
} from './window-presentation'

const palette = {
  background: '#17191b',
  titleBar: '#202426',
  symbol: '#eef1f2',
}

describe('platform window presentation', () => {
  it('uses the native inset titlebar, aligned traffic lights, and app icon behavior on macOS', () => {
    expect(platformWindowOptions('darwin', palette, '/app/windows-icon.png')).toEqual({
      autoHideMenuBar: false,
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 16, y: 14 },
    })
  })

  it('preserves the hidden overlay and explicit icon on Windows', () => {
    expect(platformWindowOptions('win32', palette, '/app/windows-icon.png')).toEqual({
      autoHideMenuBar: true,
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color: '#202426',
        symbolColor: '#eef1f2',
        height: 36,
      },
      icon: '/app/windows-icon.png',
    })
  })

  it('gives Linux a PNG window icon, because nativeImage cannot decode .ico there', () => {
    expect(windowIconFileName('win32')).toBe('favicon.ico')
    expect(windowIconFileName('darwin')).toBe('favicon.ico')
    expect(windowIconFileName('linux')).toBe('app-icon.png')
    expect(platformWindowOptions('linux', palette, '/app/app-icon.png')).toMatchObject({ titleBarStyle: 'hidden', icon: '/app/app-icon.png' })
  })

  it('tells each system where to quit from after the window kept crashing', () => {
    expect(rendererCrashRecoveryDetail('win32')).toBe('可再次尝试重新加载。如仍为空白，请通过任务栏右下角的星芒图标退出软件后重新打开，并在「反馈与客服」页提交问题。正在进行的安装、下载和已保存的设置均不受影响。')
    expect(rendererCrashRecoveryDetail('darwin')).toBe('可再次尝试重新加载。如仍为空白，请通过屏幕顶部菜单栏的星芒图标退出软件后重新打开，并在「反馈与客服」页提交问题。正在进行的安装、下载和已保存的设置均不受影响。')
    const linux = rendererCrashRecoveryDetail('linux')
    expect(linux).not.toContain('右下角')
    expect(linux).toContain('从应用菜单重新打开')
    expect(linux).toContain('点击「退出」')
  })

  it('does not apply a titlebar overlay while changing the macOS window theme', () => {
    const target = {
      setBackgroundColor: vi.fn(),
      setTitleBarOverlay: vi.fn(),
    }

    applyWindowTheme(target, palette, 'darwin')

    expect(target.setBackgroundColor).toHaveBeenCalledWith('#17191b')
    expect(target.setTitleBarOverlay).not.toHaveBeenCalled()
  })

  it('leaves the overlay height to the zoom when the Windows theme changes', () => {
    const target = { setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn() }
    applyWindowTheme(target, palette, 'win32')
    expect(target.setTitleBarOverlay).toHaveBeenCalledWith({ color: '#202426', symbolColor: '#eef1f2' })
  })
})

describe('window chrome per renderer', () => {
  it('keeps the legacy 36 high title bar and colours until the v4 renderer takes over', () => {
    setWindowChrome(legacyWindowChrome)
    expect(titleBarOverlayHeight(1)).toBe(36)
    expect(resolveWindowPalette('dark')).toEqual({ background: '#17191b', titleBar: '#202426', symbol: '#eef1f2' })
  })

  it('lines the window buttons up with the 44 high v4 top bar at every zoom', () => {
    setWindowChrome(v4WindowChrome)
    try {
      expect(titleBarOverlayHeight(1)).toBe(44)
      expect(titleBarOverlayHeight(0.9)).toBe(40)
      expect(titleBarOverlayHeight(1.1)).toBe(48)
      expect(platformWindowOptions('win32', resolveWindowPalette('dark'), '/app/windows-icon.png').titleBarOverlay).toEqual({ color: '#101116', symbolColor: '#A9AFBA', height: 44 })
      expect(resolveWindowPalette('light')).toEqual({ background: '#F6F3EC', titleBar: '#FBFAF6', symbol: '#46566E' })
      expect(resolveWindowPalette('dark', true)).toEqual({ background: '#030304', titleBar: '#07080A', symbol: '#E6E8EC' })
      expect(resolveWindowPalette('light', true)).toEqual({ background: '#FFFFFF', titleBar: '#FFFFFF', symbol: '#17243A' })
    } finally {
      setWindowChrome(legacyWindowChrome)
    }
  })

  it('takes the v4 colours from the same tokens the top bar paints with', () => {
    const tokens = fs.readFileSync(path.join(__dirname, '..', 'ui-spec', 'tokens.css'), 'utf8')
    for (const theme of ['dark', 'light'] as const) {
      const block = tokens.slice(tokens.indexOf(`[data-theme="${theme}"] {`))
      const value = (name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(block)?.[1].trim()
      expect(v4WindowChrome.palettes[theme]).toEqual({ background: value('--win'), titleBar: value('--bg'), symbol: value('--text-2') })
    }
  })
})

describe('macOS application menu', () => {
  it.each(['切回经典界面', '切回 1.0 新界面'])('offers %s directly without a tray icon or an account', (label) => {
    const onSwitch = vi.fn()
    const navigate = vi.fn()
    const menu = buildMacApplicationMenuTemplate('星芒AI管理工具', navigate, vi.fn(), { label, onSwitch })[0].submenu
    const items = Array.isArray(menu) ? menu : []
    const switches = items.filter((item) => item.label === label)
    expect(switches).toHaveLength(1)
    expect(switches[0].enabled).not.toBe(false)
    ;(switches[0].click as () => void)()
    expect(onSwitch).toHaveBeenCalledOnce()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('contains standard App, Edit, View and Window role groups', () => {
    const template = buildMacApplicationMenuTemplate('星芒AI管理工具', vi.fn(), vi.fn())

    expect(template.map((item) => item.label)).toEqual([
      '星芒AI管理工具',
      '编辑',
      '显示',
      '窗口',
    ])

    const roles = template.map((item) => (
      Array.isArray(item.submenu)
        ? item.submenu.flatMap((child) => child.role ? [child.role] : [])
        : []
    ))
    expect(roles[0]).toEqual(expect.arrayContaining([
      'about', 'services', 'hide', 'hideOthers', 'unhide', 'quit',
    ]))
    expect(roles[1]).toEqual(expect.arrayContaining([
      'undo', 'redo', 'cut', 'copy', 'paste', 'selectAll',
    ]))
    expect(roles[2]).toEqual(['togglefullscreen'])
    expect(roles[3]).toEqual(expect.arrayContaining(['minimize', 'zoom', 'close', 'front']))
  })

  it('lets Command-W close the focused window through the native close role', () => {
    const template = buildMacApplicationMenuTemplate('星芒AI管理工具', vi.fn(), vi.fn())
    const windowMenu = template.find((item) => item.label === '窗口')?.submenu
    const close = Array.isArray(windowMenu)
      ? windowMenu.find((item) => item.role === 'close')
      : undefined

    expect(close?.label).toBe('关闭窗口')
    // The role supplies Command-W and routes through BrowserWindow 'close',
    // so the main window's close prompt and the canvas save-before-close both
    // still run. A click handler or custom accelerator would bypass that.
    expect(close?.accelerator).toBeUndefined()
    expect(close?.click).toBeUndefined()
  })

  it('gives every role item a Chinese label so no built-in English name shows', () => {
    const template = buildMacApplicationMenuTemplate('星芒AI管理工具', vi.fn(), vi.fn())
    const roleItems = template.flatMap((item) => (
      Array.isArray(item.submenu) ? item.submenu.filter((child) => child.role) : []
    ))

    expect(roleItems.map((item) => [item.role, item.label])).toEqual([
      ['about', '关于星芒AI管理工具'],
      ['services', '服务'],
      ['hide', '隐藏星芒AI管理工具'],
      ['hideOthers', '隐藏其他'],
      ['unhide', '全部显示'],
      ['quit', '退出星芒AI管理工具'],
      ['undo', '撤销'],
      ['redo', '重做'],
      ['cut', '剪切'],
      ['copy', '复制'],
      ['paste', '粘贴'],
      ['selectAll', '全选'],
      ['togglefullscreen', '切换全屏'],
      ['minimize', '最小化'],
      ['zoom', '缩放'],
      ['close', '关闭窗口'],
      ['front', '前置全部窗口'],
    ])
    for (const item of roleItems) expect(item.accelerator).toBeUndefined()
  })

  // 深查 TR-3：resetZoom / zoomIn / zoomOut 改的是 Chromium 自带缩放，绕开「界面缩放」设置，
  // 画布窗口里还会把整个界面缩放。三项改成自己接点击，把当时在前面的窗口一起交出去。
  it('hands the View zoom commands and the focused window to the interface-scale handler instead of Chromium zoom', () => {
    const onUiScale = vi.fn()
    const view = buildMacApplicationMenuTemplate('星芒AI管理工具', vi.fn(), onUiScale)[2].submenu
    const items = Array.isArray(view) ? view : []
    expect(items.map((item) => item.label ?? item.type)).toEqual(['实际大小', '放大', '缩小', 'separator', '切换全屏'])
    const zoom = items.slice(0, 3)
    for (const item of zoom) expect(item.role).toBeUndefined()
    expect(zoom.map((item) => item.accelerator)).toEqual(['CmdOrCtrl+0', 'CmdOrCtrl+Plus', 'CmdOrCtrl+-'])

    const focused = { id: 7 } as unknown as BaseWindow
    const menuItem = {} as unknown as MenuItem
    const keyboard = {} as unknown as MenuKeyboardEvent
    for (const item of zoom) item.click?.(menuItem, focused, keyboard)
    zoom[1].click?.(menuItem, undefined, keyboard)
    expect(onUiScale.mock.calls).toEqual([
      ['reset', focused],
      ['larger', focused],
      ['smaller', focused],
      ['larger', undefined],
    ])
  })

  it('routes the Settings command through the typed renderer navigation target', () => {
    const send = vi.fn()
    const template = buildMacApplicationMenuTemplate(
      '星芒AI管理工具',
      (target) => send(ipcEventChannels.onNavigate, target),
      vi.fn(),
    )
    const appMenu = template[0].submenu
    const settings = Array.isArray(appMenu)
      ? appMenu.find((item) => item.label === '设置…')
      : undefined

    expect(settings?.accelerator).toBe('CmdOrCtrl+,')
    expect(settings?.click).toBeTypeOf('function')
    ;(settings?.click as (() => void))()
    expect(send).toHaveBeenCalledWith('navigation:open-page', 'settings')
  })

  // 决定单 D31：应用名菜单里加「检查更新…」，跳到设置里的版本更新；省略号用 Mac 惯用的「…」。
  it('offers Check for Updates right under About and opens the update card in settings', () => {
    const navigate = vi.fn()
    const appMenu = buildMacApplicationMenuTemplate('星芒AI管理工具', navigate, vi.fn())[0].submenu
    const items = Array.isArray(appMenu) ? appMenu : []
    expect(items.map((item) => item.label ?? item.type)).toEqual([
      '关于星芒AI管理工具', '检查更新…', 'separator', '设置…', 'separator', '服务', 'separator',
      '隐藏星芒AI管理工具', '隐藏其他', '全部显示', 'separator', '退出星芒AI管理工具',
    ])
    const check = items.find((item) => item.label === '检查更新…')
    expect(check?.role).toBeUndefined()
    expect(check?.accelerator).toBeUndefined()
    ;(check?.click as (() => void))()
    expect(navigate).toHaveBeenCalledWith('updates')
    expect(items.some((item) => item.label?.includes('...'))).toBe(false)
  })
})

describe('close decision dialog', () => {
  it('uses the 1.0 close title for all four close prompts and keeps the classic name', () => {
    const main = readMainWiringSource()
    expect(main).toContain("const closeTitle = uiShell.activeUi === '1.0' ? '关闭星芒 AI' : '关闭星芒AI管理工具'")
    expect(main.match(/title: closeTitle,/g)).toHaveLength(4)
  })

  // 决定单 D30：Mac 上把「托盘」说成菜单栏，Windows、Linux 不变。
  it('calls hiding the window "收到菜单栏" on macOS and keeps the tray wording elsewhere', () => {
    expect(closeDecisionDialogText('darwin', true)).toEqual({
      detail: '收到菜单栏会保留正在执行的任务。强制退出会中断正在执行的任务。已保存的草稿会保留，尚未保存的内容可能丢失。',
      buttons: ['收到菜单栏', '强制退出程序', '返回'],
    })
    for (const platform of ['win32', 'linux'] as const) {
      expect(closeDecisionDialogText(platform, true)).toEqual({
        detail: '缩到托盘会保留正在执行的任务。强制退出会中断正在执行的任务。已保存的草稿会保留，尚未保存的内容可能丢失。',
        buttons: ['缩到托盘', '强制退出程序', '返回'],
      })
    }
  })

  it('says first what quitting would lose, and changes nothing else about the question', () => {
    const lost = '有 2 个画布还没存上，退出后就没了，请先回去存好。'
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      for (const trayReady of [true, false]) {
        const usual = closeDecisionDialogText(platform, trayReady)
        expect(closeDecisionDialogText(platform, trayReady, lost)).toEqual({ detail: `${lost}\n${usual.detail}`, buttons: usual.buttons })
        expect(closeDecisionDialogText(platform, trayReady, null)).toEqual(usual)
      }
    }
  })

  it('offers only quit and back when there is nowhere to hide the window', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(closeDecisionDialogText(platform, false)).toEqual({
        detail: '系统托盘不可用。强制退出会中断正在执行的任务。已保存的草稿会保留，尚未保存的内容可能丢失。',
        buttons: ['强制退出程序', '返回'],
      })
    }
  })
})

describe('startup failure presentation', () => {
  it.each([
    ['win32', '主程序初始化失败，Windows 未返回错误详情'],
    ['darwin', '主程序初始化失败，macOS 未返回错误详情'],
    ['linux', '主程序初始化失败，当前系统未返回错误详情'],
  ] as const)('names the active platform when startup fails without an error message', (platform, expected) => {
    expect(startupFailureMessage(new Error('   '), platform)).toBe(expected)
    expect(startupFailureMessage(null, platform)).toBe(expected)
  })

  it('preserves a non-empty Error message after trimming it', () => {
    expect(startupFailureMessage(new Error('  initialization failed  '), 'darwin'))
      .toBe('initialization failed')
  })
})

describe('asset menu failure presentation', () => {
  it('does not put an English file error carrying the user name in the dialog', () => {
    // 图片被挪走、删掉以后再点「复制图片」「图片另存为」「在文件夹中显示」，open 抛的就是这句。
    const missing = Object.assign(
      new Error("ENOENT: no such file or directory, open 'C:\\Users\\张三\\Documents\\星芒AI\\output\\user-7\\2026-10-04\\xingmang-1.png'"),
      { code: 'ENOENT' },
    )
    expect(assetMenuFailureDialog('image', missing)).toEqual({ title: '图片操作失败', message: '无法完成图片操作' })
    expect(assetMenuFailureDialog('video', new Error("EBUSY: resource busy or locked, open '/Users/张三/Documents/星芒AI/output/user-7/2026-10-04/xingmang-1.mp4'")))
      .toEqual({ title: '视频操作失败', message: '无法完成视频操作' })
    expect(assetMenuFailureDialog('audio', new Error("EPERM: operation not permitted, open 'C:\\Users\\alice\\Documents\\xingmang-1.mp3'")))
      .toEqual({ title: '音频操作失败', message: '无法完成音频操作' })
  })

  it('keeps the Chinese sentences the main process writes itself', () => {
    for (const message of [
      '账号已切换，请重新打开图片菜单',
      '账号已切换，已停止图片操作',
      '图片另存失败，请检查目标目录写入权限',
      'AI 图片资产文件在读取前发生变化',
    ]) {
      expect(assetMenuFailureDialog('image', new Error(message))).toEqual({ title: '图片操作失败', message })
    }
    // 文件在外面被删了时作品库说的那句（D37），右键菜单里点了也原样说。
    expect(assetMenuFailureDialog('video', new Error('该视频已不在本机，可能已被移动或删除。')).message).toBe('该视频已不在本机，可能已被移动或删除。')
    expect(assetMenuFailureDialog('image', new Error('该图片已不在本机，可能已被移动或删除。')).message).toBe('该图片已不在本机，可能已被移动或删除。')
    expect(assetMenuFailureDialog('audio', new Error('音频另存失败，请检查目标目录写入权限')).message).toBe('音频另存失败，请检查目标目录写入权限')
  })

  it('falls back when the failure is not an Error or says nothing', () => {
    expect(assetMenuFailureDialog('image', new Error('   ')).message).toBe('无法完成图片操作')
    expect(assetMenuFailureDialog('video', '无法读取')).toEqual({ title: '视频操作失败', message: '无法完成视频操作' })
    expect(assetMenuFailureDialog('audio', null)).toEqual({ title: '音频操作失败', message: '无法完成音频操作' })
  })

  it('is how main.ts fills every image, video and audio menu error box', () => {
    // 接线一断（哪个菜单又把 error.message 直接塞进错误框），英文原话和用户名就又上屏了。
    const main = readMainWiringSource()
    for (const source of ['ai-chat', 'canvas']) {
      for (const mediaType of ['image', 'video', 'audio']) {
        expect(main).toContain(`item.run().catch((error) => showAssetMenuFailure('${source}', '${mediaType}', item.id, error))`)
      }
    }
    expect(main).not.toMatch(/showErrorBox\([^)]*error\.message/)
  })
})

describe('1.0 UI custom window chrome', () => {
  it('defines light and dark palettes with zero titleBarHeight', async () => {
    const { v1WindowChrome } = await import('./window-presentation')
    expect(v1WindowChrome).toEqual({
      titleBarHeight: 0,
      palettes: {
        light: { background: '#edf2f8', titleBar: '#edf2f8', symbol: '#1c2434' },
        dark: { background: '#0f1928', titleBar: '#0f1928', symbol: '#e4eaf6' },
      },
    })
  })

  it('uses frameless chrome without titleBarOverlay on Windows/Linux and adjusts trafficLightPosition on macOS', async () => {
    const { v1WindowChrome, platformWindowOptions } = await import('./window-presentation')
    for (const platform of ['win32', 'linux'] as const) {
      const options = platformWindowOptions(platform, v1WindowChrome.palettes.light, 'app.ico', { customWindowButtons: true })
      expect(options).toEqual({
        autoHideMenuBar: true,
        frame: false,
        icon: 'app.ico',
      })
      expect(options.titleBarOverlay).toBeUndefined()
    }

    const macOptions = platformWindowOptions('darwin', v1WindowChrome.palettes.dark, 'app.icns', { customWindowButtons: true })
    expect(macOptions).toEqual({
      autoHideMenuBar: false,
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 20, y: 16 },
    })
  })

  it('never calls setTitleBarOverlay on applyWindowTheme when customWindowButtons is enabled', async () => {
    const { v1WindowChrome, applyWindowTheme } = await import('./window-presentation')
    const setBackgroundColor = vi.fn()
    const setTitleBarOverlay = vi.fn()
    applyWindowTheme(
      { setBackgroundColor, setTitleBarOverlay },
      v1WindowChrome.palettes.dark,
      'win32',
      { customWindowButtons: true },
    )
    expect(setBackgroundColor).toHaveBeenCalledWith('#0f1928')
    expect(setTitleBarOverlay).not.toHaveBeenCalled()
  })
})
