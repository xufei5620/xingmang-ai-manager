import path from 'node:path'
import type { App, BrowserWindow } from 'electron'
import { AppSettingsStore, onAppSettingsWritten } from '../app-settings'
import { setWindowChrome, titleBarOverlayHeight, v4WindowChrome } from '../window-presentation'
import { calculatePlatformZoom } from './zoom'

export function installRendererV2Platform(app: App): void {
  // 主窗口还没建：先换成新界面的那套外框，建窗口时的颜色和按钮那一条的高度就是对的。
  setWindowChrome(v4WindowChrome)
  const dispose = new Set<() => void>()
  app.on('browser-window-created', (_event, window: BrowserWindow) => {
    queueMicrotask(() => {
      if (window.isDestroyed()) return
      if (window.getTitle() !== '星芒AI管理工具' || window.getParentWindow()) return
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
      function cleanup() {
        stopFollowingSettings()
        window.removeListener('resize', apply)
        window.removeListener('closed', cleanup)
        if (!contents.isDestroyed()) {
          contents.removeListener('did-finish-load', apply)
          contents.removeListener('before-input-event', onBeforeInput)
        }
        dispose.delete(cleanup)
      }
      window.once('closed', cleanup)
      dispose.add(cleanup)
      apply()
    })
  })
  app.once('will-quit', () => { for (const cleanup of dispose) cleanup() })
}
