import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Node } from '@xyflow/react'
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clapperboard,
  Crosshair,
  Diamond,
  Film,
  Magnet,
  Maximize2,
  Minimize2,
  MousePointer2,
  Music,
  Pause,
  Play,
  Plus,
  Scissors,
  Sparkles,
  Trash2,
  Type,
  Volume2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { drawWaveformCanvas, getArtThumbnailUrl } from './frame-renderer'
import { InspectorPanel } from './InspectorPanel'
import {
  formatShortDuration,
  formatTimecode,
  getActiveTake,
  getClipGapDuration,
  getEffectiveClipDuration,
  getSequenceTotalDuration,
} from './mock-data'
import { MonitorPanel } from './MonitorPanel'
import type {
  SequenceId,
  SequenceTrackData,
  ShotNodeData,
  StudioNodeData,
  StudioViewMode,
  SubtitlePosition,
  TimelineClip,
  TimelineTool,
  TransitionType,
} from './types'

interface WaveformStripProps {
  seed: number
  widthPx: number
  heightPx: number
  color: string
  gainPercent: number
  fadeOutRatio?: number
  speechStyle?: boolean
}

function WaveformStrip({
  seed,
  widthPx,
  heightPx,
  color,
  gainPercent,
  fadeOutRatio = 0,
  speechStyle = false,
}: WaveformStripProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const safeWidth = Math.max(40, Math.round(widthPx))

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    canvas.width = safeWidth
    canvas.height = heightPx
    drawWaveformCanvas(canvas, seed, color, {
      gainPercent,
      fadeOutRatio,
      speechStyle,
    })
  }, [color, fadeOutRatio, gainPercent, heightPx, safeWidth, seed, speechStyle])

  return <canvas ref={canvasRef} className="waveform-canvas" style={{ width: `${safeWidth}px`, height: `${heightPx}px` }} />
}

export interface TimelineDockProps {
  viewMode: StudioViewMode
  onChangeViewMode: (mode: StudioViewMode) => void
  dockHeight: number
  onResizeDockHeight: (height: number) => void
  sequences: Record<SequenceId, SequenceTrackData>
  activeSequenceId: SequenceId
  onChangeSequenceId: (id: SequenceId) => void
  playhead: number
  isPlaying: boolean
  playbackRate?: number
  muted?: boolean
  loopEnabled?: boolean
  onTogglePlay: () => void
  onSeek: (nextTime: number) => void
  onCyclePlaybackRate: () => void
  onToggleMute: () => void
  onToggleLoop: () => void
  selectedClipId: string | null
  onSelectClip: (clipId: string, nodeId: string, clipStartSec: number) => void
  activeTool: TimelineTool
  onChangeTool: (tool: TimelineTool) => void
  snapEnabled: boolean
  onToggleSnap: () => void
  onSelectClipTake: (clipId: string, takeId: string) => void
  onCloseGap: (clipId: string) => void
  onBeginClipEdit: (label: string) => void
  onUpdateClip: (clipId: string, updater: (clip: TimelineClip) => TimelineClip) => void
  onSplitClipAt: (clipId: string, splitOffsetInSlot: number) => void
  onReorderClip: (fromIndex: number, toIndex: number) => void
  onDeleteClip: (clipId: string) => void
  onChangeTransition: (clipId: string, nextType: TransitionType) => void
  onUpdateSequenceAudio: (patch: Partial<Pick<SequenceTrackData, 'bgmGain' | 'bgmFadeOutSec' | 'subtitlePosition'>>) => void
  canvasNodes: Array<Node<StudioNodeData>>
  onAddNodeToTimeline: (nodeId: string) => void
  onFocusCanvasNode: (nodeId: string) => void
}

function transitionShortText(type: TransitionType): string {
  if (type === 'dissolve') return '叠化 0.4s'
  if (type === 'fadeBlack') return '闪黑 0.4s'
  return '硬切'
}

interface PortalPopoverState {
  clipId: string
  left: number
  bottom: number
}

function computePortalPosition(rect: DOMRect, popoverWidth: number, align: 'right' | 'center'): { left: number; bottom: number } {
  const margin = 12
  const rawLeft =
    align === 'right'
      ? rect.right - popoverWidth
      : rect.left + rect.width / 2 - popoverWidth / 2
  const maxLeft = Math.max(margin, window.innerWidth - popoverWidth - margin)
  const left = Math.min(maxLeft, Math.max(margin, Math.round(rawLeft)))
  const bottom = Math.max(margin, Math.round(window.innerHeight - rect.top + 8))
  return { left, bottom }
}

export function TimelineDock({
  viewMode,
  onChangeViewMode,
  dockHeight,
  onResizeDockHeight,
  sequences,
  activeSequenceId,
  onChangeSequenceId,
  playhead,
  isPlaying,
  playbackRate = 1,
  muted = false,
  loopEnabled = true,
  onTogglePlay,
  onSeek,
  onCyclePlaybackRate,
  onToggleMute,
  onToggleLoop,
  selectedClipId,
  onSelectClip,
  activeTool,
  onChangeTool,
  snapEnabled,
  onToggleSnap,
  onSelectClipTake,
  onCloseGap,
  onBeginClipEdit,
  onUpdateClip,
  onSplitClipAt,
  onReorderClip,
  onDeleteClip,
  onChangeTransition,
  onUpdateSequenceAudio,
  canvasNodes,
  onAddNodeToTimeline,
  onFocusCanvasNode,
}: TimelineDockProps) {
  const sequence = sequences[activeSequenceId]
  const [pxPerSec, setPxPerSec] = useState(52)
  const [openTakePop, setOpenTakePop] = useState<PortalPopoverState | null>(null)
  const [openSeamPop, setOpenSeamPop] = useState<PortalPopoverState | null>(null)
  const [dragFromIdx, setDragFromIdx] = useState<number | null>(null)
  const [dropIndicator, setDropIndicator] = useState<{ insertIndex: number; xPx: number } | null>(null)
  const dragFromIdxRef = useRef<number | null>(null)
  const dropIndicatorRef = useRef<{ insertIndex: number; xPx: number } | null>(null)
  const [editingSubClipId, setEditingSubClipId] = useState<string | null>(null)
  const [editingSubOrigin, setEditingSubOrigin] = useState('')
  const [poolCollapsed, setPoolCollapsed] = useState(() => window.innerWidth <= 1180)
  const [isResizingDock, setIsResizingDock] = useState(false)
  const [bladeHoverX, setBladeHoverX] = useState<{ clipId: string; localX: number } | null>(null)
  const tracksScrollRef = useRef<HTMLDivElement | null>(null)
  const rulerRef = useRef<HTMLDivElement | null>(null)

  const totalDuration = useMemo(() => getSequenceTotalDuration(sequence.clips), [sequence.clips])

  const clipLayouts = useMemo(() => {
    let cursor = 0
    return sequence.clips.map((clip, index) => {
      const startSec = cursor
      const endSec = cursor + clip.slotDuration
      cursor = endSec
      return { clip, index, startSec, endSec }
    })
  }, [sequence.clips])

  const selectedClip = useMemo(() => {
    return sequence.clips.find((item) => item.id === selectedClipId) ?? sequence.clips[0] ?? null
  }, [selectedClipId, sequence.clips])

  const shotNodes = useMemo(() => {
    return canvasNodes.filter((node): node is Node<ShotNodeData> => node.data.kind === 'shot')
  }, [canvasNodes])

  // 自动滚动跟随播放头，避免生成故事板或播放跳转到后段时播放头脱离可视区（B-06）
  useEffect(() => {
    const scroller = tracksScrollRef.current
    if (!scroller) return
    const targetPx = playhead * pxPerSec
    const viewLeft = scroller.scrollLeft
    const viewWidth = scroller.clientWidth
    if (viewWidth <= 0) return
    const rightEdge = viewLeft + viewWidth - 52
    const leftEdge = viewLeft + 24
    if (targetPx > rightEdge || targetPx < leftEdge) {
      const nextScroll = Math.max(0, Math.round(targetPx - viewWidth * 0.25))
      scroller.scrollTo({ left: nextScroll, behavior: isPlaying ? 'auto' : 'smooth' })
    }
  }, [isPlaying, playhead, pxPerSec])

  // Close popovers on outside click, Escape, scroll or resize
  useEffect(() => {
    if (!openTakePop && !openSeamPop) return
    function onDocDown(event: MouseEvent) {
      const el = event.target as HTMLElement | null
      if (el?.closest('.tl-popover') || el?.closest('.clip-take-btn') || el?.closest('.seam-diamond-btn')) return
      setOpenTakePop(null)
      setOpenSeamPop(null)
    }
    function onCloseOverlay() {
      setOpenTakePop(null)
      setOpenSeamPop(null)
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') onCloseOverlay()
    }
    const scroller = tracksScrollRef.current
    window.addEventListener('mousedown', onDocDown)
    window.addEventListener('resize', onCloseOverlay)
    window.addEventListener('keydown', onKeyDown)
    scroller?.addEventListener('scroll', onCloseOverlay)
    return () => {
      window.removeEventListener('mousedown', onDocDown)
      window.removeEventListener('resize', onCloseOverlay)
      window.removeEventListener('keydown', onKeyDown)
      scroller?.removeEventListener('scroll', onCloseOverlay)
    }
  }, [openSeamPop, openTakePop])

  const timelineContentWidth = Math.max(640, Math.round((totalDuration + 4) * pxPerSec))

  function startDockResize(event: React.MouseEvent<HTMLDivElement>) {
    if (viewMode !== 1) return
    event.preventDefault()
    const startY = event.clientY
    const startHeight = dockHeight
    setIsResizingDock(true)

    function onMove(moveEvent: MouseEvent) {
      const dy = startY - moveEvent.clientY
      const clamped = Math.min(540, Math.max(244, startHeight + dy))
      onResizeDockHeight(clamped)
    }

    function onUp() {
      setIsResizingDock(false)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  function scrubFromClientX(clientX: number) {
    const ruler = rulerRef.current
    if (!ruler) return
    const rect = ruler.getBoundingClientRect()
    const offsetX = Math.max(0, clientX - rect.left)
    let targetSec = offsetX / pxPerSec
    if (snapEnabled) {
      for (const layout of clipLayouts) {
        if (Math.abs(targetSec - layout.startSec) < 0.18) {
          targetSec = layout.startSec
          break
        }
        if (Math.abs(targetSec - layout.endSec) < 0.18) {
          targetSec = layout.endSec
          break
        }
      }
    }
    onSeek(Math.min(totalDuration, Math.max(0, Number(targetSec.toFixed(2)))))
  }

  function handleRulerMouseDown(event: React.MouseEvent<HTMLDivElement>) {
    event.preventDefault()
    scrubFromClientX(event.clientX)

    function onMove(moveEvent: MouseEvent) {
      scrubFromClientX(moveEvent.clientX)
    }

    function onUp() {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  function handleEdgeTrimDown(
    event: React.MouseEvent<HTMLDivElement>,
    clip: TimelineClip,
    edge: 'left' | 'right',
    clipStartSec: number,
  ) {
    event.preventDefault()
    event.stopPropagation()
    onBeginClipEdit('裁剪片段时长')
    const startX = event.clientX
    const initTrimStart = clip.trimStart
    const initTrimEnd = clip.trimEnd
    const initSlot = clip.slotDuration
    const take = getActiveTake(clip.takes, clip.activeTakeId)
    const maxMediaDur = take.duration

    function onMove(moveEvent: MouseEvent) {
      const dx = moveEvent.clientX - startX
      let deltaSec = dx / pxPerSec
      if (snapEnabled) {
        deltaSec = Math.round(deltaSec * 5) / 5
      }

      if (edge === 'right') {
        const nextEnd = Math.min(maxMediaDur, Math.max(initTrimStart + 0.8, Number((initTrimEnd + deltaSec).toFixed(2))))
        const nextSlot = Math.max(0.8, Number(((nextEnd - initTrimStart) / clip.speed).toFixed(2)))
        onUpdateClip(clip.id, (prev) => ({ ...prev, trimEnd: nextEnd, slotDuration: nextSlot }))
        onSeek(Number((clipStartSec + Math.max(0.1, nextSlot - 0.12)).toFixed(2)))
      } else {
        const maxShift = initTrimEnd - 0.8 - initTrimStart
        const clampedDelta = Math.min(maxShift, Math.max(-initTrimStart, deltaSec))
        const nextStart = Number((initTrimStart + clampedDelta).toFixed(2))
        const nextSlot = Math.max(0.8, Number((initSlot - clampedDelta / clip.speed).toFixed(2)))
        onUpdateClip(clip.id, (prev) => ({ ...prev, trimStart: nextStart, slotDuration: nextSlot }))
        onSeek(Number((clipStartSec + 0.05).toFixed(2)))
      }
    }

    function onUp() {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  function handleSplitAtPlayhead() {
    for (const layout of clipLayouts) {
      if (playhead > layout.startSec + 0.5 && playhead < layout.endSec - 0.5) {
        onSplitClipAt(layout.clip.id, Number((playhead - layout.startSec).toFixed(2)))
        return
      }
    }
    if (selectedClip) {
      const mid = Number((selectedClip.slotDuration / 2).toFixed(2))
      if (mid >= 0.5) onSplitClipAt(selectedClip.id, mid)
    }
  }

  // 态 0：48px 极简成片条（顶缘双击可快速展开至共屏态 1）
  if (viewMode === 0) {
    return (
      <footer
        className="timeline-dock is-mode-0"
        aria-label="极简成片条"
        onDoubleClick={(event) => {
          if ((event.target as HTMLElement | null)?.closest('button')) return
          onChangeViewMode(1)
        }}
      >
        <div className="mode0-left">
          <button
            type="button"
            className="mode0-play-btn"
            onClick={onTogglePlay}
            title="空格播放 / 暂停（自动浮出右下角悬浮监视器）"
          >
            {isPlaying ? <Pause size={13} /> : <Play size={13} />}
            <span>{isPlaying ? '暂停预演' : '播放成片'}</span>
          </button>

          <button
            type="button"
            className="mode0-seq-pill"
            onClick={() => onChangeSequenceId(activeSequenceId === 'main-16-9' ? 'teaser-9-16' : 'main-16-9')}
            title="点击快速切换 16:9 主成片 / 9:16 竖屏预告"
          >
            <span>{sequence.shortLabel}</span>
          </button>

          <span className="mode0-timecode mono-num">
            {formatTimecode(playhead)} / {formatShortDuration(totalDuration)}
          </span>
        </div>

        <div className="mode0-strip" role="list" aria-label="入轨镜头缩略序列">
          {clipLayouts.map(({ clip, startSec }) => {
            const take = getActiveTake(clip.takes, clip.activeTakeId)
            const thumb = getArtThumbnailUrl(clip.artId, take.variantIndex, 1.8, 120, 68)
            const active = clip.id === selectedClip?.id
            return (
              <button
                key={clip.id}
                type="button"
                role="listitem"
                className={`mode0-chip ${active ? 'is-active' : ''}`}
                onClick={() => onSelectClip(clip.id, clip.nodeId, startSec)}
                title={`点击居中聚焦画布节点 ${clip.shotCode} · ${clip.title}`}
              >
                <img src={thumb} alt={clip.title} />
                <span className="mode0-chip-code mono-num">{clip.shotCode}</span>
                <span className="mode0-chip-dur mono-num">{clip.slotDuration.toFixed(1)}s</span>
              </button>
            )
          })}
        </div>

        <div className="mode0-right">
          <span className="mode0-total mono-num">共 {sequence.clips.length} 镜 · {formatShortDuration(totalDuration)}</span>
          <button
            type="button"
            className="dock-expand-handle"
            onClick={() => onChangeViewMode(1)}
          >
            <ChevronUp size={14} />
            <span>展开剪辑台</span>
          </button>
        </div>
      </footer>
    )
  }

  // 共用：右侧/底部 4 轨时间轴主体
  const rulerSeconds = Math.ceil(totalDuration + 4)
  const bgmWidthPx = Math.max(120, Math.round(totalDuration * pxPerSec))
  const bgmFadeRatio = totalDuration > 0 ? Math.min(0.4, sequence.bgmFadeOutSec / totalDuration) : 0

  const tracksWorkspace = (
    <div className="timeline-tracks-pane">
      <div className="tl-toolbar">
        <div className="tl-toolbar-left">
          <div className="seq-switcher" role="tablist" aria-label="多序列切换">
            {(Object.values(sequences) as SequenceTrackData[]).map((seq) => (
              <button
                key={seq.id}
                type="button"
                role="tab"
                aria-selected={seq.id === activeSequenceId}
                className={`seq-tab ${seq.id === activeSequenceId ? 'is-active' : ''}`}
                onClick={() => onChangeSequenceId(seq.id)}
                title={seq.name}
              >
                <span className="tl-seq-full">{seq.shortLabel}</span>
                <span className="tl-seq-narrow">{seq.aspect}</span>
              </button>
            ))}
          </div>

          <span className="tl-sep" aria-hidden="true" />

          <div className="tl-tool-group" role="group" aria-label="剪辑工具栏">
            <button
              type="button"
              className={`tl-tool-btn ${activeTool === 'select' ? 'is-active' : ''}`}
              onClick={() => onChangeTool('select')}
              title="选择与拖边裁剪工具 (V)"
            >
              <MousePointer2 size={13} />
              <span className="tl-tool-text">选择</span>
              <kbd>V</kbd>
            </button>
            <button
              type="button"
              className={`tl-tool-btn ${activeTool === 'blade' ? 'is-active' : ''}`}
              onClick={() => onChangeTool('blade')}
              title="切刀分割工具 (C)：点击视频片段一刀切开"
            >
              <Scissors size={13} />
              <span className="tl-tool-text">切刀</span>
              <kbd>C</kbd>
            </button>
            <button
              type="button"
              className={`tl-tool-btn ${snapEnabled ? 'is-active' : ''}`}
              onClick={onToggleSnap}
              title="磁吸对齐开关 (S)"
            >
              <Magnet size={13} />
              <span className="tl-tool-text">吸附</span>
              <kbd>S</kbd>
            </button>
          </div>

          <button
            type="button"
            className="tl-quick-split"
            onClick={handleSplitAtPlayhead}
            title="在当前播放头处直接分割片段"
          >
            <Scissors size={12} />
            <span className="tl-label-full">播放头切开</span>
            <span className="tl-label-short">切开</span>
          </button>
        </div>

        <div className="tl-toolbar-right">
          <div className="tl-zoom-ctrl" title="缩放时间轴比例">
            <button
              type="button"
              className="icon-btn-xs"
              onClick={() => setPxPerSec((prev) => Math.max(28, prev - 8))}
              aria-label="缩小时间轴"
            >
              <ZoomOut size={13} />
            </button>
            <input
              type="range"
              min={28}
              max={96}
              step={2}
              value={pxPerSec}
              onChange={(event) => setPxPerSec(Number(event.target.value))}
              aria-label="时间轴缩放滑块"
            />
            <button
              type="button"
              className="icon-btn-xs"
              onClick={() => setPxPerSec((prev) => Math.min(96, prev + 8))}
              aria-label="放大时间轴"
            >
              <ZoomIn size={13} />
            </button>
          </div>

          <button
            type="button"
            className="tl-state-btn"
            onClick={() => onChangeViewMode(viewMode === 1 ? 2 : 1)}
            title={viewMode === 1 ? '展开至全屏多轨精剪（态 2）' : '返回画布与时间轴共屏（态 1）'}
          >
            {viewMode === 1 ? <Maximize2 size={12} /> : <Minimize2 size={12} />}
            <span>{viewMode === 1 ? '全屏多轨' : '返回共屏'}</span>
          </button>

          <button
            type="button"
            className="tl-state-btn"
            onClick={() => onChangeViewMode(0)}
            title="收起为 48px 极简成片条（态 0）"
          >
            <ChevronDown size={13} />
            <span>收起</span>
          </button>
        </div>
      </div>

      <div className="tl-body-grid">
        <div className="tl-track-headers" aria-hidden="true">
          <div className="tl-ruler-corner mono-num">{formatShortDuration(totalDuration)}</div>
          <div className="tl-head-cell is-sub">
            <Type size={12} />
            <span>T 字幕</span>
          </div>
          <div className="tl-head-cell is-video">
            <Film size={12} />
            <span>V 主视频</span>
          </div>
          <div className="tl-head-cell is-voice">
            <Volume2 size={12} />
            <span>A1 原声</span>
          </div>
          <div className="tl-head-cell is-bgm">
            <Music size={12} />
            <span>A2 配乐</span>
          </div>
        </div>

        <div className="tl-scroll-viewport" ref={tracksScrollRef}>
          <div className="tl-lanes-canvas" style={{ width: `${timelineContentWidth}px` }}>
            {/* Time ruler */}
            <div className="tl-ruler" ref={rulerRef} onMouseDown={handleRulerMouseDown}>
              {Array.from({ length: rulerSeconds + 1 }).map((_, sec) => (
                <div key={sec} className="tl-ruler-tick" style={{ left: `${sec * pxPerSec}px` }}>
                  <span className="tl-ruler-label mono-num">{sec}s</span>
                  <span className="tl-ruler-subtick" style={{ left: `${pxPerSec / 2}px` }} />
                </div>
              ))}
            </div>

            {/* Playhead indicator line across all 4 tracks */}
            <div
              className="tl-playhead"
              style={{ transform: `translateX(${playhead * pxPerSec}px)` }}
              aria-hidden="true"
            >
              <span className="tl-playhead-cap" />
              <span className="tl-playhead-needle" />
            </div>

            {/* Track T: Subtitles (Double-click inline editing syncing live to Monitor) */}
            <div className="tl-lane is-sub">
              {clipLayouts.map(({ clip, startSec }) => {
                const leftPx = startSec * pxPerSec
                const widthPx = Math.max(40, clip.slotDuration * pxPerSec - 2)
                const active = clip.id === selectedClip?.id
                const isEditingSub = editingSubClipId === clip.id
                if (isEditingSub) {
                  return (
                    <input
                      key={`sub-edit-${clip.id}`}
                      type="text"
                      className="tl-sub-inline-input"
                      style={{ left: `${leftPx}px`, width: `${Math.max(widthPx, 176)}px` }}
                      value={clip.subtitle}
                      autoFocus
                      aria-label={`编辑 ${clip.shotCode} 字幕`}
                      onChange={(event) => {
                        const nextText = event.target.value
                        onUpdateClip(clip.id, (prev) => ({ ...prev, subtitle: nextText }))
                      }}
                      onBlur={() => setEditingSubClipId(null)}
                      onKeyDown={(event) => {
                        event.stopPropagation()
                        if (event.key === 'Enter') {
                          setEditingSubClipId(null)
                        } else if (event.key === 'Escape') {
                          onUpdateClip(clip.id, (prev) => ({ ...prev, subtitle: editingSubOrigin }))
                          setEditingSubClipId(null)
                        }
                      }}
                    />
                  )
                }
                return (
                  <button
                    key={`sub-${clip.id}`}
                    type="button"
                    className={`tl-sub-block ${active ? 'is-selected' : ''}`}
                    style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                    onClick={() => onSelectClip(clip.id, clip.nodeId, startSec)}
                    onDoubleClick={(event) => {
                      event.stopPropagation()
                      onSelectClip(clip.id, clip.nodeId, startSec)
                      onBeginClipEdit('编辑镜头字幕')
                      setEditingSubOrigin(clip.subtitle)
                      setEditingSubClipId(clip.id)
                    }}
                    title="双击原地编辑字幕并实时刷新监视器画面"
                  >
                    <span>{clip.subtitle || '双击添加镜头字幕'}</span>
                  </button>
                )
              })}
            </div>

            {/* Track V: Main Video Filmstrip */}
            <div
              className="tl-lane is-video"
              onDragLeave={(event) => {
                const related = event.relatedTarget
                if (!(related instanceof globalThis.Node) || !event.currentTarget.contains(related)) {
                  dropIndicatorRef.current = null
                  setDropIndicator(null)
                }
              }}
            >
              {dropIndicator ? (
                <div
                  className="tl-drop-indicator"
                  style={{ left: `${dropIndicator.xPx}px` }}
                  aria-hidden="true"
                />
              ) : null}

              {clipLayouts.map(({ clip, index, startSec }) => {
                const leftPx = startSec * pxPerSec
                const slotWidthPx = Math.max(58, clip.slotDuration * pxPerSec)
                const effectiveDur = getEffectiveClipDuration(clip)
                const gapDur = getClipGapDuration(clip)
                const effectiveWidthPx = Math.min(slotWidthPx, Math.max(42, effectiveDur * pxPerSec))
                const gapWidthPx = Math.max(0, slotWidthPx - effectiveWidthPx)
                const activeTake = getActiveTake(clip.takes, clip.activeTakeId)
                const active = clip.id === selectedClip?.id
                const frameCount = Math.min(6, Math.max(2, Math.floor(effectiveWidthPx / 64)))
                const frameThumbs = Array.from({ length: frameCount }).map((_, fIdx) => {
                  const sampleT = clip.trimStart + ((fIdx + 0.5) / frameCount) * Math.max(0.5, effectiveDur)
                  return getArtThumbnailUrl(clip.artId, activeTake.variantIndex, sampleT, 120, 68)
                })
                const isLast = index === clipLayouts.length - 1

                return (
                  <div
                    key={clip.id}
                    className={`tl-video-slot ${active ? 'is-selected' : ''} ${activeTool === 'blade' ? 'is-blade-mode' : ''} ${dragFromIdx === index ? 'is-dragging-source' : ''}`}
                    style={{ left: `${leftPx}px`, width: `${slotWidthPx - 2}px` }}
                    draggable={activeTool === 'select'}
                    onDragStart={(event) => {
                      dragFromIdxRef.current = index
                      setDragFromIdx(index)
                      event.dataTransfer.effectAllowed = 'move'
                      event.dataTransfer.setData('text/plain', String(index))
                    }}
                    onDragOver={(event) => {
                      event.preventDefault()
                      if (dragFromIdxRef.current === null) return
                      const rect = event.currentTarget.getBoundingClientRect()
                      const isRightHalf = event.clientX - rect.left > rect.width / 2
                      const insertIndex = isRightHalf ? index + 1 : index
                      const xPx = isRightHalf ? leftPx + slotWidthPx - 1 : leftPx - 1
                      const nextInd = { insertIndex, xPx }
                      dropIndicatorRef.current = nextInd
                      setDropIndicator(nextInd)
                    }}
                    onDrop={(event) => {
                      event.preventDefault()
                      const from = dragFromIdxRef.current
                      const indicator = dropIndicatorRef.current
                      if (from !== null && indicator) {
                        const rawTarget = indicator.insertIndex
                        const toIndex = from < rawTarget ? rawTarget - 1 : rawTarget
                        if (toIndex !== from) {
                          onReorderClip(from, toIndex)
                        }
                      }
                      dragFromIdxRef.current = null
                      dropIndicatorRef.current = null
                      setDragFromIdx(null)
                      setDropIndicator(null)
                    }}
                    onDragEnd={() => {
                      dragFromIdxRef.current = null
                      dropIndicatorRef.current = null
                      setDragFromIdx(null)
                      setDropIndicator(null)
                    }}
                    onMouseMove={(event) => {
                      if (activeTool !== 'blade') return
                      const rect = event.currentTarget.getBoundingClientRect()
                      setBladeHoverX({ clipId: clip.id, localX: event.clientX - rect.left })
                    }}
                    onMouseLeave={() => {
                      if (bladeHoverX?.clipId === clip.id) setBladeHoverX(null)
                    }}
                    onClick={(event) => {
                      if (activeTool === 'blade') {
                        const rect = event.currentTarget.getBoundingClientRect()
                        const clickSec = (event.clientX - rect.left) / pxPerSec
                        if (clickSec > 0.45 && clickSec < clip.slotDuration - 0.45) {
                          onSplitClipAt(clip.id, Number(clickSec.toFixed(2)))
                        }
                        return
                      }
                      onSelectClip(clip.id, clip.nodeId, startSec)
                    }}
                  >
                    {/* Filled media body (with filmstrip thumbnails) */}
                    <div
                      className={`tl-video-media ${clip.isAnimatic ? 'is-animatic' : ''}`}
                      style={{ width: `${Math.max(40, effectiveWidthPx - 2)}px` }}
                    >
                      <div className="tl-filmstrip" aria-hidden="true">
                        {frameThumbs.map((src, fIdx) => (
                          <img key={`${clip.id}-f-${fIdx}`} src={src} alt="" draggable={false} />
                        ))}
                      </div>

                      <div className="tl-clip-overlay-top">
                        <div className="tl-clip-title-group">
                          <span className="tl-clip-code mono-num">{clip.shotCode}</span>
                          <span className="tl-clip-name">{clip.title}</span>
                          {clip.isAnimatic ? <span className="tl-anim-tag">故事板</span> : null}
                        </div>

                        <div className="tl-clip-actions">
                          {active && clipLayouts.length > 1 ? (
                            <div className="tl-order-btns" onClick={(event) => event.stopPropagation()}>
                              <button
                                type="button"
                                className="tl-micro-btn"
                                disabled={index === 0}
                                onClick={() => onReorderClip(index, index - 1)}
                                title="向前调换顺序"
                                aria-label="向前调换顺序"
                              >
                                <ArrowLeft size={10} />
                              </button>
                              <button
                                type="button"
                                className="tl-micro-btn"
                                disabled={isLast}
                                onClick={() => onReorderClip(index, index + 1)}
                                title="向后调换顺序"
                                aria-label="向后调换顺序"
                              >
                                <ArrowRight size={10} />
                              </button>
                              <button
                                type="button"
                                className="tl-micro-btn is-danger"
                                onClick={() => onDeleteClip(clip.id)}
                                title="从轨道移除（保留画布节点）"
                                aria-label="从轨道移除片段"
                              >
                                <Trash2 size={10} />
                              </button>
                            </div>
                          ) : null}

                          <button
                            type="button"
                            className="clip-take-btn"
                            onClick={(event) => {
                              event.stopPropagation()
                              setOpenSeamPop(null)
                              if (openTakePop?.clipId === clip.id) {
                                setOpenTakePop(null)
                                return
                              }
                              const rect = event.currentTarget.getBoundingClientRect()
                              const pos = computePortalPosition(rect, 256, 'right')
                              setOpenTakePop({ clipId: clip.id, left: pos.left, bottom: pos.bottom })
                            }}
                            title="原地切换该镜头的 Take 版本栈（自动保槽位）"
                          >
                            <span>{activeTake.label} ▾</span>
                          </button>
                        </div>
                      </div>

                      <div className="tl-clip-overlay-foot mono-num">
                        <span>{effectiveDur.toFixed(1)}s</span>
                        {clip.trimStart > 0.05 ? <span>开头 +{clip.trimStart.toFixed(1)}s</span> : null}
                      </div>

                      {/* Left & right trim handles */}
                      <div
                        className="tl-trim-handle is-left"
                        onMouseDown={(event) => handleEdgeTrimDown(event, clip, 'left', startSec)}
                        title="拖动左侧拉柄裁剪片段开头"
                      />
                      <div
                        className="tl-trim-handle is-right"
                        onMouseDown={(event) => handleEdgeTrimDown(event, clip, 'right', startSec)}
                        title="拖动右侧拉柄裁剪片段结尾"
                      />
                    </div>

                    {/* Slot-Preserving short take dashed gap + one-click ripple close */}
                    {gapDur > 0 && gapWidthPx > 14 ? (
                      <div
                        className="tl-slot-gap"
                        style={{ width: `${Math.max(20, gapWidthPx - 2)}px` }}
                        onClick={(event) => event.stopPropagation()}
                      >
                        <span className="tl-gap-tag mono-num">空余 {gapDur.toFixed(1)}s</span>
                        <button
                          type="button"
                          className="tl-gap-close-btn"
                          onClick={() => onCloseGap(clip.id)}
                          title="收紧空余时长，后续镜头自动前移无缝对齐"
                        >
                          一键吸附补齐
                        </button>
                      </div>
                    ) : null}

                    {/* Blade cut guide line */}
                    {activeTool === 'blade' && bladeHoverX?.clipId === clip.id ? (
                      <div
                        className="tl-blade-guide"
                        style={{ left: `${bladeHoverX.localX}px` }}
                        aria-hidden="true"
                      />
                    ) : null}

                    {/* Seam transition diamond capsule */}
                    {!isLast ? (
                      <div className="tl-seam-anchor" onClick={(event) => event.stopPropagation()}>
                        <button
                          type="button"
                          className={`seam-diamond-btn ${clip.transitionOut !== 'cut' ? 'is-styled' : ''}`}
                          onClick={(event) => {
                            setOpenTakePop(null)
                            if (openSeamPop?.clipId === clip.id) {
                              setOpenSeamPop(null)
                              return
                            }
                            const rect = event.currentTarget.getBoundingClientRect()
                            const pos = computePortalPosition(rect, 204, 'center')
                            setOpenSeamPop({ clipId: clip.id, left: pos.left, bottom: pos.bottom })
                          }}
                          title={`接缝转场：${transitionShortText(clip.transitionOut)}（点击切换）`}
                        >
                          <Diamond size={10} />
                        </button>
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>

            {/* Track A1: Voice / Original Audio Waveform (Header separated from waveform, B-04) */}
            <div className={`tl-lane is-voice ${muted ? 'is-muted-lane' : ''}`}>
              {clipLayouts.map(({ clip, startSec }) => {
                const leftPx = startSec * pxPerSec
                const effectiveW = Math.max(44, getEffectiveClipDuration(clip) * pxPerSec - 2)
                const active = clip.id === selectedClip?.id
                return (
                  <div
                    key={`a1-${clip.id}`}
                    className={`tl-audio-clip is-voice ${active ? 'is-selected' : ''}`}
                    style={{ left: `${leftPx}px`, width: `${effectiveW}px` }}
                    onClick={() => onSelectClip(clip.id, clip.nodeId, startSec)}
                  >
                    <div className="tl-audio-header">
                      <span className="tl-audio-label">
                        {clip.voiceLabel} · {clip.voiceGain}%
                      </span>
                    </div>
                    <div className="tl-audio-wave-wrap">
                      <WaveformStrip
                        seed={clip.waveformSeed}
                        widthPx={effectiveW}
                        heightPx={22}
                        color="rgba(118, 190, 228, 0.88)"
                        gainPercent={clip.voiceGain}
                        speechStyle
                      />
                    </div>
                  </div>
                )
              })}
            </div>

            {/* Track A2: Background Music + Fade-out Ramp (Header separated from waveform, B-04) */}
            <div className={`tl-lane is-bgm ${muted ? 'is-muted-lane' : ''}`}>
              <div className="tl-audio-clip is-bgm" style={{ left: '0px', width: `${bgmWidthPx}px` }}>
                <div className="tl-audio-header">
                  <span className="tl-audio-label">
                    {sequence.bgmTitle} · 音量 {sequence.bgmGain}% · 片尾渐弱 {sequence.bgmFadeOutSec.toFixed(1)}s
                  </span>
                </div>
                <div className="tl-audio-wave-wrap">
                  <WaveformStrip
                    seed={sequence.bgmSeed}
                    widthPx={bgmWidthPx}
                    heightPx={24}
                    color="rgba(218, 178, 108, 0.9)"
                    gainPercent={sequence.bgmGain}
                    fadeOutRatio={bgmFadeRatio}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )

  const activeTakePopClip = openTakePop
    ? sequence.clips.find((item) => item.id === openTakePop.clipId) ?? null
    : null
  const activeSeamPopClip = openSeamPop
    ? sequence.clips.find((item) => item.id === openSeamPop.clipId) ?? null
    : null

  const portalPopovers =
    typeof document !== 'undefined'
      ? createPortal(
          <>
            {openTakePop && activeTakePopClip ? (
              <div
                className="tl-popover is-portal tl-take-popover"
                role="dialog"
                aria-label="切换版本栈"
                style={{ left: `${openTakePop.left}px`, bottom: `${openTakePop.bottom}px` }}
                onClick={(event) => event.stopPropagation()}
              >
                <div className="tl-pop-head">
                  <strong>{activeTakePopClip.shotCode} 更换版本 · 不打乱后续镜头</strong>
                  <span>时长位 {activeTakePopClip.slotDuration.toFixed(1)}s</span>
                </div>
                {activeTakePopClip.takes.map((take) => {
                  const isCurrent = take.id === activeTakePopClip.activeTakeId
                  const shorter = take.duration < activeTakePopClip.slotDuration - 0.15
                  return (
                    <button
                      key={take.id}
                      type="button"
                      className={`tl-take-option ${isCurrent ? 'is-active' : ''}`}
                      onClick={() => {
                        onSelectClipTake(activeTakePopClip.id, take.id)
                        setOpenTakePop(null)
                      }}
                    >
                      <div>
                        <strong>
                          {take.label} · {take.cameraNote}
                        </strong>
                        <span>{take.colorNote}</span>
                      </div>
                      <div className="tl-take-dur-col">
                        <span className="mono-num">{take.duration.toFixed(1)}s</span>
                        {shorter ? <em className="is-warn">略短可补齐</em> : <em>时长吻合</em>}
                      </div>
                    </button>
                  )
                })}
              </div>
            ) : null}

            {openSeamPop && activeSeamPopClip ? (
              <div
                className="tl-popover is-portal tl-seam-popover"
                role="dialog"
                aria-label="选择接缝转场"
                style={{ left: `${openSeamPop.left}px`, bottom: `${openSeamPop.bottom}px` }}
                onClick={(event) => event.stopPropagation()}
              >
                <div className="tl-pop-head">
                  <strong>接缝转场 · {activeSeamPopClip.shotCode}</strong>
                </div>
                {(
                  [
                    { value: 'cut', label: '硬切', note: '瞬间切换，节奏干脆' },
                    { value: 'dissolve', label: '叠化 0.4s', note: '平滑交叉溶解过渡' },
                    { value: 'fadeBlack', label: '闪黑 0.4s', note: '沉稳过渡，适合情绪转场' },
                  ] as Array<{ value: TransitionType; label: string; note: string }>
                ).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`tl-seam-option ${activeSeamPopClip.transitionOut === opt.value ? 'is-active' : ''}`}
                    onClick={() => {
                      onChangeTransition(activeSeamPopClip.id, opt.value)
                      setOpenSeamPop(null)
                    }}
                  >
                    <strong>{opt.label}</strong>
                    <span>{opt.note}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </>,
          document.body,
        )
      : null

  // 态 1：约 38% 高度紧凑共屏（悬停星芒金微光分隔条，双击快切全屏多轨）
  if (viewMode === 1) {
    return (
      <section
        className="timeline-dock is-mode-1"
        style={{ height: `${dockHeight}px` }}
        aria-label="底部时间轴剪辑坞"
      >
        <div
          className={`dock-resize-handle ${isResizingDock ? 'is-resizing' : ''}`}
          onMouseDown={startDockResize}
          onDoubleClick={() => onChangeViewMode(2)}
          title="上下拖动调节高度 · 双击快速切换全屏多轨"
          role="separator"
          aria-orientation="horizontal"
        >
          <span className="dock-resize-line" aria-hidden="true" />
          <span className="dock-resize-pill" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        </div>

        <div className="mode1-split">
          <div className="mode1-monitor-col">
            <MonitorPanel
              sequence={sequence}
              playhead={playhead}
              isPlaying={isPlaying}
              playbackRate={playbackRate}
              muted={muted}
              loopEnabled={loopEnabled}
              variant="dock"
              onTogglePlay={onTogglePlay}
              onSeek={onSeek}
              onCyclePlaybackRate={onCyclePlaybackRate}
              onToggleMute={onToggleMute}
              onToggleLoop={onToggleLoop}
            />
          </div>
          {tracksWorkspace}
        </div>
        {portalPopovers}
      </section>
    )
  }

  // 态 2：全屏多轨精剪（占满主舞台）
  return (
    <section className="timeline-dock is-mode-2" aria-label="全屏多轨精剪工作台">
      <div className="mode2-upper">
        <aside className={`mode2-pool ${poolCollapsed ? 'is-collapsed' : ''}`} aria-label="画布镜头池">
          <div className="mode2-pool-head">
            {!poolCollapsed ? (
              <div className="mode2-pool-title">
                <Clapperboard size={14} />
                <strong>画布镜头池</strong>
                <span className="mono-num">{shotNodes.length}</span>
              </div>
            ) : null}
            <button
              type="button"
              className="icon-btn-xs"
              onClick={() => setPoolCollapsed((flag) => !flag)}
              title={poolCollapsed ? '展开画布镜头池' : '收起镜头池'}
              aria-label={poolCollapsed ? '展开画布镜头池' : '收起镜头池'}
            >
              {poolCollapsed ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
            </button>
          </div>

          {!poolCollapsed ? (
            <div className="mode2-pool-list">
              {shotNodes.map((node) => {
                const take = getActiveTake(node.data.takes, node.data.activeTakeId)
                const thumb = getArtThumbnailUrl(node.data.artId, take.variantIndex, 2.0, 180, 100)
                return (
                  <div key={node.id} className="pool-shot-card">
                    <div className="pool-thumb">
                      <img src={thumb} alt={node.data.title} />
                      <span className="pool-code mono-num">{node.data.shotCode}</span>
                      <span className="pool-take mono-num">{take.label}</span>
                    </div>
                    <div className="pool-meta">
                      <strong>{node.data.title}</strong>
                      <span>{take.duration.toFixed(1)}s · {node.data.inTimeline ? '已在轨道' : '未入轨'}</span>
                      <div className="pool-actions">
                        <button
                          type="button"
                          className="pool-btn is-gold"
                          onClick={() => onAddNodeToTimeline(node.id)}
                        >
                          <Plus size={11} />
                          <span>入轨</span>
                        </button>
                        <button
                          type="button"
                          className="pool-btn"
                          onClick={() => {
                            onChangeViewMode(1)
                            onFocusCanvasNode(node.id)
                          }}
                        >
                          <Crosshair size={11} />
                          <span>看节点</span>
                        </button>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="pool-vertical-label">
              <Sparkles size={13} />
              <span>镜头池</span>
            </div>
          )}
        </aside>

        <div className="mode2-monitor-stage">
          <MonitorPanel
            sequence={sequence}
            playhead={playhead}
            isPlaying={isPlaying}
            playbackRate={playbackRate}
            muted={muted}
            loopEnabled={loopEnabled}
            variant="stage"
            onTogglePlay={onTogglePlay}
            onSeek={onSeek}
            onCyclePlaybackRate={onCyclePlaybackRate}
            onToggleMute={onToggleMute}
            onToggleLoop={onToggleLoop}
            onChangeSubtitlePosition={(pos: SubtitlePosition) =>
              onUpdateSequenceAudio({ subtitlePosition: pos })
            }
          />
        </div>

        <InspectorPanel
          sequence={sequence}
          selectedClip={selectedClip}
          onUpdateClip={onUpdateClip}
          onSelectClipTake={onSelectClipTake}
          onCloseGap={onCloseGap}
          onUpdateSequenceAudio={onUpdateSequenceAudio}
          onFocusCanvasNode={(nodeId) => {
            onChangeViewMode(1)
            onFocusCanvasNode(nodeId)
          }}
        />
      </div>

      <div className="mode2-lower">
        <div
          className="dock-resize-handle is-mode2-divider"
          onDoubleClick={() => onChangeViewMode(1)}
          title="双击快速返回画布与时间轴共屏（态 1）"
          role="separator"
          aria-orientation="horizontal"
        >
          <span className="dock-resize-line" aria-hidden="true" />
          <span className="dock-resize-pill" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        </div>
        {tracksWorkspace}
      </div>
      {portalPopovers}
    </section>
  )
}
