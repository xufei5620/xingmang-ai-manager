import { randomUUID } from 'node:crypto'
import { WebContentsView, type BrowserWindow, type Session, type WebContents, type WebContentsViewConstructorOptions } from 'electron'
import { parseSingleByteRange, type ByteRange } from './byte-range'
import { isolatedWindowArguments, isolatedWindowPreload, removeRealtimeCalls } from './isolated-window'
import type { WorkShortcut } from './ui-bridge/core/works-contract'
import { silenceLabel, takeOverWorkDialogs } from './work-dialogs'
import { createWebFileResolver, describeWorkFile, type WorkPackage } from './work-package'
import { readWorkShortcut } from './work-shortcuts'
import { watchWorkStorage, workHost, workPartition } from './work-storage'

// 作品是 AI 写的、或者客户从别处拿来的网页，跟画布一样当成不可信的代码（I15）。它单独一层：preload 只拿走接口、什么都不给，
// 主窗口和主程序的东西一样都摸不到；存东西的地方一个账号的一个作品一份，看不到登录状态和别的作品；
// 向网上拿东西一律拦下，联网的接口在网页打开以前拿走；跳不走，开不了新窗口，下载和权限全部拒绝。
// 就算整页被换掉，它也摸不到账号、文件和别的作品。

export interface WebWorkContent {
  readonly kind: 'web'
  /** 填的内容存在哪一份里，由主程序按账号和作品算好（work-storage.ts），界面交不进来。 */
  readonly storageKey: string
  readonly work: WorkPackage
}

export interface MediaWorkContent {
  readonly kind: 'image' | 'video'
  readonly title: string
  /** 知道多大以后由 select 说要哪一段，null 是一个字节都不要。 */
  read(select: (totalBytes: number) => ByteRange | null): Promise<{ readonly bytes: Buffer; readonly totalBytes: number; readonly mimeType: string }>
}

export type WorkContent = WebWorkContent | MediaWorkContent

export interface WorkViewPlace {
  readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly visible: boolean
}

export interface WorkView {
  place(place: WorkViewPlace): void
  /** 这会儿露着的画面，只在内存里。没露着、截不到是 null。 */
  capture(): Promise<string | null>
  close(): void
}

export interface WorkViewOptions {
  readonly window: BrowserWindow
  readonly content: WorkContent
  readonly place: WorkViewPlace
  onOpen(): void
  /** 打不开，或者开着的时候它自己崩了。之后这一层已经收掉。 */
  onFailed(reason: string): void
  /** 往这台电脑上存得太多，已经收掉。存进去的都还在。 */
  onStorageFull(): void
  /** 客户在作品里按了星芒自己的快捷键。只有真的键盘按得出来，网页里的脚本造的按键到不了这里。 */
  onShortcut(shortcut: WorkShortcut): void
}

type CreateView = (options: WebContentsViewConstructorOptions) => WebContentsView

/**
 * 图片和视频共用的内存分区，每次启动随机一个。Electron 没有收回分区的办法，开一个换一个的话，软件开着不关会越攒越多。
 * 共用不会把上一个带到下一个：地址每次换，锁一直上着，只认正开着的那一个地址，关掉的那一刻就不给了；放图片、视频的
 * 那一页写死在这里，没有脚本，什么都不存，回的内容也不许缓存。网页作品不用它，各自留在自己那一份里。
 */
const mediaPartition = `work-media-${randomUUID()}`

const cornerRadius = 18
const closeWaitMs = 1_000
/** 4K 屏上整块截下来有好几兆，缩到这么宽就够垫着看了。 */
const maximumPictureWidth = 2_560
/** 连不上任何地方的代理。请求本来就在下面几道被拦掉了，漏过去的也走不出这台电脑。 */
const deadProxy = 'socks5://127.0.0.1:9'

const webPolicy = [
  "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'",
  "connect-src 'self' data: blob:",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'self'",
  "webrtc 'block'",
].join('; ')
const mediaPolicy = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"

function respond(status: number, body: Buffer | string | null, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' || body === null ? body : new Uint8Array(body), {
    status,
    headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-DNS-Prefetch-Control': 'off', ...headers },
  })
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`)
}

function mediaPage(kind: 'image' | 'video', title: string): string {
  const label = escapeHtml(title)
  const media = kind === 'image' ? `<img src="/media" alt="${label}">` : '<video src="/media" controls></video>'
  return `<!doctype html><meta charset="utf-8"><title>${label}</title><style>html,body{height:100%;margin:0;background:#f4f6fa}body{display:grid;place-items:center}img,video{max-width:100%;max-height:100vh}</style>${media}`
}

/** 这一层里发出的每个请求都到这里：只有作品自己那个地址有东西，别的一律没有。 */
export function createWorkResponder(host: string, content: WorkContent): (request: Pick<Request, 'url' | 'method' | 'headers'>) => Promise<Response> {
  const resolveFile = content.kind === 'web' ? createWebFileResolver(content.work.files) : null
  return async (request) => {
    // 后台脚本装上以后会一直留着，还能自己拼一个不带下面那些规定的网页出来，所以不给它拿到脚本。
    if (!URL.canParse(request.url) || request.headers.has('service-worker')) return respond(404, null)
    const url = new URL(request.url)
    if (url.protocol !== 'https:' || url.host !== host || request.method !== 'GET') return respond(404, null)
    if (content.kind === 'web') {
      let name: string
      try {
        name = decodeURIComponent(url.pathname.slice(1))
      } catch {
        return respond(404, null)
      }
      const found = resolveFile?.(name === '' ? content.work.entry : name.endsWith('/') ? `${name}index.html` : name)
      if (!found) return respond(404, null)
      const bytes = content.work.files.get(found)
      const type = bytes && describeWorkFile(found, bytes)
      return bytes && type ? respond(200, bytes, { 'Content-Type': type, 'Content-Security-Policy': webPolicy }) : respond(404, null)
    }
    if (url.pathname === '/') return respond(200, mediaPage(content.kind, content.title), { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': mediaPolicy })
    if (url.pathname !== '/media') return respond(404, null)
    const asked = request.headers.get('range')
    const picked: { range: ByteRange | null; outside: boolean } = { range: null, outside: false }
    try {
      const { bytes, totalBytes, mimeType } = await content.read((total) => {
        if (!asked) return { start: 0, end: total - 1 }
        picked.range = parseSingleByteRange(asked, total)
        picked.outside = picked.range === null
        return picked.range
      })
      if (picked.outside) return respond(416, null, { 'Content-Range': `bytes */${totalBytes}` })
      return respond(picked.range ? 206 : 200, bytes, {
        'Accept-Ranges': 'bytes',
        'Content-Type': mimeType,
        'Content-Length': String(bytes.byteLength),
        ...(picked.range ? { 'Content-Range': `bytes ${picked.range.start}-${picked.range.end}/${totalBytes}` } : {}),
      })
    } catch {
      return respond(404, null)
    }
  }
}

/** 作品自己的几个网页之间可以走，别的地方都不行。 */
export function isWorkAddress(address: string, host: string): boolean {
  if (!URL.canParse(address)) return false
  const url = new URL(address)
  return url.protocol === 'https:' && url.host === host
}

interface OpenedWork {
  readonly host: string
  readonly respondTo: ReturnType<typeof createWorkResponder>
}

const lockedSessions = new WeakMap<Session, { opened: OpenedWork | null }>()

/**
 * 同一个作品再开一次、再开一张图片，拿到的还是同一个 Session。锁只上一次、关掉作品也不拆，每次只换里面放着的是哪个作品：
 * 拆了再装，中间那一下它就能上网。回一个收起来的办法，收起来以后一个字节都拿不到。
 */
function putInSession(session: Session, work: OpenedWork): () => void {
  const known = lockedSessions.get(session)
  const slot = known ?? { opened: null }
  slot.opened = work
  if (!known) {
    lockedSessions.set(session, slot)
    lockSession(session, () => slot.opened)
  }
  return () => {
    if (slot.opened === work) slot.opened = null
  }
}

function lockSession(session: Session, current: () => OpenedWork | null): void {
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.setPermissionCheckHandler(() => false)
  session.setDevicePermissionHandler(() => false)
  session.setDisplayMediaRequestHandler((_request, callback) => callback({}))
  session.on('will-download', (event) => event.preventDefault())
  // 网页里写的外面的地址先在这里断掉，ws 也算；后面两道只为这里漏了的。
  session.webRequest.onBeforeRequest((details, callback) => {
    const work = current()
    callback({ cancel: !(work && isWorkAddress(details.url, work.host)) && !/^(?:data|blob):/i.test(details.url) })
  })
  const respondTo = (request: Request) => current()?.respondTo(request) ?? respond(404, null)
  session.protocol.handle('https', respondTo)
  session.protocol.handle('http', respondTo)
}

function lockContents(contents: WebContents, host: string): void {
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-attach-webview', (event) => event.preventDefault())
  const stayInside = (event: { preventDefault(): void; readonly url: string }) => {
    if (!isWorkAddress(event.url, host)) event.preventDefault()
  }
  contents.on('will-navigate', stayInside)
  contents.on('will-redirect', stayInside)
  contents.on('will-frame-navigate', (event) => {
    // 小框里允许放 about:blank、srcdoc 和它自己拼出来的内容，它们一样出不了网。
    if (event.isMainFrame || !/^(?:about|data|blob):/i.test(event.url)) stayInside(event)
  })
}

export function openWorkView(options: WorkViewOptions, createView: CreateView = (view) => new WebContentsView(view)): WorkView {
  const { window, content } = options
  // 图片和视频每次换一个地址：上一个的内容、记着的缩放，按地址都对不上这一个。
  const host = content.kind === 'web' ? workHost(content.storageKey) : `work-${randomUUID()}.invalid`
  let place = options.place
  let ready = false
  let appliedZoom: number | undefined
  let closed = false
  const view = createView({
    webPreferences: {
      partition: content.kind === 'web' ? workPartition(content.storageKey) : mediaPartition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      webSecurity: true,
      devTools: false,
      safeDialogs: true,
      safeDialogsMessage: silenceLabel,
      navigateOnDragDrop: false,
      spellcheck: false,
      autoplayPolicy: 'user-gesture-required',
      additionalArguments: [...isolatedWindowArguments],
      ...(content.kind === 'web' ? isolatedWindowPreload : {}),
    },
  })
  const contents = view.webContents
  const { session } = contents

  function apply(): void {
    if (closed || window.isDestroyed()) return
    // 界面缩放过时，网页里量到的一个像素不等于窗口的一个像素。
    const zoom = window.webContents.getZoomFactor()
    // 载入后才能设到作品自己的页面上。滚动只换位置，不重复设置缩放。
    if (ready && appliedZoom !== zoom) {
      contents.setZoomFactor(zoom)
      appliedZoom = zoom
    }
    const { x, y, width, height } = place.bounds
    view.setBounds({ x: Math.round(x * zoom), y: Math.round(y * zoom), width: Math.round(width * zoom), height: Math.round(height * zoom) })
    const uncovered = place.visible && width > 0 && height > 0
    view.setVisible(ready && uncovered)
    // 还没打开完也算：网页一打开就弹框、等着回答的，答了才打开得完。
    dialogs?.setShowing(uncovered)
  }

  function close(): void {
    if (closed) return
    closed = true
    dialogs?.close()
    window.removeListener('closed', close)
    if (!window.isDestroyed()) {
      window.webContents.removeListener('did-start-navigation', closeWhenPageLeaves)
      window.webContents.removeListener('render-process-gone', close)
      window.contentView.removeChildView(view)
    }
    stopWatching()
    takeOut()
    if (contents.isDestroyed()) return
    // 刚填的还在内存里，关掉以后马上写到硬盘上。
    contents.once('destroyed', () => session.flushStorageData())
    // 有的网页离开时才存，等它存完；它不肯走，或者卡死了，到点照样关。
    contents.on('will-prevent-unload', (event) => event.preventDefault())
    contents.close({ waitForBeforeUnload: true })
    setTimeout(() => { if (!contents.isDestroyed()) contents.close() }, closeWaitMs).unref()
  }

  // 主界面重新载入或者崩了，就没有人管这一层摆在哪了，不收掉会一直盖在上面。
  function closeWhenPageLeaves(details: { readonly isMainFrame: boolean; readonly isSameDocument: boolean }): void {
    if (details.isMainFrame && !details.isSameDocument) close()
  }

  function failed(reason: string): void {
    if (closed) return
    close()
    options.onFailed(reason)
  }

  const takeOut = putInSession(session, { host, respondTo: createWorkResponder(host, content) })
  lockContents(contents, host)
  const dialogs = takeOverWorkDialogs(contents, window)
  contents.on('before-input-event', (event, input) => {
    const shortcut = closed || !ready || !place.visible || window.isDestroyed() ? null : readWorkShortcut(input, process.platform, content.kind)
    if (!shortcut) return
    event.preventDefault()
    if (input.isAutoRepeat) return
    // 先把光标收回主界面，接着打的字是给星芒的，不能落进网页里。
    window.webContents.focus()
    options.onShortcut(shortcut)
  })
  const stopWatching = session.storagePath === null ? () => undefined : watchWorkStorage(session.storagePath, () => {
    if (closed) return
    close()
    options.onStorageFull()
  })
  window.once('closed', close)
  window.webContents.on('did-start-navigation', closeWhenPageLeaves)
  window.webContents.on('render-process-gone', close)
  contents.on('render-process-gone', (_event, details) => failed(details.reason))
  view.setBorderRadius(cornerRadius)
  view.setBackgroundColor('#ffffff')
  view.setVisible(false)
  window.contentView.addChildView(view)
  apply()

  void session.setProxy({ mode: 'fixed_servers', proxyRules: deadProxy, proxyBypassRules: '<-loopback>' })
    .then(() => (closed || content.kind !== 'web' ? undefined : removeRealtimeCalls(contents)))
    .then(() => (closed ? undefined : contents.loadURL(`https://${host}/`)))
    .then(() => {
      if (closed) return
      // 前面垫的那张空白页不留在来路里，网页自己后退不会退到它。
      if (content.kind === 'web') contents.navigationHistory.clear()
      ready = true
      apply()
      options.onOpen()
    })
    .catch((error: unknown) => failed(error instanceof Error ? error.message : 'load failed'))

  return {
    place(next) {
      place = next
      apply()
    },
    async capture() {
      if (closed || !ready || !place.visible) return null
      // 窗口最小化时系统那边没有画面，会直接报错。
      const image = await contents.capturePage().catch(() => null)
      if (closed || !image || image.isEmpty()) return null
      const fitted = image.getSize().width > maximumPictureWidth ? image.resize({ width: maximumPictureWidth }) : image
      return `data:image/jpeg;base64,${fitted.toJPEG(88).toString('base64')}`
    },
    close,
  }
}
