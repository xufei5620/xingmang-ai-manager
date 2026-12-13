import { useEffect, useState } from 'react'
import type { XingmangApi } from '../../../../electron/ipc-contract'
import { productAssetId, productPrefix, roles, type Product } from '../../../../electron/product-project'
import { useLatestRequest } from '../../latest-request'
import { libraryImageUrl } from '../create/library'
import { subscribeLibraryAssetChanges } from '../create/useCreateLibrary'
import { lastVersion, type Measurements, type Pixels } from './model'
import type { useProductBook } from './useProductBook'

export function measureImage(assetId: string): Promise<Pixels | null> {
  if (!productAssetId(assetId)) return Promise.resolve(null)
  return new Promise(resolve => {
    const img = new Image()
    const finish = (pixels: Pixels | null) => {
      clearTimeout(timeout)
      img.onload = img.onerror = null
      resolve(pixels)
    }
    const timeout = setTimeout(() => finish(null), 8000)
    img.onload = () => finish({ width: img.naturalWidth, height: img.naturalHeight })
    img.onerror = () => finish(null)
    img.src = libraryImageUrl(assetId)
  })
}
function visibleAssets(item: Product, history?: string): string[] {
  return [...new Set([item.reference, ...roles.map(role => lastVersion(item, role)?.assetId), history].filter(productAssetId))]
}
async function measureAll(ids: string[]): Promise<Measurements> {
  const entries = await Promise.all(ids.map(async id => [id, await measureImage(id)] as const))
  return Object.fromEntries(entries)
}
export function useProductImages(bridge: XingmangApi, book: ReturnType<typeof useProductBook>, item: Product | undefined, active: boolean, history?: string) {
  const checks = useLatestRequest()
  const [read, setRead] = useState<{ key: string; sizes: Measurements; originalOnly?: boolean }>({ key: '', sizes: {} })
  const key = item ? visibleAssets(item, history).join(',') : ''
  async function verify() {
    const current = checks.begin()
    const live = book.live.current
    if (!live || !item) return null
    const ids = visibleAssets(item)
    const sizes = await measureAll(key ? key.split(',') : [])
    if (!current()) return null
    let readable: string[] = []
    let originalOnly = false
    try {
      if (ids.length && await live.writer.flush() && current()) {
        const snapshot = await bridge.readAiChatHistory(productPrefix + live.session.scope, live.session)
        if (snapshot.productSession?.scope === live.session.scope && snapshot.productSession.revision === live.session.revision) {
          readable = snapshot.productImages ?? []
          originalOnly = snapshot.productOriginalOnly === true
        }
      }
    } catch { /* 无法核实本机文件或账号时保留项目，不允许导出。 */ }
    if (!current()) return null
    for (const id of ids) if (!readable.includes(id)) sizes[id] = null
    setRead({ key, sizes, originalOnly })
    return sizes
  }
  useEffect(() => {
    if (!active || !key) { setRead({ key: '', sizes: {} }); return }
    const refresh = () => { void verify() }
    refresh()
    const unsubscribe = subscribeLibraryAssetChanges(bridge, refresh)
    window.addEventListener('focus', refresh)
    return () => {
      unsubscribe()
      window.removeEventListener('focus', refresh)
      checks.invalidate()
    }
  }, [bridge, active, item?.id, key, checks])
  return { sizes: read.key === key ? read.sizes : {}, originalOnly: read.key === key && read.originalOnly === true, verify }
}
