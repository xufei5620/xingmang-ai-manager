import { useState } from 'react'
import {
  Crosshair,
  Diamond,
  Layers,
  MoveHorizontal,
  SlidersHorizontal,
  Type,
  Volume2,
  Wand2,
} from 'lucide-react'
import { getActiveTake, getClipGapDuration } from './mock-data'
import type { SequenceTrackData, SubtitlePosition, TimelineClip, TransitionType } from './types'

interface ScrubbableFieldProps {
  label: string
  value: number
  unit: string
  min: number
  max: number
  step: number
  decimals?: number
  onChange: (nextValue: number) => void
}

function ScrubbableNumberField({
  label,
  value,
  unit,
  min,
  max,
  step,
  decimals = 1,
  onChange,
}: ScrubbableFieldProps) {
  const [dragging, setDragging] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')

  function clamp(val: number): number {
    const rounded = Math.round(val / step) * step
    return Number(Math.min(max, Math.max(min, rounded)).toFixed(decimals))
  }

  function handlePointerDown(event: React.MouseEvent<HTMLDivElement>) {
    if (editing) return
    event.preventDefault()
    const startX = event.clientX
    const startVal = value
    setDragging(true)

    function onMove(moveEvent: MouseEvent) {
      const dx = moveEvent.clientX - startX
      const sensitivity = moveEvent.shiftKey ? 0.25 : 1
      const deltaSteps = Math.round((dx / 6) * sensitivity)
      onChange(clamp(startVal + deltaSteps * step))
    }

    function onUp() {
      setDragging(false)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  return (
    <div className={`scrub-field ${dragging ? 'is-dragging' : ''}`}>
      <div
        className="scrub-label"
        onMouseDown={handlePointerDown}
        title="按住左右拖拽实时微调数值（按住 Shift 更精细）"
      >
        <MoveHorizontal size={11} className="scrub-arrows" />
        <span>{label}</span>
      </div>
      {editing ? (
        <input
          className="scrub-input mono-num"
          value={draft}
          autoFocus
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => {
            const parsed = Number.parseFloat(draft)
            if (Number.isFinite(parsed)) onChange(clamp(parsed))
            setEditing(false)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              const parsed = Number.parseFloat(draft)
              if (Number.isFinite(parsed)) onChange(clamp(parsed))
              setEditing(false)
            }
            if (event.key === 'Escape') setEditing(false)
          }}
        />
      ) : (
        <button
          type="button"
          className="scrub-value mono-num"
          onMouseDown={(event) => {
            if (event.detail === 1) handlePointerDown(event as unknown as React.MouseEvent<HTMLDivElement>)
          }}
          onDoubleClick={() => {
            setDraft(value.toFixed(decimals))
            setEditing(true)
          }}
          title="左右拖拽数值微调，双击可键入精确值"
        >
          {value.toFixed(decimals)}
          <span>{unit}</span>
        </button>
      )}
    </div>
  )
}

export interface InspectorPanelProps {
  sequence: SequenceTrackData
  selectedClip: TimelineClip | null
  onUpdateClip: (clipId: string, updater: (clip: TimelineClip) => TimelineClip) => void
  onSelectClipTake: (clipId: string, takeId: string) => void
  onCloseGap: (clipId: string) => void
  onUpdateSequenceAudio: (patch: Partial<Pick<SequenceTrackData, 'bgmGain' | 'bgmFadeOutSec' | 'subtitlePosition'>>) => void
  onFocusCanvasNode: (nodeId: string) => void
}

export function InspectorPanel({
  sequence,
  selectedClip,
  onUpdateClip,
  onSelectClipTake,
  onCloseGap,
  onUpdateSequenceAudio,
  onFocusCanvasNode,
}: InspectorPanelProps) {
  if (!selectedClip) {
    return (
      <aside className="inspector-panel" aria-label="上下文属性检查器">
        <div className="inspector-head">
          <SlidersHorizontal size={14} />
          <strong>属性检查器</strong>
        </div>
        <div className="inspector-empty">
          <p>在下方时间轴点选任意镜头片段，即可使用左右拖滑数字微调剪头、剪尾、字幕与混音参数。</p>
        </div>
      </aside>
    )
  }

  const activeTake = getActiveTake(selectedClip.takes, selectedClip.activeTakeId)
  const gapDuration = getClipGapDuration(selectedClip)

  return (
    <aside className="inspector-panel" aria-label="上下文属性检查器">
      <div className="inspector-head">
        <div className="inspector-head-title">
          <SlidersHorizontal size={14} />
          <strong>镜头精修 · {selectedClip.shotCode}</strong>
        </div>
        <button
          type="button"
          className="inspector-link-btn"
          onClick={() => onFocusCanvasNode(selectedClip.nodeId)}
          title="切回画布并居中定位该镜头节点"
        >
          <Crosshair size={12} />
          <span>画布定位</span>
        </button>
      </div>

      <div className="inspector-scroll">
        <div className="inspector-card">
          <div className="inspector-card-title">
            <Layers size={12} />
            <span>裁剪与倍速（左右拖滑标签调数）</span>
          </div>
          <div className="scrub-grid">
            <ScrubbableNumberField
              label="裁剪开头"
              value={selectedClip.trimStart}
              unit="s"
              min={0}
              max={Math.max(0, selectedClip.trimEnd - 0.6)}
              step={0.1}
              onChange={(nextStart) =>
                onUpdateClip(selectedClip.id, (clip) => {
                  const nextSlot = Math.max(0.8, Number(((clip.trimEnd - nextStart) / clip.speed).toFixed(2)))
                  return { ...clip, trimStart: nextStart, slotDuration: nextSlot }
                })
              }
            />
            <ScrubbableNumberField
              label="裁剪结尾"
              value={selectedClip.trimEnd}
              unit="s"
              min={Math.min(activeTake.duration, selectedClip.trimStart + 0.6)}
              max={activeTake.duration}
              step={0.1}
              onChange={(nextEnd) =>
                onUpdateClip(selectedClip.id, (clip) => {
                  const nextSlot = Math.max(0.8, Number(((nextEnd - clip.trimStart) / clip.speed).toFixed(2)))
                  return { ...clip, trimEnd: nextEnd, slotDuration: nextSlot }
                })
              }
            />
            <ScrubbableNumberField
              label="播放倍速"
              value={selectedClip.speed}
              unit="x"
              min={0.5}
              max={2.0}
              step={0.05}
              decimals={2}
              onChange={(nextSpeed) =>
                onUpdateClip(selectedClip.id, (clip) => ({ ...clip, speed: nextSpeed }))
              }
            />
          </div>
        </div>

        <div className="inspector-card">
          <div className="inspector-card-title">
            <Type size={12} />
            <span>字幕文案与位置</span>
          </div>
          <textarea
            className="inspector-textarea"
            rows={2}
            value={selectedClip.subtitle}
            onChange={(event) =>
              onUpdateClip(selectedClip.id, (clip) => ({ ...clip, subtitle: event.target.value }))
            }
            aria-label="编辑当前镜头字幕"
          />
          <div className="inspector-pos-row">
            {(['bottom', 'center', 'top'] as SubtitlePosition[]).map((pos) => (
              <button
                key={pos}
                type="button"
                className={`inspector-chip ${sequence.subtitlePosition === pos ? 'is-active' : ''}`}
                onClick={() => onUpdateSequenceAudio({ subtitlePosition: pos })}
              >
                {pos === 'bottom' ? '底部' : pos === 'center' ? '中间' : '顶部'}
              </button>
            ))}
          </div>
        </div>

        <div className="inspector-card">
          <div className="inspector-card-title">
            <Volume2 size={12} />
            <span>音轨混音与片尾淡出</span>
          </div>
          <div className="scrub-grid">
            <ScrubbableNumberField
              label="原声 / 旁白音量"
              value={selectedClip.voiceGain}
              unit="%"
              min={0}
              max={150}
              step={2}
              decimals={0}
              onChange={(nextGain) =>
                onUpdateClip(selectedClip.id, (clip) => ({ ...clip, voiceGain: nextGain }))
              }
            />
            <ScrubbableNumberField
              label="背景配乐音量"
              value={sequence.bgmGain}
              unit="%"
              min={0}
              max={150}
              step={2}
              decimals={0}
              onChange={(nextGain) => onUpdateSequenceAudio({ bgmGain: nextGain })}
            />
            <ScrubbableNumberField
              label="片尾渐弱淡出"
              value={sequence.bgmFadeOutSec}
              unit="s"
              min={0}
              max={5}
              step={0.2}
              decimals={1}
              onChange={(nextFade) => onUpdateSequenceAudio({ bgmFadeOutSec: nextFade })}
            />
          </div>
        </div>

        <div className="inspector-card">
          <div className="inspector-card-title">
            <Wand2 size={12} />
            <span>切换镜头版本（不打乱后续镜头）</span>
          </div>
          <div className="inspector-takes">
            {selectedClip.takes.map((take) => {
              const active = take.id === selectedClip.activeTakeId
              return (
                <button
                  key={take.id}
                  type="button"
                  className={`inspector-take-row ${active ? 'is-active' : ''}`}
                  onClick={() => onSelectClipTake(selectedClip.id, take.id)}
                >
                  <div>
                    <strong>{take.label} · {take.cameraNote}</strong>
                    <span>{take.colorNote}</span>
                  </div>
                  <span className="mono-num">{take.duration.toFixed(1)}s</span>
                </button>
              )
            })}
          </div>
          {gapDuration > 0 ? (
            <button
              type="button"
              className="inspector-gap-btn"
              onClick={() => onCloseGap(selectedClip.id)}
            >
              <span>此版本略短（空余 {gapDuration.toFixed(1)}s）· 一键吸附补齐</span>
            </button>
          ) : null}
        </div>

        <div className="inspector-card">
          <div className="inspector-card-title">
            <Diamond size={12} />
            <span>末尾接缝转场</span>
          </div>
          <div className="inspector-pos-row">
            {(
              [
                { value: 'cut', label: '硬切' },
                { value: 'dissolve', label: '叠化 0.4s' },
                { value: 'fadeBlack', label: '闪黑 0.4s' },
              ] as Array<{ value: TransitionType; label: string }>
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`inspector-chip ${selectedClip.transitionOut === opt.value ? 'is-active' : ''}`}
                onClick={() =>
                  onUpdateClip(selectedClip.id, (clip) => ({
                    ...clip,
                    transitionOut: opt.value,
                    transitionDuration: opt.value === 'cut' ? 0 : 0.4,
                  }))
                }
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </aside>
  )
}
