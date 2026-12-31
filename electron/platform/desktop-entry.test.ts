import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { ModuleKind, transpileModule } from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import * as renderer from './renderer-v2'

// Run the real entry decision without starting Electron or opening a profile.
const source = fs.readFileSync(path.join(__dirname, 'desktop-entry.ts'), 'utf8')
const compiled = transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS, esModuleInterop: true } }).outputText

function startDesktop(platform: NodeJS.Platform) {
  const app = Object.assign(new EventEmitter(), { getPath: () => '', isPackaged: true })
  const modules: Record<string, unknown> = {
    'node:fs': { existsSync: () => false },
    'node:path': path,
    electron: { app },
    '../../package.json': {},
    '../ui-trial-preference': { readUiTrialPreferenceSync: () => undefined },
    '../package-ui': { resolveActiveUiMode: () => ({ activeUi: '1.0' }) },
    '../ui-page-names': { setPageNamesUi: vi.fn() },
    './renderer-v2': renderer,
    './install-system-api': { installPlatformSystemApi: vi.fn() },
    './runtime-log-bridge': {},
    '../main': {},
  }
  vm.runInNewContext(compiled, {
    exports: {}, __dirname, process: { platform, env: {} }, queueMicrotask,
    require(name: string) {
      if (!(name in modules)) throw new Error(name)
      return modules[name]
    },
  })
  return app
}

async function openWindow(app: EventEmitter, title = '星芒AI管理工具', parent = false) {
  let full = false
  const webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, getType: () => 'window' })
  const window = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => false,
    getTitle: () => title,
    getParentWindow: () => parent ? {} : null,
    isFullScreen: () => full,
    setFullScreen: vi.fn((value: boolean) => { full = value }),
  })
  app.emit('browser-window-created', {}, window)
  await Promise.resolve()
  function press(input: Partial<Electron.Input> = {}) {
    const preventDefault = vi.fn()
    webContents.emit('before-input-event', { preventDefault }, { type: 'keyDown', key: 'F11', ...input })
    return preventDefault
  }
  return { window, webContents, press }
}

describe('1.0 desktop fullscreen shortcut', () => {
  it.each(['win32', 'linux'] as const)('toggles only the main window once per plain F11 press on %s', async platform => {
    const app = startDesktop(platform)
    const { window, webContents, press } = await openWindow(app)
    expect(press()).toHaveBeenCalledOnce()
    expect(window.setFullScreen).toHaveBeenCalledWith(true)
    expect(press({ isAutoRepeat: true })).toHaveBeenCalledOnce()
    for (const input of [{ type: 'keyUp' as const }, { key: 'F10' }, { alt: true }, { control: true }, { shift: true }, { meta: true }, { isComposing: true }]) {
      expect(press(input)).not.toHaveBeenCalled()
    }
    expect(window.setFullScreen).toHaveBeenCalledTimes(1)
    press()
    expect(window.setFullScreen.mock.calls).toEqual([[true], [false]])
    expect(window.listenerCount('resize')).toBe(0)
    expect(webContents.listenerCount('did-finish-load')).toBe(0)
    expect((await openWindow(app, '支付')).press()).not.toHaveBeenCalled()
    expect((await openWindow(app, undefined, true)).press()).not.toHaveBeenCalled()
    window.emit('closed')
    expect(webContents.listenerCount('before-input-event')).toBe(0)
    const reopened = await openWindow(app)
    expect(reopened.press()).toHaveBeenCalledOnce()
    app.emit('will-quit')
    expect(reopened.webContents.listenerCount('before-input-event')).toBe(0)
    expect((await openWindow(app)).press()).not.toHaveBeenCalled()
  })

  it('leaves the macOS menu and shortcuts alone', async () => {
    const { webContents, press } = await openWindow(startDesktop('darwin'))
    expect(press()).not.toHaveBeenCalled()
    expect(press({ key: 'f', meta: true, control: true })).not.toHaveBeenCalled()
    expect(webContents.listenerCount('before-input-event')).toBe(0)
  })
})
