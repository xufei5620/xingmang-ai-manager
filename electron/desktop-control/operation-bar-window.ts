import { randomUUID } from 'node:crypto'
import type { BrowserWindow, BrowserWindowConstructorOptions, MessageChannelMain, Rectangle } from 'electron'
import { drawOperationBar, parseOperationBarAction, placeOperationBar, type OperationBarAction, type OperationBarView } from './operation-bar'
import { isOperationBarFile, operationBarPageUrl, serveOperationBarFile } from './operation-bar-page'

/** 跟 operation-bar-preload.ts 里那份一样，用例钉住。 */
export const operationBarChannel = 'xingmang-desktop-control:bar'

export interface OperationBarParts {
  createWindow(options: BrowserWindowConstructorOptions): BrowserWindow
  createChannel(): MessageChannelMain
  readonly preloadPath: string
  readonly platform: NodeJS.Platform
}

export interface OperationBarEvents {
  onAction(action: OperationBarAction): void
  /** 操作条自己没了：崩了、被关了。没有它客户就停不下来，操控跟着停。 */
  onLost(): void
}

export interface OperationBar {
  show(view: OperationBarView): void
  close(): void
}

export function operationBarWindowOptions(parts: Pick<OperationBarParts, 'preloadPath' | 'platform'>, workArea: Rectangle): BrowserWindowConstructorOptions {
  return {
    ...placeOperationBar(workArea),
    show: false,
    frame: false,
    // 抢了焦点，AI 填的字就填到操作条里来了，客户在别的软件里打的字也会断。
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    // 透明窗口的空白处照样挡点击，所以不透明，圆角交给系统画。
    transparent: false,
    backgroundColor: '#101c32',
    title: '电脑操控',
    ...(parts.platform === 'darwin' ? { type: 'panel' as const } : {}),
    webPreferences: {
      preload: parts.preloadPath,
      partition: `xingmang-desktop-control-${randomUUID()}`,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      safeDialogs: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      // 从来不是当前窗口，默认会被放慢，字就跟不上了。
      backgroundThrottling: false,
    },
  }
}

/** 页面读好、消息口交过去了才算开成。开不成就抛错，操控不开始。 */
export async function openOperationBar(parts: OperationBarParts, workArea: Rectangle, events: OperationBarEvents): Promise<OperationBar> {
  const window = parts.createWindow(operationBarWindowOptions(parts, workArea))
  const contents = window.webContents
  const { port1, port2 } = parts.createChannel()
  let closed = false
  let opened = false

  function close(): void {
    if (closed) return
    closed = true
    port1.close()
    if (!window.isDestroyed()) window.destroy()
  }

  function lose(): void {
    if (closed) return
    close()
    if (opened) events.onLost()
  }

  secureOperationBarSession(window)
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event) => event.preventDefault())
  contents.on('will-redirect', (event) => event.preventDefault())
  contents.on('will-frame-navigate', (event) => event.preventDefault())
  contents.on('will-attach-webview', (event) => event.preventDefault())
  contents.on('render-process-gone', lose)
  window.on('closed', lose)
  // 截图、录屏里都没有它：AI 看不见操作条，也就不会照着它上面的字做。
  window.setContentProtection(true)
  // 普通的置顶盖不住全屏的软件。
  window.setAlwaysOnTop(true, 'screen-saver')
  if (parts.platform === 'darwin') window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })

  port1.on('message', ({ data }) => {
    const action = closed ? null : parseOperationBarAction(data)
    if (action) events.onAction(action)
  })
  port1.start()

  try {
    await window.loadURL(operationBarPageUrl)
    if (closed || window.isDestroyed()) throw new Error('操作条没有打开')
    contents.postMessage(operationBarChannel, null, [port2])
  } catch (error) {
    close()
    throw error
  }
  opened = true
  return {
    show(view) {
      if (closed) return
      const drawing = drawOperationBar(view)
      port1.postMessage(drawing)
      window.setBounds(placeOperationBar(workArea, drawing.fullText !== null))
      if (!window.isVisible()) window.showInactive()
    },
    close,
  }
}

/** 这个分区里只有两个写死的地址通，什么权限都不给。 */
function secureOperationBarSession({ webContents: { session } }: BrowserWindow): void {
  session.protocol.handle('https', (request) => serveOperationBarFile(request.url))
  session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !isOperationBarFile(details.url) }))
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.setPermissionCheckHandler(() => false)
  session.setDevicePermissionHandler(() => false)
  session.setDisplayMediaRequestHandler(null)
  session.on('will-download', (event) => event.preventDefault())
}
