import {
  useCallback,
  useEffect,
  useLayoutEffect,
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
  Square,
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
  type TimelineTakeOption,
} from './timeline-dock-types'
import { bindVideoPreview } from './video-preview'

export interface TimelineMonitorProps {
  variant: 'pip' | 'embedded'
  sequence: PersistedWorkflowSequence | null
  playback: TimelinePlaybackController
  resolveMediaUrl?: (assetId: string, mediaKind: 'video' | 'image') => string | undefined
  takesByClipId?: Readonly<Record<string, readonly TimelineTakeOption[]>>
  onExpandToSplit?: () => void
  onReviewClip?: (clip: PersistedTimelineClip) => void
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

function TimelineVideo({ clip, url, playback, fps, onError }: {
  onError: () => void
  clip: PersistedTimelineClip
  url: string
  playback: TimelinePlaybackController
  fps: number
}) {
  const ref = useRef<HTMLVideoElement>(null)
  const [notice, setNotice] = useState('')
  const { startSeconds, durationSeconds, trimInSeconds, trimOutSeconds, gain, muted } = clip
  useLayoutEffect(() => {
    const video = ref.current
    if (!video) return
    return bindVideoPreview(video, playback, {
      startSeconds, durationSeconds, trimInSeconds, trimOutSeconds, gain, muted,
    }, fps, setNotice)
  }, [playback, startSeconds, durationSeconds, trimInSeconds, trimOutSeconds, gain, muted, fps])

  return <>
    <video ref={ref} className="tl-monitor-media" src={url} preload="metadata" playsInline onError={onError} />
    {notice && <span className="tl-monitor-notice" role="status">{notice}</span>}
  </>
}

export function TimelineMonitor({
  variant,
  sequence,
  playback,
  resolveMediaUrl,
  onExpandToSplit,
  onReviewClip,
  takesByClipId,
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
  // Subscribe to the actual object, not its ID. A take or trim edit can keep
  // the same clip ID while changing the active source at a stationary cursor.
  const subscribeTime = useCallback((update: () => void) => playback.subscribeTime(update), [playback])
  const currentClip = () => resolveActiveClipAtTime(sequence, playback.getTime())
  const currentSubtitle = () => resolveActiveSubtitleAtTime(sequence, playback.getTime())
  const activeClip = useSyncExternalStore(subscribeTime, currentClip, currentClip)
  const subtitle = useSyncExternalStore(subscribeTime, currentSubtitle, currentSubtitle)
  const [pipOffset, setPipOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const timecodeRef = useRef<HTMLSpanElement | null>(null)
  const dragRef = useRef<{ startX: number; startY: number; baseX: number; baseY: number; bounds: DOMRect } | null>(null)
  const fps = sequence?.fps ?? 30
  const totalDuration = computeSequenceDuration(sequence)

  useEffect(() => {
    function updateTimecode(timeSeconds: number) {
      if (timecodeRef.current) timecodeRef.current.textContent = formatTimecode(timeSeconds, fps)
    }
    updateTimecode(playback.getTime())
    return playback.subscribeTime(updateTimecode)
  }, [fps, playback])

  const nextShot = !activeClip && !playState.playing && sequence?.clips.reduce<PersistedTimelineClip | null>(
    (next, clip) => clip.startSeconds > playback.getTime() && (!next || clip.startSeconds < next.startSeconds) ? clip : next, null,
  )
  const ratio = aspectRatioCss(sequence?.aspectRatio)
  const frameStyle = { aspectRatio: ratio, '--tl-ratio': ratio }
  const rawMediaUrl = activeClip?.assetId ? resolveMediaUrl?.(activeClip.assetId, activeClip.mediaKind) : undefined
  const [failedSource, setFailedSource] = useState<string>()
  const source = JSON.stringify([sequence?.id, activeClip?.id, activeClip?.assetId, activeClip?.mediaKind, rawMediaUrl])
  const safeMediaUrl = source !== failedSource && isSafeCanvasPreviewUrl(rawMediaUrl) ? rawMediaUrl : undefined
  const alternatives = activeClip && takesByClipId?.[activeClip.id]?.some((take) => !take.active)
  function mediaFailed() {
    playback.pause()
    setFailedSource(source)
  }

  function handlePipPointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (variant !== 'pip' || event.button !== 0 || !event.isPrimary) return
    if ((event.target as HTMLElement | null)?.closest('button')) return
    event.currentTarget.setPointerCapture?.(event.pointerId)
    dragRef.current = {
      bounds: (event.currentTarget.parentElement ?? event.currentTarget).getBoundingClientRect(),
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
    const { bounds, baseX, baseY } = dragRef.current
    setPipOffset({
      x: baseX + Math.max(6 - bounds.left, Math.min(dx, window.innerWidth - 6 - bounds.right)),
      y: baseY + Math.max(50 - bounds.top, Math.min(dy, window.innerHeight - 50 - bounds.bottom)),
    })
  }

  function handlePipPointerUp(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!dragRef.current) return
    event.currentTarget.releasePointerCapture?.(event.pointerId)
    dragRef.current = null
  }

  useEffect(() => {
    if (variant !== 'pip') return
    const reset = () => setPipOffset({ x: 0, y: 0 })
    window.addEventListener('resize', reset)
    return () => window.removeEventListener('resize', reset)
  }, [variant])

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
          onLostPointerCapture={() => { dragRef.current = null }}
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
          style={frameStyle}
        >
          {activeClip && safeMediaUrl && activeClip.mediaKind === 'video' ? (
            <TimelineVideo
              key={source} onError={mediaFailed}
              url={safeMediaUrl} clip={activeClip} playback={playback} fps={fps}
            />
          ) : activeClip && safeMediaUrl && activeClip.mediaKind === 'image' ? (
            <img key={source} onError={mediaFailed} className="tl-monitor-media" src={safeMediaUrl} alt={activeClip.label} />
          ) : activeClip ? (
            <div className="tl-monitor-animatic" data-testid="timeline-monitor-animatic">
              <span className="tl-monitor-animatic-badge">{activeClip.assetId ? '预览不可用' : '动态分镜预演'}</span>
              <strong>{activeClip.label}</strong>
              <small>
                {activeClip.assetId ? '当前素材无法预览，请核对已有结果'
                  : alternatives ? '已有素材，请在时间轴中选择镜次'
                    : '缺少素材，请核对画布中的已有结果'}
              </small>
              {source === failedSource && (
                <button type="button" className="tl-chip-btn" onClick={() => setFailedSource(undefined)}>重新加载预览</button>
              )}
              {onReviewClip && (
                <button type="button" className="tl-chip-btn" onClick={() => onReviewClip(activeClip)}>
                  {alternatives ? '选择已有镜次' : '回画布核对素材'}
                </button>
              )}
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
          ) : sequence?.clips.length ? (
            !playState.playing && <div className="tl-monitor-empty">
              <span>此处没有画面</span>
              {nextShot && <button type="button" className="tl-chip-btn" onClick={() => playback.seek(nextShot.startSeconds)}>跳到下一镜</button>}
            </div>
          ) : (
            <div className="tl-monitor-empty">
              <Film size={20} />
              <span>将画布镜头加入时间轴，或使用分镜模板快速编排</span>
            </div>
          )}

          {subtitle?.text && (
            <div
              className={`tl-monitor-subtitle is-pos-${subtitle.position ?? 'bottom'} is-size-${subtitle.size ?? 'md'}`}
              data-testid="timeline-monitor-subtitle"
            >
              <span>{subtitle.text}</span>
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
          <button type="button" className="tl-icon-btn" aria-label="停止并回到开头" title="停止并回到开头"
            onClick={() => { playback.pause(); playback.seek(0) }}>
            <Square size={12} fill="currentColor" />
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
          {variant === 'embedded' && sequence && <span className="tl-ratio" title="画面比例">{sequence.aspectRatio}</span>}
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
