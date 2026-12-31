import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { createWindowLifecycle } from './window-lifecycle'
import { calculateUiZoom, resolveWindowPlacement, type WindowBounds } from './window-preferences'
import { createMenuBarRecovery, fitOversizedWindow, preferredWindowBounds, recoverOffscreenWindow, rememberWindowFit, revealMainWindow, watchMainWindowRecovery, type DisplayScreen, type FittableWindow, type RecoverableWindow } from './window-recovery'

const laptop = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }

function fakeScreen(displays = [laptop], primaryId = 1): DisplayScreen {
  return {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => ({ id: primaryId }),
  }
}

function fakeWindow(options: {
  bounds: WindowBounds
  normal?: WindowBounds
  maximized?: boolean
  minimized?: boolean
  fullScreen?: boolean
  destroyed?: boolean
}) {
  const calls: string[] = []
  let bounds = options.bounds
  let maximized = options.maximized ?? false
  const window: RecoverableWindow = {
    isDestroyed: () => options.destroyed ?? false,
    isFullScreen: () => options.fullScreen ?? false,
    isMinimized: () => options.minimized ?? false,
    isMaximized: () => maximized,
    getBounds: () => bounds,
    getNormalBounds: () => options.normal ?? bounds,
    setMinimumSize: vi.fn(() => { calls.push('setMinimumSize') }),
    setBounds: vi.fn((next: Partial<WindowBounds>) => {
      calls.push('setBounds')
      bounds = { ...bounds, ...next }
    }),
    unmaximize: vi.fn(() => {
      calls.push('unmaximize')
      maximized = false
    }),
    maximize: vi.fn(() => {
      calls.push('maximize')
      maximized = true
    }),
  }
  return { window, calls, bounds: () => bounds }
}

describe('recoverOffscreenWindow', () => {
  const controls = { platform: 'win32', customWindowButtons: true, zoom: 0.9 }
  const full = fakeScreen([{ id: 1, workArea: { x: 0, y: 0, width: 1366, height: 728 } }])
  const scaled = fakeScreen([{ id: 1, workArea: { x: 0, y: 0, width: 1093, height: 582 } }])
  const original = { x: 8, y: 10, width: 1080, height: 710 }

  it('rechecks the Windows close button and width across a scale round trip without losing the chosen position', () => {
    const bounds = { x: 0, y: 12, width: 1120, height: 560 }
    const main = fakeWindow({ bounds })
    const fitted = { ...bounds, width: 1093 }
    expect(recoverOffscreenWindow(main.window, full, controls)).toBeNull()
    expect(recoverOffscreenWindow(main.window, scaled, controls)).toEqual(fitted)
    expect(preferredWindowBounds(main.window, main.bounds())).toEqual(bounds)
    expect(recoverOffscreenWindow(main.window, scaled, controls)).toBeNull()
    expect(recoverOffscreenWindow(main.window, full, controls)).toEqual(bounds)
    expect(main.window.setBounds).toHaveBeenCalledTimes(2)
  })

  it.each([
    { x: 35, y: 150, width: 1080, height: 560, fittedX: 13 },
    { x: 34, y: 150, width: 1080, height: 570, fittedX: 13 },
    { x: 22, y: 150, width: 1080, height: 570, fittedX: 22 },
  ])('temporarily lifts a window that fits in height but starts too low at $x, $y', ({ fittedX, ...bounds }) => {
    const main = fakeWindow({ bounds })
    const fitted = { ...bounds, x: fittedX, y: 582 - bounds.height }
    expect(recoverOffscreenWindow(main.window, scaled, controls)).toEqual(fitted)
    expect(preferredWindowBounds(main.window, main.bounds())).toEqual(bounds)
    expect(recoverOffscreenWindow(main.window, scaled, controls)).toBeNull()
    expect(recoverOffscreenWindow(main.window, full, controls)).toEqual(bounds)
  })

  it('keeps the bottom reachable when the controls straddle two scaled displays', () => {
    const bounds = { ...original, x: -1010, y: 0 }
    const main = fakeWindow({ bounds })
    const left = { id: 2, workArea: { x: -1093, y: 0, width: 1093, height: 582 } }
    const both = fakeScreen([...scaled.getAllDisplays(), left])
    expect(recoverOffscreenWindow(main.window, both, controls)).toEqual({ ...bounds, height: 582 })
    expect(preferredWindowBounds(main.window, main.bounds())).toEqual(bounds)
  })

  it.each([100, 400])('keeps the original x=$0 and y through an intermediate position-only fit', (x) => {
    const bounds = { x, y: 200, width: 1280, height: 800 }
    const main = fakeWindow({ bounds })
    const layout = { ...controls, zoom: 1 }
    const small = fakeScreen([{ id: 1, workArea: { x: 0, y: 0, width: 1280, height: 672 } }])
    const medium = fakeScreen([{ id: 1, workArea: { x: 0, y: 0, width: 1536, height: 832 } }])
    recoverOffscreenWindow(main.window, small, layout)
    expect(preferredWindowBounds(main.window, main.bounds())).toEqual(bounds)
    expect(recoverOffscreenWindow(main.window, medium, layout)).toEqual({ ...bounds, x: Math.min(x, 256), y: 32 })
    expect(preferredWindowBounds(main.window, main.bounds())).toEqual(bounds)
    expect(recoverOffscreenWindow(main.window, fakeScreen(), layout)).toEqual(bounds)
  })

  it.each([
    { x: 350, y: 100, width: 1600, height: 900, second: false, uiScale: 'auto', restored: { x: 320 } },
    { x: -100, y: -32, width: 1680, height: 900, second: true, uiScale: 'auto', restored: { x: 0, y: 0 } },
    { x: 517, y: 50, width: 1440, height: 890, second: false, uiScale: '125', restored: { x: 480 } },
    { x: 332, y: 100, width: 1600, height: 900, second: false, uiScale: 'auto', restored: {} },
    { x: -100, y: -21, width: 1680, height: 900, second: true, uiScale: 'auto', restored: {} },
    { x: 494, y: 50, width: 1440, height: 890, second: false, uiScale: '125', restored: {} },
  ] as const)('uses the destination zoom to restore x=$x, y=$y after a resize and a cold start', ({ second, uiScale, restored, ...bounds }) => {
    const left = { id: 2, workArea: { x: -1920, y: -312, width: 1920, height: 1040 } }
    const originalScreens = second ? [left, laptop] : [laptop]
    const small = { id: 1, workArea: { x: 0, y: 0, width: 1097, height: second ? 578 : 594 } }
    const screens = second ? [left, small] : [small]
    const layout = (width: number) => ({ ...controls, readUiScale: () => uiScale, zoom: calculateUiZoom(width, uiScale) })
    const main = fakeWindow({ bounds })
    expect(recoverOffscreenWindow(main.window, fakeScreen(screens), layout(bounds.width))).toEqual(small.workArea)
    const saved = preferredWindowBounds(main.window, main.bounds())
    expect(saved).toEqual(bounds)
    const placement = resolveWindowPlacement({ bounds: saved, maximized: false }, screens, 1, layout(saved.width))
    const reopened = fakeWindow(placement)
    rememberWindowFit(reopened.window, saved, placement.bounds)
    for (const current of [main, reopened]) {
      const smaller = layout(current.bounds().width)
      expect(recoverOffscreenWindow(current.window, fakeScreen(screens), smaller)).toBeNull()
      expect(recoverOffscreenWindow(current.window, fakeScreen(originalScreens), smaller)).toEqual({ ...bounds, ...restored })
      expect(recoverOffscreenWindow(current.window, fakeScreen(originalScreens), layout(bounds.width))).toBeNull()
      expect(preferredWindowBounds(current.window, current.bounds())).toEqual(bounds)
    }
  })

  it('saves a manual move after a position-only fit and leaves it there when the work area grows', () => {
    const bounds = { x: 35, y: 150, width: 1080, height: 560 }
    const main = fakeWindow({ bounds })
    recoverOffscreenWindow(main.window, scaled, controls)
    expect(preferredWindowBounds(main.window, main.bounds())).toEqual(bounds)
    const moved = { ...bounds, x: 5, y: 16 }
    main.window.setBounds(moved)
    expect(recoverOffscreenWindow(main.window, full, controls)).toBeNull()
    expect(preferredWindowBounds(main.window, main.bounds())).toEqual(moved)
  })

  it.each([
    { bounds: original, expected: { x: 8, y: 0, width: 1080, height: 582 } },
    { bounds: { x: 202, y: 20, width: 1152, height: 640 }, expected: { x: 0, y: 0, width: 1093, height: 582 } },
  ])('restores $bounds after a temporary work area reduction', ({ bounds, expected }) => {
    const main = fakeWindow({ bounds })
    expect(recoverOffscreenWindow(main.window, full, controls)).toBeNull()
    expect(recoverOffscreenWindow(main.window, scaled, controls)).toEqual(expected)
    expect(preferredWindowBounds(main.window, main.bounds())).toEqual(bounds)
    expect(recoverOffscreenWindow(main.window, scaled, controls)).toBeNull()
    expect(recoverOffscreenWindow(main.window, full, controls)).toEqual(bounds)
    expect(main.bounds()).toEqual(bounds)
    expect(main.window.setBounds).toHaveBeenCalledTimes(2)
  })

  it('respects a smaller user size chosen while scaled', () => {
    const main = fakeWindow({ bounds: original })
    recoverOffscreenWindow(main.window, scaled, controls)
    expect(main.bounds().height).toBe(582)
    const user = { x: 14, y: 10, width: 988, height: 564 }
    main.window.setBounds(user)
    expect(preferredWindowBounds(main.window, main.bounds())).toEqual(user)
    expect(recoverOffscreenWindow(main.window, full, controls)).toBeNull()
    expect(main.bounds()).toEqual(user)
  })

  it('fits a shorter display even if a sliver of the window extends onto its neighbour', () => {
    const main = fakeWindow({ bounds: { ...original, x: -4 } })
    const left = { id: 2, workArea: { x: -1920, y: -458, width: 1920, height: 1040 } }
    const right = { id: 1, workArea: { x: 0, y: 0, width: 1093, height: 582 } }
    expect(recoverOffscreenWindow(main.window, fakeScreen([left, right]), controls)).toEqual({
      x: -4, y: 0, width: 1080, height: 582,
    })
  })

  it('remembers a cold-start fit through repeated saves and invalid display snapshots only for that window', () => {
    const fitted = { ...original, y: 0, height: 582 }
    const main = fakeWindow({ bounds: fitted })
    const other = fakeWindow({ bounds: fitted })
    rememberWindowFit(main.window, original, fitted)
    expect(preferredWindowBounds(other.window, other.bounds())).toEqual(fitted)
    expect(preferredWindowBounds(main.window, main.bounds())).toEqual(original)
    expect(recoverOffscreenWindow(main.window, fakeScreen([]), controls)).toBeNull()
    expect(recoverOffscreenWindow(main.window, scaled, controls)).toBeNull()
    expect(main.calls).toEqual([])
    expect(preferredWindowBounds(main.window, main.bounds())).toEqual(original)
    expect(recoverOffscreenWindow(main.window, full, controls)).toEqual(original)
  })

  it('moves a clipped close button into view without replacing the saved position', () => {
    const bounds = { x: 108, y: 40, width: 1280, height: 640 }
    const main = fakeWindow({ bounds })
    expect(recoverOffscreenWindow(main.window, full, { ...controls, zoom: 1 })).toEqual({ ...bounds, x: 86 })
    expect(main.calls).toEqual(['setMinimumSize', 'setBounds'])
    expect(preferredWindowBounds(main.window, main.bounds())).toEqual(bounds)
    expect(recoverOffscreenWindow(main.window, fakeScreen(), { ...controls, zoom: 1 })).toEqual(bounds)
  })

  it('does not move or replace the saved position on a reveal with only the outer margin clipped', () => {
    const bounds = { x: 96, y: 40, width: 1280, height: 640 }
    const main = fakeWindow({ bounds })
    expect(recoverOffscreenWindow(main.window, full, { ...controls, zoom: 1 })).toBeNull()
    expect(main.calls).toEqual([])
    expect(preferredWindowBounds(main.window, main.bounds())).toEqual(bounds)
  })

  it('preserves a spanning window on reveal and restores it after reconnecting the left display', () => {
    const bounds = { x: -624, y: 30, width: 2000, height: 640 }
    const main = fakeWindow({ bounds })
    const left = { id: 2, workArea: { x: -1920, y: -312, width: 1920, height: 1040 } }
    const both = fakeScreen([left, ...full.getAllDisplays()])
    const layout = () => ({ ...controls, zoom: calculateUiZoom(main.bounds().width) })
    expect(recoverOffscreenWindow(main.window, both, layout())).toBeNull()
    expect(recoverOffscreenWindow(main.window, full, layout())).toEqual({ ...bounds, x: 0, width: 1366 })
    expect(preferredWindowBounds(main.window, main.bounds())).toEqual(bounds)
    expect(recoverOffscreenWindow(main.window, both, layout())).toEqual(bounds)
    expect(recoverOffscreenWindow(main.window, both, layout())).toBeNull()
    expect(main.window.setBounds).toHaveBeenCalledTimes(2)
  })

  it('lowers the main window minimum before fitting the remaining small work area', () => {
    const display = { id: 5, workArea: { x: -800, y: 20, width: 800, height: 480 } }
    const main = fakeWindow({ bounds: { x: -600, y: 40, width: 1152, height: 640 } })
    expect(recoverOffscreenWindow(main.window, fakeScreen([display], 5), {
      platform: 'win32', customWindowButtons: true, zoom: 1,
    })).toEqual(display.workArea)
    expect(main.window.setMinimumSize).toHaveBeenCalledWith(800, 480)
    expect(main.calls).toEqual(['setMinimumSize', 'setBounds'])
  })

  it('moves a window stranded on an unplugged monitor back to the primary display', () => {
    const stranded = fakeWindow({ bounds: { x: 2200, y: 100, width: 1280, height: 820 } })
    expect(recoverOffscreenWindow(stranded.window, fakeScreen())).toEqual({ x: 320, y: 110, width: 1280, height: 820 })
    expect(stranded.bounds()).toEqual({ x: 320, y: 110, width: 1280, height: 820 })
    expect(stranded.calls).toEqual(['setBounds'])
  })

  it('restores, moves and re-maximizes a maximized window so it fills the primary display', () => {
    const stranded = fakeWindow({
      bounds: { x: 1920, y: 0, width: 2560, height: 1400 },
      normal: { x: 2100, y: 100, width: 1200, height: 800 },
      maximized: true,
    })
    expect(recoverOffscreenWindow(stranded.window, fakeScreen())).toEqual({ x: 360, y: 120, width: 1200, height: 800 })
    expect(stranded.calls).toEqual(['unmaximize', 'setBounds', 'maximize'])
  })

  it('leaves visible, full-screen, minimized and destroyed windows alone', () => {
    const offscreen = { x: 2200, y: 100, width: 1280, height: 820 }
    for (const candidate of [
      fakeWindow({ bounds: { x: 100, y: 100, width: 1280, height: 820 } }),
      fakeWindow({ bounds: offscreen, fullScreen: true }),
      fakeWindow({ bounds: offscreen, minimized: true }),
      fakeWindow({ bounds: offscreen, destroyed: true }),
    ]) {
      expect(recoverOffscreenWindow(candidate.window, fakeScreen())).toBeNull()
      expect(candidate.calls).toEqual([])
    }
  })
})

describe('macOS menu bar recovery', () => {
  const tick = () => new Promise<void>(resolve => setImmediate(resolve))
  function setup() {
    const main = { isDestroyed: vi.fn(() => false), isVisible: vi.fn(() => false), isMinimized: vi.fn(() => false) }
    const other = { isDestroyed: vi.fn(() => false), isVisible: vi.fn(() => false), isMinimized: vi.fn(() => false) }
    const quitting = vi.fn(() => false)
    const show = vi.fn()
    const recovery = createMenuBarRecovery(main, () => [main, other], quitting, show)
    return { main, other, quitting, show, recovery }
  }

  it('ignores background startup and shows just the main window once after an explicit hide', async () => {
    const { recovery, show } = setup()
    recovery.activated()
    await tick()
    expect(show).not.toHaveBeenCalled()
    recovery.hidden()
    recovery.activated()
    recovery.activated()
    await tick()
    recovery.activated()
    await tick()
    expect(show).toHaveBeenCalledOnce()
  })

  it.each(['visible', 'minimized', 'closed', 'another window', 'minimized payment', 'quit', 'dock', 'switched away'] as const)(
    'does not steal focus when the activation is followed by %s', async event => {
      const { recovery, show, main, other, quitting } = setup()
      recovery.hidden()
      recovery.activated()
      if (event === 'visible') main.isVisible.mockReturnValue(true)
      if (event === 'minimized') main.isMinimized.mockReturnValue(true)
      if (event === 'closed') main.isDestroyed.mockReturnValue(true)
      if (event === 'another window') other.isVisible.mockReturnValue(true)
      if (event === 'minimized payment') other.isMinimized.mockReturnValue(true)
      if (event === 'quit') quitting.mockReturnValue(true)
      if (event === 'dock') recovery.reset()
      if (event === 'switched away') recovery.deactivated()
      await tick()
      expect(show).not.toHaveBeenCalled()
      if (event === 'switched away') {
        recovery.activated()
        await tick()
        expect(show).toHaveBeenCalledOnce()
      }
    },
  )
})

describe('main window reveal', () => {
  function spanningWindow(platform: string, x = -1060, width = 2320, leftWidth = 1366) {
    const bounds = { x, y: 40, width, height: 900 }
    const displays = [laptop, { id: 2, workArea: { x: -leftWidth, y: 0, width: leftWidth, height: 728 } }]
    const screen = fakeScreen(displays)
    const main = fakeWindow({ bounds })
    const events = Object.assign(new EventEmitter(), main.window, { isVisible: () => true, show: vi.fn(), focus: vi.fn() })
    const browser = events as unknown as BrowserWindow
    const controls = { platform, customWindowButtons: true, zoom: calculateUiZoom(bounds.width) }
    watchMainWindowRecovery(browser, () => recoverOffscreenWindow(browser, screen, controls))
    return { bounds, displays, screen, main, events, browser, controls }
  }

  it.each(['win32', 'darwin', 'linux'])('restores the spanning layout after cancelling or hiding on %s', async (platform) => {
    const { bounds, screen, main, events, browser, controls } = spanningWindow(platform)
    const prompt = vi.fn(async () => {
      // 长提示可能把按钮推到最底下，询问期间仍要让它落在工作区里。
      const current = main.bounds()
      const promptLeft = current.x + (current.width - 440 * controls.zoom) / 2
      expect(current.y + current.height).toBeLessThanOrEqual(promptLeft < 0 ? 728 : 1040)
      return 'cancel' as const
    })
    const hide = vi.fn()
    const readPreference = vi.fn<() => 'ask' | 'tray'>()
    const lifecycle = createWindowLifecycle({
      readPreference, trayAvailable: () => true,
      requestCloseDecision: prompt, show: () => revealMainWindow(browser), hide, quit: vi.fn(), onError: vi.fn(),
      prepareToQuit: async () => {}, flushWindowState: async () => {},
    })
    lifecycle.attach(events, new EventEmitter())
    for (const choice of ['ask', 'tray'] as const) {
      readPreference.mockReturnValue(choice)
      events.emit('close', { preventDefault: vi.fn() })
      const duringClose = main.bounds()
      expect(recoverOffscreenWindow(browser, screen, controls)).toBeNull()
      expect(main.bounds()).toEqual(duringClose)
      expect(preferredWindowBounds(browser, main.bounds())).toEqual(bounds)
      expect(await lifecycle.requestClose()).toBe(choice === 'ask' ? 'cancelled' : 'hidden')
      if (choice === 'tray') revealMainWindow(browser)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(main.bounds()).toEqual(bounds)
      for (let i = 0; i < 3; i += 1) {
        revealMainWindow(browser)
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(main.bounds()).toEqual(bounds)
      }
    }
    expect(prompt).toHaveBeenCalledOnce()
    expect(hide).toHaveBeenCalledOnce()
    lifecycle.dispose()
  })

  it.each(['cancel', 'hide'] as const)('keeps a pending question on screen across repeated reveals before %s', async (choice) => {
    const { displays, main, events, browser } = spanningWindow('win32', -1300, 2100)
    displays[0] = { id: 1, workArea: { x: 0, y: 0, width: 2560, height: 1400 } }
    const original = { x: -1300, y: 155, width: 2100, height: 1200 }
    main.window.setBounds(original)
    let answer!: (value: 'cancel' | 'hide') => void
    const question = new Promise<'cancel' | 'hide'>((resolve) => { answer = resolve })
    const prompt = vi.fn(() => question)
    const lifecycle = createWindowLifecycle({
      readPreference: () => 'ask', trayAvailable: () => true,
      requestCloseDecision: prompt, show: () => revealMainWindow(browser),
      hide: () => { events.emit('hide') }, quit: vi.fn(), onError: vi.fn(),
      prepareToQuit: async () => {}, flushWindowState: async () => {},
    })
    lifecycle.attach(events, new EventEmitter())
    try {
      events.emit('close', { preventDefault: vi.fn() })
      const result = lifecycle.requestClose()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(prompt).toHaveBeenCalledOnce()
      const visible = { ...original, x: 0 }
      expect(main.bounds()).toEqual(visible)
      // 托盘和再次启动都能唤出已显示的窗口。这时左屏下沿太高，放不下询问框的两个按钮。
      for (let i = 0; i < 3; i += 1) {
        revealMainWindow(browser)
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(main.bounds()).toEqual(visible)
        expect(preferredWindowBounds(browser, main.bounds())).toEqual(original)
      }
      answer(choice)
      expect(await result).toBe(choice === 'cancel' ? 'cancelled' : 'hidden')
      if (choice === 'hide') {
        expect(main.bounds()).toEqual(visible)
        events.emit('show')
      }
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(main.bounds()).toEqual(original)
      expect(prompt).toHaveBeenCalledOnce()
    } finally {
      lifecycle.dispose()
    }
  })

  it.each(['move', 'unplug'])('rechecks the last placement after a %s while the close decision is pending', async (change) => {
    const { bounds, displays, main, events, browser } = spanningWindow('win32')
    events.emit('close')
    const moved = { x: 100, y: 15, width: 1280, height: 720 }
    if (change === 'move') main.window.setBounds(moved)
    else displays.pop()
    revealMainWindow(browser)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(main.bounds()).toEqual(change === 'move' ? moved : { ...bounds, x: 0, width: 1920 })
    expect(preferredWindowBounds(browser, main.bounds())).toEqual(change === 'move' ? moved : bounds)
  })

  it.each([
    { x: -1060, width: 2320 },
    { x: -1510, width: 3440 },
  ])('protects a second close before the queued reveal runs and restores width $width on show', async ({ x, width }) => {
    const { bounds, main, events, browser } = spanningWindow('win32', x, width, 1600)
    events.emit('close')
    revealMainWindow(browser)
    events.emit('close')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(main.bounds()).toEqual({ ...bounds, x: 0, width: 1920 })
    events.emit('show')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(main.bounds()).toEqual(bounds)
  })

  it.each([
    { platform: 'win32', x: -1040, expected: 0 },
    { platform: 'darwin', x: 1820, expected: 720 },
  ])('brings the close prompt into view before the close listener runs on $platform', async ({ platform, x, expected }) => {
    const bounds = { x, y: 60, width: 1200, height: 650 }
    const main = fakeWindow({ bounds })
    const events = Object.assign(new EventEmitter(), main.window, { isVisible: () => true, show: vi.fn(), focus: vi.fn() })
    const browser = events as unknown as BrowserWindow
    const controls = { platform, customWindowButtons: true, zoom: 1 }
    watchMainWindowRecovery(browser, () => recoverOffscreenWindow(browser, fakeScreen(), controls))
    const prompt = vi.fn()
    const lifecycle = createWindowLifecycle({
      readPreference: () => 'ask', trayAvailable: () => true,
      async requestCloseDecision() {
        prompt(main.bounds())
        return 'cancel'
      },
      show: () => revealMainWindow(browser), hide: vi.fn(), quit: vi.fn(), onError: vi.fn(),
      prepareToQuit: async () => {}, flushWindowState: async () => {},
    })
    lifecycle.attach(events, new EventEmitter())
    const event = { preventDefault: vi.fn() }
    events.emit('restore')
    events.emit('close', event)
    events.emit('close', event)
    expect(event.preventDefault).toHaveBeenCalledTimes(2)
    expect(main.bounds()).toEqual({ ...bounds, x: expected })
    expect(main.window.setBounds).toHaveBeenCalledOnce()
    expect(await lifecycle.requestClose()).toBe('cancelled')
    expect(prompt).toHaveBeenCalledOnce()
    expect(prompt).toHaveBeenCalledWith({ ...bounds, x: expected })
    expect(events.show).toHaveBeenCalledOnce()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(main.bounds()).toEqual({ ...bounds, x: expected })
    expect(preferredWindowBounds(browser, main.bounds())).toEqual(bounds)
    expect(main.window.setBounds).toHaveBeenCalledOnce()
    const moved = { ...bounds, x: 120 }
    main.window.setBounds(moved)
    expect(preferredWindowBounds(browser, main.bounds())).toEqual(moved)
    lifecycle.dispose()
  })

  it.each([
    { platform: 'win32', x: -210, y: 60 },
    { platform: 'darwin', x: 940, y: 60 },
    { platform: 'win32', x: -15, y: -16 },
    { platform: 'darwin', x: -22, y: -18 },
  ])('keeps a hand-placed window when the close dialog fits on $platform at $x, $y', ({ platform, x, y }) => {
    const bounds = { x, y, width: 1200, height: 650 }
    const main = fakeWindow({ bounds })
    const events = Object.assign(new EventEmitter(), main.window, { isVisible: () => true })
    const browser = events as unknown as BrowserWindow
    const controls = { platform, customWindowButtons: true, zoom: 1.25 }
    watchMainWindowRecovery(browser, () => recoverOffscreenWindow(browser, fakeScreen(), controls))
    events.emit('close')
    expect(main.calls).toEqual([])
    expect(main.bounds()).toEqual(bounds)
  })

  it('skips close recovery for hidden, destroyed, minimized, fullscreen and maximized windows', () => {
    for (const mode of ['hidden', 'destroyed', 'minimized', 'fullScreen', 'maximized']) {
      const main = fakeWindow({ bounds: laptop.workArea, [mode]: true })
      const events = Object.assign(new EventEmitter(), main.window, { isVisible: () => mode !== 'hidden' })
      const recover = vi.fn()
      watchMainWindowRecovery(events as unknown as BrowserWindow, recover)
      events.emit('close')
      expect(recover).not.toHaveBeenCalled()
    }
  })

  function fixture() {
    const main = fakeWindow({ bounds: { x: 1450, y: 60, width: 1200, height: 650 } })
    const events = Object.assign(new EventEmitter(), main.window, {
      show: vi.fn(), focus: vi.fn(), restore: vi.fn(), isVisible: vi.fn(() => true),
    })
    const window = events as unknown as BrowserWindow
    const recover = vi.fn(() => recoverOffscreenWindow(window, fakeScreen(), {
      platform: 'win32', customWindowButtons: true, zoom: 1,
    }))
    watchMainWindowRecovery(window, recover)
    return { events, recover, bounds: main.bounds, browser: window }
  }

  it('checks even an already visible window on explicit activation but not on ordinary focus or drag', async () => {
    const { browser, events, recover, bounds } = fixture()
    events.emit('focus')
    events.emit('move')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(recover).not.toHaveBeenCalled()
    revealMainWindow(browser)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(events.focus).toHaveBeenCalledOnce()
    expect(recover).toHaveBeenCalledOnce()
    expect(bounds()).toEqual({ x: 720, y: 60, width: 1200, height: 650 })
  })

  it.each(['show', 'restore', 'unmaximize', 'leave-full-screen'])('checks the final bounds after %s', async (event) => {
    const { events, recover } = fixture()
    events.emit(event)
    events.emit(event)
    expect(recover).not.toHaveBeenCalled()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(recover).toHaveBeenCalledOnce()
  })

  it('does not bring a hidden or closed window back during a pending check', async () => {
    for (const closed of [false, true]) {
      const { events, recover } = fixture()
      events.emit('restore')
      events.isDestroyed = () => closed
      events.isVisible.mockReturnValue(false)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(recover).not.toHaveBeenCalled()
      expect(events.show).not.toHaveBeenCalled()
    }
  })
})

function fakeFittableWindow(options: {
  bounds: WindowBounds
  minimum?: [number, number]
  maximized?: boolean
  minimized?: boolean
  fullScreen?: boolean
  destroyed?: boolean
}) {
  let bounds = options.bounds
  const setBounds = vi.fn((next: Partial<WindowBounds>) => { bounds = { ...bounds, ...next } })
  const window: FittableWindow = {
    isDestroyed: () => options.destroyed ?? false,
    isFullScreen: () => options.fullScreen ?? false,
    isMinimized: () => options.minimized ?? false,
    isMaximized: () => options.maximized ?? false,
    getBounds: () => bounds,
    getMinimumSize: () => options.minimum ?? [960, 560],
    setBounds,
  }
  return { window, setBounds, bounds: () => bounds }
}

describe('fitOversizedWindow', () => {
  const scaledLaptop = { id: 3, workArea: { x: 0, y: 0, width: 1280, height: 672 } }

  it('shrinks a window left bigger than the laptop screen after the external monitor was unplugged', () => {
    const oversized = fakeFittableWindow({ bounds: { x: 60, y: 30, width: 1440, height: 900 } })
    expect(fitOversizedWindow(oversized.window, fakeScreen([scaledLaptop], 3))).toEqual({ x: 0, y: 0, width: 1280, height: 672 })
    expect(oversized.bounds()).toEqual({ x: 0, y: 0, width: 1280, height: 672 })
  })

  it('respects the window minimum size, as the canvas window keeps 960 by 620', () => {
    const shortLaptop = { id: 4, workArea: { x: 0, y: 0, width: 1097, height: 569 } }
    const canvas = fakeFittableWindow({ bounds: { x: 120, y: 40, width: 1360, height: 860 }, minimum: [960, 620] })
    expect(fitOversizedWindow(canvas.window, fakeScreen([shortLaptop], 4))).toEqual({ x: 0, y: 0, width: 1097, height: 620 })
  })

  it('leaves fitting, maximized, full-screen, minimized and destroyed windows alone', () => {
    const oversized = { x: 60, y: 30, width: 1440, height: 900 }
    for (const candidate of [
      fakeFittableWindow({ bounds: { x: 100, y: 50, width: 1100, height: 600 } }),
      fakeFittableWindow({ bounds: oversized, maximized: true }),
      fakeFittableWindow({ bounds: oversized, fullScreen: true }),
      fakeFittableWindow({ bounds: oversized, minimized: true }),
      fakeFittableWindow({ bounds: oversized, destroyed: true }),
    ]) {
      expect(fitOversizedWindow(candidate.window, fakeScreen([scaledLaptop], 3))).toBeNull()
      expect(candidate.setBounds).not.toHaveBeenCalled()
    }
  })
})
