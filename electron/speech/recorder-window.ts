import { randomUUID } from 'node:crypto'
import type { BrowserWindow, BrowserWindowConstructorOptions, MessageChannelMain, MessagePortMain, Session, WebContents } from 'electron'
import { isRecorderFile, recorderOrigin, recorderPageUrl, serveRecorderFile } from './recorder-page'
import { classifyMicrophoneError, parseRecorderReport, recorderChannel, type RecorderCommand, type RecorderFailure } from './recorder-protocol'

/**
 * 录音窗口。整个软件里只有它拿得到麦克风，听写开始才建，停了马上销毁；主界面、画布照旧拿不到。
 *
 * 它只加载写死在代码里的那一页，分区不落盘，别的地址一律不通。录到的声音从端口直接
 * 给识别进程，主进程不经手，也没有哪一步写进文件。
 */

/**
 * 每次启动随机一个，几次听写共用。Electron 没有收回分区的办法，每听写一次就换一个的话，
 * 软件开着不关会越攒越多；那一页什么都不存，共用不会把上一次的东西带到下一次。
 */
const recorderPartition = `xingmang-speech-${randomUUID()}`
/** 现在开着的录音窗口。分区是共用的，麦克风只认这里面的，关掉的那一刻就拿掉。 */
const openRecorders = new Set<WebContents>()

/** 开麦这么久还没成，当打不开。Mac 上问客户的那一步在开窗口之前，不算在里面。 */
const startTimeoutMs = 10_000
/** 说停以后等它交出最后一块声音。等不到也关，麦克风不能一直开着。 */
const releaseTimeoutMs = 1_000

export interface RecorderWindowParts {
  createWindow(options: BrowserWindowConstructorOptions): BrowserWindow
  createChannel(): MessageChannelMain
  readonly preloadPath: string
}

export interface RecorderEvents {
  onStarted(): void
  /** 没开成。窗口已经收掉，只叫一次。 */
  onFailure(reason: RecorderFailure, detail: string): void
  /** 录着录着断了：设备拔了、权限收回了，或者窗口自己崩了。已经录到的都交出去了。 */
  onLost(detail: string): void
}

export interface RecorderHandle {
  /** 关麦，等最后一块声音交出去，再销毁窗口。 */
  stop(): Promise<void>
  /** 马上销毁，麦克风跟着放开。 */
  destroy(): void
}

export function recorderWindowOptions(preloadPath: string): BrowserWindowConstructorOptions {
  return {
    width: 200,
    height: 100,
    show: false,
    focusable: false,
    skipTaskbar: true,
    title: '语音听写',
    webPreferences: {
      preload: preloadPath,
      partition: recorderPartition,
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
      // 看不见的窗口默认会被放慢，录音会断。
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  }
}

export function openRecorder(parts: RecorderWindowParts, audio: MessagePortMain, events: RecorderEvents): RecorderHandle {
  const window = parts.createWindow(recorderWindowOptions(parts.preloadPath))
  const contents = window.webContents
  const { port1: control, port2: recorderPort } = parts.createChannel()
  let state: 'starting' | 'recording' | 'over' = 'starting'
  let onReleased: (() => void) | null = null
  let handedOver = false

  const startTimer = setTimeout(() => fail('unavailable', '开麦超时'), startTimeoutMs)

  function destroy(): void {
    state = 'over'
    openRecorders.delete(contents)
    clearTimeout(startTimer)
    // 没交出去的端口留着就是一头开着的通道，识别进程会一直等声音。
    if (!handedOver) audio.close()
    handedOver = true
    control.close()
    if (!window.isDestroyed()) window.destroy()
    onReleased?.()
    onReleased = null
  }

  function fail(reason: RecorderFailure, detail: string): void {
    if (state !== 'starting') return
    destroy()
    events.onFailure(reason, detail)
  }

  function lose(detail: string): void {
    if (state !== 'recording') return
    state = 'over'
    events.onLost(detail)
  }

  secureRecorderSession(contents.session)
  openRecorders.add(contents)
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event) => event.preventDefault())
  contents.on('will-redirect', (event) => event.preventDefault())
  contents.on('will-frame-navigate', (event) => event.preventDefault())
  contents.on('will-attach-webview', (event) => event.preventDefault())
  contents.on('render-process-gone', (_event, details) => {
    fail('unavailable', `录音窗口停了：${details.reason}`)
    lose(`录音窗口停了：${details.reason}`)
  })
  window.on('closed', () => {
    fail('unavailable', '录音窗口关了')
    lose('录音窗口关了')
  })

  control.on('message', ({ data }) => {
    const report = parseRecorderReport(data)
    if (!report) return
    if (report.type === 'started' && state === 'starting') {
      state = 'recording'
      clearTimeout(startTimer)
      events.onStarted()
    } else if (report.type === 'failed') {
      fail(classifyMicrophoneError(report.error), report.error)
    } else if (report.type === 'lost') {
      lose('麦克风断开了')
    } else if (report.type === 'released') {
      onReleased?.()
    }
  })
  control.start()

  window.loadURL(recorderPageUrl).then(() => {
    if (state === 'over' || window.isDestroyed()) return
    handedOver = true
    contents.postMessage(recorderChannel, null, [recorderPort, audio])
  }).catch((error: unknown) => fail('unavailable', error instanceof Error ? error.message : String(error)))

  return {
    async stop() {
      state = 'over'
      clearTimeout(startTimer)
      // 页面还没拿到端口，或者已经崩了，都等不来回信。
      if (handedOver && !window.isDestroyed() && !contents.isCrashed()) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, releaseTimeoutMs)
          onReleased = () => {
            clearTimeout(timer)
            resolve()
          }
          control.postMessage({ type: 'stop' } satisfies RecorderCommand)
        })
      }
      destroy()
    },
    destroy,
  }
}

/** 这个分区里只有两个写死的地址通，只有麦克风给，而且只给开着的录音窗口自己的那一页。 */
function secureRecorderSession(session: Session): void {
  // 同一个分区只能登记一次，再登记会报错。登记放在最后做：它在，前面几道就都在。
  if (session.protocol.isProtocolHandled('https')) return

  function isOwnPage(requester: WebContents | null, url: string | undefined): boolean {
    return requester !== null && openRecorders.has(requester) && url !== undefined && URL.canParse(url) && new URL(url).origin === recorderOrigin
  }

  session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !isRecorderFile(details.url) }))
  session.setPermissionRequestHandler((requester, permission, callback, details) => {
    const mediaTypes = 'mediaTypes' in details ? details.mediaTypes : undefined
    callback(permission === 'media' && details.isMainFrame && isOwnPage(requester, details.requestingUrl)
      && mediaTypes?.length === 1 && mediaTypes[0] === 'audio')
  })
  session.setPermissionCheckHandler((requester, permission, origin, details) => permission === 'media'
    && details.isMainFrame && isOwnPage(requester, origin) && details.mediaType === 'audio')
  session.setDevicePermissionHandler(() => false)
  session.setDisplayMediaRequestHandler(null)
  session.on('will-download', (event) => event.preventDefault())
  session.protocol.handle('https', (request) => serveRecorderFile(request.url))
}
