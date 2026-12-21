import { vi } from 'vitest'
import type {
  AccountSessionState, AccountSiteId, AppConfigSummary, AppSettingsV2, ExternalClientConfigResult, ExternalClientStatus,
  ProviderConfigSummary, ProviderId, RelayEndpointId, SystemSnapshot,
} from '../../../../electron/ipc-contract'
import { relayProviderBaseUrls } from '../../../../electron/relay-sites'
import type { ConnectApi } from './index'

export function account(siteId: AccountSiteId = 'solov', userId = 72): AccountSessionState {
  return { authenticated: true, account: { userId, username: 'test', group: null, role: null, quota: null, usedQuota: null },
    siteId, realmId: siteId === 'solov' ? 'xm-account' : 'api-account' }
}

function systemStatus(installed: boolean) {
  return { installed, version: null, path: null, installDirectory: null, latestVersion: null, updateAvailable: false,
    uninstall: { available: true, reason: null, manualCommand: null, delegated: false } }
}

export function client(tool: ExternalClientStatus['tool'], fields: Partial<ExternalClientStatus> = {}): ExternalClientStatus {
  return {
    tool, installed: true, version: '1', path: null, installDirectory: null, running: false, installSupported: true, launchSupported: true,
    detectionError: null, installHint: null, configured: false, model: null, configurationSource: 'missing', configurationError: null,
    pristine: true, ...fields,
  }
}

export function fixture(site: AccountSiteId = 'solov', line: RelayEndpointId = 'direct') {
  const session = account(site)
  const user = { current: session }
  const urls = relayProviderBaseUrls(site, line)
  function empty(provider: ProviderId): ProviderConfigSummary {
    return { exists: false, hasApiKey: false, matchesRelay: false, baseUrl: urls[provider], actualBaseUrl: '', model: '',
      apiKeyPreview: null, dataDirectory: '', dataDirectoryExists: false, files: [], updatedAt: null, configurationOwnership: 'missing' }
  }
  const settings: AppSettingsV2 = {
    version: 2, workspace: '', theme: 'light', checkUpdatesOnStartup: false, runDiagnosticsOnStartup: false,
    relaySiteId: site, relayEndpointIds: { [site]: line }, activeRelayEndpointIds: { [site]: line },
  }
  const config: AppConfigSummary = {
    workspace: '',
    providers: { codex: empty('codex'), claude: empty('claude'), gemini: empty('gemini'), grok: empty('grok') },
  }
  const system: SystemSnapshot = {
    checkedAt: 'now', network: { checkedAt: 'now', region: 'unknown', publicIp: null, countryCode: null, error: null },
    runtime: { node: systemStatus(false), npm: systemStatus(false), git: systemStatus(false), python: systemStatus(false) },
    clis: { claude: systemStatus(false), codex: systemStatus(false), gemini: systemStatus(false), grok: systemStatus(false) },
    desktopApps: { codex: { ...systemStatus(false), appVersion: null, mirrorVersion: null, mirrorUpdateAvailable: false, mirrorError: null, running: false } },
  }
  function owned(provider: ProviderId, patch: Partial<ProviderConfigSummary> = {}) {
    config.providers[provider] = { ...empty(provider), exists: true, hasApiKey: true, matchesRelay: true, actualBaseUrl: urls[provider],
      configurationOwnership: 'account', model: provider === 'claude' ? 'claude-opus-5-5' : 'gpt-6.1-sol', ...patch }
  }
  const listeners = new Set<(session: AccountSessionState) => void>()
  function change(next: AccountSessionState) {
    user.current = next
    for (const listener of listeners) listener(next)
  }
  const clients: ExternalClientStatus[] = []
  const api: ConnectApi = {
    getAccountSession: vi.fn(async () => user.current),
    onAccountSessionChanged: vi.fn((listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }),
    scanSystem: vi.fn(async () => structuredClone(system)),
    getConfig: vi.fn(async () => structuredClone(config)),
    getSettings: vi.fn(async () => structuredClone(settings)),
    syncManagedCliKeys: vi.fn(async () => ({ ready: [{ provider: 'codex' as const, name: 'test', group: 'test' }], failed: [] })),
    configureManagedCliKeys: vi.fn<ConnectApi['configureManagedCliKeys']>(async ({ providers, preferredModels }) => {
      for (const id of providers) owned(id, preferredModels[id] ? { model: preferredModels[id] } : {})
      return { configured: providers, failed: [] }
    }),
    scanExternalClients: vi.fn(async () => structuredClone(clients)),
    getAccountKeys: vi.fn(async () => ({ page: 1, pageSize: 100, total: 0, keys: [] })),
    getAccountUsableGroups: vi.fn(async () => [{ name: 'Claude', description: 'Claude', ratio: 1 }]),
    getAccountKeyOptions: vi.fn(async () => ({ current: { preview: null, keyId: null, name: null, group: null },
      automatic: { name: 'test', group: 'Claude' } })),
    listConfiguredModels: vi.fn(async () => ['gpt-6.1-sol', 'claude-opus-5-5']),
    listAccountKeyModels: vi.fn(async () => ['claude-opus-5-5']),
    configureExternalTool: vi.fn<ConnectApi['configureExternalTool']>(async (tool, { model }): Promise<ExternalClientConfigResult> => ({
      tool, path: '', model, files: [], backups: [], outcome: 'configured', message: '', restartRequired: false,
      connectionVerified: true, connection: { tool, model, siteId: site, installed: true, ok: true, layer: 'network',
        summary: '', nextStep: '', endpoint: '', detail: null, status: 200, durationMs: 1, checkedAt: 'now' },
    })),
    inspectAntigravity: vi.fn(async () => ({ supported: true, cliInstalled: false, desktopInstalled: false, configured: false })),
  }
  return { api, user, change, session, config, settings, system, owned, listeners, clients }
}
