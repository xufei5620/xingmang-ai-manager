import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DramaParseTables } from '../library/drama-model'

const runtime = vi.hoisted(() => ({
  cursor: 0,
  slots: [] as unknown[],
  effects: [] as Array<() => void>,
}))

vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useRef(initial: unknown) {
    const index = runtime.cursor++
    runtime.slots[index] ??= { current: initial }
    return runtime.slots[index]
  },
  useMemo<T>(factory: () => T) {
    const index = runtime.cursor++
    if (!(index in runtime.slots)) runtime.slots[index] = factory()
    return runtime.slots[index] as T
  },
  useState(initial: unknown) {
    const index = runtime.cursor++
    if (!(index in runtime.slots)) runtime.slots[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [runtime.slots[index], (value: unknown) => {
      runtime.slots[index] = typeof value === 'function' ? (value as (prev: unknown) => unknown)(runtime.slots[index]) : value
    }]
  },
  useEffect(effect: () => void | (() => void), dependencies?: readonly unknown[]) {
    const index = runtime.cursor++
    const previous = runtime.slots[index] as { dependencies?: readonly unknown[]; cleanup?: () => void } | undefined
    if (previous && dependencies && previous.dependencies && dependencies.length === previous.dependencies.length && dependencies.every((value, idx) => Object.is(value, previous.dependencies![idx]))) return
    runtime.effects.push(() => {
      previous?.cleanup?.()
      const cleanup = effect()
      runtime.slots[index] = { dependencies, ...(typeof cleanup === 'function' ? { cleanup } : {}) }
    })
  },
}))

import { DramaParseConfirm } from './DramaParseConfirm'

interface ElementShape {
  type: unknown
  props: Record<string, unknown>
}

function elements(value: unknown, type: unknown): ElementShape[] {
  if (Array.isArray(value)) return value.flatMap((entry) => elements(entry, type))
  if (!value || typeof value !== 'object' || !('props' in value)) return []
  const entry = value as ElementShape
  return [...(entry.type === type ? [entry] : []), ...elements(entry.props.children, type)]
}

const sampleTables: DramaParseTables = {
  characters: [{ elementId: 'C1', name: '林晚', appearance: '黑发' }],
  scenes: [{ elementId: 'S1', name: '旧阁楼', environment: '昏暗木屋' }],
  props: [{ elementId: 'P1', name: '铜钥匙', morphology: '古旧铜制' }],
  shots: [{ shotId: 'SH01', framing: '中景', action: '推门', characterIds: ['C1'], sceneId: 'S1', propIds: ['P1'] }],
}

beforeEach(() => {
  runtime.cursor = 0
  runtime.slots = []
  runtime.effects = []
})

afterEach(() => {
  for (const slot of runtime.slots) {
    if (slot && typeof slot === 'object' && 'cleanup' in slot) {
      (slot as { cleanup(): void }).cleanup()
    }
  }
  vi.unstubAllGlobals()
})

describe('DramaParseConfirm Escape handling', () => {
  it('closes cleanly on Escape from the dialog or window while ignoring IME composing and defaultPrevented', () => {
    const listeners = new Map<string, (event: KeyboardEvent) => void>()
    vi.stubGlobal('window', {
      addEventListener: (kind: string, handler: (event: KeyboardEvent) => void) => listeners.set(kind, handler),
      removeEventListener: (kind: string) => listeners.delete(kind),
    })

    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    runtime.cursor = 0
    const tree = DramaParseConfirm({ tables: sampleTables, onCancel, onConfirm })
    runtime.effects.splice(0).forEach((effect) => effect())

    const dialog = elements(tree, 'section').find((entry) => entry.props.role === 'dialog')!
    expect(dialog).toBeDefined()
    const onDialogKeyDown = dialog.props.onKeyDown as (event: unknown) => void

    // Non-Escape key does nothing.
    const enterPrevent = vi.fn()
    onDialogKeyDown({ key: 'Enter', defaultPrevented: false, nativeEvent: { isComposing: false }, preventDefault: enterPrevent, stopPropagation: vi.fn() })
    expect(onCancel).not.toHaveBeenCalled()
    expect(enterPrevent).not.toHaveBeenCalled()

    // IME composition Escape does nothing.
    onDialogKeyDown({ key: 'Escape', defaultPrevented: false, nativeEvent: { isComposing: true }, preventDefault: vi.fn(), stopPropagation: vi.fn() })
    expect(onCancel).not.toHaveBeenCalled()

    // Dialog Escape closes cleanly.
    const prevent = vi.fn()
    const stop = vi.fn()
    onDialogKeyDown({ key: 'Escape', defaultPrevented: false, nativeEvent: { isComposing: false }, preventDefault: prevent, stopPropagation: stop })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(prevent).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalledOnce()

    // Window Escape also closes cleanly when focus is outside inputs/dialog.
    const windowKeyDown = listeners.get('keydown')
    expect(windowKeyDown).toBeTypeOf('function')
    windowKeyDown!({ key: 'Escape', defaultPrevented: true, isComposing: false, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent)
    expect(onCancel).toHaveBeenCalledTimes(1)

    const winPrevent = vi.fn()
    const winStop = vi.fn()
    windowKeyDown!({ key: 'Escape', defaultPrevented: false, isComposing: false, preventDefault: winPrevent, stopPropagation: winStop } as unknown as KeyboardEvent)
    expect(onCancel).toHaveBeenCalledTimes(2)
    expect(winPrevent).toHaveBeenCalledOnce()
    expect(winStop).toHaveBeenCalledOnce()
  })
})
