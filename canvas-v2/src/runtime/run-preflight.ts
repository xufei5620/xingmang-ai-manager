import { builtinNodeRegistry } from '../domain/builtin-node-definitions'
import { dramaParseMaximumRequestCount } from '../library/drama-parse'
import { resolveStoryboardImageRequest } from '../storyboard/storyboard-task'
import { resolveExteriorImageRequest } from '../exterior/exterior-task'
import { resolveInteriorImageRequest } from '../interior/interior-task'
import { resolveCommerceImageRequest } from '../commerce/commerce-task'
import { assertImageReferenceRunConfiguration, commerceSourceAssetId } from '../commerce/image-task-configuration'
import { assertCanvasVideoInputCardinality, inspectCanvasVideoInputs } from '../video-tools/video-inputs'
import { validateTextWebSearchConfiguration } from './text-web-search'
import { validateTextImageInputConfiguration } from './text-image-input'
import { imageMaskConfigurationError } from '../image-tools/image-mask-workflow'
import { parseImageCandidateCount } from './image-candidate-count'
import { parseVideoCandidateCount } from './video-candidate-count'
import { isImageTransformNodeKind, parseImageTransformRecipe, imageTransformKindForNode } from '../image-tools/recipe'
import type { CanvasRunGraph, CanvasRunScope } from '../host'
import { assertHostImageRequest } from './host-image-request'
import { videoRequestParameters, type VideoProtocol } from '../lib/video-request-protocol'
import { canvasGenerationImageInputCardinality, canvasGenerationImageInputError, canvasImageInputCardinality, canvasImageTransformInputErrors } from './image-input-cardinality'
import { assertCanvasTileInput, canvasRunDependencyEdges } from './tile-run-input'
import { knownNonImageModel } from '../models'
import { canvasNodeMediaKind, resolveCanvasNodeModelAvailability, type CanvasNodeModelAvailability, type CanvasNodeSourceCatalog } from '../library/node-model-availability'
import type { CanvasCapabilityProfile } from '../host-capabilities'
import { canvasRunNodeUnsupportedReason, canvasRunUpstreamUnsupportedReason } from './host-run-compatibility'
export { canvasCollageCapacityError } from './image-input-cardinality'

const imageRunNodeKinds = new Set(['image', 'image-generate', 'image-edit'])
const videoRunNodeKinds = new Set(['video', 'video-generate'])
const textRunNodeKinds = new Set(['text-generate', 'drama-parse'])
const paidRunNodeKinds = new Set([...imageRunNodeKinds, ...videoRunNodeKinds, ...textRunNodeKinds])
const assetInputKinds = new Set(['image-input', 'video-input', 'audio-input'])

/**
 * 剧本解析最多付几次钱。桌面宿主在模型答了、但答出来的表格读不懂时会自动再问一次
 * （桌面 electron/canvas-node-executors.ts），一次解析最多两个文字请求；网页宿主只问一次。
 * 确认框给的是上限，按两个宿主里多的那个算。
 */
export { dramaParseMaximumRequestCount }

/** 运行前检查里，上次的结果还在、之后没改过的付费节点那一行。 */
export const keptResultReason = '已有上次结果且未修改，通常沿用上次结果，不会产生扣费；如与上次不一致将重新生成（会产生扣费）'

export type CanvasPreflightSeverity = 'info' | 'warning' | 'blocking'
export type CanvasPreflightAction = 'execute' | 'cached' | 'skip' | 'blocked'
export type CanvasPreflightReasonCode = 'disabled' | 'upstream-skip' | 'missing-group' | 'unavailable-source' | 'unavailable-model' | 'missing-asset' | 'drama-gate' | 'invalid-parameters' | 'unsupported-host'

export interface CanvasRunPreflightInput {
  graph: CanvasRunGraph
  scope: CanvasRunScope
  cachedNodeIds?: readonly string[]
  imageGroup?: string
  videoGroup?: string
  videoProtocol?: VideoProtocol
  textGroup?: string
  imageModels: readonly string[]
  videoModels: readonly string[]
  textModels?: readonly string[]
  sourceCatalog?: CanvasNodeSourceCatalog
  nodeBlockReasons?: Readonly<Record<string, string>>
  imageAssetDimensions?: Readonly<Record<string, { width: number; height: number }>>
  /** The host's profile. Omitted, nothing is blocked for the host's sake (pure callers and tests). */
  capabilities?: CanvasCapabilityProfile
}

export interface CanvasRunPreflightItem {
  nodeId: string
  kind: string
  action: CanvasPreflightAction
  paid: boolean
  webSearch?: true
  /** Maximum independent requests if the server cache misses. */
  requestCount: number
  /**
   * A paid node that still shows its last result and whose inputs were not
   * edited since. The host usually reuses that result, but only the host can
   * prove its fingerprint, so requestCount still carries the full upper bound.
   */
  keptResult?: true
  group?: string
  model?: string
  reason?: string
  reasonCode?: CanvasPreflightReasonCode
}

export interface CanvasRunPreflight {
  scope: CanvasRunScope
  selectedNodeIds: string[]
  items: CanvasRunPreflightItem[]
  groups: string[]
  models: string[]
  requestCount: number
  cacheHitCount: number
  skippedCount: number
  blockedCount: number
  paidRequestCount: number
  /** How much of paidRequestCount comes from keptResult nodes. Omitted means none. */
  keptResultRequestCount?: number
  imageRequestCount: number
  videoRequestCount: number
  textRequestCount: number
  webSearchRequestCount: number
  risk: CanvasPreflightSeverity
  warnings: string[]
  canStart: boolean
}

/**
 * 确认框里「最多产生 N 次付费生成」那段话，报价夹在 beforeQuote 和 afterQuote 中间。
 * 要扣费的全是上次的结果还在、没改过的节点时，先说通常不扣，上限放到「万一」后面；
 * 只有一部分是这种节点时照旧先写上限，再说其中几次通常不扣。上限一次都不减，理由见 keptResult。
 */
export function canvasRunPaidNotice(preflight: Pick<CanvasRunPreflight, 'paidRequestCount' | 'keptResultRequestCount' | 'scope'>): { beforeQuote: string; afterQuote: string } {
  const paid = preflight.paidRequestCount
  const kept = Math.min(preflight.keptResultRequestCount ?? 0, paid)
  const toNode = preflight.scope.kind === 'to-node'
  if (kept > 0 && kept === paid) return { beforeQuote: `需付费的节点均已有结果且未修改，本次通常沿用上次结果，不会产生扣费；如需重新生成，最多产生 ${paid} 次付费生成`, afterQuote: '。' }
  if (kept > 0) return { beforeQuote: `本次最多产生 ${paid} 次付费生成`, afterQuote: `。其中 ${kept} 次对应的节点已有结果且未修改，通常沿用上次结果，不会产生扣费${toNode ? '；选中的节点将重新生成' : ''}。` }
  return { beforeQuote: `本次最多产生 ${paid} 次付费生成`, afterQuote: `。${toNode ? '选中的节点将重新生成；之前的节点输入未变时沿用上次结果。' : '输入与上次相同的节点将沿用上次结果，不会产生扣费。'}` }
}

export function selectCanvasRunNodeIds(graph: CanvasRunGraph, scope: CanvasRunScope): Set<string> {
  const nodeIds = new Set(graph.nodes.map((node) => node.id))
  if (scope.kind === 'all') return nodeIds
  const roots = scope.kind === 'to-node' || scope.kind === 'from-node' ? [scope.nodeId] : scope.nodeIds
  if (roots.length === 0) throw new Error('运行范围不能为空')
  const incoming = new Map<string, string[]>()
  const outgoing = new Map<string, string[]>()
  for (const edge of canvasRunDependencyEdges(graph, new Set())) {
    incoming.set(edge.target, [...(incoming.get(edge.target) ?? []), edge.source])
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge.target])
  }
  for (const root of new Set(roots)) {
    if (!nodeIds.has(root)) throw new Error(`运行范围包含不存在的节点：${root}`)
  }
  const selected = new Set<string>()
  const queue = [...new Set(roots)]
  if (scope.kind === 'from-node') {
    while (queue.length > 0) {
      const current = queue.pop() as string
      if (selected.has(current)) continue
      selected.add(current)
      for (const target of outgoing.get(current) ?? []) queue.push(target)
    }
    const dependencies = [...selected]
    while (dependencies.length > 0) {
      const current = dependencies.pop() as string
      for (const source of incoming.get(current) ?? []) {
        if (selected.has(source)) continue
        selected.add(source)
        dependencies.push(source)
      }
    }
    return selected
  }
  while (queue.length > 0) {
    const current = queue.pop() as string
    if (selected.has(current)) continue
    selected.add(current)
    for (const source of incoming.get(current) ?? []) queue.push(source)
  }
  return selected
}

export function selectCanvasRunNodeIdsForPreflight(graph: CanvasRunGraph, scope: CanvasRunScope): Set<string> {
  return selectCanvasRunNodeIds(graph, scope)
}

export function sameCanvasRunGraphSnapshot(left: CanvasRunGraph, right: CanvasRunGraph): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function scopeLabel(scope: CanvasRunScope): string {
  if (scope.kind === 'all') return '全部节点'
  if (scope.kind === 'dirty') return `已修改的 ${scope.nodeIds.length} 个节点及其前面所需的节点`
  if (scope.kind === 'selection') return `选中的 ${scope.nodeIds.length} 个节点及其前面所需的节点`
  if (scope.kind === 'from-node') return '从选中节点向后运行'
  return '运行到选中节点'
}

function nodeGroup(node: CanvasRunGraph['nodes'][number], input: CanvasRunPreflightInput): string | undefined {
  if (imageRunNodeKinds.has(node.kind)) return node.data.group ?? input.imageGroup
  if (videoRunNodeKinds.has(node.kind)) return node.data.group ?? input.videoGroup
  if (textRunNodeKinds.has(node.kind)) return node.data.group ?? input.textGroup
  return node.data.group
}

function nodeModels(node: CanvasRunGraph['nodes'][number], input: CanvasRunPreflightInput): CanvasNodeModelAvailability {
  const defaults = { connected: true, imageModels: input.imageModels, videoModels: input.videoModels, textModels: input.textModels ?? [], videoProtocol: input.videoProtocol, sourceCatalog: input.sourceCatalog }
  const kind = canvasNodeMediaKind(node.kind), group = nodeGroup(node, input)
  const defaultGroup = kind === 'image' ? input.imageGroup : kind === 'video' ? input.videoGroup : input.textGroup
  // Old callers have no per-source catalogs. App always supplies one; its run
  // graph has already resolved inherited groups, so compare their actual IDs.
  return input.sourceCatalog !== undefined && group !== undefined && (Object.hasOwn(input.sourceCatalog, group) || group !== defaultGroup)
    ? resolveCanvasNodeModelAvailability(node.kind, { group }, defaults) : defaults
}

function modelAvailable(node: CanvasRunGraph['nodes'][number], input: CanvasNodeModelAvailability): boolean {
  if (imageRunNodeKinds.has(node.kind)) return !knownNonImageModel(node.data.model.trim()) && input.imageModels.includes(node.data.model)
  if (videoRunNodeKinds.has(node.kind)) return input.videoModels.includes(node.data.model)
  if (textRunNodeKinds.has(node.kind)) return input.textModels.includes(node.data.model)
  return true
}

export function buildCanvasRunPreflight(input: CanvasRunPreflightInput): CanvasRunPreflight {
  const selected = selectCanvasRunNodeIds(input.graph, input.scope)
  const cached = new Set(input.cachedNodeIds ?? [])
  const items: CanvasRunPreflightItem[] = []
  const warnings: string[] = []
  const nodesById = new Map(input.graph.nodes.map((node) => [node.id, node]))
  const incoming = new Map<string, string[]>()
  for (const edge of input.graph.edges) {
    if (!nodesById.has(edge.source) || !nodesById.has(edge.target)) throw new Error(`连线引用了不存在的节点：${edge.id}`)
  }
  for (const edge of canvasRunDependencyEdges(input.graph, new Set())) {
    incoming.set(edge.target, [...(incoming.get(edge.target) ?? []), edge.source])
  }
  const planned = new Map<string, CanvasRunPreflightItem>()
  const visiting = new Set<string>()
  function hostUnsupportedReason(node: CanvasRunGraph['nodes'][number], profile: CanvasCapabilityProfile): string | undefined {
    return canvasRunNodeUnsupportedReason(node, profile)
      ?? canvasRunUpstreamUnsupportedReason((incoming.get(node.id) ?? []).map((sourceId) => nodesById.get(sourceId)!), profile)
  }

  function planNode(nodeId: string): CanvasRunPreflightItem {
    const existing = planned.get(nodeId)
    if (existing) return existing
    if (visiting.has(nodeId)) throw new Error('工作流中存在循环连接，请先断开成环的连线')
    const node = nodesById.get(nodeId)
    if (!node) throw new Error(`运行范围包含不存在的节点：${nodeId}`)
    visiting.add(nodeId)
    const paid = paidRunNodeKinds.has(node.kind)
    const group = nodeGroup(node, input)
    const availability = nodeModels(node, input)
    // An existing canvas result does not prove the server fingerprint matches
    // the current input chain. Always disclose the paid-request upper bound.
    let action: CanvasPreflightAction = !paid && !isImageTransformNodeKind(node.kind) && cached.has(node.id) ? 'cached' : 'execute'
    let reason: string | undefined = paid ? input.scope.kind === 'to-node' && input.scope.nodeId === node.id
      ? '此节点将重新生成，会产生扣费'
      : '输入与上次相同时沿用上次结果，否则重新生成（会产生扣费）' : undefined
    let reasonCode: CanvasRunPreflightItem['reasonCode']
    if (node.disabled) {
      action = 'skip'
      reason = '节点已禁用'
      reasonCode = 'disabled'
    } else if ((incoming.get(node.id) ?? [])
      .filter((sourceId) => selected.has(sourceId))
      .some((sourceId) => planNode(sourceId).action === 'skip')) {
      action = 'skip'
      reason = '前面连接的节点已跳过，此节点随之跳过'
      reasonCode = 'upstream-skip'
    } else if (input.capabilities && hostUnsupportedReason(node, input.capabilities)) {
      action = 'blocked'
      reason = hostUnsupportedReason(node, input.capabilities)
      reasonCode = 'unsupported-host'
    } else if (paid && !group) {
      action = 'blocked'
      reason = textRunNodeKinds.has(node.kind) ? '缺少文字分组' : node.kind.startsWith('video') ? '缺少视频分组' : '缺少生图分组'
      reasonCode = 'missing-group'
    } else if (paid && availability.sourceError) {
      action = 'blocked'
      reason = availability.sourceError
      reasonCode = 'unavailable-source'
    } else if (paid && !modelAvailable(node, availability)) {
      action = 'blocked'
      reason = imageRunNodeKinds.has(node.kind) && knownNonImageModel(node.data.model.trim())
        ? `模型「${node.data.model}」是已知文字或视频模型，不能用于图像生成；请选择图像模型`
        : `模型「${node.data.model || '未设置'}」不属于当前分组`
      reasonCode = 'unavailable-model'
    } else if (assetInputKinds.has(node.kind) && !node.data.adoptedAssetId) {
      action = 'blocked'
      reason = '缺少已保存的本地素材'
      reasonCode = 'missing-asset'
    } else if (input.nodeBlockReasons?.[node.id]) {
      action = 'blocked'
      reason = input.nodeBlockReasons[node.id]
      reasonCode = 'drama-gate'
    }
    let imageCandidateCount = 1
    let videoCandidateCount = 1
    try { videoCandidateCount = parseVideoCandidateCount(node.data.videoCandidateCount, node.kind) ?? 1 }
    catch (error) {
      action = 'blocked'
      reason = error instanceof Error ? error.message : '视频生成数量不正确'
      reasonCode = 'invalid-parameters'
    }
    try { imageCandidateCount = parseImageCandidateCount(node.data.imageCandidateCount, node.kind) ?? 1 }
    catch (error) {
      action = 'blocked'
      reason = error instanceof Error ? error.message : '图像生成数量不正确'
      reasonCode = 'invalid-parameters'
    }
    if (action !== 'blocked' && action !== 'skip' && paid && !node.data.commerceTask && !node.data.interiorTask && !node.data.exteriorTask && !node.data.storyboardTask
      && !node.data.prompt.trim() && !input.graph.edges.some((edge) => edge.target === node.id && edge.targetHandle === 'in:text')) {
      action = 'blocked'
      reason = '生成节点缺少提示词，请填写提示词或连接文字节点'
      reasonCode = 'invalid-parameters'
    }
    if (action !== 'blocked' && action !== 'skip' && imageRunNodeKinds.has(node.kind)) {
      try {
        assertImageReferenceRunConfiguration(node, input.graph.edges, nodesById)
        const sourceId = commerceSourceAssetId(node, input.graph.edges, nodesById)
        const parameters = node.data.storyboardTask ? resolveStoryboardImageRequest(node.data.storyboardTask, { ...node.data, prompt: node.data.prompt }) : node.data.exteriorTask ? resolveExteriorImageRequest(node.data.exteriorTask, { ...node.data, prompt: node.data.prompt }) : node.data.interiorTask ? resolveInteriorImageRequest(node.data.interiorTask, { ...node.data, prompt: node.data.prompt }) : node.data.commerceTask ? resolveCommerceImageRequest(node.data.commerceTask, { ...node.data, prompt: node.data.prompt }, sourceId ? input.imageAssetDimensions?.[sourceId] : undefined) : { ...node.data, prompt: node.data.prompt.trim() || '预检提示词' }
        assertHostImageRequest(parameters, input.capabilities)
        const sources = input.graph.edges.filter((edge) => edge.target === node.id && ['in:images', 'in:image'].includes(edge.targetHandle))
        const inputError = canvasGenerationImageInputError(node.kind, node.data.imageReferenceOrder ? { connections: sources.length, minimum: node.data.imageReferenceOrder.slots.length, exact: true, hasBatch: false } : canvasGenerationImageInputCardinality(sources, nodesById, input.graph.edges))
        if (inputError) throw new Error(inputError)
      }
      catch (error) {
        action = 'blocked'
        reason = error instanceof Error ? error.message : '图像生成参数不正确'
        reasonCode = 'invalid-parameters'
      }
    }
    if (action !== 'blocked' && action !== 'skip' && node.data.imageReferenceOrder) {
      try { assertImageReferenceRunConfiguration(node, input.graph.edges, nodesById) }
      catch (error) { action = 'blocked'; reason = error instanceof Error ? error.message : '参考图片角色无法核对'; reasonCode = 'invalid-parameters' }
    }
    if (action !== 'blocked' && action !== 'skip' && node.data.imageEditMask !== undefined) {
      const sources = input.graph.edges.filter((edge) => edge.target === node.id && ['in:images', 'in:image'].includes(edge.targetHandle))
      const error = imageMaskConfigurationError(node.data.imageEditMask, node.kind, node.data.model, sources.map((edge) => ({ assetId: nodesById.get(edge.source)?.data.adoptedAssetId, batch: edge.sourceHandle !== 'out:image' })), true)
      if (error) { action = 'blocked'; reason = error; reasonCode = 'invalid-parameters' }
    }
    if (action !== 'blocked' && action !== 'skip' && videoRunNodeKinds.has(node.kind)) {
      const sources = input.graph.edges.filter((edge) => edge.target === node.id)
      try {
        const count = inspectCanvasVideoInputs(node, sources, nodesById)
        assertCanvasVideoInputCardinality(count)
        if (availability.videoProtocol && node.data.videoProtocol && node.data.videoProtocol !== availability.videoProtocol) throw new Error('此节点的视频生成方式与当前来源不一致，请重新检查')
        videoRequestParameters({ ...node.data, videoProtocol: availability.videoProtocol ?? node.data.videoProtocol, ...count, prompt: node.data.prompt.trim() || '预检提示词' })
      }
      catch (error) {
        action = 'blocked'
        reason = error instanceof Error ? error.message : '视频生成参数不正确'
        reasonCode = 'invalid-parameters'
      }
    }
    if (action !== 'blocked' && action !== 'skip' && (textRunNodeKinds.has(node.kind) || node.data.textWebSearch !== undefined)) {
      try { validateTextWebSearchConfiguration(node.kind, node.data.model, node.data.textWebSearch) }
      catch (error) { action = 'blocked'; reason = error instanceof Error ? error.message : '联网搜索参数不正确'; reasonCode = 'invalid-parameters' }
    }
    if (action !== 'blocked' && action !== 'skip' && node.kind === 'text-generate') {
      try {
        const sources = input.graph.edges.filter((edge) => edge.target === node.id && edge.targetHandle === 'in:images')
        validateTextImageInputConfiguration(node.data.model, node.data.imageReferenceOrder?.slots.length ?? canvasImageInputCardinality(sources, nodesById, input.graph.edges).minimum)
      } catch (error) { action = 'blocked'; reason = error instanceof Error ? error.message : '视觉图片输入不正确'; reasonCode = 'invalid-parameters' }
    }
    if (action !== 'blocked' && action !== 'skip' && node.kind === 'frame-extract') {
      const time = node.data.frameTimestampSeconds ?? 0
      if (!Number.isFinite(time) || time < 0 || time > 86_400 || !input.graph.edges.some((edge) => edge.target === node.id && edge.targetHandle === 'in:video')) {
        action = 'blocked'
        reason = '请连接一个视频来源，并填写 0 到 86400 秒之间的抽帧时间点'
        reasonCode = 'invalid-parameters'
      }
    }
    if (action !== 'blocked' && action !== 'skip' && isImageTransformNodeKind(node.kind)) {
      try {
        const recipe = parseImageTransformRecipe(node.data.imageTransform)
        if (recipe.kind !== imageTransformKindForNode(node.kind)) throw new Error('图片处理参数与节点类型不匹配')
        if (node.kind === 'image-tile') assertCanvasTileInput(node, input.graph.edges, nodesById)
        const sources = input.graph.edges.filter((edge) => edge.target === node.id && ['out:image', 'out:images'].includes(edge.sourceHandle))
        const [inputError] = canvasImageTransformInputErrors(recipe, canvasImageInputCardinality(sources, nodesById, input.graph.edges))
        if (inputError) throw new Error(inputError)
      } catch (error) {
        action = 'blocked'
        reason = error instanceof Error ? error.message : '图片处理参数不正确'
        reasonCode = 'invalid-parameters'
      }
    }
    // 跑完什么都不动再运行，确认框照旧按上限写「最多扣费生成 N 次」，看着像要再扣一遍（桌面 0.2.25 总单第 57 项）。
    // 上限不减：画布上的结果证明不了宿主那边的指纹还对得上（换了默认来源、缓存被挤掉都会重新生成），
    // 桌面证明不了时照样重新生成，靠的就是确认框已经把上限告诉了客户。这里只把「通常不扣」的那部分标出来。
    const keptResult = paid && action === 'execute' && cached.has(node.id)
      && !(input.scope.kind === 'to-node' && input.scope.nodeId === node.id)
    const item: CanvasRunPreflightItem = {
      nodeId: node.id,
      kind: node.kind,
      action,
      paid,
      ...(node.data.textWebSearch === true ? { webSearch: true as const } : {}),
      requestCount: action === 'execute' ? imageRunNodeKinds.has(node.kind) ? imageCandidateCount : videoRunNodeKinds.has(node.kind) ? videoCandidateCount : node.kind === 'drama-parse' ? dramaParseMaximumRequestCount : 1 : 0,
      ...(keptResult ? { keptResult: true as const } : {}),
      ...(group ? { group } : {}),
      ...(node.data.model ? { model: node.data.model } : {}),
      ...(keptResult ? { reason: keptResultReason } : reason ? { reason } : {}),
      ...(reasonCode ? { reasonCode } : {}),
    }
    visiting.delete(nodeId)
    planned.set(nodeId, item)
    return item
  }

  for (const node of input.graph.nodes) {
    if (!selected.has(node.id)) continue
    const item = planNode(node.id)
    items.push(item)
    // 横幅里写节点种类（「图像节点」），不写内部编号；认不出种类才退回编号。
    if (item.action === 'blocked') warnings.push(`${builtinNodeRegistry.resolve(node.kind)?.title ?? node.id}：${item.reason}`)
  }
  const requestCount = items.reduce((total, item) => total + item.requestCount, 0)
  const cacheHitCount = items.filter((item) => item.action === 'cached').length
  const skippedCount = items.filter((item) => item.action === 'skip').length
  const blockedCount = items.filter((item) => item.action === 'blocked').length
  const paidRequestCount = items.filter((item) => item.paid).reduce((total, item) => total + item.requestCount, 0)
  const keptResultRequestCount = items.filter((item) => item.keptResult).reduce((total, item) => total + item.requestCount, 0)
  const imageRequestCount = items.filter((item) => imageRunNodeKinds.has(item.kind)).reduce((total, item) => total + item.requestCount, 0)
  const videoRequestCount = items.filter((item) => videoRunNodeKinds.has(item.kind)).reduce((total, item) => total + item.requestCount, 0)
  const textRequestCount = items.filter((item) => item.action === 'execute' && textRunNodeKinds.has(item.kind)).reduce((total, item) => total + item.requestCount, 0)
  const webSearchRequestCount = items.filter((item) => item.action === 'execute' && item.webSearch).length
  if (webSearchRequestCount > 0) {
    const scope = input.scope
    const repeatsTargetSearch = scope.kind === 'to-node' && items.some((item) => item.nodeId === scope.nodeId && item.action === 'execute' && item.webSearch)
    warnings.push(`其中 ${webSearchRequestCount} 个文字节点需联网搜索，每个节点最多搜索一次，可能另行收取搜索费用，价格以所选来源为准。${repeatsTargetSearch ? '选中的节点将重新搜索；之前的节点输入未变时沿用上次的搜索结果' : '输入未变的节点沿用上次的搜索结果'}，不会重新联网`)
  }
  if (paidRequestCount > 0) warnings.push(`本次最多产生 ${paidRequestCount} 次付费生成；已发出但未返回结果的请求不会自动重发`)
  if (cacheHitCount > 0) warnings.push(`${cacheHitCount} 个节点沿用上次结果`)
  return {
    scope: structuredClone(input.scope),
    selectedNodeIds: input.graph.nodes.filter((node) => selected.has(node.id)).map((node) => node.id),
    items,
    groups: [...new Set(items.map((item) => item.group).filter((group): group is string => Boolean(group)))],
    models: [...new Set(items.map((item) => item.model).filter((model): model is string => Boolean(model)))],
    requestCount,
    cacheHitCount,
    skippedCount,
    blockedCount,
    paidRequestCount,
    ...(keptResultRequestCount > 0 ? { keptResultRequestCount } : {}),
    imageRequestCount,
    videoRequestCount,
    textRequestCount,
    webSearchRequestCount,
    risk: blockedCount > 0 ? 'blocking' : paidRequestCount > 0 ? 'warning' : 'info',
    warnings: [scopeLabel(input.scope), ...warnings],
    canStart: selected.size > 0 && blockedCount === 0,
  }
}

export function canvasMediaConfigurationErrors(
  graph: CanvasRunGraph,
  scope: CanvasRunScope,
  configuration: Omit<CanvasRunPreflightInput, 'graph' | 'scope' | 'cachedNodeIds'>,
): string[] {
  const preflight = buildCanvasRunPreflight({ graph, scope, ...configuration })
  const errors: string[] = []
  const missingImageGroup = preflight.items.some((item) => imageRunNodeKinds.has(item.kind) && item.reasonCode === 'missing-group')
  const missingVideoGroup = preflight.items.some((item) => videoRunNodeKinds.has(item.kind) && item.reasonCode === 'missing-group')
  const missingTextGroup = preflight.items.some((item) => textRunNodeKinds.has(item.kind) && item.reasonCode === 'missing-group')
  if (missingImageGroup) errors.push('请选择生图分组')
  if (missingVideoGroup) errors.push('请选择视频分组')
  if (missingTextGroup) errors.push('请选择文字分组')
  const unavailableTextModels = [...new Set(preflight.items.filter((item) => textRunNodeKinds.has(item.kind) && item.reasonCode === 'unavailable-model').map((item) => item.model).filter((model): model is string => Boolean(model)))]
  if (configuration.textGroup && unavailableTextModels.length > 0) errors.push(`文字分组「${configuration.textGroup}」不提供模型：${unavailableTextModels.join('、')}`)
  const unavailableImageModels = [...new Set(preflight.items
    .filter((item) => imageRunNodeKinds.has(item.kind) && item.reasonCode === 'unavailable-model')
    .map((item) => item.model)
    .filter((model): model is string => Boolean(model)))]
  const unavailableVideoModels = [...new Set(preflight.items
    .filter((item) => videoRunNodeKinds.has(item.kind) && item.reasonCode === 'unavailable-model')
    .map((item) => item.model)
    .filter((model): model is string => Boolean(model)))]
  if (configuration.imageGroup && unavailableImageModels.length > 0) {
    errors.push(`生图分组「${configuration.imageGroup}」不提供模型：${unavailableImageModels.join('、')}`)
  }
  if (configuration.videoGroup && unavailableVideoModels.length > 0) {
    errors.push(`视频分组「${configuration.videoGroup}」不提供模型：${unavailableVideoModels.join('、')}`)
  }
  return errors
}
