import type { ChargeState } from '../types'

export type BoardNodeKind = 'image' | 'text' | 'video' | 'audio' | 'group'

/** `elsewhere`：在原来的素材文件夹里，硬盘接回来就有。`missing`：哪边都没找到。`unreadable`：暂时读不出。 */
export type PictureProblem = 'elsewhere' | 'missing' | 'unreadable'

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
  state?: 'planned' | 'queued' | 'running' | 'cancelled' | 'failed' | 'rejected' | 'unconfirmed'
  /** 只显示这一轮主程序给客户的说明，工程里仍按旧格式保存。 */
  failureMessage?: string
  /** 存档把排队和已提交都记作 running，读到生成记录后才能分清。 */
  awaitingTurn?: true
  /** 没做成时扣没扣费。只拿来显示，不存进工程。 */
  charge?: ChargeState
  /** 图已经做好、扣过费，只是没存进素材文件夹。跟着生成记录走，不存进工程。 */
  unsaved?: boolean
  /** 图现在为什么显示不出来。只拿来显示，不存进工程。 */
  pictureProblem?: PictureProblem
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
export const boardFullText = `一张画布最多放 ${maximumNodes} 项，可以新建一张画布继续`
/** 主程序存盘时也按这几个数核对，超了整份不收，所以在这里先拦住。 */
export const maximumEdges = 2_000
export const maximumNodeText = 20_000
const maximumTitle = 200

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

/** 太长的字只留前面这些，按字数算，不把一个表情从中间切开。 */
export function limitText(text: string, limit = maximumNodeText): string {
  return text.length <= limit ? text : [...text].slice(0, limit).join('')
}

export interface SavedBoardNode {
  id: string
  kind: BoardNodeKind
  title: string
  x: number
  y: number
  width: number
  height: number
  text?: string
  assetId?: string
  durationLabel?: string
  groupId?: string
  state?: Exclude<BoardNode['state'], 'queued' | 'cancelled' | 'rejected'>
  operationId?: string
}

export interface SavedBoardDocument {
  nodes: SavedBoardNode[]
  edges: BoardEdge[]
}

/** 旧版也要能打开。是否仍能取消只认这次读到的生成记录，不沿用上次关窗时的排队状态。 */
export function savedNodeState(state: BoardNode['state']): SavedBoardNode['state'] {
  if (state === 'queued') return 'running'
  if (state === 'cancelled' || state === 'rejected') return 'failed'
  return state
}

/** 交给主程序存盘的样子。图片地址、扣没扣费只拿来显示，带上了主程序整份不收。 */
export function savedDocument({ nodes, edges }: BoardDocument): SavedBoardDocument {
  return {
    nodes: nodes.map(({ id, kind, title, x, y, width, height, text, assetId, durationLabel, groupId, state, operationId }) => ({
      id, kind, title: limitText(title, maximumTitle), x, y, width, height,
      ...(text !== undefined && { text: limitText(text) }), ...(assetId && { assetId }), ...(durationLabel && { durationLabel }), ...(groupId && { groupId }), ...(state && { state: savedNodeState(state) }), ...(operationId && { operationId }),
    })),
    edges: edges.map(({ id, from, to }) => ({ id, from, to })),
  }
}

/** 粘贴进来的一段字大概要多高。多留一点没关系，不能把后半段藏掉。 */
export function textHeight(text: string, width: number): number {
  const room = width - 24
  const lines = text.split('\n').reduce((total, line) => {
    const length = [...line].reduce((sum, letter) => sum + ((letter.codePointAt(0) ?? 0) > 0x2e80 ? 14 : 8), 0)
    // 一行末尾放不下一个整字，标点也不放在行首，所以换行的每行最多空出两个字。
    return total + (length <= room ? 1 : Math.ceil(length / (room - 28)))
  }, 0)
  return Math.min(2000, lines * 23 + 20)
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

/** 把内容放进看得见的那一块，默认最多放到原来的大小。 */
export function fitView(nodes: ReadonlyArray<BoardNode>, viewport: { width: number; height: number }, insets: Insets, limit = 1): BoardView {
  const bounds = boundsOf(nodes)
  const width = Math.max(120, viewport.width - insets.left - insets.right)
  const height = Math.max(120, viewport.height - insets.top - insets.bottom)
  if (!bounds) return { x: insets.left + width / 2, y: insets.top + height / 2, scale: 1 }
  const scale = clampScale(Math.min(limit, width / bounds.width, height / bounds.height))
  return {
    scale,
    x: insets.left + (width - bounds.width * scale) / 2 - bounds.x * scale,
    y: insets.top + (height - bounds.height * scale) / 2 - bounds.y * scale,
  }
}

export function overlaps(first: Rect, second: Rect): boolean {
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

/** 拖完、改完分组大小以后，看每一格落在哪个分组里；出来了就不算那一组的了。 */
export function regroup(document: BoardDocument, ids: ReadonlySet<string> = new Set(document.nodes.map(({ id }) => id))): BoardDocument {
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
  // 选中的已经不在了就什么也没变，不多记一步撤销。
  if (![...document.nodes, ...document.edges].some(({ id }) => ids.has(id))) return document
  return {
    nodes: document.nodes.filter(({ id }) => !ids.has(id)).map((node) => node.groupId !== undefined && ids.has(node.groupId) ? { ...node, groupId: undefined } : node),
    edges: document.edges.filter(({ id, from, to }) => !ids.has(id) && !ids.has(from) && !ids.has(to)),
  }
}

/** 从历史里把删掉的几格找回来。别处已经改了的不动，生成结果也用送到过的最新那份。 */
export function restoreNodes(document: BoardDocument, earlier: BoardDocument, ids: ReadonlySet<string>): BoardDocument {
  const present = new Set(document.nodes.map(({ id }) => id))
  const nodes = earlier.nodes.filter(({ id }) => ids.has(id) && !present.has(id))
  if (nodes.length === 0) return document
  const returned = new Set(nodes.map(({ id }) => id))
  const groups = new Map(earlier.nodes.map(({ id, groupId }) => [id, groupId]))
  const restored = document.nodes.map((node) => {
    const groupId = groups.get(node.id)
    return node.groupId === undefined && groupId !== undefined && returned.has(groupId) ? { ...node, groupId } : node
  })
  // 参考图照连线的先后发出去，找回来的线要回到原来的位置，不然第一张就换成别的图了。
  const connected = new Set(document.edges.map(({ id }) => id))
  const edges = earlier.edges.filter(({ id, from, to }) => connected.has(id) || returned.has(from) || returned.has(to))
  const known = new Set(edges.map(({ id }) => id))
  return addNodes({ nodes: restored, edges: [] }, nodes, [...edges, ...document.edges.filter(({ id }) => !known.has(id))])
}

/** 加上几格和它们的连线。连到不在这里的格子的线不要，存盘时才不会带着断头的线。 */
export function addNodes(document: BoardDocument, nodes: ReadonlyArray<BoardNode>, edges: ReadonlyArray<BoardEdge>): BoardDocument {
  const all = [...document.nodes, ...nodes]
  const ids = new Set(all.map(({ id }) => id))
  const known = new Set(document.edges.map(({ id }) => id))
  return { nodes: all, edges: [...document.edges, ...edges.filter((edge) => !known.has(edge.id) && ids.has(edge.from) && ids.has(edge.to))].slice(0, maximumEdges) }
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

/** 容差按屏幕像素算。格子靠得近时先看距离，相同才取画在上面的那一格。 */
export function connectionTarget(nodes: ReadonlyArray<BoardNode>, at: Point, scale: number, fromId?: string): BoardNode | undefined {
  let nearest: BoardNode | undefined
  let group: BoardNode | undefined
  let distance = 12 / scale
  for (const node of nodes) {
    const dx = Math.max(node.x - at.x, 0, at.x - node.x - node.width)
    const dy = Math.max(node.y - at.y, 0, at.y - node.y - titleHeight - node.height)
    if (node.kind === 'group') {
      if (dx === 0 && dy === 0) group = node
      continue
    }
    const gap = Math.hypot(dx, dy)
    // 起点只认框内，避免它抢走窄缝里的连线。拖回框内仍走自连提示。
    if (node.id === fromId && gap > 0) continue
    if (gap <= distance) {
      nearest = node
      distance = gap
    }
  }
  return nearest ?? group
}

export function connectionProblem(document: BoardDocument, from: string, to: string): string | undefined {
  if (document.edges.length >= maximumEdges) return `一张画布最多连 ${maximumEdges} 条线，请先删除一些连线`
  const source = document.nodes.find(({ id }) => id === from)
  const target = document.nodes.find(({ id }) => id === to)
  if (!source || !target) return '格子已不在画布上'
  if (source.kind === 'group' || target.kind === 'group') return '不能连接分组，请拖到组里的格子上'
  if (from === to) return '不能连接自己，请拖到另一个格子上'
  if (document.edges.some((edge) => edge.from === from && edge.to === to)) return '这两个格子已经连过了'
  if (reaches(document.edges, to, from)) return '这样连会绕圈，请换一个格子'
  return undefined
}

export function canConnect(document: BoardDocument, from: string, to: string): boolean {
  return connectionProblem(document, from, to) === undefined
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

/**
 * 从别的画布复制过来的，贴之前先摆到眼前：原来的位置在这张上多半看不见。
 * 只复制了组里的一格时不带组：副本画布跟原来那张编号一样，会算进这边不相干的组里。
 */
export function bringNodes(clip: BoardDocument, center: Point): BoardDocument {
  const bounds = boundsOf(clip.nodes)
  if (!bounds) return clip
  const ids = new Set(clip.nodes.map(({ id }) => id))
  const offset = { x: center.x - bounds.x - bounds.width / 2, y: center.y - bounds.y - bounds.height / 2 }
  const { nodes } = moveNodes(clip, ids, offset)
  return { ...clip, nodes: nodes.map((node) => node.groupId === undefined || ids.has(node.groupId) ? node : { ...node, groupId: undefined }) }
}

/** 选中的几格连同它们之间的线，复制和创建副本都从这里拿。 */
export function pickNodes(document: BoardDocument, ids: ReadonlySet<string>): BoardDocument {
  const picked = withGroupMembers(document.nodes, ids)
  return { nodes: document.nodes.filter(({ id }) => picked.has(id)), edges: document.edges.filter(({ from, to }) => picked.has(from) && picked.has(to)) }
}

export function pasteNodes(document: BoardDocument, clip: BoardDocument, offset: number, createId: () => string): { document: BoardDocument; ids: Set<string> } {
  const renamed = new Map(clip.nodes.map(({ id }) => [id, createId()]))
  const groups = new Set(document.nodes.filter(({ kind }) => kind === 'group').map(({ id }) => id))
  const copies = clip.nodes.map((node) => ({
    ...node,
    id: renamed.get(node.id) ?? node.id,
    x: node.x + offset,
    y: node.y + offset,
    groupId: node.groupId === undefined ? undefined : renamed.get(node.groupId) ?? (groups.has(node.groupId) ? node.groupId : undefined),
    // 复制出来的只是图，那次还没查清的生成仍归原来那一格。
    state: undefined,
    awaitingTurn: undefined,
    charge: undefined,
    failureMessage: undefined,
    operationId: undefined,
  }))
  const edges = clip.edges.flatMap(({ from, to }) => {
    const source = renamed.get(from)
    const target = renamed.get(to)
    return source !== undefined && target !== undefined ? [{ id: createId(), from: source, to: target }] : []
  })
  return { document: addNodes(document, copies, edges), ids: new Set(renamed.values()) }
}

export interface NewPicture {
  id: string
  /** 做好的视频也从这里放上来，不写就是图片。 */
  kind?: 'video'
  durationLabel?: string
  title?: string
  /** 例如 `16:9`，决定那一格的高；不写就按 4:3 摆。 */
  ratio?: string
  state?: BoardNode['state']
  operationId?: string
  assetId?: string
  previewUrl?: string
}

export interface PicturePlacement {
  pictures: ReadonlyArray<NewPicture>
  /** 选中的那张图。还是空的，第一张就放在它那里；已经有图的不盖掉，新的放在它右边。 */
  targetId?: string
  /** 新的几格从哪几格连过来，例如选中的一段文字。 */
  fromIds?: ReadonlyArray<string>
  center: Point
}

const pictureWidth = 240
const pictureGap = 24
const tallestPicture = 20_000

/** 多宽的一格按图的比例该有多高。特别扁的不能算成 0，特别长的也要有个头：有一格主程序不收，整张画布就都存不上。 */
export function scaledHeight(across: number, width: number, height: number): number {
  return Math.min(tallestPicture, Math.max(1, Math.round(across * height / width)))
}

function pictureHeight(ratio: string | undefined): number {
  const [width, height] = (ratio ?? '4:3').split(':').map(Number)
  return width && height ? scaledHeight(pictureWidth, width, height) : 180
}

function isEmptyPicture(node: BoardNode | undefined): boolean {
  return node?.kind === 'image' && node.assetId === undefined && node.previewUrl === undefined
}

/** 还写着「拖入图片」、什么都没发生过的那一格。没画成的不算：上面是「重试」，可能刚点下还没登记上。 */
export function isBlankPicture(node: BoardNode | undefined): node is BoardNode {
  return isEmptyPicture(node) && node?.state === undefined
}

/** 没查清的那一格可能已经扣过费，还等着客户点「查询结果」。盖掉就再也查不到了，新的放旁边。 */
function canFill(node: BoardNode | undefined): boolean {
  return isEmptyPicture(node) && node?.state !== 'queued' && node?.state !== 'running' && node?.state !== 'unconfirmed'
}

/** 前面几张放得下。放进选中的空格子的那一张不多占地方。 */
export function countFitting({ nodes }: BoardDocument, { pictures, targetId }: Pick<PicturePlacement, 'pictures' | 'targetId'>): number {
  const room = maximumNodes - nodes.length + (canFill(nodes.find(({ id }) => id === targetId)) ? 1 : 0)
  return Math.max(0, Math.min(pictures.length, room))
}

/** 点了“生成”、添加规划、从素材拿过来，都用它摆，不压在已有的内容上。放不下的不放，多出一格整张画布就存不进去了。 */
export function placePictures(document: BoardDocument, placement: PicturePlacement, createId: () => string): BoardDocument {
  const { targetId, fromIds = [], center } = placement
  const pictures = placement.pictures.slice(0, countFitting(document, placement))
  const target = document.nodes.find(({ id }) => id === targetId)
  const empty = isEmptyPicture(target)
  const blank = canFill(target)
  const [first, ...others] = pictures
  if (!first) return document
  let { nodes } = document
  if (blank) {
    const { state, operationId, assetId, previewUrl } = first
    // 客户自己放进来的图已经知道多大，格子跟着它的比例，也用它的名字。
    const [across, down] = assetId === undefined ? [] : (first.ratio ?? '').split(':').map(Number)
    const own = {
      ...(across && down ? { height: scaledHeight(target?.width ?? pictureWidth, across, down) } : {}),
      ...(assetId !== undefined && first.title && target?.title === defaultSizes.image.title ? { title: first.title } : {}),
    }
    nodes = nodes.map((node) => node === target ? { ...node, ...own, state, operationId, assetId, previewUrl, charge: undefined, failureMessage: undefined } : node)
  }
  const added = blank ? others : pictures
  // 空格子里没有图可以参考，新的几格跟它连着同样的来源。
  const sources = empty ? document.edges.filter(({ to }) => to === targetId).map(({ from }) => from) : target ? [target.id, ...fromIds] : fromIds
  const columns = Math.ceil(Math.sqrt(added.length))
  const height = Math.max(0, ...added.map(({ ratio }) => pictureHeight(ratio))) + titleHeight
  const width = columns * (pictureWidth + pictureGap) - pictureGap
  const total = Math.ceil(added.length / columns) * (height + pictureGap) - pictureGap
  const anchor = target ?? nodes.find(({ id }) => id === fromIds[0])
  const start = anchor ? { x: anchor.x + anchor.width + 96, y: anchor.y } : { x: Math.round(center.x - width / 2), y: Math.round(center.y - total / 2) }
  const spot = freeSpot(nodes, { ...start, width, height: total })
  const placed = added.map((picture, index): BoardNode => ({
    id: picture.id,
    kind: picture.kind ?? 'image',
    title: picture.title ?? defaultSizes[picture.kind ?? 'image'].title,
    x: spot.x + (index % columns) * (pictureWidth + pictureGap),
    y: spot.y + Math.floor(index / columns) * (height + pictureGap),
    width: pictureWidth,
    height: pictureHeight(picture.ratio),
    assetId: picture.assetId,
    previewUrl: picture.previewUrl,
    state: picture.state,
    operationId: picture.operationId,
    ...(picture.durationLabel ? { durationLabel: picture.durationLabel } : {}),
  }))
  return addNodes({ ...document, nodes }, placed, placed.flatMap(({ id }) => sources.map((from) => ({ id: createId(), from, to: id }))))
}

/** 放一段文字，高矮按字数来，不压着别的格子。 */
export function placeText(document: BoardDocument, id: string, text: string, center: Point): BoardDocument {
  const width = text.length > 40 ? 260 : 200
  const node = createNode('text', id, center, { text, width, height: Math.max(defaultSizes.text.height, textHeight(text, width)) })
  return addNodes(document, [{ ...node, ...freeSpot(document.nodes, nodeRect(node)) }], [])
}

/** 新格先在眼前找空处。按每个格子的上下沿试一行，行内从左往右找离中心最近的空档。 */
export function positionNewNode(nodes: ReadonlyArray<BoardNode>, node: BoardNode, visible: Rect): BoardNode {
  const rect = nodeRect(node)
  const left = Math.ceil(visible.x)
  const top = Math.ceil(visible.y)
  const right = Math.floor(visible.x + visible.width - rect.width)
  const bottom = Math.floor(visible.y + visible.height - rect.height)
  const others = nodes.filter(({ kind }) => kind !== 'group').map(nodeRect).sort((a, b) => a.x - b.x)
  // 窗口小的时候宁可少留空隙，也别把新格挤到画面外。
  for (const gap of [pictureGap, 0]) {
    const rows = new Set([rect.y, top, bottom])
    for (const other of others) {
      rows.add(Math.ceil(other.y + other.height + gap))
      rows.add(Math.floor(other.y - rect.height - gap))
    }
    for (const y of [...rows].sort((a, b) => Math.abs(a - rect.y) - Math.abs(b - rect.y))) {
      if (y < top || y > bottom) continue
      let start = left
      let best: number | undefined
      function consider(end: number) {
        if (start > end) return
        const x = Math.min(end, Math.max(start, rect.x))
        if (best === undefined || Math.abs(x - rect.x) < Math.abs(best - rect.x)) best = x
      }
      for (const other of others) {
        if (other.y >= y + rect.height + gap || other.y + other.height + gap <= y) continue
        consider(Math.min(right, Math.floor(other.x - rect.width - gap)))
        start = Math.max(start, Math.ceil(other.x + other.width + gap))
        if (start > right) break
      }
      consider(right)
      if (best !== undefined) return { ...node, x: best, y }
    }
  }
  return { ...node, ...freeSpot(nodes, rect) }
}

/** 往下找第一处不压着别的格子的地方。分组是底，压着不算。 */
function freeSpot(nodes: ReadonlyArray<BoardNode>, rect: Rect): Point {
  const others = nodes.filter(({ kind }) => kind !== 'group').map(nodeRect)
  let { y } = rect
  for (let tries = 0; tries <= others.length; tries += 1) {
    const hit = others.find((other) => overlaps(other, { ...rect, y }))
    if (!hit) break
    y = hit.y + hit.height + pictureGap
  }
  return { x: rect.x, y }
}

/** 图片和视频保持比例，拉哪个方向多就按哪个方向算；别的随便拉。 */
export function resizeNode(document: BoardDocument, id: string, offset: Point): BoardDocument {
  return {
    ...document,
    nodes: document.nodes.map((node) => {
      if (node.id !== id) return node
      const across = (node.width + offset.x) / node.width
      const down = (node.height + offset.y) / node.height
      if (node.kind === 'image' || node.kind === 'video') {
        const factor = Math.abs(across - 1) > Math.abs(down - 1) ? across : down
        const width = clampSide(node.width * factor, 80)
        return { ...node, width, height: scaledHeight(width, node.width, node.height) }
      }
      const [narrowest, lowest] = node.kind === 'group' ? [160, 100] : [80, 43]
      return { ...node, width: clampSide(node.width + offset.x, narrowest), height: clampSide(node.height + offset.y, lowest) }
    }),
  }
}

function clampSide(length: number, shortest: number): number {
  return Math.round(Math.min(4000, Math.max(shortest, length)))
}

/** 没选中东西时，方向键跳到那个方向上最近的一格。 */
export function nearestNode(nodes: ReadonlyArray<BoardNode>, from: BoardNode, step: Point): BoardNode | undefined {
  const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 }
  let nearest: BoardNode | undefined
  let shortest = Infinity
  for (const node of nodes) {
    const x = node.x + node.width / 2 - start.x
    const y = node.y + node.height / 2 - start.y
    const ahead = x * step.x + y * step.y
    const distance = ahead + 2 * Math.abs(x * step.y + y * step.x)
    if (node === from || ahead <= 0 || distance >= shortest) continue
    nearest = node
    shortest = distance
  }
  return nearest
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

interface DrawableEdge {
  id: string
  from: BoardNode
  to: BoardNode
}

function spreadEdges(edges: ReadonlyArray<DrawableEdge>, side: 'from' | 'to'): Map<string, number> {
  const other = side === 'from' ? 'to' : 'from'
  const siblings = new Map<string, DrawableEdge[]>()
  for (const edge of edges) {
    const list = siblings.get(edge[side].id)
    if (list) list.push(edge)
    else siblings.set(edge[side].id, [edge])
  }
  const offsets = new Map<string, number>()
  for (const list of siblings.values()) {
    list.sort((first, second) => bodyCenter(first[other]) - bodyCenter(second[other]))
    // 线多、格子矮的时候挤一点，不散到格子外面去。
    const gap = Math.min(side === 'from' ? outgoingGap : incomingGap, (list[0]?.[side].height ?? 0) / list.length)
    for (const [index, { id }] of list.entries()) offsets.set(id, (index - (list.length - 1) / 2) * gap)
  }
  return offsets
}

/** 同一格进出好几条线时，按对面的高低错开一点，不叠成一条。 */
export function layoutEdges(document: BoardDocument): EdgeLine[] {
  const nodes = new Map(document.nodes.map((node) => [node.id, node]))
  const drawable = document.edges.flatMap((edge): DrawableEdge[] => {
    const from = nodes.get(edge.from)
    const to = nodes.get(edge.to)
    return from && to ? [{ id: edge.id, from, to }] : []
  })
  const outgoing = spreadEdges(drawable, 'from')
  const incoming = spreadEdges(drawable, 'to')
  return drawable.map(({ id, from, to }) => {
    const start = outputPort(from)
    const end = inputPort(to)
    return { id, start: { x: start.x, y: start.y + (outgoing.get(id) ?? 0) }, end: { x: end.x, y: end.y + (incoming.get(id) ?? 0) } }
  })
}

export function edgePath({ start, end }: Pick<EdgeLine, 'start' | 'end'>): string {
  // 目标在左边时弯出去再绕回来，不然线会压在两格上。
  const bend = end.x >= start.x ? (end.x - start.x) / 2 : Math.min(160, 60 + (start.x - end.x) / 3)
  return `M${start.x} ${start.y}C${start.x + bend} ${start.y} ${end.x - bend} ${end.y} ${end.x} ${end.y}`
}

/** 连到这一格的那几格，照连线的先后。 */
function sourcesOf({ nodes, edges }: BoardDocument, id: string): BoardNode[] {
  const sources = new Set(edges.filter(({ to }) => to === id).map(({ from }) => from))
  return [...sources].flatMap((from) => nodes.find((node) => node.id === from) ?? [])
}

/**
 * 选中的那一格，加上连到它的图片，就是这次生成的参考图。
 * 第一张当主图：选中的那一格自己有图就是它，没有就是最先连过来的那张。顺序错了，改的就不是客户要改的那张，钱也花了。
 * 复制出来的格子跟原来那格是同一张图，都连着也只算一张：重复的主程序整个不收，还白占一张的名额。
 */
export function referencesOf(document: BoardDocument, id: string): BoardNode[] {
  const used = new Set<string>()
  return [...document.nodes.filter((node) => node.id === id), ...sourcesOf(document, id)].filter(({ kind, assetId }) => {
    if (kind !== 'image' || assetId === undefined || used.has(assetId)) return false
    used.add(assetId)
    return true
  })
}

/** 连到这一格的文字，客户看得见它们连着，生成时要一起算进描述里。 */
export function linkedTexts(document: BoardDocument, id: string): string[] {
  return sourcesOf(document, id).flatMap(({ kind, text }) => kind === 'text' && text?.trim() ? [text.trim()] : [])
}
