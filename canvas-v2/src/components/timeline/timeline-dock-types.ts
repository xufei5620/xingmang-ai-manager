// 底部时间轴坞与 AI 导演栏共享类型与纯逻辑辅助（ES2022 兼容，零网络依赖，零 React 依赖）。
// 所有持久化序列结构直接复用 model.ts 中的全局契约 1 单一真源，零重复定义。
import type { CompositionEncoding } from '../../timeline/composition-codecs'
import type {
  PersistedTimelineAudioClip,
  PersistedTimelineClip,
  PersistedTimelineSubtitle,
  PersistedWorkflowSequence,
  TimelineAudioTrack,
  TimelineClipLinkMode,
  TimelineSubtitlePosition,
  TimelineSubtitleSize,
  TimelineTransitionKind,
  WorkflowSequenceAspectRatio,
} from '../../model'
import type { PlaybackStore } from '../../timeline/playback-store'

export type {
  PersistedTimelineAudioClip,
  PersistedTimelineClip,
  PersistedTimelineSubtitle,
  PersistedWorkflowSequence,
  TimelineSubtitlePosition,
  TimelineSubtitleSize,
  TimelineTransitionKind,
}
export type TimelineLinkMode = TimelineClipLinkMode
export type TimelineAudioTrackKind = TimelineAudioTrack
export type TimelineAspectRatio = WorkflowSequenceAspectRatio

/** 0 = 48px 极简成片条 + 可拖拽 PiP；1 = 36% 共屏精剪；2 = 全屏多轨精剪（含镜头池与属性检查器）。 */
export type TimelineDockMode = 0 | 1 | 2

/** V 选择 / C 切刀 / S 滑移 */
export type TimelineTool = 'select' | 'razor' | 'slip'

export type TimelineSelection =
  | { kind: 'clip'; id: string }
  | { kind: 'subtitle'; id: string }
  | { kind: 'audio'; id: string }
  | null

export interface TimelineTakeOption {
  takeId: string
  mediaKind?: 'video' | 'image'
  label: string
  assetId?: string
  localUrl?: string
  durationSeconds?: number
  createdAt?: string
  active?: boolean
}

export interface TimelineClipGap {
  clipId: string
  afterClipId?: string
  positionSeconds: number
  gapSeconds: number
}

export interface TimelinePoolItem {
  nodeId: string
  takeId?: string
  label: string
  mediaKind: 'video' | 'image'
  assetId?: string
  thumbnailUrl?: string
  durationSeconds?: number
  takeCount?: number
  updatedAt?: string
}

export interface TimelinePlaybackState {
  playing: boolean
  rate: number
  looping: boolean
  muted: boolean
}

export interface TimelinePlaybackController {
  getTime(): number
  getState(): TimelinePlaybackState
  subscribeTime(listener: (timeSeconds: number) => void): () => void
  subscribeState(listener: (state: TimelinePlaybackState) => void): () => void
  setDuration?(durationSeconds: number): void
  play(): void
  pause(): void
  togglePlay(): void
  seek(seconds: number): void
  stepFrame(deltaFrames: number, fps: number): void
  setRate(rate: number): void
  toggleLoop(): void
  toggleMute(): void
  handleJkl(key: 'j' | 'k' | 'l'): void
}

/** 将低频播放状态编码为原始字符串，便于 useSyncExternalStore 安全比较而无须在 render 期读 ref 或在 effect 内 setState。 */
export function serializeTimelinePlaybackState(state: TimelinePlaybackState): string {
  return `${state.playing ? 1 : 0}|${state.rate}|${state.looping ? 1 : 0}|${state.muted ? 1 : 0}`
}

export function parseTimelinePlaybackState(serialized: string): TimelinePlaybackState {
  const [playing, rate, looping, muted] = serialized.split('|')
  const parsedRate = Number(rate)
  return {
    playing: playing === '1',
    rate: Number.isFinite(parsedRate) && parsedRate !== 0 ? parsedRate : 1,
    looping: looping === '1',
    muted: muted === '1',
  }
}

/** Customers see no codec names. Only combinations with limited playback support get a notice. */
export function timelineEncodingNotice({ video, audio }: CompositionEncoding): string | undefined {
  return video !== 'avc' || audio === 'opus' ? '这台电脑生成的视频格式较新，部分播放器或平台可能无法播放。' : undefined
}

export interface TimelineExportState {
  encoding?: CompositionEncoding
  status: 'idle' | 'exporting' | 'succeeded' | 'original-saved' | 'failed'
  finalizing?: boolean
  progress?: number
  stageLabel?: string
  exportedAssetId?: string
  exportedAt?: string
  errorMessage?: string
}

export interface TimelineShortcutKeyEvent {
  key: string
  code?: string
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
  targetTagName?: string
  targetIsContentEditable?: boolean
}

export type TimelineShortcutAction =
  | { type: 'toggle-play' }
  | { type: 'jkl'; key: 'j' | 'k' | 'l' }
  | { type: 'step-frame'; deltaFrames: number }
  | { type: 'set-tool'; tool: TimelineTool }
  | { type: 'cycle-dock-mode' }
  | { type: 'delete-selected' }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'toggle-shortcuts-help' }

export interface TimelineShortcutEntry {
  keys: string
  label: string
}

export const timelineShortcutLegend: readonly TimelineShortcutEntry[] = [
  { keys: 'Space', label: '播放 / 暂停' },
  { keys: 'J / K / L', label: '倒放 / 停 / 倍速播放' },
  { keys: '← / →', label: '上一帧 / 下一帧（Shift + 10 帧）' },
  { keys: 'V / C / S', label: '选择 / 切刀 / 滑移工具' },
  { keys: 'Tab', label: '标尺聚焦时切换视图' },
  { keys: 'Alt + 拖动', label: '临时关闭吸附' },
  { keys: 'Esc', label: '取消拖动或收起面板' },
  { keys: 'Delete', label: '移除选中片段' },
  { keys: 'Ctrl + Z', label: '撤销（Ctrl+Shift+Z 重做）' },
  { keys: '?', label: '展开 / 关闭快捷键速查' },
]

export const timelineAspectRatios: readonly TimelineAspectRatio[] = ['16:9', '9:16', '1:1', '4:3', '3:4']
export const timelineFpsOptions: readonly number[] = [24, 25, 30, 60]

const transitionCycle: readonly TimelineTransitionKind[] = ['cut', 'dissolve', 'fade-black']

export const transitionKindLabels: Readonly<Record<TimelineTransitionKind, string>> = {
  cut: '直切',
  dissolve: '叠化',
  'fade-black': '黑场淡出',
}

export const linkModeLabels: Readonly<Record<TimelineLinkMode, string>> = {
  'slot-preserving': '保持片段时长',
  'follow-duration': '跟随新片时长',
  unlinked: '解除联动',
}

export const timelineDockModeLabels: Readonly<Record<TimelineDockMode, string>> = {
  0: '极简成片条',
  1: '共屏精剪',
  2: '全屏精剪',
}

/** 仅允许渲染受控本地资产或内存预览地址，绝不把外链塞进 <video>/<img> 触发 CSP 违例。 */
export function isSafeCanvasPreviewUrl(url: string | undefined): url is string {
  if (!url) return false
  return url.startsWith('xingmang-asset://') || url.startsWith('blob:') || url.startsWith('data:image/')
}

/** 画布内所有日期时间展示强制使用 24 小时制中文格式。 */
export function formatCanvasDateTime(value: string | number | Date | undefined): string {
  if (value === undefined || value === '') return ''
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('zh-CN', { hour12: false })
}

function frameNumber(seconds: number, fps: number) {
  // Stored time is rounded to milliseconds. A frame at 1.958333 s may be saved as 1.958 s.
  return Math.floor((seconds + 0.0005) * fps + 1e-6)
}

export function formatTimecode(seconds: number, fps = 30): string {
  const safeFps = Number.isFinite(fps) && fps >= 1 ? Math.round(fps) : 30
  const clamped = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  const totalFrames = frameNumber(clamped, safeFps)
  const frames = totalFrames % safeFps
  const totalSeconds = Math.floor(totalFrames / safeFps)
  const secs = totalSeconds % 60
  const mins = Math.floor(totalSeconds / 60)
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}:${String(frames).padStart(2, '0')}`
}

export function formatDurationShort(seconds: number): string {
  const clamped = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  if (clamped < 60) return `${clamped.toFixed(1)}s`
  const mins = Math.floor(clamped / 60)
  const rest = (clamped - mins * 60).toFixed(1)
  return `${mins}m ${rest}s`
}

export function nextTransitionKind(current?: TimelineTransitionKind): TimelineTransitionKind {
  const index = current ? transitionCycle.indexOf(current) : 0
  return transitionCycle[(index + 1) % transitionCycle.length]
}

export function nextTimelineDockMode(current: TimelineDockMode): TimelineDockMode {
  if (current === 0) return 1
  if (current === 1) return 2
  return 0
}

export function dockModeFromHeightPx(heightPx: number, viewportHeightPx: number): TimelineDockMode {
  const safeViewport = Math.max(360, viewportHeightPx)
  if (heightPx <= 96) return 0
  if (heightPx >= safeViewport * 0.68) return 2
  return 1
}

/** Inline offsets for the storyboard panel; undefined keeps its CSS place. */
export interface DirectorPanelInset {
  top?: number
  bottom?: number
}

// Mirrors `.tl-director-bar { top: 56px }` in timeline-dock.css.
const directorPanelCssTop = 56
const directorPanelGap = 8
const directorPanelEdge = 14
// Below this the panel only shows its header and part of the template list.
const directorPanelMinimumHeight = 240

/**
 * 桌面复查 C4-34：分镜模板面板贴着窗口右边，原来上下固定在 56px 和 62px，
 * 只让开了极简条；共屏和全屏时正好压住时间轴工具栏右边那排按钮（缩放、分镜模板本身、全屏、保存原片）。
 * 共屏时放在时间轴上方；上方放不下或者全屏时，从工具栏下面开始。
 */
export function resolveDirectorPanelInset(
  mode: TimelineDockMode,
  viewportHeight: number,
  dockTop: number,
  toolbarBottom: number,
): DirectorPanelInset | undefined {
  if (mode === 0) return undefined
  if (mode === 1 && dockTop - directorPanelGap - directorPanelCssTop >= directorPanelMinimumHeight) {
    return { bottom: Math.round(viewportHeight - dockTop) + directorPanelGap }
  }
  return { top: Math.round(toolbarBottom) + directorPanelGap, bottom: directorPanelEdge }
}

export function clampDockSplitHeightPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 36
  return Math.min(64, Math.max(22, Math.round(percent)))
}

export function computeSequenceDuration(sequence: PersistedWorkflowSequence | null | undefined): number {
  if (!sequence) return 0
  let end = 0
  for (const clip of sequence.clips) {
    const tail = clip.startSeconds + clip.durationSeconds
    if (tail > end) end = tail
  }
  for (const subtitle of sequence.subtitles ?? []) {
    const tail = subtitle.startSeconds + subtitle.durationSeconds
    if (tail > end) end = tail
  }
  for (const audio of sequence.audioClips ?? []) {
    const tail = audio.startSeconds + audio.durationSeconds
    if (tail > end) end = tail
  }
  return Math.round(end * 1000) / 1000
}

/**
 * 找出轨道上相邻视频片段之间因短片替换或保槽位留下的尾端缺口（>= 0.05s），
 * 也检测单个保槽位片段中「槽位时长 > 源片可用时长」留下的尾端空缺。
 */
export function detectClipGaps(clips: readonly PersistedTimelineClip[]): TimelineClipGap[] {
  const sorted = [...clips].sort((left, right) => left.startSeconds - right.startSeconds)
  const gaps: TimelineClipGap[] = []
  for (let index = 0; index < sorted.length; index += 1) {
    const clip = sorted[index]
    const clipEnd = clip.startSeconds + clip.durationSeconds
    if (
      clip.linkMode === 'slot-preserving'
      && typeof clip.sourceDurationSeconds === 'number'
      && clip.sourceDurationSeconds > 0
    ) {
      const playable = Math.max(0, clip.sourceDurationSeconds - clip.trimInSeconds)
      const internalGap = clip.durationSeconds - playable
      if (internalGap >= 0.05) {
        gaps.push({
          clipId: clip.id,
          positionSeconds: clip.startSeconds + playable,
          gapSeconds: Math.round(internalGap * 100) / 100,
        })
      }
    }
    const next = sorted[index + 1]
    if (next) {
      const between = next.startSeconds - clipEnd
      if (between >= 0.05) {
        gaps.push({
          clipId: next.id,
          afterClipId: clip.id,
          positionSeconds: clipEnd,
          gapSeconds: Math.round(between * 100) / 100,
        })
      }
    }
  }
  return gaps
}

export function resolveActiveClipAtTime(
  sequence: PersistedWorkflowSequence | null | undefined,
  timeSeconds: number,
): PersistedTimelineClip | null {
  if (!sequence || sequence.clips.length === 0) return null
  const t = Math.max(0, timeSeconds)
  let last: PersistedTimelineClip | undefined
  for (const clip of sequence.clips) {
    if (t >= clip.startSeconds && t < clip.startSeconds + clip.durationSeconds) return clip
    if (!last || clip.startSeconds >= last.startSeconds) last = clip
  }
  // Hold the last frame at the end. Gaps need no per-frame sort.
  if (last && t >= last.startSeconds && t <= last.startSeconds + last.durationSeconds + 0.05) return last
  return null
}

export function resolveActiveSubtitleAtTime(
  sequence: PersistedWorkflowSequence | null | undefined,
  timeSeconds: number,
): PersistedTimelineSubtitle | null {
  if (!sequence?.subtitles?.length) return null
  const t = Math.max(0, timeSeconds)
  for (const subtitle of sequence.subtitles) {
    if (t >= subtitle.startSeconds && t <= subtitle.startSeconds + subtitle.durationSeconds) return subtitle
  }
  return null
}

function isEditableTarget(tagName?: string, isContentEditable?: boolean): boolean {
  if (isContentEditable) return true
  if (!tagName) return false
  const lower = tagName.toLowerCase()
  return lower === 'input' || lower === 'textarea' || lower === 'select'
}

/** 统一键盘快捷键解析器：在文本输入控件内自动放行，不抢用户打字。 */
export function resolveTimelineKeyboardAction(
  event: TimelineShortcutKeyEvent,
  options: { hasSelection: boolean; dockMode: TimelineDockMode },
): TimelineShortcutAction | null {
  if (isEditableTarget(event.targetTagName, event.targetIsContentEditable)) return null
  const key = event.key
  const lower = key.toLowerCase()
  const mod = Boolean(event.ctrlKey || event.metaKey)

  if (mod && lower === 'z') {
    return event.shiftKey ? { type: 'redo' } : { type: 'undo' }
  }
  if (mod && lower === 'y') {
    return { type: 'redo' }
  }
  if (mod || event.altKey) return null

  if (key === ' ' || event.code === 'Space') return { type: 'toggle-play' }
  if (lower === 'j' || lower === 'k' || lower === 'l') return { type: 'jkl', key: lower }
  if (key === 'ArrowLeft') return { type: 'step-frame', deltaFrames: event.shiftKey ? -10 : -1 }
  if (key === 'ArrowRight') return { type: 'step-frame', deltaFrames: event.shiftKey ? 10 : 1 }
  if (lower === 'v') return { type: 'set-tool', tool: 'select' }
  if (lower === 'c') return { type: 'set-tool', tool: 'razor' }
  if (lower === 's') return { type: 'set-tool', tool: 'slip' }
  if (key === 'Tab') return { type: 'cycle-dock-mode' }
  if ((key === 'Delete' || key === 'Backspace') && options.hasSelection && options.dockMode > 0) {
    return { type: 'delete-selected' }
  }
  if (key === '?') return { type: 'toggle-shortcuts-help' }
  return null
}

/** 构造轻量内建播放控制器（当宿主或测试未传入外部 playback-store 时作为默认回退）。 */
export function createLocalTimelinePlaybackController(
  durationSource: number | (() => number),
): TimelinePlaybackController {
  let storedDuration = typeof durationSource === 'number' && Number.isFinite(durationSource) ? Math.max(0, durationSource) : 0
  const getDuration = typeof durationSource === 'function' ? durationSource : () => storedDuration
  let timeSeconds = 0
  let state: TimelinePlaybackState = { playing: false, rate: 1, looping: false, muted: false }
  const timeListeners = new Set<(time: number) => void>()
  const stateListeners = new Set<(next: TimelinePlaybackState) => void>()
  let rafId: number | null = null
  let lastTick = 0

  function emitTime(): void {
    for (const listener of timeListeners) listener(timeSeconds)
  }

  function emitState(): void {
    for (const listener of stateListeners) listener(state)
  }

  function stopLoop(): void {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
    }
    rafId = null
  }

  function tick(now: number): void {
    if (!state.playing) return
    const dt = lastTick > 0 ? Math.min(0.1, (now - lastTick) / 1000) : 0
    lastTick = now
    const duration = Math.max(0, getDuration())
    let next = timeSeconds + dt * state.rate
    if (duration > 0) {
      if (next >= duration) {
        if (state.looping) {
          next = 0
        } else {
          next = duration
          state = { ...state, playing: false }
          stopLoop()
          emitState()
        }
      } else if (next < 0) {
        if (state.looping) {
          next = duration
        } else {
          next = 0
          state = { ...state, playing: false }
          stopLoop()
          emitState()
        }
      }
    } else {
      next = 0
    }
    timeSeconds = Math.round(next * 1000) / 1000
    emitTime()
    if (state.playing && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick)
    }
  }

  function startLoop(): void {
    stopLoop()
    lastTick = typeof performance !== 'undefined' ? performance.now() : Date.now()
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick)
    }
  }

  return {
    getTime() {
      return timeSeconds
    },
    getState() {
      return state
    },
    setDuration(durationSeconds) {
      storedDuration = Number.isFinite(durationSeconds) ? Math.max(0, durationSeconds) : 0
      if (storedDuration > 0 && timeSeconds > storedDuration) {
        timeSeconds = Math.round(storedDuration * 1000) / 1000
        emitTime()
      }
    },
    subscribeTime(listener) {
      timeListeners.add(listener)
      return () => { timeListeners.delete(listener) }
    },
    subscribeState(listener) {
      stateListeners.add(listener)
      return () => { stateListeners.delete(listener) }
    },
    play() {
      if (state.playing) return
      const duration = getDuration()
      if (duration > 0 && timeSeconds >= duration && state.rate > 0) timeSeconds = 0
      state = { ...state, playing: true }
      emitState()
      emitTime()
      startLoop()
    },
    pause() {
      if (!state.playing) return
      state = { ...state, playing: false }
      stopLoop()
      emitState()
    },
    togglePlay() {
      if (state.playing) this.pause()
      else this.play()
    },
    seek(seconds) {
      const duration = Math.max(0, getDuration())
      const bounded = duration > 0 ? Math.min(duration, Math.max(0, seconds)) : Math.max(0, seconds)
      timeSeconds = Math.round(bounded * 1000) / 1000
      emitTime()
    },
    stepFrame(deltaFrames, fps) {
      const safeFps = fps >= 1 ? fps : 30
      this.pause()
      this.seek((frameNumber(timeSeconds, safeFps) + deltaFrames) / safeFps)
    },
    setRate(rate) {
      if (!Number.isFinite(rate) || rate === 0) return
      state = { ...state, rate: Math.min(4, Math.max(-4, rate)) }
      emitState()
    },
    toggleLoop() {
      state = { ...state, looping: !state.looping }
      emitState()
    },
    toggleMute() {
      state = { ...state, muted: !state.muted }
      emitState()
    },
    handleJkl(key) {
      if (key === 'k') {
        state = { ...state, playing: false, rate: 1 }
        stopLoop()
        emitState()
        return
      }
      if (key === 'l') {
        const nextRate = !state.playing || state.rate < 0 ? 1 : Math.min(4, state.rate * 2)
        state = { ...state, playing: true, rate: nextRate }
        emitState()
        startLoop()
        return
      }
      const nextRate = !state.playing || state.rate > 0 ? -1 : Math.max(-4, state.rate * 2)
      state = { ...state, playing: true, rate: nextRate }
      emitState()
      startLoop()
    },
  }
}

/** 将 4A 的 OpenCut 式高频 PlaybackStore 适配为 TimelineDock/TimelineMonitor 播放控制器。 */
export function adaptPlaybackStoreToController(store: PlaybackStore): TimelinePlaybackController {
  let cachedRaw = store.getState()
  let cachedMapped: TimelinePlaybackState = {
    playing: cachedRaw.playing,
    rate: cachedRaw.rate,
    looping: cachedRaw.loop,
    muted: cachedRaw.muted,
  }

  function mapState(): TimelinePlaybackState {
    const raw = store.getState()
    if (
      raw === cachedRaw
      || (
        raw.playing === cachedMapped.playing
        && raw.rate === cachedMapped.rate
        && raw.loop === cachedMapped.looping
        && raw.muted === cachedMapped.muted
      )
    ) {
      cachedRaw = raw
      return cachedMapped
    }
    cachedRaw = raw
    cachedMapped = {
      playing: raw.playing,
      rate: raw.rate,
      looping: raw.loop,
      muted: raw.muted,
    }
    return cachedMapped
  }

  return {
    getTime() {
      return store.getTime()
    },
    getState() {
      return mapState()
    },
    setDuration(durationSeconds) {
      store.setDuration(durationSeconds)
    },
    subscribeTime(listener) {
      return store.subscribeTime(listener)
    },
    subscribeState(listener) {
      return store.subscribeState(() => listener(mapState()))
    },
    play() {
      store.play()
    },
    pause() {
      store.pause()
    },
    togglePlay() {
      store.togglePlay()
    },
    seek(seconds) {
      store.seek(seconds)
    },
    stepFrame(deltaFrames, fps) {
      const safeFps = fps >= 1 ? fps : 30
      store.pause()
      store.seek((frameNumber(store.getTime(), safeFps) + deltaFrames) / safeFps)
    },
    setRate(rate) {
      store.setRate(rate)
    },
    toggleLoop() {
      store.toggleLoop()
    },
    toggleMute() {
      store.toggleMute()
    },
    handleJkl(key) {
      if (key === 'k') store.shuttlePause()
      else if (key === 'l') store.shuttleForward()
      else store.shuttleReverse()
    },
  }
}
