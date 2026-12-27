import { describe, expect, it, vi } from 'vitest'
import { holdEscapeKey, type ShortcutRegistry } from './escape-key'

function createRegistry(change: { readonly register?: () => boolean, readonly isRegistered?: () => boolean } = {}) {
  let callback: (() => void) | null = null
  const registry = {
    register: vi.fn((_key: string, press: () => void) => {
      if (change.register) return change.register()
      callback = press
      return true
    }),
    unregister: vi.fn((_key: string) => { callback = null }),
    isRegistered: vi.fn(change.isRegistered ?? (() => callback !== null)),
  } satisfies ShortcutRegistry
  return { registry, press: () => callback?.(), last: () => callback }
}

describe('holding Escape', () => {
  it('takes only Escape, reports each press, and gives it back once', () => {
    const f = createRegistry()
    const onPress = vi.fn()
    const release = holdEscapeKey(f.registry, onPress)
    expect(f.registry.register.mock.calls.map(([key]) => key)).toEqual(['Escape'])
    f.press()
    expect(onPress).toHaveBeenCalledTimes(1)
    const late = f.last()
    release?.()
    release?.()
    expect(f.registry.unregister.mock.calls).toEqual([['Escape']])
    // A press that was already on its way when the key was given back.
    late?.()
    expect(onPress).toHaveBeenCalledTimes(1)
  })

  it('says so when the key is not to be had, and leaves the other holder alone', () => {
    const refusals: ReadonlyArray<Parameters<typeof createRegistry>[0]> = [
      { register: () => false }, { register: () => { throw new Error('not ready') } }, { isRegistered: () => true },
    ]
    for (const refusal of refusals) {
      const f = createRegistry(refusal)
      expect(holdEscapeKey(f.registry, vi.fn())).toBeNull()
      expect(f.registry.unregister).not.toHaveBeenCalled()
    }
    const f = createRegistry()
    const first = vi.fn()
    holdEscapeKey(f.registry, first)
    expect(holdEscapeKey(f.registry, vi.fn())).toBeNull()
    f.press()
    expect(first).toHaveBeenCalledTimes(1)
  })
})
