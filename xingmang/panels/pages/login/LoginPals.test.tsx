import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LoginPalMood } from './types'

interface HookRuntime {
  active: boolean
  refIndex: number
  refs: { current: unknown }[]
  effectCleanups: Array<() => void>
}

const runtime = vi.hoisted<HookRuntime>(() => ({
  active: false,
  refIndex: 0,
  refs: [],
  effectCleanups: [],
}))

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useRef<T>(initial: T) {
      if (!runtime.active) return actual.useRef(initial)
      const index = runtime.refIndex++
      if (!(index in runtime.refs)) runtime.refs[index] = { current: initial }
      return runtime.refs[index] as { current: T }
    },
    useLayoutEffect(effect: () => void | (() => void)) {
      if (!runtime.active) return actual.useLayoutEffect(effect)
      const cleanup = effect()
      if (typeof cleanup === 'function') runtime.effectCleanups.push(cleanup)
    },
    useEffect(effect: () => void | (() => void)) {
      if (!runtime.active) return actual.useEffect(effect)
      const cleanup = effect()
      if (typeof cleanup === 'function') runtime.effectCleanups.push(cleanup)
    },
  }
})

const { LoginPals, computePalAim, palSpecs, readReducedMotion } = await import('./LoginPals')

function installMockDom(options: { readonly reducedByMedia?: boolean; readonly reducedAttr?: string }) {
  const originalWindow = globalThis.window
  const originalDocument = globalThis.document
  const originalHTMLElement = globalThis.HTMLElement
  const originalHTMLInputElement = globalThis.HTMLInputElement
  const originalMutationObserver = globalThis.MutationObserver

  let reducedByMedia = Boolean(options.reducedByMedia)
  let reducedAttr = options.reducedAttr ?? ''
  let nextRafId = 1
  const rafCalls: number[] = []
  const canceledRafs: number[] = []
  const windowListeners = new Map<string, Set<(event: unknown) => void>>()
  const mediaListeners = new Set<() => void>()
  let mutationCallback: (() => void) | undefined

  class FakeHTMLElement {
    tagName = 'INPUT'
    dataset: Record<string, string> = {}
    type = 'password'
    value = ''
  }

  class FakeHTMLInputElement extends FakeHTMLElement {}

  class FakeMutationObserver {
    constructor(callback: () => void) {
      mutationCallback = callback
    }
    observe() {}
    disconnect() {}
  }

  const fakeWindow = {
    matchMedia(query: string) {
      return {
        media: query,
        get matches() {
          return reducedByMedia
        },
        addEventListener(_type: string, listener: () => void) {
          mediaListeners.add(listener)
        },
        removeEventListener(_type: string, listener: () => void) {
          mediaListeners.delete(listener)
        },
      }
    },
    requestAnimationFrame() {
      const id = nextRafId++
      rafCalls.push(id)
      return id
    },
    cancelAnimationFrame(id: number) {
      canceledRafs.push(id)
    },
    addEventListener(type: string, listener: (event: unknown) => void) {
      const set = windowListeners.get(type) ?? new Set()
      set.add(listener)
      windowListeners.set(type, set)
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      windowListeners.get(type)?.delete(listener)
    },
  }

  const matchesSelector = (selector: string) => Boolean(reducedAttr && selector.includes(reducedAttr))

  const fakeInput = new FakeHTMLInputElement()
  fakeInput.dataset.loginField = 'pwd'

  const fakeDocument = {
    activeElement: fakeInput as unknown as Element,
    documentElement: { matches: matchesSelector } as unknown as HTMLElement,
    body: { matches: () => false } as unknown as HTMLElement,
  }

  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true })
  Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true })
  Object.defineProperty(globalThis, 'HTMLElement', { value: FakeHTMLElement, configurable: true })
  Object.defineProperty(globalThis, 'HTMLInputElement', { value: FakeHTMLInputElement, configurable: true })
  Object.defineProperty(globalThis, 'MutationObserver', { value: FakeMutationObserver, configurable: true })

  return {
    fakeInput: fakeInput as unknown as HTMLElement,
    rafCalls,
    canceledRafs,
    setMediaReduced(next: boolean) {
      reducedByMedia = next
      for (const listener of mediaListeners) listener()
    },
    setAttributeReduced(attr: string) {
      reducedAttr = attr
      mutationCallback?.()
    },
    dispatchPointerMove(clientX: number, clientY: number) {
      for (const listener of windowListeners.get('pointermove') ?? []) {
        listener({ clientX, clientY })
      }
    },
    restore() {
      Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true })
      Object.defineProperty(globalThis, 'document', { value: originalDocument, configurable: true })
      Object.defineProperty(globalThis, 'HTMLElement', { value: originalHTMLElement, configurable: true })
      Object.defineProperty(globalThis, 'HTMLInputElement', { value: originalHTMLInputElement, configurable: true })
      Object.defineProperty(globalThis, 'MutationObserver', { value: originalMutationObserver, configurable: true })
    },
  }
}

afterEach(() => {
  runtime.active = false
  for (const cleanup of runtime.effectCleanups) cleanup()
  runtime.effectCleanups = []
  runtime.refs = []
  runtime.refIndex = 0
})

describe('LoginPals reduced motion', () => {
  it('suppresses periodic password peeking for bird index 1 when reduced motion is enabled', () => {
    const dom = installMockDom({ reducedByMedia: true })
    try {
      const formElement = { contains: () => true } as unknown as HTMLElement
      const mood: LoginPalMood = 'free'
      expect(readReducedMotion()).toBe(true)

      const fullMotionAim = computePalAim(palSpecs[1], 1, 3500, { x: 1100, y: 430 }, mood, { x: 960, y: 430 }, formElement, false)
      expect(fullMotionAim.shut).toBe(false)

      const reducedAim = computePalAim(palSpecs[1], 1, 3500, { x: 1100, y: 430 }, mood, { x: 960, y: 430 }, formElement, true)
      expect(reducedAim.shut).toBe(true)
    } finally {
      dom.restore()
    }
  })

  it('skips scheduling idle requestAnimationFrame loop under reduced motion and cancels active rAF when toggled on', () => {
    const domReduced = installMockDom({ reducedAttr: 'data-reduced-motion' })
    try {
      expect(readReducedMotion()).toBe(true)
      runtime.active = true
      const formRef = createRef<HTMLFormElement>()
      LoginPals({ dark: false, mood: 'free', moodTrigger: 0, formRef, activeField: 'pwd' })
      domReduced.dispatchPointerMove(500, 400)
      expect(domReduced.rafCalls).toHaveLength(0)
    } finally {
      for (const cleanup of runtime.effectCleanups) cleanup()
      runtime.effectCleanups = []
      runtime.refs = []
      runtime.refIndex = 0
      runtime.active = false
      domReduced.restore()
    }

    const domNormal = installMockDom({ reducedByMedia: false })
    try {
      runtime.active = true
      const formRef = createRef<HTMLFormElement>()
      LoginPals({ dark: false, mood: 'free', moodTrigger: 0, formRef, activeField: 'u' })
      expect(domNormal.rafCalls.length).toBeGreaterThanOrEqual(1)
      domNormal.setMediaReduced(true)
      expect(domNormal.canceledRafs).toEqual([domNormal.rafCalls[0]])
    } finally {
      for (const cleanup of runtime.effectCleanups) cleanup()
      runtime.effectCleanups = []
      runtime.refs = []
      runtime.refIndex = 0
      runtime.active = false
      domNormal.restore()
    }
  })
})
