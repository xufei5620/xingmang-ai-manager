import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import type { BrowserWindowConstructorOptions } from 'electron'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { asChannel, callHandler, createFakeChannel, createFakeWindow, type FakeWindow } from './fake-window.test-support'
import { drawOperationBar, type OperationBarView } from './operation-bar'
import { isOperationBarFile, operationBarContentSecurityPolicy, operationBarOrigin, operationBarPageUrl, serveOperationBarFile } from './operation-bar-page'
import { openOperationBar, operationBarChannel, operationBarWindowOptions } from './operation-bar-window'

const workArea = { x: 0, y: 0, width: 1920, height: 1040 }
const running: OperationBarView = { operationId: 'o1', providerName: 'Claude', appName: '进销存', progress: null, step: null, state: { status: 'running' } }
const confirming: OperationBarView = {
  ...running, state: { status: 'confirming', confirmationId: 'q1', question: '要填入这些字吗？', detail: '共 300 字', accept: '填入', refuse: '停止', fullText: '很长的一段字\n\u3000填的字\n\u3000\u3000\u3000第二行' },
}

function setup(platform: 'win32' | 'darwin' = 'win32', loadURL?: (url: string) => Promise<void>) {
  const windows: FakeWindow[] = []
  const channel = createFakeChannel()
  const events = { onAction: vi.fn(), onLost: vi.fn() }
  const opening = openOperationBar({
    platform, preloadPath: 'D:\\App\\operation-bar-preload.js', createChannel: () => asChannel(channel),
    createWindow(options: BrowserWindowConstructorOptions) {
      const window = createFakeWindow(options, loadURL)
      windows.push(window)
      return window.asWindow()
    },
  }, workArea, events)
  return { opening, window: windows[0], channel, events }
}

describe('operation bar window', () => {
  it('can neither take the focus nor appear in a screenshot, and is shut off from everything', () => {
    const options = operationBarWindowOptions({ preloadPath: 'D:\\App\\operation-bar-preload.js', platform: 'win32' }, workArea)
    expect(options).toMatchObject({
      show: false, focusable: false, skipTaskbar: true, alwaysOnTop: true, transparent: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false, webSecurity: true, devTools: false, preload: 'D:\\App\\operation-bar-preload.js' },
    })
    // A fresh partition each time, kept in memory only.
    const again = operationBarWindowOptions({ preloadPath: '', platform: 'win32' }, workArea)
    expect(options.webPreferences?.partition).not.toBe(again.webPreferences?.partition)
    expect(options.webPreferences?.partition).not.toMatch(/^persist:/)
    expect(operationBarWindowOptions({ preloadPath: '', platform: 'darwin' }, workArea)).toMatchObject({ type: 'panel' })
  })

  it('is protected before anything is on it, and is shown without becoming the active window', async () => {
    for (const platform of ['win32', 'darwin'] as const) {
      const f = setup(platform)
      const bar = await f.opening
      expect(f.window.calls).toEqual([
        'display-media null', 'content-protection true', 'on-top true screen-saver', ...(platform === 'darwin' ? ['all-workspaces true'] : []),
      ])
      bar.show(running)
      bar.show(confirming)
      expect(f.window.calls.filter((call) => call === 'show-inactive')).toHaveLength(1)
      expect(f.channel.port1.sent).toEqual([drawOperationBar(running), drawOperationBar(confirming)])
      expect(f.window.bounds.map(({ height }) => height)).toEqual([60, 260])
    }
  })

  it('hands the port over only after its own page is there', async () => {
    let finish: () => void = () => undefined
    const loaded: string[] = []
    const f = setup('win32', (url) => { loaded.push(url); return new Promise((resolve) => { finish = resolve }) })
    await Promise.resolve()
    expect(loaded).toEqual([operationBarPageUrl])
    expect(f.window.posted).toEqual([])
    finish()
    await f.opening
    expect(f.window.posted).toEqual([{ channel: operationBarChannel, message: null, ports: [f.channel.port2] }])
  })

  it('leaves no window behind when it does not open', async () => {
    const failing = setup('win32', async () => { throw new Error('ERR_FAILED') })
    await expect(failing.opening).rejects.toThrow()
    expect(failing.window.state.destroyed).toBe(true)
    expect(failing.events.onLost).not.toHaveBeenCalled()

    const crashing = setup('win32', async () => {
      await Promise.resolve()
      crashing.window.window.webContents.emit('render-process-gone')
    })
    await expect(crashing.opening).rejects.toThrow('操作条没有打开')
    expect(crashing.window.posted).toEqual([])
  })

  it('reports once when it disappears by itself, and not when we close it', async () => {
    for (const vanish of [({ window }: FakeWindow) => window.webContents.emit('render-process-gone'), ({ window }: FakeWindow) => window.destroy()]) {
      const f = setup()
      const bar = await f.opening
      vanish(f.window)
      vanish(f.window)
      expect(f.events.onLost).toHaveBeenCalledTimes(1)
      expect(f.window.state.destroyed).toBe(true)
      bar.show(running)
      expect(f.channel.port1.sent).toEqual([])
    }
    const f = setup()
    const bar = await f.opening
    bar.close()
    bar.close()
    expect(f.events.onLost).not.toHaveBeenCalled()
    expect(f.channel.port1.closed).toBe(1)
    f.channel.port1.emit('message', { data: { type: 'resume', operationId: 'o1' } })
    expect(f.events.onAction).not.toHaveBeenCalled()
  })

  it('passes on the four actions only', async () => {
    const f = setup()
    await f.opening
    f.channel.port1.emit('message', { data: { type: 'stop', operationId: 'o1' } })
    f.channel.port1.emit('message', { data: { type: 'run', operationId: 'o1' } })
    f.channel.port1.emit('message', { data: { type: 'stop', operationId: 'o1', path: 'C:\\' } })
    expect(f.events.onAction.mock.calls).toEqual([[{ type: 'stop', operationId: 'o1' }]])
  })

  it('goes nowhere, downloads nothing and gets no permission', async () => {
    const f = setup()
    await f.opening
    const { handlers, session, window } = f.window
    for (const event of ['will-navigate', 'will-redirect', 'will-frame-navigate', 'will-attach-webview']) {
      const preventDefault = vi.fn()
      window.webContents.emit(event, { preventDefault })
      expect(preventDefault, event).toHaveBeenCalledTimes(1)
    }
    const preventDefault = vi.fn()
    session.emit('will-download', { preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(callHandler(handlers.open)).toEqual({ action: 'deny' })
    expect([callHandler(handlers.check), callHandler(handlers.device)]).toEqual([false, false])
    const answer = vi.fn()
    callHandler(handlers.permission, null, 'media', answer)
    expect(answer).toHaveBeenCalledWith(false)
    for (const [url, cancel] of [[operationBarPageUrl, false], [`${operationBarOrigin}/bar.css`, false], [`${operationBarPageUrl}?x=1`, true], ['https://example.com/', true], ['file:///C:/x', true]] as const) {
      const decide = vi.fn()
      callHandler(handlers.request, { url }, decide)
      expect(decide, url).toHaveBeenCalledWith({ cancel })
    }
    expect(await (callHandler(handlers.https, { url: 'https://example.com/' }) as Response).status).toBe(404)
  })
})

describe('operation bar page', () => {
  it('has no script and no way to load one', async () => {
    const response = serveOperationBarFile(operationBarPageUrl)
    expect(response.headers.get('content-security-policy')).toBe(operationBarContentSecurityPolicy)
    expect(operationBarContentSecurityPolicy).toMatch(/^default-src 'none'/)
    expect(operationBarContentSecurityPolicy).not.toMatch(/script-src|unsafe|connect-src|\*/)
    const page = await response.text()
    expect(page).not.toMatch(/<script|<img|<a |\son\w+=|style="/i)
    expect(isOperationBarFile('toString')).toBe(false)
  })
})

interface FakeElement {
  className: string
  textContent: string
  type?: string
  scrollTop: number
  readonly attributes: Record<string, string>
  children: unknown[]
  click(trusted: boolean): void
}

function createElement(): FakeElement & Record<string, unknown> {
  let clicked: ((event: { isTrusted: boolean }) => void) | null = null
  const element = {
    className: '', textContent: '', scrollTop: 0, attributes: {} as Record<string, string>, children: [] as unknown[],
    setAttribute(name: string, value: string) { element.attributes[name] = value },
    replaceChildren(...children: unknown[]) { element.children = children },
    append(child: unknown) { element.children.push(child) },
    addEventListener(_type: string, listener: typeof clicked) { clicked = listener },
    click(trusted: boolean) { clicked?.({ isTrusted: trusted }) },
  }
  return element
}

/** 照打包后的样子跑一遍：只有 electron 引得到，别的都没有。 */
function runPreload() {
  const source = fs.readFileSync(path.join(__dirname, 'operation-bar-preload.ts'), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const required: string[] = []
  const once = vi.fn()
  const elements = Object.fromEntries(['bar', 'title', 'detail', 'full', 'share', 'buttons'].map((id) => [id, createElement()]))
  const clock = { now: 1_000 }
  vm.runInNewContext(outputText, {
    exports: {}, Math, Object,
    require(name: string) {
      required.push(name)
      if (name !== 'electron') throw new Error(`preload may not require ${name}`)
      return { ipcRenderer: { once } }
    },
    document: { getElementById: (id: string) => elements[id] ?? null, createElement },
    performance: { now: () => clock.now },
  })
  const [channel, receive] = once.mock.calls[0] as [string, (event: { ports: unknown[] }) => void]
  const port = { onmessage: null as ((event: { data: unknown }) => void) | null, postMessage: vi.fn() }
  receive({ ports: [port] })
  return { required, channel, once, port, clock, elements, draw: (view: OperationBarView) => port.onmessage?.({ data: drawOperationBar(view) }), buttons: () => elements.buttons.children as FakeElement[] }
}

describe('operation bar preload', () => {
  it('loads nothing but electron, listens once on the same channel, and puts nothing on the page', () => {
    const f = runPreload()
    expect(f.required).toEqual(['electron'])
    expect(f.channel).toBe(operationBarChannel)
    expect(f.once).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(path.join(__dirname, 'operation-bar-preload.ts'), 'utf8')).not.toMatch(/contextBridge|innerHTML|ipcRenderer\.(?:send|invoke|on)\b/)
  })

  it('draws the words as text and sends back the action of the button', () => {
    const f = runPreload()
    f.draw({ ...running, appName: '<b>x</b>' })
    expect(f.elements.title.textContent).toBe('Claude 正在操作<b>x</b>')
    const [pause, stop] = f.buttons()
    stop.click(true)
    pause.click(true)
    expect(f.port.postMessage.mock.calls).toEqual([[{ type: 'stop', operationId: 'o1' }], [{ type: 'pause', operationId: 'o1' }]])
  })

  it('takes a yes only from a real click on a button that stood still for half a second', () => {
    const f = runPreload()
    f.draw(running)
    f.clock.now += 5_000
    f.draw(confirming)
    // Each line on its own, so that what does not fit on it can be moved in.
    expect(f.elements.full.children).toMatchObject([{ textContent: '很长的一段字\n', className: '' }, { textContent: '\u3000填的字\n', className: 'in1' }, { textContent: '\u3000\u3000\u3000第二行', className: 'in2' }])
    f.buttons()[0].click(true)
    f.clock.now += 499
    // Drawing the same question again does not start the wait over.
    f.draw(confirming)
    f.buttons()[0].click(true)
    expect(f.port.postMessage).not.toHaveBeenCalled()
    f.clock.now += 1
    f.buttons()[0].click(false)
    expect(f.port.postMessage).not.toHaveBeenCalled()
    f.buttons()[0].click(true)
    expect(f.port.postMessage.mock.calls).toEqual([[{ type: 'confirm', operationId: 'o1', confirmationId: 'q1' }]])
    f.draw(running)
    expect(f.elements.full.children).toEqual([])
  })
})
