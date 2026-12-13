import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ActiveExternalToolId, AntigravityStatus, AppConfigSummary, DesktopAppStatus, ExternalClientStatus, ExternalToolId, InstallCancelResult, InstallProgress, XingmangApi } from '../../../../electron/ipc-contract'
import { createToolsApi, withConfigFailure, withToolboxConfig, type ToolboxPartitionFailure } from './api'
import type { ToolId, ToolboxSnapshot } from './model'
import { platformApi } from '../../platform-api'
import { errorMessage } from '../../business-common'
import { useLatestRequest } from '../../latest-request'
import { isWindowInFront, resolveInstallNoticeOutcome, type InstallNoticePlan } from './install-notice'
import { installProgressLabel } from './install-stage-text'
import { clientLaunchProgressLabel } from './launch-notice'
import { antigravityJobKey, antigravityProgressLabel } from './antigravity'

export interface ToolJob {
  label: string
  percent?: number
  log: string[]
  /** 这一步能不能中途取消；缺省 = 不能（旧行为）。 */
  cancellable?: boolean
  /** 取消已经发出去，还在等主进程收尾。 */
  cancelling?: boolean
  /** 卸载也挂在工具编号下：别处据此分清是在装还是在卸；缺省 = 安装、更新这类（旧行为）。 */
  kind?: 'uninstall'
}

export interface ToolJobOptions {
  /** 提供后工具行会出现「取消」；返回主进程是否真的接受了这次取消。 */
  cancel?: () => Promise<InstallCancelResult>
  /** 装好、更新好或没装上时发一条系统通知（设置里「安装 / 更新结果」管着）；缺省不发。 */
  notice?: InstallNoticePlan
  /** 见 ToolJob.kind。 */
  kind?: ToolJob['kind']
}

/** 让长任务在运行途中改写工具行上那句话（安装完成后还要同步 Key、重新检测）。 */
export type ToolJobReport = (label: string, percent?: number) => void

/** 安装命令已经返回、但同步 Key 与重新检测还没跑完时，工具行显示的那句话。 */
export const installedToolSyncLabel = '安装完成，正在同步账号密钥并刷新状态'

/**
 * 账号 Key 写完之后这一次刷新该走哪条路。手上已经有快照，或首屏那遍扫描还在跑
 * （配置会被它落地时顶替，见 refresh 里的 configAtStart），都只重读配置；只有
 * 两样都没有——首屏那遍扫失败了、界面上什么都没有——才补一次完整扫描。
 */
export function planConfigRefresh(input: { hasSnapshot: boolean; scansInFlight: boolean }): 'config-only' | 'rescan' {
  return input.hasSnapshot || input.scansInFlight ? 'config-only' : 'rescan'
}

/**
 * 刚打开的那个客户端先写成「运行中」：后台那次悄悄重扫回来之前，那一行就该是这样（第三十一批 C）。
 * 别的行原样不动，已经是「运行中」的不换新数组。
 */
export function withExternalRunning(statuses: ExternalClientStatus[], tool: ExternalToolId): ExternalClientStatus[] {
  if (!statuses.some((entry) => entry.tool === tool && !entry.running)) return statuses
  return statuses.map((entry) => entry.tool === tool ? { ...entry, running: true } : entry)
}

/** 回到星芒窗口时再看一眼 WorkBuddy 的最短间隔：同线路跟随那套，免得来回切窗口反复起检测。 */
export const workBuddyFocusRecheckMs = 2 * 60_000

/**
 * 回到星芒窗口时要不要悄悄只看一眼 WorkBuddy（yoyo 2026-11-18「改」）：首页那一行是这次真检测出来的
 * 「未安装」（不是开机先摆的上次结果、也没检测出错），离上次检测过了 2 分钟，手上也没在检测。
 * 客户照着「装好后回来」做了却没点「重新检测」的，回来就能认出来。
 */
export function shouldRecheckWorkBuddy(statuses: readonly ExternalClientStatus[], lastScanAt: number | null, now: number, busy: boolean): boolean {
  const row = statuses.find((entry) => entry.tool === 'workbuddy')
  return !busy && lastScanAt !== null && now - lastScanAt >= workBuddyFocusRecheckMs
    && row !== undefined && !row.installed && !row.detectionError && !row.cachedAt
}

/** 回到星芒窗口时重读工具设置的最短间隔：来回切窗口不反复读盘。 */
export const configFocusRereadMs = 10_000

/**
 * 回到星芒窗口时要不要悄悄重读一次命令行工具的设置（yoyo 2026-12-13「CC四件全做」的「接管页头」）：
 * 客户在 CC Switch 这类软件里切换完回来，卡片和页头就跟着变，不用重开星芒或点「重新检测」。
 * 手上还没有快照、摆的是开机先画的上次结果、正在检测、离上次重读不到 10 秒的，都不读。
 */
export function shouldRereadConfigOnFocus(input: { hasSnapshot: boolean; cached: boolean; scanning: boolean; lastReadAt: number | null; now: number }): boolean {
  return input.hasSnapshot && !input.cached && !input.scanning
    && (input.lastReadAt === null || input.now - input.lastReadAt >= configFocusRereadMs)
}

/** 只看了一家回来：换掉那一行，别的行原样不动；手上是开机先摆的上次结果时不并（真的那轮会整份换掉）。 */
export function withExternalStatus(statuses: ExternalClientStatus[], next: ExternalClientStatus, mode?: 'inspect'): ExternalClientStatus[] {
  if (statuses.some((entry) => entry.cachedAt) || !statuses.some((entry) => entry.tool === next.tool)) return statuses
  return statuses.map(entry => {
    if (entry.tool !== next.tool) return entry
    if (mode !== 'inspect') return next
    // 单项检测不跟随线路或密钥，无法证明开着的客户端已经重载设置。
    const pending = next.running ? { keyPending: next.keyPending || entry.keyPending, routePending: next.routePending || entry.routePending } : {}
    return { ...next, ...pending, pristine: undefined }
  })
}

/**
 * 引导页只有一条进度条。「安装」把运行环境和工具串成一次任务后，第几步由工具
 * 那个任务的那句话说（先开的任务排在前面），下载进度只有运行环境那个任务报得出，
 * 所以文案取第一个任务、百分比取第一个报了数的。一个数都没有时不画进度条，
 * 但那句话照样给：微软商店下载、弹授权窗口前那句都不带百分比，原来引导里一句都看不到，
 * 客户突然看到授权窗口不知道是什么（yoyo 2026-12-02 真机）。
 */
export function guideJobProgress(jobs: Record<string, ToolJob>): { label: string; percent?: number } | undefined {
  const running = Object.values(jobs)
  if (running.length === 0) return undefined
  const percent = running.find((job) => typeof job.percent === 'number')?.percent
  return percent === undefined ? { label: running[0].label } : { label: running[0].label, percent }
}

export const installCheckPending = '安装步骤已结束，最新状态未确认，请重新检测。'

/** 不能在检测失败后继续拿安装前的按钮、版本或路径开工具。下次真实扫描整份替换。 */
function withPendingInstall(snapshot: ToolboxSnapshot, tool: ToolId): ToolboxSnapshot {
  const system = snapshot.system
  const pending = { installed: false, version: null, path: null, installDirectory: null, detectionFailed: true, detectionError: installCheckPending, updateAvailable: false }
  if (tool === 'codexDesktop') {
    const codex = { ...system.desktopApps.codex, ...pending, appVersion: null, mirrorUpdateAvailable: false }
    return { ...snapshot, system: { ...system, desktopApps: { ...system.desktopApps, codex } } }
  }
  const cli = { ...pending, latestVersion: null, uninstall: { available: false, reason: installCheckPending, manualCommand: null } }
  return { ...snapshot, system: { ...system, clis: { ...system.clis, [tool]: cli } } }
}

export function useToolbox(bridge: XingmangApi | null, enabled: boolean, scope: string) {
  const [snapshot, setSnapshot] = useState<ToolboxSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [failures, setFailures] = useState<ToolboxPartitionFailure[]>([])
  const [externalClients, setExternalClients] = useState<ExternalClientStatus[]>([])
  const [externalLoading, setExternalLoading] = useState(false)
  const [externalError, setExternalError] = useState('')
  const externalRequest = useLatestRequest()
  // 真的检测回来过一次以后，换账号重跑开机那段时不再要上次落盘的那份：主进程那时也只会回空列表。
  const externalScanned = useRef(false)
  // 上次真检测回来的时刻，回到窗口时据此决定要不要再看一眼 WorkBuddy；换账号重来。
  const externalScannedAt = useRef<number | null>(null)
  const workBuddyRecheck = useRef(false)
  const [antigravity, setAntigravity] = useState<AntigravityStatus | null>(null)
  const antigravityRequest = useLatestRequest()
  const [jobs, setJobs] = useState<Record<string, ToolJob>>({})
  const request = useLatestRequest()
  const active = useRef(true)
  const locks = useRef(new Set<string>())
  const cancellers = useRef(new Map<string, () => Promise<InstallCancelResult>>())
  const cancelRequests = useRef(new Map<string, Promise<InstallCancelResult>>())
  const desktopRevision = useLatestRequest()
  const latestDesktop = useRef<DesktopAppStatus | null>(null)
  // 同 desktopRevision 的套路：只重读配置这条路不打断正在跑的扫描，所以要留下
  // 记号，让那遍扫描落地时别拿它开跑前读到的旧配置把新配置盖回去。
  const configRevision = useLatestRequest()
  const latestConfig = useRef<AppConfigSummary | null>(null)
  // refreshConfig 要在 render 之外判断「手上到底有没有快照」，用 ref 跟住 state。
  const snapshotRef = useRef<ToolboxSnapshot | null>(null)
  const scansInFlight = useRef(0)
  const currentScope = useRef(scope)
  useLayoutEffect(() => {
    currentScope.current = scope
    request.invalidate()
    configRevision.invalidate()
    latestConfig.current = null
    snapshotRef.current = null
    setSnapshot(null); setError(''); setFailures([]); setLoading(false)
    externalRequest.invalidate()
    externalScannedAt.current = null
    setExternalClients([]); setExternalError(''); setExternalLoading(false)
    antigravityRequest.invalidate()
    setAntigravity(null)
  }, [scope])
  // quiet 只给打开客户端之后那一次：重扫换来的只是那一行的「运行中」，不该让三行按钮一起变灰、
  // 右上角转圈。没读到就留着上次的结果，不出红条（第三十一批 C）。
  const refreshExternal = useCallback(async (force = false, options: { quiet?: boolean; afterInstall?: ExternalToolId } = {}) => {
    if (!bridge || currentScope.current !== scope) return
    const id = externalRequest.begin()
    const target = options.afterInstall
    const pending = (rows: ExternalClientStatus[]) => rows.map(row => row.tool === target ? { ...row, detectionError: installCheckPending } : row)
    if (!options.quiet) { setExternalLoading(true); setExternalError('') }
    try {
      const statuses = await createToolsApi(bridge).readExternal(force)
      if (active.current && currentScope.current === scope && id()) {
        externalScanned.current = true
        externalScannedAt.current = Date.now()
        if (target && !statuses.some(row => row.tool === target && row.installed && !row.detectionError)) {
          setExternalClients(current => pending(statuses.some(row => row.tool === target) ? statuses : current))
          return
        }
        setExternalClients(statuses)
        if (options.quiet) setExternalError('')
        return statuses
      }
    } catch (cause) {
      const current = active.current && currentScope.current === scope && id()
      // 手上只有开机先摆的上次结果（cachedAt）时没读到：撤下旧的，同以前开机没读到一样只留红条和「重新检测」。
      if (current) setExternalClients(rows => {
        if (rows.some(entry => entry.cachedAt)) return []
        if (target) return pending(rows)
        // 显式整轮复检失败要按行失效。随后单独核对一家，不能替另一家恢复旧的账号结论。
        if (options.quiet) return rows
        return rows.map(row => row.detectionError ? row : { ...row, detectionError: '客户端检测未完成，请重试。' })
      })
      if (options.quiet) return
      if (current) setExternalError(errorMessage(cause, '客户端检测未完成，请重试。'))
      throw cause
    } finally { if (active.current && id()) setExternalLoading(false) }
  }, [bridge, scope])
  // 详情里的单项复检不走整轮跟随，也不把这份观察结果交给 WorkBuddy 的首次自动连接。
  const inspectClient = useCallback(async (tool: ActiveExternalToolId) => {
    if (!bridge || currentScope.current !== scope) return
    const id = externalRequest.begin()
    setExternalLoading(true)
    try {
      const next = await createToolsApi(bridge).inspectClient(tool).catch(() => null)
      if (!active.current || currentScope.current !== scope || !id()) return
      if (next) setExternalError('')
      setExternalClients(current => next ? withExternalStatus(current, next, 'inspect')
        : current.map(row => row.tool === tool ? { ...row, detectionError: '客户端检测未完成，请重试。' } : row))
    } finally { if (active.current && id()) setExternalLoading(false) }
  }, [bridge, scope])

  // 首次读取失败不展示；后续读取失败只保留安装信息，撤掉上次的来源结论。
  const refreshAntigravity = useCallback(async () => {
    if (!bridge || currentScope.current !== scope) return
    const id = antigravityRequest.begin()
    const status = await createToolsApi(bridge).inspectAntigravity().catch(() => null)
    if (!active.current || currentScope.current !== scope || !id()) return
    setAntigravity((previous) => status ?? (previous ? {
      supported: previous.supported, cliInstalled: previous.cliInstalled, desktopInstalled: previous.desktopInstalled,
      configured: false, incomplete: true,
    } : null))
    return status
  }, [bridge, scope])
  // 装完时主进程顺手回的那一份：比再查一次早，换了账号的就不要了。
  const noteAntigravityStatus = useCallback((status: AntigravityStatus) => {
    if (currentScope.current !== scope) return
    antigravityRequest.invalidate()
    setAntigravity(status)
  }, [scope])
  // 开机首屏那一次：先摆上次落盘的客户端检测结果（cachedAt），主进程只读文件、不起盘点（已知13）。
  // 真的那轮照旧排在首屏扫描之后。读的这一下里真的那轮已经开始、或手上已经有结果，就不拿旧的盖它。
  const showCachedExternal = useCallback(async () => {
    if (!bridge || externalScanned.current || currentScope.current !== scope) return
    const id = externalRequest.capture()
    const statuses = await createToolsApi(bridge).readCachedExternal().catch((): ExternalClientStatus[] => [])
    if (!statuses.length || !active.current || currentScope.current !== scope || !id()) return
    setExternalClients((current) => current.length ? current : statuses)
  }, [bridge, scope])
  // 回到星芒窗口（获得焦点、从后台切回来）：首页 WorkBuddy 那一行还是「未安装」时悄悄只看它这一家，
  // 不转圈、不出红条；认出来了换掉那一行，自动连由 useToolInstall 看着这一行接着做。这期间开始了整轮
  // 检测（capture 过期）就不拿它盖整轮的结果。
  const externalClientsRef = useRef(externalClients)
  externalClientsRef.current = externalClients
  const externalLoadingRef = useRef(externalLoading)
  externalLoadingRef.current = externalLoading
  useEffect(() => {
    if (!bridge || !enabled) return
    function recheck() {
      if (document.visibilityState === 'hidden' || !bridge) return
      if (!shouldRecheckWorkBuddy(externalClientsRef.current, externalScannedAt.current, Date.now(), externalLoadingRef.current || workBuddyRecheck.current)) return
      const id = externalRequest.capture()
      const checkedScope = scope
      // 没看成也算看过一次：老电脑上 PowerShell 一直超时的，不该每次切回来都再起一个。
      externalScannedAt.current = Date.now()
      workBuddyRecheck.current = true
      void createToolsApi(bridge).inspectClient('workbuddy').then((next) => {
        // 悄悄看的这一下出了错不往首页摆「检测失败」：那一行照旧，点「重新检测」才算数。
        if (!next || next.detectionError || !active.current || currentScope.current !== checkedScope || !id()) return
        setExternalClients((current) => withExternalStatus(current, next))
      }, () => undefined).finally(() => { workBuddyRecheck.current = false })
    }
    window.addEventListener('focus', recheck)
    document.addEventListener('visibilitychange', recheck)
    return () => {
      window.removeEventListener('focus', recheck)
      document.removeEventListener('visibilitychange', recheck)
    }
  }, [bridge, enabled, scope])
  // 回到星芒窗口：悄悄重读一次命令行工具的设置（见 shouldRereadConfigOnFocus）。不转圈；读失败或读的时候
  // 别处刚重读过、换了账号，这次的结果就不要，首页照旧，点「重新检测」才算数。
  const configFocusReadAt = useRef<number | null>(null)
  useEffect(() => {
    if (!bridge || !enabled) return
    function reread() {
      if (document.visibilityState === 'hidden' || !bridge) return
      const now = Date.now()
      const current = snapshotRef.current
      if (!shouldRereadConfigOnFocus({ hasSnapshot: current !== null, cached: Boolean(current?.system.cachedAt), scanning: scansInFlight.current > 0, lastReadAt: configFocusReadAt.current, now })) return
      configFocusReadAt.current = now
      const requestScope = currentScope.current
      const unchanged = configRevision.capture()
      void createToolsApi(bridge).readConfigPartition().then(({ config }) => {
        if (!config || !active.current || currentScope.current !== requestScope || !unchanged()) return
        configRevision.invalidate()
        latestConfig.current = config
        setSnapshot((snapshot) => withToolboxConfig(snapshot, config))
        setFailures((failures) => withConfigFailure(failures, null))
      })
    }
    window.addEventListener('focus', reread)
    document.addEventListener('visibilitychange', reread)
    return () => {
      window.removeEventListener('focus', reread)
      document.removeEventListener('visibilitychange', reread)
    }
  }, [bridge, enabled])
  // 打开客户端以后：先把那一行写成「运行中」，再在后台悄悄核一次（主进程打开后已作废缓存）。
  const noteExternalLaunched = useCallback((tool: ExternalToolId) => {
    if (currentScope.current !== scope) return
    setExternalClients((current) => withExternalRunning(current, tool))
    void refreshExternal(false, { quiet: true })
  }, [refreshExternal, scope])
  // acceptCached 只在开机首屏那一次为真：主进程先回上次落盘的检测结果，这里先把它
  // 画出来（loading 保持为真；首页这时只放开「打开」「继续对话」，见 Home 的
  // launchReadyBeforeScan），紧接着在同一个请求号下再读一次真的——它接的是主进程
  // 开窗前就起好的那一轮，不会多扫一遍。
  const load = useCallback(async (force: boolean, acceptCached: boolean, recheckRoutes = false, afterInstall?: ToolId) => {
    if (!bridge) return
    // Login completion can retain this callback from the preceding render.
    // Bind each read to the current account at invocation, not closure creation.
    const requestScope = currentScope.current
    const id = request.begin()
    const desktopAtStart = desktopRevision.capture()
    const configAtStart = configRevision.capture()
    scansInFlight.current++
    setLoading(true)
    setError('')
    const isCurrent = () => active.current && currentScope.current === requestScope && id()
    function withLatest(next: ToolboxSnapshot): ToolboxSnapshot {
      if (!desktopAtStart() && latestDesktop.current) next.system.desktopApps.codex = latestDesktop.current
      if (!configAtStart() && latestConfig.current) next.config = latestConfig.current
      return next
    }
    try {
      const api = createToolsApi(bridge)
      let result = await api.read(force, acceptCached, recheckRoutes)
      if (result.snapshot?.system.cachedAt) {
        const cached = withLatest(result.snapshot)
        if (isCurrent()) { snapshotRef.current = cached; setSnapshot(cached); setFailures(result.failures) }
        result = await api.read(force)
      }
      const { snapshot: next, failures: partitions } = result
      if (isCurrent()) setFailures(partitions)
      // 工具列表整块没读到时仍然向调用方抛错：安装、保存配置等流程
      // 靠它提示「最新状态没有读到」。单块降级不算失败。
      if (!next) throw new Error(partitions[0]?.message ?? '检测未完成，请重试。')
      let settled = withLatest(next)
      if (afterInstall) {
        const status = afterInstall === 'codexDesktop' ? settled.system.desktopApps.codex : settled.system.clis[afterInstall]
        if (!status.installed && !status.detectionFailed) settled = withPendingInstall(settled, afterInstall)
      }
      if (isCurrent()) {
        snapshotRef.current = settled
        setSnapshot(settled)
        if (!recheckRoutes || !partitions.length) return settled
      }
    } catch (cause) {
      if (isCurrent()) {
        setError(errorMessage(cause, '检测未完成，请重试。'))
        if (afterInstall) setSnapshot(current => current && withPendingInstall(current, afterInstall))
      }
      throw cause
    } finally {
      scansInFlight.current--
      if (isCurrent()) setLoading(false)
    }
  }, [bridge])
  // recheckRoutes：客户亲手点的「重新检测」，星芒账号的工具线路也跟着查一轮（xm 三线路 5.1.4）。
  const refresh = useCallback(async (force = false, options: { recheckRoutes?: boolean } = {}) => { await load(force, false, options.recheckRoutes === true) }, [load])
  const rescan = useCallback((recheckRoutes = false) => load(true, false, recheckRoutes), [load])
  // 只在安装器正常返回后调用。检测异常由上面那次请求标记，过期请求没有写权限。
  const checkInstalled = useCallback(async (tool: ToolId) => {
    const snapshot = await load(true, false, false, tool).catch(() => undefined)
    const status = tool === 'codexDesktop' ? snapshot?.system.desktopApps.codex : snapshot?.system.clis[tool]
    return status?.installed && !status.detectionFailed ? status : undefined
  }, [load])
  const checkExternalInstalled = useCallback(async (tool: ExternalToolId) => {
    const rows = await refreshExternal(true, { afterInstall: tool }).catch(() => undefined)
    return rows?.find(row => row.tool === tool && row.installed && !row.detectionError)
  }, [refreshExternal])
  // A saved model needs a confirmed config read: a failed read cannot be
  // reported as a failed save, and an older account cannot commit the result.
  const refreshSavedConfig = useCallback(async (isRequestCurrent: () => boolean): Promise<boolean> => {
    if (!bridge) return false
    const requestScope = currentScope.current
    const { config, failure } = await createToolsApi(bridge).readConfigPartition()
    if (!active.current || currentScope.current !== requestScope || !isRequestCurrent()) return false
    if (config) {
      configRevision.invalidate()
      latestConfig.current = config
      setSnapshot((current) => withToolboxConfig(current, config))
    }
    setFailures((current) => withConfigFailure(current, failure))
    return config !== null
  }, [bridge])
  /**
   * 账号 Key 写完之后的刷新入口。只重读配置，不重跑环境探测、不清主进程缓存：
   * 用户看到的还是那份「已连接当前账号」，但开机不用再把整轮扫描走第二遍。
   * 手动「重新检测」仍走 refresh(true)，行为不变。
   */
  const refreshConfig = useCallback(async () => {
    if (planConfigRefresh({ hasSnapshot: snapshotRef.current !== null, scansInFlight: scansInFlight.current > 0 }) === 'rescan') {
      await refresh().catch(() => undefined)
      return
    }
    await refreshSavedConfig(() => true)
  }, [refresh, refreshSavedConfig])
  useEffect(() => { snapshotRef.current = snapshot }, [snapshot])
  useEffect(() => {
    active.current = true
    let current = true
    // 外部客户端那轮盘点（Windows 上是一整段 PowerShell）排在首屏扫描之后：
    // 老电脑上两边的子进程同时冷启动，首页那几张工具卡反而出得更慢。等的这阵先摆上次的结果。
    if (enabled) {
      const noNewerInventory = externalRequest.capture()
      void showCachedExternal()
      void load(false, true).catch(() => undefined).finally(() => {
        if (!current) return
        // 显式登录写完密钥后已经主动重读过配置时，不再补一轮相同的开机盘点。
        if (noNewerInventory()) void refreshExternal().catch(() => undefined)
        void refreshAntigravity()
      })
    }
    return () => { current = false; active.current = false; request.invalidate(); externalRequest.invalidate(); antigravityRequest.invalidate() }
  }, [enabled, load, refreshExternal, refreshAntigravity, showCachedExternal])
  useEffect(() => {
    if (!bridge) return
    const update = (key: string, label: string, percent?: number, logLine = label, sealed = false) => setJobs((current) => {
      const job = current[key]
      // 展开原来的 job：进度事件不能把「能不能取消」「正在取消」这两个标记洗掉，
      // 否则安装一有输出，取消按钮就消失了。
      if (!job) return current
      return { ...current, [key]: { ...job, label, percent, ...(sealed ? { cancellable: false } : {}), log: [...job.log, logLine].slice(-200) } }
    })
    const appendLog = (key: string, line: string) => setJobs((current) => {
      const job = current[key]
      if (!job) return current
      return { ...current, [key]: { ...job, log: [...job.log, line].slice(-200) } }
    })
    const callbacks = [
      bridge.onInstallProgress((event: InstallProgress) => {
        // 进度那一行只放白话，主进程原话留在日志里给客服看。
        const label = installProgressLabel(event)
        if (label === null) appendLog(event.provider, event.message)
        else update(event.provider, label, event.percent, event.message, event.cancellable === false)
        if (event.cancellable === false) cancellers.current.delete(event.provider)
      }),
      bridge.onNodeRuntimeInstallProgress((event) => update('node', event.message, event.percent ?? undefined)),
      bridge.onPythonRuntimeInstallProgress((event) => update('python', event.message, event.percent ?? undefined)),
      bridge.onGitRuntimeInstallProgress((event) => update('git', event.message, event.percent ?? undefined)),
      bridge.onCodexDesktopInstallProgress((event) => update('codexDesktop', event.message, event.percent ?? undefined)),
      // 打开桌面端最长要等近一分钟，这句「等了多久」替掉工具行上的「正在打开」。
      bridge.onCodexDesktopLaunchProgress((event) => update('launch:codexDesktop', event.message)),
      bridge.onExternalClientInstallProgress((event) => update(event.tool, event.message, event.percent ?? undefined)),
      // Windows 上打开 Claude Desktop 前先替它放程序，下载那段替掉工具行上的「正在打开客户端」。
      bridge.onExternalClientLaunchProgress((event) => update(`launch:${event.tool}`, clientLaunchProgressLabel(event))),
      bridge.onAntigravityInstallProgress((event) => update(antigravityJobKey(event.target), antigravityProgressLabel(event), event.percent ?? undefined)),
      bridge.onCodexDesktopStatus((event) => {
        desktopRevision.invalidate()
        latestDesktop.current = event.status
        setSnapshot((current) => current ? { ...current, system: { ...current.system, desktopApps: { codex: event.status } } } : current)
      }),
    ]
    return () => callbacks.forEach((unsubscribe) => unsubscribe())
  }, [bridge])
  // 主进程换账号、换线路以后替 Antigravity 改完了设置（antigravity-service.ts 的 follow）：只重读这两张卡，
  // 外部客户端不跟着重新检测（复查 A 第 2 轮第 2 条）。
  useEffect(() => bridge?.onAntigravitySettingsFollowed?.(() => { void refreshAntigravity() }), [bridge, refreshAntigravity])
  const run = useCallback(async (key: string, label: string, operation: (report: ToolJobReport, cancelled: () => Promise<boolean>) => Promise<unknown>, options?: ToolJobOptions) => {
    if (locks.current.has(key)) return false
    locks.current.add(key)
    cancelRequests.current.delete(key)
    if (options?.cancel) cancellers.current.set(key, options.cancel)
    setJobs((current) => ({ ...current, [key]: { label, log: [label], cancellable: Boolean(options?.cancel), ...(options?.kind ? { kind: options.kind } : {}) } }))
    const report: ToolJobReport = (next, percent) => {
      if (!active.current) return
      setJobs((current) => {
        const job = current[key]
        // 同 update：展开原来的 job，别把「能不能取消」「正在取消」洗掉。
        if (!job) return current
        return { ...current, [key]: { ...job, label: next, percent, log: [...job.log, next].slice(-200) } }
      })
    }
    // 任务的 key 就是工具编号（claude、node、git……），主进程按它换成工具名。
    const notify = (succeeded: boolean) => {
      const outcome = options?.notice && resolveInstallNoticeOutcome(options.notice, succeeded)
      if (!outcome || isWindowInFront(typeof document === 'undefined' ? undefined : document)) return
      void platformApi()?.notifyActivity('install', `install:${key}:${outcome}:${Date.now()}`, { tool: key, outcome }).catch(() => undefined)
    }
    // 安装结果与取消回执走两条通道，可能乱序到达。只等本任务已经发出的那一次，
    // 拒绝取消或取消请求本身失败都不能吞掉真正的安装结果。
    async function cancelled() {
      const pending = cancelRequests.current.get(key)
      return Boolean(pending && (await pending.catch(() => null))?.cancelled)
    }
    try {
      await operation(report, cancelled)
      if (await cancelled()) return false
      notify(true)
      return true
    } catch (cause) {
      // 用户自己点的取消不是失败：吞掉这次拒绝，调用方按「没做完」处理，
      // 界面就不会再弹一条红色的「安装工具没有完成」，也不发「没装上」的通知。
      if (await cancelled()) return false
      notify(false)
      throw cause
    } finally {
      locks.current.delete(key)
      cancellers.current.delete(key)
      cancelRequests.current.delete(key)
      if (active.current) setJobs((current) => { const next = { ...current }; delete next[key]; return next })
    }
  }, [])
  const markCancelling = useCallback((key: string, cancelling: boolean) => {
    setJobs((current) => current[key] ? { ...current, [key]: { ...current[key], cancelling } } : current)
  }, [])
  const cancel = useCallback(async (key: string): Promise<InstallCancelResult> => {
    const requestCancel = cancellers.current.get(key)
    if (!requestCancel) return { cancelled: false, reason: '此步骤已无法取消。' }
    const pending = cancelRequests.current.get(key)
    if (pending) return pending
    const request = Promise.resolve().then(requestCancel)
    cancelRequests.current.set(key, request)
    markCancelling(key, true)
    let outcome: InstallCancelResult
    try { outcome = await request }
    catch (cause) {
      if (cancelRequests.current.get(key) !== request) throw cause
      cancelRequests.current.delete(key)
      if (active.current) markCancelling(key, false)
      throw cause
    }
    // 主进程拒绝了（正在写入工具目录那一步），这次安装还会继续跑完，
    // 所以取消标记要撤掉，否则真失败时会被当成取消默默吞掉。
    if (!outcome.cancelled && cancelRequests.current.get(key) === request) {
      cancelRequests.current.delete(key)
      if (active.current) markCancelling(key, false)
    }
    return outcome
  }, [markCancelling])
  return { snapshot, loading, error, failures, rescan, checkInstalled, checkExternalInstalled, refresh, refreshConfig, refreshSavedConfig, externalClients, externalLoading, externalError, refreshExternal, inspectClient, noteExternalLaunched, antigravity, refreshAntigravity, noteAntigravityStatus, jobs, run, cancel, setSnapshot }
}
