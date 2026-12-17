import { describe, expect, it } from 'vitest'
import { capAssetCatalog, collectCanvasNodeAssetIds, DEFAULT_ASSET_CATALOG_LIMIT } from './asset-catalog-lru'

function entry(index: number, label = `asset-${index}`) {
  return { assetId: String(index).padStart(43, 'a'), displayName: label }
}

describe('assetCatalog LRU bounding', () => {
  it('defaults to 500 unreferenced entries and evicts oldest entries first', () => {
    expect(DEFAULT_ASSET_CATALOG_LIMIT).toBe(500)
    const items = Array.from({ length: 560 }, (_, index) => entry(index))
    const capped = capAssetCatalog(items, [])
    expect(capped).toHaveLength(500)
    expect(capped[0].assetId).toBe(entry(60).assetId)
    expect(capped[499].assetId).toBe(entry(559).assetId)
  })

  it('promotes re-seen assets to the most-recently-seen tail (true LRU)', () => {
    const items = [entry(0, 'old'), entry(1), entry(2), entry(0, 'refreshed'), entry(3)]
    const capped = capAssetCatalog(items, [], 3)
    expect(capped.map((item) => item.assetId)).toEqual([entry(2).assetId, entry(0).assetId, entry(3).assetId])
    expect(capped.find((item) => item.assetId === entry(0).assetId)?.displayName).toBe('refreshed')
  })

  it('retains all assets referenced by current canvas nodes plus up to the LRU limit of recent unreferenced entries', () => {
    const items = Array.from({ length: 20 }, (_, index) => entry(index))
    const nodes = [
      { data: { result: { assetId: entry(0).assetId } } },
      { data: { candidateAssetIds: [entry(2).assetId, entry(4).assetId] } },
      { data: { candidates: [{ asset: { assetId: entry(6).assetId } }] } },
      { data: { settings: { imageEditMask: { sourceAssetId: entry(8).assetId } } } },
    ]
    const referenced = collectCanvasNodeAssetIds(nodes)
    expect(referenced.size).toBe(5)

    const capped = capAssetCatalog(items, nodes, 5)
    // 5 pinned referenced entries (0, 2, 4, 6, 8) + 5 newest unreferenced entries (15, 16, 17, 18, 19).
    expect(capped.map((item) => item.assetId)).toEqual([
      entry(0).assetId,
      entry(2).assetId,
      entry(4).assetId,
      entry(6).assetId,
      entry(8).assetId,
      entry(15).assetId,
      entry(16).assetId,
      entry(17).assetId,
      entry(18).assetId,
      entry(19).assetId,
    ])
  })

  it('never drops node-referenced assets even when there are more referenced assets than the unreferenced limit', () => {
    const items = Array.from({ length: 12 }, (_, index) => entry(index))
    const nodes = Array.from({ length: 8 }, (_, index) => ({ data: { result: { assetId: entry(index).assetId } } }))
    const capped = capAssetCatalog(items, nodes, 2)
    expect(capped).toHaveLength(10)
    for (let index = 0; index < 8; index += 1) {
      expect(capped.some((item) => item.assetId === entry(index).assetId)).toBe(true)
    }
    expect(capped.slice(-2).map((item) => item.assetId)).toEqual([entry(10).assetId, entry(11).assetId])
  })
})
