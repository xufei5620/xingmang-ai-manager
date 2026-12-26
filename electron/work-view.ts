import { randomUUID } from 'node:crypto'
import { WebContentsView, type BrowserWindow, type WebContents, type WebContentsViewConstructorOptions } from 'electron'
import { parseSingleByteRange, type ByteRange } from './byte-range'
import { workContentType, type WorkPackage } from './work-package'

// 作品是 AI 写的、或者客户从别处拿来的网页，跟画布一样当成不可信的代码（I15）。它单独一层：没有 preload，
// 主窗口和主程序的东西一样都摸不到；每次一个新的内存分区，看不到登录状态和别的作品；上不了网，跳不走，
// 开不了新窗口，下载和权限全部拒绝。就算整页被换掉，它也只能画自己这一块、骗不出任何东西去。

export interface WebWorkContent {
  readonly kind: 'web'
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
  close(): void
}

export interface WorkViewOptions {
  readonly window: BrowserWindow
  readonly content: WorkContent
  readonly place: WorkViewPlace
  onOpen(): void
  /** 打不开，或者开着的时候它自己崩了。之后这一层已经收掉。 */
  onFailed(reason: string): void
}

type CreateView = (options: WebContentsViewConstructorOptions) => WebContentsView

const cornerRadius = 18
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
  return async (request) => {
    if (!URL.canParse(request.url)) return respond(404, null)
    const url = new URL(request.url)
    if (url.protocol !== 'https:' || url.host !== host || request.method !== 'GET') return respond(404, null)
    if (content.kind === 'web') {
      let name: string
      try {
        name = decodeURIComponent(url.pathname.slice(1))
      } catch {
        return respond(404, null)
      }
      const found = name === '' ? content.work.entry : name.endsWith('/') ? `${name}index.html` : name
      const bytes = content.work.files.get(found)
      const type = workContentType(found)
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

function lockDown(contents: WebContents, host: string, content: WorkContent): void {
  const { session } = contents
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.setPermissionCheckHandler(() => false)
  session.setDevicePermissionHandler(() => false)
  session.setDisplayMediaRequestHandler((_request, callback) => callback({}))
  session.on('will-download', (event) => event.preventDefault())
  // 网页里写的外面的地址先在这里断掉，ws 也算；后面两道只为这里漏了的。
  session.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isWorkAddress(details.url, host) && !/^(?:data|blob):/i.test(details.url) })
  })
  const respondTo = createWorkResponder(host, content)
  session.protocol.handle('https', respondTo)
  session.protocol.handle('http', respondTo)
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
  const { window } = options
  const host = `work-${randomUUID()}.invalid`
  let place = options.place
  let ready = false
  let closed = false
  const view = createView({
    webPreferences: {
      // 名字不带 persist: 就只在内存里，关掉以后什么都不剩。
      partition: `work-${randomUUID()}`,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      webSecurity: true,
      devTools: false,
      safeDialogs: true,
      safeDialogsMessage: '不再显示这个作品的提示框',
      navigateOnDragDrop: false,
      spellcheck: false,
      autoplayPolicy: 'user-gesture-required',
    },
  })
  const contents = view.webContents

  function apply(): void {
    if (closed || window.isDestroyed()) return
    // 界面缩放过时，网页里量到的一个像素不等于窗口的一个像素。
    const zoom = window.webContents.getZoomFactor()
    const { x, y, width, height } = place.bounds
    view.setBounds({ x: Math.round(x * zoom), y: Math.round(y * zoom), width: Math.round(width * zoom), height: Math.round(height * zoom) })
    view.setVisible(ready && place.visible && width > 0 && height > 0)
  }

  function close(): void {
    if (closed) return
    closed = true
    window.removeListener('closed', close)
    if (!window.isDestroyed()) {
      window.webContents.removeListener('did-start-navigation', closeWhenPageLeaves)
      window.webContents.removeListener('render-process-gone', close)
      window.contentView.removeChildView(view)
    }
    if (!contents.isDestroyed()) contents.close()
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

  lockDown(contents, host, options.content)
  window.once('closed', close)
  window.webContents.on('did-start-navigation', closeWhenPageLeaves)
  window.webContents.on('render-process-gone', close)
  contents.on('render-process-gone', (_event, details) => failed(details.reason))
  view.setBorderRadius(cornerRadius)
  view.setBackgroundColor('#ffffff')
  view.setVisible(false)
  window.contentView.addChildView(view)
  apply()

  void contents.session.setProxy({ mode: 'fixed_servers', proxyRules: deadProxy, proxyBypassRules: '<-loopback>' })
    .then(() => (closed ? undefined : contents.loadURL(`https://${host}/`)))
    .then(() => {
      if (closed) return
      ready = true
      contents.setZoomFactor(window.webContents.getZoomFactor())
      apply()
      options.onOpen()
    })
    .catch((error: unknown) => failed(error instanceof Error ? error.message : 'load failed'))

  return {
    place(next) {
      place = next
      apply()
    },
    close,
  }
}
