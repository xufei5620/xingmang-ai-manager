import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type PointerEvent, type ReactNode, type SyntheticEvent } from 'react'
import type { DesktopPlatform } from '../../../app/types'
import emptyBird from '../../../assets/illustrations/empty-bird.png'
import { classNames } from '../../../ui/class-names'
import { IconButton, MenuRow } from '../../../ui/controls'
import { Icon, type IconName } from '../../../ui/Icon'
import { Popover, PopoverCard } from '../../../ui/Popover'
import type { ToastMessage } from '../../../ui/Toast'
import { coveredByOverlay } from '../../../ui/use-file-drop'
import { nodeKindAvailable } from '../features'
import { PromptBar } from '../GenerationControls'
import type { PromptListProps } from '../prompt-list'
import type { CanvasFeatures, EditTool, GenerationOptions, GenerationTask, PromptSample } from '../types'
import { endGesture, record, redo, restoreRemoved, undo, type BoardHistory } from './board-history'
import {
  addNodes, boardFullText, bringNodes, canFill, clampScale, connect, connectionProblem, connectionTarget, createNode, edgePath, fitView, groupNodes, inputPort, limitText, linkedTexts, maximumNodes, moveNodes, nearestNode, nodeRect, nodesInRect, outputPort, overlaps, placeText,
  pasteNodes, pickNodes, positionNewNode, rectBetween, referencesOf, regroup, removeNodes, resizeNode, textHeight, titleHeight, toBoard, zoomAt, zoomLabel,
  type BoardDocument, type BoardNode, type BoardNodeKind, type BoardView, type Insets, type Point,
} from './board-model'
import { BoardHeader, type SaveProblem } from './BoardHeader'
import { BoardScene } from './BoardScene'
import { CreationAssistant } from './CreationAssistant'
import { useBoardView } from './use-board-view'
import './board.css'

export interface BoardGenerateRequest {
  prompt: string
  /** 连到选中那张图的几段文字，一起算进描述里。 */
  linkedTexts: ReadonlyArray<string>
  task: GenerationTask
  /** 选中的那张图；没选就是新加几格。结果用 `addGenerated` 放上画板。 */
  targetId?: string
  /** 选中的是一段文字时，新的几格从它连过来。 */
  fromIds: ReadonlyArray<string>
  referenceAssetIds: ReadonlyArray<string>
  center: Point
}

export interface BoardClip {
  /** 系统剪贴板里也放一份同样的，对得上才算还是这一次复制的。 */
  token: string
  content: BoardDocument
  /** 在哪张画布上复制的。贴到另一张上就算那张的了。 */
  from: string
  pasted: number
}

export interface BoardClipboard {
  current: BoardClip | null
}

export interface CanvasBoardProps {
  /** 快捷键的写法跟着系统走。 */
  platform: DesktopPlatform
  name: string
  features: CanvasFeatures
  /** 复制、剪切的那几格。放在外面：换一张画布，这里整个重来，记在这里就贴不过去了。 */
  clipboard: BoardClipboard
  /** 侧栏刚点开另一张时，屏幕上可能还是旧的这一张。 */
  beforePaste?(): boolean
  history: BoardHistory
  generationHistory?: ReactNode
  onHistoryChange(update: (history: BoardHistory) => BoardHistory): void
  prompt: string
  onPromptChange(text: string): void
  options: GenerationOptions
  submitting?: boolean
  duplicating?: boolean
  savingTemplate?: boolean
  initialView?: BoardView
  initialSelection?: ReadonlyArray<string>
  /** 没存进去时告诉客户，不能让人以为已经存好了。 */
  saveProblem?: SaveProblem
  assistantOpen: boolean
  assistant: PromptListProps
  /** 把画布上的一段文字存进提示词收藏。 */
  onSavePrompt(text: string): void
  onAssistantToggle(open: boolean): void
  onRetrySave(): void
  onRename(name: string): void
  onDuplicate(): void
  onSaveTemplate(): void
  /** 点了就算，外面要给一个“撤销”。 */
  onDelete(): void
  onGenerate(request: BoardGenerateRequest): void
  onCancelNode(nodeId: string): void
  /** 只重做这一格，会再扣一次费。 */
  onRetryNode(nodeId: string): void
  /** 只重新读取原来的素材，不触发生成。 */
  onRetryPicture?(assetId: string): void
  onEditNodePrompt?(nodeId: string, linked: readonly string[]): void
  /** 只去查已经发出去的那一次，不再发。 */
  onCheckNode(nodeId: string, checkCharge?: true): void
  /** 点加号、双击空格子选文件时没有 files。`targetId` 是要放进去的那个空图片格子。 */
  onImport(files: ReadonlyArray<File> | undefined, center: Point, targetId?: string): void
  onVoice?(): void
  onEditImage(assetId: string, tool: EditTool): void
  onUpscaleImage(assetId: string): void
  /** 没选东西时是空的，导出整张画布里的图。 */
  onExport(nodeIds: ReadonlyArray<string>): void
  onNotify(message: ToastMessage): void
}

/** 拖着的时候只在画面上动，松手才记一步。按 Esc 就当没拖过。 */
type Gesture =
  | { kind: 'pan'; from: Point; view: BoardView; grid: Point }
  | { kind: 'move'; from: Point; offset: Point; ids: ReadonlySet<string>; clickedId: string; adding: boolean; moved: boolean }
  | { kind: 'resize'; from: Point; offset: Point; id: string }
  | { kind: 'connect'; id: string; to: Point; targetId?: string; problem?: string }
  | { kind: 'marquee'; from: Point; to: Point; kept: ReadonlySet<string> }

type BoardTool = 'select' | 'hand'

const nodeTools: ReadonlyArray<{ kind: BoardNodeKind; icon: IconName; label: string }> = [
  { kind: 'text', icon: 'type', label: '文字' },
  { kind: 'image', icon: 'image', label: '图片' },
  { kind: 'video', icon: 'video', label: '视频' },
  { kind: 'audio', icon: 'music', label: '声音' },
  { kind: 'group', icon: 'frame', label: '分组' },
]
const steps: Readonly<Record<string, Point>> = { arrowleft: { x: -1, y: 0 }, arrowright: { x: 1, y: 0 }, arrowup: { x: 0, y: -1 }, arrowdown: { x: 0, y: 1 } }

const promptHeight = 122
const blockedPromptHeight = 166
const promptBottomGap = 66
const assistantWidth = 340
// 最小窗口放大到 125% 再开大字，扣掉两栏后画板还剩 551px。
const narrowestPrompt = 540
const nodeToolsWidth = 368
const compactToolsWidth = 184
const clipType = 'application/x-xingmang-board'
const nothing: ReadonlySet<string> = new Set()

function newId(): string {
  return crypto.randomUUID()
}

function idAt(target: EventTarget, attribute: 'node' | 'port' | 'resize' | 'edge'): string | undefined {
  const element = target instanceof Element ? target.closest(`[data-${attribute}]`) : null
  return element?.getAttribute(`data-${attribute}`) ?? undefined
}

function isTyping(target: EventTarget): boolean {
  return target instanceof Element && target.closest('input, textarea') !== null
}

function recoverBoardFocus(surface: HTMLElement | null): void {
  if (!surface || surface.ownerDocument.activeElement !== surface.ownerDocument.body || coveredByOverlay(surface)) return
  surface.focus({ preventScroll: true })
}

function clipText(content: BoardDocument): string {
  return content.nodes.map(({ text, title }) => text ?? title).join('\n')
}

function matchesClip(data: DataTransfer, copied: BoardClip): boolean {
  const token = data.getData(clipType)
  if (token) return token === copied.token
  // 有的剪贴板只带回标准格式。只认本次复制的标记和原文，不解析外来的 HTML，也不靠文字猜。
  return data.files.length === 0 && data.getData('text/html').includes(`data-xingmang-board="${copied.token}"`)
    && data.getData('text/plain').replace(/\r\n/g, '\n') === clipText(copied.content).replace(/\r\n/g, '\n')
}

function sameIds(first: ReadonlySet<string>, second: ReadonlySet<string>): boolean {
  return first.size === second.size && [...first].every((id) => second.has(id))
}

function previewGesture(board: BoardDocument, gesture: Gesture | null): BoardDocument {
  if (gesture?.kind === 'move' && gesture.moved) return moveNodes(board, gesture.ids, gesture.offset)
  if (gesture?.kind === 'resize') return resizeNode(board, gesture.id, gesture.offset)
  return board
}

function ToolButton({ icon, label, pressed, onClick }: { icon: IconName; label: string; pressed?: boolean; onClick(): void }) {
  return <button type="button" title={label} aria-pressed={pressed} onClick={onClick}><Icon name={icon} size={18} />{label}</button>
}

export function CanvasBoard(props: CanvasBoardProps) {
  const { platform, features, clipboard, history, onHistoryChange, options, onNotify, onRetryNode, onCheckNode } = props
  const macos = platform === 'macos'
  const shortcut = (key: string) => macos ? `⌘${key}` : `Ctrl ${key}`
  const board = history.present
  const { nodes } = board
  const empty = nodes.length === 0
  const assistantOpen = props.assistantOpen && features.assistant
  const root = useRef<HTMLDivElement>(null)
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(props.initialSelection))
  // 从提示词库点过来时，画板可能先开出来，那一格随后才放上：放上的那一刻也要替客户选中，不然「生成」是灰的。
  const arrived = props.initialSelection?.join()
  const [seenArrival, setSeenArrival] = useState(arrived)
  if (arrived !== seenArrival) {
    setSeenArrival(arrived)
    if (arrived !== undefined) setSelected(new Set(props.initialSelection))
  }
  const [focusedId, setFocusedId] = useState<string>()
  const [tool, setTool] = useState<BoardTool>('select')
  const [spaceHeld, setSpaceHeld] = useState(false)
  const [editingId, setEditingId] = useState<string>()
  const [promptFor, setPromptFor] = useState<string>()
  const editPrompt = useCallback((id: string) => {
    setSelected(new Set([id]))
    setPromptFor(id)
  }, [])
  const [gesture, setGesture] = useState<Gesture | null>(null)
  const [menuAt, setMenuAt] = useState<Point | null>(null)
  const menuAnchor = useRef<HTMLSpanElement>(null)
  const spacePanned = useRef(false)
  const hadFocus = useRef(false)
  const ownChange = useRef(false)
  const deletionNotice = useRef<{ ids: ReadonlySet<string>; controller: AbortController } | null>(null)
  const [boardToken] = useState(newId)
  const [justOpened, setJustOpened] = useState(true)
  useEffect(() => {
    const timer = window.setTimeout(() => setJustOpened(false), 1_000)
    return () => window.clearTimeout(timer)
  }, [])

  function insets(withAssistant: boolean): Insets {
    return { left: 92, top: 70, right: withAssistant ? assistantWidth + 24 : 40, bottom: withAssistant ? 40 : 80 }
  }
  const { size, view, grid, motion, pan, settle, stopSettling } = useBoardView({ root, nodes, insets: insets(assistantOpen), initial: props.initialView })
  const covered = assistantOpen ? assistantWidth : 0
  // 窗口小、助手又开着时，描述框放不下就不出来。
  const roomForPrompt = size.width - covered >= narrowestPrompt
  const existing = nodes.filter(({ id }) => selected.has(id))
  const single = existing.length === 1 ? existing[0] : undefined

  const edit = useCallback((change: (document: BoardDocument) => BoardDocument, gestureKey?: string) => {
    ownChange.current = true
    onHistoryChange((current) => record(current, change(current.present), gestureKey))
  }, [onHistoryChange])

  function select(ids: ReadonlySet<string>) {
    setSelected((before) => sameIds(before, ids) ? before : ids)
  }

  function focusNode(id: string) {
    root.current?.querySelector<HTMLElement>(`[data-node="${CSS.escape(id)}"]`)?.focus({ preventScroll: true })
  }

  // 正拿着焦点的那一格没了、菜单关了，焦点会掉到窗口外面，接着按 Ctrl Z 就没反应。接回来。
  useLayoutEffect(() => {
    if (hadFocus.current) recoverBoardFocus(root.current)
  })
  useEffect(() => {
    recoverBoardFocus(root.current)
    // 按着空格切到别的窗口，松开时这里收不到。
    function release() {
      setSpaceHeld(false)
    }
    window.addEventListener('blur', release)
    return () => window.removeEventListener('blur', release)
  }, [])

  // 只撤销了后来的编辑时，仍可单独找回格子。等它们全部回来再收掉这一条。
  useLayoutEffect(() => {
    const deletion = deletionNotice.current
    if (!deletion) return
    const present = new Set(nodes.map(({ id }) => id))
    if (![...deletion.ids].every((id) => present.has(id))) return
    deletionNotice.current = null
    deletion.controller.abort()
  }, [nodes])

  // 历史记录跟着画布保留，窗口底部的撤销按钮却只属于当前画板。
  useLayoutEffect(() => () => deletionNotice.current?.controller.abort(), [])

  // 外面放上来的（生成的、拖进来的）落在看不见的地方时，缩到都看得见，不让人以为没做成。
  const seenIds = useRef(new Set(nodes.map(({ id }) => id)))
  useEffect(() => {
    const seen = seenIds.current
    const added = nodes.filter(({ id }) => !seen.has(id))
    seenIds.current = new Set(nodes.map(({ id }) => id))
    const own = ownChange.current
    ownChange.current = false
    if (own || added.length === 0) return
    const area = insets(assistantOpen)
    const corner = toBoard(view, { x: area.left, y: area.top })
    const visible = { ...corner, width: (size.width - area.left - area.right) / view.scale, height: (size.height - area.top - area.bottom) / view.scale }
    if (added.some((node) => !overlaps(nodeRect(node), visible))) settle(fitView(nodes, size, area))
    // 只在内容变了的那一次看；视角、大小用当时的就行。
  }, [nodes])

  function replay(step: typeof undo) {
    const target = step === undo ? history.past.at(-1) : history.future[0]
    if (!target) return
    // 历史里找回来的格子不算新导入。只记这些编号，同一帧真的来了新图仍要让人看见。
    for (const { id } of target.nodes) seenIds.current.add(id)
    onHistoryChange(step)
  }

  /** 菜单画在别处，但事件会顺着组件传回来；那些不是点在画板上的。 */
  function onBoard(event: SyntheticEvent): boolean {
    return event.target instanceof Element && root.current?.contains(event.target) === true
  }
  function onSurface(event: SyntheticEvent): boolean {
    return onBoard(event) && event.target instanceof Element && !event.target.closest('[data-board-control]')
  }
  function localPoint(event: { clientX: number; clientY: number }): Point {
    const box = root.current?.getBoundingClientRect()
    return { x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0) }
  }
  function centerPoint(): Point {
    const area = insets(assistantOpen)
    return toBoard(view, { x: area.left + (size.width - area.left - area.right) / 2, y: area.top + (size.height - area.top - area.bottom) / 2 })
  }
  function isInView(node: BoardNode, area = insets(assistantOpen), at = view): boolean {
    const { x, y, width, height } = nodeRect(node)
    const left = x * at.scale + at.x
    const top = y * at.scale + at.y
    // fitView 刚好贴边时，缩放再平移会有浮点误差，不能因此只保留新格的视野。
    const tolerance = .5
    return left >= area.left - tolerance && top >= area.top - tolerance
      && left + width * at.scale <= size.width - area.right + tolerance
      && top + height * at.scale <= size.height - area.bottom + tolerance
  }
  function hasRoom(count: number): boolean {
    if (nodes.length + count <= maximumNodes) return true
    onNotify({ text: boardFullText })
    return false
  }

  function insertNode(node: BoardNode) {
    const area = insets(assistantOpen)
    // 选中新格时描述框会跟过来。给它留出位置，才不会挡住刚放好的内容。
    if (features.image && roomForPrompt && (node.kind === 'image' || node.kind === 'text')) {
      area.bottom = (options.block ? blockedPromptHeight : promptHeight) + promptBottomGap + 14
    }
    const width = size.width - area.left - area.right
    const height = size.height - area.top - area.bottom
    const corner = toBoard(view, { x: area.left, y: area.top })
    const placed = positionNewNode(nodes, node, { ...corner, width: width / view.scale, height: height / view.scale })
    edit((current) => addNodes(current, [placed], []))
    if (isInView(placed, area)) return
    // 放不下时一起看眼前这几格，不让远处的东西把它们缩得太小。
    const nearby = nodes.filter((item) => item.kind !== 'group' && isInView(item))
    const next = fitView([...nearby, placed], size, area, view.scale)
    settle(isInView(placed, area, next) ? next : fitView([placed], size, area, view.scale))
  }

  function addNode(kind: BoardNodeKind) {
    if (!hasRoom(1)) return
    const id = newId()
    if (kind === 'group' && existing.some((node) => node.kind !== 'group')) edit((current) => groupNodes(current, id, selected))
    else {
      const node = createNode(kind, id, centerPoint())
      if (kind === 'group') edit((current) => regroup({ ...current, nodes: [node, ...current.nodes] }))
      else insertNode(node)
      if (kind === 'text') setEditingId(id)
    }
    select(new Set([id]))
    setTool('select')
  }

  /** 只拿掉分组的框，里面的格子留在原处、一起选中。 */
  function ungroup() {
    const frames = new Set(existing.filter(({ kind }) => kind === 'group').map(({ id }) => id))
    if (frames.size === 0) return
    const members = nodes.filter(({ groupId }) => groupId !== undefined && frames.has(groupId)).map(({ id }) => id)
    edit((current) => removeNodes(current, frames))
    select(new Set([...[...selected].filter((id) => !frames.has(id)), ...members]))
  }

  /** 创作助手里点的提示词：放一格文字、选中它，描述框就跟过来，生成要客户自己再点。 */
  function addPrompt({ text }: PromptSample) {
    if (!hasRoom(1)) return
    const id = newId()
    const next = placeText(board, id, text, centerPoint())
    edit(() => next)
    // 画布上已经有东西时会往下挪，挪出了看得见的地方就跟过去。
    const placed = next.nodes.find((node) => node.id === id)
    if (placed && !isInView(placed)) settle(fitView(next.nodes, size, insets(assistantOpen)))
    select(new Set([id]))
    setEditingId(undefined)
    setTool('select')
    onNotify({ text: roomForPrompt ? '已添加到画布' : '已添加到画布，关闭创作助手后可以生成', actionLabel: '撤销', onAction: () => onHistoryChange((current) => record(current, removeNodes(current.present, new Set([id])))) })
  }

  function removeSelected(action: 'delete' | 'cut' = 'delete') {
    if (selected.size === 0) return
    if (existing.some((node) => node.awaitingTurn)) return onNotify({ text: '正在核对生成状态，请稍后再删除。' })
    const removed = new Set(existing.map(({ id }) => id))
    const paid = existing.some(({ state }) => state === 'running' || state === 'unconfirmed')
    // 先按原格找到生成编号。删掉以后即使撤销，也只能拿回格子，不能重新花钱生成。
    const queued = existing.filter(({ state }) => state === 'queued')
    for (const node of queued) props.onCancelNode(node.id)
    edit((current) => removeNodes(current, selected))
    select(nothing)
    if (removed.size === 0) return
    const controller = new AbortController()
    deletionNotice.current = { ids: removed, controller }
    const text = action === 'cut' && queued.length > 0
      ? '剪切会取消排队，想移动图片请直接拖动。' + (paid ? '已提交的图片可以在「生成记录」里查看。' : '')
      : paid ? '已删除格子，已提交的图片可以在「生成记录」里查看' : removed.size > 1 ? `已删除 ${removed.size} 项` : '已删除'
    onNotify({
      text,
      actionLabel: '撤销',
      signal: controller.signal,
      onAction: () => {
        for (const id of removed) seenIds.current.add(id)
        onHistoryChange((current) => restoreRemoved(current, removed))
      },
    })
  }

  function paste(content: BoardDocument, offset: number) {
    if (content.nodes.length === 0 || !hasRoom(content.nodes.length)) return
    const pasted = pasteNodes(board, content, offset, newId)
    edit(() => pasted.document)
    select(pasted.ids)
  }

  function startGesture(event: PointerEvent<HTMLDivElement>) {
    if (!onSurface(event) || gesture) return
    const point = localPoint(event)
    const at = toBoard(view, point)
    const panning = event.button === 1 || (event.button === 0 && (tool === 'hand' || spaceHeld))
    if (!panning && event.button !== 0) return
    stopSettling()
    setEditingId(undefined)
    if (panning) {
      event.preventDefault()
      spacePanned.current = true
      event.currentTarget.setPointerCapture(event.pointerId)
      return setGesture({ kind: 'pan', from: point, view, grid })
    }
    const portId = idAt(event.target, 'port')
    if (portId) {
      event.currentTarget.setPointerCapture(event.pointerId)
      return setGesture({ kind: 'connect', id: portId, to: at })
    }
    const resizeId = idAt(event.target, 'resize')
    if (resizeId) return setGesture({ kind: 'resize', from: at, offset: { x: 0, y: 0 }, id: resizeId })
    const nodeId = idAt(event.target, 'node')
    const id = nodeId ?? idAt(event.target, 'edge')
    const adding = event.shiftKey || event.ctrlKey || event.metaKey
    if (id === undefined) {
      if (!adding) select(nothing)
      return setGesture({ kind: 'marquee', from: at, to: at, kept: adding ? selected : nothing })
    }
    let ids = selected
    if (adding) {
      const next = new Set(selected)
      if (!next.delete(id)) next.add(id)
      ids = next
    } else if (!selected.has(id)) ids = new Set([id])
    select(ids)
    if (nodeId && ids.has(nodeId)) setGesture({ kind: 'move', from: at, offset: { x: 0, y: 0 }, ids, clickedId: nodeId, adding, moved: false })
  }

  /** 鼠标到了这里，这次拖动变成什么样。松手时也用它算一次，最后那一小段不会丢。 */
  function track(current: Gesture, event: PointerEvent<HTMLDivElement>): Gesture {
    const at = toBoard(view, localPoint(event))
    switch (current.kind) {
      case 'pan': return current
      case 'marquee': return { ...current, to: at }
      case 'connect': {
        const target = connectionTarget(nodes, at, view.scale, current.id)
        const problem = target && connectionProblem(board, current.id, target.id)
        return { ...current, to: at, targetId: problem ? undefined : target?.id, problem }
      }
      case 'resize': return { ...current, offset: { x: at.x - current.from.x, y: at.y - current.from.y } }
      case 'move': {
        const offset = { x: at.x - current.from.x, y: at.y - current.from.y }
        // 手抖一两个像素不算拖，免得点一下也多出一步撤销。
        return { ...current, offset, moved: current.moved || Math.hypot(offset.x, offset.y) * view.scale >= 3 }
      }
    }
  }

  function continueGesture(event: PointerEvent<HTMLDivElement>) {
    if (!gesture) return
    // 松手的时候窗口没收到，回来时按键已经抬起，就在这里收尾。还没真的拖起来的不算拖，不能跳到鼠标回来的地方。
    if (event.buttons === 0) return gesture.kind === 'move' && !gesture.moved ? cancelGesture() : finishGesture(event)
    const next = track(gesture, event)
    // 抢走以后双击会算在整块画板上，点不进那一格。按着一格时手抖一两个像素还不算拖，等真的拖起来再抢。
    if ((next.kind !== 'move' || next.moved) && !event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.setPointerCapture(event.pointerId)
    if (next.kind === 'pan') {
      const point = localPoint(event)
      return pan(next, { x: point.x - next.from.x, y: point.y - next.from.y })
    }
    setGesture(next)
    if (next.kind === 'marquee') select(new Set([...next.kept, ...nodesInRect(nodes, rectBetween(next.from, next.to))]))
  }

  function finishGesture(event: PointerEvent<HTMLDivElement>) {
    if (!gesture) return
    setGesture(null)
    const last = track(gesture, event)
    if (last.kind === 'connect' && last.problem) onNotify({ text: last.problem })
    else if (last.kind === 'connect' && last.targetId) {
      const { id, targetId } = last
      const edgeId = newId()
      edit((current) => connect(current, edgeId, id, targetId))
    } else if (last.kind === 'resize' && (last.offset.x || last.offset.y)) edit((current) => regroup(resizeNode(current, last.id, last.offset)))
    else if (last.kind === 'move' && last.moved) edit((current) => regroup(moveNodes(current, last.ids, last.offset), last.ids))
    // 选了好几格以后点其中一格，就只留这一格。
    else if (last.kind === 'move' && !last.adding) select(new Set([last.clickedId]))
  }

  function cancelGesture() {
    if (gesture?.kind === 'marquee') select(gesture.kept)
    setGesture(null)
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!onBoard(event) || isTyping(event.target) || event.target instanceof HTMLMediaElement) return
    const command = event.ctrlKey || event.metaKey
    const key = event.key.toLowerCase()
    const onControl = event.target instanceof HTMLButtonElement
    const focused = nodes.find(({ id }) => event.target instanceof Element && id === event.target.getAttribute('data-node'))
    const step = steps[key]
    if (gesture) {
      if (key === 'escape') cancelGesture()
      else if (key !== ' ') return
    } else if (command && key === 'z') replay(event.shiftKey ? redo : undo)
    else if (command && key === 'y') replay(redo)
    else if (command && key === 'a') select(new Set(nodes.map(({ id }) => id)))
    else if (command && key === 'd') paste(pickNodes(board, selected), 28)
    else if (command && key === 'g') {
      if (event.shiftKey) ungroup()
      else addNode('group')
    }
    else if (command && (key === '=' || key === '+')) zoom(1.25)
    else if (command && key === '-') zoom(.8)
    else if (command && key === '0') fit()
    else if (command && step && single && !onControl) edit((current) => resizeNode(current, single.id, { x: step.x * 8, y: step.y * 8 }), 'resize-key')
    else if (command || event.altKey) return
    else if (key === 'delete' || key === 'backspace') removeSelected()
    else if (key === ' ' && !onControl) {
      if (!event.repeat) spacePanned.current = false
      setSpaceHeld(true)
    } else if (key === 'enter' && focused) {
      select(new Set([focused.id]))
      if (focused.kind === 'text') setEditingId(focused.id)
    } else if (key === 'escape' && selected.size > 0) select(nothing)
    else if (key === 'v') setTool('select')
    else if (key === 'h') setTool('hand')
    else if (step && !onControl && existing.length > 0) {
      const distance = event.shiftKey ? 22 : 4
      edit((current) => moveNodes(current, selected, { x: step.x * distance, y: step.y * distance }), 'nudge')
    } else if (step && focused) {
      const next = nearestNode(nodes, focused, step)
      if (next) focusNode(next.id)
    } else return
    event.preventDefault()
    event.stopPropagation()
  }

  function onKeyUp(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target instanceof HTMLMediaElement) return
    if (event.key === ' ' && spaceHeld) {
      setSpaceHeld(false)
      const id = event.target instanceof Element ? event.target.getAttribute('data-node') : null
      if (id !== null && !spacePanned.current) select(new Set([id]))
    }
    // 一次按着不放算一步撤销，松开再按是下一步。
    if (steps[event.key.toLowerCase()]) onHistoryChange(endGesture)
  }

  function copy(event: ClipboardEvent<HTMLDivElement>, cut: boolean) {
    if (!onBoard(event) || isTyping(event.target) || existing.length === 0) return
    event.preventDefault()
    const content = pickNodes(board, selected)
    const token = newId()
    clipboard.current = { token, content, from: boardToken, pasted: 0 }
    const text = clipText(content)
    const span = document.createElement('span')
    span.dataset.xingmangBoard = token
    span.style.whiteSpace = 'pre-wrap'
    span.textContent = text
    event.clipboardData.setData('text/plain', text)
    event.clipboardData.setData('text/html', span.outerHTML)
    event.clipboardData.setData(clipType, token)
    if (cut) removeSelected('cut')
  }

  // 点「最近打开」或关掉弹窗后，焦点可能留在画板外。只要画板还在前台，图片就贴到这张上。
  const pasteFromClipboard = useEffectEvent((event: globalThis.ClipboardEvent) => {
    const surface = root.current
    const { clipboardData, target } = event
    if (!surface || !clipboardData || event.defaultPrevented || coveredByOverlay(surface)) return
    if (!(target instanceof Element) || isTyping(target) || (target instanceof HTMLElement && target.isContentEditable)) return
    const clip = clipboard.current
    const copied = clip && matchesClip(clipboardData, clip) ? clip : null
    const outside = !surface.contains(target)
    if (outside && !copied && clipboardData.files.length === 0) return
    event.preventDefault()
    if (props.beforePaste?.() === false) return
    if (outside) surface.focus({ preventScroll: true })
    if (copied) {
      const here = copied.from === boardToken
      const content = here ? copied.content : bringNodes(copied.content, centerPoint())
      const pasted = here ? copied.pasted + 1 : 0
      clipboard.current = { ...copied, content, from: boardToken, pasted }
      return paste(content, 28 * pasted)
    }
    const files = [...clipboardData.files]
    if (files.length > 0) return props.onImport(files, centerPoint())
    const pasted = clipboardData.getData('text/plain').trim()
    const text = limitText(pasted)
    if (!text || !hasRoom(1)) return
    if (text !== pasted) onNotify({ text: '文字太长，只保留了前面 2 万字' })
    const width = text.length > 120 ? 360 : 200
    const node = createNode('text', newId(), centerPoint(), { text, width, height: textHeight(text, width) })
    insertNode(node)
    select(new Set([node.id]))
  })

  useEffect(() => {
    document.addEventListener('paste', pasteFromClipboard)
    return () => document.removeEventListener('paste', pasteFromClipboard)
  }, [])

  function zoom(factor: number) {
    settle(zoomAt(view, { x: size.width / 2, y: size.height / 2 }, factor))
  }
  function fit() {
    settle(fitView(nodes, size, insets(assistantOpen)))
  }
  function toggleAssistant(open: boolean) {
    if (open) settle(fitView(nodes, size, insets(true)))
    props.onAssistantToggle(open)
  }

  const setText = useCallback((id: string, text: string, height: number) => {
    edit((current) => ({ ...current, nodes: current.nodes.map((node) => node.id === id ? { ...node, text, height } : node) }), `text-${id}`)
  }, [edit])
  const endEditing = useCallback(() => {
    setEditingId(undefined)
    onHistoryChange(endGesture)
  }, [onHistoryChange])

  const shown = previewGesture(board, gesture)
  const shownSingle = single && shown.nodes.find(({ id }) => id === single.id)
  const target = single?.kind === 'image' ? single : undefined
  const references = target ? referencesOf(board, target.id) : []
  const words = target ? linkedTexts(board, target.id) : single?.text?.trim() ? [single.text.trim()] : []
  const task = references.length > 0 ? 'edit' : 'image'
  const busy = gesture !== null && gesture.kind !== 'marquee'
  const savable = single?.kind === 'text' ? single.text?.trim() || undefined : undefined
  const prompting = features.image && roomForPrompt && !busy && existing.length < 2 && (!single || single.kind === 'image' || single.kind === 'text')

  // 选中原格，保留它的连线。助手挡住输入框时先收起，等输入框真的出现才移过去。
  useLayoutEffect(() => {
    if (!promptFor) return
    if (!roomForPrompt && assistantOpen) {
      props.onAssistantToggle(false)
      return
    }
    setPromptFor(undefined)
    if (single?.id !== promptFor || single.state !== 'rejected') return
    props.onEditNodePrompt?.(promptFor, words)
    root.current?.querySelector<HTMLTextAreaElement>('.canvas-board-prompt textarea')?.focus({ preventScroll: true })
  }, [promptFor, single, roomForPrompt, assistantOpen, props, words])

  function generate() {
    if (!hasRoom(options.selections[task].amount)) return
    props.onGenerate({
      prompt: props.prompt.trim(),
      linkedTexts: words,
      task,
      targetId: target?.id,
      fromIds: single && !target ? [single.id] : [],
      referenceAssetIds: references.flatMap(({ assetId }) => assetId ?? []),
      center: centerPoint(),
    })
  }

  const underHeader = shown.nodes.some((node) => node.y * view.scale + view.y < 58 && (node.y + node.height + titleHeight) * view.scale + view.y > 0)
  let connecting: ReactNode = null
  if (gesture?.kind === 'connect') {
    const from = nodes.find(({ id }) => id === gesture.id)
    const to = nodes.find(({ id }) => id === gesture.targetId)
    if (from) connecting = <svg className="canvas-edges" width="1" height="1" aria-hidden="true"><path className="draft" d={edgePath({ start: outputPort(from), end: to ? inputPort(to) : gesture.to })} /></svg>
  }
  const marquee = gesture?.kind === 'marquee' ? rectBetween(gesture.from, gesture.to) : null
  const worldStyle = {
    transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
    // 缩到最小时圆点也要抓得住，点按范围至少留 16 个屏幕像素。
    '--canvas-port-scale': Math.max(1, .75 / view.scale),
  }

  return (
    <div
      ref={root}
      className={classNames('canvas-board', (tool === 'hand' || spaceHeld) && 'hand', gesture?.kind === 'pan' && 'panning', gesture?.kind === 'connect' && 'connecting')}
      role="region"
      aria-label={`画布，${props.name}`}
      tabIndex={-1}
      onFocus={(event) => {
        hadFocus.current = true
        const id = onBoard(event) ? event.target.getAttribute('data-node') : null
        const node = nodes.find((item) => item.id === id)
        if (!node) return
        setFocusedId(node.id)
        const corner = toBoard(view, { x: 0, y: 0 })
        // 用键盘走到看不见的那一格时，把它带到中间。
        if (event.target.matches(':focus-visible') && !overlaps(nodeRect(node), { ...corner, width: size.width / view.scale, height: size.height / view.scale })) {
          settle({ ...view, x: size.width / 2 - (node.x + node.width / 2) * view.scale, y: size.height / 2 - (node.y + node.height / 2) * view.scale })
        }
      }}
      onBlur={() => { hadFocus.current = false }}
      onPointerDown={startGesture}
      onPointerMove={continueGesture}
      onPointerUp={finishGesture}
      onPointerCancel={cancelGesture}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onCopy={(event) => copy(event, false)}
      onCut={(event) => copy(event, true)}
      onDoubleClick={(event) => {
        if (!onSurface(event)) return
        const node = nodes.find(({ id }) => id === idAt(event.target, 'node'))
        if (node?.kind === 'text') setEditingId(node.id)
        else if (node && canFill(node) && node.state === undefined) props.onImport(undefined, toBoard(view, localPoint(event)), node.id)
      }}
      onContextMenu={(event) => {
        if (!onSurface(event)) return
        event.preventDefault()
        const id = idAt(event.target, 'node') ?? idAt(event.target, 'edge')
        if (id === undefined) return
        if (!selected.has(id)) select(new Set([id]))
        setMenuAt(localPoint(event))
      }}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event: DragEvent) => {
        event.preventDefault()
        const files = [...event.dataTransfer.files]
        // 空格子上写着「拖入图片」，拖到它上面就放进这一格。别的地方照旧放在松手的位置。
        const target = nodes.find(({ id }) => id === idAt(event.target, 'node'))
        if (files.length > 0) props.onImport(files, toBoard(view, localPoint(event)), canFill(target) ? target?.id : undefined)
      }}
    >
      <i className={motion === 'moving' ? 'canvas-grid moving' : 'canvas-grid'} style={{ transform: `translate(${grid.x % 22}px, ${grid.y % 22}px)` }} />
      <BoardHeader
        name={props.name}
        undoShortcut={shortcut('Z')}
        empty={empty}
        generationHistory={props.generationHistory}
        canUndo={history.past.length > 0}
        saveProblem={props.saveProblem}
        duplicating={props.duplicating}
        savingTemplate={props.savingTemplate}
        assistantOpen={assistantOpen}
        onRename={props.onRename}
        onDuplicate={props.onDuplicate}
        onSaveTemplate={features.templates ? props.onSaveTemplate : undefined}
        onDelete={props.onDelete}
        onRetrySave={props.onRetrySave}
        onUndo={() => replay(undo)}
        onAssistantToggle={features.assistant ? toggleAssistant : undefined}
        onExport={() => props.onExport(existing.map(({ id }) => id))}
      />
      <div className="canvas-tools" data-board-control role="toolbar" aria-label="画布工具" aria-orientation="vertical">
        <ToolButton icon="mouse-pointer-2" label="选择" pressed={tool === 'select'} onClick={() => setTool('select')} />
        <ToolButton icon="hand" label="移动" pressed={tool === 'hand'} onClick={() => setTool('hand')} />
        <i />
        {nodeTools.filter(({ kind }) => nodeKindAvailable(kind, features)).map((item) => <ToolButton key={item.kind} icon={item.icon} label={item.label} onClick={() => addNode(item.kind)} />)}
      </div>

      <div className={classNames('canvas-world', motion !== 'still' && motion)} style={worldStyle} onTransitionEnd={(event) => { if (event.target === event.currentTarget) stopSettling() }}>
        <BoardScene
          document={shown}
          selected={selected}
          tabStopId={existing[0]?.id ?? nodes.find(({ id }) => id === focusedId)?.id ?? nodes[0]?.id}
          resizableId={single?.id}
          receivingId={gesture?.kind === 'connect' ? gesture.targetId : undefined}
          editingId={editingId}
          onText={setText}
          onEditEnd={endEditing}
          onRetry={onRetryNode}
          onRetryPicture={props.onRetryPicture}
          onEditPrompt={editPrompt}
          onCancel={props.onCancelNode}
          onCheck={onCheckNode}
          blocked={options.block !== undefined}
        />
        {connecting}
        {marquee && <i className="canvas-marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.width, height: marquee.height }} />}
        {shownSingle?.kind === 'image' && !shownSingle.state && shownSingle.assetId !== undefined && !busy && (
          <NodeTools node={shownSingle} assetId={shownSingle.assetId} view={view} size={size} coveredRight={covered} features={features} onEditImage={props.onEditImage} onUpscaleImage={props.onUpscaleImage} />
        )}
      </div>

      {underHeader && <i className="canvas-header-fade" />}
      {prompting && (
        <div className="canvas-board-prompt" data-board-control style={placePrompt(single, view, { ...size, width: size.width - covered }, options.block ? blockedPromptHeight : promptHeight, nodes)}>
          <PromptBar
            task={task}
            options={options}
            text={props.prompt}
            hasLinkedText={words.length > 0}
            multiline
            submitting={props.submitting}
            justOpened={justOpened}
            onTextChange={props.onPromptChange}
            onAddReference={() => props.onImport(undefined, centerPoint())}
            onVoice={props.onVoice}
            onSubmit={generate}
          />
        </div>
      )}
      {empty && <EmptyBoard right={covered} birdTop={Math.min(520, size.height - promptHeight - 66) - 300} drawing={features.image} />}
      {assistantOpen && <CreationAssistant {...props.assistant} onAdd={addPrompt} onSaveSelected={savable === undefined ? undefined : () => props.onSavePrompt(savable)} onClose={() => toggleAssistant(false)} />}

      <div className="canvas-zoom" data-board-control style={{ right: assistantOpen ? 354 : 18 }}>
        <IconButton icon="minus" iconSize={16} label="缩小" disabled={view.scale === clampScale(0)} onClick={() => zoom(.8)} />
        <span>{empty ? '100%' : zoomLabel(view.scale)}</span>
        <IconButton icon="plus" iconSize={16} label="放大" disabled={view.scale === clampScale(99)} onClick={() => zoom(1.25)} />
        <IconButton icon="scan" iconSize={16} label="适应画布" onClick={fit} />
      </div>

      {menuAt && (
        <>
          <span ref={menuAnchor} className="canvas-menu-anchor" style={{ left: menuAt.x, top: menuAt.y }} />
          <Popover anchor={menuAnchor} width={196} label="所选内容" compact onClose={() => setMenuAt(null)}>
            <PopoverCard>
              {existing.length > 0 && (
                <>
                  <MenuRow icon="copy" label="创建副本" hint={shortcut('D')} onSelect={() => { setMenuAt(null); paste(pickNodes(board, selected), 28) }} />
                  <MenuRow icon="frame" label="编为一组" hint={shortcut('G')} disabled={!existing.some(({ kind }) => kind !== 'group')} onSelect={() => { setMenuAt(null); addNode('group') }} />
                  {existing.some(({ kind }) => kind === 'group') && <MenuRow icon="split" label="拆开分组" hint={macos ? '⇧⌘G' : 'Ctrl Shift G'} onSelect={() => { setMenuAt(null); ungroup() }} />}
                  <div className="xm-menu-rule" />
                </>
              )}
              <MenuRow icon="trash-2" label="删除" hint={macos ? '⌫' : 'Delete'} onSelect={() => { setMenuAt(null); removeSelected() }} />
            </PopoverCard>
          </Popover>
        </>
      )}
    </div>
  )
}

interface BoardSize {
  width: number
  height: number
}

/** 描述框跟在选中的那一格下面，出了画面就往里收。 */
function placePrompt(single: BoardNode | undefined, view: BoardView, size: BoardSize, height: number, nodes: ReadonlyArray<BoardNode>): { left: number; top: number; width: number } {
  const width = Math.min(single ? 576 : 602, size.width - 100)
  const lowest = size.height - height - promptBottomGap
  if (!single) return { width, left: Math.max(84, (size.width - width) / 2), top: nodes.length === 0 ? Math.min(520, lowest) : lowest }
  const left = Math.max(84, Math.min(size.width - width - 16, (single.x + single.width / 2) * view.scale + view.x - width / 2))
  const top = Math.max(66, Math.min(lowest, (single.y + single.height + titleHeight) * view.scale + view.y + 25))
  // 新格放在旧格上方时，描述框紧跟着它反而会盖住旧格。底下空着就放到底下。
  function coversNode(y: number) {
    const rect = { ...toBoard(view, { x: left, y }), width: width / view.scale, height: height / view.scale }
    return nodes.some((node) => node.kind !== 'group' && overlaps(nodeRect(node), rect))
  }
  return { width, left, top: top < lowest && coversNode(top) && !coversNode(lowest) ? lowest : top }
}

function EmptyBoard({ birdTop, right, drawing }: { birdTop: number; right: number; drawing: boolean }) {
  return (
    <div className="canvas-empty" style={{ top: Math.max(76, birdTop), right }}>
      {birdTop > 60 && <img src={emptyBird} height={170} alt="" />}
      <b>空白画布</b><span>{drawing ? '拖入图片，或输入描述开始创作' : '拖入图片，或从左边添加内容'}</span>
    </div>
  )
}

interface NodeToolsProps extends Pick<CanvasBoardProps, 'features' | 'onEditImage' | 'onUpscaleImage'> {
  node: BoardNode
  assetId: string
  view: BoardView
  size: BoardSize
  /** 右边被创作助手盖住的宽度。 */
  coveredRight: number
}

function NodeTools({ node, assetId, view, size, coveredRight, features, onEditImage, onUpscaleImage }: NodeToolsProps) {
  // 缩小画布时工具条少缩一点，还点得到。
  const scale = view.scale ** .445
  const right = size.width - coveredRight
  // 助手开着、窗口又小时，四个带字的按钮放不下，只留图标。
  const compact = right - 96 < nodeToolsWidth * scale
  const half = (compact ? compactToolsWidth : nodeToolsWidth) * scale / 2
  const box = { x: node.x * view.scale + view.x, y: node.y * view.scale + view.y, width: node.width * view.scale, height: (node.height + titleHeight) * view.scale }
  if (!overlaps(box, { x: 0, y: 0, width: right, height: size.height })) return null
  // 图靠边时工具条往里收，四个按钮都露在外面。
  const center = Math.max(84 + half, Math.min(right - 12 - half, box.x + box.width / 2))
  const bottom = Math.max(62 + 44 * scale, box.y - 4 * view.scale)
  return (
    <div className={compact ? 'canvas-node-tools compact' : 'canvas-node-tools'} data-board-control role="toolbar" aria-label={`修改${node.title}`} style={{ left: (center - view.x) / view.scale, top: (bottom - view.y) / view.scale, transform: `translate(-50%, -100%) scale(${view.scale ** -.555})` }}>
      {features.image && <button type="button" title={compact ? '局部修改' : undefined} onClick={() => onEditImage(assetId, 'mask')}><Icon name="brush" size={16} /><span>局部修改</span></button>}
      {features.image && <button type="button" title={compact ? '调整角度' : undefined} onClick={() => onEditImage(assetId, 'angle')}><Icon name="rotate-3d" size={16} /><span>调整角度</span></button>}
      <button type="button" title={compact ? '裁剪' : undefined} onClick={() => onEditImage(assetId, 'crop')}><Icon name="crop" size={16} /><span>裁剪</span></button>
      {features.upscale && <button type="button" title={compact ? '放大' : undefined} onClick={() => onUpscaleImage(assetId)}><Icon name="maximize-2" size={16} /><span>放大</span></button>}
    </div>
  )
}
