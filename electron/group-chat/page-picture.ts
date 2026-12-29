// 把某一版网页画成图片给客户看。
//
// 网页是 AI 写的，当成不可信的外部网页对待（I15）。守的几条：
// - 界面里从来不放这个网页，只放主进程截好的图。网页里的链接、按钮、弹窗都碰不到客户。
// - 窗口不显示、开沙箱，preload 只拿走接口、什么都不给网页，每次一个用完就丢的分区，读不到登录、密钥和别的网页存的东西。
// - 网页只读得到这一版自己的文件，由下面的 resolvePageFile 按清单给，清单外的一律没有。
// - 不联网：所有请求先过白名单，代理指向一个没人听的端口，绕过白名单的（比如 WebRTC）也连不出去。
// - 不能跳走、不能开新窗口、不能下载、不能要权限；画完、超时、出错都立刻销毁窗口。
import { BrowserWindow, session as electronSession, type BrowserWindowConstructorOptions, type Session } from 'electron'
import { randomUUID } from 'node:crypto'
import { isolatedWindowArguments, isolatedWindowPreload, removeRealtimeCalls } from '../isolated-window'
import { isSafeRelativePath } from './file-rules'

export type PageDevice = 'desktop' | 'phone'

export interface PagePicture {
  readonly bytes: Buffer
  readonly mimeType: 'image/webp'
  readonly width: number
  readonly height: number
}

export interface PagePictureRequest {
  /** 打开哪一页，写在这一版里的相对位置。 */
  readonly page: string
  readonly device: PageDevice
  hasFile(relativePath: string): boolean
  /** 群聊能按清单找回原名。分工仅精确匹配，并靠 hasFile 记录缺少的脚本。 */
  resolveFile?(relativePath: string): string | null
  /** 只会用清单里有的名字来问。读不出来就抛错，网页那边当成没有这个文件。 */
  readFile(relativePath: string): Promise<Buffer>
  readonly signal?: AbortSignal
}

/** `.invalid` 是保留名，在任何网络里都解析不到（RFC 2606）。 */
const pageOrigin = 'https://version.invalid'
/** 9 号是 discard，本机没有程序在听。所有没被拦下的连接都走到这里断掉。 */
const deadProxy = 'http://127.0.0.1:9'

const pageSizes: Readonly<Record<PageDevice, { width: number; height: number; scale: number }>> = {
  desktop: { width: 1120, height: 760, scale: 1 },
  phone: { width: 390, height: 844, scale: 2 },
}
const maximumPageHeight = 6000
const maximumPictureBytes = 12 * 1024 * 1024
const defaultTimeoutMs = 20_000

const contentTypes: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8', xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav',
}

// 网络已经在两处断开，这里再写一遍，浏览器自己也不放行；同时不许把表单交出去、不许嵌别处的网页。
// sandbox 没给 allow-modals：网页叫不出打印框和别的弹窗。
const contentSecurityPolicy = [
  'sandbox allow-scripts allow-same-origin',
  `default-src ${pageOrigin} 'unsafe-inline' 'unsafe-eval' data: blob:`,
  `connect-src ${pageOrigin} data: blob:`,
  "object-src 'none'",
  "form-action 'none'",
  `frame-src ${pageOrigin} data: blob:`,
  `base-uri ${pageOrigin}`,
].join('; ')

/** 网页要的地址对应这一版里的哪个文件。不是这一版里的返回 null。 */
export function resolvePageFile(address: string, hasFile: PagePictureRequest['hasFile'], resolveFile?: PagePictureRequest['resolveFile']): string | null {
  let relativePath: string
  try {
    const parsed = new URL(address)
    if (parsed.origin !== pageOrigin || parsed.username !== '' || parsed.password !== '') return null
    relativePath = decodeURIComponent(parsed.pathname).slice(1)
  } catch {
    return null
  }
  const candidates = relativePath === '' || relativePath.endsWith('/') ? [`${relativePath}index.html`, `${relativePath}index.htm`] : [relativePath]
  // 原本能精确找到 index.htm 时，不让大小写不同的 Index.HTML 抢在前面。
  const safe = candidates.filter((name) => isSafeRelativePath(name))
  const exact = safe.find((name) => hasFile(name))
  if (exact || !resolveFile) return exact ?? null
  for (const candidate of safe) {
    const found = resolveFile(candidate)
    if (isSafeRelativePath(found) && hasFile(found)) return found
  }
  return null
}

/** 除了这一版自己的文件，只许网页自己带的数据。 */
export function isAllowedPageRequest(address: string): boolean {
  return address.startsWith(`${pageOrigin}/`) || address.startsWith('data:') || address.startsWith(`blob:${pageOrigin}/`)
}

export function buildPageAddress(relativePath: string): string {
  return `${pageOrigin}/${relativePath.split('/').map(encodeURIComponent).join('/')}`
}

/** 高度是网页自己报的，不可信，收在能画的范围里。 */
export function clampPageHeight(value: unknown, minimum: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(maximumPageHeight, Math.max(minimum, Math.ceil(value))) : minimum
}

export function describePageFile(relativePath: string): string {
  return contentTypes[/\.([^./]+)$/.exec(relativePath)?.[1]?.toLowerCase() ?? ''] ?? 'application/octet-stream'
}

/** 找到的、找不到的、不允许的，每一种回应都带同一份限制。 */
function respond(status: number, body: Buffer | null, contentType?: string): Response {
  return new Response(body === null ? null : new Uint8Array(body), {
    status,
    headers: {
      ...(contentType === undefined ? {} : { 'content-type': contentType }),
      'content-security-policy': contentSecurityPolicy,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-dns-prefetch-control': 'off',
      'referrer-policy': 'no-referrer',
    },
  })
}

function isolatePage(target: Session, request: PagePictureRequest): void {
  async function answer(incoming: Request): Promise<Response> {
    // 后台脚本能自己拼网页出来，不给它拿到脚本。
    if (incoming.headers.has('service-worker')) return respond(404, null)
    if (incoming.method !== 'GET' && incoming.method !== 'HEAD') return respond(405, null)
    const relativePath = resolvePageFile(incoming.url, request.hasFile, request.resolveFile)
    const bytes = relativePath === null ? null : await request.readFile(relativePath).catch(() => null)
    if (relativePath === null || bytes === null) return respond(404, null)
    return respond(200, bytes, describePageFile(relativePath))
  }
  target.protocol.handle('https', answer)
  target.protocol.handle('http', () => respond(403, null))
  target.webRequest.onBeforeRequest((details, decide) => decide({ cancel: !isAllowedPageRequest(details.url) }))
  target.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  target.setPermissionCheckHandler(() => false)
  target.setDevicePermissionHandler(() => false)
  target.setDisplayMediaRequestHandler((_request, respond) => respond({}))
  target.on('will-download', (event, item) => {
    event.preventDefault()
    item.cancel()
  })
}

function buildPageWindowOptions(target: Session, device: PageDevice): BrowserWindowConstructorOptions {
  const { width, height } = pageSizes[device]
  return {
    show: false,
    width,
    height,
    useContentSize: true,
    frame: false,
    skipTaskbar: true,
    focusable: false,
    backgroundColor: '#ffffff',
    webPreferences: {
      session: target,
      offscreen: true,
      sandbox: true,
      additionalArguments: [...isolatedWindowArguments],
      contextIsolation: true,
      nodeIntegration: false,
      ...isolatedWindowPreload,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      disableDialogs: true,
      backgroundThrottling: false,
      devTools: false,
      spellcheck: false,
      autoplayPolicy: 'document-user-activation-required',
    },
  }
}

// 先从头滚到底：很多网页滚到了才把那一段显示出来，不滚就是一片空白。
const settlePage = `(async () => {
  const wait = (time) => new Promise((resolve) => setTimeout(resolve, time))
  await Promise.race([document.fonts.ready, wait(2000)])
  const height = () => Math.max(document.documentElement?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0)
  for (let top = 0; top < Math.min(height(), ${maximumPageHeight}); top += 500) { window.scrollTo({ top, behavior: 'instant' }); await wait(40) }
  window.scrollTo({ top: 0, behavior: 'instant' })
  await Promise.race([Promise.all([...document.images].map((image) => image.decode().catch(() => undefined))), wait(3000)])
  await wait(350)
  return height()
})()`
/** 星芒自己的脚本在单独的环境里跑，网页改不了它用的函数。 */
const isolatedWorldId = 1001

async function drawPage(window: BrowserWindow, request: PagePictureRequest): Promise<PagePicture> {
  // 网页本身读不出来时浏览器会给一张白纸，不能当成画好了。
  await request.readFile(request.page)
  const { webContents } = window
  const { width, height: viewportHeight, scale } = pageSizes[request.device]
  const { debugger: inspector } = webContents
  await removeRealtimeCalls(webContents)
  // 手机也按电脑的排法给 390 宽：网页没写 viewport 时，真手机会按 980 宽缩小，看着全是小字。
  await inspector.sendCommand('Emulation.setDeviceMetricsOverride', { width, height: viewportHeight, deviceScaleFactor: scale, mobile: false })
  await inspector.sendCommand('Emulation.setScrollbarsHidden', { hidden: true })
  await inspector.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: 'light' }] })
  await window.loadURL(buildPageAddress(request.page))
  const height = clampPageHeight(await webContents.executeJavaScriptInIsolatedWorld(isolatedWorldId, [{ code: settlePage }]), viewportHeight)
  const { data } = await inspector.sendCommand('Page.captureScreenshot', {
    format: 'webp', quality: 86, captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 },
  }) as { data: string }
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length === 0 || bytes.length > maximumPictureBytes) throw new Error('网页预览大小异常')
  return { bytes, mimeType: 'image/webp', width, height }
}

export interface PagePictureOptions {
  readonly timeoutMs?: number
  createWindow?(options: BrowserWindowConstructorOptions): BrowserWindow
  sessionFromPartition?(partition: string): Session
}

export interface PagePictureMaker {
  draw(request: PagePictureRequest): Promise<PagePicture>
  /** 正在画的立刻停，窗口关掉，以后不再画。 */
  dispose(): void
}

export function createPagePictureMaker(options: PagePictureOptions = {}): PagePictureMaker {
  const createWindow = options.createWindow ?? ((windowOptions) => new BrowserWindow(windowOptions))
  const sessionFromPartition = options.sessionFromPartition ?? ((partition) => electronSession.fromPartition(partition))
  const disposal = new AbortController()
  let queue: Promise<unknown> = Promise.resolve()

  async function drawAlone(request: PagePictureRequest): Promise<PagePicture> {
    const signals = [disposal.signal, AbortSignal.timeout(options.timeoutMs ?? defaultTimeoutMs), ...(request.signal ? [request.signal] : [])]
    const signal = AbortSignal.any(signals)
    signal.throwIfAborted()
    // 名字不带 persist: 开头，只在内存里，窗口关了就没了。
    const target = sessionFromPartition(`xingmang-version-${randomUUID()}`)
    let window: BrowserWindow | null = null
    try {
      isolatePage(target, request)
      await target.setProxy({ mode: 'fixed_servers', proxyRules: deadProxy, proxyBypassRules: '<-loopback>' })
      signal.throwIfAborted()
      const opened = createWindow(buildPageWindowOptions(target, request.device))
      window = opened
      const { webContents } = opened
      webContents.setAudioMuted(true)
      webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
      webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      const stopped = new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        webContents.once('render-process-gone', () => reject(new Error('网页预览异常退出')))
        // 第一次打开是我们自己发起的，不触发这两个；网页自己要跳走的一律不许。
        webContents.on('will-navigate', (event) => event.preventDefault())
        webContents.on('will-redirect', (event) => event.preventDefault())
      })
      return await Promise.race([drawPage(opened, request), stopped])
    } finally {
      if (window && !window.isDestroyed()) window.destroy()
      target.protocol.unhandle('https')
      target.protocol.unhandle('http')
      void target.clearStorageData().catch(() => undefined)
    }
  }

  return {
    /** 一次只画一张：每张要开一个网页进程，几家同时画会把客户电脑拖慢。 */
    draw(request) {
      const drawn = queue.then(() => drawAlone(request))
      queue = drawn.catch(() => undefined)
      return drawn
    },
    dispose() {
      disposal.abort(new Error('网页预览已关闭'))
    },
  }
}
