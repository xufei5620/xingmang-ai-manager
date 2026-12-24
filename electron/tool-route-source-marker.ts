import { activeProviderIds, isActiveProviderId } from './catalog'
import type { NativeConfigInspection } from './config-files'
import { isRecord } from './input-guards'
import type { LegacyManualSourceMarker } from './ipc-contract'
import { relaySiteEndpointIdForBaseUrl, relaySites } from './relay-sites'
import type { ServiceContext } from './system-service-context'

// No client-supplied key, URL, account, ownership or "migration complete" bit.
// A forged marker cannot grant write consent or invalidate a matching account record.
export function parseLegacyManualSourceMarkers(raw: unknown): LegacyManualSourceMarker[] {
  if (raw === undefined) return []
  const invalid = '工具配置来源标记无效'
  if (!Array.isArray(raw) || raw.length > activeProviderIds.length * relaySites.length) throw new Error(invalid)
  const markers: LegacyManualSourceMarker[] = []
  for (const item of raw) {
    if (!isRecord(item) || Object.keys(item).length !== 2
      || !Object.hasOwn(item, 'provider') || !Object.hasOwn(item, 'siteId')) throw new Error(invalid)
    const { siteId, provider } = item
    if (!isActiveProviderId(provider) || typeof siteId !== 'string' || !relaySites.some((site) => site.id === siteId)
      || markers.some((marker) => marker.siteId === siteId && marker.provider === provider)) throw new Error(invalid)
    markers.push({ siteId, provider })
  }
  return markers
}

function matchesManualMarker({ siteId, provider }: LegacyManualSourceMarker, config: NativeConfigInspection): boolean {
  return config.exists && config.hasApiKey && config.matchesRelay
    && !config.configBroken && !config.codexAuthBroken && !config.codexProviderShadowed
    && !config.codexDeepSeek && config.codexAuthMode !== 'chatgpt' && !config.configurationConflict
    && relaySiteEndpointIdForBaseUrl(siteId, provider, config.actualBaseUrl) !== null
}

/** 和保存配置共用队列。只补手填记录，绝不写工具配置、也不凭账号缓存给旧文件认领来源。 */
export async function migrateLegacyManualSourceMarkers(context: ServiceContext, markers: readonly LegacyManualSourceMarker[]): Promise<void> {
  if (!markers.length) return
  const { serviceOptions, activeRelaySite, inspectNativeProviderConfig, configOwnership, serializeConfigWrite, store, runtimeLog } = context
  const owner = serviceOptions.getExternalClientAccountId?.()
  if (!owner) return
  const revision = serviceOptions.getExternalClientSessionRevision?.()
  const siteId = activeRelaySite().id
  const selected = markers.filter((marker) => marker.siteId === siteId)
  if (!selected.length) return
  const current = () => serviceOptions.getExternalClientAccountId?.() === owner
    && serviceOptions.getExternalClientSessionRevision?.() === revision && activeRelaySite().id === siteId
  await serializeConfigWrite(async () => {
    for (const marker of selected) {
      const { provider } = marker
      try {
        if (!current()) return
        if (store.read().officialProviders?.includes(provider)) continue
        const before = inspectNativeProviderConfig(provider)
        if (!matchesManualMarker(marker, before)) continue
        await configOwnership.rememberLegacyManualIfMissing(provider, before, owner, () => {
          if (!current() || store.read().officialProviders?.includes(provider)) return null
          const latest = inspectNativeProviderConfig(provider)
          return matchesManualMarker(marker, latest) ? latest : null
        })
      } catch {
        // 本次仍按来源未确认处理。旧标记留在原处，下次读配置重试，不因迁移拖累其他工具。
        runtimeLog?.log('warn', 'config', 'config.manual-marker-skipped', '本次未能补记工具的手填来源，已保留原配置', { provider })
      }
    }
  })
}
