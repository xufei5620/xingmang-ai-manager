import type { BrowserWindow, BrowserWindowConstructorOptions, Session } from 'electron'
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { isolatedWindowArguments, isolatedWindowPreload } from '../isolated-window'
import { createWebFileResolver } from '../work-package'
import { buildPageAddress, clampPageHeight, createPagePictureMaker, describePageFile, isAllowedPageRequest, resolvePageFile, type PagePictureRequest } from './page-picture'

vi.mock('electron', () => ({ BrowserWindow: class {}, session: {} }))

type Handler = (request: Request) => Promise<Response> | Response

function createFakes(measure: () => Promise<unknown> = async () => 900) {
  const handlers = new Map<string, Handler>()
  const session = Object.assign(new EventEmitter(), {
    protocol: { handle: vi.fn((scheme: string, handler: Handler) => { handlers.set(scheme, handler) }), unhandle: vi.fn() },
    webRequest: { onBeforeRequest: vi.fn() },
    setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), setDevicePermissionHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn(),
    setProxy: vi.fn(async () => undefined), clearStorageData: vi.fn(async () => undefined),
  })
  const contents = Object.assign(new EventEmitter(), {
    setAudioMuted: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn(),
    executeJavaScriptInIsolatedWorld: vi.fn(measure),
    loadURL: vi.fn(async () => undefined),
    debugger: { isAttached: () => false, attach: vi.fn(), sendCommand: vi.fn(async (command: string) => command === 'Page.captureScreenshot' ? { data: Buffer.from('picture').toString('base64') } : {}) },
  })
  const window = { webContents: contents, loadURL: vi.fn(async () => undefined), destroy: vi.fn(), isDestroyed: () => false }
  const partitions: string[] = []
  const windowOptions: BrowserWindowConstructorOptions[] = []
  const maker = createPagePictureMaker({
    timeoutMs: 80,
    sessionFromPartition: (partition) => { partitions.push(partition); return session as unknown as Session },
    createWindow: (options) => { windowOptions.push(options); return window as unknown as BrowserWindow },
  })
  return { maker, session, contents, window, handlers, partitions, windowOptions }
}

const request: PagePictureRequest = { page: 'index.html', device: 'desktop', hasFile: (name) => name === 'index.html', readFile: async () => Buffer.from('<p>') }

describe('page addresses', () => {
  const files = new Map(['index.html', '图片/a b.png', 'shop/index.html', '%2e.txt'].map((name) => [name, true] as const))
  const resolve = createWebFileResolver(files)
  const find = (address: string) => resolvePageFile(address, (name) => files.has(name), resolve)

  it('finds only the files of the version', () => {
    expect(find(buildPageAddress('图片/a b.png'))).toBe('图片/a b.png')
    expect(find('https://version.invalid/')).toBe('index.html')
    expect(find('https://version.invalid/shop/')).toBe('shop/index.html')
    expect(find('https://version.invalid/index.html?v=2#top')).toBe('index.html')
    for (const address of ['https://version.invalid/.env', 'https://version.invalid/..%2findex.html', 'https://version.invalid//etc/passwd', 'https://version.invalid.evil.com/index.html', 'https://a:b@version.invalid/index.html', 'http://version.invalid/index.html', 'file:///index.html', 'https://version.invalid/%zz', 'x']) {
      expect(find(address), address).toBeNull()
    }
  })

  it('never asks for a name outside the version even when the list would say yes', () => {
    const lookup = vi.fn((name: string) => name)
    expect(resolvePageFile('https://version.invalid/..%2f..%2fgroup.json', () => true, lookup)).toBeNull()
    expect(lookup).not.toHaveBeenCalled()
    expect(resolvePageFile('https://version.invalid/a.png', () => false, () => '../group.json')).toBeNull()
  })

  it('prefers an exact directory index over a different case variant', () => {
    const listing = new Map([['Shop/Index.HTML', true], ['shop/index.htm', true]])
    const lookup = createWebFileResolver(listing)
    expect(resolvePageFile('https://version.invalid/shop/', (name) => listing.has(name), lookup)).toBe('shop/index.htm')
    expect(resolvePageFile('https://version.invalid/SHOP/', (name) => listing.has(name), lookup)).toBe('Shop/Index.HTML')
  })

  it('lets nothing but the version itself be requested', () => {
    expect(['https://version.invalid/a.css', 'data:image/png;base64,AA', 'blob:https://version.invalid/1'].every(isAllowedPageRequest)).toBe(true)
    expect(['http://127.0.0.1/', 'https://version.invalid.evil.com/', 'https://example.com/', 'ws://version.invalid/', 'file:///etc/passwd', 'blob:https://example.com/1'].some(isAllowedPageRequest)).toBe(false)
  })

  it('does not trust the height a page reports', () => {
    expect([Infinity, NaN, '900', null, -5, 1e9, 1200.2].map((value) => clampPageHeight(value, 760))).toEqual([760, 760, 760, 760, 760, 6000, 1201])
  })

  it('serves unknown files as plain bytes', () => {
    expect(describePageFile('a.HTML')).toContain('text/html')
    expect(describePageFile('run.exe')).toBe('application/octet-stream')
  })
})

describe('createPagePictureMaker', () => {
  it('keeps exact snapshot lookups and reports missing scripts for a teamwork preview', async () => {
    const { maker, handlers } = createFakes()
    const hasFile = vi.fn((name: string) => name === 'index.html' || name === 'app.js')
    const readFile = vi.fn(async (name: string) => Buffer.from(name))
    await maker.draw({ page: 'index.html', device: 'desktop', hasFile, readFile })
    const get = (name: string) => handlers.get('https')!(new Request(`https://version.invalid/${name}`))
    expect(await (await get('app.js')).text()).toBe('app.js')
    expect((await get('APP.js')).status).toBe(404)
    expect(hasFile).toHaveBeenCalledWith('APP.js')
    expect(readFile.mock.calls.flat()).toEqual(['index.html', 'app.js'])
  })

  it('reads only the listed spelling of a unique match and never guesses between case variants', async () => {
    const { maker, handlers } = createFakes()
    const files = new Map([['index.html', 'home'], ['Img/Logo.PNG', 'logo'], ['A.js', 'first'], ['a.js', 'second']])
    const readFile = vi.fn(async (name: string) => Buffer.from(files.get(name)!))
    await maker.draw({ ...request, hasFile: (name) => files.has(name), resolveFile: createWebFileResolver(files), readFile })
    const get = (path: string) => handlers.get('https')!(new Request(`https://version.invalid/${path}`))
    const image = await get('img/logo.png?v=1')
    expect([image.status, await image.text(), image.headers.get('content-type')]).toEqual([200, 'logo', 'image/png'])
    expect(await (await get('A.js')).text()).toBe('first')
    expect(await (await get('a.js')).text()).toBe('second')
    expect((await get('a.JS')).status).toBe(404)
    expect((await get('other/logo.png')).status).toBe(404)
    expect(readFile.mock.calls.flat()).toEqual(['index.html', 'Img/Logo.PNG', 'A.js', 'a.js'])
  })

  it('opens a hidden sandboxed window that gives the page nothing, in a throwaway partition, and closes it', async () => {
    const { maker, session, contents, window, partitions, windowOptions } = createFakes()
    expect(await maker.draw(request)).toMatchObject({ bytes: Buffer.from('picture'), width: 1120, height: 900 })
    await maker.draw(request)
    const [options] = windowOptions
    expect(options).toMatchObject({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, webviewTag: false, disableDialogs: true } })
    // 这一段只拿走接口，见 isolated-window-preload.test.ts。
    expect(options?.webPreferences).toMatchObject(isolatedWindowPreload)
    expect(new Set(partitions).size).toBe(2)
    expect(partitions.some((name) => name.startsWith('persist:'))).toBe(false)
    expect(session.setProxy).toHaveBeenCalledWith({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:9', proxyBypassRules: '<-loopback>' })
    expect(contents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp')
    expect(contents.setWindowOpenHandler.mock.calls[0]?.[0]()).toEqual({ action: 'deny' })
    expect(window.destroy).toHaveBeenCalledTimes(2)
  })

  it('starts the window with the arguments every isolated window shares', async () => {
    const { maker, windowOptions } = createFakes()
    await maker.draw(request)
    expect(windowOptions[0]?.webPreferences?.additionalArguments).toEqual(isolatedWindowArguments)
  })

  it('takes peer connections away before the page is opened', async () => {
    const { maker, contents, window } = createFakes()
    await maker.draw(request)
    const { sendCommand } = contents.debugger
    const calls = sendCommand.mock.calls as unknown as [string, { source?: string }?][]
    const enabled = calls.findIndex(([command]) => command === 'Page.enable')
    const added = calls.findIndex(([command]) => command === 'Page.addScriptToEvaluateOnNewDocument')
    expect(enabled).toBeGreaterThanOrEqual(0)
    expect(added).toBeGreaterThan(enabled)
    const opened = window.loadURL.mock.calls.findIndex(([address]: unknown[]) => address === buildPageAddress('index.html'))
    expect(sendCommand.mock.invocationCallOrder[added]).toBeLessThan(window.loadURL.mock.invocationCallOrder[opened])
    // 真跑一遍这段脚本，两个名字都要没有。
    const page = { RTCPeerConnection: class {}, webkitRTCPeerConnection: class {}, kept: 1 }
    new Function('globalThis', calls[added][1]?.source ?? '')(page)
    expect(page).toEqual({ kept: 1 })
  })

  it('refuses requests, permissions, downloads and navigation', async () => {
    const { maker, session, contents, handlers } = createFakes()
    await maker.draw(request)
    const respond = vi.fn()
    session.webRequest.onBeforeRequest.mock.calls[0]?.[0]({ url: 'https://example.com/' }, respond)
    expect(respond).toHaveBeenCalledWith({ cancel: true })
    const permit = vi.fn()
    session.setPermissionRequestHandler.mock.calls[0]?.[0](null, 'media', permit)
    expect(permit).toHaveBeenCalledWith(false)
    expect(session.setPermissionCheckHandler.mock.calls[0]?.[0]()).toBe(false)
    const download = { preventDefault: vi.fn() }
    const item = { cancel: vi.fn() }
    session.emit('will-download', download, item)
    expect(download.preventDefault).toHaveBeenCalled()
    expect(item.cancel).toHaveBeenCalled()
    const leave = { preventDefault: vi.fn() }
    contents.emit('will-navigate', leave)
    expect(leave.preventDefault).toHaveBeenCalled()

    const page = await handlers.get('https')?.(new Request('https://version.invalid/index.html'))
    expect(page?.headers.get('content-security-policy')).toContain("form-action 'none'")
    expect((await handlers.get('https')?.(new Request('https://version.invalid/.env')))?.status).toBe(404)
    expect((await handlers.get('https')?.(new Request('https://version.invalid/index.html', { method: 'POST' })))?.status).toBe(405)
    expect((await handlers.get('http')?.(new Request('http://version.invalid/')))?.status).toBe(403)
  })

  it('puts the same limits on every answer, and lets no page open the print dialog', async () => {
    const { maker, handlers } = createFakes()
    await maker.draw(request)
    const answers = await Promise.all([
      handlers.get('https')?.(new Request('https://version.invalid/index.html')),
      handlers.get('https')?.(new Request('https://version.invalid/.env')),
      handlers.get('https')?.(new Request('https://version.invalid/index.html', { method: 'POST' })),
      handlers.get('http')?.(new Request('http://version.invalid/')),
    ])
    expect(answers.map((answer) => answer?.status)).toEqual([200, 404, 405, 403])
    const policies = answers.map((answer) => answer?.headers.get('content-security-policy') ?? '')
    expect(new Set(policies).size).toBe(1)
    expect(policies[0]).toContain('sandbox allow-scripts allow-same-origin;')
    expect(policies[0]).not.toContain('allow-modals')
  })

  it('never hands out a background script', async () => {
    const { maker, handlers } = createFakes()
    await maker.draw(request)
    const asked = new Request('https://version.invalid/index.html', { headers: { 'service-worker': 'script' } })
    expect((await handlers.get('https')?.(asked))?.status).toBe(404)
  })

  it('closes a page that never settles and goes on with the next one', async () => {
    const measure = vi.fn<() => Promise<unknown>>().mockReturnValueOnce(new Promise(() => undefined)).mockResolvedValue(800)
    const { maker, window } = createFakes(measure)
    const stuck = maker.draw(request)
    const next = maker.draw(request)
    await expect(stuck).rejects.toThrow()
    expect(await next).toMatchObject({ height: 800 })
    expect(window.destroy).toHaveBeenCalledTimes(2)
  })

  it('does not mistake a page it cannot read for a blank one', async () => {
    const { maker } = createFakes()
    await expect(maker.draw({ ...request, readFile: async () => { throw new Error('gone') } })).rejects.toThrow('gone')
  })

  it('opens nothing after it was cancelled or closed', async () => {
    const { maker, windowOptions } = createFakes()
    await expect(maker.draw({ ...request, signal: AbortSignal.abort(new Error('no')) })).rejects.toThrow('no')
    maker.dispose()
    await expect(maker.draw(request)).rejects.toThrow('已关闭')
    expect(windowOptions).toHaveLength(0)
  })
})
