import { useId, useState, type PointerEvent } from 'react'
import { IconButton } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import type { MaskStroke } from './types'

interface Size {
  width: number
  height: number
}

const maskTools: ReadonlyArray<{ tool: MaskStroke['tool']; icon: IconName; label: string }> = [
  { tool: 'lasso', icon: 'lasso', label: '圈选' },
  { tool: 'brush', icon: 'brush', label: '画笔' },
  { tool: 'eraser', icon: 'eraser', label: '橡皮' },
]

export function strokePath(stroke: MaskStroke, size: Size): string {
  const path = stroke.points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${(x * size.width).toFixed(1)} ${(y * size.height).toFixed(1)}`).join('')
  if (stroke.tool === 'lasso') return `${path}Z`
  // 只点了一下也要留个圆点。
  return stroke.points.length === 1 ? `${path}l.1 0` : path
}

interface MaskSurfaceProps {
  size: Size
  strokes: ReadonlyArray<MaskStroke>
  tool: MaskStroke['tool']
  brushSize: number
  onStroke(stroke: MaskStroke): void
}

/** 盖在图上圈选、涂抹的那一层。 */
export function MaskSurface({ size, strokes, tool, brushSize, onStroke }: MaskSurfaceProps) {
  const maskId = useId()
  const [draft, setDraft] = useState<MaskStroke | null>(null)
  function pointAt(event: PointerEvent<SVGSVGElement>): readonly [number, number] {
    const box = event.currentTarget.getBoundingClientRect()
    return [Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)), Math.max(0, Math.min(1, (event.clientY - box.top) / box.height))]
  }
  function finish() {
    if (draft && (draft.tool !== 'lasso' || draft.points.length > 2)) onStroke(draft)
    setDraft(null)
  }
  return (
    <svg
      className="canvas-mask"
      width={size.width}
      height={size.height}
      viewBox={`0 0 ${size.width} ${size.height}`}
      role="img"
      aria-label={strokes.length > 0 ? `修改区域，已画 ${strokes.length} 笔` : '修改区域，在图上按住拖动来选择'}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        setDraft({ tool, points: [pointAt(event)], width: brushSize / size.width })
      }}
      onPointerMove={(event) => {
        if (draft) setDraft({ ...draft, points: [...draft.points, pointAt(event)] })
      }}
      onPointerUp={finish}
      onPointerCancel={() => setDraft(null)}
    >
      <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width={size.width} height={size.height}>
        {strokes.map((stroke, index) => stroke.tool === 'lasso'
          ? <path key={index} d={strokePath(stroke, size)} fill="#fff" />
          : <path key={index} d={strokePath(stroke, size)} fill="none" stroke={stroke.tool === 'eraser' ? '#000' : '#fff'} strokeWidth={stroke.width * size.width} strokeLinecap="round" strokeLinejoin="round" />)}
      </mask>
      <rect width={size.width} height={size.height} fill="#3f7fd8" opacity=".42" mask={`url(#${maskId})`} />
      {strokes.map((stroke, index) => stroke.tool === 'lasso' && <path key={index} d={strokePath(stroke, size)} fill="none" stroke="#fff" strokeWidth="2.6" strokeDasharray="8 6" mask={`url(#${maskId})`} />)}
      {draft && <path className={`draft ${draft.tool}`} d={draft.tool === 'lasso' ? strokePath(draft, size).slice(0, -1) : strokePath(draft, size)} strokeWidth={draft.tool === 'lasso' ? 2.6 : draft.width * size.width} />}
    </svg>
  )
}

interface MaskToolbarProps {
  /** 只留图标，文字放进提示里。 */
  compact?: boolean
  tool: MaskStroke['tool']
  brushSize: number
  hasStrokes: boolean
  onToolChange(tool: MaskStroke['tool']): void
  onBrushSizeChange(size: number): void
  onUndo(): void
  onClear(): void
}

export function MaskToolbar({ compact, tool, brushSize, hasStrokes, onToolChange, onBrushSizeChange, onUndo, onClear }: MaskToolbarProps) {
  const dot = 8 + brushSize / 5
  return (
    <div className={compact ? 'canvas-mask-tools compact' : 'canvas-mask-tools'} role="toolbar" aria-label="选区工具" aria-orientation="vertical">
      {maskTools.map((item) => <button key={item.tool} type="button" title={item.label} aria-pressed={item.tool === tool} onClick={() => onToolChange(item.tool)}><Icon name={item.icon} size={17} /><span>{item.label}</span></button>)}
      <i />
      <label className={tool === 'lasso' ? 'off' : undefined}><span style={{ width: dot, height: dot }} /><input type="range" min={8} max={90} value={brushSize} aria-label="粗细" disabled={tool === 'lasso'} onChange={(event) => onBrushSizeChange(Number(event.target.value))} /></label>
      <i />
      <IconButton icon="undo-2" iconSize={17} label="撤销上一笔" disabled={!hasStrokes} onClick={onUndo} />
      <button type="button" disabled={!hasStrokes} onClick={onClear}>清除</button>
    </div>
  )
}
