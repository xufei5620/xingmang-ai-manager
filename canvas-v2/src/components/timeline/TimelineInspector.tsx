import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { Crosshair, Link2, Music, Sliders, Subtitles, Trash2, Video, Volume2, VolumeX } from 'lucide-react'
import {
  formatCanvasDateTime,
  linkModeLabels,
  timelineAspectRatios,
  timelineFpsOptions,
  transitionKindLabels,
  type PersistedTimelineAudioClip,
  type PersistedTimelineClip,
  type PersistedTimelineSubtitle,
  type PersistedWorkflowSequence,
  type TimelineAspectRatio,
  type TimelineExportState,
  type TimelineLinkMode,
  type TimelineSelection,
  type TimelineSubtitlePosition,
  type TimelineSubtitleSize,
  type TimelineTakeOption,
  type TimelineTransitionKind,
} from './timeline-dock-types'

export interface ScrubbableNumberFieldProps {
  label: string
  value: number
  min: number
  max: number
  step?: number
  unit?: string
  precision?: number
  disabled?: boolean
  testId?: string
  onChange: (next: number) => void
}

export function clampScrubValue(value: number, min: number, max: number, precision: number): number {
  const safe = Number.isFinite(value) ? value : min
  const clamped = Math.min(max, Math.max(min, safe))
  const factor = Math.pow(10, precision)
  return Math.round(clamped * factor) / factor
}

export function computeScrubDelta(deltaPx: number, step: number, shiftKey: boolean, altKey: boolean): number {
  const multiplier = shiftKey ? 0.1 : altKey ? 5 : 1
  return (deltaPx / 4) * step * multiplier
}

/**
 * Figma 风格可横向拖滑数值控件：
 * - 按住标签或数值区左右拖动即可平滑调节（Shift 0.1x 精细，Alt 5x 加速）；
 * - 点击或双击进入精确数字输入，Enter 提交，Escape 还原。
 */
export function ScrubbableNumberField({
  label,
  value,
  min,
  max,
  step = 0.1,
  unit = '',
  precision = 2,
  disabled = false,
  testId,
  onChange,
}: ScrubbableNumberFieldProps) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [scrubbing, setScrubbing] = useState(false)
  const dragRef = useRef<{ startX: number; baseValue: number; moved: boolean } | null>(null)

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (disabled || editing) return
    event.currentTarget.setPointerCapture?.(event.pointerId)
    dragRef.current = { startX: event.clientX, baseValue: value, moved: false }
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!dragRef.current || disabled) return
    const dx = event.clientX - dragRef.current.startX
    if (!dragRef.current.moved && Math.abs(dx) < 3) return
    dragRef.current.moved = true
    setScrubbing(true)
    const next = clampScrubValue(
      dragRef.current.baseValue + computeScrubDelta(dx, step, event.shiftKey, event.altKey),
      min,
      max,
      precision,
    )
    if (next !== value) onChange(next)
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!dragRef.current) return
    const moved = dragRef.current.moved
    dragRef.current = null
    setScrubbing(false)
    event.currentTarget.releasePointerCapture?.(event.pointerId)
    if (!moved && !disabled) {
      setDraft(value.toFixed(precision))
      setEditing(true)
    }
  }

  function commitDraft(): void {
    setEditing(false)
    const parsed = Number(draft.trim())
    if (!Number.isFinite(parsed)) return
    const next = clampScrubValue(parsed, min, max, precision)
    if (next !== value) onChange(next)
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLInputElement>): void {
    event.stopPropagation()
    if (event.key === 'Enter') {
      commitDraft()
    } else if (event.key === 'Escape') {
      setEditing(false)
    }
  }

  return (
    <div
      className={`tl-scrub-field${scrubbing ? ' is-scrubbing' : ''}${disabled ? ' is-disabled' : ''}`}
      data-testid={testId}
      role="spinbutton"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      title={`${label}：按住左右拖滑，Shift 精细调节，点击手输`}
    >
      <span className="tl-scrub-label">{label}</span>
      {editing ? (
        <input
          type="text"
          inputMode="decimal"
          className="tl-scrub-input"
          value={draft}
          autoFocus
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commitDraft}
          onKeyDown={handleKeyDown}
        />
      ) : (
        <span className="tl-scrub-value">
          {value.toFixed(precision)}
          {unit ? <small>{unit}</small> : null}
        </span>
      )}
    </div>
  )
}

export interface TimelineInspectorProps {
  sequence: PersistedWorkflowSequence | null
  selection: TimelineSelection
  takesByClipId?: Readonly<Record<string, readonly TimelineTakeOption[]>>
  exportState?: TimelineExportState
  onUpdateClip?: (clipId: string, patch: Partial<PersistedTimelineClip>) => void
  onSwitchTake?: (clipId: string, takeId: string) => void
  onDeleteClip?: (clipId: string) => void
  onLocateNode?: (nodeId: string) => void
  onUpdateSubtitle?: (subtitleId: string, patch: Partial<PersistedTimelineSubtitle>) => void
  onDeleteSubtitle?: (subtitleId: string) => void
  onUpdateAudioClip?: (audioId: string, patch: Partial<PersistedTimelineAudioClip>) => void
  onDeleteAudioClip?: (audioId: string) => void
  onUpdateSequenceMeta?: (patch: { name?: string; aspectRatio?: TimelineAspectRatio; fps?: number }) => void
}

export function TimelineInspector({
  sequence,
  selection,
  takesByClipId,
  exportState,
  onUpdateClip,
  onSwitchTake,
  onDeleteClip,
  onLocateNode,
  onUpdateSubtitle,
  onDeleteSubtitle,
  onUpdateAudioClip,
  onDeleteAudioClip,
  onUpdateSequenceMeta,
}: TimelineInspectorProps) {
  if (!sequence) {
    return (
      <aside className="tl-inspector" data-testid="timeline-inspector" aria-label="属性检查器">
        <div className="tl-inspector-head">
          <Sliders size={14} />
          <strong>属性检查器</strong>
        </div>
        <p className="tl-inspector-empty">暂无激活序列</p>
      </aside>
    )
  }

  const selectedClip = selection?.kind === 'clip'
    ? sequence.clips.find((clip) => clip.id === selection.id) ?? null
    : null
  const selectedSubtitle = selection?.kind === 'subtitle'
    ? (sequence.subtitles ?? []).find((sub) => sub.id === selection.id) ?? null
    : null
  const selectedAudio = selection?.kind === 'audio'
    ? (sequence.audioClips ?? []).find((audio) => audio.id === selection.id) ?? null
    : null

  return (
    <aside
      className="tl-inspector"
      data-testid="timeline-inspector"
      aria-label="属性检查器"
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="tl-inspector-head">
        {selectedClip ? <Video size={14} /> : selectedSubtitle ? <Subtitles size={14} /> : selectedAudio ? <Music size={14} /> : <Sliders size={14} />}
        <strong>
          {selectedClip ? '片段属性' : selectedSubtitle ? '字幕属性' : selectedAudio ? '音轨属性' : '序列属性'}
        </strong>
      </div>

      <div className="tl-inspector-body">
        {selectedClip ? (
          <>
            <label className="tl-field">
              <span>镜头名称</span>
              <input
                type="text"
                value={selectedClip.label}
                maxLength={160}
                onChange={(event) => onUpdateClip?.(selectedClip.id, { label: event.target.value })}
              />
            </label>

            {selectedClip.sourceNodeId && (
              <div className="tl-inspector-row">
                <button
                  type="button"
                  className="tl-chip-btn"
                  data-testid="inspector-locate-node"
                  onClick={() => onLocateNode?.(selectedClip.sourceNodeId!)}
                >
                  <Crosshair size={13} />
                  <span>定位画布源节点</span>
                </button>
                {selectedClip.borrowed && <span className="tl-badge is-ok">复用豁免计费</span>}
                {(selectedClip.unconfirmed || selectedClip.unrecorded) && (
                  <span className="tl-badge is-warn">保留原视频订单记录</span>
                )}
              </div>
            )}

            <label className="tl-field">
              <span><Link2 size={12} /> Live Link 联动策略</span>
              <select
                value={selectedClip.linkMode ?? 'slot-preserving'}
                onChange={(event) => onUpdateClip?.(selectedClip.id, { linkMode: event.target.value as TimelineLinkMode })}
              >
                {(Object.keys(linkModeLabels) as TimelineLinkMode[]).map((mode) => (
                  <option key={mode} value={mode}>{linkModeLabels[mode]}</option>
                ))}
              </select>
            </label>

            {(takesByClipId?.[selectedClip.id]?.length ?? 0) > 0 && (
              <label className="tl-field">
                <span>Take 版本栈</span>
                <select
                  value={selectedClip.takeId ?? ''}
                  onChange={(event) => onSwitchTake?.(selectedClip.id, event.target.value)}
                >
                  {takesByClipId![selectedClip.id].map((take) => (
                    <option key={take.takeId} value={take.takeId}>
                      {take.label}{take.durationSeconds ? ` (${take.durationSeconds.toFixed(1)}s)` : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <div className="tl-scrub-grid">
              <ScrubbableNumberField
                label="起始"
                unit="s"
                value={selectedClip.startSeconds}
                min={0}
                max={86400}
                step={0.1}
                testId="scrub-clip-start"
                onChange={(startSeconds) => onUpdateClip?.(selectedClip.id, { startSeconds })}
              />
              <ScrubbableNumberField
                label="时长"
                unit="s"
                value={selectedClip.durationSeconds}
                min={0.1}
                max={86400}
                step={0.1}
                testId="scrub-clip-duration"
                onChange={(durationSeconds) => onUpdateClip?.(selectedClip.id, { durationSeconds })}
              />
              <ScrubbableNumberField
                label="入点"
                unit="s"
                value={selectedClip.trimInSeconds}
                min={0}
                max={86400}
                step={0.1}
                testId="scrub-clip-trim-in"
                onChange={(trimInSeconds) => onUpdateClip?.(selectedClip.id, { trimInSeconds })}
              />
              <ScrubbableNumberField
                label="出点"
                unit="s"
                value={selectedClip.trimOutSeconds}
                min={0}
                max={86400}
                step={0.1}
                testId="scrub-clip-trim-out"
                onChange={(trimOutSeconds) => onUpdateClip?.(selectedClip.id, { trimOutSeconds })}
              />
            </div>

            <div className="tl-inspector-row">
              <ScrubbableNumberField
                label="音量"
                unit="%"
                value={Math.round((selectedClip.gain ?? 1) * 100)}
                min={0}
                max={200}
                step={5}
                precision={0}
                testId="scrub-clip-gain"
                onChange={(percent) => onUpdateClip?.(selectedClip.id, { gain: Math.round(percent) / 100 })}
              />
              <button
                type="button"
                className={`tl-icon-btn${selectedClip.muted ? ' is-active' : ''}`}
                aria-label={selectedClip.muted ? '取消片段静音' : '静音此片段'}
                aria-pressed={Boolean(selectedClip.muted)}
                onClick={() => onUpdateClip?.(selectedClip.id, { muted: !selectedClip.muted })}
              >
                {selectedClip.muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
              </button>
            </div>

            <div className="tl-inspector-section">
              <label className="tl-field">
                <span>尾端转场</span>
                <select
                  value={selectedClip.transitionOut?.kind ?? 'cut'}
                  onChange={(event) => {
                    const kind = event.target.value as TimelineTransitionKind
                    onUpdateClip?.(selectedClip.id, {
                      transitionOut: {
                        kind,
                        durationSeconds: kind === 'cut' ? 0 : (selectedClip.transitionOut?.durationSeconds || 0.5),
                      },
                    })
                  }}
                >
                  {(Object.keys(transitionKindLabels) as TimelineTransitionKind[]).map((kind) => (
                    <option key={kind} value={kind}>{transitionKindLabels[kind]}</option>
                  ))}
                </select>
              </label>
              {(selectedClip.transitionOut?.kind ?? 'cut') !== 'cut' && (
                <ScrubbableNumberField
                  label="转场时长"
                  unit="s"
                  value={selectedClip.transitionOut?.durationSeconds ?? 0.5}
                  min={0.1}
                  max={5}
                  step={0.1}
                  testId="scrub-transition-duration"
                  onChange={(durationSeconds) => onUpdateClip?.(selectedClip.id, {
                    transitionOut: {
                      kind: selectedClip.transitionOut?.kind ?? 'dissolve',
                      durationSeconds,
                    },
                  })}
                />
              )}
            </div>

            {onDeleteClip && (
              <button
                type="button"
                className="tl-danger-btn"
                onClick={() => onDeleteClip(selectedClip.id)}
              >
                <Trash2 size={13} />
                <span>从时间轴移除（保留画布节点）</span>
              </button>
            )}
          </>
        ) : selectedSubtitle ? (
          <>
            <label className="tl-field">
              <span>字幕正文</span>
              <textarea
                rows={3}
                maxLength={2000}
                value={selectedSubtitle.text}
                onChange={(event) => onUpdateSubtitle?.(selectedSubtitle.id, { text: event.target.value })}
              />
            </label>
            <div className="tl-scrub-grid">
              <ScrubbableNumberField
                label="开始"
                unit="s"
                value={selectedSubtitle.startSeconds}
                min={0}
                max={86400}
                step={0.1}
                onChange={(startSeconds) => onUpdateSubtitle?.(selectedSubtitle.id, { startSeconds })}
              />
              <ScrubbableNumberField
                label="时长"
                unit="s"
                value={selectedSubtitle.durationSeconds}
                min={0.2}
                max={86400}
                step={0.1}
                onChange={(durationSeconds) => onUpdateSubtitle?.(selectedSubtitle.id, { durationSeconds })}
              />
            </div>
            <div className="tl-inspector-grid-2">
              <label className="tl-field">
                <span>位置</span>
                <select
                  value={selectedSubtitle.position ?? 'bottom'}
                  onChange={(event) => onUpdateSubtitle?.(selectedSubtitle.id, { position: event.target.value as TimelineSubtitlePosition })}
                >
                  <option value="bottom">底部</option>
                  <option value="center">居中</option>
                  <option value="top">顶部</option>
                </select>
              </label>
              <label className="tl-field">
                <span>字号</span>
                <select
                  value={selectedSubtitle.size ?? 'md'}
                  onChange={(event) => onUpdateSubtitle?.(selectedSubtitle.id, { size: event.target.value as TimelineSubtitleSize })}
                >
                  <option value="sm">小</option>
                  <option value="md">中</option>
                  <option value="lg">大</option>
                </select>
              </label>
            </div>
            {onDeleteSubtitle && (
              <button type="button" className="tl-danger-btn" onClick={() => onDeleteSubtitle(selectedSubtitle.id)}>
                <Trash2 size={13} />
                <span>删除字幕条</span>
              </button>
            )}
          </>
        ) : selectedAudio ? (
          <>
            <label className="tl-field">
              <span>音频名称</span>
              <input
                type="text"
                maxLength={160}
                value={selectedAudio.label}
                onChange={(event) => onUpdateAudioClip?.(selectedAudio.id, { label: event.target.value })}
              />
            </label>
            <div className="tl-scrub-grid">
              <ScrubbableNumberField
                label="起始"
                unit="s"
                value={selectedAudio.startSeconds}
                min={0}
                max={86400}
                step={0.1}
                onChange={(startSeconds) => onUpdateAudioClip?.(selectedAudio.id, { startSeconds })}
              />
              <ScrubbableNumberField
                label="时长"
                unit="s"
                value={selectedAudio.durationSeconds}
                min={0.1}
                max={86400}
                step={0.1}
                onChange={(durationSeconds) => onUpdateAudioClip?.(selectedAudio.id, { durationSeconds })}
              />
              <ScrubbableNumberField
                label="音量"
                unit="%"
                value={Math.round(selectedAudio.gain * 100)}
                min={0}
                max={200}
                step={5}
                precision={0}
                onChange={(percent) => onUpdateAudioClip?.(selectedAudio.id, { gain: Math.round(percent) / 100 })}
              />
              <ScrubbableNumberField
                label="淡出"
                unit="s"
                value={selectedAudio.fadeOutSeconds ?? 0}
                min={0}
                max={10}
                step={0.2}
                onChange={(fadeOutSeconds) => onUpdateAudioClip?.(selectedAudio.id, { fadeOutSeconds })}
              />
            </div>
            <div className="tl-inspector-row">
              <button
                type="button"
                className={`tl-chip-btn${selectedAudio.muted ? ' is-active' : ''}`}
                onClick={() => onUpdateAudioClip?.(selectedAudio.id, { muted: !selectedAudio.muted })}
              >
                {selectedAudio.muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
                <span>{selectedAudio.muted ? '已静音' : '静音此音频'}</span>
              </button>
            </div>
            {onDeleteAudioClip && (
              <button type="button" className="tl-danger-btn" onClick={() => onDeleteAudioClip(selectedAudio.id)}>
                <Trash2 size={13} />
                <span>移除音频片段</span>
              </button>
            )}
          </>
        ) : (
          <>
            <label className="tl-field">
              <span>序列名称</span>
              <input
                type="text"
                maxLength={160}
                value={sequence.name}
                onChange={(event) => onUpdateSequenceMeta?.({ name: event.target.value })}
              />
            </label>
            <div className="tl-inspector-grid-2">
              <label className="tl-field">
                <span>画幅比例</span>
                <select
                  value={sequence.aspectRatio}
                  onChange={(event) => onUpdateSequenceMeta?.({ aspectRatio: event.target.value as TimelineAspectRatio })}
                >
                  {timelineAspectRatios.map((ratio) => (
                    <option key={ratio} value={ratio}>{ratio}</option>
                  ))}
                </select>
              </label>
              <label className="tl-field">
                <span>帧率</span>
                <select
                  value={sequence.fps}
                  onChange={(event) => onUpdateSequenceMeta?.({ fps: Number(event.target.value) })}
                >
                  {timelineFpsOptions.map((fps) => (
                    <option key={fps} value={fps}>{fps} fps</option>
                  ))}
                </select>
              </label>
            </div>
            <div className="tl-inspector-meta">
              <span>镜头数：{sequence.clips.length}</span>
              <span>字幕条：{sequence.subtitles?.length ?? 0}</span>
              <span>音频段：{sequence.audioClips?.length ?? 0}</span>
              {exportState?.exportedAt && (
                <span>最近导出：{formatCanvasDateTime(exportState.exportedAt)}</span>
              )}
            </div>
          </>
        )}
      </div>
    </aside>
  )
}
