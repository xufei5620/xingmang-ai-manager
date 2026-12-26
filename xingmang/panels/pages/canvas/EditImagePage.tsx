import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { PageHeader } from '../../app/PageHeader'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import type { ToastMessage } from '../../ui/Toast'
import { useBoardSize } from './board/use-board-size'
import { cropRatios, dragCrop, fitCrop, type CropHandle } from './crop'
import { editToolAvailable } from './features'
import { BlockNotice, ModelBar, pictureWork, SizePicker, SpendButton } from './GenerationControls'
import { maximumPrompt } from './generation-options'
import { MaskSurface, MaskToolbar } from './MaskEditor'
import { describeProblem, ProblemButton } from './OutputTile'
import { useSubmitOnce } from './use-submit-once'
import type { CanvasFeatures, CropBox, EditableImage, EditBackground, EditRequest, EditTool, ExtendSide, GenerationOptions, GenerationOutput, ImageVersion, MaskStroke } from './types'

const tools: ReadonlyArray<{ tool: EditTool; icon: IconName; label: string }> = [
  { tool: 'mask', icon: 'brush', label: '局部修改' },
  { tool: 'background', icon: 'image', label: '更换背景' },
  { tool: 'cutout', icon: 'scissors', label: '抠图' },
  { tool: 'extend', icon: 'unfold-horizontal', label: '扩展画面' },
  { tool: 'crop', icon: 'crop', label: '裁剪' },
  { tool: 'angle', icon: 'rotate-3d', label: '调整角度' },
]
const placeholders: Readonly<Record<'mask' | 'background' | 'extend', string>> = {
  mask: '圈选需要修改的区域，并描述修改内容',
  background: '描述新的背景',
  extend: '描述延伸内容（选填）',
}
const anglePresets = [
  { label: '正面', horizontal: 0, vertical: 0 },
  { label: '左侧', horizontal: -45, vertical: 0 },
  { label: '右侧', horizontal: 45, vertical: 0 },
  { label: '俯视', horizontal: 0, vertical: 40 },
]
const cubeFaces = ['front', 'back', 'left', 'right', 'top', 'bottom'] as const
const cropHandles: ReadonlyArray<CropHandle> = ['nw', 'ne', 'sw', 'se']

export interface EditImageStart {
  tool?: EditTool
  prompts?: Partial<Record<EditTool, string>>
  strokes?: ReadonlyArray<MaskStroke>
  maskTool?: MaskStroke['tool']
  crop?: CropBox
  /** 已经裁好、还没存的样子。 */
  cropped?: CropBox
  angle?: { horizontal: number; vertical: number }
}

/** 抠图在本机做，要几秒；没做成时主程序写好原因。 */
export interface LocalWork {
  running: boolean
  problem?: string
}

export interface EditImagePageProps {
  features: CanvasFeatures
  image: EditableImage | undefined
  versions: ReadonlyArray<ImageVersion>
  currentVersionId: string | undefined
  backgrounds: ReadonlyArray<EditBackground>
  options: GenerationOptions
  submitting?: boolean
  /** 这张图上还没出来、没成的几张；做好的进了 `versions` 就不用再给。 */
  outputs?: ReadonlyArray<GenerationOutput>
  cutout?: LocalWork
  start?: EditImageStart
  onPickImage(): void
  onStop(): void
  onRetry(outputId: string): void
  onCheck(outputId: string): void
  onSubmit(request: EditRequest): void
  onCrop(box: CropBox): void
  onUndo(): void
  onOpenVersion(id: string): void
  onAddToBoard(): void
  onDownload(): void
  onNotify(message: ToastMessage): void
}

interface CropFrameProps {
  box: CropBox
  /** 屏幕上的一个像素等于原图几个。 */
  factor: number
  ratio: number | undefined
  size: { width: number; height: number }
  onChange(box: CropBox): void
}

function CropFrame({ box, factor, ratio, size, onChange }: CropFrameProps) {
  const [drag, setDrag] = useState<{ handle: CropHandle | null; x: number; y: number; box: CropBox } | null>(null)
  function start(event: PointerEvent<HTMLDivElement>) {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    const handle = cropHandles.find((item) => event.target instanceof Element && event.target.getAttribute('data-handle') === item) ?? null
    setDrag({ handle, x: event.clientX, y: event.clientY, box })
  }
  const nudges: Readonly<Record<string, { x: number; y: number }>> = { ArrowLeft: { x: -4, y: 0 }, ArrowRight: { x: 4, y: 0 }, ArrowUp: { x: 0, y: -4 }, ArrowDown: { x: 0, y: 4 } }
  return (
    <div
      className="canvas-crop"
      role="group"
      tabIndex={0}
      aria-label="裁剪范围，方向键移动，按住 Shift 改大小"
      style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
      onPointerDown={start}
      onPointerMove={(event) => { if (drag) onChange(dragCrop(drag.box, drag.handle, { x: event.clientX - drag.x, y: event.clientY - drag.y }, ratio, size)) }}
      onPointerUp={() => setDrag(null)}
      onPointerCancel={() => setDrag(null)}
      onKeyDown={(event) => {
        const nudge = nudges[event.key]
        if (!nudge) return
        event.preventDefault()
        onChange(dragCrop(box, event.shiftKey ? 'se' : null, nudge, ratio, size))
      }}
    >
      <u /><u /><u /><u />
      {cropHandles.map((handle) => <b key={handle} data-handle={handle} className={handle} />)}
      <span>{Math.round(box.width * factor)} × {Math.round(box.height * factor)}</span>
    </div>
  )
}

export function EditImagePage({ features, image, versions, currentVersionId, backgrounds, options, submitting, outputs = [], cutout, start, onPickImage, onStop, onRetry, onCheck, onSubmit, onCrop, onUndo, onOpenVersion, onAddToBoard, onDownload, onNotify }: EditImagePageProps) {
  const available = tools.filter((item) => editToolAvailable(item.tool, features))
  const [tool, setTool] = useState<EditTool>(() => available.find((item) => item.tool === start?.tool)?.tool ?? available[0]?.tool ?? 'crop')
  const once = useSubmitOnce(cutout?.running)
  const [prompts, setPrompts] = useState<Partial<Record<EditTool, string>>>(start?.prompts ?? {})
  const [strokes, setStrokes] = useState(start?.strokes ?? [])
  const [maskTool, setMaskTool] = useState<MaskStroke['tool']>(start?.maskTool ?? 'lasso')
  const [brushSize, setBrushSize] = useState(34)
  const [backgroundId, setBackgroundId] = useState<string | undefined>(backgrounds[0]?.id)
  const [sides, setSides] = useState<ReadonlyArray<ExtendSide>>([])
  const [ratioId, setRatioId] = useState('1:1')
  /** 都按原图的像素记，窗口变大变小时框还圈着同一块。 */
  const [crop, setCrop] = useState<CropBox | undefined>(start?.crop)
  const [cropped, setCropped] = useState<CropBox | undefined>(start?.cropped)
  const [angle, setAngle] = useState(start?.angle ?? { horizontal: -28, vertical: 12 })
  const stage = useRef<HTMLDivElement>(null)
  const side = useRef<HTMLDivElement>(null)
  const stageSize = useBoardSize(stage)

  if (!image) {
    return (
      <div className="canvas-section">
        <PageHeader title="修改图片" />
        <div className="canvas-nothing"><Icon name="image-plus" size={34} /><b>选择要修改的图片</b><span>支持局部修改、更换背景、抠图、裁剪和调整角度</span><Button variant="primary" onClick={onPickImage}>选择图片</Button></div>
      </div>
    )
  }
  const masking = tool === 'mask' && !cropped
  // 窗口窄的时候选区工具只留图标，图才不会缩成一小条。
  const compact = stageSize.width < 420
  const room = { width: Math.max(80, stageSize.width - (masking ? compact ? 84 : 160 : 32)), height: Math.max(80, stageSize.height - 42) }
  const shown = cropped ?? { x: 0, y: 0, width: image.width, height: image.height }
  const scale = Math.min(room.width / shown.width, room.height / shown.height)
  const size = { width: shown.width * scale, height: shown.height * scale }
  const factor = 1 / scale
  const ratio = cropRatios.find(({ id }) => id === ratioId)?.value
  const cropOnScreen = crop
    ? { x: crop.x * scale, y: crop.y * scale, width: crop.width * scale, height: crop.height * scale }
    : fitCrop({ x: 12, y: 12, width: size.width - 24, height: size.height - 24 }, ratio, size)
  const keepCrop = (box: CropBox) => setCrop({ x: box.x / scale, y: box.y / scale, width: box.width / scale, height: box.height / scale })
  const wholePixels = (box: CropBox): CropBox => ({ x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) })
  const prompt = prompts[tool] ?? ''

  function applyCrop() {
    const box = { x: cropOnScreen.x * factor, y: cropOnScreen.y * factor, width: cropOnScreen.width * factor, height: cropOnScreen.height * factor }
    setCropped(box)
    onCrop(wholePixels(box))
    onNotify({ text: '已裁剪', actionLabel: '撤销', onAction: () => setCropped(undefined) })
  }
  function clearStrokes() {
    const before = strokes
    setStrokes([])
    onNotify({ text: '已清除选区', actionLabel: '撤销', onAction: () => setStrokes(before) })
  }
  function submit() {
    const text = prompt.trim()
    if (tool === 'mask') onSubmit({ tool, prompt: text, strokes })
    else if (tool === 'background') onSubmit({ tool, prompt: text, backgroundId })
    else if (tool === 'cutout') onSubmit({ tool })
    else if (tool === 'extend') onSubmit({ tool, prompt: text, sides })
    else if (tool === 'angle') onSubmit({ tool, ...angle })
  }
  // 窗口矮时结果在下面，有了新动静就滚到眼前，客户不会以为没反应又点一次。
  const news = outputs.map(({ id, status }) => `${id} ${status}`).join()
  useEffect(() => {
    if (news) side.current?.querySelector('.canvas-edit-result')?.scrollIntoView({ block: 'nearest' })
  }, [news])
  const waiting = outputs.filter(({ status }) => status === 'running' || status === 'queued').length
  const incomplete = (tool === 'mask' && (strokes.length === 0 || !prompt.trim())) || (tool === 'background' && !prompt.trim() && !backgroundId) || (tool === 'extend' && sides.length === 0)

  function generateButton(task: 'mask' | 'edit') {
    return <SpendButton task={task} options={options} label="生成" work={pictureWork(options, task)} incomplete={incomplete} submitting={submitting || waiting > 0} onSubmit={submit} />
  }

  let panel: ReactNode
  if (tool === 'crop') {
    panel = (
      <div className="canvas-card canvas-edit-panel">
        {cropped
          ? <div className="canvas-cropped"><Icon name="circle-check" size={18} /><b>已裁剪为 {Math.round(cropped.width)} × {Math.round(cropped.height)}</b><Button onClick={() => setCropped(undefined)}>重新裁剪</Button></div>
          : (
            <>
              <div className="canvas-crop-ratios" role="radiogroup" aria-label="裁剪比例">
                {cropRatios.map((item) => (
                  <button key={item.id} type="button" role="radio" aria-checked={item.id === ratioId} onClick={() => { setRatioId(item.id); keepCrop(fitCrop(cropOnScreen, item.value, size)) }}><b>{item.label}</b><small>{item.detail}</small></button>
                ))}
              </div>
              <Button variant="primary" className="canvas-crop-button" onClick={applyCrop}>裁剪</Button>
            </>
          )}
      </div>
    )
  } else if (tool === 'angle') {
    panel = (
      <div className="canvas-card canvas-edit-panel angle">
        <div className="canvas-cube" aria-hidden="true"><div style={{ transform: `rotateX(${-angle.vertical}deg) rotateY(${angle.horizontal}deg)` }}>{cubeFaces.map((face) => <i key={face} className={face}>{face === 'front' && <img src={image.url} alt="" />}</i>)}</div></div>
        <div className="xm-segmented canvas-angle-presets" role="radiogroup" aria-label="常用角度">
          {anglePresets.map(({ label, horizontal, vertical }) => <button key={label} type="button" role="radio" aria-checked={angle.horizontal === horizontal && angle.vertical === vertical} onClick={() => setAngle({ horizontal, vertical })}>{label}</button>)}
        </div>
        <label className="canvas-angle"><span>水平</span><input type="range" min={-90} max={90} value={angle.horizontal} aria-label="水平角度" onChange={(event) => setAngle({ ...angle, horizontal: Number(event.target.value) })} /><em className="xm-number">{angle.horizontal}°</em></label>
        <label className="canvas-angle"><span>俯仰</span><input type="range" min={-30} max={60} value={angle.vertical} aria-label="俯仰角度" onChange={(event) => setAngle({ ...angle, vertical: Number(event.target.value) })} /><em className="xm-number">{angle.vertical}°</em></label>
        <div className="canvas-edit-models"><ModelBar task="edit" options={options} /></div>
        <BlockNotice options={options} />
        <div className="canvas-edit-submit"><SizePicker task="edit" options={options} /><span className="xm-spacer" />{generateButton('edit')}</div>
      </div>
    )
  } else if (tool === 'cutout') {
    panel = (
      <div className="canvas-card canvas-edit-panel">
        <p className="canvas-local-note">去掉背景，保留主体，导出透明底图片。在本机处理，不扣费。</p>
        {cutout?.problem && !cutout.running && <p className="canvas-problem" role="alert"><Icon name="circle-alert" size={16} />{cutout.problem}</p>}
        <Button variant="primary" className="canvas-crop-button" disabled={cutout?.running} onClick={() => once(submit)}>{cutout?.running ? '正在抠图' : '开始抠图'}</Button>
      </div>
    )
  } else {
    const task = tool === 'mask' ? 'mask' as const : 'edit' as const
    panel = (
      <div className="canvas-card canvas-edit-panel describe">
        <textarea maxLength={maximumPrompt} aria-label={placeholders[tool]} placeholder={placeholders[tool]} value={prompt} onChange={(event) => setPrompts({ ...prompts, [tool]: event.target.value })} />
        <div className="canvas-edit-models"><ModelBar task={task} options={options} /></div>
        <BlockNotice options={options} />
        <div className="canvas-edit-submit"><SizePicker task={task} options={options} /><span className="xm-spacer" />{generateButton(task)}</div>
      </div>
    )
  }

  return (
    <div className="canvas-section">
      <PageHeader title="修改图片">
        <Button onClick={onUndo}><Icon name="undo-2" size={16} />撤销</Button>
        <Button onClick={onAddToBoard}><Icon name="workflow" size={16} />添加到画布</Button>
        <Button variant="primary" onClick={onDownload}><Icon name="download" size={16} />下载</Button>
      </PageHeader>
      <div className="canvas-edit">
        <div className="canvas-stage" ref={stage}>
          {masking && <MaskToolbar compact={compact} tool={maskTool} brushSize={brushSize} hasStrokes={strokes.length > 0} onToolChange={setMaskTool} onBrushSizeChange={setBrushSize} onUndo={() => setStrokes(strokes.slice(0, -1))} onClear={clearStrokes} />}
          <div className={classNames('canvas-edited', masking && (compact ? 'masking compact' : 'masking'), tool === 'crop' && !cropped && 'cropping')} style={size}>
            <img src={image.url} alt="正在修改的图片" draggable={false} style={{ left: -shown.x * scale, top: -shown.y * scale, width: image.width * scale, height: image.height * scale }} />
            {masking && <MaskSurface size={size} strokes={strokes} tool={maskTool} brushSize={brushSize} onStroke={(stroke) => setStrokes([...strokes, stroke])} />}
            {tool === 'background' && !cropped && (
              <div className="canvas-backgrounds" role="radiogroup" aria-label="新背景">
                {backgrounds.map((background) => <button key={background.id} type="button" role="radio" aria-checked={background.id === backgroundId} aria-label={background.label} title="使用此背景" onClick={() => setBackgroundId(background.id === backgroundId ? undefined : background.id)}><img src={background.url} alt="" /></button>)}
              </div>
            )}
            {tool === 'extend' && (['left', 'right'] as const).map((side) => (
              <button key={side} type="button" className={`canvas-extend ${side}`} aria-pressed={sides.includes(side)} aria-label={side === 'left' ? '向左延伸' : '向右延伸'} onClick={() => setSides(sides.includes(side) ? sides.filter((item) => item !== side) : [...sides, side])}><Icon name={sides.includes(side) ? 'check' : 'plus'} size={24} /></button>
            ))}
            {tool === 'crop' && !cropped && <CropFrame box={cropOnScreen} factor={factor} ratio={ratio} size={size} onChange={keepCrop} />}
          </div>
        </div>
        <div className="canvas-versions">
          {versions.map((version) => (
            <button key={version.id} type="button" aria-current={version.id === currentVersionId ? 'true' : undefined} onClick={() => onOpenVersion(version.id)}><img src={version.url} alt="" /><span>{version.label}</span></button>
          ))}
        </div>
        <div className="canvas-edit-side" ref={side}>
          <ScrollArea>
            <div className="canvas-edit-tools" role="tablist" aria-label="修改方式">
              {available.map((item) => <button key={item.tool} type="button" role="tab" aria-selected={item.tool === tool} onClick={() => setTool(item.tool)}><Icon name={item.icon} size={21} /><b>{item.label}</b></button>)}
            </div>
            {panel}
            {waiting > 0 && <div className="canvas-card canvas-edit-result" role="status"><span className="canvas-spin"><Icon name="loader-circle" size={18} /></span><b>正在生成，还有 {waiting} 张</b><Button small onClick={onStop}>停止</Button></div>}
            {outputs.map((output) => {
              const problem = describeProblem(output, { blocked: options.block !== undefined, onRetry: () => onRetry(output.id), onEditPrompt: () => side.current?.querySelector('textarea')?.focus(), onRecharge: options.onRecharge, onCheck: () => onCheck(output.id) })
              return problem && <div key={output.id} className="canvas-card canvas-edit-result" role="status"><Icon name={problem.icon} size={20} /><span><b>{problem.title}</b><small>{problem.detail}</small></span><ProblemButton problem={problem} blocked={options.block !== undefined} /></div>
            })}
          </ScrollArea>
        </div>
      </div>
    </div>
  )
}
