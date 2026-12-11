/**
 * High-frequency playback store isolated from the structural timeline store.
 *
 * Playhead updates flow through `subscribeTime` so the timeline playhead can
 * write `ref.style.transform = formatPlayheadTransform(...)` at 60fps without
 * re-rendering the entire React track tree. Control state changes (playing,
 * rate, loop, mute, duration, lowEndMode) flow separately through
 * `subscribeState`.
 */

export const STANDARD_THUMBNAIL_LRU_LIMIT = 240
export const LOW_END_THUMBNAIL_LRU_LIMIT = 80
export const PLAYBACK_FORWARD_RATES = [1, 1.5, 2, 4] as const
export const PLAYBACK_REVERSE_RATES = [-1, -2, -4] as const

export interface ThumbnailBitmapLike {
  width: number
  height: number
  close?(): void
}

export interface ThumbnailLruCache<T extends ThumbnailBitmapLike = ThumbnailBitmapLike> {
  get(key: string): T | undefined
  set(key: string, bitmap: T): void
  has(key: string): boolean
  delete(key: string): boolean
  clear(): void
  setMaxEntries(limit: number): void
  readonly size: number
  readonly maxEntries: number
}

export interface LowEndDeviceEnvironment {
  rootElement?: { getAttribute?(name: string): string | null } | null
  hardwareConcurrency?: number
  deviceMemory?: number
}

export interface PlaybackState {
  playing: boolean
  rate: number
  loop: boolean
  muted: boolean
  volume: number
  durationSeconds: number
  lowEndMode: boolean
}

export interface PlaybackStoreOptions {
  durationSeconds?: number
  lowEndMode?: boolean
  initialTimeSeconds?: number
  requestFrame?: (callback: (timestampMs: number) => void) => number
  cancelFrame?: (handle: number) => void
}

export interface PlaybackStore {
  getTime(): number
  getState(): PlaybackState
  subscribeTime(listener: (timeSeconds: number) => void): () => void
  subscribeState(listener: () => void): () => void
  setDuration(durationSeconds: number): void
  seek(timeSeconds: number): number
  step(deltaSeconds: number): number
  play(): void
  pause(): void
  togglePlay(): boolean
  setRate(rate: number): number
  cycleForwardRate(): number
  shuttleReverse(): number
  shuttlePause(): void
  shuttleForward(): number
  setLoop(loop: boolean): void
  toggleLoop(): boolean
  setMuted(muted: boolean): void
  toggleMute(): boolean
  setVolume(volume: number): void
  setLowEndMode(enabled: boolean): void
  tick(deltaSeconds: number): number
  readonly thumbnails: ThumbnailLruCache
  dispose(): void
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function roundTime(seconds: number): number {
  return Math.round(seconds * 1_000) / 1_000
}

export function detectLowEndDevice(env?: LowEndDeviceEnvironment): boolean {
  const root = env?.rootElement !== undefined
    ? env.rootElement
    : (typeof document !== 'undefined' ? document.documentElement : null)
  if (root?.getAttribute?.('data-low-end') === 'true') return true
  const cores = env?.hardwareConcurrency ?? (typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : undefined)
  if (typeof cores === 'number' && Number.isFinite(cores) && cores > 0 && cores <= 4) return true
  const memory = env?.deviceMemory ?? (typeof navigator !== 'undefined' ? (navigator as { deviceMemory?: number }).deviceMemory : undefined)
  if (typeof memory === 'number' && Number.isFinite(memory) && memory > 0 && memory <= 4) return true
  return false
}

export function formatPlayheadTransform(timeSeconds: number, pixelsPerSecond: number, offsetPx = 0): string {
  const safeTime = Number.isFinite(timeSeconds) && timeSeconds > 0 ? timeSeconds : 0
  const safeScale = Number.isFinite(pixelsPerSecond) && pixelsPerSecond > 0 ? pixelsPerSecond : 0
  const x = Math.round((offsetPx + safeTime * safeScale) * 100) / 100
  return `translate3d(${x}px, 0, 0)`
}

export function formatTimecode(seconds: number, fps = 24): string {
  const safeSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  const safeFps = Number.isFinite(fps) && fps >= 1 ? Math.round(fps) : 24
  const totalFrames = Math.floor(safeSeconds * safeFps + 0.0001)
  const frames = totalFrames % safeFps
  const totalWholeSeconds = Math.floor(totalFrames / safeFps)
  const secs = totalWholeSeconds % 60
  const mins = Math.floor(totalWholeSeconds / 60)
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(frames).padStart(2, '0')}`
}

function closeBitmapSafely(bitmap: ThumbnailBitmapLike | undefined): void {
  if (!bitmap || typeof bitmap.close !== 'function') return
  try {
    bitmap.close()
  } catch {
    // Already closed or detached bitmap; ignore cleanup error.
  }
}

export function createThumbnailLruCache<T extends ThumbnailBitmapLike = ThumbnailBitmapLike>(
  options: { maxEntries?: number } = {},
): ThumbnailLruCache<T> {
  let limit = Math.max(1, Math.floor(options.maxEntries ?? STANDARD_THUMBNAIL_LRU_LIMIT))
  const map = new Map<string, T>()

  function evictOverflow(): void {
    while (map.size > limit) {
      const oldestKey = map.keys().next().value
      if (oldestKey === undefined) break
      const oldest = map.get(oldestKey)
      map.delete(oldestKey)
      closeBitmapSafely(oldest)
    }
  }

  return {
    get(key) {
      const value = map.get(key)
      if (!value) return undefined
      map.delete(key)
      map.set(key, value)
      return value
    },
    set(key, bitmap) {
      const existing = map.get(key)
      if (existing) {
        map.delete(key)
        if (existing !== bitmap) closeBitmapSafely(existing)
      }
      map.set(key, bitmap)
      evictOverflow()
    },
    has(key) {
      return map.has(key)
    },
    delete(key) {
      const existing = map.get(key)
      if (!existing) return false
      map.delete(key)
      closeBitmapSafely(existing)
      return true
    },
    clear() {
      for (const bitmap of map.values()) closeBitmapSafely(bitmap)
      map.clear()
    },
    setMaxEntries(nextLimit) {
      limit = Math.max(1, Math.floor(nextLimit))
      evictOverflow()
    },
    get size() {
      return map.size
    },
    get maxEntries() {
      return limit
    },
  }
}

export function createPlaybackStore(options: PlaybackStoreOptions = {}): PlaybackStore {
  const initialLowEnd = options.lowEndMode ?? detectLowEndDevice()
  let state: PlaybackState = {
    playing: false,
    rate: 1,
    loop: false,
    muted: false,
    volume: 1,
    durationSeconds: Math.max(0, roundTime(options.durationSeconds ?? 0)),
    lowEndMode: initialLowEnd,
  }
  let currentTime = clamp(roundTime(options.initialTimeSeconds ?? 0), 0, state.durationSeconds)
  const timeListeners = new Set<(timeSeconds: number) => void>()
  const stateListeners = new Set<() => void>()
  const thumbnails = createThumbnailLruCache({
    maxEntries: initialLowEnd ? LOW_END_THUMBNAIL_LRU_LIMIT : STANDARD_THUMBNAIL_LRU_LIMIT,
  })

  const scheduleFrame = options.requestFrame
    ?? (typeof requestAnimationFrame === 'function' ? (cb) => requestAnimationFrame(cb) : undefined)
  const unscheduleFrame = options.cancelFrame
    ?? (typeof cancelAnimationFrame === 'function' ? (id) => cancelAnimationFrame(id) : undefined)

  let rafHandle: number | null = null
  let lastFrameMs: number | null = null
  let disposed = false

  function emitTime(): void {
    for (const listener of timeListeners) listener(currentTime)
  }

  function emitState(): void {
    state = { ...state }
    for (const listener of stateListeners) listener()
  }

  function stopLoop(): void {
    if (rafHandle !== null && unscheduleFrame) unscheduleFrame(rafHandle)
    rafHandle = null
    lastFrameMs = null
  }

  function stepFrame(timestampMs: number): void {
    rafHandle = null
    if (disposed || !state.playing) return
    if (lastFrameMs === null) {
      lastFrameMs = timestampMs
    } else {
      const deltaSeconds = Math.min(0.25, Math.max(0, (timestampMs - lastFrameMs) / 1_000))
      lastFrameMs = timestampMs
      if (deltaSeconds > 0) advanceBy(deltaSeconds)
    }
    if (!disposed && state.playing && scheduleFrame) {
      rafHandle = scheduleFrame(stepFrame)
    }
  }

  function startLoop(): void {
    if (disposed || rafHandle !== null || !scheduleFrame) return
    lastFrameMs = null
    rafHandle = scheduleFrame(stepFrame)
  }

  function setPlaying(nextPlaying: boolean): void {
    if (state.playing === nextPlaying) return
    state = { ...state, playing: nextPlaying }
    if (nextPlaying) startLoop()
    else stopLoop()
    emitState()
  }

  function advanceBy(deltaSeconds: number): number {
    if (!state.playing || !Number.isFinite(deltaSeconds) || deltaSeconds <= 0) return currentTime
    const duration = state.durationSeconds
    if (duration <= 0) {
      setPlaying(false)
      return currentTime
    }
    const rawNext = currentTime + deltaSeconds * state.rate
    if (state.rate > 0 && rawNext >= duration) {
      if (state.loop) {
        currentTime = rawNext % duration
        emitTime()
      } else {
        currentTime = duration
        emitTime()
        setPlaying(false)
      }
      return currentTime
    }
    if (state.rate < 0 && rawNext <= 0) {
      if (state.loop) {
        const wrapped = ((rawNext % duration) + duration) % duration
        currentTime = wrapped === 0 ? duration : wrapped
        emitTime()
      } else {
        currentTime = 0
        emitTime()
        setPlaying(false)
      }
      return currentTime
    }
    currentTime = clamp(rawNext, 0, duration)
    emitTime()
    return currentTime
  }

  return {
    getTime() {
      return currentTime
    },
    getState() {
      return state
    },
    subscribeTime(listener) {
      timeListeners.add(listener)
      return () => { timeListeners.delete(listener) }
    },
    subscribeState(listener) {
      stateListeners.add(listener)
      return () => { stateListeners.delete(listener) }
    },
    setDuration(durationSeconds) {
      const nextDuration = Math.max(0, roundTime(Number.isFinite(durationSeconds) ? durationSeconds : 0))
      const clampedTime = clamp(currentTime, 0, nextDuration)
      const timeChanged = clampedTime !== currentTime
      currentTime = clampedTime
      if (nextDuration !== state.durationSeconds) {
        state = { ...state, durationSeconds: nextDuration }
        if (nextDuration === 0 && state.playing) {
          state = { ...state, playing: false }
          stopLoop()
        }
        emitState()
      }
      if (timeChanged) emitTime()
    },
    seek(timeSeconds) {
      const next = clamp(roundTime(Number.isFinite(timeSeconds) ? timeSeconds : 0), 0, state.durationSeconds)
      if (next !== currentTime) {
        currentTime = next
        emitTime()
      }
      return currentTime
    },
    step(deltaSeconds) {
      if (!Number.isFinite(deltaSeconds)) return currentTime
      const next = clamp(roundTime(currentTime + deltaSeconds), 0, state.durationSeconds)
      if (next !== currentTime) {
        currentTime = next
        emitTime()
      }
      return currentTime
    },
    play() {
      if (state.durationSeconds <= 0) return
      if (state.rate > 0 && currentTime >= state.durationSeconds) {
        currentTime = 0
        emitTime()
      } else if (state.rate < 0 && currentTime <= 0) {
        currentTime = state.durationSeconds
        emitTime()
      }
      setPlaying(true)
    },
    pause() {
      setPlaying(false)
    },
    togglePlay() {
      if (state.playing) {
        setPlaying(false)
        return false
      }
      if (state.durationSeconds <= 0) return false
      if (state.rate > 0 && currentTime >= state.durationSeconds) {
        currentTime = 0
        emitTime()
      } else if (state.rate < 0 && currentTime <= 0) {
        currentTime = state.durationSeconds
        emitTime()
      }
      setPlaying(true)
      return true
    },
    setRate(rate) {
      if (!Number.isFinite(rate) || rate === 0) return state.rate
      const clampedRate = clamp(Math.round(rate * 100) / 100, -4, 4)
      if (clampedRate !== state.rate) {
        state = { ...state, rate: clampedRate }
        emitState()
      }
      return state.rate
    },
    cycleForwardRate() {
      const currentIdx = PLAYBACK_FORWARD_RATES.indexOf(state.rate as (typeof PLAYBACK_FORWARD_RATES)[number])
      const nextRate = PLAYBACK_FORWARD_RATES[(currentIdx + 1) % PLAYBACK_FORWARD_RATES.length]
      state = { ...state, rate: nextRate }
      emitState()
      return nextRate
    },
    shuttleReverse() {
      const currentIdx = PLAYBACK_REVERSE_RATES.indexOf(state.rate as (typeof PLAYBACK_REVERSE_RATES)[number])
      const nextRate = state.playing && currentIdx >= 0
        ? PLAYBACK_REVERSE_RATES[Math.min(currentIdx + 1, PLAYBACK_REVERSE_RATES.length - 1)]
        : PLAYBACK_REVERSE_RATES[0]
      if (currentTime <= 0 && state.durationSeconds > 0) {
        currentTime = state.durationSeconds
        emitTime()
      }
      state = { ...state, rate: nextRate, playing: state.durationSeconds > 0 }
      if (state.playing) startLoop()
      emitState()
      return nextRate
    },
    shuttlePause() {
      stopLoop()
      if (state.playing || state.rate !== 1) {
        state = { ...state, playing: false, rate: 1 }
        emitState()
      }
    },
    shuttleForward() {
      const currentIdx = PLAYBACK_FORWARD_RATES.indexOf(state.rate as (typeof PLAYBACK_FORWARD_RATES)[number])
      const nextRate = state.playing && currentIdx >= 0
        ? PLAYBACK_FORWARD_RATES[Math.min(currentIdx + 1, PLAYBACK_FORWARD_RATES.length - 1)]
        : PLAYBACK_FORWARD_RATES[0]
      if (currentTime >= state.durationSeconds && state.durationSeconds > 0) {
        currentTime = 0
        emitTime()
      }
      state = { ...state, rate: nextRate, playing: state.durationSeconds > 0 }
      if (state.playing) startLoop()
      emitState()
      return nextRate
    },
    setLoop(loop) {
      if (state.loop === loop) return
      state = { ...state, loop }
      emitState()
    },
    toggleLoop() {
      state = { ...state, loop: !state.loop }
      emitState()
      return state.loop
    },
    setMuted(muted) {
      if (state.muted === muted) return
      state = { ...state, muted }
      emitState()
    },
    toggleMute() {
      state = { ...state, muted: !state.muted }
      emitState()
      return state.muted
    },
    setVolume(volume) {
      if (!Number.isFinite(volume)) return
      const next = clamp(Math.round(volume * 100) / 100, 0, 1)
      if (next === state.volume) return
      state = { ...state, volume: next }
      emitState()
    },
    setLowEndMode(enabled) {
      const nextLimit = enabled ? LOW_END_THUMBNAIL_LRU_LIMIT : STANDARD_THUMBNAIL_LRU_LIMIT
      thumbnails.setMaxEntries(nextLimit)
      if (state.lowEndMode === enabled) return
      state = { ...state, lowEndMode: enabled }
      emitState()
    },
    tick(deltaSeconds) {
      return advanceBy(deltaSeconds)
    },
    thumbnails,
    dispose() {
      disposed = true
      stopLoop()
      thumbnails.clear()
      timeListeners.clear()
      stateListeners.clear()
    },
  }
}
