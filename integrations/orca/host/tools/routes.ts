import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { net, powerMonitor, session } from 'electron'
import { startToolRouteFollowing } from '../../../../electron/bootstrap/network-routes'
import { parseChromiumProxyResult } from '../../../../electron/download-proxy'
import { createManualRedirectFetch } from '../../../../electron/manual-redirect-fetch'
import { createRelayObservedFetch } from '../../../../electron/relay-line-fetch'
import { createRelayRouteConclusionStore, probeRelayLineHealth } from '../../../../electron/relay-route-controller'
import { createToolRouteRoutingSnapshot } from '../../../../electron/relay-sites'
import { relayStatusProbeUrl } from '../../../../electron/relay-status-probe'
import { createRouteStatusReader } from '../../../../electron/route-status-file'
import { readWindowsProxyScopes } from '../../../../electron/stale-proxy-environment'
import type { SystemService } from '../../../../electron/system-service'
import { environmentProxyCandidates, probeToolPathDirect, probeToolPathThroughFetch, withinToolPathBudget } from '../../../../electron/tool-path-probe'
import { createToolRouteController, createToolRouteStateStore } from '../../../../electron/tool-route-controller'
import { createToolRouteProbe } from '../../../../electron/tool-route-probe'
import { createToolRouteStatusBoard } from '../../../../electron/tool-route-status'
import type { OrcaToolsOptions } from './index'

/** CLI traffic can take a different path from the account session. Keep all probes off Orca's default session. */
export function createOrcaToolRoutes(options: OrcaToolsOptions, notifyRelayRouteChanged: () => void) {
  const { dataDir, runtimeLog, realmAccounts, routes } = options
  const { relayRouteController, relayRouting, relayFetch } = routes
  const preferences = relayRouting.preferences
  function log(level: 'info' | 'warn', event: string, message: string, detail?: Record<string, unknown>): void {
    runtimeLog.log(level, 'network', event, message, detail)
  }
  const status = createRouteStatusReader({
    fetch: relayFetch,
    lines: () => relayRouting.lines().solov.line === 'direct' ? ['direct', 'primary'] : ['primary', 'direct'],
    log,
  })
  const shutdown = new AbortController()
  let proxies: Promise<readonly string[]> | undefined
  const transports = new Map<string, Promise<typeof fetch>>()
  function environmentProxies() {
    proxies ??= (process.platform === 'win32'
      ? readWindowsProxyScopes().catch(() => ({ user: {}, machine: {} }))
      : Promise.resolve({ user: {}, machine: {} })
    ).then((scopes) => environmentProxyCandidates({ process: process.env, ...scopes }))
    return proxies
  }
  function proxyTransport(proxy: string): typeof fetch {
    return async (input, init) => {
      shutdown.signal.throwIfAborted()
      let ready = transports.get(proxy)
      if (!ready) {
        if (transports.size >= 6) transports.clear()
        const target = session.fromPartition(`xm-orca-tool-${randomUUID()}`)
        const transport = createManualRedirectFetch(
          (url, request) => target.fetch(url instanceof URL ? url.href : url, request),
          (request) => net.request({ ...request, session: target }),
        )
        const current = withinToolPathBudget(() => target.setProxy({ proxyRules: proxy })).then(() => transport)
        void current.catch(() => { if (transports.get(proxy) === current) transports.delete(proxy) })
        ready = current
        transports.set(proxy, current)
      }
      const transport = await ready
      const signal = init?.signal ? AbortSignal.any([init.signal, shutdown.signal]) : shutdown.signal
      signal.throwIfAborted()
      return transport(input, { ...init, signal })
    }
  }
  const toolRouteStatusBoard = createToolRouteStatusBoard({
    appReachable: () => probeRelayLineHealth(relayFetch, relayStatusProbeUrl(relayRouting.require('solov'))),
    changed: () => { if (realmAccounts.getSiteId() === 'solov') notifyRelayRouteChanged() },
  })
  const toolRouteController = createToolRouteController({
    preference: preferences.solov,
    ...createToolRouteStateStore(path.join(dataDir, 'tool-route-state.json')),
    readLegacyConclusions: createRelayRouteConclusionStore(path.join(dataDir, 'relay-route-lines.json')).readConclusions,
    probe: createToolRouteProbe({
      direct: (origin) => probeToolPathDirect(origin),
      ...(process.platform === 'linux' ? {} : {
        systemProxyActive: async (origin: string) => parseChromiumProxyResult(await routes.resolveSystemProxy(origin)) !== null,
        throughSystemProxy: (origin: string, ms: number) => probeToolPathThroughFetch(routes.systemProxyFetch, origin, ms),
        environmentProxies,
        throughProxy: (proxy: string, origin: string, ms: number) => probeToolPathThroughFetch(proxyTransport(proxy), origin, ms),
      }),
    }),
    readStatus: ({ fresh }) => {
      if (fresh) proxies = undefined
      return status.read({ fresh })
    },
    notify: toolRouteStatusBoard.notice,
    log,
  })
  const routing = createToolRouteRoutingSnapshot(preferences, relayRouteController.lines, toolRouteController.line)
  const observed = createRelayObservedFetch(relayRouteController, relayFetch, {
    log,
    toolLine: {
      route: () => ({ line: toolRouteController.line(), automatic: preferences.solov === 'auto' }),
      reportFailure: toolRouteController.reportFailure,
    },
  })
  function recheckRoutes(trigger: 'resume' | 'network' | 'manual') {
    if (shutdown.signal.aborted) return
    proxies = undefined
    relayRouteController.recheck(trigger)
    toolRouteController.recheck(trigger)
  }
  let followers: ReturnType<typeof startToolRouteFollowing> | undefined
  return {
    routing,
    observed,
    status: () => realmAccounts.getSiteId() === 'solov' ? toolRouteStatusBoard.status(toolRouteController.snapshot()) : undefined,
    recheck: () => recheckRoutes('manual'),
    start(systemService: SystemService) {
      if (followers || shutdown.signal.aborted) return
      followers = startToolRouteFollowing({
        relayRouteController, toolRouteController, toolRouteStatusBoard, notifyRelayRouteChanged, recheckRoutes,
      }, { systemService, readAccountSiteId: realmAccounts.getSiteId })
    },
    dispose() {
      shutdown.abort()
      transports.clear()
      if (followers) {
        followers.unsubscribeToolRoutes()
        powerMonitor.off('resume', followers.onRouteResume)
        clearInterval(followers.routeOnlineTimer)
      }
      toolRouteController.dispose()
    },
  }
}
