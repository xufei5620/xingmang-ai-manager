import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlignCenter,
  AlignEndHorizontal,
  AlignStartHorizontal,
  Frame,
  GripHorizontal,
  Pause,
  Play,
  Repeat,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { renderMonitorFrame } from './frame-renderer'
import {
  formatTimecode,
  getActiveTake,
  getEffectiveClipDuration,
  getSequenceTotalDuration,
} from './mock-data'
import type { SequenceTrackData, SubtitlePosition, TimelineClip } from './types'

export interface MonitorPanelProps {
  sequence: SequenceTrackData
  playhead: number
  isPlaying: boolean
  playbackRate?: number
  muted?: boolean
  loopEnabled?: boolean
  variant: 'dock' | 'stage' | 'pip'
  onTogglePlay: () => void
  onSeek: (nextTime: number) => void
  onCyclePlaybackRate?: () => void
  onToggleMute?: () => void
  onToggleLoop?: () => void
  onChangeSubtitlePosition?: (pos: SubtitlePosition) => void
  onClosePip?: () => void
}

interface ResolvedPlayheadSample {
  clip: TimelineClip | null
  nextClip: TimelineClip | null
  localTime: number
  effectiveDuration: number
  inGap: boolean
  transitionProgress: number
}

function resolvePlayheadSample(clips: TimelineClip[], playhead: number): ResolvedPlayheadSample {
  let cursor = 0
  for (let i = 0; i < clips.length; i += 1) {
    const clip = clips[i]
    const slotEnd = cursor + clip.slotDuration
    if (playhead <= slotEnd || i === clips.length - 1) {
      const localInSlot = Math.max(0, playhead - cursor)
      const effectiveDuration = getEffectiveClipDuration(clip)
      const inGap = localInSlot > effectiveDuration + 0.04
      const nextClip = clips[i + 1] ?? null
      let transitionProgress = 0
      if (!inGap && nextClip && clip.transitionOut !== 'cut' && clip.transitionDuration > 0) {
        const remaining = clip.slotDuration - localInSlot
        if (remaining <= clip.transitionDuration) {
          transitionProgress = Math.min(1, Math.max(0, 1 - remaining / clip.transitionDuration))
        }
      }
      return {
        clip,
        nextClip,
        localTime: clip.trimStart + localInSlot * clip.speed,
        effectiveDuration,
        inGap,
        transitionProgress,
      }
    }
    cursor = slotEnd
  }
  return {
    clip: null,
    nextClip: null,
    localTime: 0,
    effectiveDuration: 0,
    inGap: false,
    transitionProgress: 0,
  }
}

export function MonitorPanel({
  sequence,
  playhead,
  isPlaying,
  playbackRate = 1,
  muted = false,
  loopEnabled = true,
  variant,
  onTogglePlay,
  onSeek,
  onCyclePlaybackRate,
  onToggleMute,
  onToggleLoop,
  onChangeSubtitlePosition,
  onClosePip,
}: MonitorPanelProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [showSafeGuides, setShowSafeGuides] = useState(sequence.aspect === '9:16')
  const [pipOffset, setPipOffset] = useState({ x: 0, y: 0 })
  const dragStateRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null)

  const totalDuration = useMemo(() => getSequenceTotalDuration(sequence.clips), [sequence.clips])
  const sample = useMemo(() => resolvePlayheadSample(sequence.clips, playhead), [sequence.clips, playhead])

  useEffect(() => {
    setShowSafeGuides(sequence.aspect === '9:16')
  }, [sequence.aspect])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const targetW = sequence.aspect === '9:16' ? 360 : 640
    const targetH = sequence.aspect === '9:16' ? 640 : 360
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }

    if (!sample.clip) {
      ctx.fillStyle = '#0D0E12'
      ctx.fillRect(0, 0, targetW, targetH)
      return
    }

    const activeTake = getActiveTake(sample.clip.takes, sample.clip.activeTakeId)
    const nextTake = sample.nextClip
      ? getActiveTake(sample.nextClip.takes, sample.nextClip.activeTakeId)
      : null

    renderMonitorFrame(ctx, targetW, targetH, {
      artId: sample.clip.artId,
      variantIndex: activeTake.variantIndex,
      localTime: sample.localTime,
      duration: activeTake.duration,
      aspect: sequence.aspect,
      isAnimatic: sample.clip.isAnimatic,
      shotCode: sample.clip.shotCode,
      shotTitle: sample.clip.title,
      subtitle: sample.clip.subtitle,
      subtitlePosition: sequence.subtitlePosition,
      showSafeGuides,
      transitionOut: sample.clip.transitionOut,
      transitionProgress: sample.transitionProgress,
      nextArtId: sample.nextClip?.artId,
      nextVariantIndex: nextTake?.variantIndex,
      inGap: sample.inGap,
    })
  }, [sample, sequence.aspect, sequence.subtitlePosition, showSafeGuides])

  function handlePipDragStart(event: React.MouseEvent<HTMLDivElement>) {
    if (variant !== 'pip') return
    event.preventDefault()
    dragStateRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      origX: pipOffset.x,
      origY: pipOffset.y,
    }

    function onMove(moveEvent: MouseEvent) {
      if (!dragStateRef.current) return
      const dx = moveEvent.clientX - dragStateRef.current.startX
      const dy = moveEvent.clientY - dragStateRef.current.startY
      setPipOffset({
        x: dragStateRef.current.origX + dx,
        y: dragStateRef.current.origY + dy,
      })
    }

    function onUp() {
      dragStateRef.current = null
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const activeTake = sample.clip ? getActiveTake(sample.clip.takes, sample.clip.activeTakeId) : null

  return (
    <section
      className={`monitor-panel is-${variant}`}
      style={
        variant === 'pip'
          ? { transform: `translate3d(${pipOffset.x}px, ${pipOffset.y}px, 0)` }
          : undefined
      }
      aria-label="实时成片监视器"
    >
      {variant === 'pip' ? (
        <div className="pip-drag-head" onMouseDown={handlePipDragStart}>
          <div className="pip-head-left">
            <GripHorizontal size={13} />
            <span>悬浮监视器 · {sequence.shortLabel}</span>
          </div>
          {onClosePip ? (
            <button
              type="button"
              className="icon-btn-xs"
              onClick={(event) => {
                event.stopPropagation()
                onClosePip()
              }}
              aria-label="关闭悬浮监视器"
            >
              <X size={13} />
            </button>
          ) : null}
        </div>
      ) : (
        <div className="monitor-top-bar">
          <div className="monitor-clip-tag">
            <span className="monitor-aspect-chip">{sequence.aspect}</span>
            {sample.clip ? (
              <span className="monitor-shot-label">
                {sample.clip.shotCode} · {sample.clip.title}
                {activeTake ? ` (${activeTake.label})` : ''}
              </span>
            ) : (
              <span className="monitor-shot-label">暂无入轨片段</span>
            )}
          </div>

          <div className="monitor-top-actions">
            {variant === 'stage' && onChangeSubtitlePosition ? (
              <div className="sub-pos-group" role="group" aria-label="字幕位置实时切换">
                <button
                  type="button"
                  className={`sub-pos-btn ${sequence.subtitlePosition === 'top' ? 'is-active' : ''}`}
                  onClick={() => onChangeSubtitlePosition('top')}
                  title="字幕置顶"
                >
                  <AlignStartHorizontal size={12} />
                  <span>顶部</span>
                </button>
                <button
                  type="button"
                  className={`sub-pos-btn ${sequence.subtitlePosition === 'center' ? 'is-active' : ''}`}
                  onClick={() => onChangeSubtitlePosition('center')}
                  title="字幕居中"
                >
                  <AlignCenter size={12} />
                  <span>中间</span>
                </button>
                <button
                  type="button"
                  className={`sub-pos-btn ${sequence.subtitlePosition === 'bottom' ? 'is-active' : ''}`}
                  onClick={() => onChangeSubtitlePosition('bottom')}
                  title="字幕置底（竖屏自动避让安全区）"
                >
                  <AlignEndHorizontal size={12} />
                  <span>底部</span>
                </button>
              </div>
            ) : null}

            <button
              type="button"
              className={`monitor-icon-pill ${showSafeGuides ? 'is-active' : ''}`}
              aria-pressed={showSafeGuides}
              onClick={() => setShowSafeGuides((flag) => !flag)}
              title="切换安全框与竖屏避让区显示"
            >
              <Frame size={12} />
              <span>安全框</span>
            </button>
          </div>
        </div>
      )}

      <div className={`monitor-viewport is-aspect-${sequence.aspect === '9:16' ? 'vertical' : 'wide'}`}>
        <canvas ref={canvasRef} className="monitor-canvas" />
      </div>

      <div className="monitor-transport">
        <div className="transport-btns">
          <button
            type="button"
            className="transport-btn"
            onClick={() => onSeek(Math.max(0, playhead - 1 / 24))}
            title="上一帧"
            aria-label="上一帧"
          >
            <SkipBack size={13} />
          </button>
          <button
            type="button"
            className="transport-btn is-play"
            onClick={onTogglePlay}
            title="播放 / 暂停（空格键）"
            aria-label={isPlaying ? '暂停' : '播放'}
          >
            {isPlaying ? <Pause size={14} /> : <Play size={14} />}
          </button>
          <button
            type="button"
            className="transport-btn"
            onClick={() => onSeek(Math.min(totalDuration, playhead + 1 / 24))}
            title="下一帧"
            aria-label="下一帧"
          >
            <SkipForward size={13} />
          </button>
        </div>

        <div className="monitor-timecode-group">
          <div
            className="monitor-timecode mono-num"
            title={`${formatTimecode(playhead)} / ${formatTimecode(totalDuration)}`}
          >
            <strong>{formatTimecode(playhead)}</strong>
            <span className="monitor-total-tc"> / {formatTimecode(totalDuration)}</span>
          </div>

          <div className="monitor-transport-extras">
            {onCyclePlaybackRate ? (
              <button
                type="button"
                className={`monitor-rate-chip mono-num ${playbackRate !== 1 ? 'is-shifted' : ''}`}
                onClick={onCyclePlaybackRate}
                title="点击循环切换播放倍速（0.5× / 1× / 1.5× / 2×，与 J/K/L 同步）"
                aria-label={`当前播放倍速 ${playbackRate} 倍，点击切换`}
              >
                {playbackRate < 0 ? `${playbackRate}× 倒` : `${playbackRate}×`}
              </button>
            ) : null}

            {onToggleLoop ? (
              <button
                type="button"
                className={`transport-mini-btn ${loopEnabled ? 'is-active' : ''}`}
                aria-pressed={loopEnabled}
                onClick={onToggleLoop}
                title={loopEnabled ? '循环播放已开启（点击关闭）' : '循环播放已关闭（点击开启）'}
                aria-label="切换循环播放"
              >
                <Repeat size={12} />
              </button>
            ) : null}

            {onToggleMute ? (
              <button
                type="button"
                className={`transport-mini-btn ${muted ? 'is-muted' : ''}`}
                aria-pressed={muted}
                onClick={onToggleMute}
                title={muted ? '已静音（点击恢复监听音量）' : '点击静音监听'}
                aria-label={muted ? '取消静音' : '静音'}
              >
                {muted ? <VolumeX size={12} /> : <Volume2 size={12} />}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  )
}
