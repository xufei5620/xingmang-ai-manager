import { activeProviderIds } from '../../../../electron/catalog'
import type { LegacyManualSourceMarker, ProviderId, XingmangApi } from '../../../../electron/ipc-contract'
import { relayEndpointForUrl, relayEndpointOrigin, relaySiteKnownOrigins, relaySites } from '../../../../electron/relay-sites'

export type SourceMarkerStorage = Pick<
  Storage,
  'getItem' | 'setItem' | 'removeItem'
>

const markerPrefix = 'xingmang-v2:provider-source:v1'
const manualMarker = 'manual'

export function getSourceMarkerStorage(): SourceMarkerStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

function markerOrigin(relayBaseUrl: string): string | null {
  try {
    const url = new URL(relayBaseUrl)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null
  } catch {
    return null
  }
}

function markerKey(origin: string, provider: ProviderId): string {
  return `${markerPrefix}:${encodeURIComponent(origin)}:${provider}`
}

/**
 * Provider paths and relay-site aliases on one origin intentionally share a marker, and so do the
 * lines of one site: under "auto" the line follows the network (relay-route-controller.ts), and
 * a source the user chose must not vanish when the line moves.
 */
export function manualSourceMarkerKey(
  relayBaseUrl: string,
  provider: ProviderId,
): string | null {
  const origin = markerOrigin(relayBaseUrl)
  if (!origin) return null
  const endpoint = relayEndpointForUrl(origin)
  return markerKey(endpoint ? relayEndpointOrigin(endpoint.siteId, 'primary') ?? origin : origin, provider)
}

/**
 * 两条线路合用一个标记以前，按线路地址存的那几份：选了备用直连时按直连的地址存，直连还是 IP
 * 测试入口那阵子按 IP 存。读的时候一起认，写的时候顺手删掉，只留合用的那一份。
 */
function formerMarkerKeys(relayBaseUrl: string, provider: ProviderId): string[] {
  const origin = markerOrigin(relayBaseUrl)
  const endpoint = origin ? relayEndpointForUrl(origin) : null
  const key = manualSourceMarkerKey(relayBaseUrl, provider)
  if (!endpoint) return []
  return relaySiteKnownOrigins(endpoint.siteId)
    .map((known) => markerKey(known, provider))
    .filter((former) => former !== key)
}

export function readManualSourceMarker(
  storage: SourceMarkerStorage | null,
  relayBaseUrl: string,
  provider: ProviderId,
): boolean {
  const key = manualSourceMarkerKey(relayBaseUrl, provider)
  if (!storage || !key) return false
  return [key, ...formerMarkerKeys(relayBaseUrl, provider)].some((candidate) => {
    // 某一项读不出来，也不能漏掉客户在旧直连地址下留下的明确选择。
    try { return storage.getItem(candidate) === manualMarker } catch { return false }
  })
}

// 0.2.28 及以前只留在界面里的手填选择。只按固定键名取值，不遍历本机存储，也不把地址、原值交给主进程。
// 保留旧标记供旧版回滚、迁移失败重试；没读到绝不代表客户选了自动配置。
export function collectLegacyManualSourceMarkers(
  storage: SourceMarkerStorage | null = getSourceMarkerStorage(),
  siteId?: string,
): LegacyManualSourceMarker[] {
  const markers: LegacyManualSourceMarker[] = []
  if (!storage) return markers
  for (const site of relaySites) {
    if (siteId !== undefined && site.id !== siteId) continue
    for (const provider of activeProviderIds) {
      if (readManualSourceMarker(storage, site.providerBaseUrls[provider], provider)) {
        markers.push({ siteId: site.id, provider })
      }
    }
  }
  return markers
}

export function readConfigWithLegacyManualMarkers(
  api: Pick<XingmangApi, 'getConfig'>,
  storage: SourceMarkerStorage | null = getSourceMarkerStorage(),
  siteId?: string,
) {
  const markers = collectLegacyManualSourceMarkers(storage, siteId)
  return markers.length ? api.getConfig(markers) : api.getConfig()
}

export function writeManualSourceMarker(
  storage: SourceMarkerStorage | null,
  relayBaseUrl: string,
  provider: ProviderId,
  manual: boolean,
): boolean {
  const key = manualSourceMarkerKey(relayBaseUrl, provider)
  if (!storage || !key) return false
  try {
    if (manual) storage.setItem(key, manualMarker)
    else storage.removeItem(key)
    for (const former of formerMarkerKeys(relayBaseUrl, provider)) storage.removeItem(former)
    return true
  } catch {
    return false
  }
}

/**
 * localStorage 被禁用或写满时，配置本身已经写进 CLI，只是这次选的来源没记下来，
 * 工具卡会退回按配置推断，可能显示成另一个来源。所以文案先交代「不影响使用」。
 */
export const sourceMarkerWriteWarning =
  '本次选择的密钥来源未能保存到本机，工具卡上显示的来源可能不准确，但不影响工具正常使用。'

/**
 * 写入来源标记并把失败折成一句给用户看的话，空字符串表示这次没有需要提醒的事。
 * 保存流程只需一次赋值就能把结果接进提示通道，避免返回值像以前那样被整段丢掉。
 *
 * 清除标记时先确认确实有标记可清：读不到就说明来源推断同样读不到它，展示不受
 * 影响，不该在每次保存时弹一句用户无从处理的警告。写入标记则一旦失败必然错标。
 */
export function applyManualSourceMarker(
  storage: SourceMarkerStorage | null,
  relayBaseUrl: string,
  provider: ProviderId,
  manual: boolean,
): string {
  if (!manual && !readManualSourceMarker(storage, relayBaseUrl, provider)) return ''
  return writeManualSourceMarker(storage, relayBaseUrl, provider, manual)
    ? ''
    : sourceMarkerWriteWarning
}
