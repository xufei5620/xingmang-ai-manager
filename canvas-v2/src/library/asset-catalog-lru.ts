import type { CanvasAssetSummary } from '../host'

export const DEFAULT_ASSET_CATALOG_LIMIT = 500

export interface AssetCatalogNodeLike {
  data?: {
    result?: { assetId?: string }
    candidateAssetIds?: readonly string[]
    candidates?: ReadonlyArray<{ asset?: { assetId?: string } }>
    settings?: Record<string, unknown>
  }
}

export function collectCanvasNodeAssetIds(nodes: readonly AssetCatalogNodeLike[]): Set<string> {
  const referenced = new Set<string>()
  for (const node of nodes) {
    const data = node.data
    if (!data) continue
    if (typeof data.result?.assetId === 'string' && data.result.assetId) {
      referenced.add(data.result.assetId)
    }
    if (Array.isArray(data.candidateAssetIds)) {
      for (const id of data.candidateAssetIds) {
        if (typeof id === 'string' && id) referenced.add(id)
      }
    }
    if (Array.isArray(data.candidates)) {
      for (const candidate of data.candidates) {
        const id = candidate?.asset?.assetId
        if (typeof id === 'string' && id) referenced.add(id)
      }
    }
    const mask = data.settings?.imageEditMask
    if (mask && typeof mask === 'object' && !Array.isArray(mask)) {
      const sourceAssetId = (mask as { sourceAssetId?: unknown }).sourceAssetId
      if (typeof sourceAssetId === 'string' && sourceAssetId) referenced.add(sourceAssetId)
    }
  }
  return referenced
}

/**
 * Bounds the in-memory asset catalog with LRU eviction:
 * - Deduplicates by assetId, retaining the latest (most-recently-seen) entry at its newest position.
 * - Retains all assets referenced by current canvas nodes.
 * - Retains at most `maxRecentEntries` (default 500) most-recently-seen unreferenced entries.
 */
export function capAssetCatalog<T extends Pick<CanvasAssetSummary, 'assetId'>>(
  catalog: readonly T[],
  nodes: readonly AssetCatalogNodeLike[],
  maxRecentEntries = DEFAULT_ASSET_CATALOG_LIMIT,
): T[] {
  const limit = Math.max(0, Math.floor(maxRecentEntries))
  const ordered = new Map<string, T>()
  for (const asset of catalog) {
    ordered.delete(asset.assetId)
    ordered.set(asset.assetId, asset)
  }
  const unique = [...ordered.values()]
  if (unique.length <= limit) return unique

  const referenced = collectCanvasNodeAssetIds(nodes)
  const keptUnreferenced = new Set<string>()
  let remaining = limit
  for (let index = unique.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const assetId = unique[index].assetId
    if (referenced.has(assetId)) continue
    keptUnreferenced.add(assetId)
    remaining -= 1
  }
  return unique.filter((asset) => referenced.has(asset.assetId) || keptUnreferenced.has(asset.assetId))
}
