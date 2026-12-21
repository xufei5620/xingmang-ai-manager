import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { net, session } from 'electron'
import type { AppSettingsStore } from '../../../../electron/app-settings'
import { createManualRedirectFetch } from '../../../../electron/manual-redirect-fetch'
import { createSiteRouting } from '../../../../electron/proxy-bypass'
import type { RealmAccountSiteId } from '../../../../electron/realm-account-service'
import { createRelayLineFetch, createRelayObservedFetch } from '../../../../electron/relay-line-fetch'
import {
  createRelayRouteConclusionStore, createRelayRouteController, probeRelayLineHealth,
} from '../../../../electron/relay-route-controller'
import { createRelayEndpointRoutingSnapshot, requireRelaySite, resolveRelayRoutePreferences } from '../../../../electron/relay-sites'
import { relaySiteStatusProbeUrls, relayStatusProbeUrl } from '../../../../electron/relay-status-probe'
import { withinToolPathBudget } from '../../../../electron/tool-path-probe'
import type { OrcaRealmOptions } from './index'

// Both fetch paths must use the same private partition. In particular the manual
// redirect path (account requests) goes through net.request, not Session.fetch.
function privateTransport(partition: string, lifetime: AbortSignal, mode?: 'direct' | 'system') {
  const target = session.fromPartition(partition)
  const transport = createManualRedirectFetch(
    (input, init) => target.fetch(input instanceof URL ? input.href : input, init),
    (options) => net.request({ ...options, session: target }),
  )
  let configured: Promise<void> | undefined
  function configure(): Promise<void> {
    lifetime.throwIfAborted()
    if (!mode) return Promise.resolve()
    configured ??= withinToolPathBudget(() => target.setProxy({ mode })).catch((error: unknown) => {
      configured = undefined
      throw error
    })
    return configured
  }
  const fetchImpl: typeof fetch = async (input, init) => {
    const upstream = init?.signal ?? (input instanceof Request ? input.signal : null)
    const signal = upstream ? AbortSignal.any([upstream, lifetime]) : lifetime
    await configure()
    signal.throwIfAborted()
    return transport(input, { ...init, signal })
  }
  return {
    fetch: fetchImpl,
    resolveProxy: async (url: string) => {
      await configure()
      lifetime.throwIfAborted()
      return withinToolPathBudget(() => target.resolveProxy(url))
    },
    setProxy: async (next: 'direct' | 'system') => {
      lifetime.throwIfAborted()
      return withinToolPathBudget(() => target.setProxy({ mode: next }))
    },
    reloadProxyConfig: async () => {
      lifetime.throwIfAborted()
      return withinToolPathBudget(() => target.forceReloadProxyConfig())
    },
  }
}

/** Reuse the application's line selection and proxy recovery policies without
 * taking over Orca's Chromium session or starting the CLI route follower. */
export function createOrcaRealmRoutes(
  { dataDir, runtimeLog }: OrcaRealmOptions,
  accountSite: RealmAccountSiteId,
  settingsStore: AppSettingsStore,
) {
  const preferences = resolveRelayRoutePreferences(settingsStore.read().relayEndpointIds)
  const prefix = `xingmang-orca-${randomUUID()}`
  const lifetime = new AbortController()
  const primary = privateTransport(prefix, lifetime.signal)
  const direct = privateTransport(`${prefix}-direct`, lifetime.signal, 'direct')
  const system = privateTransport(`${prefix}-system`, lifetime.signal, 'system')
  function log(level: 'info' | 'warn', event: string, message: string, detail?: Record<string, unknown>): void {
    runtimeLog.log(level, 'network', event, message, detail)
  }
  const relayRouteController = createRelayRouteController({
    preferences,
    ...createRelayRouteConclusionStore(path.join(dataDir, 'relay-route-lines.json')),
    probe: (siteId, line) => probeRelayLineHealth(relayFetch, relayStatusProbeUrl(requireRelaySite(siteId, line))),
    log,
  })
  const relayRouting = createRelayEndpointRoutingSnapshot(preferences, relayRouteController.lines)
  const { bypass: proxyBypass, relayFetch, accountFetch } = createSiteRouting({
    probeUrl: () => relayStatusProbeUrl(relayRouting.resolve(accountSite)),
    siteProbeUrls: (url) => relaySiteStatusProbeUrls(url, relayRouting.lines()),
    resolveProxy: primary.resolveProxy,
    setProxy: primary.setProxy,
    // The Orca host does not run the standalone app's system-wide accelerator.
    accelerationActive: async () => false,
    sessionFetch: primary.fetch,
    siteDirectFetch: direct.fetch,
    systemProxyFetch: system.fetch,
    log,
  })
  function forAccount(site: RealmAccountSiteId, base: typeof fetch): typeof fetch {
    const routed = createRelayLineFetch(relayRouteController, base, { abortMeansNoAnswer: true, log })
    return async (input, init) => {
      lifetime.signal.throwIfAborted()
      // Reading shared legal documents from XM is not a history-site login.
      if (site === accountSite) relayRouteController.ensureWatching(site)
      return routed(input, init)
    }
  }
  return {
    relayRouting,
    relayRouteController,
    proxyBypass,
    relayFetch,
    sessionFetch: primary.fetch,
    resolveProxy: primary.resolveProxy,
    reloadProxyConfig: primary.reloadProxyConfig,
    siteDirectFetch: direct.fetch,
    systemProxyFetch: system.fetch,
    resolveSystemProxy: system.resolveProxy,
    routedAccountFetch: forAccount('solov', accountFetch),
    routedAccountRelayFetch: forAccount('solov-api', relayFetch),
    routedRelayFetch: createRelayLineFetch(relayRouteController, relayFetch, { log }),
    observedRelayFetch: createRelayObservedFetch(relayRouteController, relayFetch, { log }),
    codexStartupTicketFetch: createRelayLineFetch(relayRouteController, relayFetch, { unreported: true, log }),
    dispose() {
      relayRouteController.dispose()
      lifetime.abort()
    },
  }
}
