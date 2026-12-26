import type { CanvasImageReferenceOrder } from '../canvas-run-contract'
import { parseCanvasImageReferenceOrder } from '../canvas-reference-order'
import type { PackageSite } from '../package-site'
import {
  aspectRatioPattern, catalogVersionPattern, isPackageSiteList, logicalCapabilityIdPattern, supportsAppVersion,
} from './model-capabilities'
import { countCharacters, hasExactKeys, isAbsentOr, isArrayOf, isBoundedText, isIntegerBetween, isOneOf, isUnique, matches } from './shape'

// 05 第 5 节。模板只有「填什么」和「摆成什么样」两段数据，没有表达式、没有条件、没有网址。这里写死的上限
// 签了名的文件也改不了。

const slotIdPattern = /^[a-z][a-z0-9_]{0,31}$/
const nodeIdPattern = /^[a-zA-Z0-9_-]{1,48}$/
const placeholderPattern = /^\{\{slot\.([a-z][a-z0-9_]{0,31})\}\}$/
const safeTextPattern = /^(?:[^{}]|\{\{slot\.[a-z][a-z0-9_]{0,31}\}\})*$/
const templateIdPattern = /^xm\.tpl\.[a-z0-9._-]{2,56}$/
const maximumText = 2_000
const maximumReferences = 4

const categories = ['ecommerce', 'poster', 'video', 'retouch', 'portrait', 'general'] as const
const referenceRoles = ['source', 'reference'] as const
const edgeRoles = ['source', 'reference', 'prompt', 'output'] as const
const resolutions = ['1K', '2K', '4K'] as const
const outputFormats = ['png', 'jpg', 'webp'] as const

type ReferenceRole = typeof referenceRoles[number]

interface SlotBase {
  id: string
  label: string
  required: boolean
}

export interface ImageTemplateSlot extends SlotBase { type: 'image'; referenceRole: ReferenceRole; maxCount: number }
export interface TextTemplateSlot extends SlotBase { type: 'text'; placeholder?: string; default?: string; maxLength: number }
export interface SelectTemplateSlot extends SlotBase { type: 'select'; default?: string; options: { value: string; label: string }[] }
export interface RatioTemplateSlot extends SlotBase { type: 'ratio'; default?: string; allowedRatios: string[] }
export type TemplateSlot = ImageTemplateSlot | TextTemplateSlot | SelectTemplateSlot | RatioTemplateSlot

interface NodeBase {
  id: string
  position: { x: number; y: number }
}

export type TemplateNode =
  | NodeBase & { kind: 'image-input'; params: { assetRef: string; referenceRole: ReferenceRole } }
  | NodeBase & { kind: 'text-prompt'; params: { text: string; label?: string } }
  | NodeBase & {
    kind: 'image-generate'
    params: { logicalCapabilityId: string; prompt: string; negativePrompt?: string; aspectRatio?: string; resolution?: string; style?: string; count?: number }
  }
  | NodeBase & { kind: 'image-upscale-local'; params: { scale: 2 | 4 } }
  | NodeBase & { kind: 'output'; params: { label: string; format?: typeof outputFormats[number] } }

export interface TemplateEdge {
  id: string
  source: string
  target: string
  role: typeof edgeRoles[number]
  outputIndex: number
}

export interface CanvasTemplateEntry {
  meta: {
    id: string
    title: string
    category: typeof categories[number]
    description: string
    logicalCapabilityId: string
    sites: PackageSite[]
    minAppVersion: string
    preview: { src: string }
    tags?: string[]
  }
  slots: TemplateSlot[]
  graph: { maxConcurrency: number; nodes: TemplateNode[]; edges: TemplateEdge[] }
}

export interface CanvasTemplateCatalog {
  catalogVersion: string
  templates: CanvasTemplateEntry[]
  /** 签名没问题、但这一版客户端不能用的条数，只写进日志。 */
  skipped: number
}

function isNodeId(value: unknown): value is string {
  return matches(value, nodeIdPattern)
}

function isSafeText(value: unknown): value is string {
  return isBoundedText(value, 0, maximumText) && safeTextPattern.test(value)
}

function isPlaceholder(value: unknown): boolean {
  return matches(value, placeholderPattern, 41)
}

function isRatio(value: unknown): value is string {
  return matches(value, aspectRatioPattern)
}

function isOption(value: unknown): value is { value: string; label: string } {
  return hasExactKeys(value, ['value', 'label']) && isBoundedText(value.value, 1, 64) && isBoundedText(value.label, 1, 48)
}

/**
 * 单个空位合不合规，连默认值一起核对。默认值不对的整个模板不要：替客户截短、换成别的，出来的图就不是
 * 做模板的人想要的，客户也不知道为什么。
 */
function isSlot(value: unknown): value is TemplateSlot {
  const base = ['id', 'type', 'label', 'required'] as const
  function isBase(slot: Record<'id' | 'label' | 'required', unknown>): boolean {
    return matches(slot.id, slotIdPattern) && isBoundedText(slot.label, 1, 32) && typeof slot.required === 'boolean'
  }
  if (typeof value !== 'object' || value === null || !('type' in value)) return false
  switch (value.type) {
    case 'image':
      return hasExactKeys(value, [...base, 'referenceRole', 'maxCount']) && isBase(value)
        && isOneOf(value.referenceRole, referenceRoles) && isIntegerBetween(value.maxCount, 1, maximumReferences)
    case 'text': {
      if (!hasExactKeys(value, [...base, 'maxLength'], ['placeholder', 'default']) || !isBase(value)) return false
      const { maxLength } = value
      return isIntegerBetween(maxLength, 1, maximumText)
        && isAbsentOr(value.placeholder, (item) => isBoundedText(item, 0, 80))
        && isAbsentOr(value.default, (item) => isBoundedText(item, 0, maximumText) && countCharacters(item) <= maxLength)
    }
    case 'select': {
      if (!hasExactKeys(value, [...base, 'options'], ['default']) || !isBase(value)) return false
      const { options } = value
      return isArrayOf(options, 2, 24, isOption) && isUnique(options.map((option) => option.value))
        && isAbsentOr(value.default, (item) => options.some((option) => option.value === item))
    }
    case 'ratio': {
      if (!hasExactKeys(value, [...base, 'allowedRatios'], ['default']) || !isBase(value)) return false
      const { allowedRatios } = value
      return isArrayOf(allowedRatios, 1, 12, isRatio) && isUnique(allowedRatios)
        && isAbsentOr(value.default, (item) => isRatio(item) && allowedRatios.includes(item))
    }
    default:
      return false
  }
}

function isPosition(value: unknown): boolean {
  return hasExactKeys(value, ['x', 'y']) && [value.x, value.y].every((item) => typeof item === 'number' && Number.isFinite(item) && Math.abs(item) <= 100_000)
}

function isNodeParams(kind: unknown, params: unknown): boolean {
  switch (kind) {
    case 'image-input':
      return hasExactKeys(params, ['assetRef', 'referenceRole']) && isPlaceholder(params.assetRef) && isOneOf(params.referenceRole, referenceRoles)
    case 'text-prompt':
      return hasExactKeys(params, ['text'], ['label']) && isSafeText(params.text) && isAbsentOr(params.label, (item) => isBoundedText(item, 1, 48))
    case 'image-generate':
      return hasExactKeys(params, ['logicalCapabilityId', 'prompt'], ['negativePrompt', 'aspectRatio', 'resolution', 'style', 'count'])
        && matches(params.logicalCapabilityId, logicalCapabilityIdPattern)
        && isSafeText(params.prompt)
        && isAbsentOr(params.negativePrompt, isSafeText)
        && isAbsentOr(params.aspectRatio, (item) => isPlaceholder(item) || isRatio(item))
        && isAbsentOr(params.resolution, (item) => isPlaceholder(item) || (typeof item === 'string' && isOneOf(item, resolutions)))
        && isAbsentOr(params.style, (item) => isPlaceholder(item) || (isBoundedText(item, 1, 64) && !/[{}]/.test(item)))
        && isAbsentOr(params.count, (item) => isIntegerBetween(item, 1, 4))
    case 'image-upscale-local':
      return hasExactKeys(params, ['scale']) && (params.scale === 2 || params.scale === 4)
    case 'output':
      return hasExactKeys(params, ['label'], ['format']) && isBoundedText(params.label, 1, 48)
        && isAbsentOr(params.format, (item) => typeof item === 'string' && isOneOf(item, outputFormats))
    default:
      return false
  }
}

function isNode(value: unknown): value is TemplateNode {
  return hasExactKeys(value, ['id', 'kind', 'position', 'params']) && isNodeId(value.id) && isPosition(value.position)
    && isNodeParams(value.kind, value.params)
}

function isEdge(value: unknown): value is TemplateEdge {
  return hasExactKeys(value, ['id', 'source', 'target', 'role', 'outputIndex'])
    && matches(value.id, /^[a-zA-Z0-9_-]{1,64}$/) && isNodeId(value.source) && isNodeId(value.target)
    && isOneOf(value.role, edgeRoles) && isIntegerBetween(value.outputIndex, 0, 19)
}

function isMeta(value: unknown): value is CanvasTemplateEntry['meta'] {
  return hasExactKeys(value, ['id', 'title', 'category', 'description', 'logicalCapabilityId', 'sites', 'minAppVersion', 'preview'], ['tags'])
    && matches(value.id, templateIdPattern)
    && isBoundedText(value.title, 1, 48)
    && isOneOf(value.category, categories)
    && isBoundedText(value.description, 1, 200)
    && matches(value.logicalCapabilityId, logicalCapabilityIdPattern)
    && isPackageSiteList(value.sites)
    && matches(value.minAppVersion, /^\d+\.\d+\.\d+$/)
    && hasExactKeys(value.preview, ['src'])
    && matches(value.preview.src, /^bundled:\/\/[a-z0-9/_-]+\.(?:png|jpg|jpeg|webp)$/, 160)
    && isAbsentOr(value.tags, (item) => isArrayOf(item, 0, 6, (tag): tag is string => isBoundedText(tag, 0, 20)))
}

/** 一段文字里用到的空位编号。 */
export function listTemplateSlotIds(text: string): string[] {
  return [...text.matchAll(/\{\{slot\.([a-z][a-z0-9_]{0,31})\}\}/g)].map(([, id]) => id)
}

/** 每一处引用都得对着一个类型合适的空位：图片只能进图片，比例只能选比例。 */
function referencesFit(slots: ReadonlyMap<string, TemplateSlot>, nodes: readonly TemplateNode[]): boolean {
  function fits(text: string | undefined, ...types: readonly TemplateSlot['type'][]): boolean {
    return text === undefined || listTemplateSlotIds(text).every((id) => {
      const slot = slots.get(id)
      return slot !== undefined && types.includes(slot.type)
    })
  }
  return nodes.every((node) => {
    switch (node.kind) {
      case 'image-input': {
        const slot = slots.get(listTemplateSlotIds(node.params.assetRef)[0] ?? '')
        return slot?.type === 'image' && slot.referenceRole === node.params.referenceRole
      }
      case 'text-prompt':
        return fits(node.params.text, 'text', 'select', 'ratio')
      case 'image-generate': {
        const { prompt, negativePrompt, aspectRatio, resolution, style } = node.params
        return fits(prompt, 'text', 'select', 'ratio') && fits(negativePrompt, 'text', 'select') && fits(aspectRatio, 'ratio')
          && fits(resolution, 'select') && fits(style, 'select', 'text')
      }
      case 'image-upscale-local':
      case 'output':
        return true
    }
  })
}

/** 连线两头都要有、不连自己、不绕圈；参考图的角色要跟图片格子写的一样，一次生成最多一张原图、四张图。 */
function edgesFit(nodes: readonly TemplateNode[], edges: readonly TemplateEdge[]): boolean {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  if (byId.size !== nodes.length || !isUnique(edges.map(({ id }) => id))) return false
  for (const { source, target, role } of edges) {
    const from = byId.get(source)
    const to = byId.get(target)
    if (!from || !to || from === to) return false
    if ((role === 'source' || role === 'reference') && from.kind === 'image-input' && from.params.referenceRole !== role) return false
  }
  for (const { id, kind } of nodes) {
    if (kind !== 'image-generate') continue
    const pictures = edges.filter((edge) => edge.target === id && (edge.role === 'source' || edge.role === 'reference'))
    const sources = pictures.filter(({ role }) => role === 'source').length
    if (pictures.length > maximumReferences || sources > 1 || (pictures.length > 0 && sources === 0)) return false
  }
  const waiting = new Map(nodes.map(({ id }) => [id, edges.filter(({ target }) => target === id).length]))
  let ready = [...waiting].filter(([, count]) => count === 0).map(([id]) => id)
  let done = 0
  while (ready.length) {
    done += ready.length
    const next: string[] = []
    for (const id of ready) for (const { source, target } of edges) {
      if (source !== id) continue
      const left = (waiting.get(target) ?? 0) - 1
      waiting.set(target, left)
      if (left === 0) next.push(target)
    }
    ready = next
  }
  return done === nodes.length
}

export function isCanvasTemplateEntry(value: unknown): value is CanvasTemplateEntry {
  if (!hasExactKeys(value, ['meta', 'slots', 'graph']) || !isMeta(value.meta)) return false
  const { slots, graph } = value
  if (!isArrayOf(slots, 1, 12, isSlot) || !isUnique(slots.map(({ id }) => id))) return false
  if (!hasExactKeys(graph, ['nodes', 'edges', 'maxConcurrency']) || !isIntegerBetween(graph.maxConcurrency, 1, 4)) return false
  const { nodes, edges } = graph
  return isArrayOf(nodes, 1, 24, isNode) && isArrayOf(edges, 0, 48, isEdge)
    && referencesFit(new Map(slots.map((slot) => [slot.id, slot])), nodes) && edgesFit(nodes, edges)
}

/** 跟 readModelCatalog 一样：大结构不对整份不要，单条不对只跳过那一条。 */
export function readTemplateCatalog(payload: unknown, options: { site: PackageSite; appVersion: string }): CanvasTemplateCatalog | null {
  if (!hasExactKeys(payload, ['catalogVersion', 'templates'])) return null
  const { catalogVersion, templates } = payload
  if (!matches(catalogVersion, catalogVersionPattern) || !Array.isArray(templates) || templates.length > 128) return null
  const usable = new Map<string, CanvasTemplateEntry>()
  let skipped = 0
  for (const entry of templates) {
    if (!isCanvasTemplateEntry(entry) || usable.has(entry.meta.id) || !supportsAppVersion(entry.meta.minAppVersion, options.appVersion)) skipped += 1
    else if (entry.meta.sites.includes(options.site)) usable.set(entry.meta.id, entry)
  }
  return { catalogVersion, templates: [...usable.values()], skipped }
}

/**
 * 发给模型的几张图谁先谁后：原图永远第一张，其余按连线写的先后。没有参考图回 null。
 * 出来的结果再过一遍 canvas-reference-order 自己的检查。
 */
export function buildTemplateReferenceOrder(entry: CanvasTemplateEntry, generateNodeId: string): CanvasImageReferenceOrder | null {
  const pictures = entry.graph.edges.filter(({ target, role }) => target === generateNodeId && (role === 'source' || role === 'reference'))
  if (!pictures.length) return null
  const ordered = [...pictures.filter(({ role }) => role === 'source'), ...pictures.filter(({ role }) => role === 'reference')]
  return parseCanvasImageReferenceOrder({
    version: 1, slots: ordered.map(({ id, outputIndex }, index) => ({ role: index === 0 ? 'source' : 'reference', edgeId: id, outputIndex })),
  })
}
