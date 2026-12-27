import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { BrowserWindowConstructorOptions } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopControlActivity } from '../ui-bridge/core/desktop-control-contract'
import type { DesktopComponent } from './component'
import { createFakeAgentChild, createFakeWorld, type FakeAgentChild, type FakeWorld } from './fake-agent.test-support'
import { asChannel, createFakeChannel, createFakeWindow, type FakeChannel, type FakeWindow } from './fake-window.test-support'
import { until } from './session.test-support'

const electron = vi.hoisted(() => ({
  createWindow: vi.fn(), createChannel: vi.fn(), openExternal: vi.fn(async () => undefined), getFileIcon: vi.fn(), spawn: vi.fn(),
  register: vi.fn(() => true), unregister: vi.fn(), idle: 'active', powerListeners: new Map<string, Set<() => void>>(),
  screenToDipRect: vi.fn((_window: unknown, bounds: unknown) => bounds),
}))

vi.mock('electron', () => ({
  app: { getPath: () => 'D:\\Apps\\XingMang\\XingMang.exe', getFileIcon: electron.getFileIcon },
  BrowserWindow: electron.createWindow,
  MessageChannelMain: electron.createChannel,
  globalShortcut: { register: electron.register, unregister: electron.unregister, isRegistered: () => false },
  powerMonitor: {
    getSystemIdleState: () => electron.idle,
    on(event: string, listener: () => void) { electron.powerListeners.set(event, (electron.powerListeners.get(event) ?? new Set()).add(listener)) },
    removeListener(event: string, listener: () => void) { electron.powerListeners.get(event)?.delete(listener) },
  },
  screen: { screenToDipRect: electron.screenToDipRect, getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }) },
  shell: { openExternal: electron.openExternal },
}))
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawn: electron.spawn }))

import { agentEnvironment, createDesktopControl, watchInterruptions, type DesktopControlOptions } from './create-desktop-control'

let directory = ''
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-desktop-'))
  electron.idle = 'active'
  electron.getFileIcon.mockResolvedValue({ toDataURL: () => 'data:image/png;base64,AAAA' })
})
afterEach(async () => {
  vi.clearAllMocks()
  await fs.promises.rm(directory, { recursive: true, force: true })
})

const readyComponent: DesktopComponent = {
  sizeLabel: '18 MB', check: async () => 'ready', download: async () => undefined, readPermissions: async () => null, executablePath: async () => 'D:\\Agent\\xm-cu-agent.exe',
}

function setup(change: Partial<DesktopControlOptions> = {}, worldChange: Partial<FakeWorld> = {}) {
  const world = createFakeWorld(worldChange)
  const children: FakeAgentChild[] = []
  const windows: FakeWindow[] = []
  const channels: FakeChannel[] = []
  const main = createFakeWindow()
  main.state.visible = true
  electron.spawn.mockImplementation(() => {
    const child = createFakeAgentChild(world)
    children.push(child)
    return child
  })
  // Called with `new`, so not arrow functions.
  electron.createWindow.mockImplementation(function createWindow(options: BrowserWindowConstructorOptions) {
    const created = createFakeWindow(options)
    windows.push(created)
    return created.asWindow()
  })
  electron.createChannel.mockImplementation(function createChannel() {
    const channel = createFakeChannel()
    channels.push(channel)
    return asChannel(channel)
  })
  const control = createDesktopControl({
    platform: 'win32', userDataDirectory: directory, version: '1.0.0', elevated: false, component: readyComponent,
    remote: { isOff: () => false, settled: async () => undefined, subscribe: () => () => undefined },
    captureAccount: () => ({ lease: { siteId: 'xm', userId: 7, sessionRevision: 1 }, isCurrent: () => true }),
    mainWindow: () => main.asWindow(),
    log: vi.fn(),
    ...change,
  })
  const activities: DesktopControlActivity[] = []
  control.service.subscribe((event) => { if (event.type === 'activity-changed') activities.push(event.activity) })
  return { control, world, children, windows, channels, main, activities }
}

async function callTool({ url, token }: { readonly url: string, readonly token: string }, name: string, args: unknown): Promise<{ readonly text: string, readonly isError: boolean }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const { result } = JSON.parse(/^data: (.*)$/m.exec(await response.text())?.[1] ?? '{}') as { result: { content: Array<{ text: string }>, isError: boolean } }
  return { text: result.content[0].text, isError: result.isError }
}

describe('desktop control on Electron', () => {
  it('asks the component for the program before every single start, and starts nothing when it does not get one', async () => {
    let swapped = false
    const executablePath = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      if (swapped) throw new Error('文件跟签名对不上')
      return 'D:\\Agent\\xm-cu-agent.exe'
    })
    const f = setup({ component: { ...readyComponent, executablePath } })
    await f.control.service.enable()
    const access = await f.control.openChatAccess({ conversationId: 'c1', providerName: 'Claude' })
    if (!access) throw new Error('expected an entrance')
    access.beginTurn({ turnId: 't1', origin: 'main-window' })
    expect((await callTool(access, 'desktop_list_apps', {})).text).toContain('进销存管理')
    await callTool(access, 'desktop_list_apps', {})
    expect(electron.spawn.mock.calls.length).toBeGreaterThan(1)
    expect(executablePath).toHaveBeenCalledTimes(electron.spawn.mock.calls.length)
    expect(electron.spawn).toHaveBeenLastCalledWith('D:\\Agent\\xm-cu-agent.exe', [], expect.anything())
    // Exchanged between two starts.
    swapped = true
    const before = electron.spawn.mock.calls.length
    expect(await callTool(access, 'desktop_list_apps', {})).toMatchObject({ isError: true })
    expect(electron.spawn).toHaveBeenCalledTimes(before)
    await access.close()
    f.control.dispose()
  })

  it('opens nothing, starts nothing and holds no key until it is used, and is unavailable without the component', async () => {
    const f = setup({ component: undefined })
    expect(await f.control.service.getSettings()).toMatchObject({ data: { state: { status: 'unavailable', message: '电脑操控还没有开放。' } } })
    expect(await f.control.service.enable()).toMatchObject({ ok: false })
    expect(f.control.isOn()).toBe(false)
    f.control.dispose()
    for (const effect of [electron.createWindow, electron.spawn, electron.register, electron.openExternal, electron.getFileIcon]) expect(effect).not.toHaveBeenCalled()
    expect(fs.readdirSync(directory)).toEqual([])
  })

  it('runs one operation from the request of the AI to the last click, on fake windows only', async () => {
    const f = setup()
    await f.control.service.enable()
    const access = await f.control.openChatAccess({ conversationId: 'c1', providerName: 'Claude' })
    if (!access) throw new Error('expected an entrance')
    expect(access.beginTurn({ turnId: 't1', origin: 'main-window' })).toBe(true)
    const app = /app-[a-f0-9]{32}/.exec((await callTool(access, 'desktop_list_apps', {})).text)?.[0]
    const opening = callTool(access, 'desktop_open', { app, task: '录入 40 笔出库单' })
    const request = await until(() => f.activities.find((activity) => activity.kind === 'request'), 'the request')
    if (request.kind !== 'request') throw new Error('expected a request')
    expect(request).toMatchObject({ app: { name: '进销存管理', iconUrl: 'data:image/png;base64,AAAA' }, task: '录入 40 笔出库单' })
    // The date shown to the customer is a real one, although waiting is measured on another clock.
    expect(Math.abs(Date.parse(request.expiresAt) - Date.now() - 600_000)).toBeLessThan(5_000)
    // A button that only just appeared is not taken for a yes.
    expect(await f.control.service.answerRequest({ requestId: request.requestId, answer: 'allow-once' })).toMatchObject({ ok: false, error: { retryable: true } })
    await new Promise((resolve) => setTimeout(resolve, 450))
    expect(await f.control.service.answerRequest({ requestId: request.requestId, answer: 'allow-once' })).toEqual({ ok: true, data: null })
    const opened = await opening
    expect(opened).toMatchObject({ isError: false, text: expect.stringContaining('新增') })

    expect(electron.register).toHaveBeenCalledWith('Escape', expect.any(Function))
    expect(electron.screenToDipRect).toHaveBeenCalledWith(null, { x: 100, y: 80, width: 1200, height: 800 })
    expect(f.windows).toHaveLength(1)
    expect(f.windows[0].options).toMatchObject({ focusable: false, webPreferences: { preload: path.join(__dirname, 'operation-bar-preload.js'), sandbox: true } })
    // Only the one started after the customer agreed gets to move anything.
    const started = electron.spawn.mock.calls.map(([, args]) => args)
    expect(started.at(-1)).toEqual(['--operate'])
    expect(started.slice(0, -1).flat()).toEqual([])
    expect(started.length).toBeGreaterThan(2)
    for (const [file, , options] of electron.spawn.mock.calls) {
      expect(file).toBe('D:\\Agent\\xm-cu-agent.exe')
      expect(options).toMatchObject({ cwd: path.dirname('D:\\Agent\\xm-cu-agent.exe'), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
      expect(options.shell).toBeUndefined()
    }

    const snapshot = /snapshot (s\d+)/.exec(opened.text)?.[1]
    expect(await callTool(access, 'desktop_click', { snapshot, ref: 'e1' })).toMatchObject({ isError: false })
    expect(f.world.actions).toMatchObject([{ op: 'click' }])

    // Closing the main window ends it, whatever the AI still wants.
    f.main.window.emit('closed')
    await until(() => f.activities.at(-1)?.kind === 'stopped')
    expect(f.activities.at(-1)).toMatchObject({ reason: 'interrupted' })
    expect(electron.unregister).toHaveBeenCalledWith('Escape')
    expect(f.windows[0].state.destroyed).toBe(true)
    expect(await callTool(access, 'desktop_click', { snapshot, ref: 'e1' })).toMatchObject({ isError: true })
    expect(f.world.actions).toHaveLength(1)
    await until(() => f.children.every((child) => child.hasExited()))
    f.control.dispose()
    await expect(callTool(access, 'desktop_list_apps', {})).rejects.toThrow()
    expect(await f.control.openChatAccess({ conversationId: 'c2', providerName: 'Claude' })).toBeNull()
  })

  it('offers no entrance on Linux', async () => {
    expect(await setup({ platform: 'linux' }).control.openChatAccess({ conversationId: 'c1', providerName: 'Claude' })).toBeNull()
  })

  it('does not let the name of a program look like the words of the operation bar', async () => {
    const f = setup({}, { windows: [{ ...createFakeWorld().windows[0], description: '“进销存”·出库' }] })
    await f.control.service.enable()
    const access = await f.control.openChatAccess({ conversationId: 'c1', providerName: 'Claude' })
    access?.beginTurn({ turnId: 't1', origin: 'main-window' })
    const app = /app-[a-f0-9]{32}/.exec((await callTool(access!, 'desktop_list_apps', {})).text)?.[0]
    const opening = callTool(access!, 'desktop_open', { app, task: '录入 40 笔出库单' })
    const request = await until(() => f.activities.find((activity) => activity.kind === 'request'), 'the request')
    expect(request).toMatchObject({ app: { name: '「进销存」-出库' } })
    f.control.dispose()
    await opening.catch(() => null)
  })

  it('names a program by what its file says, never by an empty name, and does without a broken icon', async () => {
    electron.getFileIcon.mockRejectedValue(new Error('no icon'))
    const base = createFakeWorld().windows[0]
    const f = setup({}, { windows: [{ ...base, description: '\u202e  ', productName: null, title: '记事本' }] })
    await f.control.service.enable()
    const access = await f.control.openChatAccess({ conversationId: 'c1', providerName: 'Claude' })
    access?.beginTurn({ turnId: 't1', origin: 'main-window' })
    expect((await callTool(access!, 'desktop_list_apps', {})).text).toMatch(/app-[a-f0-9]{32} "inventory"$/)
    f.control.dispose()
  })

  it('gives the helper only the few variables it needs', () => {
    const names = Object.keys(agentEnvironment({
      SystemRoot: 'C:\\Windows', TEMP: 'C:\\Temp', PATH: 'C:\\Windows', ANTHROPIC_API_KEY: 'x', NODE_OPTIONS: '--require x', LD_PRELOAD: 'x.so', DYLD_INSERT_LIBRARIES: 'x', HTTPS_PROXY: 'x', RUST_LOG: 'x',
    })).map((name) => name.toLowerCase())
    expect(names).toContain('temp')
    for (const name of names) expect(['systemroot', 'windir', 'systemdrive', 'temp', 'tmp', 'tmpdir', 'lang', 'lc_all']).toContain(name)
  })

  it('opens the two fixed macOS settings pages and no other address', async () => {
    const f = setup({ platform: 'darwin' })
    await f.control.service.openPermission({ permission: 'accessibility' })
    await f.control.service.openPermission({ permission: 'screenRecording' })
    expect(electron.openExternal.mock.calls).toEqual([
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'], ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'],
    ])
  })
})

describe('watching for interruptions', () => {
  it('stops when the main window is closed, put away or reloaded, or the computer locks or sleeps, not when it is minimised', () => {
    const { window, state, asWindow } = createFakeWindow()
    state.visible = true
    const interrupted = vi.fn()
    const stop = watchInterruptions(asWindow(), interrupted)
    expect(interrupted).not.toHaveBeenCalled()
    window.minimize()
    state.visible = false
    window.emit('minimize')
    window.emit('hide')
    window.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    window.webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    expect(interrupted).not.toHaveBeenCalled()
    // On macOS a window that is merely covered reports `hide` as well.
    state.minimized = false
    state.visible = true
    window.emit('hide')
    expect(interrupted).not.toHaveBeenCalled()

    let count = 0
    function expectOne(happen: () => void): void {
      happen()
      expect(interrupted).toHaveBeenCalledTimes(count += 1)
    }
    expectOne(() => { state.visible = false; window.emit('hide') })
    expectOne(() => window.emit('closed'))
    expectOne(() => window.webContents.emit('render-process-gone'))
    expectOne(() => window.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }))
    for (const event of ['suspend', 'lock-screen']) expectOne(() => electron.powerListeners.get(event)?.forEach((listener) => listener()))

    stop()
    expect([...window.eventNames(), ...window.webContents.eventNames()]).toEqual([])
    expect([...electron.powerListeners.values()].every((listeners) => listeners.size === 0)).toBe(true)
  })

  it('stops at once when there is no window to come back to, or the screen is locked already', () => {
    const hidden = createFakeWindow()
    const gone = createFakeWindow()
    gone.state.visible = true
    gone.state.destroyed = true
    for (const window of [null, hidden.asWindow(), gone.asWindow()]) {
      const interrupted = vi.fn()
      watchInterruptions(window, interrupted)()
      expect(interrupted).toHaveBeenCalledTimes(1)
    }
    electron.idle = 'locked'
    const open = createFakeWindow()
    open.state.visible = true
    const interrupted = vi.fn()
    watchInterruptions(open.asWindow(), interrupted)()
    expect(interrupted).toHaveBeenCalledTimes(1)
    expect(open.window.eventNames()).toEqual([])
  })
})
