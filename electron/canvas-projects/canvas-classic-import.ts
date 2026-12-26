import { isRecord } from '../input-guards'
import type { CanvasBoardDocument, CanvasBoardEdge, CanvasBoardNode } from '../ui-bridge/core/canvas-contract'
import { maximumCanvasEdges, maximumCanvasNameLength, maximumCanvasNodes, maximumCanvasNodeText } from './canvas-document'

/** 旧画布的一份，只读。内容由 canvas-project-store.ts 读出来、核对过格式。 */
export interface ClassicCanvasProject {
  readonly id: string
  readonly updatedAt: string
  readonly archivedAt?: string
  readonly workflow: Record<string, unknown>
}

export interface ConvertedClassicCanvas {
  readonly name: string
  readonly document: CanvasBoardDocument
  /** 格子编号对着旧画布里那张图的编号；图要另外抄一份过来。 */
  readonly pictures: ReadonlyMap<string, string>
  readonly skippedNodes: number
}

interface ClassicNode {
  readonly id: string
  readonly kind: string
  readonly parentId?: string
  readonly x: number
  readonly y: number
  readonly width?: number
  readonly height?: number
  readonly prompt: string
  readonly outputText: string
  readonly result?: Record<string, unknown>
}

const textWidth = 260
const pictureWidth = 240

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function readNode(value: unknown): ClassicNode | null {
  if (!isRecord(value) || !isRecord(value.position) || !isRecord(value.data)) return null
  const { position, data } = value
  if (typeof position.x !== 'number' || typeof position.y !== 'number') return null
  return {
    id: text(value.id), kind: text(value.kind), ...(typeof value.parentId === 'string' ? { parentId: value.parentId } : {}),
    x: position.x, y: position.y,
    ...(typeof value.width === 'number' ? { width: value.width } : {}), ...(typeof value.height === 'number' ? { height: value.height } : {}),
    prompt: text(data.prompt).trim(), outputText: text(data.outputText).trim(), ...(isRecord(data.result) ? { result: data.result } : {}),
  }
}

export function classicCanvasName(workflow: Record<string, unknown>): string {
  const name = text(workflow.name).replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return [...name].slice(0, maximumCanvasNameLength).join('').trim() || '旧画布'
}

function shorten(value: string, maximum: number): string {
  const characters = [...value]
  return characters.length <= maximum ? value : characters.slice(0, maximum).join('')
}

/**
 * 旧画布换成新画布：有图的变成图片格，有字的变成文字格，分组照旧，连线照旧。旧画布里那些只管处理步骤、
 * 没有图也没有字的节点，新画布里没有对应的，不带过来，个数告诉客户。旧的那份一个字都不改。
 * 超过新画布放得下的数，回 null。
 */
export function convertClassicCanvas(project: ClassicCanvasProject): ConvertedClassicCanvas | null {
  const { nodes: rawNodes, edges: rawEdges } = project.workflow
  const nodes = (Array.isArray(rawNodes) ? rawNodes : []).flatMap((value) => readNode(value) ?? [])
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const ids = new Map<string, string>()
  const pictures = new Map<string, string>()
  const converted: CanvasBoardNode[] = []

  /** 旧画布里放在分组中的，位置是相对分组写的。 */
  function place(node: ClassicNode): { readonly x: number; readonly y: number } {
    let { x, y, parentId } = node
    for (let depth = 0; parentId !== undefined && depth < 16; depth += 1) {
      const parent = byId.get(parentId)
      if (!parent) break
      x += parent.x
      y += parent.y
      parentId = parent.parentId
    }
    const inside = (value: number) => Math.max(-1_000_000, Math.min(1_000_000, Math.round(value)))
    return { x: inside(x), y: inside(y) }
  }

  for (const node of nodes) {
    const id = `n${converted.length + 1}`
    const words = node.outputText || node.prompt
    if (node.kind === 'group') {
      converted.push({
        id, kind: 'group', title: shorten(node.prompt, 60) || '分组', ...place(node), width: node.width ?? 420, height: node.height ?? 300,
      })
    } else if (node.result?.kind === 'image' && typeof node.result.assetId === 'string') {
      const { width, height, assetId } = node.result
      const ratio = typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0 ? height / width : 0.75
      converted.push({
        id, kind: 'image', title: shorten(node.prompt.replace(/\s+/g, ' '), 40) || '图片', ...place(node), width: pictureWidth,
        height: Math.max(40, Math.min(1_000, Math.round(pictureWidth * ratio))),
      })
      pictures.set(id, assetId)
    } else if (words && node.result === undefined) {
      const kept = shorten(words, maximumCanvasNodeText)
      const lines = Math.min(12, Math.ceil([...kept].length / 18) + kept.split('\n').length - 1)
      converted.push({ id, kind: 'text', title: '文字', ...place(node), width: textWidth, height: 40 + lines * 22, text: kept })
    } else continue
    ids.set(node.id, id)
  }
  if (converted.length > maximumCanvasNodes) return null

  const groups = new Set(converted.filter(({ kind }) => kind === 'group').map(({ id }) => id))
  const grouped = converted.map((node): CanvasBoardNode => {
    const original = nodes.find(({ id }) => ids.get(id) === node.id)
    const groupId = original?.parentId === undefined ? undefined : ids.get(original.parentId)
    return groupId !== undefined && groups.has(groupId) ? { ...node, groupId } : node
  })
  const seen = new Set<string>()
  const edges: CanvasBoardEdge[] = []
  for (const value of Array.isArray(rawEdges) ? rawEdges : []) {
    if (!isRecord(value) || edges.length >= maximumCanvasEdges) continue
    const from = ids.get(text(value.source))
    const to = ids.get(text(value.target))
    if (!from || !to || from === to || seen.has(`${from}>${to}`)) continue
    seen.add(`${from}>${to}`)
    edges.push({ id: `e${edges.length + 1}`, from, to })
  }
  return { name: classicCanvasName(project.workflow), document: { nodes: grouped, edges }, pictures, skippedNodes: nodes.length - converted.length }
}

/** 图抄过来以后把新编号填上；没抄成的留个空格子，客户看得到那里原来有张图。 */
export function attachClassicPictures(document: CanvasBoardDocument, assets: ReadonlyMap<string, string>): CanvasBoardDocument {
  return {
    edges: document.edges,
    nodes: document.nodes.map((node) => {
      const assetId = assets.get(node.id)
      return assetId === undefined ? node : { ...node, assetId }
    }),
  }
}
