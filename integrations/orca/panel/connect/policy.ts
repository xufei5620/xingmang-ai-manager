import type {
  AccountSessionState,
  AccountSiteId,
  ActiveExternalToolId,
  AppConfigSummary,
  AppSettingsV2,
  ExternalClientStatus,
  ProviderConfigSummary,
  ProviderId,
} from '../../../../electron/ipc-contract'
import { activeProviderIds } from '../../../../electron/catalog'
import { relayProviderBaseUrlEquals, relaySiteExactEndpointIdForBaseUrl, relaySiteEndpointIdForBaseUrl } from '../../../../electron/relay-sites'
import { accountScope, accountSiteId } from '../../../../src/renderer-v2/account-context'
import { configurationFailure } from '../../../../src/renderer-v2/features/tools/account-bootstrap'
import { externalAutoConnectEligible } from '../../../../src/renderer-v2/features/tools/external-client-auto-connect'

export function connectIdentity(session: AccountSessionState) {
  if (!session.authenticated || !session.account || session.restoring) return null
  const id = session.account.userId
  const site = accountSiteId(session)
  if (!Number.isSafeInteger(id) || id <= 0 || (session.siteId !== undefined && session.siteId !== site)
    || (session.realmId !== undefined && session.realmId !== (site === 'solov' ? 'xm-account' : 'api-account'))) return null
  return { id, site, scope: accountScope(session) }
}

export function targetMatches(settings: AppSettingsV2, site: AccountSiteId, provider: ProviderId, current: ProviderConfigSummary): boolean {
  if (settings.relaySiteId !== undefined && settings.relaySiteId !== site) return false
  const line = relaySiteExactEndpointIdForBaseUrl(site, provider, current.baseUrl)
  if (line === 'other') return false
  // The tool route can differ from the management route. A saved preference may still await restart.
  const route = site === 'solov' && settings.relayToolRouteLines ? settings.relayToolRouteLines.solov : settings.relayRouteLines?.[site]
  if (route) return route.line === line
  const active = settings.activeRelayEndpointIds?.[site]
  return !active || active === 'auto' || active === line
}

export type CliSource = 'empty' | 'account' | 'preserve' | 'uncertain'

export function cliSource(config: AppConfigSummary, settings: AppSettingsV2, site: AccountSiteId, provider: ProviderId): CliSource {
  const current = config.providers[provider]
  if (config.ownershipPending || !targetMatches(settings, site, provider, current)
    || current.configBroken || current.codexAuthBroken || current.configurationConflict || current.officialLoginPresent === null) return 'uncertain'
  if (settings.officialProviders?.includes(provider) || current.codexAuthMode === 'chatgpt' || current.codexDeepSeek
    || current.officialLoginPresent || current.grokLoginMode || current.ccSwitchLeftover || current.relayRouteState === 'managed-elsewhere'
    || current.codexProviderShadowed) return 'preserve'
  if (current.configurationOwnership === 'account' && current.hasApiKey && current.matchesRelay
    && relaySiteEndpointIdForBaseUrl(site, provider, current.actualBaseUrl)) return 'account'
  // A matching masked preview or cached credential does not grant permission to rewrite a profile.
  if (current.configurationOwnership && current.configurationOwnership !== 'missing') return 'preserve'
  const empty = !current.exists || (provider === 'grok' && current.grokInstallerOnly === true)
  return empty && !current.hasApiKey && !current.actualBaseUrl && !current.model.trim() ? 'empty' : 'preserve'
}

export function ready(config: AppConfigSummary, settings: AppSettingsV2, site: AccountSiteId, provider: ProviderId): boolean {
  const current = config.providers[provider]
  return cliSource(config, settings, site, provider) === 'account' && !current.configurationKeyReplaced
    && !configurationFailure(config, provider, null) && relayProviderBaseUrlEquals(current.baseUrl, current.actualBaseUrl)
}

// The original default picker accepts any relay address on the same site. Give it only credentials
// whose ownership the main process has confirmed for the signed-in user.
export function borrowableConfig(config: AppConfigSummary, settings: AppSettingsV2, site: AccountSiteId): AppConfigSummary {
  const providers = { ...config.providers }
  for (const provider of activeProviderIds) {
    if (!ready(config, settings, site, provider)) providers[provider] = { ...providers[provider], hasApiKey: false }
  }
  return { ...config, providers }
}

export function externalEligible(status: ExternalClientStatus, tool: ActiveExternalToolId): boolean {
  return status.tool === tool && !status.officialAccount && !status.ccSwitchProfile && !status.configured
    && !status.routePending && !status.keyPending && externalAutoConnectEligible(status)
}
