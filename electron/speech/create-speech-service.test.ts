import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  fork: vi.fn(),
  createWindow: vi.fn(),
  openExternal: vi.fn(),
  askForMediaAccess: vi.fn(),
  powerListeners: new Map<string, Set<() => void>>(),
}))

vi.mock('electron', () => ({
  app: { isPackaged: true, getAppPath: () => 'missing-app', getPath: () => 'missing-app/app.exe' },
  BrowserWindow: electron.createWindow,
  MessageChannelMain: vi.fn(),
  powerMonitor: {
    on(event: string, listener: () => void) { electron.powerListeners.set(event, (electron.powerListeners.get(event) ?? new Set()).add(listener)) },
    removeListener(event: string, listener: () => void) { electron.powerListeners.get(event)?.delete(listener) },
  },
  shell: { openExternal: electron.openExternal },
  systemPreferences: { getMediaAccessStatus: vi.fn(() => 'granted'), askForMediaAccess: electron.askForMediaAccess },
  utilityProcess: { fork: electron.fork },
}))

import { createSpeechService, isMainWindowVisible, recognizerEnvironment, watchMainWindow } from './create-speech-service'

afterEach(() => vi.clearAllMocks())

describe('speech service on Electron', () => {
  it('is not open in a build without the recognizer library, and starts nothing', async () => {
    const send = vi.fn()
    Object.defineProperty(process, 'resourcesPath', { value: path.join('missing', 'resources'), configurable: true })
    const service = createSpeechService({
      userDataPath: path.join('missing', 'data'),
      currentLease: () => ({ siteId: 'xm', userId: 1, sessionRevision: 1 }),
      mainWindow: () => null,
      fetch: send,
      log: vi.fn(),
    })
    expect(service.isOpen()).toBe(false)
    await expect(service.startVoiceInput()).resolves.toMatchObject({ ok: false, error: { code: 'VOICE_INPUT_UNAVAILABLE' } })
    await expect(service.downloadVoiceModel()).resolves.toMatchObject({ ok: false, error: { code: 'VOICE_INPUT_UNAVAILABLE' } })
    await service.dispose()
    for (const effect of [send, electron.fork, electron.createWindow, electron.openExternal, electron.askForMediaAccess]) expect(effect).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join('missing', 'data'))).toBe(false)
  })

  it('gives the recognizer process only the few variables it needs', () => {
    const result = recognizerEnvironment({
      SystemRoot: 'C:\\Windows', TEMP: 'C:\\Temp', LANG: 'zh_CN.UTF-8',
      ANTHROPIC_API_KEY: 'secret', OPENAI_API_KEY: 'secret', NODE_OPTIONS: '--require x', ELECTRON_RUN_AS_NODE: '1',
      GGML_BACKEND_PATH: 'x.dll', TRANSCRIBE_LIBRARY: 'x.dll', KOFFI_DEBUG: '1', LD_PRELOAD: 'x.so', DYLD_INSERT_LIBRARIES: 'x.dylib', HTTPS_PROXY: 'http://127.0.0.1:1',
    })
    expect(result.TEMP).toBe('C:\\Temp')
    for (const name of Object.keys(result)) {
      expect(['systemroot', 'windir', 'systemdrive', 'path', 'temp', 'tmp', 'tmpdir', 'lang', 'lc_all']).toContain(name.toLowerCase())
    }
  })

  it.each([
    ['on screen', { visible: true, minimized: false, destroyed: false }, true],
    ['minimized, which Windows still calls visible', { visible: true, minimized: true, destroyed: false }, false],
    ['hidden in the tray', { visible: false, minimized: false, destroyed: false }, false],
    ['closed', { visible: true, minimized: false, destroyed: true }, false],
  ])('knows whether the main window can be seen: %s', (_name, window, expected) => {
    expect(isMainWindowVisible({
      isVisible: () => window.visible, isMinimized: () => window.minimized, isDestroyed: () => window.destroyed,
    } as unknown as BrowserWindow)).toBe(expected)
    expect(isMainWindowVisible(null)).toBe(false)
  })

  it('follows the main window and lets go of it again', () => {
    let destroyed = false
    const contents = new EventEmitter()
    const window = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => destroyed })
    const changes: string[] = []
    const stop = watchMainWindow(window as unknown as BrowserWindow, (change) => changes.push(change))
    window.emit('minimize')
    window.emit('hide')
    for (const listeners of electron.powerListeners.values()) for (const listener of listeners) listener()
    expect(changes).toEqual(['away', 'away', 'away', 'away'])
    changes.length = 0
    contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    expect(changes).toEqual([])
    contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    contents.emit('render-process-gone')
    window.emit('closed')
    expect(changes).toEqual(['gone', 'gone', 'gone'])
    stop()
    expect([...window.eventNames(), ...contents.eventNames()]).toEqual([])
    expect([...electron.powerListeners.values()].every((listeners) => listeners.size === 0)).toBe(true)
    destroyed = true
    const missing = vi.fn()
    watchMainWindow(window as unknown as BrowserWindow, missing)()
    watchMainWindow(null, missing)()
    expect(missing.mock.calls).toEqual([['gone'], ['gone']])
  })
})
