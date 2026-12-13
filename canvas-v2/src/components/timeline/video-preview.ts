import type { PersistedTimelineClip, TimelinePlaybackController } from './timeline-dock-types'

type VideoElement = EventTarget & Pick<HTMLVideoElement,
  'currentTime' | 'duration' | 'playbackRate' | 'volume' | 'muted' | 'readyState' |
  'paused' | 'seeking' | 'error' | 'play' | 'pause'>
type PreviewTiming = Pick<PersistedTimelineClip,
  'startSeconds' | 'durationSeconds' | 'trimInSeconds' | 'trimOutSeconds' | 'gain' | 'muted'>

/** The timeline owns time. Let the decoder run between seeks when moving forward. */
export function bindVideoPreview(
  video: VideoElement,
  playback: TimelinePlaybackController,
  clip: PreviewTiming,
  fps: number,
  notify: (message: string) => void,
): () => void {
  let playing = false
  let disposed = false
  let seekPending = false
  let attempt = 0
  const frame = 1 / fps

  function stop() {
    if (playing || !video.paused) {
      playing = false
      attempt++
      video.pause()
    }
  }
  function fail(message: string) {
    stop()
    playback.pause()
    notify(message)
  }
  function unavailable() {
    if (!disposed) fail('视频无法预览，请核对已有素材或切换镜次')
  }
  function start() {
    if (playing) return
    playing = true
    const id = ++attempt
    notify('')
    const rejected = () => {
      if (!disposed && id === attempt) fail('视频播放已暂停，请点击播放重试或切换镜次')
    }
    try {
      void video.play().catch(rejected)
    } catch {
      rejected()
    }
  }
  function sync() {
    if (disposed) return
    const { playing: running, rate, muted } = playback.getState()
    const offset = playback.getTime() - clip.startSeconds
    if (offset < 0 || offset > clip.durationSeconds) {
      stop()
      return
    }
    if (video.error) { unavailable(); return }
    const end = Math.min(clip.trimOutSeconds, Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity)
    const time = clip.trimInSeconds + offset
    const forward = running && rate > 0 && offset < clip.durationSeconds && time < end
    if (!forward) stop()
    const silent = muted || Boolean(clip.muted)
    const gain = Math.min(1, Math.max(0, clip.gain ?? 1))
    if (video.muted !== silent) video.muted = silent
    if (video.volume !== gain) video.volume = gain
    if (video.readyState < 1) return
    if (end <= clip.trimInSeconds) { unavailable(); return }
    // A short take keeps its time slot. Freeze its last frame before the out point.
    const target = Math.min(time, Math.max(clip.trimInSeconds, end - frame))
    const tolerance = forward && playing ? Math.max(0.1, 2 * frame) : 0.001
    // Repeatedly assigning currentTime can starve a slow decoder. During
    // scrubbing, wait for one seek and then read the *latest* clock position.
    if (!forward && video.seeking) { seekPending = true; return }
    seekPending = false
    try {
      if (Math.abs(video.currentTime - target) > tolerance && (!forward || !playing || !video.seeking)) {
        video.currentTime = target
      }
      if (forward) {
        if (video.playbackRate !== rate) video.playbackRate = rate
        start()
      }
    } catch {
      unavailable()
    }
  }

  function resumeSeek() {
    if (seekPending && !video.seeking) sync()
  }
  video.addEventListener('seeked', resumeSeek)
  video.addEventListener('loadedmetadata', sync)
  video.addEventListener('error', unavailable)
  const unsubscribeTime = playback.subscribeTime(sync)
  const unsubscribeState = playback.subscribeState(sync)
  sync()
  return () => {
    disposed = true
    unsubscribeTime()
    unsubscribeState()
    video.removeEventListener('seeked', resumeSeek)
    video.removeEventListener('loadedmetadata', sync)
    video.removeEventListener('error', unavailable)
    stop()
  }
}
