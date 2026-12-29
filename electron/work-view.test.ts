import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { WebContentsViewConstructorOptions } from 'electron'
import { isolatedWindowArguments, isolatedWindowPreload } from './isolated-window'
import { buildWorkStorageKey } from './work-storage'
import { createWorkResponder, isWorkAddress, openWorkView, type MediaWorkContent, type WorkContent, type WorkViewOptions } from './work-view'

const showMessageBox = vi.hoisted(() => vi.fn(() => new Promise<never>(() => undefined)))
vi.mock('electron', () => ({ WebContentsView: class {}, dialog: { showMessageBox } }))

const host = 'work-1.invalid'
const page: WorkContent = {
  kind: 'web',
  storageKey: buildWorkStorageKey({ siteId: 'xm', userId: 7 }, `page-${'a'.repeat(24)}`),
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
    // 后台脚本装不上：它会一直留着，还能拼出不带上面那些规定的网页。
    expect((await respond(get('/js/%E5%BA%94%E7%94%A8.js', { 'service-worker': 'script' }))).status).toBe(404)
  })

  it('serves a uniquely named resource even when the page differs in case', async () => {
    const files = new Map([
      ['Index.HTML', Buffer.from('<link rel="stylesheet" href="styles/主题.css">')],
      ['Styles/主题.CSS', Buffer.from('body{}')],
      ['Images/Logo.PNG', Buffer.from('logo')],
      ['Help/Index.HTML', Buffer.from('help')],
    ])
    const respond = createWorkResponder(host, { ...page, work: { entry: 'Index.HTML', files } })
    const style = await respond(get('/styles/%E4%B8%BB%E9%A2%98.css?v=1'))
    expect([style.status, await style.text(), style.headers.get('content-type')]).toEqual([200, 'body{}', 'text/css; charset=utf-8'])
    expect(await (await respond(get('/images/logo.png'))).text()).toBe('logo')
    expect(await (await respond(get('/HELP/'))).text()).toBe('help')
    for (const path of ['/logo.png', '/elsewhere/logo.png', '/..%2fimages/logo.png', 'https://other.invalid/images/logo.png']) {
      expect((await respond(get(path))).status, path).toBe(404)
    }
    expect((await respond(get('/images/logo.png', { 'service-worker': 'script' }))).status).toBe(404)
  })

  it('prefers exact names and refuses to guess between case variants in a work', async () => {
    const files = new Map([['index.html', Buffer.from('home')], ['A.js', Buffer.from('first')], ['a.js', Buffer.from('second')]])
    const respond = createWorkResponder(host, { ...page, work: { entry: 'index.html', files } })
    expect(await (await respond(get('/A.js'))).text()).toBe('first')
    expect(await (await respond(get('/a.js'))).text()).toBe('second')
    expect((await respond(get('/a.JS'))).status).toBe(404)
  })

  it('leaves the encoding of an old page to the page, byte for byte as it was picked', async () => {
    const old = Buffer.from([0x3c, 0x70, 0x3e, 0xbc, 0xc7, 0xd5, 0xcb])
    const respond = createWorkResponder(host, { ...page, work: { entry: 'index.html', files: new Map([['index.html', old]]) } } as WorkContent)
    const index = await respond(get('/'))
    expect(index.headers.get('content-type')).toBe('text/html')
    expect(index.headers.get('content-security-policy')).toContain("connect-src 'self' data: blob:")
    expect(Buffer.from(await index.arrayBuffer())).toEqual(old)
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

function createFakeSession() {
  const requests: Array<(details: { url: string }, callback: (answer: { cancel?: boolean }) => void) => void> = []
  const session = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), setDevicePermissionHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn(),
    webRequest: { onBeforeRequest: (listener: (typeof requests)[number]) => { requests.push(listener) } },
    protocol: { handle: vi.fn() },
    setProxy: vi.fn(async () => undefined), flushStorageData: vi.fn(), storagePath: null,
  })
  return { requests, session }
}

function createFakes(load: () => Promise<void> = async () => undefined, content: WorkContent = page, shared = createFakeSession()) {
  const { requests, session } = shared
  const contents = Object.assign(new EventEmitter(), {
    session, isDestroyed: () => false, close: vi.fn(), loadURL: vi.fn(load), setZoomFactor: vi.fn(),
    setWindowOpenHandler: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn(), capturePage: vi.fn(async (): Promise<unknown> => null),
    debugger: { isAttached: () => false, attach: vi.fn(), sendCommand: vi.fn(async () => ({})) }, navigationHistory: { clear: vi.fn() },
  })
  const view = { webContents: contents, setBounds: vi.fn(), setVisible: vi.fn(), setBorderRadius: vi.fn(), setBackgroundColor: vi.fn() }
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), { getZoomFactor: (): number => 1.25, focus: vi.fn() }),
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  })
  const created: WebContentsViewConstructorOptions[] = []
  const onOpen = vi.fn()
  const onFailed = vi.fn()
  const onStorageFull = vi.fn()
  const onShortcut = vi.fn()
  const open = () => openWorkView({
    window: window as never, content, place: { bounds: { x: 80, y: 40, width: 800, height: 400 }, visible: true }, onOpen, onFailed, onStorageFull, onShortcut,
  } satisfies WorkViewOptions, (options) => { created.push(options); return view as never })
  return { session, contents, view, window, created, requests, onOpen, onFailed, onShortcut, open }
}

describe('isolated work view', () => {
  it('gives the page nothing and keeps what was typed in one local place per work', async () => {
    const { created, contents, session, open } = createFakes()
    const work = open()
    work.close()
    open()
    const [first, second] = created.map(({ webPreferences }) => webPreferences!)
    expect(first).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, devTools: false, webSecurity: true })
    // 这一段只拿走接口，见 isolated-window-preload.test.ts。
    expect(first).toMatchObject(isolatedWindowPreload)
    expect(first.additionalArguments).toEqual(isolatedWindowArguments)
    expect(first.partition).toMatch(/^persist:work-[0-9a-f]{32}$/)
    expect(second.partition).toBe(first.partition)
    const address = `https://${first.partition!.slice('persist:'.length)}.invalid/`
    await vi.waitFor(() => expect(contents.loadURL).toHaveBeenCalledWith(address))
    // 浏览器按地址分存储，地址变了就读不到上次填的。
    expect(contents.loadURL.mock.calls).toEqual([['about:blank'], [address]])
    contents.emit('destroyed')
    expect(session.flushStorageData).toHaveBeenCalled()

    const someoneElse = createFakes(undefined, { ...page, storageKey: buildWorkStorageKey({ siteId: 'xm', userId: 8 }, `page-${'a'.repeat(24)}`) })
    someoneElse.open()
    expect(someoneElse.created[0].webPreferences!.partition).not.toBe(first.partition)
  })

  it('takes real-time calls away before a web work is opened, and leaves no blank page to go back to', async () => {
    const { contents, onOpen, open } = createFakes()
    open()
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledOnce())
    const { sendCommand } = contents.debugger
    const calls = sendCommand.mock.calls as unknown as [string, { source?: string }?][]
    expect(calls.map(([command]) => command)).toEqual(['Page.enable', 'Page.addScriptToEvaluateOnNewDocument'])
    expect(sendCommand.mock.invocationCallOrder[1]).toBeLessThan(contents.loadURL.mock.invocationCallOrder[1])
    expect(contents.navigationHistory.clear).toHaveBeenCalledOnce()
    // 真跑一遍这段脚本，两个名字都要没有。
    const globals = { RTCPeerConnection: class {}, webkitRTCPeerConnection: class {}, kept: 1 }
    new Function('globalThis', calls[1][1]?.source ?? '')(globals)
    expect(globals).toEqual({ kept: 1 })
  })

  it('does not open a work whose limits could not be put in place', async () => {
    const { contents, onOpen, onFailed, open } = createFakes()
    contents.debugger.sendCommand.mockRejectedValue(new Error('no answer'))
    open()
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledExactlyOnceWith('no answer'))
    expect(contents.loadURL.mock.calls).toEqual([['about:blank']])
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('uses one in-memory place for every picture and video, and takes nothing from one to the next', async () => {
    const shared = createFakeSession()
    const respond = (url: string) => (shared.session.protocol.handle.mock.calls[0][1] as (request: ReturnType<typeof get>) => Promise<Response>)(get(url))
    const cancelled = (url: string) => {
      let answer: boolean | undefined
      shared.requests[0]({ url }, ({ cancel }) => { answer = cancel })
      return answer
    }
    const allowed = () => {
      const asked = vi.fn()
      shared.session.setPermissionRequestHandler.mock.calls[0][0]({}, 'media', asked)
      return [asked.mock.calls[0][0], shared.session.setPermissionCheckHandler.mock.calls[0][0](), shared.session.setDevicePermissionHandler.mock.calls[0][0]()]
    }
    const partitions = new Set<string | undefined>()
    const addresses = new Set<string>()
    let previous: string | null = null
    for (let index = 0; index < 50; index += 1) {
      const bytes = Buffer.from(`content ${index}`)
      const { contents, created, open } = createFakes(undefined, {
        kind: index % 2 ? 'video' : 'image', title: `第 ${index} 个`, read: async () => ({ bytes, totalBytes: bytes.length, mimeType: 'image/png' }),
      }, shared)
      const work = open()
      await new Promise((resolve) => { setImmediate(resolve) })
      const address = (contents.loadURL.mock.calls as unknown as string[][])[0][0]
      expect(created[0].webPreferences).not.toHaveProperty('preload')
      partitions.add(created[0].webPreferences!.partition)
      addresses.add(address)
      expect([cancelled(address), await (await respond(`${address}media`)).text()]).toEqual([false, `content ${index}`])
      expect(await (await respond(address)).text()).toContain(`第 ${index} 个`)
      if (previous) expect([cancelled(previous), (await respond(`${previous}media`)).status]).toEqual([true, 404])
      expect(cancelled('https://example.com/')).toBe(true)
      expect(allowed()).toEqual([false, false, false])
      work.close()
      expect([cancelled(address), (await respond(`${address}media`)).status]).toEqual([true, 404])
      previous = address
    }
    expect([partitions.size, addresses.size]).toEqual([1, 50])
    // 锁只上一次；在内存里，跟网页作品按账号留存的那几份不是一处。
    expect([shared.requests.length, shared.session.protocol.handle.mock.calls.length, shared.session.listenerCount('will-download')]).toEqual([1, 2, 1])
    const [partition] = partitions
    expect(partition).not.toMatch(/^persist:/)
    const web = createFakes()
    web.open()
    expect(web.created[0].webPreferences!.partition).toBe(`persist:work-${(page as { storageKey: string }).storageKey}`)
  })

  it('stops serving a picture as soon as the next one is opened, and closing it late does not take the next one away', async () => {
    const shared = createFakeSession()
    const picture = (text: string) => createFakes(undefined, { kind: 'image', title: text, read: async () => ({ bytes: Buffer.from(text), totalBytes: text.length, mimeType: 'image/png' }) }, shared)
    const [first, second] = [picture('first'), picture('second')]
    const old = first.open()
    second.open()
    await vi.waitFor(() => expect(second.contents.loadURL).toHaveBeenCalledOnce())
    const [oldAddress, address] = [first, second].map(({ contents }) => (contents.loadURL.mock.calls as unknown as string[][])[0][0])
    const respond = (url: string) => (shared.session.protocol.handle.mock.calls[0][1] as (request: ReturnType<typeof get>) => Promise<Response>)(get(url))
    expect([(await respond(`${oldAddress}media`)).status, await (await respond(`${address}media`)).text()]).toEqual([404, 'second'])
    old.close()
    expect(await (await respond(`${address}media`)).text()).toBe('second')
  })

  it('stays locked when the same work is opened again, and serves nothing once it is closed', async () => {
    const { session, requests, open } = createFakes()
    open().close()
    const cancelled = (url: string) => {
      let answer: boolean | undefined
      requests[0]({ url }, ({ cancel }) => { answer = cancel })
      return answer
    }
    const own = `https://work-${(page as { storageKey: string }).storageKey}.invalid/`
    const respond = session.protocol.handle.mock.calls[0][1] as (request: ReturnType<typeof get>) => Promise<Response>
    expect(cancelled(own)).toBe(true)
    expect((await respond(get(own))).status).toBe(404)
    open()
    expect(cancelled(own)).toBe(false)
    expect((await respond(get(own))).status).toBe(200)
    expect(cancelled('https://example.com/')).toBe(true)
    // 锁只上一次，中间没有拆下来的时候。
    expect(session.protocol.handle.mock.calls.map(([scheme]) => scheme)).toEqual(['https', 'http'])
    expect([requests.length, session.listenerCount('will-download')]).toEqual([1, 1])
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

  function pressIn(contents: EventEmitter, input: Record<string, unknown>): boolean {
    const preventDefault = vi.fn()
    contents.emit('before-input-event', { preventDefault }, { type: 'keyDown', control: false, meta: false, alt: false, shift: false, isAutoRepeat: false, isComposing: false, ...input })
    return preventDefault.mock.calls.length === 1
  }

  it('hands over the shortcuts of the app, and takes the cursor back first', async () => {
    const image: WorkContent = { kind: 'image', title: '海报', read: async () => ({ bytes: Buffer.alloc(0), totalBytes: 0, mimeType: 'image/png' }) }
    const { contents, window, onOpen, onShortcut, open } = createFakes(undefined, image)
    const order: string[] = []
    window.webContents.focus.mockImplementation(() => { order.push('focus') })
    onShortcut.mockImplementation((shortcut: string) => { order.push(shortcut) })
    const press = (input: Record<string, unknown>) => pressIn(contents, input)
    const work = open()
    // 还没打开时这一层没有露出来。
    expect(press({ key: 'F1' })).toBe(false)
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledOnce())
    expect(press({ key: 'F1' })).toBe(true)
    expect(order).toEqual(['focus', 'help'])
    // 按住不放不再开第二次，也不漏给网页；别的键一个都不拿。
    expect(press({ key: 'F1', isAutoRepeat: true })).toBe(true)
    expect(press({ key: 'a' })).toBe(false)
    expect(press({ key: 'n', control: true })).toBe(false)
    expect(order).toEqual(['focus', 'help'])
    work.place({ bounds: { x: 0, y: 0, width: 400, height: 200 }, visible: false })
    expect(press({ key: 'F1' })).toBe(false)
    work.place({ bounds: { x: 0, y: 0, width: 400, height: 200 }, visible: true })
    work.close()
    expect(press({ key: 'F1' })).toBe(false)
    expect(onShortcut).toHaveBeenCalledOnce()
  })

  it('leaves the keys that would close a web work to the page', async () => {
    const { contents, window, onOpen, onShortcut, open } = createFakes()
    open()
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledOnce())
    expect([{ key: 'F1' }, { key: 'ArrowLeft', alt: true }, { key: '[', meta: true }].map((input) => pressIn(contents, input))).toEqual([false, false, false])
    expect([onShortcut.mock.calls.length, window.webContents.focus.mock.calls.length]).toEqual([0, 0])
    const held = process.platform === 'darwin' ? { meta: true } : { control: true }
    expect([{ key: ',', ...held }, { key: 'k', ...held }].map((input) => pressIn(contents, input))).toEqual([true, true])
    expect(onShortcut.mock.calls).toEqual([['settings'], ['search']])
  })

  it('shows what a page asks only while the work is in sight, and answers no when it is closed', async () => {
    showMessageBox.mockClear()
    const { contents, onOpen, open } = createFakes()
    contents.on('-run-dialog', vi.fn())
    const work = open()
    const ask = () => {
      const answer = vi.fn()
      contents.emit('-run-dialog', { dialogType: 'confirm', messageText: '要清空吗' }, answer)
      return answer
    }
    // 还没打开完就问的也要弹：不答，网页就打开不完。
    ask()
    expect(showMessageBox).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledOnce())
    contents.emit('-cancel-dialogs')
    const bounds = { x: 0, y: 0, width: 400, height: 200 }
    work.place({ bounds, visible: false })
    const later = ask()
    expect(showMessageBox).toHaveBeenCalledOnce()
    work.place({ bounds, visible: true })
    expect(showMessageBox).toHaveBeenCalledTimes(2)
    work.place({ bounds, visible: false })
    expect(later).not.toHaveBeenCalled()
    work.close()
    expect(later.mock.calls).toEqual([[false, '']])
    expect(showMessageBox).toHaveBeenCalledTimes(2)
  })

  it('gives a picture of what is showing, and none when nothing is or the system has none', async () => {
    const { contents, onOpen, open } = createFakes()
    const pictureOf = (width: number, empty = false) => {
      const image = { isEmpty: () => empty, getSize: () => ({ width, height: 100 }), toJPEG: () => Buffer.from(`w${width}`), resize: vi.fn(({ width: next }: { width: number }) => pictureOf(next)) }
      return image as { isEmpty(): boolean; getSize(): { width: number; height: number }; toJPEG(): Buffer; resize(size: { width: number }): unknown }
    }
    contents.capturePage.mockImplementation(async () => pictureOf(1_800))
    const work = open()
    expect(await work.capture()).toBeNull()
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledOnce())
    expect(await work.capture()).toBe(`data:image/jpeg;base64,${Buffer.from('w1800').toString('base64')}`)
    contents.capturePage.mockResolvedValueOnce(pictureOf(5_000))
    expect(await work.capture()).toBe(`data:image/jpeg;base64,${Buffer.from('w2560').toString('base64')}`)
    contents.capturePage.mockResolvedValueOnce(pictureOf(0, true))
    expect(await work.capture()).toBeNull()
    contents.capturePage.mockRejectedValueOnce(new Error('Current display surface not available for capture'))
    expect(await work.capture()).toBeNull()
    // 藏着的不截：这会儿露出来的是弹窗，或者登录页。
    const taken = contents.capturePage.mock.calls.length
    work.place({ bounds: { x: 0, y: 0, width: 400, height: 200 }, visible: false })
    expect(await work.capture()).toBeNull()
    expect(contents.capturePage).toHaveBeenCalledTimes(taken)
    work.place({ bounds: { x: 0, y: 0, width: 400, height: 200 }, visible: true })
    const late = work.capture()
    work.close()
    expect(await late).toBeNull()
  })

  it('keeps the work content and its bounds at the same scale when the host zoom changes', async () => {
    const { window, view, contents, onOpen, open } = createFakes()
    const work = open()
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledOnce())
    expect(contents.setZoomFactor).toHaveBeenLastCalledWith(1.25)
    const bounds = { x: 4, y: 6, width: 400, height: 200 }
    window.webContents.getZoomFactor = () => 1.5
    work.place({ bounds, visible: true })
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 6, y: 9, width: 600, height: 300 })
    expect(contents.setZoomFactor).toHaveBeenLastCalledWith(1.5)
    work.place({ bounds, visible: false })
    window.webContents.getZoomFactor = () => 1
    work.place({ bounds, visible: true })
    work.close()
    work.place({ bounds, visible: true })
    expect(contents.setZoomFactor.mock.calls).toEqual([[1.25], [1.5], [1]])
  })

  it('shows itself only once loaded, follows the zoomed page, and steps aside for dialogs', async () => {
    const { view, contents, onOpen, open } = createFakes()
    const work = open()
    expect(view.setVisible).not.toHaveBeenCalledWith(true)
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledOnce())
    expect(contents.loadURL).toHaveBeenLastCalledWith(expect.stringMatching(/^https:\/\/work-[0-9a-f]{32}\.invalid\/$/))
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 100, y: 50, width: 1000, height: 500 })
    expect(view.setVisible).toHaveBeenLastCalledWith(true)
    work.place({ bounds: { x: 0, y: 0, width: 400, height: 200 }, visible: false })
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 500, height: 250 })
    expect(view.setVisible).toHaveBeenLastCalledWith(false)
  })

  it('gives a page a moment to save when it is closed, but does not let it refuse', () => {
    vi.useFakeTimers()
    try {
      const { contents, open } = createFakes()
      open().close()
      expect(contents.close.mock.calls).toEqual([[{ waitForBeforeUnload: true }]])
      const refusing = { preventDefault: vi.fn() }
      contents.emit('will-prevent-unload', refusing)
      expect(refusing.preventDefault).toHaveBeenCalledOnce()
      vi.advanceTimersByTime(1_000)
      expect(contents.close.mock.calls).toEqual([[{ waitForBeforeUnload: true }], []])
    } finally {
      vi.useRealTimers()
    }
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
