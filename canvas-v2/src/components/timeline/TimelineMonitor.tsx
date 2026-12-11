import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  ChevronLeft,
  ChevronRight,
  Film,
  Maximize2,
  Pause,
  Play,
  Repeat,
  Rewind,
  FastForward,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import {
  computeSequenceDuration,
  formatTimecode,
  isSafeCanvasPreviewUrl,
  parseTimelinePlaybackState,
  resolveActiveClipAtTime,
  resolveActiveSubtitleAtTime,
  serializeTimelinePlaybackState,
  type PersistedTimelineClip,
  type PersistedWorkflowSequence,
  type TimelinePlaybackController,
} from './timeline-dock-types'

export interface TimelineMonitorProps {
  variant: 'pip' | 'embedded'
  sequence: PersistedWorkflowSequence | null
  playback: TimelinePlaybackController
  resolveMediaUrl?: (assetId: string, mediaKind: 'video' | 'image') => string | undefined
  onExpandToSplit?: () => void
  onClosePip?: () => void
  onLocateNode?: (nodeId: string) => void
}

function aspectRatioCss(ratio: PersistedWorkflowSequence['aspectRatio'] | undefined): string {
  switch (ratio) {
    case '9:16': return '9 / 16'
    case '1:1': return '1 / 1'
    case '4:3': return '4 / 3'
    case '3:4': return '3 / 4'
    default: return '16 / 9'
  }
}

export function TimelineMonitor({
  variant,
  sequence,
  playback,
  resolveMediaUrl,
  onExpandToSplit,
  onClosePip,
  onLocateNode,
}: TimelineMonitorProps) {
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
  const [activeClip, setActiveClip] = useState<PersistedTimelineClip | null>(() =>
    resolveActiveClipAtTime(sequence, playback.getTime()),
  )
  const [activeSubtitleText, setActiveSubtitleText] = useState<string>(() =>
    resolveActiveSubtitleAtTime(sequence, playback.getTime())?.text ?? '',
  )
  const [activeSubtitleMeta, setActiveSubtitleMeta] = useState<{ position: string; size: string }>(() => {
    const sub = resolveActiveSubtitleAtTime(sequence, playback.getTime())
    return { position: sub?.position ?? 'bottom', size: sub?.size ?? 'md' }
  })
  const [pipOffset, setPipOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 })

  const timecodeRef = useRef<HTMLSpanElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const dragRef = useRef<{ startX: number; startY: number; baseX: number; baseY: number } | null>(null)
  const activeClipIdRef = useRef<string | null>(activeClip?.id ?? null)
  const activeSubKeyRef = useRef<string>('')

  const fps = sequence?.fps ?? 30
  const totalDuration = computeSequenceDuration(sequence)

  // 高频时间订阅直接驱动时间码 ref，仅当命中片段或字幕发生变化时才触发轻量 state 更新，避免 60fps 重绘整树。
  useEffect(() => {
    function syncAtTime(timeSeconds: number): void {
      if (timecodeRef.current) {
        timecodeRef.current.textContent = formatTimecode(timeSeconds, fps)
      }
      const clip = resolveActiveClipAtTime(sequence, timeSeconds)
      const nextClipId = clip?.id ?? null
      if (nextClipId !== activeClipIdRef.current) {
        activeClipIdRef.current = nextClipId
        setActiveClip(clip)
      }
      const sub = resolveActiveSubtitleAtTime(sequence, timeSeconds)
      const subKey = sub ? `${sub.id}:${sub.text}:${sub.position ?? 'bottom'}:${sub.size ?? 'md'}` : ''
      if (subKey !== activeSubKeyRef.current) {
        activeSubKeyRef.current = subKey
        setActiveSubtitleText(sub?.text ?? '')
        setActiveSubtitleMeta({ position: sub?.position ?? 'bottom', size: sub?.size ?? 'md' })
      }
      if (videoRef.current && clip && clip.mediaKind === 'video') {
        const localTime = Math.max(0, clip.trimInSeconds + (timeSeconds - clip.startSeconds))
        if (Math.abs(videoRef.current.currentTime - localTime) > 0.25) {
          try {
            videoRef.current.currentTime = localTime
          } catch {
            // 元数据尚未就绪时静默忽略，待 loadedmetadata 后自动对齐。
          }
        }
      }
    }
    syncAtTime(playback.getTime())
    return playback.subscribeTime(syncAtTime)
  }, [fps, playback, sequence])

  const rawMediaUrl = activeClip?.assetId ? resolveMediaUrl?.(activeClip.assetId, activeClip.mediaKind) : undefined
  const safeMediaUrl = isSafeCanvasPreviewUrl(rawMediaUrl) ? rawMediaUrl : undefined

  function handlePipPointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (variant !== 'pip') return
    if ((event.target as HTMLElement | null)?.closest('button')) return
    event.currentTarget.setPointerCapture?.(event.pointerId)
    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      baseX: pipOffset.x,
      baseY: pipOffset.y,
    }
  }

  function handlePipPointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!dragRef.current) return
    const dx = event.clientX - dragRef.current.startX
    const dy = event.clientY - dragRef.current.startY
    setPipOffset({ x: dragRef.current.baseX + dx, y: dragRef.current.baseY + dy })
  }

  function handlePipPointerUp(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!dragRef.current) return
    event.currentTarget.releasePointerCapture?.(event.pointerId)
    dragRef.current = null
  }

  const rateLabel = playState.rate === 1 ? '1x' : `${playState.rate}x`
  const containerClass = variant === 'pip' ? 'tl-monitor tl-monitor-pip' : 'tl-monitor tl-monitor-embedded'

  return (
    <section
      className={containerClass}
      data-testid={variant === 'pip' ? 'timeline-monitor-pip' : 'timeline-monitor-embedded'}
      style={variant === 'pip' ? { transform: `translate3d(${pipOffset.x}px, ${pipOffset.y}px, 0)` } : undefined}
      aria-label={variant === 'pip' ? '成片悬浮监视器' : '时间轴监视器'}
    >
      {variant === 'pip' && (
        <div
          className="tl-monitor-pip-head"
          onPointerDown={handlePipPointerDown}
          onPointerMove={handlePipPointerMove}
          onPointerUp={handlePipPointerUp}
        >
          <span className="tl-monitor-pip-title">
            <Film size={13} />
            <span>{sequence?.name ?? '成片预览'}</span>
            <em>{sequence?.aspectRatio ?? '16:9'}</em>
          </span>
          <div className="tl-monitor-pip-actions">
            {onExpandToSplit && (
              <button
                type="button"
                className="tl-icon-btn"
                aria-label="展开共屏精剪"
                title="展开共屏精剪"
                onClick={onExpandToSplit}
              >
                <Maximize2 size={13} />
              </button>
            )}
            {onClosePip && (
              <button
                type="button"
                className="tl-icon-btn"
                aria-label="隐藏悬浮监视器"
                title="隐藏悬浮监视器"
                onClick={onClosePip}
              >
                <X size={13} />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="tl-monitor-stage">
        <div
          className="tl-monitor-frame"
          style={{ aspectRatio: aspectRatioCss(sequence?.aspectRatio) }}
        >
          {activeClip && safeMediaUrl && activeClip.mediaKind === 'video' ? (
            <video
              ref={videoRef}
              className="tl-monitor-media"
              src={safeMediaUrl}
              preload="metadata"
              muted={playState.muted || Boolean(activeClip.muted)}
              playsInline
            />
          ) : activeClip && safeMediaUrl && activeClip.mediaKind === 'image' ? (
            <img className="tl-monitor-media" src={safeMediaUrl} alt={activeClip.label} />
          ) : activeClip ? (
            <div className="tl-monitor-animatic" data-testid="timeline-monitor-animatic">
              <span className="tl-monitor-animatic-badge">免费动态故事板预演</span>
              <strong>{activeClip.label}</strong>
              <small>
                {activeClip.borrowed ? '复用既有素材 · 免重复扣费' : '待生成实拍视频 · 已按节拍预占位'}
              </small>
              {activeClip.sourceNodeId && onLocateNode && (
                <button
                  type="button"
                  className="tl-chip-btn"
                  onClick={() => onLocateNode(activeClip.sourceNodeId!)}
                >
                  定位画布源节点
                </button>
              )}
            </div>
          ) : (
            <div className="tl-monitor-empty">
              <Film size={20} />
              <span>将画布镜头加入时间轴或用 AI 导演快速编排</span>
            </div>
          )}

          {activeSubtitleText && (
            <div
              className={`tl-monitor-subtitle is-pos-${activeSubtitleMeta.position} is-size-${activeSubtitleMeta.size}`}
              data-testid="timeline-monitor-subtitle"
            >
              <span>{activeSubtitleText}</span>
            </div>
          )}
        </div>
      </div>

      <div className="tl-monitor-controls">
        <span className="tl-timecode-readout">
          <span ref={timecodeRef} className="tl-timecode-current" data-testid="timeline-timecode">
            {formatTimecode(playback.getTime(), fps)}
          </span>
          <span className="tl-timecode-sep">/</span>
          <span className="tl-timecode-total">{formatTimecode(totalDuration, fps)}</span>
        </span>

        <div className="tl-transport-group">
          <button
            type="button"
            className="tl-icon-btn"
            aria-label="倒放或减速 (J)"
            title="倒放 / 减速 (J)"
            onClick={() => playback.handleJkl('j')}
          >
            <Rewind size={13} />
          </button>
          <button
            type="button"
            className="tl-icon-btn"
            aria-label="上一帧 (←)"
            title="上一帧 (←)"
            onClick={() => playback.stepFrame(-1, fps)}
          >
            <ChevronLeft size={14} />
          </button>
          <button
            type="button"
            className="tl-icon-btn is-primary"
            aria-label={playState.playing ? '暂停 (Space)' : '播放 (Space)'}
            title={playState.playing ? '暂停 (Space)' : '播放 (Space)'}
            onClick={() => playback.togglePlay()}
          >
            {playState.playing ? <Pause size={13} /> : <Play size={13} />}
          </button>
          <button
            type="button"
            className="tl-icon-btn"
            aria-label="下一帧 (→)"
            title="下一帧 (→)"
            onClick={() => playback.stepFrame(1, fps)}
          >
            <ChevronRight size={14} />
          </button>
          <button
            type="button"
            className="tl-icon-btn"
            aria-label="倍速播放 (L)"
            title="倍速播放 (L)"
            onClick={() => playback.handleJkl('l')}
          >
            <FastForward size={13} />
          </button>
        </div>

        <div className="tl-monitor-aux">
          <span className="tl-rate-pill" title="当前播放倍率">{rateLabel}</span>
          <button
            type="button"
            className={`tl-icon-btn${playState.looping ? ' is-active' : ''}`}
            aria-label="循环播放"
            aria-pressed={playState.looping}
            title="循环播放"
            onClick={() => playback.toggleLoop()}
          >
            <Repeat size={13} />
          </button>
          <button
            type="button"
            className={`tl-icon-btn${playState.muted ? ' is-active' : ''}`}
            aria-label={playState.muted ? '取消静音' : '静音监视器'}
            aria-pressed={playState.muted}
            title={playState.muted ? '取消静音' : '静音监视器'}
            onClick={() => playback.toggleMute()}
          >
            {playState.muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
          </button>
        </div>
      </div>
    </section>
  )
}
