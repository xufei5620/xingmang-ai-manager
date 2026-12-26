export type BoardNodeKind = 'image' | 'text' | 'video' | 'audio' | 'group'

export interface BoardNode {
  id: string
  kind: BoardNodeKind
  title: string
  /** 名字那一行的左上角。 */
  x: number
  y: number
  width: number
  /** 名字下面那一块的高度。 */
  height: number
  text?: string
  assetId?: string
  previewUrl?: string
  mediaUrl?: string
  durationLabel?: string
  /** 所在的分组。 */
  groupId?: string
  state?: 'planned' | 'running' | 'failed' | 'unconfirmed'
  /** 这一格还没查清的那次生成。 */
  operationId?: string
}

export interface BoardEdge {
  id: string
  from: string
  to: string
}

export interface BoardDocument {
  nodes: ReadonlyArray<BoardNode>
  edges: ReadonlyArray<BoardEdge>
}

export interface BoardView {
  x: number
  y: number
  scale: number
}

export interface Point {
  x: number
  y: number
}

export interface Rect extends Point {
  width: number
  height: number
}

export interface Insets {
  left: number
  top: number
  right: number
  bottom: number
}

export const emptyBoard: BoardDocument = { nodes: [], edges: [] }
export const titleHeight = 25
export const minimumScale = .25
export const maximumScale = 2.5
/** 画板的坐标按放到 80% 时屏幕上的像素记，所以显示的百分比要乘它。 */
export const unitZoom = .8
export const maximumNodes = 500

const defaultSizes: Readonly<Record<BoardNodeKind, { width: number; height: number; title: string }>> = {
  image: { width: 240, height: 180, title: '图片' },
  text: { width: 200, height: 88, title: '文字' },
  video: { width: 300, height: 168, title: '视频' },
  audio: { width: 240, height: 72, title: '声音' },
  group: { width: 420, height: 300, title: '分组' },
}

export function createNode(kind: BoardNodeKind, id: string, center: Point, change: Partial<BoardNode> = {}): BoardNode {
  const { width, height, title } = { ...defaultSizes[kind], ...change }
  return { ...change, id, kind, title, width, height, x: Math.round(center.x - width / 2), y: Math.round(center.y - (height + titleHeight) / 2) }
}

export function zoomLabel(scale: number): string {
  return `${Math.round(scale * unitZoom * 20) * 5}%`
}

export function nodeRect(node: BoardNode): Rect {
  return { x: node.x, y: node.y, width: node.width, height: node.height + titleHeight }
}

export function boundsOf(nodes: ReadonlyArray<BoardNode>): Rect | null {
  if (nodes.length === 0) return null
  const left = Math.min(...nodes.map(({ x }) => x))
  const top = Math.min(...nodes.map(({ y }) => y))
  const right = Math.max(...nodes.map(({ x, width }) => x + width))
  const bottom = Math.max(...nodes.map(({ y, height }) => y + height + titleHeight))
  return { x: left, y: top, width: right - left, height: bottom - top }
}

export function toBoard(view: BoardView, point: Point): Point {
  return { x: (point.x - view.x) / view.scale, y: (point.y - view.y) / view.scale }
}

export function clampScale(scale: number): number {
  return Math.min(maximumScale, Math.max(minimumScale, scale))
}

/** 放大缩小时，鼠标底下的那一点不动。 */
export function zoomAt(view: BoardView, point: Point, factor: number): BoardView {
  const scale = clampScale(view.scale * factor)
  const anchor = toBoard(view, point)
  return { scale, x: point.x - anchor.x * scale, y: point.y - anchor.y * scale }
}

/** 把内容放进看得见的那一块，最多放到原来的大小。 */
export function fitView(nodes: ReadonlyArray<BoardNode>, viewport: { width: number; height: number }, insets: Insets): BoardView {
  const bounds = boundsOf(nodes)
  const width = Math.max(120, viewport.width - insets.left - insets.right)
  const height = Math.max(120, viewport.height - insets.top - insets.bottom)
  if (!bounds) return { x: insets.left + width / 2, y: insets.top + height / 2, scale: 1 }
  const scale = clampScale(Math.min(1, width / bounds.width, height / bounds.height))
  return {
    scale,
    x: insets.left + (width - bounds.width * scale) / 2 - bounds.x * scale,
    y: insets.top + (height - bounds.height * scale) / 2 - bounds.y * scale,
  }
}

function overlaps(first: Rect, second: Rect): boolean {
  return first.x < second.x + second.width && second.x < first.x + first.width && first.y < second.y + second.height && second.y < first.y + first.height
}

export function nodesInRect(nodes: ReadonlyArray<BoardNode>, rect: Rect): string[] {
  return nodes.filter((node) => overlaps(nodeRect(node), rect)).map(({ id }) => id)
}

export function rectBetween(first: Point, second: Point): Rect {
  return { x: Math.min(first.x, second.x), y: Math.min(first.y, second.y), width: Math.abs(first.x - second.x), height: Math.abs(first.y - second.y) }
}

/** 选中分组时，里面的也跟着动。 */
export function withGroupMembers(nodes: ReadonlyArray<BoardNode>, ids: ReadonlySet<string>): Set<string> {
  return new Set(nodes.filter(({ id, groupId }) => ids.has(id) || (groupId !== undefined && ids.has(groupId))).map(({ id }) => id))
}

export function moveNodes(document: BoardDocument, ids: ReadonlySet<string>, offset: Point): BoardDocument {
  const moving = withGroupMembers(document.nodes, ids)
  return { ...document, nodes: document.nodes.map((node) => moving.has(node.id) ? { ...node, x: Math.round(node.x + offset.x), y: Math.round(node.y + offset.y) } : node) }
}

/** 拖完以后看它落在哪个分组里；拖出来就不算那一组的了。 */
export function regroup(document: BoardDocument, ids: ReadonlySet<string>): BoardDocument {
  const groups = document.nodes.filter(({ kind }) => kind === 'group')
  return {
    ...document,
    nodes: document.nodes.map((node) => {
      if (!ids.has(node.id) || node.kind === 'group') return node
      const center = { x: node.x + node.width / 2, y: node.y + (node.height + titleHeight) / 2 }
      const group = groups.find((item) => center.x > item.x && center.x < item.x + item.width && center.y > item.y && center.y < item.y + item.height + titleHeight)
      return group?.id === node.groupId ? node : { ...node, groupId: group?.id }
    }),
  }
}

export function removeNodes(document: BoardDocument, ids: ReadonlySet<string>): BoardDocument {
  return {
    nodes: document.nodes.filter(({ id }) => !ids.has(id)).map((node) => node.groupId !== undefined && ids.has(node.groupId) ? { ...node, groupId: undefined } : node),
    edges: document.edges.filter(({ id, from, to }) => !ids.has(id) && !ids.has(from) && !ids.has(to)),
  }
}

/** 沿着连线能不能从一格走到另一格，用来挡住绕圈的连线。 */
function reaches(edges: ReadonlyArray<BoardEdge>, start: string, target: string): boolean {
  const waiting = [start]
  const seen = new Set<string>()
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    if (id === target) return true
    if (seen.has(id)) continue
    seen.add(id)
    waiting.push(...edges.filter(({ from }) => from === id).map(({ to }) => to))
  }
  return false
}

export function canConnect(document: BoardDocument, from: string, to: string): boolean {
  const source = document.nodes.find(({ id }) => id === from)
  const target = document.nodes.find(({ id }) => id === to)
  if (!source || !target || source.kind === 'group' || target.kind === 'group') return false
  if (document.edges.some((edge) => edge.from === from && edge.to === to)) return false
  return !reaches(document.edges, to, from)
}

export function connect(document: BoardDocument, id: string, from: string, to: string): BoardDocument {
  return canConnect(document, from, to) ? { ...document, edges: [...document.edges, { id, from, to }] } : document
}

/** 把选中的几格圈成一组，四周留一点边。 */
export function groupNodes(document: BoardDocument, id: string, ids: ReadonlySet<string>): BoardDocument {
  const members = document.nodes.filter((node) => ids.has(node.id) && node.kind !== 'group')
  const bounds = boundsOf(members)
  if (!bounds) return document
  const margin = 20
  const group: BoardNode = { id, kind: 'group', title: defaultSizes.group.title, x: bounds.x - margin, y: bounds.y - margin - titleHeight, width: bounds.width + margin * 2, height: bounds.height + margin * 2 }
  return { ...document, nodes: [group, ...document.nodes.map((node) => members.includes(node) ? { ...node, groupId: id } : node)] }
}

export function duplicateNodes(document: BoardDocument, ids: ReadonlySet<string>, createId: () => string): { document: BoardDocument; ids: Set<string> } {
  const sources = document.nodes.filter(({ id }) => withGroupMembers(document.nodes, ids).has(id))
  const renamed = new Map(sources.map(({ id }) => [id, createId()]))
  const copies = sources.map((node) => ({
    ...node,
    id: renamed.get(node.id) ?? node.id,
    x: node.x + 28,
    y: node.y + 28,
    groupId: node.groupId === undefined ? undefined : renamed.get(node.groupId) ?? node.groupId,
    // 复制出来的只是图，那次还没查清的生成仍归原来那一格。
    state: undefined,
    operationId: undefined,
  }))
  const edges = document.edges.flatMap(({ from, to }) => {
    const source = renamed.get(from)
    const target = renamed.get(to)
    return source !== undefined && target !== undefined ? [{ id: createId(), from: source, to: target }] : []
  })
  return { document: { nodes: [...document.nodes, ...copies], edges: [...document.edges, ...edges] }, ids: new Set(renamed.values()) }
}

export interface EdgeLine {
  id: string
  start: Point
  end: Point
}

const outgoingGap = 18
const incomingGap = 13

function bodyCenter(node: BoardNode): number {
  return node.y + titleHeight + node.height / 2
}

export function outputPort(node: BoardNode): Point {
  return { x: node.x + node.width, y: bodyCenter(node) }
}

export function inputPort(node: BoardNode): Point {
  return { x: node.x, y: bodyCenter(node) }
}

/** 同一格进出好几条线时，按对面的高低错开一点，不叠成一条。 */
export function layoutEdges(document: BoardDocument): EdgeLine[] {
  const nodes = new Map(document.nodes.map((node) => [node.id, node]))
  const drawable = document.edges.flatMap((edge) => {
    const from = nodes.get(edge.from)
    const to = nodes.get(edge.to)
    return from && to ? [{ id: edge.id, from, to }] : []
  })
  function spread(edge: typeof drawable[number], side: 'from' | 'to'): number {
    const other = side === 'from' ? 'to' : 'from'
    const siblings = drawable.filter((item) => item[side] === edge[side]).sort((first, second) => bodyCenter(first[other]) - bodyCenter(second[other]))
    return (siblings.indexOf(edge) - (siblings.length - 1) / 2) * (side === 'from' ? outgoingGap : incomingGap)
  }
  return drawable.map((edge) => {
    const start = outputPort(edge.from)
    const end = inputPort(edge.to)
    return { id: edge.id, start: { x: start.x, y: start.y + spread(edge, 'from') }, end: { x: end.x, y: end.y + spread(edge, 'to') } }
  })
}

export function edgePath({ start, end }: Pick<EdgeLine, 'start' | 'end'>): string {
  // 目标在左边时弯出去再绕回来，不然线会压在两格上。
  const bend = end.x >= start.x ? (end.x - start.x) / 2 : Math.min(160, 60 + (start.x - end.x) / 3)
  return `M${start.x} ${start.y}C${start.x + bend} ${start.y} ${end.x - bend} ${end.y} ${end.x} ${end.y}`
}

/** 选中的那一格，加上连到它的图片，就是这次生成的参考图。 */
export function referencesOf(document: BoardDocument, id: string): BoardNode[] {
  const sources = new Set(document.edges.filter(({ to }) => to === id).map(({ from }) => from))
  return document.nodes.filter((node) => node.id === id || sources.has(node.id)).filter(({ kind, assetId }) => kind === 'image' && assetId !== undefined)
}
