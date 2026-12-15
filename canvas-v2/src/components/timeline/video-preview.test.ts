import { describe, expect, it, vi } from 'vitest'
import { createPlaybackStore } from '../../timeline/playback-store'
import { adaptPlaybackStoreToController } from './timeline-dock-types'
import { bindVideoPreview } from './video-preview'

function fixture() {
  const clock = createPlaybackStore({ durationSeconds: 10, initialTimeSeconds: 2 })
  const playback = adaptPlaybackStoreToController(clock)
  const video = Object.assign(new EventTarget(), {
    currentTime: 0, duration: 6, playbackRate: 1, volume: 1, muted: false,
    readyState: 1, paused: true, seeking: false, error: null,
    play: vi.fn(async () => { video.paused = false }),
    pause: vi.fn(() => { video.paused = true }),
  })
  const notice = vi.fn()
  const disconnect = bindVideoPreview(video, playback, {
    startSeconds: 2, durationSeconds: 5, trimInSeconds: 1, trimOutSeconds: 4, gain: 0.5,
  }, 24, notice)
  return { clock, playback, video, disconnect, notice }
}

describe('timeline video follows the isolated playback clock', () => {
  it('plays once, tolerates small jitter, corrects drift, and never plays past the trim', () => {
    const { clock, playback, video } = fixture()
    expect(video.currentTime).toBe(1)
    playback.play()
    clock.tick(0.04)
    expect(video.currentTime).toBe(1)
    clock.tick(0.3)
    expect(video.currentTime).toBeCloseTo(1.34)
    playback.setRate(2)
    playback.toggleMute()
    expect(video.playbackRate).toBe(2)
    expect(video.volume).toBe(0.5)
    expect(video.muted).toBe(true)
    expect(video.play).toHaveBeenCalledOnce()
    playback.seek(5.2)
    expect(video.paused).toBe(true)
    expect(video.currentTime).toBeLessThan(4)
    expect(video.currentTime).toBeGreaterThan(3.9)
    playback.seek(2.5)
    expect(video.play).toHaveBeenCalledTimes(2)
    playback.pause()
    expect(video.paused).toBe(true)
  })

  it('seeks precisely at rest, on metadata and in reverse without playing forwards', () => {
    const { playback, video, clock, disconnect } = fixture()
    video.readyState = 0
    playback.seek(3.125)
    expect(video.currentTime).toBe(1)
    video.readyState = 1
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(video.currentTime).toBeCloseTo(2.125)
    playback.setRate(-1)
    playback.play()
    clock.tick(0.05)
    expect(video.currentTime).toBeCloseTo(2.075)
    expect(video.play).not.toHaveBeenCalled()
    disconnect()
    playback.setRate(1)
    playback.seek(4)
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(video.currentTime).toBeCloseTo(2.075)
    expect(video.play).not.toHaveBeenCalled()
  })

  it('coalesces paused scrubs into one outstanding decode and applies the last frame even after release', () => {
    const { playback, video, disconnect } = fixture()
    video.seeking = true
    playback.seek(2.25)
    playback.seek(3.5)
    expect(video.currentTime).toBe(1)
    video.seeking = false
    video.dispatchEvent(new Event('seeked'))
    expect(video.currentTime).toBe(2.5)
    video.seeking = true
    playback.seek(3.75)
    disconnect()
    video.seeking = false
    video.dispatchEvent(new Event('seeked'))
    expect(video.currentTime).toBe(2.5)
    expect(video.play).not.toHaveBeenCalled()
  })

  it('pauses on rejection, allows a new user attempt and ignores a late rejection from a detached clip', async () => {
    const { playback, video, notice, disconnect } = fixture()
    video.play.mockRejectedValueOnce(new Error('denied'))
    playback.play()
    await Promise.resolve()
    expect(playback.getState().playing).toBe(false)
    expect(notice).toHaveBeenCalledWith(expect.stringMatching(/播放/))
    let reject!: (error: Error) => void
    video.play.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail }))
    playback.play()
    disconnect()
    reject(new Error('superseded'))
    await Promise.resolve()
    expect(playback.getState().playing).toBe(true)
    expect(video.play).toHaveBeenCalledTimes(2)
  })
})
