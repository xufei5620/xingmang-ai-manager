import type { CanvasTemplateCatalog, CanvasTemplateEntry, TemplateSlot } from '../cloud-config/canvas-templates'
import { buildTemplateReferenceOrder } from '../cloud-config/canvas-templates'
import type { CanvasBoardDocument, CanvasBoardEdge, CanvasBoardNode } from '../ui-bridge/core/canvas-contract'

export interface OfficialTemplate {
  readonly templateId: string
  readonly title: string
  readonly description: string
}

export interface CanvasTemplates {
  list(site: 'xm' | 'api'): Promise<readonly OfficialTemplate[]>
  open(site: 'xm' | 'api', templateId: string): Promise<{ readonly title: string; readonly document: CanvasBoardDocument } | null>
}

/** 只把「{{slot.编号}}」换成做模板的人写的默认值；没写默认值的留空，等客户自己填。 */
export function fillTemplateText(text: string, slots: readonly TemplateSlot[]): string {
  return text.replace(/\{\{slot\.([a-z][a-z0-9_]{0,31})\}\}/g, (_match, id: string) => {
    const slot = slots.find((candidate) => candidate.id === id)
    if (!slot || slot.type === 'image' || slot.default === undefined) return ''
    if (slot.type !== 'select') return slot.default
    return slot.options.find(({ value }) => value === slot.default)?.label ?? ''
  }).trim()
}

function readRatio(value: string | undefined, slots: readonly TemplateSlot[]): number {
  const [width, height] = (value === undefined ? '' : fillTemplateText(value, slots)).split(':').map(Number)
  return width > 0 && height > 0 ? height / width : 1
}

/**
 * 模板摆到画布上：图片空位变成空的图片格，描述变成文字格，每次生成变成一个「还没生成」的图片格。
 * 本机放大和「输出」在新画布里是图片上的按钮，不占格子。连线里原图排在参考图前面，界面按连线先后把图发出去。
 */
export function buildTemplateBoard(entry: CanvasTemplateEntry): CanvasBoardDocument {
  const { slots, graph } = entry
  const nodes: CanvasBoardNode[] = []
  const edges: CanvasBoardEdge[] = []
  function connect(from: string, to: string): void {
    if (!edges.some((edge) => edge.from === from && edge.to === to)) edges.push({ id: `e${edges.length + 1}`, from, to })
  }
  const kept = new Set<string>()
  for (const node of graph.nodes) {
    const { id, position: { x, y } } = node
    if (node.kind === 'image-input') {
      const slotId = node.params.assetRef.slice('{{slot.'.length, -'}}'.length)
      nodes.push({ id, kind: 'image', title: slots.find((slot) => slot.id === slotId)?.label ?? '图片', x, y, width: 240, height: 180 })
    } else if (node.kind === 'text-prompt') {
      nodes.push({ id, kind: 'text', title: node.params.label ?? '文字', x, y, width: 260, height: 120, text: fillTemplateText(node.params.text, slots) })
    } else if (node.kind === 'image-generate') {
      const height = Math.round(Math.max(120, Math.min(480, 240 * readRatio(node.params.aspectRatio, slots))))
      nodes.push({ id, kind: 'image', title: '生成的图片', x, y, width: 240, height, state: 'planned' })
      const prompt = fillTemplateText(node.params.prompt, slots)
      // 模板自己也可能有格子叫这个名字。
      let promptId = `${id.slice(0, 40)}-prompt`
      while (graph.nodes.some((other) => other.id === promptId)) promptId += '_'
      nodes.push({ id: promptId, kind: 'text', title: '画面描述', x, y: y + height + 60, width: 260, height: 120, text: prompt })
      connect(promptId, id)
    } else continue
    kept.add(id)
  }
  for (const node of graph.nodes) {
    const order = node.kind === 'image-generate' ? buildTemplateReferenceOrder(entry, node.id) : null
    for (const slot of order?.slots ?? []) {
      const source = 'edgeId' in slot ? graph.edges.find(({ id }) => id === slot.edgeId)?.source : undefined
      if (source !== undefined && kept.has(source)) connect(source, node.id)
    }
  }
  for (const { source, target } of graph.edges) if (kept.has(source) && kept.has(target)) connect(source, target)
  return { nodes, edges }
}

export function createOfficialTemplates(read: (site: 'xm' | 'api') => Promise<CanvasTemplateCatalog>): CanvasTemplates {
  return {
    list: async (site) => (await read(site)).templates.map(({ meta: { id, title, description } }) => ({ templateId: id, title, description })),
    async open(site, templateId) {
      const entry = (await read(site)).templates.find(({ meta }) => meta.id === templateId)
      return entry ? { title: entry.meta.title, document: buildTemplateBoard(entry) } : null
    },
  }
}
