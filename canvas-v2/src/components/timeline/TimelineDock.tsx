import {
  useCallback,
  useEffect,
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
  resolveTimelineKeyboardAction,
  serializeTimelinePlaybackState,
  timelineDockModeLabels,
  timelineShortcutLegend,
  transitionKindLabels,
  type PersistedTimelineAudioClip,
  type PersistedTimelineClip,
  type PersistedTimelineSubtitle,
  type PersistedWorkflowSequence,
  type TimelineAspectRatio,
  type TimelineDockMode,
  type TimelineExportState,
  type TimelinePlaybackController,
  type TimelinePoolItem,
  type TimelineSelection,
  type TimelineTakeOption,
  type TimelineTool,
} from './timeline-dock-types'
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
  directorProps?: Omit<AiDirectorBarProps, 'open' | 'onClose'>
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
  onStartExport?: (sequence: PersistedWorkflowSequence) => void
  onCancelExport?: () => void
}

const defaultPixelsPerSecond = 64
const minPixelsPerSecond = 24
const maxPixelsPerSecond = 160

function buildRulerTicks(totalSeconds: number, pixelsPerSecond: number): number[] {
  const step = pixelsPerSecond >= 110 ? 1 : pixelsPerSecond >= 52 ? 2 : 5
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
}: TimelineDockProps) {
  const [uncontrolledMode, setUncontrolledMode] = useState<TimelineDockMode>(initialMode)
  const dockMode = controlledMode ?? uncontrolledMode
  const [splitHeightPercent, setSplitHeightPercent] = useState(36)
  const [tool, setTool] = useState<TimelineTool>('select')
  const [snapping, setSnapping] = useState(true)
  const [pixelsPerSecond, setPixelsPerSecond] = useState(defaultPixelsPerSecond)
  const [selection, setSelection] = useState<TimelineSelection>(null)
  const [openTakeMenuClipId, setOpenTakeMenuClipId] = useState<string | null>(null)
  const [editingSubtitleId, setEditingSubtitleId] = useState<string | null>(null)
  const [subtitleDraft, setSubtitleDraft] = useState('')
  // 客户没亲手开关过时，只在成片里有镜头时才浮出监视器：空序列的占位小窗盖在画布右下角，
  // 小屏（1024×768）上还会压住别的入口，没有可预览的东西就不该替客户弹出来。
  const [pipPreference, setPipPreference] = useState<boolean | null>(null)
  const [showDirector, setShowDirector] = useState(false)
  const [showShortcuts, setShowShortcuts] = useState(false)
  const [exportNotice, setExportNotice] = useState<string | null>(null)

  const activeSequence = useMemo(
    () => sequences.find((seq) => seq.id === activeSequenceId) ?? sequences[0] ?? null,
    [activeSequenceId, sequences],
  )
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
  const resizeDragRef = useRef<{ startY: number; startHeightPx: number; viewportH: number; moved: boolean } | null>(null)
  const dockRootRef = useRef<HTMLElement | null>(null)

  const fps = activeSequence?.fps ?? 30
  const gaps = useMemo(() => detectClipGaps(activeSequence?.clips ?? []), [activeSequence])
  const sortedClips = useMemo(
    () => [...(activeSequence?.clips ?? [])].sort((left, right) => left.startSeconds - right.startSeconds),
    [activeSequence],
  )
  const rulerTicks = useMemo(() => buildRulerTicks(totalDuration, pixelsPerSecond), [totalDuration, pixelsPerSecond])
  const timelineWidthPx = Math.max(640, (rulerTicks[rulerTicks.length - 1] ?? 20) * pixelsPerSecond + 80)

  const setDockMode = useCallback((next: TimelineDockMode) => {
    if (controlledMode === undefined) setUncontrolledMode(next)
    onModeChange?.(next)
  }, [controlledMode, onModeChange])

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
  }, [fps, pixelsPerSecond, playback])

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
  }, [dockMode, fps, handleDeleteSelected, onRedo, onUndo, playback, selection, setDockMode])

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
    const rect = event.currentTarget.getBoundingClientRect()
    const offsetX = Math.max(0, event.clientX - rect.left)
    const rawSeconds = offsetX / pixelsPerSecond
    const snapped = snapping ? Math.round(rawSeconds * 10) / 10 : rawSeconds
    playback.seek(snapped)
  }

  function handleClipClick(event: ReactMouseEvent<HTMLDivElement>, clip: PersistedTimelineClip): void {
    event.stopPropagation()
    if (tool === 'razor' && onSplitClip) {
      const rect = event.currentTarget.getBoundingClientRect()
      const localRatio = rect.width > 0 ? Math.min(0.95, Math.max(0.05, (event.clientX - rect.left) / rect.width)) : 0.5
      const cutAt = Math.round((clip.startSeconds + clip.durationSeconds * localRatio) * 100) / 100
      onSplitClip(clip.id, cutAt)
      return
    }
    setSelection({ kind: 'clip', id: clip.id })
    setOpenTakeMenuClipId(null)
    if (clip.sourceNodeId) onLocateNode?.(clip.sourceNodeId)
  }

  function handleSubtitleDoubleClick(subtitle: PersistedTimelineSubtitle): void {
    setSelection({ kind: 'subtitle', id: subtitle.id })
    setEditingSubtitleId(subtitle.id)
    setSubtitleDraft(subtitle.text)
  }

  function commitSubtitleEdit(subtitleId: string): void {
    onUpdateSubtitle?.(subtitleId, { text: subtitleDraft })
    setEditingSubtitleId(null)
  }

  function handleExportClick(): void {
    if (!activeSequence) return
    if (!localComposeEnabled) {
      setExportNotice('当前版本暂未开启本地流式成片导出，请升级桌面客户端或在原视频剪辑页导出。')
      return
    }
    setExportNotice(null)
    onStartExport?.(activeSequence)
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

  return (
    <>
      {directorProps && (
        <AiDirectorBar
          {...directorProps}
          open={showDirector}
          onClose={() => setShowDirector(false)}
        />
      )}

      {dockMode === 0 && showPip && (
        <TimelineMonitor
          variant="pip"
          sequence={activeSequence}
          playback={playback}
          resolveMediaUrl={resolveMediaUrl}
          onExpandToSplit={() => setDockMode(1)}
          onClosePip={() => setPipPreference(false)}
          onLocateNode={onLocateNode}
        />
      )}

      <section
        ref={dockRootRef}
        className={`tl-dock tl-dock-mode-${dockMode}${lowEnd ? ' is-low-end' : ''}`}
        style={dockStyle}
        tabIndex={0}
        data-testid="timeline-dock"
        data-dock-mode={dockMode}
        aria-label={`底部时间轴工作区（${timelineDockModeLabels[dockMode]}）`}
        onKeyDown={handleDockKeyDown}
      >
        <div
          className="tl-resize-handle"
          role="separator"
          aria-orientation="horizontal"
          aria-label="拖拽调整时间轴高度，双击快速切换三态"
          title="拖拽调整高度 · 双击切换三态（极简 / 共屏 / 全屏）"
          data-testid="timeline-resize-handle"
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onDoubleClick={handleResizeDoubleClick}
        >
          <span className="tl-resize-pill" />
        </div>

        {dockMode === 0 ? (
          <div className="tl-mini-bar" data-testid="timeline-mini-bar">
            <div className="tl-mini-left">
              <button
                type="button"
                className="tl-icon-btn"
                aria-label="展开共屏精剪"
                title="展开共屏精剪 (Tab)"
                data-testid="timeline-expand-btn"
                onClick={() => setDockMode(1)}
              >
                <ChevronUp size={15} />
              </button>

              {sequences.length > 0 ? (
                <select
                  className="tl-seq-select"
                  aria-label="切换时间轴序列"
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
                  title="新建序列"
                  onClick={onCreateSequence}
                >
                  <Plus size={14} />
                </button>
              )}

              <div className="tl-mini-reel" aria-label="成片胶片预览条">
                {sortedClips.length === 0 ? (
                  <span className="tl-mini-reel-empty">暂无镜头 · 从画布加入或唤起 AI 导演</span>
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
                  className="tl-chip-btn is-active"
                  data-testid="timeline-add-selected-btn"
                  onClick={onAddSelectedNodesToSequence}
                >
                  <Plus size={13} />
                  <span>加入时间轴（{selectedCanvasItems.length}）</span>
                </button>
              )}
              {directorProps && (
                <button
                  type="button"
                  className={`tl-chip-btn${showDirector ? ' is-active' : ''}`}
                  data-testid="timeline-director-toggle"
                  onClick={() => setShowDirector((open) => !open)}
                >
                  <Clapperboard size={13} />
                  <span>AI 导演</span>
                </button>
              )}
              <button
                type="button"
                className={`tl-icon-btn${showPip ? ' is-active' : ''}`}
                aria-label={showPip ? '隐藏悬浮监视器' : '显示悬浮监视器'}
                aria-pressed={showPip}
                title="悬浮监视器 (PiP)"
                onClick={() => setPipPreference(!showPip)}
              >
                <PictureInPicture2 size={14} />
              </button>
              <button
                type="button"
                className="tl-primary-btn"
                data-testid="timeline-export-btn"
                disabled={!activeSequence || sortedClips.length === 0 || isExporting}
                onClick={handleExportClick}
              >
                <Download size={13} />
                <span>{isExporting ? `导出 ${Math.round((exportState?.progress ?? 0) * 100)}%` : '导出成片'}</span>
              </button>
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
                <select
                  className="tl-seq-select"
                  aria-label="切换时间轴序列"
                  value={activeSequence?.id ?? ''}
                  onChange={(event) => onSelectSequence?.(event.target.value)}
                >
                  {sequences.map((seq) => (
                    <option key={seq.id} value={seq.id}>
                      {seq.name} · {seq.aspectRatio} · {seq.fps}fps
                    </option>
                  ))}
                </select>
                {onCreateSequence && (
                  <button type="button" className="tl-icon-btn" aria-label="新建序列" title="新建序列" onClick={onCreateSequence}>
                    <Plus size={14} />
                  </button>
                )}
              </div>

              <div className="tl-toolbar-group" role="toolbar" aria-label="剪辑工具">
                <button
                  type="button"
                  className={`tl-tool-btn${tool === 'select' ? ' is-active' : ''}`}
                  aria-pressed={tool === 'select'}
                  data-testid="tool-select"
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
                  data-testid="tool-razor"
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
                  data-testid="tool-slip"
                  title="滑移入出点 (S)"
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
                    className="tl-chip-btn is-active"
                    data-testid="timeline-add-selected-btn"
                    onClick={onAddSelectedNodesToSequence}
                  >
                    <Plus size={13} />
                    <span>加入选中镜头（{selectedCanvasItems.length}）</span>
                  </button>
                )}
                {onAddSubtitle && (
                  <button
                    type="button"
                    className="tl-chip-btn"
                    title="在当前播放头添加字幕"
                    onClick={() => onAddSubtitle(playback.getTime())}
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
                    min={minPixelsPerSecond}
                    max={maxPixelsPerSecond}
                    step={4}
                    value={pixelsPerSecond}
                    onChange={(event) => setPixelsPerSecond(Number(event.target.value))}
                  />
                </label>

                {directorProps && (
                  <button
                    type="button"
                    className={`tl-chip-btn${showDirector ? ' is-active' : ''}`}
                    data-testid="timeline-director-toggle"
                    onClick={() => setShowDirector((open) => !open)}
                  >
                    <Clapperboard size={13} />
                    <span>AI 导演</span>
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

                {isExporting ? (
                  <div className="tl-export-progress" data-testid="timeline-export-progress">
                    <span>{exportState?.stageLabel ?? '流式导出中'} {Math.round((exportState?.progress ?? 0) * 100)}%</span>
                    {onCancelExport && (
                      <button type="button" className="tl-chip-btn" onClick={onCancelExport}>取消</button>
                    )}
                  </div>
                ) : (
                  <button
                    type="button"
                    className="tl-primary-btn"
                    data-testid="timeline-export-btn"
                    disabled={!activeSequence || sortedClips.length === 0}
                    onClick={handleExportClick}
                  >
                    <Download size={13} />
                    <span>导出成片</span>
                  </button>
                )}
              </div>
            </header>

            {(exportNotice || exportState?.status === 'failed' || exportState?.status === 'succeeded') && (
              <div
                className={`tl-status-banner${exportState?.status === 'failed' || exportNotice ? ' is-warn' : ' is-ok'}`}
                role="status"
              >
                <span>
                  {exportNotice
                    ?? (exportState?.status === 'failed'
                      ? (exportState.errorMessage ?? '成片导出失败，请重试')
                      : `成片已存入作品库${exportState?.exportedAt ? `（${formatCanvasDateTime(exportState.exportedAt)}）` : ''}`)}
                </span>
                {exportNotice && (
                  <button type="button" className="tl-icon-btn" aria-label="关闭提示" onClick={() => setExportNotice(null)}>
                    <X size={12} />
                  </button>
                )}
              </div>
            )}

            <div className={`tl-workspace tl-workspace-mode-${dockMode}`}>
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
                        <div key={item.nodeId} className="tl-pool-card">
                          <div className="tl-pool-card-info">
                            <strong>{item.label}</strong>
                            <small>
                              {item.mediaKind === 'video' ? '视频' : '图片'}
                              {item.durationSeconds ? ` · ${formatDurationShort(item.durationSeconds)}` : ''}
                              {item.takeCount && item.takeCount > 1 ? ` · ${item.takeCount} 个版本` : ''}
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
                                onClick={() => onLocateNode(item.nodeId)}
                              >
                                <Crosshair size={13} />
                              </button>
                            )}
                            {onAddPoolItemToSequence && (
                              <button
                                type="button"
                                className="tl-chip-btn"
                                aria-label={`将 ${item.label} 加入时间轴`}
                                onClick={() => onAddPoolItemToSequence(item)}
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
                    sequence={activeSequence}
                    playback={playback}
                    resolveMediaUrl={resolveMediaUrl}
                    onLocateNode={onLocateNode}
                  />
                </div>

                <div className="tl-tracks-viewport" data-testid="timeline-tracks-viewport">
                  <div className="tl-track-headers">
                    <div className="tl-track-header tl-ruler-corner">时间标尺</div>
                    <div className="tl-track-header" data-track="subtitle"><Subtitles size={13} /><span>T 字幕</span></div>
                    <div className="tl-track-header" data-track="video"><Video size={13} /><span>V 视频</span></div>
                    <div className="tl-track-header" data-track="a1"><Music size={13} /><span>A1 原声</span></div>
                    <div className="tl-track-header" data-track="a2"><Music size={13} /><span>A2 配乐</span></div>
                  </div>

                  <div className="tl-tracks-scroll">
                    <div className="tl-tracks-canvas" style={{ width: `${timelineWidthPx}px` }}>
                      <div
                        className="tl-ruler"
                        data-testid="timeline-ruler"
                        onClick={handleTrackSeek}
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
                          const widthPx = Math.max(44, subtitle.durationSeconds * pixelsPerSecond)
                          const selected = selection?.kind === 'subtitle' && selection.id === subtitle.id
                          const isEditing = editingSubtitleId === subtitle.id
                          return (
                            <div
                              key={subtitle.id}
                              className={`tl-subtitle-item${selected ? ' is-selected' : ''}`}
                              style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                              data-testid={`timeline-subtitle-${subtitle.id}`}
                              onClick={(event) => {
                                event.stopPropagation()
                                setSelection({ kind: 'subtitle', id: subtitle.id })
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
                                  className="tl-subtitle-inline-input"
                                  value={subtitleDraft}
                                  autoFocus
                                  onClick={(event) => event.stopPropagation()}
                                  onChange={(event) => setSubtitleDraft(event.target.value)}
                                  onBlur={() => commitSubtitleEdit(subtitle.id)}
                                  onKeyDown={(event) => {
                                    event.stopPropagation()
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
                          const widthPx = Math.max(54, clip.durationSeconds * pixelsPerSecond)
                          const selected = selection?.kind === 'clip' && selection.id === clip.id
                          const takes = takesByClipId?.[clip.id] ?? []
                          const transitionKind = clip.transitionOut?.kind ?? 'cut'
                          const hasNextClip = index < sortedClips.length - 1
                          return (
                            <div
                              key={clip.id}
                              className={`tl-clip-item${selected ? ' is-selected' : ''}${clip.assetId ? '' : ' is-animatic'}`}
                              style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                              data-testid={`timeline-clip-${clip.id}`}
                              onClick={(event) => handleClipClick(event, clip)}
                            >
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
                                        onLocateNode(clip.sourceNodeId!)
                                      }}
                                    >
                                      <Crosshair size={11} />
                                    </button>
                                  )}
                                  {takes.length > 0 && (
                                    <button
                                      type="button"
                                      className="tl-take-trigger"
                                      data-testid={`timeline-take-trigger-${clip.id}`}
                                      aria-label={`切换 ${clip.label} 的 Take 版本`}
                                      aria-expanded={openTakeMenuClipId === clip.id}
                                      onClick={(event) => {
                                        event.stopPropagation()
                                        setOpenTakeMenuClipId((prev) => (prev === clip.id ? null : clip.id))
                                      }}
                                    >
                                      Take ▾
                                    </button>
                                  )}
                                </div>
                              </div>

                              <div className="tl-clip-meta">
                                <span>{formatDurationShort(clip.durationSeconds)}</span>
                                {!clip.assetId && <em>Animatic</em>}
                                {clip.borrowed && <em>免扣</em>}
                              </div>

                              {openTakeMenuClipId === clip.id && takes.length > 0 && (
                                <div
                                  className="tl-take-menu"
                                  role="menu"
                                  data-testid={`timeline-take-menu-${clip.id}`}
                                  onClick={(event) => event.stopPropagation()}
                                >
                                  {takes.map((take) => (
                                    <button
                                      key={take.takeId}
                                      type="button"
                                      role="menuitemradio"
                                      aria-checked={take.takeId === clip.takeId || Boolean(take.active)}
                                      className={take.takeId === clip.takeId ? 'is-active' : ''}
                                      onClick={() => {
                                        onSwitchTake?.(clip.id, take.takeId)
                                        setOpenTakeMenuClipId(null)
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
                                  aria-label={`切换 ${clip.label} 接缝转场（当前：${transitionKindLabels[transitionKind]}）`}
                                  title={`接缝转场：${transitionKindLabels[transitionKind]}（点击切换）`}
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
                          <div
                            key={`${gap.clipId}-${gap.positionSeconds}`}
                            className="tl-gap-chip"
                            style={{ left: `${gap.positionSeconds * pixelsPerSecond}px` }}
                            data-testid={`timeline-gap-${gap.clipId}`}
                            onClick={(event) => event.stopPropagation()}
                          >
                            <span>缺口 {gap.gapSeconds.toFixed(1)}s</span>
                            {onCloseGap && (
                              <>
                                <button
                                  type="button"
                                  className="tl-gap-btn"
                                  onClick={() => onCloseGap(gap.clipId, 'snap-fill')}
                                >
                                  吸附补齐
                                </button>
                                <button
                                  type="button"
                                  className="tl-gap-btn"
                                  onClick={() => onCloseGap(gap.clipId, 'ripple-shift')}
                                >
                                  顺延
                                </button>
                              </>
                            )}
                          </div>
                        ))}
                      </div>

                      {/* A1 原声轨 */}
                      <div className="tl-track-lane tl-lane-audio" data-testid="timeline-lane-a1" onClick={handleTrackSeek}>
                        {voiceClips.map((audio) => {
                          const leftPx = audio.startSeconds * pixelsPerSecond
                          const widthPx = Math.max(44, audio.durationSeconds * pixelsPerSecond)
                          const selected = selection?.kind === 'audio' && selection.id === audio.id
                          return (
                            <div
                              key={audio.id}
                              className={`tl-audio-item is-voice${selected ? ' is-selected' : ''}${audio.muted ? ' is-muted' : ''}`}
                              style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                              onClick={(event) => {
                                event.stopPropagation()
                                setSelection({ kind: 'audio', id: audio.id })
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
                          const widthPx = Math.max(44, audio.durationSeconds * pixelsPerSecond)
                          const selected = selection?.kind === 'audio' && selection.id === audio.id
                          return (
                            <div
                              key={audio.id}
                              className={`tl-audio-item is-music${selected ? ' is-selected' : ''}${audio.muted ? ' is-muted' : ''}`}
                              style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                              onClick={(event) => {
                                event.stopPropagation()
                                setSelection({ kind: 'audio', id: audio.id })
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
                  sequence={activeSequence}
                  selection={selection}
                  takesByClipId={takesByClipId}
                  exportState={exportState}
                  onUpdateClip={onUpdateClip}
                  onSwitchTake={onSwitchTake}
                  onDeleteClip={onDeleteClip}
                  onLocateNode={onLocateNode}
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
