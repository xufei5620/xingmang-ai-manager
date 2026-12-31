import path from 'node:path'
import type { App, BrowserWindow } from 'electron'
import { AppSettingsStore, onAppSettingsWritten } from '../app-settings'
import { setWindowChrome, titleBarOverlayHeight, v4WindowChrome } from '../window-presentation'
import { calculatePlatformZoom } from './zoom'

function watchMainWindows(app: App, attach: (window: BrowserWindow) => () => void): void {
  const dispose = new Set<() => void>()
  let quitting = false
  function onCreated(_event: Electron.Event, window: BrowserWindow) {
    // 等构造函数把标题设好，在页面有机会改标题之前认主窗口。
    queueMicrotask(() => {
      if (quitting || window.isDestroyed() || window.webContents.isDestroyed()) return
      if (window.getTitle() !== '星芒AI管理工具' || window.getParentWindow()) return
      const detach = attach(window)
      function cleanup() {
        window.removeListener('closed', cleanup)
        detach()
        dispose.delete(cleanup)
      }
      window.once('closed', cleanup)
      dispose.add(cleanup)
    })
  }
  app.on('browser-window-created', onCreated)
  app.once('will-quit', () => {
    quitting = true
    app.removeListener('browser-window-created', onCreated)
    for (const cleanup of dispose) cleanup()
  })
}

export function installPanelsFullscreen(app: App): void {
  watchMainWindows(app, window => {
    const contents = window.webContents
    function onBeforeInput(event: Electron.Event, input: Electron.Input) {
      if (input.type !== 'keyDown' || input.key !== 'F11' || input.isComposing) return
      if (input.control || input.alt || input.shift || input.meta || window.isDestroyed()) return
      event.preventDefault()
      if (!input.isAutoRepeat) window.setFullScreen(!window.isFullScreen())
    }
    contents.on('before-input-event', onBeforeInput)
    return () => {
      if (!contents.isDestroyed()) contents.removeListener('before-input-event', onBeforeInput)
    }
  })
}

export function installRendererV2Platform(app: App): void {
  // 主窗口还没建：先换成新界面的那套外框，建窗口时的颜色和按钮那一条的高度就是对的。
  setWindowChrome(v4WindowChrome)
  watchMainWindows(app, window => {
    const settingsFile = path.join(app.getPath('userData'), 'settings.json')
    const store = new AppSettingsStore(settingsFile)
    const contents = window.webContents
    function apply() {
      if (window.isDestroyed() || contents.isDestroyed()) return
      const preference = store.read().uiScale ?? 'auto'
      const factor = calculatePlatformZoom(window.getContentBounds().width, preference)
      if (Math.abs(contents.getZoomFactor() - factor) > 0.0001) contents.setZoomFactor(factor)
      if (process.platform === 'win32' && titleBarOverlayHeight(factor) > 0) {
        window.setTitleBarOverlay({ height: titleBarOverlayHeight(factor) })
      }
    }
    function onBeforeInput(event: Electron.Event, input: Electron.Input) {
      if (input.type !== 'keyDown') return
      const fullscreen = process.platform === 'darwin' ? input.meta && input.control && input.key.toLowerCase() === 'f' : input.key === 'F11'
      if (fullscreen) { event.preventDefault(); window.setFullScreen(!window.isFullScreen()) }
    }
    window.on('resize', apply)
    contents.on('did-finish-load', apply)
    contents.on('before-input-event', onBeforeInput)
    // 设置文件只有本进程写，写完 app-settings.ts 直接通知，不再每 0.5 秒 stat 一次（0.2.24 性能深查 R5）。
    // 手改 settings.json 里的缩放，下次拖动窗口或重开时生效。
    const stopFollowingSettings = onAppSettingsWritten(settingsFile, apply)
    apply()
    return () => {
      stopFollowingSettings()
      window.removeListener('resize', apply)
      if (!contents.isDestroyed()) {
        contents.removeListener('did-finish-load', apply)
        contents.removeListener('before-input-event', onBeforeInput)
      }
    }
  })
}
