import type { BaseWindow, BrowserWindowConstructorOptions, MenuItemConstructorOptions } from 'electron'
import { isChineseSentence } from './chinese-sentence'
import type { RendererNavigationTarget, UiScaleShortcut } from './ipc-contract'

export interface WindowThemePalette {
  background: string
  titleBar: string
  symbol: string
}

export interface ThemeableWindow {
  setBackgroundColor(color: string): void
  setTitleBarOverlay(options: {
    color?: string
    symbolColor?: string
    height?: number
  }): void
}

/**
 * Windows/Linux 右上角那三颗系统按钮画在多高的一条里、什么颜色，窗口没画出来之前的底色是什么。
 * 两套界面不一样：旧回滚界面是单独一条 36 高的标题栏；v4 新界面把标题栏并进了 44 高的顶栏，
 * 按钮那一块的底色要和顶栏（--bg）一样，按钮图标用 --text-2，窗口底色是 --win（ui-spec/tokens.css）。
 */
export interface WindowChrome {
  titleBarHeight: number
  palettes: Record<'light' | 'dark', WindowThemePalette>
  highContrastPalettes?: Record<'light' | 'dark', WindowThemePalette>
}

export const legacyWindowChrome: WindowChrome = {
  titleBarHeight: 36,
  palettes: {
    dark: { background: '#17191b', titleBar: '#202426', symbol: '#eef1f2' },
    light: { background: '#f4f6f9', titleBar: '#ffffff', symbol: '#29333a' },
  },
}

export const v4WindowChrome: WindowChrome = {
  titleBarHeight: 44,
  palettes: {
    dark: { background: '#0D0E12', titleBar: '#101116', symbol: '#A9AFBA' },
    light: { background: '#F6F3EC', titleBar: '#FBFAF6', symbol: '#46566E' },
  },
  highContrastPalettes: {
    dark: { background: '#030304', titleBar: '#07080A', symbol: '#E6E8EC' },
    light: { background: '#FFFFFF', titleBar: '#FFFFFF', symbol: '#17243A' },
  },
}

export const v1WindowChrome: WindowChrome = {
  titleBarHeight: 0,
  palettes: {
    light: { background: '#edf2f8', titleBar: '#edf2f8', symbol: '#1c2434' },
    dark: { background: '#0f1928', titleBar: '#0f1928', symbol: '#e4eaf6' },
  },
}

export interface PlatformWindowChromeOptions {
  readonly customWindowButtons?: boolean
}

// 新界面在 desktop-entry 里、主窗口建出来之前换过来；只跑旧回滚界面时一直是旧的那套。
let windowChrome = legacyWindowChrome

export function setWindowChrome(chrome: WindowChrome): void {
  windowChrome = chrome
}

export function resolveWindowPalette(theme: 'light' | 'dark', highContrast = false): WindowThemePalette {
  if (highContrast && windowChrome.highContrastPalettes) return windowChrome.highContrastPalettes[theme]
  return windowChrome.palettes[theme]
}

/** 按界面缩放算出那一条的实际高度：界面放大到 110%，按钮那一条也跟着高，和顶栏对齐。 */
export function titleBarOverlayHeight(zoom: number): number {
  return Math.round(windowChrome.titleBarHeight * zoom)
}

export function startupFailureMessage(error: unknown, platform: NodeJS.Platform): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim()
  if (platform === 'win32') return '主程序初始化失败，Windows 未返回错误详情'
  if (platform === 'darwin') return '主程序初始化失败，macOS 未返回错误详情'
  return '主程序初始化失败，当前系统未返回错误详情'
}

export type AssetMenuMediaType = 'image' | 'video' | 'audio'

const assetMenuFailureText: Record<AssetMenuMediaType, { title: string; fallback: string }> = {
  image: { title: '图片操作失败', fallback: '无法完成图片操作' },
  video: { title: '视频操作失败', fallback: '无法完成视频操作' },
  audio: { title: '音频操作失败', fallback: '无法完成音频操作' },
}

// AI 图片、视频、音频的系统菜单（「更多操作」、右键，画布里右键素材也是它）先弹出来，点了某一项
// 才去读文件。文件被挪走、删掉或被别的程序占着时，Node 的原话是英文，还带着完整路径和用户名
// （ENOENT: no such file or directory, open 'C:\Users\张三\…'），以前原样当错误框正文（第三十六批 A）。
// 主进程自己抛的中文（「账号已切换，请重新打开图片菜单」）照原样，其余换成兜底句，原话由调用处记进运行日志。
export function assetMenuFailureDialog(mediaType: AssetMenuMediaType, error: unknown): { title: string; message: string } {
  const { title, fallback } = assetMenuFailureText[mediaType]
  const message = error instanceof Error ? error.message.trim() : ''
  return { title, message: message && isChineseSentence(message) ? message : fallback }
}

// Linux 的 nativeImage 解不开 .ico，给它 .ico 窗口和任务栏就只剩一个空白方块；画布窗口
// 早就用 PNG 了。macOS 不看窗口图标（Dock 另设），Windows 照旧用多尺寸的 .ico。
export function windowIconFileName(platform: NodeJS.Platform): string {
  return platform === 'win32' || platform === 'darwin' ? 'favicon.ico' : 'app-icon.png'
}

// Linux 上不一定有托盘（linux-tray-host.ts），窗口一关软件就退了；有托盘时关窗只是藏起来，
// 得先从托盘菜单退出，否则重新打开拿到的还是那个空白窗口。
export function rendererCrashRecoveryDetail(platform: NodeJS.Platform): string {
  const restart = platform === 'darwin'
    ? '通过屏幕顶部菜单栏的星芒图标退出软件后重新打开'
    : platform === 'win32'
      ? '通过任务栏右下角的星芒图标退出软件后重新打开'
      : '关闭窗口后从应用菜单重新打开（如屏幕顶部或任务栏上有星芒图标，请先在其菜单中点击「退出」）'
  return `可再次尝试重新加载。如仍为空白，请${restart}，并在「反馈与客服」页提交问题。正在进行的安装、下载和已保存的设置均不受影响。`
}

export interface CloseDecisionDialogText {
  detail: string
  /** 有托盘时是「收起、强制退出、返回」三颗，没有时是「强制退出、返回」两颗；main.ts 按这个顺序认按钮。 */
  buttons: string[]
}

// Mac 上没有「托盘」这个说法，同一个图标在屏幕顶部的菜单栏里（深查 TR-5、决定单 D30）；Windows、Linux 照旧。
// notKept 是退出就没了的东西，放在最前面；没有时这个框一个字都不变。
export function closeDecisionDialogText(platform: NodeJS.Platform, trayReady: boolean, notKept: string | null = null): CloseDecisionDialogText {
  const text = usualCloseDecisionText(platform, trayReady)
  return notKept === null ? text : { ...text, detail: `${notKept}\n${text.detail}` }
}

function usualCloseDecisionText(platform: NodeJS.Platform, trayReady: boolean): CloseDecisionDialogText {
  const warning = '强制退出会中断正在执行的任务。已保存的草稿会保留，尚未保存的内容可能丢失。'
  if (!trayReady) return { detail: `系统托盘不可用。${warning}`, buttons: ['强制退出程序', '返回'] }
  return platform === 'darwin'
    ? { detail: `收到菜单栏会保留正在执行的任务。${warning}`, buttons: ['收到菜单栏', '强制退出程序', '返回'] }
    : { detail: `缩到托盘会保留正在执行的任务。${warning}`, buttons: ['缩到托盘', '强制退出程序', '返回'] }
}

export function platformWindowOptions(
  platform: NodeJS.Platform,
  palette: WindowThemePalette,
  windowIcon: string,
  options?: PlatformWindowChromeOptions,
): Pick<
  BrowserWindowConstructorOptions,
  'autoHideMenuBar' | 'frame' | 'titleBarStyle' | 'titleBarOverlay' | 'trafficLightPosition' | 'icon'
> {
  if (options?.customWindowButtons) {
    if (platform === 'darwin') {
      return {
        autoHideMenuBar: false,
        titleBarStyle: 'hiddenInset',
        trafficLightPosition: { x: 20, y: 16 },
      }
    }
    return {
      autoHideMenuBar: true,
      frame: false,
      icon: windowIcon,
    }
  }
  if (platform === 'darwin') {
    return {
      autoHideMenuBar: false,
      titleBarStyle: 'hiddenInset',
      // 与 44px 顶栏/侧栏顶部视觉垂直居中对齐（原生三颗红绿灯高约 12px，y=14 居中舒展不压边）。
      trafficLightPosition: { x: 16, y: 14 },
    }
  }
  return {
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: palette.titleBar,
      symbolColor: palette.symbol,
      height: titleBarOverlayHeight(1),
    },
    icon: windowIcon,
  }
}

export function applyWindowTheme(
  target: ThemeableWindow,
  palette: WindowThemePalette,
  platform: NodeJS.Platform,
  options?: PlatformWindowChromeOptions,
): void {
  target.setBackgroundColor(palette.background)
  if (platform === 'darwin' || options?.customWindowButtons) return
  // 高度归缩放那一处管（titleBarOverlayHeight）：换深浅色时再写一个固定高度，110% 下按钮那一条会先缩回去一下。
  target.setTitleBarOverlay({
    color: palette.titleBar,
    symbolColor: palette.symbol,
  })
}

export interface MacMenuUiSwitch {
  readonly label: string
  onSwitch(): void
}

// A role item without a label shows Electron's built-in English name ("Undo",
// "Quit …", "Bring All to Front"). Labels keep the role, so accelerators and
// system behaviour stay the native ones; togglefullscreen's label is fixed
// (Electron never swaps it on state change), so it names the toggle.
export function buildMacApplicationMenuTemplate(
  appName: string,
  onNavigate: (target: RendererNavigationTarget) => void,
  onUiScale: (shortcut: UiScaleShortcut, focusedWindow: BaseWindow | undefined) => void,
  uiSwitch?: MacMenuUiSwitch,
): MenuItemConstructorOptions[] {
  return [
    {
      label: appName,
      submenu: [
        { role: 'about', label: `关于${appName}` },
        // Mac 用户习惯在应用名菜单里找检查更新（深查 TR-14、决定单 D31）：跳到设置里的版本更新，跟托盘那一项去同一处。
        { id: 'open-updates', label: '检查更新…', click: () => onNavigate('updates') },
        { type: 'separator' },
        {
          id: 'open-settings',
          label: '设置…',
          accelerator: 'CmdOrCtrl+,',
          click: () => onNavigate('settings'),
        },
        ...(uiSwitch ? [{ id: 'switch-ui', label: uiSwitch.label, click: uiSwitch.onSwitch }] : []),
        { type: 'separator' },
        { role: 'services', label: '服务' },
        { type: 'separator' },
        { role: 'hide', label: `隐藏${appName}` },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: `退出${appName}` },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '显示',
      // 不用 resetZoom / zoomIn / zoomOut 这三个 role（深查 TR-3）：它们改的是 Chromium 自带的缩放，
      // 主窗口里不存、设置页不变、拖一下窗口又弹回去；画布窗口里会把工具栏、文字整个缩放。
      // 改成自己接点击，在前面的是哪个窗口交给 main.ts 判断。快捷键照写原来那三个 role 的，
      // 主窗口里按键先被界面接住（useAppEntryPoints），不会再走到这里多算一步。
      submenu: [
        { label: '实际大小', accelerator: 'CmdOrCtrl+0', click: (_item, focusedWindow) => onUiScale('reset', focusedWindow) },
        { label: '放大', accelerator: 'CmdOrCtrl+Plus', click: (_item, focusedWindow) => onUiScale('larger', focusedWindow) },
        { label: '缩小', accelerator: 'CmdOrCtrl+-', click: (_item, focusedWindow) => onUiScale('smaller', focusedWindow) },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        // 没有这一项，⌘W 在主窗口和画布窗口里都没反应（深查 TR-2）。role 跟点左上角红点走同一个 close 事件：
        // 主窗口照设置里的 closeBehavior 走（问、收起或退出），画布照样先跟页面确认存好再关。别换成自己写的 click，那会绕开这两条。
        { role: 'close', label: '关闭窗口' },
        { type: 'separator' },
        { role: 'front', label: '前置全部窗口' },
      ],
    },
  ]
}
