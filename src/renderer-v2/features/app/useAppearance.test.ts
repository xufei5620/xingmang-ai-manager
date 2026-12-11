import { describe, expect, it } from 'vitest'
import {
  MOTION_FEEL_CHANGE_EVENT,
  MOTION_FEEL_STORAGE_KEY,
  bindMotionFeel,
  bindReducedTransparency,
  lockThemeTransition,
  readStoredMotionFeel,
  resolveMotionFeel,
} from './useAppearance'

function fakeDocument() {
  const dataset: Record<string, string | undefined> = {}
  return { documentElement: { dataset } as unknown as HTMLElement }
}

describe('useAppearance helpers', () => {
  it('defaults motion feel to apple and preserves valid presets', () => {
    expect(resolveMotionFeel(undefined)).toBe('apple')
    expect(resolveMotionFeel('')).toBe('apple')
    expect(resolveMotionFeel('unknown')).toBe('apple')
    expect(resolveMotionFeel('apple')).toBe('apple')
    expect(resolveMotionFeel('spring')).toBe('spring')
    expect(resolveMotionFeel('crisp')).toBe('crisp')
  })

  it('freezes transitions during theme switches for two animation frames and avoids stale unlocks', () => {
    const doc = fakeDocument()
    const frames = new Map<number, FrameRequestCallback>()
    let nextId = 1
    const win = {
      requestAnimationFrame(callback: FrameRequestCallback) {
        const id = nextId++
        frames.set(id, callback)
        return id
      },
      cancelAnimationFrame(handle: number) {
        frames.delete(handle)
      },
    }

    const first = lockThemeTransition(doc, win)
    expect(doc.documentElement.dataset.themeSwitching).toBe('true')
    expect(frames.size).toBe(1)

    // 第一帧跑完后，仍保持锁定直到第二帧结束。
    const [firstFrameId, firstFrameCb] = [...frames.entries()][0]
    frames.delete(firstFrameId)
    firstFrameCb(16)
    expect(doc.documentElement.dataset.themeSwitching).toBe('true')
    expect(frames.size).toBe(1)

    // 连续切换主题：取消前一次解锁计时但保持锁定，启动新的两帧窗口。
    first.cancel(false)
    expect(doc.documentElement.dataset.themeSwitching).toBe('true')
    expect(frames.size).toBe(0)

    const second = lockThemeTransition(doc, win)
    expect(doc.documentElement.dataset.themeSwitching).toBe('true')

    const runNextFrame = () => {
      const [id, cb] = [...frames.entries()][0]
      frames.delete(id)
      cb(32)
    }
    runNextFrame()
    expect(doc.documentElement.dataset.themeSwitching).toBe('true')
    runNextFrame()
    expect(doc.documentElement.dataset.themeSwitching).toBeUndefined()
    second.cancel(true)
  })

  it('releases the theme switch lock immediately on unmount cancel or without window', () => {
    const doc = fakeDocument()
    const lock = lockThemeTransition(doc, undefined)
    expect(doc.documentElement.dataset.themeSwitching).toBeUndefined()
    lock.cancel(true)

    const frames = new Map<number, FrameRequestCallback>()
    const win = {
      requestAnimationFrame(callback: FrameRequestCallback) {
        frames.set(1, callback)
        return 1
      },
      cancelAnimationFrame(handle: number) {
        frames.delete(handle)
      },
    }
    const active = lockThemeTransition(doc, win)
    expect(doc.documentElement.dataset.themeSwitching).toBe('true')
    active.cancel(true)
    expect(doc.documentElement.dataset.themeSwitching).toBeUndefined()
    expect(frames.size).toBe(0)
  })

  it('syncs prefers-reduced-transparency to data-reduce-transparency and cleans up listener', () => {
    const doc = fakeDocument()
    let matches = false
    const listeners = new Set<() => void>()
    const win = {
      matchMedia(query: string) {
        expect(query).toBe('(prefers-reduced-transparency: reduce)')
        return {
          get matches() { return matches },
          addEventListener(_type: string, listener: () => void) { listeners.add(listener) },
          removeEventListener(_type: string, listener: () => void) { listeners.delete(listener) },
        } as unknown as MediaQueryList
      },
    }

    const stop = bindReducedTransparency(doc, win)
    expect(doc.documentElement.dataset.reduceTransparency).toBeUndefined()

    matches = true
    for (const listener of listeners) listener()
    expect(doc.documentElement.dataset.reduceTransparency).toBe('true')

    matches = false
    for (const listener of listeners) listener()
    expect(doc.documentElement.dataset.reduceTransparency).toBeUndefined()

    stop()
    expect(listeners.size).toBe(0)
  })

  it('is a safe no-op when matchMedia is unavailable (SSR)', () => {
    const doc = fakeDocument()
    const stop = bindReducedTransparency(doc, undefined)
    expect(doc.documentElement.dataset.reduceTransparency).toBeUndefined()
    expect(() => stop()).not.toThrow()
  })

  it('persists and syncs motion feel from localStorage and custom events safely', () => {
    const doc = fakeDocument()
    const map = new Map<string, string>([[MOTION_FEEL_STORAGE_KEY, 'spring']])
    const storage = { getItem: (key: string) => map.get(key) ?? null }
    const listeners = new Map<string, Set<EventListener>>()
    const win = {
      localStorage: storage,
      addEventListener(type: string, listener: EventListener) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(listener)
      },
      removeEventListener(type: string, listener: EventListener) {
        listeners.get(type)?.delete(listener)
      },
    }

    expect(readStoredMotionFeel(storage)).toBe('spring')
    expect(readStoredMotionFeel({ getItem: () => { throw new Error('denied') } })).toBe('apple')

    const stop = bindMotionFeel(doc, win)
    expect(doc.documentElement.dataset.motionFeel).toBe('spring')

    for (const fn of listeners.get(MOTION_FEEL_CHANGE_EVENT) ?? []) {
      fn({ detail: 'crisp' } as unknown as Event)
    }
    expect(doc.documentElement.dataset.motionFeel).toBe('crisp')

    for (const fn of listeners.get('storage') ?? []) {
      fn({ key: MOTION_FEEL_STORAGE_KEY, newValue: 'apple' } as unknown as Event)
    }
    expect(doc.documentElement.dataset.motionFeel).toBe('apple')

    for (const fn of listeners.get(MOTION_FEEL_CHANGE_EVENT) ?? []) {
      fn({ detail: 'invalid-feel' } as unknown as Event)
    }
    expect(doc.documentElement.dataset.motionFeel).toBe('apple')

    stop()
    expect(listeners.get(MOTION_FEEL_CHANGE_EVENT)?.size ?? 0).toBe(0)
    expect(listeners.get('storage')?.size ?? 0).toBe(0)

    const ssrDoc = fakeDocument()
    expect(() => bindMotionFeel(ssrDoc, undefined)()).not.toThrow()
    expect(ssrDoc.documentElement.dataset.motionFeel).toBe('apple')
  })
})
