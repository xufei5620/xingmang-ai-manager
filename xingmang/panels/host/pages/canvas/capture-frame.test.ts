import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { captureFrame } from './capture-frame'

/** 前面几次画上去是空的，跟浏览器还没把那一帧交出来时一样。 */
function stubVideoPage(blankDraws: number) {
  let draws = 0
  class FakeVideo extends EventTarget {
    videoWidth = 64
    videoHeight = 36
    duration = 5
    set src(_value: string) { queueMicrotask(() => this.dispatchEvent(new Event('loadeddata'))) }
    set currentTime(_value: number) { queueMicrotask(() => this.dispatchEvent(new Event('seeked'))) }
    removeAttribute() {}
    load() {}
  }
  const canvas = {
    getContext: () => ({
      drawImage: () => { draws += 1 },
      getImageData: () => ({ data: [0, 0, 0, draws > blankDraws ? 255 : 0] }),
    }),
    toBlob: (done: (picture: Blob) => void) => done(new Blob([draws > blankDraws ? 'picture' : 'blank'])),
  }
  vi.stubGlobal('document', { createElement: (tag: string) => (tag === 'video' ? new FakeVideo() : canvas) })
  return () => draws
}

describe('capturing a frame from a video', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('draws again until the browser has handed over the frame', async () => {
    const draws = stubVideoPage(3)
    const captured = captureFrame('xingmang-media://clip', 2)
    await vi.advanceTimersByTimeAsync(200)
    expect(new TextDecoder().decode(await captured)).toBe('picture')
    expect(draws()).toBe(4)
  })

  it('reports a frame that never arrives instead of saving an empty picture', async () => {
    stubVideoPage(Number.POSITIVE_INFINITY)
    const captured = expect(captureFrame('xingmang-media://clip', 2)).rejects.toThrow('没有截到画面')
    await vi.advanceTimersByTimeAsync(3_000)
    await captured
  })
})
