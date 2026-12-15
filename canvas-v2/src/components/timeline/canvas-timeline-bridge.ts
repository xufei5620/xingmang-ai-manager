// 画布节点与底部时间轴之间的纯投影与映射桥（零副作用、零网络、ES2022 兼容）。
// 将 ReactFlow / WorkflowNode 与契约 1 的 PersistedTimelineClip / TimelinePoolItem / Take 列表双向解耦。
import { resolveCanvasAssetDisplayUrl } from '../../asset-display-url'
import { dramaShotBlockedReason } from '../../library/drama-gate'
import type { DramaAssetData } from '../../library/drama-model'
import type { AssetRef, WorkflowNodeData } from '../../model'
import { stableAssetId } from '../../persistence/workflow-schema'
import { currentNodeCandidates } from '../../runtime/current-batch-candidates'
import type {
  PersistedTimelineClip,
  PersistedWorkflowSequence,
  TimelinePoolItem,
  TimelineTakeOption,
} from './timeline-dock-types'

export interface CanvasTimelineNodeLike {
  id: string
  type?: string
  kind?: string
  data: WorkflowNodeData
}

const videoNodeKinds = new Set(['video', 'video-input', 'video-generate'])
const imageNodeKinds = new Set(['image', 'image-input', 'image-generate', 'image-edit', 'drama-shot'])
const dramaAssetKinds = new Map<string, DramaAssetData['assetKind']>([
  ['drama-character', 'character'],
  ['drama-scene', 'scene'],
  ['drama-prop', 'prop'],
])

function resolveNodeKind(node: CanvasTimelineNodeLike): string {
  return node.kind ?? node.type ?? 'unknown'
}

export function isTimelineEligibleNodeKind(kind: string): boolean {
  return videoNodeKinds.has(kind) || imageNodeKinds.has(kind)
}

export function resolveTimelineNodeMediaKind(node: CanvasTimelineNodeLike): 'video' | 'image' | null {
  if (node.data.result?.kind === 'video') return 'video'
  if (node.data.result?.kind === 'image') return 'image'
  const kind = resolveNodeKind(node)
  if (videoNodeKinds.has(kind)) return 'video'
  if (imageNodeKinds.has(kind)) return 'image'
  return null
}

export function resolveTimelineNodeLabel(node: CanvasTimelineNodeLike, fallbackIndex?: number): string {
  const title = typeof node.data.settings?.title === 'string' ? node.data.settings.title.trim() : ''
  if (title) return title.slice(0, 160)
  const prompt = typeof node.data.prompt === 'string' ? node.data.prompt.trim().replace(/\s+/g, ' ') : ''
  if (prompt) return prompt.slice(0, 40)
  const kind = resolveNodeKind(node)
  const prefix = videoNodeKinds.has(kind) ? '视频镜头' : kind === 'drama-shot' ? '分镜镜头' : '画面镜头'
  return fallbackIndex !== undefined ? `${prefix} ${fallbackIndex + 1}` : prefix
}

export function resolveTimelineNodeDurationSeconds(node: CanvasTimelineNodeLike, mediaKind: 'video' | 'image'): number {
  const measured = node.data.result?.durationSeconds
  if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
    return Math.round(measured * 100) / 100
  }
  const declared = typeof node.data.seconds === 'string' ? Number(node.data.seconds) : Number.NaN
  if (Number.isFinite(declared) && declared > 0 && declared <= 600) {
    return Math.round(declared * 100) / 100
  }
  return mediaKind === 'video' ? 5 : 3
}

// Runtime IDs such as document:... cannot be persisted in a workflow.
function persistedTakeId(id: string | undefined, kind: 'image' | 'video', assetId?: string): string | undefined {
  if (id && /^[A-Za-z0-9_-]{1,128}$/.test(id)) return id
  return assetId ? `${kind}-${assetId}` : undefined
}

/** 将画布所有视频/图片/分镜节点投影为时间轴镜头池列表。 */
export function projectNodesToTimelinePool(nodes: readonly CanvasTimelineNodeLike[]): TimelinePoolItem[] {
  const items: TimelinePoolItem[] = []
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]
    const kind = resolveNodeKind(node)
    if (!isTimelineEligibleNodeKind(kind) && node.data.result?.kind !== 'video' && node.data.result?.kind !== 'image') {
      continue
    }
    const mediaKind = resolveTimelineNodeMediaKind(node)
    if (!mediaKind) continue
    const result = node.data.result
    const candidates = currentNodeCandidates(node.id, kind, node.data)
    const assetId = result?.kind === mediaKind ? stableAssetId(result.assetId) ?? undefined : undefined
    const takeId = persistedTakeId(node.data.adoptedCandidateId ?? node.data.selectedCandidateId, mediaKind, assetId)
    const candidateCount = candidates.length
    const latestCreatedAt = candidates.at(-1)?.createdAt
    items.push({
      nodeId: node.id,
      label: resolveTimelineNodeLabel(node, items.length),
      mediaKind,
      ...(assetId ? { assetId } : {}),
      ...(takeId ? { takeId } : {}),
      ...(result?.localUrl ? { thumbnailUrl: resolveCanvasAssetDisplayUrl(result.localUrl) } : {}),
      durationSeconds: resolveTimelineNodeDurationSeconds(node, mediaKind),
      ...(candidateCount > 0 ? { takeCount: candidateCount } : {}),
      ...(latestCreatedAt ? { updatedAt: latestCreatedAt } : {}),
    })
  }
  return items
}

/** 筛选当前画布选中节点中可一键入轨的镜头项。 */
export function collectSelectedTimelinePoolItems(
  nodes: readonly CanvasTimelineNodeLike[],
  selectedNodeIds: readonly string[],
): TimelinePoolItem[] {
  if (selectedNodeIds.length === 0) return []
  const selectedSet = new Set(selectedNodeIds)
  return projectNodesToTimelinePool(nodes.filter((node) => selectedSet.has(node.id)))
}

/** 根据画布节点候选列表为序列片段构建 Take 版本栈，供时间轴原地秒切。 */
export function projectNodeTakesForSequence(
  sequence: PersistedWorkflowSequence | null | undefined,
  nodes: readonly CanvasTimelineNodeLike[],
): Readonly<Record<string, readonly TimelineTakeOption[]>> {
  if (!sequence || sequence.clips.length === 0) return {}
  const nodeById = new Map<string, CanvasTimelineNodeLike>()
  for (const node of nodes) nodeById.set(node.id, node)
  const map: Record<string, TimelineTakeOption[]> = Object.create(null)

  for (const clip of sequence.clips) {
    if (!clip.sourceNodeId) continue
    const node = nodeById.get(clip.sourceNodeId)
    if (!node) continue
    const options: TimelineTakeOption[] = []
    const seen = new Set<string>()
    function offer(asset: AssetRef, id: string | undefined, label: string, createdAt?: string) {
      const assetId = stableAssetId(asset.assetId), mediaKind = asset.kind
      if (!assetId || (mediaKind !== 'video' && mediaKind !== 'image')) return
      const key = `${mediaKind}-${assetId}`
      if (seen.has(key)) return
      seen.add(key)
      let takeId = persistedTakeId(id, mediaKind, assetId) ?? key
      let suffix = 0
      while (options.some((option) => option.takeId === takeId)) takeId = `${key}-${++suffix}`
      options.push({
        takeId, label, assetId, mediaKind,
        localUrl: resolveCanvasAssetDisplayUrl(asset.localUrl),
        ...(asset.durationSeconds && Number.isFinite(asset.durationSeconds) && asset.durationSeconds > 0
          ? { durationSeconds: asset.durationSeconds } : {}),
        ...(createdAt ? { createdAt } : {}),
        active: clip.assetId === assetId && clip.mediaKind === mediaKind,
      })
    }
    for (const candidate of currentNodeCandidates(node.id, resolveNodeKind(node), node.data)) {
      offer(candidate.asset, candidate.candidateId, `镜次 ${options.length + 1}`, candidate.createdAt)
    }
    if (node.data.result) offer(node.data.result, node.data.adoptedCandidateId, '当前结果')
    if (options.length > 0) map[clip.id] = options
  }
  return map
}

/** 将单个画布镜头项转换为符合契约 1 的 PersistedTimelineClip。 */
export function buildTimelineClipFromPoolItem(
  item: TimelinePoolItem,
  startSeconds: number,
  clipId: string,
  node?: CanvasTimelineNodeLike,
): PersistedTimelineClip {
  const duration = item.durationSeconds && item.durationSeconds > 0 ? item.durationSeconds : (item.mediaKind === 'video' ? 5 : 3)
  const adoptedTakeId = persistedTakeId(item.takeId ?? node?.data.adoptedCandidateId ?? node?.data.selectedCandidateId, item.mediaKind, item.assetId)
  return {
    id: clipId,
    sourceNodeId: item.nodeId,
    ...(adoptedTakeId ? { takeId: adoptedTakeId } : {}),
    ...(item.assetId ? { assetId: item.assetId } : {}),
    mediaKind: item.mediaKind,
    label: item.label.slice(0, 160),
    startSeconds: Math.max(0, Math.round(startSeconds * 1000) / 1000),
    durationSeconds: duration,
    sourceDurationSeconds: duration,
    trimInSeconds: 0,
    trimOutSeconds: duration,
    linkMode: 'slot-preserving',
    gain: 1,
    muted: false,
    transitionOut: { kind: 'cut', durationSeconds: 0 },
  }
}

/** 扫描画布中已存在的剧集角色/场景/道具资产节点，尊重 drama-gate（G3）未封板拦截。 */
export function collectDramaGateBlockFromNodes(
  nodes: readonly CanvasTimelineNodeLike[],
): { blocked: boolean; reason?: string } {
  const assets: DramaAssetData[] = []
  for (const node of nodes) {
    const assetKind = dramaAssetKinds.get(resolveNodeKind(node))
    if (!assetKind) continue
    const settings = node.data.settings
    const locked = settings?.locked === true || settings?.dramaLocked === true
    const name = typeof settings?.name === 'string' && settings.name.trim()
      ? settings.name.trim()
      : typeof settings?.title === 'string' && settings.title.trim()
        ? settings.title.trim()
        : node.id
    assets.push({
      assetKind,
      elementId: typeof settings?.elementId === 'string' ? settings.elementId : node.id,
      name,
      appearance: typeof settings?.appearance === 'string' ? settings.appearance : '',
      locked,
    })
  }
  if (assets.length === 0) return { blocked: false }
  const reason = dramaShotBlockedReason(assets)
  return reason ? { blocked: true, reason } : { blocked: false }
}
