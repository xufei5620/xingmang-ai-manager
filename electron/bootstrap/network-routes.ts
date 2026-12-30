// 星芒自己连站点的那几条路和两套线路（#1070 第 5 步从 main.ts 的启动回调原样搬出）：应用线路（管理工具自己的
// 请求）、工具线路（写进各 AI 工具配置的那条）、代理软件不转发时改走的直连会话。启动时先建这些、先开始查，
// 系统服务和账号、AI 工作区才拿得到线路；建好的东西都交回 main.ts，退出清理也照旧在 main.ts 里登记。
import path from 'node:path'
import { app, net, powerMonitor, session } from 'electron'
import type { AppSettings, AppSettingsStore } from '../app-settings'
import { createDirectFirstFetch } from '../direct-first-fetch'
import { relaySiteStatusProbeUrls, relayStatusProbeUrl } from '../relay-status-probe'
import { parseChromiumProxyResult } from '../download-proxy'
import { createSiteRouting } from '../proxy-bypass'
import { createRelayLineFetch, createRelayObservedFetch } from '../relay-line-fetch'
import { createRelayReconnectWatch } from '../relay-reconnect-watch'
import { createRelayRouteConclusionStore, createRelayRouteController, probeRelayLineHealth } from '../relay-route-controller'
import { createRelayEndpointRoutingSnapshot, createToolRouteRoutingSnapshot, requireRelaySite, resolveRelayRoutePreferences, type RelayEndpointId, type RelayRouteSiteId } from '../relay-sites'
import { createRouteStatusReader, type RouteStatus } from '../route-status-file'
import type { RuntimeLogStore } from '../runtime-log'
import { readWindowsProxyScopes } from '../stale-proxy-environment'
import type { SystemService, ToolRouteFollowRequest } from '../system-service'
import { environmentProxyCandidates, probeToolPathDirect, probeToolPathThroughFetch, withinToolPathBudget } from '../tool-path-probe'
import { createToolRouteController, createToolRouteStateStore, type ToolRouteProbeResult } from '../tool-route-controller'
import { createToolRouteProbe } from '../tool-route-probe'
import { createToolRouteStatusBoard, type ToolRouteProbeRecord } from '../tool-route-status'

export interface NetworkRoutesOptions {
  managerDataDirectory: string
  /** 账号服务尚未建立，开机日志按安装包选站，不参与探测或线路选择。 */
  startupLogSite: RelayRouteSiteId
  settingsStore: Pick<AppSettingsStore, 'read'>
  runtimeLog: RuntimeLogStore
  chromiumSessionFetch: (target: Electron.Session) => typeof fetch
  /** 系统服务建得比这里晚；探测地址出了事才去读站点设置。 */
  readStoredConfig: () => Pick<AppSettings, 'relaySiteId'>
  accelerationRunning: () => Promise<boolean>
  onProxyBypassEnded: () => void
  onRelayRouteChanged: () => void
  readAccountSiteId: () => string
}

export function createNetworkRoutes(options: NetworkRoutesOptions) {
  const {
    managerDataDirectory, settingsStore, runtimeLog, chromiumSessionFetch, readStoredConfig, accelerationRunning,
    startupLogSite, readAccountSiteId, onRelayRouteChanged: notifyRelayRouteChanged,
  } = options
  // 线路选项开机时定下，这次运行里不再变（设置里改了要重启才生效）。选「自动」的站这次运行里会
  // 换线路：先用上次存下的结论，开机后在后台查一次，先走的那条连不上改走备用那条，好了再切回来
  // （星芒账号先走直连，历史账号先走默认线路，relay-route-controller.ts）。查线路走的是星芒自己连站点
  // 那条路（relayFetch，下面才建）。
  const relayPreferences = resolveRelayRoutePreferences(settingsStore.read().relayEndpointIds)
  const relayRouteConclusions = createRelayRouteConclusionStore(path.join(managerDataDirectory, 'relay-route-lines.json'))
  const relayReconnect = createRelayReconnectWatch(undefined, (error) => runtimeLog.exception('network', 'relay.reconnect.listener-failed', error))
  const relayRouteController = createRelayRouteController({
    preferences: relayPreferences,
    ...relayRouteConclusions,
    probe: async (siteId, line) => {
      const reachable = await probeRelayLineHealth(relayFetch, relayStatusProbeUrl(requireRelaySite(siteId, line)))
      if (reachable) relayReconnect.reached(siteId)
      return reachable
    },
    // xm 三线路：日志里分得出是管理工具自己这套（应用线路）还是写进工具配置那套（工具线路）。
    log: (level, event, message, detail) => runtimeLog.log(level, 'network', event, message, { kind: 'app', ...detail }),
  })
  const relayRouting = createRelayEndpointRoutingSnapshot(relayPreferences, () => relayRouteController.lines())
  // 客服要从日志看出这次走的是哪条：只记线路 id，不记地址。
  runtimeLog.log('info', 'config', 'relay.route.active', '本次运行用的连接线路', {
    preferences: { [startupLogSite]: relayRouting.preferences[startupLogSite] },
    lines: { [startupLogSite]: relayRouting.lines()[startupLogSite] },
  })
  const sessionFetch = chromiumSessionFetch(session.defaultSession)
  // 代理软件活着、只是不转发星芒站点时，连星芒站点的请求（账号、余额、AI 聊天画图、连通
  // 检查）改走的直连会话；默认会话照旧跟随系统代理，装工具、拉插件、检查页都不受影响。
  // 非 persist: 前缀 = 内存分区，不落盘；这些请求自己带凭据（Key，或者账号那边
  // credentials: 'omit' 的 cookie），换会话不影响登录。
  const siteDirectSession = session.fromPartition('xingmang-site-direct')
  const siteDirectSessionFetch = chromiumSessionFetch(siteDirectSession)
  let siteDirectProxy: Promise<void> | null = null
  const siteDirectFetch: typeof fetch = (input, init) => {
    // 设不上就下次再设，别把一次失败记一整个运行。
    siteDirectProxy ??= siteDirectSession.setProxy({ mode: 'direct' }).catch((error: unknown) => {
      siteDirectProxy = null
      throw error
    })
    return siteDirectProxy.then(() => siteDirectSessionFetch(input, init))
  }
  // 整个改了直连以后默认会话不再经过系统代理，看代理软件是不是又好了，得另走一个只跟随
  // 系统代理的会话。同样是内存分区，只用来探那一下。
  const systemProxySession = session.fromPartition('xingmang-system-proxy')
  const systemProxySessionFetch = chromiumSessionFetch(systemProxySession)
  let systemProxyMode: Promise<void> | null = null
  function ensureSystemProxyMode(): Promise<void> {
    systemProxyMode ??= withinToolPathBudget(() => systemProxySession.setProxy({ mode: 'system' })).catch((error: unknown) => {
      systemProxyMode = null
      throw error
    })
    return systemProxyMode
  }
  const systemProxyFetch: typeof fetch = (input, init) => (
    ensureSystemProxyMode().then(() => {
      init?.signal?.throwIfAborted()
      return systemProxySessionFetch(input, init)
    })
  )
  // 工具线路探测问「系统代理对星芒这个地址生不生效」（PAC、绕过列表都算在内），问的是同一个会话。
  function resolveSystemProxy(url: string): Promise<string> {
    return ensureSystemProxyMode().then(() => systemProxySession.resolveProxy(url))
  }
  // 系统代理指着一个已经关掉的代理软件时，星芒自己改走直连（更新那条路早就这么做）。
  // 只动 defaultSession，不落盘；装工具时给子进程的代理也按它 resolveProxy，一起跟着直连，
  // 代理软件好了以后再一起改回来。
  // AI 聊天画图、连通检查、查模型（relayFetch）都连星芒站点，账号请求（accountFetch）
  // 改直连时跟着一起改，它们自己不触发改直连；别的地址照旧走默认会话。建在这里是因为
  // relayFetch 马上就要用；站点设置、加速状态都是出了事才去读。
  const { bypass: proxyBypass, relayFetch, accountFetch } = createSiteRouting({
    probeUrl: () => {
      try { return relayStatusProbeUrl(relayRouting.resolve(readStoredConfig().relaySiteId)) }
      catch { return null }
    },
    // 同一个站的默认线路和直连算一个站点：「自动」中途换了线路，分去直连会话的请求照样分过去。
    siteProbeUrls: (url) => relaySiteStatusProbeUrls(url, relayRouting.lines()),
    resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    setProxy: (mode) => session.defaultSession.setProxy({ mode }),
    accelerationActive: accelerationRunning,
    log: (level, event, message, detail) => runtimeLog.log(level, 'network', event, message, detail),
    sessionFetch,
    siteDirectFetch,
    systemProxyFetch,
    // 代理软件好了、改回跟随系统代理：界面上「已经改为直接联网」那条提示跟着收起。
    directEnded: options.onProxyBypassEnded,
  })
  // 星芒自己的请求（账号、AI 工作区、AI 工作区查模型）按线路走：认得出的星芒地址换到这个站这会儿
  // 的线路，「自动」时先走的那条没走通当场改走备用那条（relay-line-fetch.ts）。报给线路那边的只是叫它查一轮
  // 健康检查，换不换由它定（#941 第 3 节）：正文读得慢、客户点了「停止」不报；账号请求只会因为等到时限
  // 才中止，连回应头都没等来就报（abortMeansNoAnswer）。工具相关的检查（写配置前查模型、工具自检）查的
  // 正是工具会用的那条线路，不换不重发，先走的那条上连不上只报给线路那边。
  function logRelayLine(level: 'info' | 'warn', event: string, message: string, detail: Record<string, unknown>): void {
    runtimeLog.log(level, 'network', event, message, detail)
  }
  const noAnswer = { abortMeansNoAnswer: true }
  const routedRelayFetch = relayReconnect.observe(createRelayLineFetch(relayRouteController, relayFetch, {
    log: logRelayLine, isOnline: () => net.isOnline(),
  }))
  const routedAccountRelayFetch = relayReconnect.observe(createRelayLineFetch(relayRouteController, relayFetch, { ...noAnswer, log: logRelayLine }), noAnswer)
  const routedAccountFetch = relayReconnect.observe(createRelayLineFetch(relayRouteController, accountFetch, { ...noAnswer, log: logRelayLine }), noAnswer)
  // 1.0 首页对话（会扣费）：先直接连，连不出去才跟随系统代理（direct-first-fetch.ts）。线路由对话服务自己按
  // relayRouting 挑好了，这里用不换线路、不重发的 relayFetch。
  const chatFetch = createDirectFirstFetch({
    direct: (input, init) => fetch(input, init),
    session: (input, init) => relayFetch(input, { ...init, credentials: 'omit' }),
    log: logRelayLine,
  })
  // 公告里官网自己的图（announcement-image.ts，决定单 D89 a）：跟着线路走、照样换线路重发，下不下来不报给线路那边。
  const announcementImageFetch = createRelayLineFetch(relayRouteController, relayFetch, { unreported: true, log: logRelayLine })
  // 历史账号要 Codex 中文启动通行票（codex-startup-ticket.ts）：历史站那边的服务没上线时回的是网页，不能叫线路
  // 每开一次 Codex 就去查一轮健康；照样跟着线路走、换线路重发。
  const codexStartupTicketFetch = createRelayLineFetch(relayRouteController, relayFetch, { unreported: true, log: logRelayLine })

  // ---- xm 三线路：星芒账号的工具线路（写进各 AI 工具配置的那条，tool-route-controller.ts） ----
  // 管理工具自己的请求照旧走上面的应用线路；工具线路照 AI 工具自己的网络路径探（Node 的 TLS、系统代理、
  // HTTPS_PROXY），两套可以不一样。历史账号没有工具线路，照旧跟应用线路（createToolRouteRoutingSnapshot）。
  // 线路状态文件只经应用线路、按 origin 显式去读，读不到不算线路失败（需求 7.3）。
  const routeStatusReader = createRouteStatusReader({
    fetch: relayFetch,
    lines: () => relayRouting.lines().solov.line === 'direct' ? ['direct', 'primary'] : ['primary', 'direct'],
    log: (level, event, message, detail) => runtimeLog.log(level, 'network', event, message, detail),
  })
  // 最近一次读到的状态文件和两条线路最近一次的探测结果：只给检查报告（C16）和更新源（C15）看。
  let latestRouteStatus: { at: number; status: RouteStatus | null } | null = null
  function readRouteStatus(options: { fresh: boolean }): Promise<RouteStatus | null> {
    return routeStatusReader.read(options).then((status) => {
      latestRouteStatus = { at: Date.now(), status }
      return status
    })
  }
  const latestToolProbes: Partial<Record<RelayEndpointId, ToolRouteProbeRecord>> = {}
  function recordToolProbe(probe: (line: RelayEndpointId) => Promise<ToolRouteProbeResult>): (line: RelayEndpointId) => Promise<ToolRouteProbeResult> {
    return async (line) => {
      const result = await probe(line)
      latestToolProbes[line] = { ok: result.ok, ...(result.kind ? { kind: result.kind } : {}), at: Date.now() }
      return result
    }
  }
  // 环境变量里的代理：Windows 上读当前账号、整台电脑那两份要起一次 PowerShell，所以不跟定时探测一起读，
  // 只在开机、唤醒、网络恢复、点「重新检测」、准备降级时重读，平时用上次的结果（计划第 5 节第 7 条）。
  let toolEnvironmentProxies: Promise<readonly string[]> | null = null
  function readToolEnvironmentProxies(): Promise<readonly string[]> {
    toolEnvironmentProxies ??= (process.platform === 'win32'
      ? readWindowsProxyScopes().catch(() => ({ user: {}, machine: {} }))
      : Promise.resolve({ user: {}, machine: {} })
    ).then((scopes) => environmentProxyCandidates({ process: process.env, ...scopes }))
    return toolEnvironmentProxies
  }
  // 每个环境变量代理一个内存分区（不落盘）；候选最多六个（三份环境 × 两个变量），超了清掉重记。
  // 分区名只增不复用：拿 size 起名的话，删掉一个以后新代理会落到别的代理正在用的分区上，把它的规则改掉。
  const toolProxySessions = new Map<string, { fetch: typeof fetch; ready: Promise<void> }>()
  let toolProxyPartitions = 0
  function toolProxyFetch(proxy: string): typeof fetch {
    let entry = toolProxySessions.get(proxy)
    if (!entry) {
      if (toolProxySessions.size >= 6) toolProxySessions.clear()
      const target = session.fromPartition(`xingmang-tool-proxy-${toolProxyPartitions++}`)
      const created = { fetch: chromiumSessionFetch(target), ready: withinToolPathBudget(() => target.setProxy({ proxyRules: proxy })) }
      created.ready.catch(() => { if (toolProxySessions.get(proxy) === created) toolProxySessions.delete(proxy) })
      toolProxySessions.set(proxy, created)
      entry = created
    }
    const { fetch: proxied, ready } = entry
    return (input, init) => ready.then(() => {
      init?.signal?.throwIfAborted()
      return proxied(input, init)
    })
  }
  // 开发构建可以把工具线路的各个计时缩短 60 倍（需求 5.8，给 V14 这种 24 小时的测试用），打包版不认。
  const toolRouteTimeScale = !app.isPackaged && process.env.XINGMANG_TOOL_ROUTE_FAST === '1' ? 60 : 1
  const toolRouteClockStart = Date.now()
  const toolRouteController = createToolRouteController({
    preference: relayPreferences.solov,
    ...createToolRouteStateStore(path.join(managerDataDirectory, 'tool-route-state.json')),
    readLegacyConclusions: () => relayRouteConclusions.readConclusions(),
    // Linux 本期只测无代理路径（需求 5.1.1）。
    probe: recordToolProbe(createToolRouteProbe({
      direct: (origin) => probeToolPathDirect(origin),
      ...(process.platform === 'linux' ? {} : {
        systemProxyActive: async (origin: string) => parseChromiumProxyResult(await resolveSystemProxy(origin)) !== null,
        throughSystemProxy: (origin: string, ms: number) => probeToolPathThroughFetch(systemProxyFetch, origin, ms),
        environmentProxies: readToolEnvironmentProxies,
        throughProxy: (proxy: string, origin: string, ms: number) => probeToolPathThroughFetch(toolProxyFetch(proxy), origin, ms),
      }),
    })),
    readStatus: ({ fresh }) => {
      // 不走缓存读状态文件 = 准备降级或者碰上认不出的地址：环境变量代理也一起重读。
      if (fresh) toolEnvironmentProxies = null
      return readRouteStatus({ fresh })
    },
    notify: (notice) => toolRouteStatusBoard.notice(notice),
    ...(toolRouteTimeScale === 1 ? {} : {
      now: () => toolRouteClockStart + (Date.now() - toolRouteClockStart) * toolRouteTimeScale,
      schedule: (callback: () => void, delayMs: number) => {
        const timer = setTimeout(callback, delayMs / toolRouteTimeScale)
        timer.unref?.()
        return () => clearTimeout(timer)
      },
    }),
    log: (level, event, message, detail) => runtimeLog.log(level, 'network', event, message, detail),
  })
  const toolRouteStatusBoard = createToolRouteStatusBoard({
    appReachable: () => probeRelayLineHealth(relayFetch, relayStatusProbeUrl(relayRouting.resolve('solov'))),
    // 只有星芒账号看得到这几样；历史账号、没登录时叫界面重读会白白多一轮外部客户端检测。
    changed: () => { if (readAccountSiteId() === 'solov') notifyRelayRouteChanged() },
  })
  // 写进工具配置、给工具自检对账用的线路：星芒账号读工具线路，历史账号照旧读应用线路。
  const toolRouting = createToolRouteRoutingSnapshot(relayPreferences, () => relayRouteController.lines(), () => toolRouteController.snapshot())
  runtimeLog.log('info', 'config', 'relay.route.active', '本次运行写进工具配置的线路', {
    kind: 'tool', lines: { [startupLogSite]: toolRouting.lines()[startupLogSite].line },
  })
  // 写配置前查模型、工具自检：星芒账号在工具线路上没走通报给工具线路，历史账号报先走的那条（默认线路）给应用线路。
  const observedRelayFetch = createRelayObservedFetch(relayRouteController, relayFetch, {
    log: logRelayLine,
    toolLine: {
      route: () => ({ line: toolRouteController.line(), automatic: relayPreferences.solov === 'auto' }),
      reportFailure: (trigger) => toolRouteController.reportFailure(trigger),
    },
  })
  // 只有当前账号那个站换了线路才叫（0.2.22 性能体检第 11 条）：界面跟着线路改的工具配置、标签都只认当前账号的站，
  // 另一个站换了也叫的话，白白重读一轮设置、配置，再检测一遍外部客户端。
  const unsubscribeRelayRoute = relayRouteController.subscribe((siteId) => {
    if (siteId === readAccountSiteId()) notifyRelayRouteChanged()
  })
  // 什么时候重查见下面 startToolRouteFollowing。
  function recheckRoutes(trigger: 'resume' | 'network' | 'manual'): void {
    toolEnvironmentProxies = null
    toolRouteController.recheck(trigger)
    relayRouteController.recheck(trigger)
  }
  // 开机只查星芒账号的站：管理工具自己的更新、线路状态文件都走它，谁登录都用得上。历史账号的站等登上了、
  // 开机恢复它没连上等着重试时再查（main.ts 账号服务的 onChanged 叫 ensureWatching，性能体检第 11 条）。
  relayRouteController.start(['solov'])
  return {
    relayRouteController,
    relayReconnect,
    relayRouting,
    sessionFetch,
    resolveSystemProxy,
    // 检查页「其他代理软件」经系统代理、直接连各连一次星芒，比出是不是代理软件挡的路。
    systemProxyFetch,
    siteDirectFetch,
    proxyBypass,
    routedRelayFetch,
    routedAccountRelayFetch,
    routedAccountFetch,
    chatFetch,
    announcementImageFetch,
    codexStartupTicketFetch,
    observedRelayFetch,
    latestRouteStatus: () => latestRouteStatus,
    readRouteStatus,
    latestToolProbes,
    toolRouteController,
    toolRouteStatusBoard,
    toolRouting,
    notifyRelayRouteChanged,
    unsubscribeRelayRoute,
    recheckRoutes,
  }
}

export type NetworkRoutes = ReturnType<typeof createNetworkRoutes>

export interface ToolRouteFollowingOptions {
  systemService: Pick<SystemService, 'followToolRoutes' | 'followExternalClientRoutesNow' | 'antigravity'>
  readAccountSiteId: () => string
  readAccountOwner: () => string | null
  runAccountWork: (task: () => Promise<void>) => Promise<void>
  onFollowError: (error: unknown) => void
  /** Codex 对话监测也要等到可以跟线才读。它自己触发的换线不换账号，不能中途把它叫停。 */
  onReadyAccount?: (owner: string | null, notBefore?: number) => void
  onOnline?: () => void
}

interface FollowTarget {
  owner: string
  siteId: string
  line: RelayEndpointId
}

/** 主进程只排当前账号、当前结论的检查。网络探测和等待账号恢复都不占账号工作。 */
function createToolRouteFollowQueue(routing: NetworkRoutes['toolRouting'], options: ToolRouteFollowingOptions) {
  const { systemService, readAccountSiteId, readAccountOwner, runAccountWork, onFollowError } = options
  let ready = false
  let disposed = false
  let owner: string | null = null
  let lastLogin: string | null = null
  let notBefore: number | undefined
  let current: FollowTarget | null = null
  let pending: { target: FollowTarget; request: ToolRouteFollowRequest } | null = null
  let running: Promise<void> | null = null
  let following = false
  // Codex 对话太大（413）的那一次：客户正等着，排在所有还没开始的检查前面；已经在写的那一轮写完再轮到它。
  const urgent: { run: () => Promise<void>; drop: () => void }[] = []

  function notifyReadyAccount(value: string | null): void {
    try { options.onReadyAccount?.(value, value ? notBefore : undefined) } catch (error) { onFollowError(error) }
  }

  function invalidate(): void {
    for (const entry of urgent.splice(0)) entry.drop()
    if (!current) return
    current = null
    pending = null
    notifyReadyAccount(null)
  }

  async function drain(): Promise<void> {
    try {
      while (urgent.length || pending) {
        const next = urgent.shift()
        if (next) {
          await next.run()
          continue
        }
        if (!pending) break
        const { target, request } = pending
        pending = null
        // 保留同一轮的对象身份：A → B → A 也要让第一轮失效，延后重试同样要核对。
        const isCurrent = () => current === target && readAccountOwner() === target.owner
          && readAccountSiteId() === target.siteId && routing.selection(target.siteId) === target.line
        try {
          if (!isCurrent()) continue
          following = true
          await runAccountWork(async () => {
            if (!isCurrent()) return
            try {
              await systemService.followToolRoutes?.({ ...request, isCurrent })
            } catch (error) {
              // 一家命令行工具没改成，不挡两家外部客户端检查各自的配置。
              onFollowError(error)
            }
            if (isCurrent()) await systemService.followExternalClientRoutesNow?.(isCurrent)
          })
        } catch (error) {
          onFollowError(error)
        } finally {
          following = false
        }
      }
    } finally {
      // 不在单独的 finally 回调里清掉 running，避免最后一次看完 pending 后新来的请求无人处理。
      running = null
    }
  }

  function enqueue(request: ToolRouteFollowRequest = { reason: 'startup' }): void {
    if (disposed || !ready || !owner) return
    const siteId = readAccountSiteId()
    const line = siteId === 'solov' || siteId === 'solov-api' ? routing.selection(siteId) : undefined
    if (!line || readAccountOwner() !== owner) {
      invalidate()
      return
    }
    if (current?.owner === owner && current.siteId === siteId && current.line === line) {
      // 唤醒和网络恢复即便线路没换也要补查，但同一轮还没跑完就合并。
      if (following || pending || (request.reason !== 'network' && request.reason !== 'resume')) return
    } else {
      const resumed = !current
      current = { owner, siteId, line }
      if (resumed) notifyReadyAccount(owner)
    }
    pending = { target: current, request }
    running ??= Promise.resolve().then(drain)
  }

  /**
   * 413 的跟线和提示走同一条队，不跟换线那一轮同时写：以前两边各跑各的，换线那一轮一开始就把 413 那次作废，
   * 配置已经写好了却说「没换成」。排着的时候换了账号、线路又没定下来，或者正在退出，都当这次没做成。
   */
  function runPayload(task: () => Promise<boolean>): Promise<boolean> {
    if (disposed || !ready || !owner) return Promise.resolve(false)
    return new Promise<boolean>((resolve, reject) => {
      urgent.push({
        drop: () => resolve(false),
        async run() {
          try {
            let done = false
            await runAccountWork(async () => { done = await task() })
            resolve(done)
          } catch (error) {
            reject(error)
          }
        },
      })
      running ??= Promise.resolve().then(drain)
    })
  }

  return {
    runPayload,
    setReady() {
      ready = true
      enqueue()
    },
    setAccount(next: string | null) {
      if (disposed) return
      if (owner !== next) {
        // 第一次恢复允许补查最近十分钟。换了账号，从新账号登录那一刻算，即使两人都还在等线路。
        if (next && lastLogin && lastLogin !== next) notBefore = Date.now()
        if (next) lastLogin = next
        owner = next
        invalidate()
      }
      enqueue()
    },
    routeChanged(fault?: boolean) { enqueue(fault === undefined ? undefined : { reason: 'route-changed', fault }) },
    recheck(reason: 'resume' | 'network') { enqueue({ reason }) },
    async whenIdle() { while (running) await running },
    dispose() {
      disposed = true
      owner = null
      lastLogin = null
      invalidate()
    },
  }
}

/** 系统服务建好就开始探测。未决写入恢复、账号和工具绑定都就绪后才由主进程补查。 */
export function startToolRouteFollowing(
  routes: Pick<NetworkRoutes, 'relayRouteController' | 'relayReconnect' | 'toolRouteController' | 'toolRouting' | 'toolRouteStatusBoard' | 'notifyRelayRouteChanged' | 'recheckRoutes'>,
  options: ToolRouteFollowingOptions,
) {
  const { relayRouteController, relayReconnect, toolRouteController, toolRouteStatusBoard, notifyRelayRouteChanged, recheckRoutes } = routes
  const { systemService, readAccountSiteId } = options
  const toolRouteFollowing = createToolRouteFollowQueue(routes.toolRouting, options)
  // 星芒账号只跟工具线路。服务端切换或候选全挂时先让在途任务失效，恢复到原线路也会再查一次。
  let previous = toolRouteController.snapshot()
  const unsubscribeToolRoutes = toolRouteController.subscribe((snapshot) => {
    toolRouteStatusBoard.update(snapshot)
    const lineChanged = snapshot.line !== previous.line
    const settledChanged = snapshot.settled !== previous.settled
    previous = snapshot
    if (readAccountSiteId() === 'solov' && (lineChanged || settledChanged)) {
      // Codex 对话太大换的线路由 codex-payload-limit.ts 那边自己提示重开，只说 Codex，这里不说「连不上换了」。
      const reason = snapshot.lastChange?.reason
      toolRouteFollowing.routeChanged(lineChanged ? reason !== 'recovered' && reason !== 'payload-too-large' : undefined)
      // Antigravity 有自己的账号和密钥逻辑，不走 CLI 的跟线服务。
      if (snapshot.settled) void systemService.antigravity?.follow('route-changed')
    }
    if (lineChanged || readAccountSiteId() === 'solov') notifyRelayRouteChanged()
  })
  // 历史账号的工具跟本站应用线路，星芒账号的应用线路从不触发工具改写。
  const unsubscribeApplicationRoutes = relayRouteController.subscribe((siteId) => {
    if (siteId !== 'solov-api' || readAccountSiteId() !== siteId) return
    const reason = relayRouteController.lastChange(siteId)?.reason
    toolRouteFollowing.routeChanged(reason === 'health-failed' || reason === 'line-down')
    void systemService.antigravity?.follow('route-changed')
  })
  toolRouteController.start()
  // 唤醒、网络恢复、点「重新检测」都马上查一轮工具线路（需求 5.1.4）和管理工具自己的应用线路（#1053：
  // 以前只查工具线路，换了网络以后账号、余额要等定时检查或者某次请求失败才开始换）。加速那边的 resume
  // 监听只在有加速时注册，不能挂在它上面。网络恢复没有现成的事件，隔 15 秒看一眼 net.isOnline()（只读
  // 本机状态，不出网）。
  function recheck(trigger: 'network' | 'resume'): void {
    if (trigger === 'network' || net.isOnline()) {
      relayReconnect.clear()
      options.onOnline?.()
    }
    recheckRoutes(trigger)
    toolRouteFollowing.recheck(trigger)
  }
  // 断得短，或者只是路由器往外那一段断了，电脑从头到尾都说自己在线，上面那两种都等不到：请求没走通过、又走通了也算。
  const unsubscribeReconnect = relayReconnect.subscribe((siteId) => {
    if (siteId === readAccountSiteId()) options.onOnline?.()
  })
  const onRouteResume = () => recheck('resume')
  powerMonitor.on('resume', onRouteResume)
  let routeOnline = net.isOnline()
  const routeOnlineTimer = setInterval(() => {
    const online = net.isOnline()
    if (online && !routeOnline) recheck('network')
    routeOnline = online
  }, 15_000)
  routeOnlineTimer.unref?.()
  function unsubscribeRouteFollowing(): void {
    toolRouteFollowing.dispose()
    unsubscribeToolRoutes()
    unsubscribeApplicationRoutes()
    unsubscribeReconnect()
  }
  return { unsubscribeToolRoutes: unsubscribeRouteFollowing, onRouteResume, routeOnlineTimer, toolRouteFollowing }
}
