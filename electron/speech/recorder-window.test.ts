import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import type { BrowserWindow, BrowserWindowConstructorOptions, MessageChannelMain, MessagePortMain } from 'electron'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isRecorderFile, recorderContentSecurityPolicy, recorderPageUrl, recorderWorkletUrl, serveRecorderFile } from './recorder-page'
import { classifyMicrophoneError, parseRecorderReport, recorderChannel } from './recorder-protocol'
import { openRecorder, recorderWindowOptions } from './recorder-window'

class FakePort extends EventEmitter {
  readonly sent: unknown[] = []
  closed = 0
  start(): void { /* 用例直接发事件。 */ }
  close(): void { this.closed += 1 }
  postMessage(message: unknown): void { this.sent.push(message) }
}

type Handler = (...values: never[]) => unknown

/** 照 Electron 的样子：同一个分区的 https 登记过就不能再登记。 */
function fakeSession() {
  const handlers: Record<string, Handler> = {}
  const session = Object.assign(new EventEmitter(), {
    protocol: {
      isProtocolHandled: (scheme: string) => scheme in handlers,
      handle: vi.fn((scheme: string, handler: Handler) => {
        if (scheme in handlers) throw new Error('The scheme has been registered')
        handlers[scheme] = handler
      }),
    },
    webRequest: { onBeforeRequest: (handler: Handler) => { handlers.request = handler } },
    setPermissionRequestHandler: (handler: Handler) => { handlers.permission = handler },
    setPermissionCheckHandler: (handler: Handler) => { handlers.check = handler },
    setDevicePermissionHandler: (handler: Handler) => { handlers.device = handler },
    setDisplayMediaRequestHandler: vi.fn(),
  })
  return { session, handlers }
}

function setup(options: { loadFails?: boolean, partition?: ReturnType<typeof fakeSession> } = {}) {
  const { session, handlers } = options.partition ?? fakeSession()
  const contents = Object.assign(new EventEmitter(), {
    session,
    crashed: false,
    isCrashed() { return this.crashed },
    setWindowOpenHandler: (handler: Handler) => { handlers.open = handler },
    postMessage: vi.fn(),
  })
  let destroyed = false
  const window = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => destroyed,
    destroy: vi.fn(() => { if (!destroyed) { destroyed = true; window.emit('closed') } }),
    loadURL: vi.fn(async (_url: string) => { if (options.loadFails) throw new Error('ERR_FAILED') }),
  })
  const control = new FakePort()
  const recorderPort = new FakePort()
  const audio = new FakePort()
  let created: BrowserWindowConstructorOptions = {}
  const events = { onStarted: vi.fn(), onFailure: vi.fn(), onLost: vi.fn() }
  const recorder = openRecorder({
    preloadPath: 'recorder-preload.js',
    createWindow: (value) => { created = value; return window as unknown as BrowserWindow },
    createChannel: () => ({ port1: control, port2: recorderPort }) as unknown as MessageChannelMain,
  }, audio as unknown as MessagePortMain, events)
  function report(data: unknown): void {
    control.emit('message', { data })
  }
  return { handlers, session, contents, window, control, recorderPort, audio, events, recorder, report, created: () => created }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve()
}

function call(handler: Handler, ...values: unknown[]): unknown {
  return (handler as (...values: unknown[]) => unknown)(...values)
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('speech recorder window', () => {
  it('is hidden, sandboxed and keeps to one in-memory partition', () => {
    const first = recorderWindowOptions('preload.js')
    const second = recorderWindowOptions('preload.js')
    expect(first).toMatchObject({ show: false, focusable: false, skipTaskbar: true })
    expect(first.webPreferences).toMatchObject({
      preload: 'preload.js', sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
      devTools: false, webviewTag: false, navigateOnDragDrop: false, allowRunningInsecureContent: false,
    })
    expect(first.webPreferences?.partition).toMatch(/^xingmang-speech-[0-9a-f-]{36}$/)
    expect(second.webPreferences?.partition).toBe(first.webPreferences?.partition)
  })

  it('sets one partition up once for fifty dictations, and gives the microphone only to the window that is open', async () => {
    const partition = fakeSession()
    const audioOnly = { isMainFrame: true, requestingUrl: recorderPageUrl, mediaTypes: ['audio'] }
    function granted(contents: unknown): boolean[] {
      const answer = vi.fn()
      call(partition.handlers.permission, contents, 'media', answer, audioOnly)
      return [answer.mock.calls[0][0] as boolean,
        call(partition.handlers.check, contents, 'media', 'https://speech.invalid/', { isMainFrame: true, mediaType: 'audio' }) as boolean]
    }
    const names = new Set<string | undefined>()
    let previous: unknown = null
    for (let count = 0; count < 50; count += 1) {
      const f = setup({ partition })
      await settle()
      names.add(f.created().webPreferences?.partition)
      f.report({ type: 'started' })
      expect(f.events.onStarted).toHaveBeenCalledTimes(1)
      expect(granted(f.contents)).toEqual([true, true])
      if (previous) expect(granted(previous)).toEqual([false, false])
      const stopped = f.recorder.stop()
      f.report({ type: 'released' })
      await stopped
      expect(f.window.isDestroyed()).toBe(true)
      expect(granted(f.contents)).toEqual([false, false])
      previous = f.contents
    }
    expect(names.size).toBe(1)
    expect(partition.session.protocol.handle).toHaveBeenCalledTimes(1)
    expect(partition.session.listenerCount('will-download')).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('hands the audio port to its own page only, once it loaded', async () => {
    const f = setup()
    expect(f.window.loadURL).toHaveBeenCalledWith(recorderPageUrl)
    expect(f.contents.postMessage).not.toHaveBeenCalled()
    await settle()
    expect(f.contents.postMessage).toHaveBeenCalledWith(recorderChannel, null, [f.recorderPort, f.audio])
    f.report({ type: 'started' })
    expect(f.events.onStarted).toHaveBeenCalledTimes(1)
  })

  it('grants the microphone to its own main frame and nothing else', () => {
    const f = setup()
    function request(requester: unknown, permission: string, details: unknown): boolean {
      const answer = vi.fn()
      call(f.handlers.permission, requester, permission, answer, details)
      expect(answer).toHaveBeenCalledTimes(1)
      return answer.mock.calls[0][0] as boolean
    }
    const audioOnly = { isMainFrame: true, requestingUrl: recorderPageUrl, mediaTypes: ['audio'] }
    expect(request(f.contents, 'media', audioOnly)).toBe(true)
    expect(request({}, 'media', audioOnly)).toBe(false)
    expect(request(f.contents, 'media', { ...audioOnly, isMainFrame: false })).toBe(false)
    expect(request(f.contents, 'media', { ...audioOnly, requestingUrl: 'https://speech.invalid.example.com/' })).toBe(false)
    expect(request(f.contents, 'media', { ...audioOnly, requestingUrl: '' })).toBe(false)
    expect(request(f.contents, 'media', { ...audioOnly, mediaTypes: ['audio', 'video'] })).toBe(false)
    expect(request(f.contents, 'media', { ...audioOnly, mediaTypes: ['video'] })).toBe(false)
    expect(request(f.contents, 'media', { isMainFrame: true, requestingUrl: recorderPageUrl })).toBe(false)
    for (const permission of ['display-capture', 'notifications', 'clipboard-read', 'geolocation', 'openExternal']) {
      expect(request(f.contents, permission, audioOnly)).toBe(false)
    }
    const check = (requester: unknown, permission: string, origin: string, mediaType: string) =>
      call(f.handlers.check, requester, permission, origin, { isMainFrame: true, mediaType })
    expect(check(f.contents, 'media', 'https://speech.invalid/', 'audio')).toBe(true)
    expect(check(f.contents, 'media', 'https://speech.invalid/', 'video')).toBe(false)
    expect(check(null, 'media', 'https://speech.invalid/', 'audio')).toBe(false)
    expect(check(f.contents, 'media', 'https://elsewhere.invalid/', 'audio')).toBe(false)
    expect(check(f.contents, 'geolocation', 'https://speech.invalid/', 'audio')).toBe(false)
    expect(call(f.handlers.device)).toBe(false)
  })

  it('refuses navigation, new windows, downloads and every other address', () => {
    const f = setup()
    for (const event of ['will-navigate', 'will-redirect', 'will-frame-navigate', 'will-attach-webview']) {
      const preventDefault = vi.fn()
      f.contents.emit(event, { preventDefault })
      expect(preventDefault, event).toHaveBeenCalledTimes(1)
    }
    const preventDefault = vi.fn()
    f.session.emit('will-download', { preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(call(f.handlers.open, { url: recorderPageUrl })).toEqual({ action: 'deny' })
    function cancelled(url: string): boolean {
      const answer = vi.fn()
      call(f.handlers.request, { url }, answer)
      return (answer.mock.calls[0][0] as { cancel: boolean }).cancel
    }
    expect([recorderPageUrl, recorderWorkletUrl].map(cancelled)).toEqual([false, false])
    expect(['https://speech.invalid/', `${recorderPageUrl}?a`, 'https://example.invalid/', 'file:///C:/a', 'ws://127.0.0.1:1/'].map(cancelled))
      .toEqual([true, true, true, true, true])
  })

  it.each([
    ['NotAllowedError', 'permission'], ['NotFoundError', 'no-device'], ['NotReadableError', 'busy'], ['TypeError', 'unavailable'], ['', 'unavailable'],
  ])('reports %s as %s and closes the window', async (error, reason) => {
    const f = setup()
    await settle()
    f.report({ type: 'failed', error })
    f.report({ type: 'failed', error })
    expect(f.events.onFailure).toHaveBeenCalledTimes(1)
    expect(f.events.onFailure).toHaveBeenCalledWith(reason, error)
    expect(f.window.destroy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('gives up when the microphone never opens or the page cannot load', async () => {
    const slow = setup()
    vi.advanceTimersByTime(10_001)
    expect(slow.events.onFailure).toHaveBeenCalledWith('unavailable', expect.any(String))
    expect(slow.window.isDestroyed()).toBe(true)
    const broken = setup({ loadFails: true })
    await settle()
    expect(broken.events.onFailure).toHaveBeenCalledTimes(1)
    expect(broken.audio.closed).toBe(1)
  })

  it('waits for the last audio before it destroys the window', async () => {
    const f = setup()
    await settle()
    f.report({ type: 'started' })
    const stopped = f.recorder.stop()
    expect(f.control.sent).toEqual([{ type: 'stop' }])
    expect(f.window.destroy).not.toHaveBeenCalled()
    f.report({ type: 'released' })
    await stopped
    expect(f.window.isDestroyed()).toBe(true)
    expect(f.events.onLost).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('closes the microphone even when the page does not answer', async () => {
    const f = setup()
    await settle()
    f.report({ type: 'started' })
    const stopped = f.recorder.stop()
    await vi.advanceTimersByTimeAsync(1_001)
    await stopped
    expect(f.window.isDestroyed()).toBe(true)
  })

  it('does not wait for a page that never got the port', async () => {
    const f = setup()
    await f.recorder.stop()
    expect(f.window.isDestroyed()).toBe(true)
    expect(f.audio.closed).toBe(1)
    await settle()
    expect(f.contents.postMessage).not.toHaveBeenCalled()
  })

  it.each([
    ['the device is unplugged', (f: ReturnType<typeof setup>) => f.report({ type: 'lost' })],
    ['the window crashes', (f: ReturnType<typeof setup>) => { f.contents.crashed = true; f.contents.emit('render-process-gone', {}, { reason: 'crashed' }) }],
    ['the window is closed', (f: ReturnType<typeof setup>) => f.window.destroy()],
  ])('says so once when %s', async (_name, breakIt) => {
    const f = setup()
    await settle()
    f.report({ type: 'started' })
    breakIt(f)
    breakIt(f)
    expect(f.events.onLost).toHaveBeenCalledTimes(1)
    expect(f.events.onFailure).not.toHaveBeenCalled()
    f.recorder.destroy()
    expect(f.window.isDestroyed()).toBe(true)
  })

  it('stays silent after it was destroyed on purpose', async () => {
    const f = setup()
    await settle()
    f.recorder.destroy()
    f.report({ type: 'started' })
    expect(Object.values(f.events).flatMap((event) => event.mock.calls)).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('speech recorder page', () => {
  it('serves exactly two fixed files under a closed policy', async () => {
    expect(isRecorderFile(recorderPageUrl) && isRecorderFile(recorderWorkletUrl)).toBe(true)
    expect(['constructor', 'toString', `${recorderPageUrl}#a`].some(isRecorderFile)).toBe(false)
    const page = serveRecorderFile(recorderPageUrl)
    expect(page.headers.get('content-security-policy')).toBe(recorderContentSecurityPolicy)
    expect(await page.text()).not.toContain('<script')
    expect(serveRecorderFile('https://speech.invalid/other').status).toBe(404)
  })

  it('refuses reports it does not know', () => {
    expect([null, 'started', {}, { type: 'run' }].map(parseRecorderReport)).toEqual([null, null, null, null])
    expect(parseRecorderReport({ type: 'failed', error: 7 })).toEqual({ type: 'failed', error: '' })
    expect(classifyMicrophoneError('OverconstrainedError')).toBe('no-device')
  })
})

describe('speech recorder preload', () => {
  const sourceText = fs.readFileSync(path.join(__dirname, 'recorder-preload.ts'), 'utf8')

  it('imports nothing but electron at run time and exposes nothing to the page', () => {
    const compiled = ts.transpileModule(sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    expect([...compiled.matchAll(/require\(["']([^"']+)["']\)/g)].map((match) => match[1])).toEqual(['electron'])
    expect(sourceText).not.toContain('contextBridge')
  })

  it('keeps its own copies in step with the main process', () => {
    expect(sourceText).toContain(`const recorderChannel = '${recorderChannel}'`)
    expect(sourceText).toContain(`const workletUrl = '${recorderWorkletUrl}'`)
  })
})
