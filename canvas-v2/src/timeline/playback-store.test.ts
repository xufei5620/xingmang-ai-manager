import { describe, expect, it, vi } from 'vitest'
import {
  LOW_END_THUMBNAIL_LRU_LIMIT,
  STANDARD_THUMBNAIL_LRU_LIMIT,
  createPlaybackStore,
  createThumbnailLruCache,
  detectLowEndDevice,
  formatPlayheadTransform,
  formatTimecode,
  type ThumbnailBitmapLike,
} from './playback-store'

function mockBitmap(id: string): ThumbnailBitmapLike & { close: ReturnType<typeof vi.fn<() => void>>; id: string } {
  return { id, width: 160, height: 90, close: vi.fn<() => void>() }
}

describe('createPlaybackStore (isolated 60fps playback + L1 thumbnail LRU)', () => {
  it('isolates 60fps time notifications from low-frequency React control state notifications', () => {
    const store = createPlaybackStore({ durationSeconds: 20, lowEndMode: false })
    const timeUpdates: number[] = []
    const stateListener = vi.fn()
    store.subscribeTime((seconds) => timeUpdates.push(seconds))
    store.subscribeState(stateListener)

    store.play()
    expect(stateListener).toHaveBeenCalledTimes(1)

    // 60 ticks update time listeners without firing state listeners once.
    for (let frame = 0; frame < 60; frame += 1) {
      store.tick(1 / 60)
    }
    expect(timeUpdates).toHaveLength(60)
    expect(stateListener).toHaveBeenCalledTimes(1)
    expect(store.getTime()).toBeCloseTo(1, 2)
    expect(formatPlayheadTransform(store.getTime(), 50)).toBe('translate3d(50px, 0, 0)')
    expect(formatTimecode(65.5, 24)).toBe('01:05.12')
  })

  it('supports J/K/L shuttle speeds, reverse playback, looping, and end-of-timeline auto-pause', () => {
    const store = createPlaybackStore({ durationSeconds: 10, lowEndMode: false })

    // L forward shuttle: 1x -> 1.5x -> 2x -> 4x
    expect(store.shuttleForward()).toBe(1)
    expect(store.shuttleForward()).toBe(1.5)
    expect(store.shuttleForward()).toBe(2)
    expect(store.shuttleForward()).toBe(4)
    expect(store.getState().playing).toBe(true)

    store.tick(1)
    expect(store.getTime()).toBe(4)

    // K stops and resets rate to 1x.
    store.shuttlePause()
    expect(store.getState()).toMatchObject({ playing: false, rate: 1 })

    // J reverse shuttle: -1x -> -2x -> -4x
    expect(store.shuttleReverse()).toBe(-1)
    expect(store.shuttleReverse()).toBe(-2)
    store.tick(1)
    expect(store.getTime()).toBe(2)

    // Reaching 0 in reverse without loop pauses at 0.
    store.tick(5)
    expect(store.getTime()).toBe(0)
    expect(store.getState().playing).toBe(false)

    // With loop enabled, reaching the end wraps seamlessly.
    store.setLoop(true)
    store.setRate(1)
    store.seek(9)
    store.play()
    store.tick(2.5)
    expect(store.getTime()).toBe(1.5)
    expect(store.getState().playing).toBe(true)
  })

  it('detects [data-low-end="true"], lowers LRU limit to 80, and always calls bitmap.close() on eviction/clear', () => {
    expect(detectLowEndDevice({
      rootElement: { getAttribute: (name) => (name === 'data-low-end' ? 'true' : null) },
      hardwareConcurrency: 16,
      deviceMemory: 32,
    })).toBe(true)
    expect(detectLowEndDevice({
      rootElement: { getAttribute: () => null },
      hardwareConcurrency: 12,
      deviceMemory: 16,
    })).toBe(false)

    const cache = createThumbnailLruCache({ maxEntries: 2 })
    const b1 = mockBitmap('b1')
    const b2 = mockBitmap('b2')
    const b3 = mockBitmap('b3')
    cache.set('k1', b1)
    cache.set('k2', b2)
    // Touch k1 so k2 becomes least-recently used.
    expect(cache.get('k1')).toBe(b1)
    cache.set('k3', b3)
    expect(b2.close).toHaveBeenCalledTimes(1)
    expect(b1.close).not.toHaveBeenCalled()
    expect(cache.has('k2')).toBe(false)

    const store = createPlaybackStore({ durationSeconds: 10, lowEndMode: false })
    expect(store.thumbnails.maxEntries).toBe(STANDARD_THUMBNAIL_LRU_LIMIT)
    const inserted: Array<ReturnType<typeof mockBitmap>> = []
    for (let i = 0; i < 100; i += 1) {
      const bmp = mockBitmap(`t-${i}`)
      inserted.push(bmp)
      store.thumbnails.set(`t-${i}`, bmp)
    }
    expect(store.thumbnails.size).toBe(100)

    // Switching into low-end mode shrinks cap to 80 and closes the 20 oldest bitmaps.
    store.setLowEndMode(true)
    expect(store.thumbnails.maxEntries).toBe(LOW_END_THUMBNAIL_LRU_LIMIT)
    expect(store.thumbnails.size).toBe(LOW_END_THUMBNAIL_LRU_LIMIT)
    for (let i = 0; i < 20; i += 1) expect(inserted[i].close).toHaveBeenCalledTimes(1)
    for (let i = 20; i < 100; i += 1) expect(inserted[i].close).not.toHaveBeenCalled()

    // dispose() closes every remaining bitmap.
    store.dispose()
    for (let i = 20; i < 100; i += 1) expect(inserted[i].close).toHaveBeenCalledTimes(1)
    expect(store.thumbnails.size).toBe(0)
  })
})
