import { useCallback, useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import emptyBird from '../../../assets/illustrations/empty-bird.png'
import { classNames } from '../../../ui/class-names'
import { Button, IconButton, MenuRow } from '../../../ui/controls'
import { Icon, type IconName } from '../../../ui/Icon'
import { Popover, PopoverCard } from '../../../ui/Popover'
import { PromptBar } from '../GenerationControls'
import type { EditTool, GenerationOptions, GenerationTask } from '../types'
import { endGesture, record, redo, undo, type BoardHistory } from './board-history'
import {
  canConnect, clampScale, connect, createNode, duplicateNodes, edgePath, fitView, groupNodes, inputPort, layoutEdges, maximumNodes, moveNodes, nodesInRect, outputPort,
  rectBetween, referencesOf, regroup, removeNodes, titleHeight, toBoard, withGroupMembers, zoomAt, zoomLabel,
  type BoardDocument, type BoardNode, type BoardNodeKind, type BoardView, type Insets, type Point,
} from './board-model'
import { BoardNodeView } from './BoardNodeView'
import { CreationAssistant, type CreationAssistantProps } from './CreationAssistant'
import { useBoardSize } from './use-board-size'
import './board.css'

export interface BoardGenerateRequest {
  prompt: string
  task: GenerationTask
  /** 选中的那一格；没选就是新加一格。 */
  targetId?: string
  referenceAssetIds: ReadonlyArray<string>
  center: Point
}

export interface CanvasBoardProps {
  name: string
  history: BoardHistory
  onHistoryChange(update: (history: BoardHistory) => BoardHistory): void
  prompt: string
  onPromptChange(text: string): void
  options: GenerationOptions
  submitting?: boolean
  initialView?: BoardView
  initialSelection?: ReadonlyArray<string>
  /** 没存进去时告诉客户，不能让人以为已经存好了。 */
  saveFailed?: boolean
  assistantOpen: boolean
  assistant: Omit<CreationAssistantProps, 'onClose'>
  onAssistantToggle(open: boolean): void
  onRetrySave(): void
  onRename(name: string): void
  onDuplicate(): void
  onSaveTemplate(): void
  onDelete(): void
  onGenerate(request: BoardGenerateRequest): void
  /** 点加号选文件时没有 files。 */
  onImport(files: ReadonlyArray<File> | undefined, center: Point): void
  onVoice?(): void
  onEditImage(assetId: string, tool: EditTool): void
  onUpscaleImage(assetId: string): void
  onExport(nodeIds: ReadonlyArray<string>): void
}

type Gesture =
  | { kind: 'pan'; from: Point; view: BoardView; grid: Point }
  | { kind: 'move'; from: Point; document: BoardDocument; ids: ReadonlySet<string>; moved: boolean; key: string }
  | { kind: 'resize'; from: Point; node: BoardNode; key: string }
  | { kind: 'connect'; id: string; to: Point; targetId?: string }
  | { kind: 'marquee'; from: Point; to: Point; kept: ReadonlySet<string> }

type BoardTool = 'select' | 'hand'

const nodeTools: ReadonlyArray<{ kind: BoardNodeKind; icon: IconName; label: string }> = [
  { kind: 'text', icon: 'type', label: '文字' },
  { kind: 'image', icon: 'image', label: '图片' },
  { kind: 'video', icon: 'video', label: '视频' },
  { kind: 'audio', icon: 'music', label: '声音' },
  { kind: 'group', icon: 'frame', label: '分组' },
]

const promptHeight = 122
const assistantWidth = 340

function newId(): string {
  return crypto.randomUUID()
}

function nodeIdAt(event: PointerEvent, attribute: 'node' | 'port' | 'resize' | 'edge'): string | undefined {
  const target = event.target instanceof Element ? event.target.closest(`[data-${attribute}]`) : null
  return target?.getAttribute(`data-${attribute}`) ?? undefined
}

function ToolButton({ icon, label, pressed, onClick }: { icon: IconName; label: string; pressed?: boolean; onClick(): void }) {
  return <button type="button" title={label} aria-pressed={pressed} onClick={onClick}><Icon name={icon} size={18} />{label}</button>
}

function BoardTitle({ name, onRename, onDuplicate, onSaveTemplate, onDelete }: Pick<CanvasBoardProps, 'name' | 'onRename' | 'onDuplicate' | 'onSaveTemplate' | 'onDelete'>) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<string>()
  const anchor = useRef<HTMLButtonElement>(null)
  function pick(action: () => void) {
    setOpen(false)
    action()
  }
  function finish() {
    const next = draft?.trim()
    if (next && next !== name) onRename(next)
    setDraft(undefined)
  }
  if (draft !== undefined) {
    return <input className="canvas-rename" aria-label="画布名称" maxLength={40} autoFocus value={draft} onFocus={(event) => event.target.select()} onChange={(event) => setDraft(event.target.value)} onBlur={finish} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) finish(); else if (event.key === 'Escape') setDraft(undefined) }} />
  }
  return (
    <>
      <button ref={anchor} type="button" className="canvas-board-name" aria-haspopup="menu" aria-expanded={open} aria-label={`更多操作，${name}`} onClick={() => setOpen(true)}><span>{name}</span><Icon name="chevron-down" size={16} /></button>
      {open && (
        <Popover anchor={anchor} width={196} label="更多操作" compact onClose={() => setOpen(false)}>
          <PopoverCard className="canvas-board-menu">
            <MenuRow icon="pencil" label="重命名" onSelect={() => pick(() => setDraft(name))} />
            <MenuRow icon="copy" label="创建副本" onSelect={() => pick(onDuplicate)} />
            <MenuRow icon="layout-template" label="保存为模板" onSelect={() => pick(onSaveTemplate)} />
            <div className="xm-menu-rule" />
            <button type="button" role="menuitem" className="xm-menu-row canvas-danger" onClick={() => pick(onDelete)}><Icon name="trash-2" size={18} />删除</button>
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

export function CanvasBoard(props: CanvasBoardProps) {
  const { history, onHistoryChange, options, assistantOpen, onAssistantToggle } = props
  const document = history.present
  const { nodes } = document
  const root = useRef<HTMLDivElement>(null)
  const size = useBoardSize(root)
  const [view, setView] = useState<BoardView | null>(props.initialView ?? null)
  const [grid, setGrid] = useState<Point>({ x: 0, y: 0 })
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(props.initialSelection))
  const [tool, setTool] = useState<BoardTool>('select')
  const [spaceHeld, setSpaceHeld] = useState(false)
  const [editingId, setEditingId] = useState<string>()
  const [gesture, setGesture] = useState<Gesture | null>(null)
  const [menuAt, setMenuAt] = useState<Point | null>(null)
  const [settling, setSettling] = useState(false)
  const menuAnchor = useRef<HTMLSpanElement>(null)

  function insets(withAssistant: boolean): Insets {
    return { left: 92, top: 70, right: withAssistant ? assistantWidth + 24 : 40, bottom: withAssistant ? 40 : 80 }
  }
  const currentView = view ?? fitView(nodes, size, insets(assistantOpen))
  const existing = nodes.filter(({ id }) => selected.has(id))
  const single = existing.length === 1 ? existing[0] : undefined
  const latest = useRef({ view: currentView, document })
  latest.current = { view: currentView, document }

  const edit = useCallback((change: (document: BoardDocument) => BoardDocument, gestureKey?: string) => {
    onHistoryChange((current) => record(current, change(current.present), gestureKey))
  }, [onHistoryChange])

  function settle(next: BoardView) {
    setSettling(true)
    setView(next)
  }

  function localPoint(event: { clientX: number; clientY: number }): Point {
    const box = root.current?.getBoundingClientRect()
    return { x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0) }
  }

  function centerPoint(): Point {
    const area = insets(assistantOpen)
    return toBoard(currentView, { x: area.left + (size.width - area.left - area.right) / 2, y: area.top + (size.height - area.top - area.bottom) / 2 })
  }

  // React 绑的滚轮事件拦不住整页缩放，只能自己绑。
  useEffect(() => {
    const element = root.current
    if (!element) return undefined
    function wheel(event: WheelEvent) {
      if (!element || (event.target instanceof Element && event.target.closest('[data-board-control]'))) return
      event.preventDefault()
      const { view: current } = latest.current
      const box = element.getBoundingClientRect()
      setSettling(false)
      if (event.ctrlKey || event.metaKey) {
        setView(zoomAt(current, { x: event.clientX - box.left, y: event.clientY - box.top }, Math.exp(-event.deltaY * .0022)))
        return
      }
      const x = event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX
      const y = event.shiftKey && !event.deltaX ? 0 : event.deltaY
      setView({ ...current, x: current.x - x, y: current.y - y })
      setGrid((before) => ({ x: before.x - x, y: before.y - y }))
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [])

  function addNode(kind: BoardNodeKind) {
    if (nodes.length >= maximumNodes) return
    const id = newId()
    if (kind === 'group' && existing.some((node) => node.kind !== 'group')) edit((current) => groupNodes(current, id, selected))
    else {
      const node = createNode(kind, id, centerPoint())
      edit((current) => ({ ...current, nodes: kind === 'group' ? [node, ...current.nodes] : [...current.nodes, node] }))
      if (kind === 'text') setEditingId(id)
    }
    setSelected(new Set([id]))
    setTool('select')
  }

  function removeSelected() {
    if (selected.size === 0) return
    edit((current) => removeNodes(current, selected))
    setSelected(new Set())
  }

  function duplicateSelected() {
    if (existing.length === 0 || nodes.length + existing.length > maximumNodes) return
    const copy = duplicateNodes(document, selected, newId)
    edit(() => copy.document)
    setSelected(copy.ids)
  }

  function startGesture(event: PointerEvent<HTMLDivElement>) {
    if (event.target instanceof Element && event.target.closest('[data-board-control]')) return
    const point = localPoint(event)
    const at = toBoard(currentView, point)
    const panning = event.button === 1 || (event.button === 0 && (tool === 'hand' || spaceHeld))
    if (!panning && event.button !== 0) return
    setSettling(false)
    if (editingId) setEditingId(undefined)
    event.currentTarget.setPointerCapture(event.pointerId)
    if (panning) {
      event.preventDefault()
      setGesture({ kind: 'pan', from: point, view: currentView, grid })
      return
    }
    const port = nodeIdAt(event, 'port')
    if (port) return setGesture({ kind: 'connect', id: port, to: at })
    const resized = nodes.find(({ id }) => id === nodeIdAt(event, 'resize'))
    if (resized) return setGesture({ kind: 'resize', from: at, node: resized, key: newId() })
    const id = nodeIdAt(event, 'node') ?? nodeIdAt(event, 'edge')
    const adding = event.shiftKey || event.ctrlKey || event.metaKey
    if (id === undefined) {
      if (!adding) setSelected(new Set())
      return setGesture({ kind: 'marquee', from: at, to: at, kept: adding ? selected : new Set() })
    }
    let ids = selected
    if (adding) {
      const next = new Set(selected)
      if (!next.delete(id)) next.add(id)
      ids = next
    } else if (!selected.has(id)) ids = new Set([id])
    setSelected(ids)
    if (nodeIdAt(event, 'node') && ids.has(id)) setGesture({ kind: 'move', from: at, document, ids, moved: false, key: newId() })
  }

  function continueGesture(event: PointerEvent<HTMLDivElement>) {
    if (!gesture) return
    const point = localPoint(event)
    if (gesture.kind === 'pan') {
      const x = point.x - gesture.from.x
      const y = point.y - gesture.from.y
      setView({ ...gesture.view, x: gesture.view.x + x, y: gesture.view.y + y })
      setGrid({ x: gesture.grid.x + x, y: gesture.grid.y + y })
      return
    }
    const at = toBoard(currentView, point)
    if (gesture.kind === 'marquee') {
      setGesture({ ...gesture, to: at })
      setSelected(new Set([...gesture.kept, ...nodesInRect(nodes, rectBetween(gesture.from, at))]))
      return
    }
    if (gesture.kind === 'connect') {
      const target = [...nodes].reverse().find((node) => node.kind !== 'group' && at.x >= node.x - 12 && at.x <= node.x + node.width && at.y >= node.y && at.y <= node.y + node.height + titleHeight)
      setGesture({ ...gesture, to: at, targetId: target && canConnect(document, gesture.id, target.id) ? target.id : undefined })
      return
    }
    const offset = { x: at.x - gesture.from.x, y: at.y - gesture.from.y }
    if (gesture.kind === 'move') {
      // 手抖一两个像素不算拖，免得点一下也多出一步撤销。
      if (!gesture.moved && Math.hypot(offset.x, offset.y) * currentView.scale < 3) return
      if (!gesture.moved) setGesture({ ...gesture, moved: true })
      const positions = new Map(moveNodes(gesture.document, gesture.ids, offset).nodes.map((node) => [node.id, node]))
      const moving = withGroupMembers(gesture.document.nodes, gesture.ids)
      edit((current) => ({ ...current, nodes: current.nodes.map((node) => {
        const position = moving.has(node.id) ? positions.get(node.id) : undefined
        return position ? { ...node, x: position.x, y: position.y } : node
      }) }), gesture.key)
      return
    }
    const { node } = gesture
    const width = Math.max(80, Math.round(node.width + offset.x))
    const keepsRatio = node.kind === 'image' || node.kind === 'video'
    const height = keepsRatio ? Math.round(node.height * width / node.width) : Math.max(43, Math.round(node.height + offset.y))
    edit((current) => ({ ...current, nodes: current.nodes.map((item) => item.id === node.id ? { ...item, width, height } : item) }), gesture.key)
  }

  function finishGesture() {
    if (!gesture) return
    if (gesture.kind === 'connect' && gesture.targetId) {
      const { id, targetId } = gesture
      edit((current) => connect(current, newId(), id, targetId))
    }
    if (gesture.kind === 'move' && gesture.moved) edit((current) => regroup(current, gesture.ids), gesture.key)
    onHistoryChange(endGesture)
    setGesture(null)
  }

  function focusedNode(event: KeyboardEvent): BoardNode | undefined {
    const id = event.target instanceof Element ? event.target.getAttribute('data-node') : null
    return id === null ? undefined : nodes.find((node) => node.id === id)
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target instanceof HTMLElement && event.target.closest('input, textarea')) return
    const command = event.ctrlKey || event.metaKey
    const key = event.key.toLowerCase()
    const focused = focusedNode(event)
    const steps: Readonly<Record<string, Point>> = { arrowleft: { x: -1, y: 0 }, arrowright: { x: 1, y: 0 }, arrowup: { x: 0, y: -1 }, arrowdown: { x: 0, y: 1 } }
    const step = steps[key]
    if (command && key === 'z') onHistoryChange(event.shiftKey ? redo : undo)
    else if (command && key === 'y') onHistoryChange(redo)
    else if (command && key === 'a') setSelected(new Set(nodes.map(({ id }) => id)))
    else if (command && key === 'd') duplicateSelected()
    else if (command && key === 'g') addNode('group')
    else if (command && (key === '=' || key === '+')) zoom(1.25)
    else if (command && key === '-') zoom(.8)
    else if (command && key === '0') fit()
    else if (command || event.altKey) return
    else if (key === 'delete' || key === 'backspace') removeSelected()
    else if (key === ' ' && focused) setSelected(new Set([focused.id]))
    else if (key === ' ' && !(event.target instanceof HTMLButtonElement)) setSpaceHeld(true)
    else if (key === 'enter' && focused) {
      setSelected(new Set([focused.id]))
      if (focused.kind === 'text') setEditingId(focused.id)
    } else if (key === 'escape' && selected.size > 0) setSelected(new Set())
    else if (key === 'v') setTool('select')
    else if (key === 'h') setTool('hand')
    else if (step && existing.length > 0 && !(event.target instanceof HTMLButtonElement)) {
      const distance = event.shiftKey ? 22 : 4
      edit((current) => moveNodes(current, selected, { x: step.x * distance, y: step.y * distance }), 'nudge')
    } else return
    event.preventDefault()
    event.stopPropagation()
  }

  function zoom(factor: number) {
    settle(zoomAt(currentView, { x: size.width / 2, y: size.height / 2 }, factor))
  }

  function fit() {
    settle(fitView(nodes, size, insets(assistantOpen)))
  }

  function toggleAssistant(open: boolean) {
    if (open && nodes.length > 0) settle(fitView(nodes, size, insets(true)))
    onAssistantToggle(open)
  }

  function drop(event: DragEvent) {
    event.preventDefault()
    const files = [...event.dataTransfer.files]
    if (files.length > 0) props.onImport(files, toBoard(currentView, localPoint(event)))
  }

  const setText = useCallback((id: string, text: string, height: number) => {
    edit((current) => ({ ...current, nodes: current.nodes.map((node) => node.id === id ? { ...node, text, height } : node) }), `text-${id}`)
  }, [edit])
  const endEditing = useCallback(() => {
    setEditingId(undefined)
    onHistoryChange(endGesture)
  }, [onHistoryChange])

  const references = single ? referencesOf(document, single.id) : []
  const task: GenerationTask = references.length > 0 ? 'edit' : 'image'
  const lines = layoutEdges(document)
  const linkedSources = new Set(document.edges.map(({ from }) => from))
  const linkedTargets = new Set(document.edges.map(({ to }) => to))
  const busy = gesture !== null && gesture.kind !== 'marquee'
  const promptWidth = Math.min(single ? 576 : 602, size.width - 100)
  const promptTop = nodes.length === 0
    ? Math.min(520, size.height - promptHeight - 66)
    : single
      ? Math.max(66, Math.min(size.height - promptHeight - 66, (single.y + single.height + titleHeight) * currentView.scale + currentView.y + 25))
      : size.height - promptHeight - 66
  const promptLeft = single
    ? Math.max(84, Math.min(size.width - promptWidth - 16, (single.x + single.width / 2) * currentView.scale + currentView.x - promptWidth / 2))
    : Math.max(84, (size.width - promptWidth) / 2)
  const selectedAsset = single?.kind === 'image' && !single.state ? single.assetId : undefined
  const birdRoom = promptTop - 300
  let connecting: ReactNode = null
  if (gesture?.kind === 'connect') {
    const from = nodes.find(({ id }) => id === gesture.id)
    const target = nodes.find(({ id }) => id === gesture.targetId)
    if (from) connecting = <path className="draft" d={edgePath({ start: outputPort(from), end: target ? inputPort(target) : gesture.to })} />
  }
  const marquee = gesture?.kind === 'marquee' ? rectBetween(gesture.from, gesture.to) : null

  return (
    <div
      ref={root}
      className={classNames('canvas-board', (tool === 'hand' || spaceHeld) && 'hand', gesture?.kind === 'pan' && 'panning', gesture?.kind === 'connect' && 'connecting')}
      style={{ backgroundPosition: `${grid.x}px ${grid.y}px` }}
      tabIndex={-1}
      onPointerDown={startGesture}
      onPointerMove={continueGesture}
      onPointerUp={finishGesture}
      onPointerCancel={finishGesture}
      onKeyDown={onKeyDown}
      onKeyUp={(event) => { if (event.key === ' ') setSpaceHeld(false) }}
      onDoubleClick={(event) => {
        const id = event.target instanceof Element ? event.target.closest('[data-node]')?.getAttribute('data-node') : undefined
        const node = nodes.find((item) => item.id === id)
        if (node?.kind === 'text') setEditingId(node.id)
      }}
      onContextMenu={(event) => {
        if (event.target instanceof Element && event.target.closest('[data-board-control]')) return
        event.preventDefault()
        const id = event.target instanceof Element ? event.target.closest('[data-node]')?.getAttribute('data-node') : undefined
        if (!id) return
        if (!selected.has(id)) setSelected(new Set([id]))
        setMenuAt(localPoint(event))
      }}
      onDragOver={(event) => event.preventDefault()}
      onDrop={drop}
    >
      <div className={classNames('canvas-world', settling && 'settling')} style={{ transform: `translate(${currentView.x}px, ${currentView.y}px) scale(${currentView.scale})` }} onTransitionEnd={() => setSettling(false)}>
        {nodes.filter(({ kind }) => kind === 'group').map(drawNode)}
        <svg className="canvas-edges" width="1" height="1" aria-hidden="true">
          {lines.map((line) => (
            <g key={line.id} data-edge={line.id} className={selected.has(line.id) ? 'selected' : undefined}><path className="hit" d={edgePath(line)} /><path d={edgePath(line)} /></g>
          ))}
          {connecting}
          {nodes.filter(({ id }) => linkedSources.has(id)).map((node) => <circle key={`out-${node.id}`} cx={outputPort(node).x} cy={outputPort(node).y} r="4.5" />)}
          {nodes.filter(({ id }) => linkedTargets.has(id)).map((node) => <circle key={`in-${node.id}`} cx={inputPort(node).x} cy={inputPort(node).y} r="4.5" />)}
        </svg>
        {nodes.filter(({ kind }) => kind !== 'group').map(drawNode)}
        {marquee && <i className="canvas-marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.width, height: marquee.height }} />}
        {single && selectedAsset && !busy && (
          // 缩小画布时工具条少缩一点，还点得到。
          <div className="canvas-node-tools" data-board-control role="toolbar" aria-label={`修改${single.title}`} style={{ left: single.x + single.width / 2, top: single.y - 4, transform: `translate(-50%, -100%) scale(${currentView.scale ** -.555})` }}>
            <button type="button" onClick={() => props.onEditImage(selectedAsset, 'mask')}><Icon name="brush" size={16} />局部修改</button>
            <button type="button" onClick={() => props.onEditImage(selectedAsset, 'angle')}><Icon name="rotate-3d" size={16} />调整角度</button>
            <button type="button" onClick={() => props.onEditImage(selectedAsset, 'crop')}><Icon name="crop" size={16} />裁剪</button>
            <button type="button" onClick={() => props.onUpscaleImage(selectedAsset)}><Icon name="maximize-2" size={16} />放大</button>
          </div>
        )}
      </div>

      {nodes.length === 0 && (
        <div className="canvas-empty" style={{ top: Math.max(76, birdRoom) }}>
          {birdRoom > 60 && <img src={emptyBird} height={170} alt="" />}
          <b>空白画布</b><span>拖入图片，或输入描述开始创作</span>
        </div>
      )}

      <div className="canvas-board-header" data-board-control>
        <BoardTitle {...props} />
        {props.saveFailed && <button type="button" className="canvas-save-failed" onClick={props.onRetrySave}><Icon name="circle-alert" size={16} />未能保存，点此重试</button>}
        <span className="xm-spacer" />
        <IconButton icon="undo-2" label="撤销" title="撤销 Ctrl Z" aria-disabled={history.past.length === 0} onClick={() => onHistoryChange(undo)} />
        <Button aria-pressed={assistantOpen} disabled={nodes.length === 0} onClick={() => toggleAssistant(!assistantOpen)}><Icon name="message-circle" size={16} />创作助手</Button>
        <Button variant="primary" disabled={nodes.length === 0} onClick={() => props.onExport([...selected])}><Icon name="download" size={16} />导出</Button>
      </div>

      {assistantOpen && nodes.length > 0
        ? <CreationAssistant {...props.assistant} onClose={() => toggleAssistant(false)} />
        : !busy && existing.length < 2 && single?.kind !== 'group' && (
          <div className="canvas-board-prompt" data-board-control style={{ left: promptLeft, top: promptTop, width: promptWidth }}>
            <PromptBar
              task={task}
              options={options}
              text={props.prompt}
              multiline
              submitting={props.submitting}
              onTextChange={props.onPromptChange}
              onAddReference={() => props.onImport(undefined, centerPoint())}
              onVoice={props.onVoice}
              onSubmit={() => props.onGenerate({ prompt: props.prompt.trim(), task, targetId: single?.id, referenceAssetIds: references.flatMap(({ assetId }) => assetId ?? []), center: centerPoint() })}
            />
          </div>
        )}

      <div className="canvas-tools" data-board-control role="toolbar" aria-label="画布工具" aria-orientation="vertical">
        <ToolButton icon="mouse-pointer-2" label="选择" pressed={tool === 'select'} onClick={() => setTool('select')} />
        <ToolButton icon="hand" label="移动" pressed={tool === 'hand'} onClick={() => setTool('hand')} />
        <i />
        {nodeTools.map((item) => <ToolButton key={item.kind} icon={item.icon} label={item.label} onClick={() => addNode(item.kind)} />)}
      </div>

      <div className="canvas-zoom" data-board-control style={{ right: assistantOpen && nodes.length > 0 ? 354 : 18 }}>
        <IconButton icon="minus" iconSize={16} label="缩小" disabled={currentView.scale === clampScale(0)} onClick={() => zoom(.8)} />
        <span>{nodes.length === 0 ? '100%' : zoomLabel(currentView.scale)}</span>
        <IconButton icon="plus" iconSize={16} label="放大" disabled={currentView.scale === clampScale(99)} onClick={() => zoom(1.25)} />
        <IconButton icon="scan" iconSize={16} label="适应画布" onClick={fit} />
      </div>

      {menuAt && (
        <>
          <span ref={menuAnchor} className="canvas-menu-anchor" style={{ left: menuAt.x, top: menuAt.y }} />
          <Popover anchor={menuAnchor} width={196} label="所选内容" compact onClose={() => setMenuAt(null)}>
            <PopoverCard>
              <MenuRow icon="copy" label="创建副本" hint="Ctrl D" onSelect={() => { setMenuAt(null); duplicateSelected() }} />
              <MenuRow icon="frame" label="编为一组" hint="Ctrl G" disabled={!existing.some(({ kind }) => kind !== 'group')} onSelect={() => { setMenuAt(null); addNode('group') }} />
              <div className="xm-menu-rule" />
              <MenuRow icon="trash-2" label="删除" hint="Delete" onSelect={() => { setMenuAt(null); removeSelected() }} />
            </PopoverCard>
          </Popover>
        </>
      )}
    </div>
  )

  function drawNode(node: BoardNode) {
    return <BoardNodeView key={node.id} node={node} selected={selected.has(node.id)} resizable={single?.id === node.id && !node.state} receiving={gesture?.kind === 'connect' && gesture.targetId === node.id} editing={editingId === node.id} onText={setText} onEditEnd={endEditing} />
  }
}
