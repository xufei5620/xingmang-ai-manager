import { DEFAULT_MAXIMUM_VIDEO_BYTES } from './ai-video-asset-store'
import { maximumCanvasProjectAssets } from './canvas-project-package'
import { isRecord } from './input-guards'
import { createVaultLibrary, vaultFailureState, vaultLabel, type VaultAsset } from './vault-assets'
import type { VaultContext, VaultEntry } from './vault-context'

export { inspectVaultAssets } from './vault-assets'

interface Reference {
  id: string
  kind?: VaultAsset['kind']
}

function expectedKind(node: unknown): VaultAsset['kind'] | undefined {
  if (typeof node !== 'string') return
  if (/^(?:image(?:-input|-generate|-edit|-grid-split|-crop|-collage|-tile|-layer|-compare|-panorama)?|frame-extract)$/.test(node)) return 'image'
  if (['video', 'video-input', 'video-generate'].includes(node)) return 'video'
  if (node === 'audio-input') return 'audio'
}

/**
 * The package reader only collects images. A local copy must also bring
 * video and audio, including clips, candidates and the exported sequence.
 * Never interpret an arbitrary note, URL or string from settings as a path.
 */
function references(workflow: Record<string, unknown>): Reference[] {
  const refs = new Map<string, Reference>()
  function add(id: unknown, kind?: unknown) {
    if (id === undefined || id === '') return
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(id)) throw new Error('历史画布素材编号无效')
    if (kind !== undefined && kind !== 'image' && kind !== 'video' && kind !== 'audio') throw new Error('历史画布素材类型无效')
    const existing = refs.get(id)
    if (existing?.kind && kind && existing.kind !== kind) throw new Error('历史画布素材类型冲突')
    refs.set(id, { id, kind: kind ?? existing?.kind })
    if (refs.size > maximumCanvasProjectAssets) throw new Error('历史画布素材超过安全上限')
  }
  if (Array.isArray(workflow.nodes)) {
    for (const node of workflow.nodes) {
      if (!isRecord(node) || !isRecord(node.data)) continue
      const result = isRecord(node.data.result) ? node.data.result : undefined
      add(result?.assetId, result?.kind)
      // Galleries may mix media. Only a typed node constrains its candidates.
      const kind = expectedKind(node.kind)
      if (kind) add(result?.assetId, kind)
      if (Array.isArray(node.data.candidateAssetIds)) {
        for (const id of node.data.candidateAssetIds) add(id, kind)
      }
      const settings = node.data.settings
      if (isRecord(settings)) {
        add(settings.adoptedAssetId, kind)
        if (isRecord(settings.imageEditMask)) add(settings.imageEditMask.sourceAssetId, 'image')
      }
    }
  }
  if (Array.isArray(workflow.sequences)) {
    for (const sequence of workflow.sequences) {
      if (!isRecord(sequence)) continue
      if (Array.isArray(sequence.clips)) {
        for (const clip of sequence.clips) if (isRecord(clip)) add(clip.assetId, clip.mediaKind)
      }
      if (Array.isArray(sequence.audioClips)) {
        for (const clip of sequence.audioClips) if (isRecord(clip)) add(clip.assetId, 'audio')
      }
      add(sequence.exportedAssetId, 'video')
    }
  }
  return [...refs.values()]
}

export async function inspectVaultProjects(context: VaultContext): Promise<readonly VaultEntry[]> {
  const library = createVaultLibrary(context)
  const results: VaultEntry[] = []
  let ids: string[]
  try {
    ids = await library.projectIds()
  } catch {
    context.assertCurrent()
    return [{ kind: 'canvas', id: 'index', title: '历史画布', state: 'damaged', preview: '无法读取原画布目录' }]
  }
  for (const id of ids) {
    context.assertCurrent()
    let title = '历史画布'
    try {
      const { workflow, archived, folder, recordedAt } = await library.project(id)
      context.assertCurrent()
      title = vaultLabel(workflow.name, title)
      const refs = references(workflow)
      let remaining = DEFAULT_MAXIMUM_VIDEO_BYTES
      for (const ref of refs) {
        remaining -= await folder.inspect(ref.id, ref.kind)
        context.assertCurrent()
        if (remaining < 0) throw new Error('历史画布素材超过安全上限')
      }
      const nodes = Array.isArray(workflow.nodes) ? workflow.nodes.length : 0
      const preview = (archived ? '已归档 · ' : '') + nodes + ' 个节点 · ' + refs.length + ' 件素材'
      results.push({ kind: 'canvas', id, title, state: 'ready', preview, recordedAt })
    } catch (error) {
      context.assertCurrent()
      const state = vaultFailureState(error)
      results.push({ kind: 'canvas', id, title, state, preview: state === 'missing' ? '原画布或素材缺失' : '无法读取原画布或素材' })
    }
  }
  context.assertCurrent()
  return results
}

export async function readVaultProject(context: VaultContext, id: string): Promise<{
  readonly workflow: Record<string, unknown>
  readonly assets: readonly VaultAsset[]
}> {
  const library = createVaultLibrary(context)
  try {
    const { workflow, folder } = await library.project(id)
    context.assertCurrent()
    const assets: VaultAsset[] = []
    let remaining = DEFAULT_MAXIMUM_VIDEO_BYTES
    for (const ref of references(workflow)) {
      // Check the remaining budget before allocating the next file.
      const asset = await folder.read(ref.id, ref.kind, remaining)
      context.assertCurrent()
      remaining -= asset.bytes.length
      assets.push(asset)
    }
    context.assertCurrent()
    return { workflow, assets }
  } catch {
    context.assertCurrent()
    throw new Error('原画布或素材缺失、损坏或超过安全上限')
  }
}
