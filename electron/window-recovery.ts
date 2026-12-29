import type { BrowserWindow } from 'electron'
import {
  calculateUiZoom, fitMainWindowHeight, mainWindowMinimumSize, resolveFittedWindowBounds, resolveRecoveredWindowBounds,
  type AppUiScale, type WindowBounds, type WindowControlLayout,
} from './window-preferences'

export type RecoverableWindow = Pick<
  BrowserWindow,
  'isDestroyed' | 'isFullScreen' | 'isMaximized' | 'isMinimized' | 'getBounds' | 'getNormalBounds' | 'setBounds' | 'setMinimumSize' | 'unmaximize' | 'maximize'
>
export type FittableWindow = Pick<
  BrowserWindow,
  'isDestroyed' | 'isFullScreen' | 'isMaximized' | 'isMinimized' | 'getBounds' | 'getMinimumSize' | 'setBounds'
>
// Electron 的 screen 结构上满足它；这里只读显示器编号与工作区。
export interface DisplayScreen {
  getAllDisplays(): ReadonlyArray<{ id: number; workArea: WindowBounds }>
  getPrimaryDisplay(): { id: number }
}

// 已经显示的窗口从快捷方式、托盘或通知再次唤出时未必有 show/restore。
// 只在这些明确的入口补一次，不监听普通 focus，否则客户在屏幕边上点一下也会挪。
const revealChecks = new WeakMap<BrowserWindow, () => void>()

// 系统缩放时可能只要挪位置，宽高恢复了也可能还放不回原处。自动调整也会触发保存，
// 只有还在这个位置和大小时才沿用原值；客户自己拖过以后就以新摆法为准。
const windowFits = new WeakMap<RecoverableWindow, { preferred: WindowBounds; fitted: WindowBounds }>()

function sameBounds(a: WindowBounds, b: WindowBounds): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

export function rememberWindowFit(window: RecoverableWindow, preferred: WindowBounds | undefined, fitted: WindowBounds): void {
  // 旧引导页留下的小窗口被扩大到下限时，应当保存补足后的尺寸。
  if (preferred && preferred.width >= fitted.width && preferred.height >= fitted.height && !sameBounds(preferred, fitted)) {
    windowFits.set(window, { preferred, fitted })
  } else {
    windowFits.delete(window)
  }
}

export function preferredWindowBounds(window: RecoverableWindow, current: WindowBounds): WindowBounds {
  const fit = windowFits.get(window)
  if (!fit) return current
  if (sameBounds(current, fit.fitted)) return fit.preferred
  windowFits.delete(window)
  return current
}

export function watchMainWindowRecovery(window: BrowserWindow, recover: () => void): void {
  let pending = false
  const requestCheck = () => {
    if (pending) return
    pending = true
    // 还原和显示可能在同一轮，等系统放好窗口再读最终位置。
    setImmediate(() => {
      pending = false
      if (!window.isDestroyed() && window.isVisible()) recover()
    })
  }
  revealChecks.set(window, requestCheck)
  window.on('show', requestCheck)
  window.on('restore', requestCheck)
  window.on('unmaximize', requestCheck)
  window.on('leave-full-screen', requestCheck)
}

export function revealMainWindow(window: BrowserWindow): void {
  if (window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
  revealChecks.get(window)?.()
}

type MenuBarWindow = Pick<BrowserWindow, 'isDestroyed' | 'isVisible' | 'isMinimized'>

/** ⌘Tab 也会激活应用。只认主动收到菜单栏的那一次，后台启动、安装时隐藏的窗口不动。 */
export function createMenuBarRecovery(
  main: MenuBarWindow, windows: () => readonly MenuBarWindow[], quitting: () => boolean, show: () => void,
) {
  let hidden = false
  let pending: ReturnType<typeof setImmediate> | undefined
  function cancel() {
    if (pending) clearImmediate(pending)
    pending = undefined
  }
  function reset() {
    hidden = false
    cancel()
  }
  return {
    hidden() { cancel(); hidden = true },
    reset,
    deactivated: cancel,
    activated() {
      if (!hidden || pending) return
      // 程序坞、付款页等也能带来激活。等这一轮原来的显示动作结束，再看有没有窗口。
      pending = setImmediate(() => {
        pending = undefined
        if (quitting() || main.isDestroyed() || main.isVisible() || main.isMinimized()) return
        if (windows().some(other => other !== main && !other.isDestroyed() && (other.isVisible() || other.isMinimized()))) return
        hidden = false
        show()
      })
    },
  }
}

/**
 * 把够不着的窗口挪回工作区；返回挪到了哪里，不用挪返回 null。
 *
 * 只在窗口马上要被看见（`show` / `restore`）或者正在被看见时调用：对隐藏窗口
 * `unmaximize()` 在 Windows 上会顺手把它显示出来。全屏窗口不动，那是系统在管。
 */
export function recoverOffscreenWindow(
  window: RecoverableWindow,
  screen: DisplayScreen,
  controls?: WindowControlLayout & { readUiScale?: () => AppUiScale | undefined },
): WindowBounds | null {
  if (window.isDestroyed() || window.isFullScreen() || window.isMinimized()) return null
  const displays = screen.getAllDisplays().map((display) => ({ id: display.id, workArea: display.workArea }))
  const maximized = window.isMaximized()
  const bounds = window.getBounds()
  // 最大化边框可以在工作区外，仍只救拔屏后够不着的窗口，还原时再看按钮。
  let mainControls = maximized ? undefined : controls
  const preferred = mainControls ? preferredWindowBounds(window, bounds) : bounds
  // 还原前网页仍按小窗缩放。用小窗的比例去算大窗按钮，会把本来可用的贴边位置判成出屏。
  if (mainControls && preferred.width !== bounds.width) {
    mainControls = { ...mainControls, zoom: calculateUiZoom(preferred.width, mainControls.readUiScale?.()) }
  }
  let target = resolveRecoveredWindowBounds(
    preferred,
    maximized ? window.getNormalBounds() : preferred,
    displays,
    screen.getPrimaryDisplay().id,
    mainControls,
  )
  if (mainControls && !target) target = fitMainWindowHeight(preferred, displays, mainControls)
  if (!target || sameBounds(bounds, target)) return null
  // 最大化的窗口要先还原才能挪；挪到主屏以后再最大化，就铺满主屏了。
  if (maximized) window.unmaximize()
  // 系统缩放后工作区可能已经小于建窗时的最小尺寸，先按主窗口的规则调整下限。
  if (controls) {
    const minimum = mainWindowMinimumSize(target)
    window.setMinimumSize(minimum.width, minimum.height)
  }
  window.setBounds(target)
  if (mainControls) rememberWindowFit(window, preferred, target)
  if (maximized) window.maximize()
  return target
}

/**
 * 窗口还在屏幕上、但比它所在那块屏的工作区大（拔掉外接屏、改了系统缩放以后），
 * 收小并挪进那块屏；返回新位置，不用动返回 null。判断规则见 `resolveFittedWindowBounds`。
 *
 * 最大化、全屏的不动：最大化窗口本来就铺满工作区，为了改它的还原尺寸先还原再最大化
 * 会闪一下。调用时机跟 `recoverOffscreenWindow` 一样，只在窗口正被看见或马上要被看见时。
 */
export function fitOversizedWindow(window: FittableWindow, screen: Pick<DisplayScreen, 'getAllDisplays'>): WindowBounds | null {
  if (window.isDestroyed() || window.isFullScreen() || window.isMinimized() || window.isMaximized()) return null
  const displays = screen.getAllDisplays().map((display) => ({ id: display.id, workArea: display.workArea }))
  const [minimumWidth = 0, minimumHeight = 0] = window.getMinimumSize()
  const target = resolveFittedWindowBounds(window.getBounds(), { width: minimumWidth, height: minimumHeight }, displays)
  if (!target) return null
  window.setBounds(target)
  return target
}
