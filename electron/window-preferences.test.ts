import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  calculateUiZoom,
  isWindowTitleReachable,
  parseWindowState,
  resolveCloseAction,
  resolveFittedWindowBounds,
  resolveRecoveredWindowBounds,
  resolveSystemTextSizeUpdate,
  resolveWindowPlacement,
  shouldDefaultToLargeText,
  shouldFollowSystemTextSize,
  type AppWindowState,
  type WindowBounds,
  type WindowDisplay,
} from './window-preferences'

const primary: WindowDisplay = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
const secondary: WindowDisplay = { id: 2, workArea: { x: -1920, y: -100, width: 1920, height: 1080 } }

function state(overrides: Partial<AppWindowState> = {}): AppWindowState {
  return { bounds: { x: 130, y: 100, width: 1280, height: 820 }, maximized: false, ...overrides }
}

describe('window placement', () => {
  it('uses proportional first-run bounds within the design limits', () => {
    expect(resolveWindowPlacement(undefined, [primary], primary.id)).toEqual({
      bounds: { x: 240, y: 78, width: 1440, height: 884 },
      minimumSize: { width: 960, height: 560 },
      maximized: false,
      restored: false,
    })
  })

  it('keeps every edge reachable on a display smaller than the design minimum', () => {
    const small: WindowDisplay = { id: 3, workArea: { x: 40, y: 32, width: 800, height: 480 } }
    expect(resolveWindowPlacement(undefined, [small], small.id)).toEqual({
      bounds: small.workArea,
      minimumSize: { width: 800, height: 480 },
      maximized: true,
      restored: false,
    })
  })

  it('maximizes only a first-run small work area, preserving a saved restored preference', () => {
    const compact: WindowDisplay = { id: 3, workArea: { x: 0, y: 0, width: 1200, height: 700 } }
    expect(resolveWindowPlacement(undefined, [compact], 3).maximized).toBe(true)
    expect(resolveWindowPlacement(state(), [compact], 3).maximized).toBe(false)
  })

  // D80: the sidebar collapses into its rail below 1272 logical DIP
  // (Shell.tsx narrowWindowQuery). Work areas are the usual laptop screens
  // minus a 40 DIP Windows taskbar or the macOS menu bar.
  it.each([
    { screen: '1366x768', workArea: { x: 0, y: 0, width: 1366, height: 728 }, maximized: true, width: 1152 },
    { screen: '1280x800', workArea: { x: 0, y: 0, width: 1280, height: 760 }, maximized: true, width: 1152 },
    { screen: '1280x1024', workArea: { x: 0, y: 0, width: 1280, height: 984 }, maximized: true, width: 1152 },
    { screen: '1440x900 mac', workArea: { x: 0, y: 25, width: 1440, height: 875 }, maximized: false, width: 1152 },
    { screen: '1536x864 (1080p at 125%)', workArea: { x: 0, y: 0, width: 1536, height: 824 }, maximized: false, width: 1229 },
  ])('opens a first-run window on $screen wide enough to keep the sidebar expanded', ({ workArea, maximized, width }) => {
    const display: WindowDisplay = { id: 7, workArea }
    const placement = resolveWindowPlacement(undefined, [display], display.id)
    expect(placement.maximized).toBe(maximized)
    expect(placement.bounds.width).toBe(width)
    for (const contentWidth of maximized ? [workArea.width, width] : [width]) {
      expect(contentWidth / calculateUiZoom(contentWidth)).toBeGreaterThanOrEqual(1272)
    }
  })

  it('keeps a saved small-screen layout exactly as the user left it', () => {
    const laptop: WindowDisplay = { id: 7, workArea: { x: 0, y: 0, width: 1366, height: 728 } }
    const saved = state({ bounds: { x: 137, y: 55, width: 1093, height: 619 }, maximized: false })
    expect(resolveWindowPlacement(saved, [laptop], laptop.id)).toEqual({
      bounds: saved.bounds,
      minimumSize: { width: 960, height: 560 },
      maximized: false,
      restored: true,
    })
  })

  it('never widens a first-run window beyond a work area narrower than the sidebar floor', () => {
    const narrow: WindowDisplay = { id: 7, workArea: { x: 0, y: 0, width: 1093, height: 614 } }
    const placement = resolveWindowPlacement(undefined, [narrow], narrow.id)
    expect(placement.maximized).toBe(true)
    expect(placement.bounds).toEqual({ x: 0, y: 27, width: 1093, height: 560 })
  })

  it('preserves a valid user layout instead of enforcing first-run maximums', () => {
    const saved = state({ bounds: { x: 5, y: 6, width: 1800, height: 1000 }, maximized: true })
    const restored = resolveWindowPlacement(saved, [primary], primary.id)
    expect(restored.bounds).toEqual(saved.bounds)
    expect(restored.maximized).toBe(true)
    expect(restored.restored).toBe(true)
  })

  it('restores onto a secondary display with negative coordinates', () => {
    const saved = state({ bounds: { x: -1820, y: -50, width: 1280, height: 820 } })
    expect(resolveWindowPlacement(saved, [primary, secondary], primary.id).bounds).toEqual(saved.bounds)
  })

  it('centers a disconnected-screen window on the primary display and retains its size', () => {
    const saved = state({ bounds: { x: -1820, y: -50, width: 1280, height: 820 } })
    expect(resolveWindowPlacement(saved, [primary], primary.id).bounds).toEqual({
      x: 320, y: 110, width: 1280, height: 820,
    })
  })

  it('brings titlebar and actions back inside the work area after a taskbar or monitor change', () => {
    const saved = state({ bounds: { x: -10, y: -400, width: 1600, height: 1400 } })
    expect(resolveWindowPlacement(saved, [primary], primary.id).bounds).toEqual({
      x: 0, y: 0, width: 1600, height: 1040,
    })
  })

  it('uses the display containing most of a straddling window', () => {
    const saved = state({ bounds: { x: -1200, y: 30, width: 1440, height: 820 } })
    expect(resolveWindowPlacement(saved, [primary, secondary], primary.id).bounds).toEqual({
      x: -1440, y: 30, width: 1440, height: 820,
    })
  })

  it('raises an old onboarding-sized record only as much as the current minimum requires', () => {
    const saved = state({ bounds: { x: 10, y: 20, width: 720, height: 520 } })
    expect(resolveWindowPlacement(saved, [primary], primary.id).bounds).toEqual({
      x: 10, y: 20, width: 960, height: 560,
    })
  })

  it('falls back to the first usable display when the primary identity changes', () => {
    const broken = { id: 0, workArea: { x: 0, y: 0, width: 0, height: 0 } }
    expect(resolveWindowPlacement(undefined, [broken, secondary], primary.id).bounds.x).toBe(-1680)
    expect(() => resolveWindowPlacement(undefined, [broken], 0)).toThrow('No usable display work area')
  })
})

describe('recovering a window after displays change', () => {
  const onSecondary = { x: -1820, y: -50, width: 1280, height: 820 }

  it.each([
    { reason: 'tray reopen', x: 790 },
    { reason: 'scale change', x: 280 },
  ])('brings the Windows buttons back after a $reason even with a grabbable title', ({ x }) => {
    const display = { id: 7, workArea: { x: 0, y: 0, width: 1366, height: 728 } }
    const bounds = { x, y: 48, width: 1152, height: 640 }
    expect(isWindowTitleReachable(bounds, [display])).toBe(true)
    expect(resolveRecoveredWindowBounds(bounds, bounds, [display], display.id, {
      platform: 'win32', customWindowButtons: true, zoom: 0.9,
    })).toEqual({ ...bounds, x: 214 })
  })

  it('leaves a window alone while its display is still connected', () => {
    expect(resolveRecoveredWindowBounds(onSecondary, onSecondary, [primary, secondary], primary.id)).toBeNull()
  })

  it('centers a window left on an unplugged display on the primary display at its restored size', () => {
    expect(resolveRecoveredWindowBounds(onSecondary, onSecondary, [primary], primary.id)).toEqual({
      x: 320, y: 110, width: 1280, height: 820,
    })
  })

  it('sizes a maximized window by its restored bounds, not the vanished display', () => {
    const maximized = secondary.workArea
    const restore = { x: -1700, y: 0, width: 1100, height: 700 }
    expect(resolveRecoveredWindowBounds(maximized, restore, [primary], primary.id)).toEqual({
      x: 410, y: 170, width: 1100, height: 700,
    })
  })

  it('shrinks a window that no longer fits onto a smaller primary display', () => {
    const laptop: WindowDisplay = { id: 5, workArea: { x: 0, y: 0, width: 1366, height: 728 } }
    const big = { x: 2000, y: 0, width: 1800, height: 1000 }
    expect(resolveRecoveredWindowBounds(big, big, [laptop], laptop.id)).toEqual({
      x: 0, y: 0, width: 1366, height: 728,
    })
  })

  it('does not move a window the user parked partly off screen while its title bar is still grabbable', () => {
    const parked = { x: 1700, y: 900, width: 1280, height: 820 }
    expect(isWindowTitleReachable(parked, [primary])).toBe(true)
    expect(resolveRecoveredWindowBounds(parked, parked, [primary], primary.id)).toBeNull()
  })

  it('moves a window whose title bar is above every work area even when its body is still visible', () => {
    const titleHidden = { x: 100, y: -200, width: 1280, height: 820 }
    expect(isWindowTitleReachable(titleHidden, [primary])).toBe(false)
    expect(resolveRecoveredWindowBounds(titleHidden, titleHidden, [primary], primary.id)).toEqual({
      x: 320, y: 110, width: 1280, height: 820,
    })
  })

  it('treats a thin sliver of title bar as unreachable', () => {
    const sliver = { x: 1880, y: 100, width: 1280, height: 820 }
    expect(isWindowTitleReachable(sliver, [primary])).toBe(false)
  })

  it('does nothing when no usable display is reported', () => {
    const broken = { id: 0, workArea: { x: 0, y: 0, width: 0, height: 0 } }
    expect(resolveRecoveredWindowBounds(onSecondary, onSecondary, [broken], 0)).toBeNull()
    expect(resolveRecoveredWindowBounds(onSecondary, onSecondary, [], 0)).toBeNull()
  })
})

describe('main window controls', () => {
  const windows = { platform: 'win32', customWindowButtons: true, zoom: 1 }
  const mac = { ...windows, platform: 'darwin' }
  const small = { id: 3, workArea: { x: 0, y: 32, width: 1366, height: 696 } }

  const rightScreen = { id: 1, workArea: { x: 0, y: 0, width: 1366, height: 728 } }
  const leftScreen = { id: 2, workArea: { x: -1920, y: -312, width: 1920, height: 1040 } }

  it.each([0.9, 1, 1.25])('keeps the whole Windows close button on the scaled work area at zoom %s', (zoom) => {
    const controls = { ...windows, zoom }
    const bounds = { x: 0, y: 30, width: 1366 + Math.floor(30 * zoom), height: 640 }
    const expected = { ...bounds, width: 1366 }
    expect(resolveRecoveredWindowBounds(bounds, bounds, [rightScreen], 1, controls)).toEqual(expected)
    expect(resolveWindowPlacement(state({ bounds }), [rightScreen], 1, controls).bounds).toEqual(expected)
  })

  it('fits an overwide Windows window even when the entire control strip is on screen', () => {
    const bounds = { x: -240, y: 30, width: 1580, height: 640 }
    expect(resolveWindowPlacement(state({ bounds }), [rightScreen], 1, windows).bounds).toEqual({
      ...bounds, x: 0, width: 1366,
    })
    expect(resolveWindowPlacement(state({ bounds }), [leftScreen, rightScreen], 1, windows).bounds).toEqual(bounds)
  })

  it('only allows the outer margin of the Windows close button to hang past the desktop', () => {
    const bounds = { x: 96, y: 30, width: 1280, height: 640 }
    expect(resolveRecoveredWindowBounds(bounds, bounds, [rightScreen], 1, windows)).toBeNull()
    const clipped = { ...bounds, x: 97 }
    expect(resolveRecoveredWindowBounds(clipped, clipped, [rightScreen], 1, windows)).toEqual({ ...bounds, x: 86 })
  })

  it.each(['90', 'auto', '110', '125'] as const)('keeps a spanning window with only its right padding clipped at %s on restart', (scale) => {
    const bounds = { x: -624, y: 30, width: 2000, height: 640 }
    const controls = { ...windows, zoom: calculateUiZoom(bounds.width, scale) }
    const edge = { ...bounds, x: 1366 - bounds.width + Math.floor(10 * controls.zoom) }
    const clipped = { ...edge, x: edge.x + 1 }
    for (const displays of [[leftScreen, rightScreen], [rightScreen, leftScreen]]) {
      for (const visible of [bounds, edge]) {
        expect(resolveWindowPlacement(state({ bounds: visible }), displays, 1, controls).bounds).toEqual(visible)
      }
      expect(resolveWindowPlacement(state({ bounds: clipped }), displays, 1, controls).bounds).toEqual({
        ...bounds, x: 0, width: 1366,
      })
    }
  })

  it('still fits an overwide window when a second display adds no usable width or leaves a gap', () => {
    const above = { id: 3, workArea: { ...rightScreen.workArea, y: -728 } }
    const separated = { ...leftScreen, workArea: { ...leftScreen.workArea, x: -1940 } }
    const bounds = { x: -624, y: 30, width: 2000, height: 640 }
    for (const [other, saved] of [
      [separated, bounds],
      [above, { ...bounds, x: 0, y: -10, width: 1376 }],
    ] as const) {
      expect(resolveWindowPlacement(state({ bounds: saved }), [other, rightScreen], 1, windows).bounds).toEqual({
        x: 0, y: Math.max(0, saved.y), width: 1366, height: 640,
      })
    }
  })

  it.each([
    { bounds: { x: -650, y: -28, width: 1280, height: 680 }, displays: [leftScreen, rightScreen], fittedX: -1280 },
    { bounds: { x: 108, y: 20, width: 1280, height: 680 }, displays: [rightScreen], fittedX: 86 },
    { bounds: { x: 108, y: 40, width: 1280, height: 640 }, displays: [rightScreen], fittedX: 86 },
  ])('recovers a clipped Windows close button at $bounds on restart and reveal but preserves Linux placement', ({ bounds, displays, fittedX }) => {
    const linux = { ...windows, platform: 'linux' }
    expect(resolveRecoveredWindowBounds(bounds, bounds, displays, 1, linux)).toBeNull()
    expect(resolveWindowPlacement(state({ bounds }), displays, 1, linux).bounds).toEqual(bounds)
    const fitted = { ...bounds, x: fittedX }
    expect(resolveRecoveredWindowBounds(bounds, bounds, displays, 1, windows)).toEqual(fitted)
    expect(resolveWindowPlacement(state({ bounds }), displays, 1, windows).bounds).toEqual(fitted)
    expect(resolveRecoveredWindowBounds(fitted, fitted, displays, 1, windows)).toBeNull()
  })

  it('allows a gap between buttons but recovers a button that falls in the gap', () => {
    const bounds = { x: -1200, y: 30, width: 1280, height: 640 }
    const left = { ...leftScreen, workArea: { ...leftScreen.workArea, x: -1940 } }
    // 登录前后三键的横坐标分别为 -35、7、49 和 -43、-1、41。
    expect(resolveRecoveredWindowBounds(bounds, bounds, [left, rightScreen], 1, windows)).not.toBeNull()
    const between = { ...bounds, x: -1188 }
    expect(resolveRecoveredWindowBounds(between, between, [left, rightScreen], 1, windows)).toBeNull()
    const seam = { ...leftScreen, workArea: { ...leftScreen.workArea, x: -1922 } }
    expect(resolveRecoveredWindowBounds(bounds, bounds, [seam, rightScreen], 1, windows)).toBeNull()
  })

  it('keeps the Mac traffic lights when only their outer padding is clipped', () => {
    const bounds = { x: -22, y: -18, width: 1152, height: 640 }
    expect(resolveRecoveredWindowBounds(bounds, bounds, [rightScreen], 1, mac)).toBeNull()
    expect(resolveWindowPlacement(state({ bounds }), [rightScreen], 1, mac).bounds).toEqual(bounds)
    const hidden = { ...bounds, x: -30 }
    expect(resolveRecoveredWindowBounds(hidden, hidden, [rightScreen], 1, mac)).not.toBeNull()
  })

  it('fits to the screen with the controls when the larger part of the window is on a higher screen', () => {
    const left = { id: 2, workArea: { x: -1920, y: -312, width: 1920, height: 800 } }
    const right = { id: 1, workArea: { x: 0, y: 0, width: 1093, height: 540 } }
    const bounds = { x: -800, y: 0, width: 1080, height: 900 }
    const result = resolveWindowPlacement(state({ bounds }), [left, right], 1, windows)
    expect(result.bounds).toEqual({ ...bounds, height: 540 })
    expect(result.minimumSize.height).toBe(540)
    expect(resolveRecoveredWindowBounds(result.bounds, result.bounds, [left, right], 1, windows)).toBeNull()
  })

  it('keeps the full height when the main part of a spanning window fits and the Mac buttons are on the shorter screen', () => {
    const left = { id: 2, workArea: { x: -1366, y: 0, width: 1366, height: 728 } }
    const bounds = { x: -1060, y: 40, width: 2320, height: 900 }
    const controls = { ...mac, zoom: calculateUiZoom(bounds.width) }
    expect(resolveWindowPlacement(state({ bounds }), [left, primary], 1, controls).bounds).toEqual(bounds)
  })

  it.each([
    { bounds: { x: 8, y: 10, width: 1080, height: 710 }, width: 1093, height: 582 },
    { bounds: { x: 0, y: 0, width: 1280, height: 900 }, width: 1280, height: 672 },
  ])('fits the bottom of the conversation on a $width x $height cold start with visible buttons', ({ bounds, width, height }) => {
    const scaled = { id: 1, workArea: { x: 0, y: 0, width, height } }
    const controls = { ...windows, zoom: calculateUiZoom(bounds.width) }
    expect(resolveWindowPlacement(state({ bounds }), [scaled], 1, controls).bounds).toEqual({ ...bounds, y: 0, height })
  })

  it('uses the left controls on macOS and the right controls on Windows and Linux', () => {
    const left = { x: -550, y: 40, width: 1152, height: 640 }
    const right = { ...left, x: 800 }
    for (const controls of [windows, { ...windows, platform: 'linux' }, { ...windows, customWindowButtons: false }]) {
      expect(resolveRecoveredWindowBounds(left, left, [small], 3, controls)).toBeNull()
      expect(resolveRecoveredWindowBounds(right, right, [small], 3, controls)).toEqual({ ...right, x: 214 })
    }
    expect(resolveRecoveredWindowBounds(left, left, [small], 3, mac)).toEqual({ ...left, x: 0 })
    expect(resolveRecoveredWindowBounds(right, right, [small], 3, mac)).toBeNull()
  })

  it('fits the bottom on restart and only adjusts x for the clipped Windows close button', () => {
    const area = { id: 1, workArea: { x: -1093, y: 40, width: 1093, height: 582 } }
    const bounds = { x: -1059, y: 190, width: 1080, height: 570 }
    for (const platform of ['win32', 'linux', 'darwin']) {
      const controls = { ...windows, platform, zoom: calculateUiZoom(bounds.width) }
      const x = platform === 'win32' ? -1080 : bounds.x
      expect(resolveWindowPlacement(state({ bounds }), [area], 1, controls).bounds).toEqual({ ...bounds, x, y: 52 })
      const visible = { ...bounds, x: -1072 }
      expect(resolveWindowPlacement(state({ bounds: visible }), [area], 1, controls).bounds).toEqual({ ...visible, y: 52 })
    }
  })

  it('fits a window with controls on both sides of a seam on restart', () => {
    const left = { id: 2, workArea: { x: -1093, y: 0, width: 1093, height: 582 } }
    const right = { id: 1, workArea: { x: 0, y: 0, width: 1093, height: 582 } }
    const bounds = { x: -1010, y: 10, width: 1080, height: 710 }
    const controls = { ...windows, zoom: calculateUiZoom(bounds.width) }
    expect(resolveWindowPlacement(state({ bounds }), [left, right], 1, controls).bounds).toEqual({
      ...bounds, y: 0, height: 582,
    })
  })

  it('uses only the row carrying the controls, even when the window is wider than either display', () => {
    const top = { id: 1, workArea: { x: 0, y: 0, width: 1024, height: 565 } }
    const left = { id: 2, workArea: { ...top.workArea, x: -1024 } }
    const below = { id: 3, workArea: { ...top.workArea, y: 565 } }
    const bounds = { x: -1010, y: 0, width: 1080, height: 710 }
    const controls = { ...windows, zoom: calculateUiZoom(bounds.width) }
    for (const displays of [[left, top], [below, top, left]]) {
      expect(resolveWindowPlacement(state({ bounds }), displays, 1, controls).bounds).toEqual({ ...bounds, height: 565 })
    }
  })

  it('never shrinks the window into a thin overlap between staggered displays', () => {
    const left = { id: 2, workArea: { x: -1093, y: -550, width: 1093, height: 600 } }
    const right = { id: 1, workArea: { x: 0, y: 0, width: 1093, height: 600 } }
    const bounds = { x: -1010, y: 0, width: 1080, height: 710 }
    const controls = { ...windows, zoom: calculateUiZoom(bounds.width) }
    const placement = resolveWindowPlacement(state({ bounds }), [left, right], 1, controls)
    expect(placement.minimumSize.height).toBe(560)
    expect(placement.bounds).toEqual({ ...bounds, x: -1080, y: -550, height: 600 })
  })

  it('respects the taskbar, UI zoom and button insets without pulling a visible edge back', () => {
    const raised = { x: 120, y: -4, width: 1152, height: 640 }
    expect(resolveRecoveredWindowBounds(raised, raised, [small], 3, windows)).toEqual({ ...raised, y: 32 })
    expect(resolveRecoveredWindowBounds(raised, raised, [small], 3, { ...windows, zoom: 1.5 })).toEqual({ ...raised, y: 32 })
    const visible = { ...raised, y: 7 }
    expect(resolveRecoveredWindowBounds(visible, visible, [small], 3, windows)).toEqual({ ...visible, y: 32 })
    expect(resolveRecoveredWindowBounds(visible, visible, [small], 3, { ...windows, zoom: 1.5 })).toBeNull()
    const edge = { ...raised, x: 222, y: 40 }
    expect(resolveRecoveredWindowBounds(edge, edge, [small], 3, windows)).toBeNull()
    expect(resolveRecoveredWindowBounds(edge, edge, [small], 3, { ...windows, customWindowButtons: false })).toEqual({ ...edge, x: 214 })
    const macEdge = { ...edge, x: -15 }
    expect(resolveRecoveredWindowBounds(macEdge, macEdge, [small], 3, mac)).toBeNull()
  })

  it('preserves visible controls across a display seam and a cold restart, even if the body overflows', () => {
    const spanning = { x: -1900, y: 120, width: 1970, height: 1200 }
    const left = { ...secondary, workArea: { ...secondary.workArea, x: -1921 } }
    const displays = [left, primary]
    expect(resolveRecoveredWindowBounds(spanning, spanning, displays, 1, windows)).toBeNull()
    expect(resolveWindowPlacement(state({ bounds: spanning }), displays, 1, windows).bounds).toEqual(spanning)
    const gap = { ...left, workArea: { ...left.workArea, x: -1940 } }
    expect(resolveRecoveredWindowBounds(spanning, spanning, [gap, primary], 1, windows)).toEqual({
      x: -1940, y: -100, width: 1920, height: 1080,
    })
  })

  it('uses the remaining work area after unplugging a monitor and waits through an invalid display snapshot', () => {
    const vanished = { x: -1530, y: 0, width: 1220, height: 790 }
    expect(resolveRecoveredWindowBounds(vanished, vanished, [small], 3, windows)).toEqual({
      x: 73, y: 32, width: 1220, height: 696,
    })
    const invalid = { id: 4, workArea: { ...small.workArea, width: 0 } }
    expect(resolveRecoveredWindowBounds(vanished, vanished, [invalid], 4, windows)).toBeNull()
  })

  it('keeps the same controls usable through a 100% to 125% to 100% system scale round trip', () => {
    const full = { id: 1, workArea: { x: 0, y: 0, width: 1366, height: 728 } }
    const scaled = { id: 1, workArea: { x: 0, y: 0, width: 1093, height: 582 } }
    const before = { x: 202, y: 20, width: 1152, height: 640 }
    const controls = { ...windows, zoom: calculateUiZoom(before.width) }
    expect(resolveRecoveredWindowBounds(before, before, [full], 1, controls)).toBeNull()
    expect(resolveRecoveredWindowBounds(before, before, [scaled], 1, controls)).toEqual(scaled.workArea)
    expect(resolveRecoveredWindowBounds(scaled.workArea, scaled.workArea, [full], 1, controls)).toBeNull()
  })

  it('keeps accessible layouts and repairs hidden controls in one pass with random work areas and windows', () => {
    const rect = fc.record({
      x: fc.integer({ min: -3000, max: 3000 }), y: fc.integer({ min: -2000, max: 2000 }),
      width: fc.integer({ min: 320, max: 4096 }), height: fc.integer({ min: 240, max: 2160 }),
    })
    function contains(area: WindowBounds, box: WindowBounds) {
      return box.x >= area.x && box.y >= area.y &&
        box.x + box.width <= area.x + area.width && box.y + box.height <= area.y + area.height
    }
    fc.assert(fc.property(fc.array(rect, { minLength: 1, maxLength: 4 }), rect, fc.boolean(), (areas, bounds, isMac) => {
      const displays = areas.map((workArea, id) => ({ id, workArea }))
      const controls = isMac ? mac : windows
      const target = resolveRecoveredWindowBounds(bounds, bounds, displays, 0, controls)
      const corner = { x: isMac ? bounds.x : bounds.x + bounds.width - 144, y: bounds.y, width: 144, height: 60 }
      if (areas.some((area) => contains(area, corner))) expect(target).toBeNull()
      if (target) {
        expect(areas.some((area) => contains(area, target))).toBe(true)
        expect(target.width).toBeLessThanOrEqual(bounds.width)
        expect(target.height).toBeLessThanOrEqual(bounds.height)
        expect(resolveRecoveredWindowBounds(target, target, displays, 0, controls)).toBeNull()
      } else {
        // 三个按钮都要点得到。屏幕之间换算出的 1–2 DIP 缝隙在上面的跨屏用例里单测。
        const y = bounds.y + (isMac ? 22 : 42)
        for (const offset of isMac ? [26, 46, 66] : [39, 81, 123]) {
          const x = isMac ? bounds.x + offset : bounds.x + bounds.width - offset
          expect(areas.some((area) => x >= area.x - 2 && x <= area.x + area.width + 2
            && y >= area.y - 2 && y <= area.y + area.height + 2)).toBe(true)
        }
      }
    }), { numRuns: 1000 })
  })
})

describe('fitting a window that outgrew its display', () => {
  // 1080p 笔记本设 150%：工作区约 1280×672 DIP，任务栏在下面。
  const laptop: WindowDisplay = { id: 7, workArea: { x: 0, y: 0, width: 1280, height: 672 } }
  const mainMinimum = { width: 960, height: 560 }
  const canvasMinimum = { width: 960, height: 620 }

  it('shrinks a window the system moved off an unplugged monitor into the remaining work area', () => {
    const movedOver = { x: 40, y: 20, width: 1440, height: 900 }
    expect(resolveFittedWindowBounds(movedOver, mainMinimum, [laptop])).toEqual({ x: 0, y: 0, width: 1280, height: 672 })
  })

  it('trims only the height after the system scale went from 125 to 150 percent', () => {
    const rescaled = { x: 25, y: 0, width: 1229, height: 694 }
    expect(resolveFittedWindowBounds(rescaled, mainMinimum, [laptop])).toEqual({ x: 25, y: 0, width: 1229, height: 672 })
  })

  it('pulls the shrunk window fully inside the display it overlaps most', () => {
    const external: WindowDisplay = { id: 8, workArea: { x: 1280, y: 0, width: 1920, height: 1040 } }
    const tall = { x: 1700, y: 300, width: 1400, height: 1200 }
    expect(resolveFittedWindowBounds(tall, mainMinimum, [laptop, external])).toEqual({ x: 1700, y: 0, width: 1400, height: 1040 })
  })

  it('fits the canvas window the same way without going under its own minimum size', () => {
    const canvas = { x: 100, y: 50, width: 1360, height: 860 }
    expect(resolveFittedWindowBounds(canvas, canvasMinimum, [laptop])).toEqual({ x: 0, y: 0, width: 1280, height: 672 })
    const shortLaptop: WindowDisplay = { id: 9, workArea: { x: 0, y: 0, width: 1097, height: 569 } }
    expect(resolveFittedWindowBounds(canvas, canvasMinimum, [shortLaptop])).toEqual({ x: 0, y: 0, width: 1097, height: 620 })
  })

  it('keeps the title bar on screen when even the minimum size cannot fit', () => {
    const tiny: WindowDisplay = { id: 10, workArea: { x: -800, y: 30, width: 800, height: 500 } }
    expect(resolveFittedWindowBounds({ x: -900, y: 10, width: 1000, height: 600 }, mainMinimum, [tiny])).toEqual({
      x: -800, y: 30, width: 960, height: 560,
    })
  })

  it('leaves a window that already fits, even when the user parked it partly off screen', () => {
    expect(resolveFittedWindowBounds({ x: 0, y: 0, width: 1280, height: 672 }, mainMinimum, [laptop])).toBeNull()
    expect(resolveFittedWindowBounds({ x: 900, y: 400, width: 1000, height: 600 }, mainMinimum, [laptop])).toBeNull()
  })

  it('leaves a window the user stretched across two side-by-side monitors', () => {
    const left: WindowDisplay = { id: 11, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
    const right: WindowDisplay = { id: 12, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } }
    expect(resolveFittedWindowBounds({ x: 600, y: 100, width: 2600, height: 900 }, mainMinimum, [left, right])).toBeNull()
  })

  it('ignores a one-point seam between displays when checking a stretched window', () => {
    const left: WindowDisplay = { id: 13, workArea: { x: 0, y: 0, width: 1280, height: 672 } }
    const right: WindowDisplay = { id: 14, workArea: { x: 1281, y: 0, width: 1920, height: 1040 } }
    expect(resolveFittedWindowBounds({ x: 400, y: 0, width: 2000, height: 600 }, mainMinimum, [left, right])).toBeNull()
  })

  it('still fits a stretched window once part of it hangs outside every work area', () => {
    const left: WindowDisplay = { id: 15, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
    const right: WindowDisplay = { id: 16, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } }
    expect(resolveFittedWindowBounds({ x: 600, y: 100, width: 2600, height: 1000 }, mainMinimum, [left, right])).toEqual({
      x: 0, y: 40, width: 1920, height: 1000,
    })
  })

  it('leaves windows on no display to the off-screen recovery', () => {
    expect(resolveFittedWindowBounds({ x: 3000, y: 0, width: 1440, height: 900 }, mainMinimum, [laptop])).toBeNull()
    expect(resolveFittedWindowBounds({ x: 0, y: 0, width: 1440, height: 900 }, mainMinimum, [])).toBeNull()
  })
})

describe('window settings validation', () => {
  it.each([
    null,
    [],
    { bounds: { x: 0, y: 0, width: 1200, height: 800 } },
    state({ maximized: 'true' as unknown as boolean }),
    state({ bounds: { x: Number.NaN, y: 0, width: 1200, height: 800 } }),
    state({ bounds: { x: 0, y: Number.POSITIVE_INFINITY, width: 1200, height: 800 } }),
    state({ bounds: { x: 0, y: 0, width: -1, height: 800 } }),
    state({ bounds: { x: 0, y: 0, width: 1e9, height: 800 } }),
    state({ bounds: { x: 0.5, y: 0, width: 1200, height: 800 } }),
  ])('rejects an invalid saved window record: %j', (value) => {
    expect(parseWindowState(value)).toBeUndefined()
  })

  it('copies the validated bounds rather than exposing mutable input state', () => {
    const saved = state()
    const parsed = parseWindowState(saved)!
    parsed.bounds.x = 900
    expect(saved.bounds.x).toBe(130)
  })
})

describe('automatic DIP zoom', () => {
  it.each([
    [960, 'auto', 0.9],
    [1152, 'auto', 0.9],
    [1280, 'auto', 1],
    [1600, 'auto', 1.25],
    [1920, 'auto', 1.25],
    [1280, '90', 0.9],
    [1280, '110', 1.1],
    [1440, '100', 1.125],
    [960, '90', 0.85],
    [1152, '90', 0.85],
    [1366, '110', 1.1739],
    [1536, '110', 1.32],
    [1600, '110', 1.375],
    [1920, '110', 1.375],
  ] as const)('calculates the whole WebContents width %i DIP with %s preference', (width, preference, expected) => {
    expect(calculateUiZoom(width, preference)).toBe(expected)
  })

  it('keeps 100 percent relative to automatic zoom, without a second DPI multiplier', () => {
    expect(calculateUiZoom(1440, '100')).toBe(calculateUiZoom(1440, 'auto'))
    expect(calculateUiZoom(1440, '100')).not.toBe(1)
  })

  // D79: the 110% step used to share the 1.25 ceiling with the automatic
  // factor, so a maximized 1080p desktop (1600 DIP and up) got the same zoom
  // for 自动, 100% and 110%.
  it('makes 110 percent larger than automatic and 90 percent smaller at every width', () => {
    for (let width = 320; width <= 3840; width += 16) {
      expect(calculateUiZoom(width, '110')).toBeGreaterThan(calculateUiZoom(width, 'auto'))
      expect(calculateUiZoom(width, '90')).toBeLessThan(calculateUiZoom(width, 'auto'))
    }
    expect(calculateUiZoom(1920, '110')).toBeGreaterThan(calculateUiZoom(1920, '100'))
  })

  it('leaves the automatic zoom where it was before the 110 percent ceiling moved', () => {
    for (let width = 320; width <= 3840; width += 16) {
      const before = Math.round(Math.min(1.25, Math.max(0.9, width / 1280)) * 10_000) / 10_000
      expect(calculateUiZoom(width, 'auto')).toBe(before)
      expect(calculateUiZoom(width, '100')).toBe(before)
    }
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('uses a readable fallback while content width is invalid: %s', (width) => {
    expect(calculateUiZoom(width, '90')).toBe(1)
  })
})

describe('following the Windows text size (D81)', () => {
  it('turns on large text when the system text size was raised and nobody chose a text size yet', () => {
    expect(shouldFollowSystemTextSize({}, 150)).toBe(true)
    expect(shouldFollowSystemTextSize({}, 105)).toBe(true)
    expect(shouldFollowSystemTextSize({ largeText: false, uiScale: 'auto' }, 225)).toBe(true)
  })

  it('does nothing when the system text size is unchanged or unreadable', () => {
    expect(shouldFollowSystemTextSize({}, 100)).toBe(false)
    expect(shouldFollowSystemTextSize({}, null)).toBe(false)
  })

  it('leaves a user who already chose large text or a pinned zoom alone', () => {
    expect(shouldFollowSystemTextSize({ largeText: true }, 150)).toBe(false)
    expect(shouldFollowSystemTextSize({ uiScale: '90' }, 150)).toBe(false)
    expect(shouldFollowSystemTextSize({ uiScale: '100' }, 150)).toBe(false)
    expect(shouldFollowSystemTextSize({ uiScale: '110' }, 150)).toBe(false)
  })

  // Once it was turned on for them, or they switched it off themselves, the
  // record stays and a later launch must not switch it back on.
  it('never turns large text on again once a text size was chosen', () => {
    expect(shouldFollowSystemTextSize({ textSizeChosen: true }, 150)).toBe(false)
    expect(shouldFollowSystemTextSize({ textSizeChosen: true, largeText: false }, 225)).toBe(false)
  })

  it('keeps following both directions after a reset without rewriting unchanged or unreadable sizes', () => {
    const reset = { followSystemTextSize: true }
    const raised = { ...reset, largeText: true }
    expect(resolveSystemTextSizeUpdate(reset, 150)).toEqual(raised)
    expect(resolveSystemTextSizeUpdate(raised, 100)).toEqual({ ...reset, largeText: false })
    expect(resolveSystemTextSizeUpdate(raised, 125)).toBeNull()
    expect(resolveSystemTextSizeUpdate(reset, 100)).toBeNull()
    expect(resolveSystemTextSizeUpdate(raised, null)).toBeNull()
    expect(resolveSystemTextSizeUpdate({ ...reset, textSizeChosen: true }, 125)).toBeNull()
    expect(resolveSystemTextSizeUpdate({ ...raised, uiScale: '100' }, 100)).toBeNull()
  })

  it('preserves the one-time default and never turns off large text in older settings', () => {
    expect(resolveSystemTextSizeUpdate({}, 150)).toEqual({ largeText: true })
    expect(resolveSystemTextSizeUpdate({ largeText: true }, 100)).toBeNull()
    expect(resolveSystemTextSizeUpdate({ textSizeChosen: true }, 150)).toBeNull()
  })
})

// 「恢复默认」回到这台电脑装好时的样子（X-2）：调大了的装好时大字开着，没调大、读不到、还没读回来的关着。
describe('the large text a fresh install gets', () => {
  it('is on where the Windows text size was raised', () => {
    expect(shouldDefaultToLargeText(150)).toBe(true)
    expect(shouldDefaultToLargeText(105)).toBe(true)
  })

  it('is off where the text size is unchanged, unreadable or not read yet', () => {
    expect(shouldDefaultToLargeText(100)).toBe(false)
    expect(shouldDefaultToLargeText(null)).toBe(false)
    expect(shouldDefaultToLargeText(undefined)).toBe(false)
  })
})

describe('close preference decisions', () => {
  it('never hides into an unavailable tray', () => {
    expect(resolveCloseAction('tray', false)).toBe('keep-visible')
    expect(resolveCloseAction('tray', true)).toBe('hide')
  })

  it('requires a prompt by default and preserves an explicit quit request', () => {
    expect(resolveCloseAction(undefined, false)).toBe('prompt')
    expect(resolveCloseAction('ask', true)).toBe('prompt')
    expect(resolveCloseAction('quit', false)).toBe('quit')
  })
})
