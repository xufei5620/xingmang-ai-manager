import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { WebContentsViewConstructorOptions } from 'electron'
import { createWorkResponder, isWorkAddress, openWorkView, type MediaWorkContent, type WorkContent, type WorkViewOptions } from './work-view'

vi.mock('electron', () => ({ WebContentsView: class {} }))

const host = 'work-1.invalid'
const page: WorkContent = {
  kind: 'web',
  work: { entry: 'index.html', files: new Map([['index.html', Buffer.from('<p>hi</p>')], ['js/应用.js', Buffer.from('1')], ['about/index.html', Buffer.from('about')]]) },
}

function get(path: string, headers: Record<string, string> = {}, method = 'GET') {
  return { url: path.includes('://') ? path : `https://${host}${path}`, method, headers: new Headers(headers) }
}

describe('work responder', () => {
  it('serves only files of the opened work, with a policy that keeps the page offline', async () => {
    const respond = createWorkResponder(host, page)
    const index = await respond(get('/'))
    expect([index.status, await index.text(), index.headers.get('content-type')]).toEqual([200, '<p>hi</p>', 'text/html; charset=utf-8'])
    const policy = index.headers.get('content-security-policy')!
    expect(policy).not.toMatch(/https?:/)
    for (const rule of ["connect-src 'self' data: blob:", "form-action 'none'", "object-src 'none'", "webrtc 'block'"]) expect(policy).toContain(rule)
    expect((await respond(get('/js/%E5%BA%94%E7%94%A8.js'))).status).toBe(200)
    expect(await (await respond(get('/about/'))).text()).toBe('about')
    for (const path of ['/missing.js', '/%2e%2e/x', '/%E0%A4%A', 'https://example.com/', `http://${host}/`, 'https://other.invalid/index.html']) {
      expect((await respond(get(path))).status, path).toBe(404)
    }
    expect((await respond(get('/', {}, 'POST'))).status).toBe(404)
  })

  it('plays a video piece by piece and hides why a file is gone', async () => {
    const bytes = Buffer.from('0123456789')
    const read = vi.fn<MediaWorkContent['read']>(async (select) => {
      const range = select(bytes.length)
      return { bytes: range ? bytes.subarray(range.start, range.end + 1) : Buffer.alloc(0), totalBytes: bytes.length, mimeType: 'video/mp4' }
    })
    const respond = createWorkResponder(host, { kind: 'video', title: '"><script>alert(1)</script>', read })
    const html = await (await respond(get('/'))).text()
    expect(html).not.toContain('<script>')
    const part = await respond(get('/media', { range: 'bytes=2-4' }))
    expect([part.status, await part.text(), part.headers.get('content-range')]).toEqual([206, '234', 'bytes 2-4/10'])
    expect((await respond(get('/media', { range: 'bytes=99-' }))).status).toBe(416)
    expect(await (await respond(get('/media'))).text()).toBe('0123456789')
    read.mockRejectedValue(new Error('C:\\Users\\demo gone'))
    const gone = await respond(get('/media'))
    expect([gone.status, await gone.text()]).toEqual([404, ''])
  })
})

function createFakes(load: () => Promise<void> = async () => undefined) {
  const requests: Array<(details: { url: string }, callback: (answer: { cancel?: boolean }) => void) => void> = []
  const session = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), setDevicePermissionHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn(),
    webRequest: { onBeforeRequest: (listener: (typeof requests)[number]) => { requests.push(listener) } },
    protocol: { handle: vi.fn() },
    setProxy: vi.fn(async () => undefined),
  })
  const contents = Object.assign(new EventEmitter(), {
    session, isDestroyed: () => false, close: vi.fn(), loadURL: vi.fn(load), setZoomFactor: vi.fn(),
    setWindowOpenHandler: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn(),
  })
  const view = { webContents: contents, setBounds: vi.fn(), setVisible: vi.fn(), setBorderRadius: vi.fn(), setBackgroundColor: vi.fn() }
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), { getZoomFactor: () => 1.25 }),
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  })
  const created: WebContentsViewConstructorOptions[] = []
  const onOpen = vi.fn()
  const onFailed = vi.fn()
  const open = () => openWorkView({
    window: window as never, content: page, place: { bounds: { x: 80, y: 40, width: 800, height: 400 }, visible: true }, onOpen, onFailed,
  } satisfies WorkViewOptions, (options) => { created.push(options); return view as never })
  return { session, contents, view, window, created, requests, onOpen, onFailed, open }
}

describe('isolated work view', () => {
  it('has no preload and a fresh in-memory partition every time', () => {
    const { created, open } = createFakes()
    open()
    open()
    const [first, second] = created.map(({ webPreferences }) => webPreferences!)
    expect(first).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, devTools: false, webSecurity: true })
    expect(first).not.toHaveProperty('preload')
    expect(first.partition).not.toBe(second.partition)
    expect(first.partition).not.toMatch(/^persist:/)
  })

  it('refuses permissions, downloads, windows, the network, and leaving', () => {
    const { session, contents, requests, open } = createFakes()
    open()
    const asked = vi.fn()
    session.setPermissionRequestHandler.mock.calls[0][0]({}, 'media', asked)
    expect(asked).toHaveBeenCalledWith(false)
    expect(session.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false)
    expect(session.setDevicePermissionHandler.mock.calls[0][0]()).toBe(false)
    expect(contents.setWindowOpenHandler.mock.calls[0][0]({ url: 'https://example.com' })).toEqual({ action: 'deny' })
    expect(contents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp')
    expect(session.setProxy).toHaveBeenCalledWith({ mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:9', proxyBypassRules: '<-loopback>' })
    const cancelled = (url: string) => {
      let answer: boolean | undefined
      requests[0]({ url }, ({ cancel }) => { answer = cancel })
      return answer
    }
    for (const url of ['https://example.com/x', 'http://127.0.0.1:8080/', 'ws://example.com', 'wss://example.com', 'file:///C:/x', 'xingmang://app/']) expect(cancelled(url), url).toBe(true)
    expect(cancelled('data:text/plain,x')).toBe(false)
    const stopped = (name: string, event: Record<string, unknown>) => {
      const preventDefault = vi.fn()
      contents.emit(name, { preventDefault, ...event })
      return preventDefault.mock.calls.length === 1
    }
    expect(stopped('will-navigate', { url: 'https://example.com/' })).toBe(true)
    expect(stopped('will-redirect', { url: 'https://example.com/' })).toBe(true)
    expect(stopped('will-frame-navigate', { url: 'https://example.com/', isMainFrame: false })).toBe(true)
    expect(stopped('will-frame-navigate', { url: 'about:srcdoc', isMainFrame: false })).toBe(false)
    expect(stopped('will-frame-navigate', { url: 'data:text/html,x', isMainFrame: true })).toBe(true)
    const download = { preventDefault: vi.fn() }
    session.emit('will-download', download)
    expect(download.preventDefault).toHaveBeenCalledOnce()
    expect(isWorkAddress('https://work-1.invalid.example.com/', host)).toBe(false)
    expect(isWorkAddress(`https://${host}/a.html`, host)).toBe(true)
  })

  it('shows itself only once loaded, follows the zoomed page, and steps aside for dialogs', async () => {
    const { view, contents, onOpen, open } = createFakes()
    const work = open()
    expect(view.setVisible).not.toHaveBeenCalledWith(true)
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledOnce())
    expect(contents.loadURL).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^https:\/\/work-[0-9a-f-]+\.invalid\/$/))
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 100, y: 50, width: 1000, height: 500 })
    expect(view.setVisible).toHaveBeenLastCalledWith(true)
    work.place({ bounds: { x: 0, y: 0, width: 400, height: 200 }, visible: false })
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 500, height: 250 })
    expect(view.setVisible).toHaveBeenLastCalledWith(false)
  })

  it('goes away when closed, when it crashes, and when the main page reloads', async () => {
    const closed = createFakes()
    const work = closed.open()
    work.close()
    work.close()
    expect(closed.contents.close).toHaveBeenCalledOnce()
    expect(closed.window.contentView.removeChildView).toHaveBeenCalledOnce()
    await Promise.resolve()
    expect(closed.contents.loadURL).not.toHaveBeenCalled()
    expect(closed.window.listenerCount('closed') + closed.window.webContents.listenerCount('did-start-navigation')).toBe(0)

    const reloaded = createFakes()
    reloaded.open()
    reloaded.window.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    expect(reloaded.contents.close).not.toHaveBeenCalled()
    reloaded.window.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(reloaded.contents.close).toHaveBeenCalledOnce()

    const crashed = createFakes()
    crashed.open()
    crashed.contents.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(crashed.onFailed).toHaveBeenCalledExactlyOnceWith('crashed')

    const broken = createFakes(async () => { throw new Error('ERR_FAILED') })
    broken.open()
    await vi.waitFor(() => expect(broken.onFailed).toHaveBeenCalledExactlyOnceWith('ERR_FAILED'))
    expect(broken.contents.close).toHaveBeenCalledOnce()
  })
})
