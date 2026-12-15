import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  ChevronDown,
  ChevronUp,
  Clapperboard,
  Crosshair,
  Download,
  Film,
  HelpCircle,
  Layers,
  Magnet,
  Maximize2,
  Minimize2,
  MousePointer2,
  PanelLeft,
  Scan,
  SlidersHorizontal,
  MoveHorizontal,
  Music,
  Pause,
  PictureInPicture2,
  Play,
  Plus,
  Redo2,
  Scissors,
  Subtitles,
  Undo2,
  Video,
  X,
} from 'lucide-react'
import { AiDirectorBar, type AiDirectorBarProps } from './AiDirectorBar'
import { createTimelineFrames, TimelineThumbnail } from './TimelineThumbnail'
import { useClipGesture } from './use-clip-gesture'
import { snapTimelineTime } from '../../timeline/timeline-store'
import { TimelineInspector } from './TimelineInspector'
import { TimelineMonitor } from './TimelineMonitor'
import {
  clampDockSplitHeightPercent,
  computeSequenceDuration,
  createLocalTimelinePlaybackController,
  detectClipGaps,
  dockModeFromHeightPx,
  formatCanvasDateTime,
  formatDurationShort,
  formatTimecode,
  nextTimelineDockMode,
  nextTransitionKind,
  parseTimelinePlaybackState,
  resolveDirectorPanelInset,
  resolveTimelineKeyboardAction,
  serializeTimelinePlaybackState,
  timelineDockModeLabels,
  timelineEncodingNotice,
  timelineShortcutLegend,
  transitionKindLabels,
  type PersistedTimelineAudioClip,
  type PersistedTimelineClip,
  type PersistedTimelineSubtitle,
  type PersistedWorkflowSequence,
  type DirectorPanelInset,
  type TimelineAspectRatio,
  type TimelineDockMode,
  type TimelineExportState,
  type TimelinePlaybackController,
  type TimelinePoolItem,
  type TimelineSelection,
  type TimelineTakeOption,
  type TimelineTool,
} from './timeline-dock-types'
import { compositionSize, type CompositionResolution } from '../../timeline/composition-plan'
import { planTimelineExport } from '../../timeline/local-export-adapter'
import { maximumWorkflowSequences } from '../../persistence/timeline-schema'
import './timeline-dock.css'

export interface TimelineDockProps {
  sequences: readonly PersistedWorkflowSequence[]
  activeSequenceId?: string
  playback?: TimelinePlaybackController
  initialMode?: TimelineDockMode
  mode?: TimelineDockMode
  onModeChange?: (mode: TimelineDockMode) => void
  /** 是否允许本地流式合成导出（来自 capabilities.features.localCompose）。 */
  localComposeEnabled?: boolean
  canRender?: boolean
  exportBlocked?: boolean
  /** 是否处于低配模式（与宿主 [data-low-end="true"] 对齐）。 */
  lowEnd?: boolean
  poolItems?: readonly TimelinePoolItem[]
  /** 当前画布中选中的可入轨镜头节点，提供一键「+ 加入时间轴」快捷入口。 */
  selectedCanvasItems?: readonly TimelinePoolItem[]
  takesByClipId?: Readonly<Record<string, readonly TimelineTakeOption[]>>
  canUndo?: boolean
  canRedo?: boolean
  exportState?: TimelineExportState
  resolveMediaUrl?: (assetId: string, mediaKind: 'video' | 'image') => string | undefined
  directorProps?: Omit<AiDirectorBarProps, 'open' | 'onClose' | 'inset'>
  onSelectSequence?: (sequenceId: string) => void
  onCreateSequence?: () => void
  onUpdateSequenceMeta?: (sequenceId: string, patch: { name?: string; aspectRatio?: TimelineAspectRatio; fps?: number }) => void
  onAddPoolItemToSequence?: (item: TimelinePoolItem) => void
  onAddSelectedNodesToSequence?: () => void
  onLocateNode?: (nodeId: string) => void
  onUpdateClip?: (clipId: string, patch: Partial<PersistedTimelineClip>) => void
  onSplitClip?: (clipId: string, atSeconds: number) => void
  onDeleteClip?: (clipId: string) => void
  onSwitchTake?: (clipId: string, takeId: string) => void
  onCloseGap?: (clipId: string, strategy: 'snap-fill' | 'ripple-shift') => void
  onAddSubtitle?: (atSeconds: number) => void
  onUpdateSubtitle?: (subtitleId: string, patch: Partial<PersistedTimelineSubtitle>) => void
  onDeleteSubtitle?: (subtitleId: string) => void
  onUpdateAudioClip?: (audioId: string, patch: Partial<PersistedTimelineAudioClip>) => void
  onDeleteAudioClip?: (audioId: string) => void
  onUndo?: () => void
  onRedo?: () => void
  onStartExport?: (sequence: PersistedWorkflowSequence, resolution: CompositionResolution) => void
  onCancelExport?: () => void
  onDismissExport?: () => void
}

const defaultPixelsPerSecond = 64
const maxPixelsPerSecond = 160

function buildRulerTicks(totalSeconds: number, pixelsPerSecond: number): number[] {
  // A long edit can span a day. Bound the number of DOM nodes as well as
  // the label density at overview scale.
  const spacing = Math.max(1, 92 / pixelsPerSecond, totalSeconds / 600)
  const step = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600].find((n) => n >= spacing) ?? Math.ceil(spacing / 3600) * 3600
  const horizon = Math.max(15, Math.ceil(totalSeconds) + step * 2)
  const ticks: number[] = []
  for (let sec = 0; sec <= horizon; sec += step) {
    ticks.push(sec)
  }
  return ticks
}

export function TimelineDock({
  sequences,
  activeSequenceId,
  playback: externalPlayback,
  initialMode = 0,
  mode: controlledMode,
  onModeChange,
  localComposeEnabled = false,
  canRender = false,
  exportBlocked = false,
  lowEnd = false,
  poolItems = [],
  selectedCanvasItems = [],
  takesByClipId,
  canUndo = false,
  canRedo = false,
  exportState,
  resolveMediaUrl,
  directorProps,
  onSelectSequence,
  onCreateSequence,
  onUpdateSequenceMeta,
  onAddPoolItemToSequence,
  onAddSelectedNodesToSequence,
  onLocateNode,
  onUpdateClip,
  onSplitClip,
  onDeleteClip,
  onSwitchTake,
  onCloseGap,
  onAddSubtitle,
  onUpdateSubtitle,
  onDeleteSubtitle,
  onUpdateAudioClip,
  onDeleteAudioClip,
  onUndo,
  onRedo,
  onStartExport,
  onCancelExport,
  onDismissExport,
}: TimelineDockProps) {
  const [uncontrolledMode, setUncontrolledMode] = useState<TimelineDockMode>(initialMode)
  const dockMode = controlledMode ?? uncontrolledMode
  const [splitHeightPercent, setSplitHeightPercent] = useState(36)
  const [tool, setTool] = useState<TimelineTool>('select')
  const [snapping, setSnapping] = useState(true)
  const [pixelsPerSecond, setPixelsPerSecond] = useState(defaultPixelsPerSecond)
  const [selection, setSelection] = useState<TimelineSelection>(null)
  const [openTakeMenuClipId, setOpenTakeMenuClipId] = useState<string | null>(null)
  const takeTriggerRef = useRef<HTMLButtonElement | null>(null)
  const takeMenuRef = useRef<HTMLDivElement | null>(null)
  const [editingSubtitleId, setEditingSubtitleId] = useState<string | null>(null)
  const [subtitleDraft, setSubtitleDraft] = useState('')
  // 客户没亲手开关过时，只在成片里有镜头时才浮出监视器：空序列的占位小窗盖在画布右下角，
  // 小屏（1024×768）上还会压住别的入口，没有可预览的东西就不该替客户弹出来。
  const [pipPreference, setPipPreference] = useState<boolean | null>(null)
  const [poolOpen, setPoolOpen] = useState(false)
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const frames = useMemo(() => createTimelineFrames(lowEnd), [lowEnd])
  const tracksRef = useRef<HTMLDivElement>(null)
  const [showDirector, setShowDirector] = useState(false)
  const [directorInset, setDirectorInset] = useState<DirectorPanelInset | undefined>(undefined)
  const [showShortcuts, setShowShortcuts] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  const activeSequence = useMemo(
    () => sequences.find((seq) => seq.id === activeSequenceId) ?? sequences[0] ?? null,
    [activeSequenceId, sequences],
  )
  // Never expose another sequence's selection to shortcuts, even for one frame.
  const [previousSequence, setPreviousSequence] = useState(activeSequence)
  if (previousSequence !== activeSequence) {
    setPreviousSequence(activeSequence)
    setNotice(null)
    if (previousSequence?.id !== activeSequence?.id) {
      setSelection(null)
      setEditingSubtitleId(null)
      setOpenTakeMenuClipId(null)
    }
  }
  const totalDuration = useMemo(() => computeSequenceDuration(activeSequence), [activeSequence])
  const showPip = pipPreference ?? (activeSequence?.clips.length ?? 0) > 0
  const [fallbackPlayback] = useState<TimelinePlaybackController>(() =>
    createLocalTimelinePlaybackController(totalDuration),
  )
  useEffect(() => {
    fallbackPlayback.setDuration?.(totalDuration)
  }, [fallbackPlayback, totalDuration])
  const playback = externalPlayback ?? fallbackPlayback

  const subscribePlayState = useCallback(
    (onStoreChange: () => void) => playback.subscribeState(() => onStoreChange()),
    [playback],
  )
  const getPlayStateKey = useCallback(
    () => serializeTimelinePlaybackState(playback.getState()),
    [playback],
  )
  const playStateKey = useSyncExternalStore(subscribePlayState, getPlayStateKey, getPlayStateKey)
  const playState = useMemo(() => parseTimelinePlaybackState(playStateKey), [playStateKey])
  const miniTimecodeRef = useRef<HTMLSpanElement | null>(null)
  const playheadRef = useRef<HTMLDivElement | null>(null)
  const scrubRef = useRef<{ pointerId: number; resume: boolean } | null>(null)
  const resizeDragRef = useRef<{ startY: number; startHeightPx: number; viewportH: number; moved: boolean } | null>(null)
  const dockRootRef = useRef<HTMLElement | null>(null)

  const fps = activeSequence?.fps ?? 30
  const gaps = useMemo(() => detectClipGaps(activeSequence?.clips ?? []), [activeSequence])
  const sortedClips = useMemo(
    () => [...(activeSequence?.clips ?? [])].sort((left, right) => left.startSeconds - right.startSeconds),
    [activeSequence],
  )
  const gesture = useClipGesture(sortedClips, fps, pixelsPerSecond, snapping, playback, onUpdateClip)
  const snapPoints = useMemo(() => sortedClips.flatMap((clip) => [clip.startSeconds, clip.startSeconds + clip.durationSeconds]), [sortedClips])
  const selectedClip = selection?.kind === 'clip' ? sortedClips.find((clip) => clip.id === selection.id) : null
  const holds = useMemo(() => gaps.filter((gap) => !gap.afterClipId), [gaps])
  const hold = holds.find((gap) => gap.clipId === selectedClip?.id) ?? holds[0]
  const rulerTicks = useMemo(() => buildRulerTicks(totalDuration, pixelsPerSecond), [totalDuration, pixelsPerSecond])
  const timelineWidthPx = Math.max(640, (rulerTicks[rulerTicks.length - 1] ?? 20) * pixelsPerSecond + 80)

  function fitSequence() {
    const view = tracksRef.current
    if (!view || !totalDuration) return
    view.scrollLeft = 0
    const scale = (view.clientWidth - 12) / totalDuration
    if (scale > 0) setPixelsPerSecond(scale < 1 ? scale : Math.min(maxPixelsPerSecond, Math.floor(scale)))
  }

  const setDockMode = useCallback((next: TimelineDockMode) => {
    setOpenTakeMenuClipId(null)
    setPoolOpen(false)
    setInspectorOpen(false)
    if (controlledMode === undefined) setUncontrolledMode(next)
    onModeChange?.(next)
  }, [controlledMode, onModeChange])

  // The storyboard panel is fixed to the window, the dock is not: follow the dock's
  // edge through drags, window resizes and a wrapping toolbar while the panel is open.
  useLayoutEffect(() => {
    const dock = dockRootRef.current
    if (!showDirector || dockMode === 0 || !dock) {
      setDirectorInset(undefined)
      return
    }
    const toolbar = dock.querySelector<HTMLElement>('.tl-toolbar')
    function place() {
      if (!dock) return
      const dockTop = dock.getBoundingClientRect().top
      const next = resolveDirectorPanelInset(dockMode, window.innerHeight, dockTop, toolbar?.getBoundingClientRect().bottom ?? dockTop)
      setDirectorInset((current) => (current?.top === next?.top && current?.bottom === next?.bottom ? current : next))
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(dock)
    if (toolbar) observer.observe(toolbar)
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [showDirector, dockMode])

  // A menu belongs to its trigger. Never leave an old list over a different edit or viewport.
  useLayoutEffect(() => {
    const menu = takeMenuRef.current
    const trigger = takeTriggerRef.current
    const tracks = tracksRef.current
    if (!menu || !openTakeMenuClipId || !trigger || !tracks) return
    const close = () => setOpenTakeMenuClipId(null)
    // Browser scroll-to-focus can be delivered just after the trigger is clicked.
    function place() {
      if (!trigger || !menu || !tracks) return
      const anchor = trigger.getBoundingClientRect()
      const viewport = tracks.getBoundingClientRect()
      if (!anchor.width || anchor.right <= viewport.left || anchor.left >= viewport.right
        || anchor.bottom <= viewport.top || anchor.top >= viewport.bottom) {
        close()
        return
      }
      menu.style.setProperty('--take-x', Math.max(8, Math.min(anchor.left, window.innerWidth - menu.offsetWidth - 8)) + 'px')
      menu.style.setProperty('--take-y', Math.max(8, window.innerHeight - anchor.top + 4) + 'px')
    }
    place()
    tracks.addEventListener('scroll', place, { passive: true })
    const outside = ({ target }: Event) => {
      if (target instanceof Node && !menu.contains(target) && !takeTriggerRef.current?.contains(target)) close()
    }
    const current = menu.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? menu.querySelector('button')
    current?.focus({ preventScroll: true })
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    window.addEventListener('resize', close)
    return () => {
      tracks.removeEventListener('scroll', place)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside)
      window.removeEventListener('resize', close)
    }
  }, [openTakeMenuClipId])

  function closeTakeMenu() {
    setOpenTakeMenuClipId(null)
    takeTriggerRef.current?.focus({ preventScroll: true })
  }

  function navigateTakes(event: ReactKeyboardEvent<HTMLDivElement>) {
    event.stopPropagation()
    if (event.key === 'Escape') {
      event.preventDefault()
      closeTakeMenu()
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      const options = Array.from(event.currentTarget.querySelectorAll('button'))
      const current = options.indexOf(event.target as HTMLButtonElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
        : (current + (event.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length
      options[next]?.focus()
    }
  }

  function locateSource(id: string) {
    // Only explicit locate actions should leave the full edit.
    if (dockMode === 2) setDockMode(1)
    onLocateNode?.(id)
  }

  // 60fps 独立高频订阅：直接操纵播放头 translate3d 与极简条时间码 DOM，0 React 重渲染！
  useEffect(() => {
    function applyTime(timeSeconds: number): void {
      if (playheadRef.current) {
        const x = Math.max(0, timeSeconds * pixelsPerSecond)
        playheadRef.current.style.transform = `translate3d(${x}px, 0, 0)`
      }
      if (miniTimecodeRef.current) {
        miniTimecodeRef.current.textContent = formatTimecode(timeSeconds, fps)
      }
    }
    applyTime(playback.getTime())
    return playback.subscribeTime(applyTime)
  }, [fps, pixelsPerSecond, playback, dockMode])

  const handleDeleteSelected = useCallback(() => {
    if (!selection) return
    if (selection.kind === 'clip') onDeleteClip?.(selection.id)
    else if (selection.kind === 'subtitle') onDeleteSubtitle?.(selection.id)
    else if (selection.kind === 'audio') onDeleteAudioClip?.(selection.id)
    setSelection(null)
  }, [onDeleteAudioClip, onDeleteClip, onDeleteSubtitle, selection])

  // 全键盘快捷键处理（挂在时间轴根容器；不与文本输入控件冲突）。
  const handleDockKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement | null
    if (event.key === 'Escape') {
      gesture.cancel()
      setOpenTakeMenuClipId(null)
      setShowShortcuts(false)
      setPoolOpen(false)
      setInspectorOpen(false)
      return
    }
    // Tab cycles modes on the timeline itself. Controls keep native Tab/Shift+Tab and Space.
    if (event.key === 'Tab' && (target !== event.currentTarget || event.shiftKey)) return
    if (event.key === ' ' && target?.tagName === 'BUTTON') return
    const action = resolveTimelineKeyboardAction(
      {
        key: event.key,
        code: event.code,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        targetTagName: target?.tagName,
        targetIsContentEditable: target?.isContentEditable,
      },
      { hasSelection: selection !== null, dockMode },
    )
    if (!action) return
    event.preventDefault()
    event.stopPropagation()
    switch (action.type) {
      case 'toggle-play':
        playback.togglePlay()
        break
      case 'jkl':
        playback.handleJkl(action.key)
        break
      case 'step-frame':
        playback.stepFrame(action.deltaFrames, fps)
        break
      case 'set-tool':
        setTool(action.tool)
        break
      case 'cycle-dock-mode':
        setDockMode(nextTimelineDockMode(dockMode))
        break
      case 'delete-selected':
        handleDeleteSelected()
        break
      case 'undo':
        onUndo?.()
        break
      case 'redo':
        onRedo?.()
        break
      case 'toggle-shortcuts-help':
        setShowShortcuts((open) => !open)
        break
    }
  }, [dockMode, fps, gesture, handleDeleteSelected, onRedo, onUndo, playback, selection, setDockMode])

  function handleResizePointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    event.currentTarget.setPointerCapture?.(event.pointerId)
    const viewportH = typeof window !== 'undefined' ? window.innerHeight : 900
    const currentH = dockRootRef.current?.getBoundingClientRect().height
      ?? (dockMode === 0 ? 48 : dockMode === 2 ? viewportH * 0.85 : viewportH * (splitHeightPercent / 100))
    resizeDragRef.current = { startY: event.clientY, startHeightPx: currentH, viewportH, moved: false }
  }

  function handleResizePointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!resizeDragRef.current) return
    const dy = resizeDragRef.current.startY - event.clientY
    if (!resizeDragRef.current.moved && Math.abs(dy) < 4) return
    resizeDragRef.current.moved = true
    const nextHeight = resizeDragRef.current.startHeightPx + dy
    const nextMode = dockModeFromHeightPx(nextHeight, resizeDragRef.current.viewportH)
    if (nextMode !== dockMode) setDockMode(nextMode)
    if (nextMode === 1) {
      setSplitHeightPercent(clampDockSplitHeightPercent((nextHeight / resizeDragRef.current.viewportH) * 100))
    }
  }

  function handleResizePointerUp(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!resizeDragRef.current) return
    event.currentTarget.releasePointerCapture?.(event.pointerId)
    resizeDragRef.current = null
  }

  function handleResizeDoubleClick(): void {
    setDockMode(nextTimelineDockMode(dockMode))
  }

  function handleTrackSeek(event: ReactMouseEvent<HTMLDivElement>): void {
    if (event.type === 'click') setSelection(null)
    const rect = event.currentTarget.getBoundingClientRect()
    const offsetX = Math.max(0, event.clientX - rect.left)
    const rawSeconds = offsetX / pixelsPerSecond
    const frame = Math.round(rawSeconds * fps) / fps
    playback.seek(snapping && !event.altKey ? snapTimelineTime(frame, snapPoints, 6 / pixelsPerSecond).timeSeconds : frame)
  }

  function handleClipClick(event: ReactMouseEvent<HTMLDivElement>, clip: PersistedTimelineClip): void {
    event.stopPropagation()
    if (gesture.consumeClick()) return
    if (tool === 'razor' && onSplitClip) {
      const rect = event.currentTarget.getBoundingClientRect()
      const time = clip.startSeconds + (event.clientX - rect.left) / pixelsPerSecond
      const frame = Math.round(time * fps) / fps
      const cutAt = snapping && !event.altKey ? snapTimelineTime(frame, [playback.getTime()], 6 / pixelsPerSecond).timeSeconds : frame
      edit(() => onSplitClip(clip.id, cutAt))
      return
    }
    setSelection({ kind: 'clip', id: clip.id })
    setOpenTakeMenuClipId(null)
    if (tool === 'slip') return
    playback.seek(clip.startSeconds)
    // Full mode covers the graph. Selecting a shot must not pan or dirty a
    // hidden camera. Explicit locate still reveals and focuses its source.
    if (dockMode !== 2 && clip.sourceNodeId) onLocateNode?.(clip.sourceNodeId)
  }

  function handleSubtitleDoubleClick(subtitle: PersistedTimelineSubtitle): void {
    setSelection({ kind: 'subtitle', id: subtitle.id })
    playback.seek(subtitle.startSeconds)
    setEditingSubtitleId(subtitle.id)
    setSubtitleDraft(subtitle.text)
  }

  function commitSubtitleEdit(subtitleId: string): void {
    onUpdateSubtitle?.(subtitleId, { text: subtitleDraft })
    setEditingSubtitleId(null)
  }

  function reviewClip(clip: PersistedTimelineClip) {
    playback.pause()
    if (takesByClipId?.[clip.id]?.some((take) => !take.active)) {
      setSelection({ kind: 'clip', id: clip.id })
      setDockMode(2)
      setInspectorOpen(true)
    } else {
      setPipPreference(false)
      setDockMode(0)
      if (clip.sourceNodeId) onLocateNode?.(clip.sourceNodeId)
    }
  }

  const [resolution, setResolution] = useState<CompositionResolution>(720)
  const exportPlan = useMemo(() => localComposeEnabled && activeSequence && !canRender
    ? planTimelineExport(activeSequence) : undefined, [localComposeEnabled, activeSequence, canRender])
  const size = activeSequence && compositionSize(activeSequence.aspectRatio, resolution)
  const saveOriginal = exportPlan?.kind === 'original'
  // Without a renderer the button can only copy one original file, so it never
  // promises a finished film; when even that is impossible it is greyed out
  // with the reason beside it instead of refusing after the click.
  const exportLabel = localComposeEnabled && !canRender ? '保存原片' : '导出成片'
  const exportLimit = exportPlan?.kind === 'blocked' && sortedClips.length > 0 ? exportPlan.message : undefined
  const exportTitle = canRender && size
    ? `MP4 视频 · ${size.width} × ${size.height} · 每秒 ${activeSequence?.fps} 帧 · 画面完整显示`
    : saveOriginal ? '保存未经剪辑的 MP4，保留原片画幅和帧率' : exportLimit

  function edit(action: () => void) {
    try {
      action()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '未能完成剪辑，请核对时间轴')
    }
  }

  function handleExportClick(): void {
    if (!activeSequence) return
    if (!localComposeEnabled) {
      setNotice('当前版本暂不支持在画布中导出成片，请更新到最新版本，或到创作页「视频」中导出。')
      return
    }
    if (exportPlan?.kind === 'blocked') {
      setNotice(exportPlan.message)
      return
    }
    setNotice(null)
    onStartExport?.(activeSequence, resolution)
  }

  const voiceClips = useMemo(
    () => (activeSequence?.audioClips ?? []).filter((audio) => audio.track === 'a1-voice'),
    [activeSequence],
  )
  const musicClips = useMemo(
    () => (activeSequence?.audioClips ?? []).filter((audio) => audio.track === 'a2-music'),
    [activeSequence],
  )

  const dockStyle = dockMode === 1 ? { height: `${splitHeightPercent}vh` } : undefined
  const isExporting = exportState?.status === 'exporting'
  const percent = Math.min(99, Math.round((exportState?.progress ?? 0) * 100))
  const encoding = exportState?.encoding && timelineEncodingNotice(exportState.encoding)
  const renderProgress = (
    <div className="tl-export-progress" data-testid="timeline-export-progress">
      {onCancelExport && (
        <button type="button" className="tl-chip-btn" onClick={onCancelExport}>取消</button>
      )}
      <span role="progressbar" style={{ backgroundSize: `${percent}% 3px` }} aria-label={exportState?.stageLabel ?? '正在导出'} aria-valuenow={percent}>
        {exportState?.stageLabel ?? '正在导出'} {percent}%
      </span>
    </div>
  )
  const exportError = notice ?? (exportState?.status === 'failed' ? exportState.errorMessage ?? '导出失败，请重试' : null)
  const exportMessage = exportError ?? (exportState?.status === 'original-saved'
    ? '原片已存入作品库，保留原画幅和帧率。'
    : exportState?.status === 'succeeded'
      ? `成片已存入作品库${exportState.exportedAt ? `（${formatCanvasDateTime(exportState.exportedAt)}）` : ''}${encoding ? '。' + encoding : ''}`
      : null)
  const exportBanner = isExporting && encoding && !exportError ? (
    <div className="tl-encoding-note" role="note">{encoding}</div>
  ) : exportMessage && (
    <div className={`tl-status-banner${exportError ? ' is-warn' : ' is-ok'}`} role="status">
      <span>{exportMessage}{!notice && exportState?.status === 'failed' && <small>请核对当前剪辑和作品库，再决定是否重试。</small>}</span>
      {(notice || onDismissExport) && (
        <button type="button" className="tl-icon-btn" aria-label="关闭提示" onClick={() => { if (notice) setNotice(null); else onDismissExport?.() }}>
          <X size={12} />
        </button>
      )}
    </div>
  )

  return (
    <>
      {dockMode === 0 && showPip && (
        <TimelineMonitor
          variant="pip"
          onReviewClip={reviewClip}
          sequence={activeSequence}
          playback={playback}
          resolveMediaUrl={resolveMediaUrl}
          takesByClipId={takesByClipId}
          onExpandToSplit={() => setDockMode(1)}
          onClosePip={() => setPipPreference(false)}
          onLocateNode={onLocateNode ? locateSource : undefined}
        />
      )}

      {/* Both panels stay below the canvas menus. The open director must receive
          pointer events before the monitor underneath it. */}
      {directorProps && (
        <AiDirectorBar
          {...directorProps}
          inset={directorInset}
          open={showDirector}
          onClose={() => setShowDirector(false)}
        />
      )}

      <section
        ref={dockRootRef}
        className={`tl-dock tl-dock-mode-${dockMode}${lowEnd ? ' is-low-end' : ''}`}
        style={dockStyle}
        tabIndex={-1}
        data-testid="timeline-dock"
        data-dock-mode={dockMode}
        aria-label={`底部时间轴工作区（${timelineDockModeLabels[dockMode]}）`}
        onKeyDown={handleDockKeyDown}
      >
        <div
          className="tl-resize-handle"
          role="separator"
          aria-orientation="horizontal"
          aria-label="拖拽调整时间轴高度，双击切换视图"
          title="拖拽调整高度 · 双击切换视图（极简 / 共屏 / 全屏）"
          data-testid="timeline-resize-handle"
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onLostPointerCapture={() => { resizeDragRef.current = null }}
          onDoubleClick={handleResizeDoubleClick}
        >
          <span className="tl-resize-pill" />
        </div>

        {dockMode === 0 && exportBanner}
        {dockMode === 0 ? (
          <div className="tl-mini-bar" data-testid="timeline-mini-bar">
            <div className="tl-mini-left">
              <button
                type="button"
                className="tl-chip-btn tl-open-cut"
                aria-label="展开共屏精剪"
                title="展开共屏精剪 (Tab)"
                data-testid="timeline-expand-btn"
                onClick={() => setDockMode(1)}
              >
                <ChevronUp size={15} /><span>精剪</span>
              </button>

              {sequences.length > 0 ? (
                <select
                  className="tl-seq-select"
                  aria-label="切换时间轴序列"
                  title={activeSequence && `${activeSequence.name} · ${activeSequence.aspectRatio} · 每秒 ${activeSequence.fps} 帧`}
                  value={activeSequence?.id ?? ''}
                  onChange={(event) => onSelectSequence?.(event.target.value)}
                >
                  {sequences.map((seq) => (
                    <option key={seq.id} value={seq.id}>
                      {seq.name} · {seq.aspectRatio}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="tl-mini-empty-title">
                  <Film size={14} /> 成片时间轴
                </span>
              )}

              {onCreateSequence && (
                <button
                  type="button"
                  className="tl-icon-btn"
                  aria-label="新建时间轴序列"
                  disabled={sequences.length >= maximumWorkflowSequences}
                  title={sequences.length >= maximumWorkflowSequences ? `最多创建 ${maximumWorkflowSequences} 个序列` : '新建序列'}
                  onClick={onCreateSequence}
                >
                  <Plus size={14} />
                </button>
              )}

              <div className="tl-mini-reel" aria-label="成片胶片预览条">
                {sortedClips.length === 0 ? (
                  <span className="tl-mini-reel-empty">暂无镜头 · 从画布加入或使用分镜模板</span>
                ) : (
                  sortedClips.slice(0, 12).map((clip, index) => (
                    <button
                      key={clip.id}
                      type="button"
                      className={`tl-mini-reel-chip${selection?.kind === 'clip' && selection.id === clip.id ? ' is-selected' : ''}`}
                      title={`${clip.label} (${formatDurationShort(clip.durationSeconds)})`}
                      onClick={() => {
                        setSelection({ kind: 'clip', id: clip.id })
                        playback.seek(clip.startSeconds)
                        if (clip.sourceNodeId) onLocateNode?.(clip.sourceNodeId)
                      }}
                    >
                      <span>{index + 1}</span>
                      <em>{clip.label}</em>
                    </button>
                  ))
                )}
              </div>
            </div>

            <div className="tl-mini-center">
              <button
                type="button"
                className="tl-icon-btn is-primary"
                aria-label={playState.playing ? '暂停 (Space)' : '播放 (Space)'}
                disabled={!totalDuration}
                onClick={() => playback.togglePlay()}
              >
                {playState.playing ? <Pause size={13} /> : <Play size={13} />}
              </button>
              <span className="tl-timecode-readout">
                <span ref={miniTimecodeRef} className="tl-timecode-current">
                  {formatTimecode(playback.getTime(), fps)}
                </span>
                <span className="tl-timecode-sep">/</span>
                <span className="tl-timecode-total">{formatTimecode(totalDuration, fps)}</span>
              </span>
            </div>

            <div className="tl-mini-right">
              {selectedCanvasItems.length > 0 && onAddSelectedNodesToSequence && (
                <button
                  type="button"
                  className="tl-chip-btn is-active tl-add-selection"
                  data-testid="timeline-add-selected-btn" aria-label="加入选中镜头"
                  onClick={() => edit(onAddSelectedNodesToSequence)}
                >
                  <Plus size={13} />
                  <span>加入时间轴（{selectedCanvasItems.length}）</span>
                </button>
              )}
              {directorProps && (
                <button
                  type="button"
                  className={`tl-chip-btn tl-toggle-story${showDirector ? ' is-active' : ''}`}
                  data-testid="timeline-director-toggle" aria-expanded={showDirector} aria-label="分镜模板" title="分镜模板（不调用模型，不扣费）"
                  onClick={() => setShowDirector((open) => !open)}
                >
                  <Clapperboard size={13} />
                  <span>分镜模板</span>
                </button>
              )}
              <button
                type="button"
                className={`tl-icon-btn${showPip ? ' is-active' : ''}`}
                aria-label={showPip ? '隐藏悬浮监视器' : '显示悬浮监视器'}
                aria-pressed={showPip}
                title="画中画监视器"
                onClick={() => setPipPreference(!showPip)}
              >
                <PictureInPicture2 size={14} />
              </button>
              {canRender && isExporting ? renderProgress : (
                <button
                  type="button"
                  className="tl-primary-btn"
                  data-testid="timeline-export-btn"
                  title={exportTitle}
                  disabled={exportBlocked || !activeSequence || sortedClips.length === 0 || (isExporting ? !onCancelExport : Boolean(exportLimit))}
                  onClick={isExporting ? onCancelExport : handleExportClick}
                >
                  <Download size={13} />
                  <span>{isExporting ? (onCancelExport ? '取消保存' : '确认保存…') : exportLabel}</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="tl-expanded-shell" data-testid={dockMode === 1 ? 'timeline-split-view' : 'timeline-full-view'}>
            <header className="tl-toolbar">
              <div className="tl-toolbar-group">
                <button
                  type="button"
                  className="tl-icon-btn"
                  aria-label="折叠为极简成片条"
                  title="折叠为极简成片条"
                  onClick={() => setDockMode(0)}
                >
                  <ChevronDown size={15} />
                </button>
                {dockMode === 2 && (
                  <button type="button" className="tl-icon-btn tl-toggle-pool" title="镜头池" aria-label="镜头池" aria-expanded={poolOpen}
                    onClick={() => { setInspectorOpen(false); setPoolOpen(!poolOpen) }}><PanelLeft size={15} /></button>
                )}
                <select
                  className="tl-seq-select"
                  aria-label="切换时间轴序列"
                  title={activeSequence && `${activeSequence.name} · ${activeSequence.aspectRatio} · 每秒 ${activeSequence.fps} 帧`}
                  value={activeSequence?.id ?? ''}
                  onChange={(event) => onSelectSequence?.(event.target.value)}
                >
                  {sequences.map((seq) => (
                    <option key={seq.id} value={seq.id}>
                      {seq.name} · {seq.aspectRatio} · 每秒 {seq.fps} 帧
                    </option>
                  ))}
                </select>
                {onCreateSequence && (
                  <button type="button" className="tl-icon-btn" aria-label="新建序列" disabled={sequences.length >= maximumWorkflowSequences} title={sequences.length >= maximumWorkflowSequences ? `最多创建 ${maximumWorkflowSequences} 个序列` : '新建序列'} onClick={onCreateSequence}>
                    <Plus size={14} />
                  </button>
                )}
              </div>

              <div className="tl-toolbar-group" role="toolbar" aria-label="剪辑工具">
                <button
                  type="button"
                  className={`tl-tool-btn${tool === 'select' ? ' is-active' : ''}`}
                  aria-pressed={tool === 'select'}
                  data-testid="tool-select" aria-label="V 选择"
                  title="选择工具 (V)"
                  onClick={() => setTool('select')}
                >
                  <MousePointer2 size={13} />
                  <span>V 选择</span>
                </button>
                <button
                  type="button"
                  className={`tl-tool-btn${tool === 'razor' ? ' is-active' : ''}`}
                  aria-pressed={tool === 'razor'}
                  data-testid="tool-razor" aria-label="C 切刀"
                  title="切刀分割 (C)"
                  onClick={() => setTool('razor')}
                >
                  <Scissors size={13} />
                  <span>C 切刀</span>
                </button>
                <button
                  type="button"
                  className={`tl-tool-btn${tool === 'slip' ? ' is-active' : ''}`}
                  aria-pressed={tool === 'slip'}
                  data-testid="tool-slip" aria-label="S 滑移"
                  title="滑移入出点 (S) · 拖动镜头，保持时间轴长度"
                  onClick={() => setTool('slip')}
                >
                  <MoveHorizontal size={13} />
                  <span>S 滑移</span>
                </button>
                <button
                  type="button"
                  className={`tl-icon-btn${snapping ? ' is-active' : ''}`}
                  aria-label="磁吸对齐开关"
                  aria-pressed={snapping}
                  title="磁吸对齐"
                  onClick={() => setSnapping((on) => !on)}
                >
                  <Magnet size={13} />
                </button>
                <button
                  type="button"
                  className="tl-icon-btn"
                  aria-label="撤销 (Ctrl+Z)"
                  title="撤销 (Ctrl+Z)"
                  disabled={!canUndo}
                  onClick={() => onUndo?.()}
                >
                  <Undo2 size={13} />
                </button>
                <button
                  type="button"
                  className="tl-icon-btn"
                  aria-label="重做 (Ctrl+Shift+Z)"
                  title="重做 (Ctrl+Shift+Z)"
                  disabled={!canRedo}
                  onClick={() => onRedo?.()}
                >
                  <Redo2 size={13} />
                </button>
                {selectedCanvasItems.length > 0 && onAddSelectedNodesToSequence && (
                  <button
                    type="button"
                    className="tl-chip-btn is-active tl-add-selection"
                    data-testid="timeline-add-selected-btn" aria-label="加入选中镜头"
                    onClick={() => edit(onAddSelectedNodesToSequence)}
                  >
                    <Plus size={13} />
                    <span>加入选中镜头（{selectedCanvasItems.length}）</span>
                  </button>
                )}
                {onAddSubtitle && (
                  <button
                    type="button"
                    className="tl-chip-btn"
                    aria-label="添加字幕" title="在当前播放头添加字幕"
                    onClick={() => edit(() => onAddSubtitle(playback.getTime()))}
                  >
                    <Subtitles size={13} />
                    <span>+ 字幕</span>
                  </button>
                )}
              </div>

              <div className="tl-toolbar-group tl-toolbar-right">
                <label className="tl-zoom-control" title="时间轴缩放">
                  <span>缩放</span>
                  <input
                    type="range"
                    aria-label="时间轴缩放"
                    min={Math.min(1, pixelsPerSecond)}
                    max={maxPixelsPerSecond}
                    step={pixelsPerSecond < 1 ? 'any' : 1}
                    value={pixelsPerSecond}
                    onChange={(event) => setPixelsPerSecond(Number(event.target.value))}
                  />
                </label>
                <button type="button" className="tl-icon-btn" title="适配时间轴宽度" aria-label="适配时间轴宽度" disabled={!totalDuration} onClick={fitSequence}><Scan size={14} /></button>
                {dockMode === 2 && (
                  <button type="button" className="tl-icon-btn tl-toggle-inspector" title="剪辑属性" aria-label="剪辑属性" aria-expanded={inspectorOpen}
                    onClick={() => { setPoolOpen(false); setInspectorOpen(!inspectorOpen) }}><SlidersHorizontal size={15} /></button>
                )}

                {directorProps && (
                  <button
                    type="button"
                    className={`tl-chip-btn tl-toggle-story${showDirector ? ' is-active' : ''}`}
                    data-testid="timeline-director-toggle" aria-expanded={showDirector} aria-label="分镜模板" title="分镜模板（不调用模型，不扣费）"
                    onClick={() => setShowDirector((open) => !open)}
                  >
                    <Clapperboard size={13} />
                    <span>分镜模板</span>
                  </button>
                )}

                <button
                  type="button"
                  className={`tl-icon-btn${showShortcuts ? ' is-active' : ''}`}
                  aria-label="快捷键速查 (?)"
                  aria-pressed={showShortcuts}
                  title="快捷键速查 (?)"
                  data-testid="timeline-shortcuts-btn"
                  onClick={() => setShowShortcuts((open) => !open)}
                >
                  <HelpCircle size={14} />
                </button>

                <button
                  type="button"
                  className="tl-icon-btn"
                  aria-label={dockMode === 2 ? '切换为共屏精剪' : '展开全屏多轨精剪'}
                  title={dockMode === 2 ? '切换为共屏精剪' : '展开全屏多轨精剪'}
                  data-testid="timeline-fullscreen-btn"
                  onClick={() => setDockMode(dockMode === 2 ? 1 : 2)}
                >
                  {dockMode === 2 ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                </button>

                {canRender && !isExporting && (
                  <select className="tl-seq-select" aria-label="成片分辨率" title={exportTitle} value={resolution}
                    onChange={(event) => setResolution(Number(event.target.value) as CompositionResolution)}>
                    {[480, 720, 1080].map((n) => <option key={n} value={n}>{n}p</option>)}
                  </select>
                )}
                {isExporting ? (
                  renderProgress
                ) : (
                  <button
                    type="button"
                    className="tl-primary-btn"
                    data-testid="timeline-export-btn"
                    title={exportTitle}
                    disabled={exportBlocked || !activeSequence || sortedClips.length === 0 || Boolean(exportLimit)}
                    onClick={handleExportClick}
                  >
                    <Download size={13} />
                    <span>{exportLabel}</span>
                  </button>
                )}
              </div>
            </header>

            {exportBanner}
            {exportLimit && !isExporting && (
              <div className="tl-encoding-note" role="note" data-testid="timeline-export-limit">{exportLimit}</div>
            )}
            {hold && (
              <div className="tl-hold" data-testid="timeline-short-take">
                <span>素材较短</span>
                <select className="tl-seq-select" aria-label="尾帧定格的镜头" value={hold.clipId}
                  onChange={(event) => {
                    const target = holds.find((item) => item.clipId === event.target.value)
                    if (!target) return
                    setSelection({ kind: 'clip', id: target.clipId })
                    playback.seek(target.positionSeconds)
                  }}>
                  {holds.map((item) => <option key={item.clipId} value={item.clipId}>
                    {sortedClips.find((clip) => clip.id === item.clipId)?.label} · 定格 {formatDurationShort(item.gapSeconds)}
                  </option>)}
                </select>
                {onCloseGap && <>
                  <button type="button" className="tl-chip-btn" title="裁去定格并从头连续排列镜头，关联字幕跟随"
                    onClick={() => onCloseGap(hold.clipId, 'snap-fill')}>吸附补齐全序列</button>
                  <button type="button" className="tl-chip-btn" title="裁去定格，后续镜头不顺延"
                    onClick={() => onCloseGap(hold.clipId, 'ripple-shift')}>仅裁此镜</button>
                </>}
              </div>
            )}

            <div className={`tl-workspace tl-workspace-mode-${dockMode}${poolOpen ? ' is-pool-open' : ''}${inspectorOpen ? ' is-inspector-open' : ''}`}>
              {dockMode === 2 && (
                <aside className="tl-pool" data-testid="timeline-shot-pool" aria-label="画布镜头池">
                  <div className="tl-pool-head">
                    <Layers size={14} />
                    <strong>镜头池（{poolItems.length}）</strong>
                  </div>
                  <div className="tl-pool-list">
                    {poolItems.length === 0 ? (
                      <p className="tl-pool-empty">画布中暂无可用视频或图片镜头节点。</p>
                    ) : (
                      poolItems.map((item) => (
                        <div key={item.nodeId} className={`tl-pool-card${selectedClip?.sourceNodeId === item.nodeId ? ' is-selected' : ''}`}>
                          <div className="tl-pool-preview">
                            {item.assetId
                              ? <TimelineThumbnail frames={frames} url={resolveMediaUrl?.(item.assetId, item.mediaKind)} video={item.mediaKind === 'video'} />
                              : <Film size={17} />}
                          </div>
                          <div className="tl-pool-card-info">
                            <strong title={item.label}>{item.label}</strong>
                            <small>
                              {!item.assetId ? '待补素材' : item.mediaKind === 'video' ? '视频' : '图片'}
                              {item.durationSeconds ? ` · ${formatDurationShort(item.durationSeconds)}` : ''}
                              {item.takeCount && item.takeCount > 1 ? ` · ${item.takeCount} 个镜次` : ''}
                            </small>
                            {item.updatedAt && <small>{formatCanvasDateTime(item.updatedAt)}</small>}
                          </div>
                          <div className="tl-pool-card-actions">
                            {onLocateNode && (
                              <button
                                type="button"
                                className="tl-icon-btn"
                                aria-label={`定位镜头 ${item.label}`}
                                title="定位画布节点"
                                onClick={() => locateSource(item.nodeId)}
                              >
                                <Crosshair size={13} />
                              </button>
                            )}
                            {onAddPoolItemToSequence && (
                              <button
                                type="button"
                                className="tl-chip-btn"
                                aria-label={`将 ${item.label} 加入时间轴`}
                                onClick={() => edit(() => onAddPoolItemToSequence(item))}
                              >
                                <Plus size={12} />
                                <span>入轨</span>
                              </button>
                            )}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </aside>
              )}

              <div className="tl-center-column">
                <div className="tl-monitor-slot">
                  <TimelineMonitor
                    variant="embedded"
                    onReviewClip={reviewClip}
                    sequence={activeSequence}
                    playback={playback}
                    resolveMediaUrl={resolveMediaUrl}
                    takesByClipId={takesByClipId}
                    onLocateNode={onLocateNode ? locateSource : undefined}
                  />
                </div>

                <div className="tl-tracks-viewport" data-testid="timeline-tracks-viewport" data-tool={tool}>
                  <div className="tl-track-headers">
                    <div className="tl-track-header tl-ruler-corner" title="时间标尺">每秒 {fps} 帧</div>
                    <div className="tl-track-header" data-track="subtitle"><Subtitles size={13} /><span>字幕轨</span></div>
                    <div className="tl-track-header" data-track="video"><Video size={13} /><span>视频轨</span></div>
                    <div className="tl-track-header" data-track="a1" title="附加配音。视频原声在片段属性中调整"><Music size={13} /><span>配音轨</span></div>
                    <div className="tl-track-header" data-track="a2"><Music size={13} /><span>配乐轨</span></div>
                  </div>

                  <div className="tl-tracks-scroll" ref={tracksRef} tabIndex={0} aria-label="横向浏览时间轴">
                    <div className="tl-tracks-canvas" style={{ width: `${timelineWidthPx}px`, minWidth: '100%' }}>
                      <div
                        className="tl-ruler"
                        data-testid="timeline-ruler"
                        onPointerDown={(event) => {
                          if (event.button !== 0 || !event.isPrimary) return
                          dockRootRef.current?.focus({ preventScroll: true })
                          event.currentTarget.setPointerCapture(event.pointerId)
                          scrubRef.current = { pointerId: event.pointerId, resume: playback.getState().playing }
                          playback.pause()
                          handleTrackSeek(event)
                        }}
                        onPointerMove={(event) => {
                          if (scrubRef.current?.pointerId === event.pointerId) handleTrackSeek(event)
                        }}
                        onPointerUp={(event) => {
                          if (scrubRef.current?.pointerId !== event.pointerId) return
                          handleTrackSeek(event)
                          if (scrubRef.current.resume) playback.play()
                          scrubRef.current = null
                        }}
                        onLostPointerCapture={() => { scrubRef.current = null }}
                      >
                        {rulerTicks.map((second) => (
                          <span
                            key={second}
                            className="tl-ruler-tick"
                            style={{ left: `${second * pixelsPerSecond}px` }}
                          >
                            {formatTimecode(second, fps)}
                          </span>
                        ))}
                      </div>

                      {/* 独立 60fps 播放头：通过 ref.style.transform 直接平移，避免 60fps React 重绘 */}
                      <div
                        ref={playheadRef}
                        className="tl-playhead"
                        data-testid="timeline-playhead"
                        style={{ transform: `translate3d(${Math.max(0, playback.getTime() * pixelsPerSecond)}px, 0, 0)` }}
                      >
                        <span className="tl-playhead-knob" />
                      </div>

                      {/* T 字幕轨 */}
                      <div className="tl-track-lane tl-lane-subtitle" data-testid="timeline-lane-subtitle" onClick={handleTrackSeek}>
                        {(activeSequence?.subtitles ?? []).map((subtitle) => {
                          const leftPx = subtitle.startSeconds * pixelsPerSecond
                          const widthPx = Math.max(1, subtitle.durationSeconds * pixelsPerSecond)
                          const selected = selection?.kind === 'subtitle' && selection.id === subtitle.id
                          const isEditing = editingSubtitleId === subtitle.id
                          return (
                            <div
                              key={subtitle.id}
                              className={`tl-subtitle-item${selected ? ' is-selected' : ''}`}
                              style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                              data-testid={`timeline-subtitle-${subtitle.id}`}
                              role="button" tabIndex={isEditing ? -1 : 0} aria-pressed={selected}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter' && !isEditing) handleSubtitleDoubleClick(subtitle)
                              }}
                              onClick={(event) => {
                                event.stopPropagation()
                                setSelection({ kind: 'subtitle', id: subtitle.id })
                                playback.seek(subtitle.startSeconds)
                              }}
                              onDoubleClick={(event) => {
                                event.stopPropagation()
                                handleSubtitleDoubleClick(subtitle)
                              }}
                              title="双击原地编辑字幕"
                            >
                              {isEditing ? (
                                <input
                                  type="text"
                                  className="tl-subtitle-inline-input" aria-label="字幕文字" maxLength={2000}
                                  value={subtitleDraft}
                                  autoFocus
                                  onClick={(event) => event.stopPropagation()}
                                  onChange={(event) => setSubtitleDraft(event.target.value)}
                                  onBlur={() => commitSubtitleEdit(subtitle.id)}
                                  onKeyDown={(event) => {
                                    event.stopPropagation()
                                    if (event.nativeEvent.isComposing) return
                                    if (event.key === 'Enter') commitSubtitleEdit(subtitle.id)
                                    else if (event.key === 'Escape') setEditingSubtitleId(null)
                                  }}
                                />
                              ) : (
                                <span className="tl-subtitle-text">{subtitle.text || '（双击输入字幕）'}</span>
                              )}
                            </div>
                          )
                        })}
                      </div>

                      {/* V 视频轨 */}
                      <div className="tl-track-lane tl-lane-video" data-testid="timeline-lane-video" onClick={handleTrackSeek}>
                        {sortedClips.map((clip, index) => {
                          const leftPx = clip.startSeconds * pixelsPerSecond
                          const widthPx = Math.max(1, clip.durationSeconds * pixelsPerSecond)
                          const selected = selection?.kind === 'clip' && selection.id === clip.id
                          const takes = takesByClipId?.[clip.id] ?? []
                          const transitionKind = clip.transitionOut?.kind ?? 'cut'
                          const hasNextClip = index < sortedClips.length - 1
                          return (
                            <div
                              key={clip.id}
                              className={`tl-clip-item${selected ? ' is-selected' : ''}${clip.assetId ? '' : ' is-animatic'}`}
                              style={{ left: `var(--edit-left, ${leftPx}px)`, width: `var(--edit-width, ${widthPx}px)` }}
                              data-testid={`timeline-clip-${clip.id}`}
                              data-compact={widthPx < 130 ? 'true' : undefined}
                              data-tiny={widthPx < 78 ? 'true' : undefined}
                              role="group"
                              aria-label={`${clip.label} · ${formatDurationShort(clip.durationSeconds)}${selected ? ' · 已选中' : ''}`}
                              title={`${clip.label} · ${formatDurationShort(clip.durationSeconds)}`}
                              tabIndex={0}
                              onKeyDown={(event) => {
                                if (event.target !== event.currentTarget) return
                                if (event.key === 'Enter') {
                                  event.preventDefault()
                                  setSelection({ kind: 'clip', id: clip.id })
                                  playback.seek(clip.startSeconds)
                                } else if (tool === 'slip') gesture.key(event, clip, 'slip')
                              }}
                              onPointerDown={(event) => {
                                const hit = (event.target as HTMLElement).closest('button')
                                const edge = hit?.dataset.edge
                                if (edge === 'in' || edge === 'out') gesture.begin(event, clip, edge)
                                else if (!hit && tool === 'slip') gesture.begin(event, clip, 'slip')
                                else if (!hit && tool === 'select' && event.pointerType !== 'touch') gesture.begin(event, clip, 'move')
                              }}
                              onPointerMove={gesture.move}
                              onPointerUp={(event) => {
                                if (gesture.end(event)) setSelection({ kind: 'clip', id: clip.id })
                              }}
                              onPointerCancel={gesture.cancel}
                              onLostPointerCapture={gesture.cancel}
                              onClick={(event) => handleClipClick(event, clip)}
                            >
                              {clip.assetId && (
                                <TimelineThumbnail frames={frames} video={clip.mediaKind === 'video'}
                                  url={resolveMediaUrl?.(clip.assetId, clip.mediaKind)} time={clip.trimInSeconds} />
                              )}
                              <div className="tl-clip-head">
                                <span className="tl-clip-title">{clip.label}</span>
                                <div className="tl-clip-badges">
                                  {clip.sourceNodeId && onLocateNode && (
                                    <button
                                      type="button"
                                      className="tl-clip-micro-btn"
                                      aria-label={`定位源节点 ${clip.label}`}
                                      title="居中高亮画布源节点"
                                      onClick={(event) => {
                                        event.stopPropagation()
                                        locateSource(clip.sourceNodeId!)
                                      }}
                                    >
                                      <Crosshair size={11} />
                                    </button>
                                  )}
                                  {takes.length > 0 && (
                                    <button
                                      type="button"
                                      className="tl-take-trigger"
                                      aria-haspopup="menu"
                                      data-testid={`timeline-take-trigger-${clip.id}`}
                                      aria-label={`切换 ${clip.label} 的镜次`}
                                      aria-expanded={openTakeMenuClipId === clip.id}
                                      onClick={(event) => {
                                        event.stopPropagation()
                                        takeTriggerRef.current = event.currentTarget
                                        setSelection({ kind: 'clip', id: clip.id })
                                        playback.seek(clip.startSeconds)
                                        setOpenTakeMenuClipId((prev) => (prev === clip.id ? null : clip.id))
                                      }}
                                    >
                                      镜次 ▾
                                    </button>
                                  )}
                                </div>
                              </div>

                              <div className="tl-clip-meta">
                                <span>{formatDurationShort(clip.durationSeconds)}</span>
                                {!clip.assetId && <em>{takes.length ? '请选择镜次' : '缺少素材'}</em>}
                                {clip.borrowed && <em>不另扣费</em>}
                              </div>

                              {selected && tool === 'select' && onUpdateClip && (['in', 'out'] as const).map((edge) => (
                                <button key={edge} type="button" className="tl-trim" data-edge={edge}
                                  aria-label={`调整${clip.label}的${edge === 'in' ? '入点' : '出点'}`}
                                  title="拖动或按左右方向键调整，Shift 调整十帧"
                                  onKeyDown={(event) => gesture.key(event, clip, edge)}
                                  onClick={(event) => event.stopPropagation()} />
                              ))}
                              {openTakeMenuClipId === clip.id && takes.length > 0 && (
                                <div
                                  ref={takeMenuRef}
                                  className="tl-take-menu"
                                  onKeyDown={navigateTakes}
                                  aria-label={`${clip.label}的镜次`}
                                  role="menu"
                                  data-testid={`timeline-take-menu-${clip.id}`}
                                  onClick={(event) => event.stopPropagation()}
                                >
                                  {takes.map((take) => (
                                    <button
                                      key={take.takeId}
                                      type="button"
                                      role="menuitemradio"
                                      tabIndex={-1}
                                      aria-checked={take.active ?? take.takeId === clip.takeId}
                                      className={(take.active ?? take.takeId === clip.takeId) ? 'is-active' : ''}
                                      onClick={() => {
                                        onSwitchTake?.(clip.id, take.takeId)
                                        closeTakeMenu()
                                      }}
                                    >
                                      <strong>{take.label}</strong>
                                      <small>
                                        {take.durationSeconds ? `${take.durationSeconds.toFixed(1)}s` : ''}
                                        {take.createdAt ? ` · ${formatCanvasDateTime(take.createdAt)}` : ''}
                                      </small>
                                    </button>
                                  ))}
                                </div>
                              )}

                              {hasNextClip && (
                                <button
                                  type="button"
                                  className={`tl-transition-pill${transitionKind !== 'cut' ? ' is-active' : ''}`}
                                  data-testid={`timeline-transition-${clip.id}`}
                                  aria-label={`切换 ${clip.label} 的转场（当前：${transitionKindLabels[transitionKind]}）`}
                                  title={`转场：${transitionKindLabels[transitionKind]}（点击切换）`}
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    const nextKind = nextTransitionKind(transitionKind)
                                    onUpdateClip?.(clip.id, {
                                      transitionOut: {
                                        kind: nextKind,
                                        durationSeconds: nextKind === 'cut' ? 0 : 0.5,
                                      },
                                    })
                                  }}
                                >
                                  ◇
                                </button>
                              )}
                            </div>
                          )
                        })}

                        {gaps.map((gap) => (
                          <span key={`${gap.clipId}-${gap.positionSeconds}`}
                            className={gap.afterClipId ? 'tl-interval' : 'tl-held-tail'}
                            style={{ left: gap.positionSeconds * pixelsPerSecond, width: gap.gapSeconds * pixelsPerSecond }}
                            data-testid={`timeline-gap-${gap.clipId}`} aria-hidden="true">
                            {gap.afterClipId && gap.gapSeconds * pixelsPerSecond >= 38 && formatDurationShort(gap.gapSeconds)}
                          </span>
                        ))}
                      </div>

                      {/* A1 配音轨 */}
                      <div className="tl-track-lane tl-lane-audio" data-testid="timeline-lane-a1" onClick={handleTrackSeek}>
                        {voiceClips.map((audio) => {
                          const leftPx = audio.startSeconds * pixelsPerSecond
                          const widthPx = Math.max(1, audio.durationSeconds * pixelsPerSecond)
                          const selected = selection?.kind === 'audio' && selection.id === audio.id
                          return (
                            <div
                              key={audio.id}
                              role="button" tabIndex={0} aria-pressed={selected}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                  setSelection({ kind: 'audio', id: audio.id })
                                  playback.seek(audio.startSeconds)
                                }
                              }}
                              className={`tl-audio-item is-voice${selected ? ' is-selected' : ''}${audio.muted ? ' is-muted' : ''}`}
                              style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                              onClick={(event) => {
                                event.stopPropagation()
                                setSelection({ kind: 'audio', id: audio.id })
                                playback.seek(audio.startSeconds)
                              }}
                            >
                              <span>{audio.label}</span>
                              <small>{Math.round(audio.gain * 100)}%</small>
                            </div>
                          )
                        })}
                      </div>

                      {/* A2 配乐轨 */}
                      <div className="tl-track-lane tl-lane-audio" data-testid="timeline-lane-a2" onClick={handleTrackSeek}>
                        {musicClips.map((audio) => {
                          const leftPx = audio.startSeconds * pixelsPerSecond
                          const widthPx = Math.max(1, audio.durationSeconds * pixelsPerSecond)
                          const selected = selection?.kind === 'audio' && selection.id === audio.id
                          return (
                            <div
                              key={audio.id}
                              role="button" tabIndex={0} aria-pressed={selected}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                  setSelection({ kind: 'audio', id: audio.id })
                                  playback.seek(audio.startSeconds)
                                }
                              }}
                              className={`tl-audio-item is-music${selected ? ' is-selected' : ''}${audio.muted ? ' is-muted' : ''}`}
                              style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                              onClick={(event) => {
                                event.stopPropagation()
                                setSelection({ kind: 'audio', id: audio.id })
                                playback.seek(audio.startSeconds)
                              }}
                            >
                              <span>{audio.label}</span>
                              <small>{Math.round(audio.gain * 100)}%</small>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {dockMode === 2 && (
                <TimelineInspector
                  key={JSON.stringify([activeSequence?.id, selection?.kind, selection?.id])}
                  sequence={activeSequence}
                  selection={selection}
                  takesByClipId={takesByClipId}
                  exportState={exportState}
                  onUpdateClip={onUpdateClip}
                  onSwitchTake={onSwitchTake}
                  onDeleteClip={onDeleteClip}
                  onLocateNode={onLocateNode ? locateSource : undefined}
                  onUpdateSubtitle={onUpdateSubtitle}
                  onDeleteSubtitle={onDeleteSubtitle}
                  onUpdateAudioClip={onUpdateAudioClip}
                  onDeleteAudioClip={onDeleteAudioClip}
                  onUpdateSequenceMeta={activeSequence
                    ? (patch) => onUpdateSequenceMeta?.(activeSequence.id, patch)
                    : undefined}
                />
              )}
            </div>
          </div>
        )}

        {showShortcuts && (
          <div className="tl-shortcuts-popover" role="dialog" aria-label="时间轴快捷键速查" data-testid="timeline-shortcuts-popover">
            <header>
              <strong>时间轴快捷键</strong>
              <button type="button" className="tl-icon-btn" aria-label="关闭快捷键面板" onClick={() => setShowShortcuts(false)}>
                <X size={13} />
              </button>
            </header>
            <dl>
              {timelineShortcutLegend.map((entry) => (
                <div key={entry.keys}>
                  <dt><kbd>{entry.keys}</kbd></dt>
                  <dd>{entry.label}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
      </section>
    </>
  )
}
