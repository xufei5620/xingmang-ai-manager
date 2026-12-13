import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiAssetsChangedEvent } from '../../../../electron/ipc-contract'
import { LIBRARY_ASSET_CHANGE_DEBOUNCE_MS, subscribeLibraryAssetChanges } from './useCreateLibrary'

function createEventBridge() {
  const listeners = new Set<(event: AiAssetsChangedEvent) => void>()
  const unsubscribeBridge = vi.fn((cb: (event: AiAssetsChangedEvent) => void) => {
    listeners.delete(cb)
  })
  return {
    bridge: {
      onAiAssetsChanged: (cb: (event: AiAssetsChangedEvent) => void) => {
        listeners.add(cb)
        return () => unsubscribeBridge(cb)
      },
    },
    emit(event: AiAssetsChangedEvent) {
      for (const cb of [...listeners]) cb(event)
    },
    unsubscribeBridge,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('subscribeLibraryAssetChanges', () => {
  it('falls back gracefully when the bridge does not expose onAiAssetsChanged', () => {
    const onRefresh = vi.fn()
    const unsubscribe = subscribeLibraryAssetChanges({}, onRefresh)
    expect(() => unsubscribe()).not.toThrow()
    expect(onRefresh).not.toHaveBeenCalled()
  })

  it('debounces rapid image/video/all asset change events into a single silent refresh', () => {
    vi.useFakeTimers()
    const { bridge, emit, unsubscribeBridge } = createEventBridge()
    const onRefresh = vi.fn()

    const stop = subscribeLibraryAssetChanges(bridge, onRefresh)

    emit({ mediaType: 'image', reason: 'created' })
    vi.advanceTimersByTime(LIBRARY_ASSET_CHANGE_DEBOUNCE_MS - 20)
    emit({ mediaType: 'video', reason: 'imported' })
    vi.advanceTimersByTime(LIBRARY_ASSET_CHANGE_DEBOUNCE_MS - 20)
    emit({ mediaType: 'all', reason: 'deleted' })
    expect(onRefresh).not.toHaveBeenCalled()

    vi.advanceTimersByTime(LIBRARY_ASSET_CHANGE_DEBOUNCE_MS)
    expect(onRefresh).toHaveBeenCalledTimes(1)

    stop()
    expect(unsubscribeBridge).toHaveBeenCalledTimes(1)
  })

  it('ignores audio-only change events because the works library only lists images and videos', () => {
    vi.useFakeTimers()
    const { bridge, emit } = createEventBridge()
    const onRefresh = vi.fn()

    const stop = subscribeLibraryAssetChanges(bridge, onRefresh)

    emit({ mediaType: 'audio', reason: 'imported' })
    emit({ mediaType: 'audio', reason: 'deleted' })
    vi.advanceTimersByTime(LIBRARY_ASSET_CHANGE_DEBOUNCE_MS * 3)
    expect(onRefresh).not.toHaveBeenCalled()

    stop()
  })

  it('cancels pending debounced refreshes immediately on unsubscribe', () => {
    vi.useFakeTimers()
    const { bridge, emit } = createEventBridge()
    const onRefresh = vi.fn()

    const stop = subscribeLibraryAssetChanges(bridge, onRefresh)

    emit({ mediaType: 'image', reason: 'updated' })
    vi.advanceTimersByTime(LIBRARY_ASSET_CHANGE_DEBOUNCE_MS / 2)
    stop()
    vi.advanceTimersByTime(LIBRARY_ASSET_CHANGE_DEBOUNCE_MS * 2)
    expect(onRefresh).not.toHaveBeenCalled()
  })
})
